import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = process.env.SYSTEM_MCP_ACTOR === 'evolution' ? 'evolution' : 'foreground';
const callApi = createCompanionApiClient(ROOT);

const FOREGROUND_TOOLS: readonly McpToolDef[] = [
  {
    name: 'sys_introspect',
    description: '查看运行全景（双脑、配额、Git、扩展器官与演进账本）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'sys_delegate',
    description: '异步派发后台子 Agent 执行多步调查、深度编码或重活，完成后自动回流结果。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        prompt: { type: 'string', minLength: 1, maxLength: 24000, description: '清晰任务说明' },
        engine: { type: 'string', enum: ['grok', 'agy', 'native'] },
        model: { type: 'string' },
        cwd: { type: 'string' },
        notifyTargetKey: { type: 'string', description: '回报会话：webui / private:QQ / group:群号' },
        conversationId: { type: 'string' },
        ignoreQuota: { type: 'boolean' },
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_propose',
    description: '向持续演进账本登记新目标、能力点子或缺陷（入队即触发后台评估）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        kind: { type: 'string', enum: ['bugfix', 'capability', 'refactor', 'persona', 'project', 'explore'] },
        hypothesis: { type: 'string', maxLength: 2000, description: '现象、痛点与改进思路' },
        nextStep: { type: 'string', maxLength: 1000 },
        sourceScope: { type: 'string' },
        priority: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_list',
    description: '列出当前演进目标、实验记录与后台委派任务。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'all', 'queued', 'active', 'observing', 'completed', 'abandoned'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
];

const EVOLUTION_ONLY_TOOLS: readonly McpToolDef[] = [
  {
    name: 'sys_eval_query',
    description: '查 SQLite eval_turns 留底（含工具调用、报错、耗时、gitCommit 与 roleHash）。',
    inputSchema: {
      type: 'object',
      properties: {
        afterId: { type: 'integer', minimum: 0 },
        trigger: { type: 'string' },
        gitCommit: { type: 'string' },
        roleHash: { type: 'string' },
        flag: { type: 'string' },
        reviewTag: { type: 'string' },
        q: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sys_qq_history_readonly',
    description: '后台只读无痕反查指定 QQ 会话近期聊天记录，不改前台未读游标。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'group:群号 或 private:QQ号' },
        afterUnixSec: { type: 'integer' },
        anchorMessageId: { type: 'string' },
        count: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_begin_run',
    description: '启动演进实验并冻结验收标准与非 Git 快照（改 src/ 用 worktree，改扩展/提示词用 hot_reload）。',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'integer', minimum: 1 },
        mode: { type: 'string', enum: ['worktree', 'hot_reload'] },
        acceptanceCriteria: { type: 'string', minLength: 10, maxLength: 2000 },
        observationMinTurns: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['goalId', 'mode', 'acceptanceCriteria'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_checkpoint',
    description: '保存演进进度、下一步与下一拍节奏（continue / wait / idle）；无目标巡检可省 goalId。',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['queued', 'active', 'observing', 'completed', 'abandoned'] },
        progressNote: { type: 'string', maxLength: 3000 },
        nextStep: { type: 'string', maxLength: 1000 },
        pace: { type: 'string', enum: ['continue', 'wait', 'idle'] },
        waitMinutes: { type: 'number', minimum: 1, maximum: 10080 },
        paceReason: { type: 'string', maxLength: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'evo_review',
    description: '对观测期 Run 裁决：kept（固化）/ extend_window（顺延）/ revert（回滚）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        decision: { type: 'string', enum: ['kept', 'extend_window', 'revert'] },
        evidence: { type: 'string', minLength: 5, maxLength: 3000 },
        extendHours: { type: 'number', minimum: 1, maximum: 168 },
      },
      required: ['runId', 'decision', 'evidence'],
      additionalProperties: false,
    },
  },
  {
    name: 'sys_verify',
    description: '在主目录或指定 run worktree 跑边界校验、typecheck、单测与可选干跑探活。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        targetDir: { type: 'string' },
        runDryBoot: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sys_reload',
    description: '0ms 零重启热重载 extensions/、提示词与角色卡，或推入 hot_reload 观测期。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['all', 'extensions', 'prompt'] },
        runId: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sys_deploy',
    description: '对已验证 worktree Run 提交并通知 Supervisor 原子合入与热重启（带健康验收与崩溃回滚）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        commitMessage: { type: 'string', minLength: 4, maxLength: 200 },
      },
      required: ['runId', 'commitMessage'],
      additionalProperties: false,
    },
  },
  {
    name: 'sys_rollback',
    description: '一键回滚指定 Run（恢复非 Git 快照并按需回退源码提交）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        reason: { type: 'string', maxLength: 500 },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
];

const TOOLS: readonly McpToolDef[] = ACTOR === 'evolution'
  ? [...FOREGROUND_TOOLS, ...EVOLUTION_ONLY_TOOLS]
  : FOREGROUND_TOOLS;

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const actorHeaders = { 'x-mcp-actor': ACTOR };
  if (name === 'sys_introspect') {
    return await callApi('/api/system/introspect', { headers: actorHeaders });
  }
  if (name === 'sys_eval_query') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    return await callApi(`/api/system/eval-query?${qs}`, { headers: actorHeaders });
  }
  if (name === 'sys_qq_history_readonly') {
    return await callApi('/api/qq/history-readonly', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
    });
  }
  if (name === 'evo_propose') {
    return await callApi('/api/evolution/goals', {
      method: 'POST',
      body: { ...args, actor: ACTOR },
      headers: actorHeaders,
    });
  }
  if (name === 'evo_list') {
    const qs = new URLSearchParams();
    if (args.status) qs.set('status', String(args.status));
    if (args.limit != null) qs.set('limit', String(args.limit));
    return await callApi(`/api/evolution/state?${qs}`, { headers: actorHeaders });
  }
  if (name === 'evo_begin_run') {
    return await callApi('/api/evolution/runs/begin', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 60_000,
    });
  }
  if (name === 'evo_checkpoint') {
    return await callApi('/api/evolution/checkpoint', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
    });
  }
  if (name === 'evo_review') {
    return await callApi('/api/evolution/runs/review', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 120_000,
    });
  }
  if (name === 'sys_verify') {
    return await callApi('/api/system/verify', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 240_000,
    });
  }
  if (name === 'sys_reload') {
    return await callApi('/api/system/reload', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 45_000,
    });
  }
  if (name === 'sys_deploy') {
    return await callApi('/api/system/deploy', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 240_000,
    });
  }
  if (name === 'sys_rollback') {
    return await callApi('/api/system/rollback', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 120_000,
    });
  }
  if (name === 'sys_delegate') {
    return await callApi('/api/evolution/delegate', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 30_000,
    });
  }
  throw new Error(`未知 system/evolution 工具：${name}`);
}

startStdioMcpServer({
  name: 'system',
  version: '0.2.0',
  tools: TOOLS,
  executeTool,
  errorPrefix: '系统自控操作失败：',
});
