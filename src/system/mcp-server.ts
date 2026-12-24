import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = process.env.SYSTEM_MCP_ACTOR || 'foreground';
const callApi = createCompanionApiClient(ROOT);

const FOREGROUND_TOOLS: readonly McpToolDef[] = [
  {
    name: 'sys_introspect',
    description: '核实自身运行机制、能力、资源占用、近期错误和会话读写量。受信任时也可查看多脑配置、配额、Git、扩展与成长。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'evo_propose',
    description: '上报改进。新建用 decision=create、proposalId=0。自查用 ideaOrigin=self 附 title 和 evidence，别人建议记 suggestion。复核用原编号、决定和 assessment（收益与风险），采纳须附独立依据。pending_approval 等号主审核。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        ideaOrigin: { type: 'string', enum: ['self', 'suggestion'] },
        evidence: { type: 'string', maxLength: 1000 },
        proposalId: { type: 'integer', minimum: 0, description: '新建填 0，复核填 evo_list(status=proposed) 里的编号' },
        decision: { type: 'string', enum: ['create', 'adopt', 'defer', 'dismiss'] },
        assessment: { type: 'string', maxLength: 1000 },
        kind: { type: 'string', enum: ['bugfix', 'capability', 'refactor', 'persona', 'project', 'explore'] },
        hypothesis: { type: 'string', maxLength: 2000, description: '现象、痛点与改进思路' },
        nextStep: { type: 'string', maxLength: 1000 },
        priority: { type: 'integer', minimum: 1, maximum: 10 },
        ...(process.env.LIFE_ORIGIN === 'free_solo' ? { candidateId: { type: 'integer', minimum: 1 } } : {}),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'evo_list',
    description: '列出当前自主成长目标与实验运行记录。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'all', 'proposed', 'pending_approval', 'queued', 'active', 'observing', 'completed', 'abandoned'] },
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
        sourceScope: { type: 'string' },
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
    description: '只读 QQ 历史，不改未读。每条正文最多 8000 字，超长标 textTruncated。续页保持查询条件，将 nextAnchorMessageId 传给 anchorMessageId。',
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
        observationProfile: { type: 'string', enum: ['life', 'relationship', 'runtime'] },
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
        regression: { type: 'string', enum: ['scope_leak', 'unauthorized_write', 'proactive_bypass', 'continuity_loss'] },
        extendHours: { type: 'number', minimum: 1, maximum: 168 },
      },
      required: ['runId', 'decision', 'evidence'],
      additionalProperties: false,
    },
  },
  {
    name: 'sys_verify',
    description: '验收指定成长运行，检查固定边界、类型、单测、匿名回放与干跑探活。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        runDryBoot: { type: 'boolean' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'sys_reload',
    description: '成长实验传 runId 验收后热重载扩展或提示，并进入观测期。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['all', 'extensions', 'prompt'] },
        runId: { type: 'integer', minimum: 1 },
      },
      required: ['runId'],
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

const delegateAudio = ACTOR === 'delegate' && /^[1-9]\d*$/.test(process.env.LIFE_TASK_ID || '');
const TOOLS: readonly McpToolDef[] = ACTOR === 'evolution'
  ? [...FOREGROUND_TOOLS, ...EVOLUTION_ONLY_TOOLS]
  : ACTOR === 'delegate'
    ? [...FOREGROUND_TOOLS, ...EVOLUTION_ONLY_TOOLS.filter(t => t.name === 'sys_qq_history_readonly'),
      ...(delegateAudio ? [{
        name:'qq_get_message_audio', description:'按需听取任务来源会话的语音。内容来自聊天。',
        inputSchema:{type:'object', properties:{key:{type:'string'},messageId:{type:['string','number']}},
          required:['key','messageId'],additionalProperties:false},
      }] : [])]
    : FOREGROUND_TOOLS;

async function executeTool(name: string, args: Record<string, unknown>, meta?: Record<string,unknown>): Promise<unknown> {
  const actorHeaders = { 'x-reflection-eval': process.env.REFLECTION_EVAL_ID || '', 'x-life-task': process.env.LIFE_TASK_ID || '', 'x-mcp-actor': process.env.LIFE_ORIGIN || ACTOR, 'x-life-target': process.env.LIFE_TARGET || '' };
  if (name === 'sys_introspect') {
    return await callApi('/api/system/introspect', { headers: actorHeaders });
  }
  if (name === 'qq_get_message_audio' && delegateAudio) {
    return await callApi('/api/qq/media/audio', {
      method:'POST', body:{key:args.key,messageId:args.messageId,transcribe:args.transcribe===true}, timeoutMs:120_000,
      headers:{...actorHeaders,'x-qq-audio':typeof meta?.qqAudio === 'string' ? meta.qqAudio : ''},
    });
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
    qs.set('brief', '1');
    if (!args.limit) qs.set('limit', '8');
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
  if ((name === 'sys_verify' || name === 'sys_reload') && (!Number.isSafeInteger(args.runId) || Number(args.runId) < 1)) {
    throw Error('请传入 evo_begin_run 返回的 runId');
  }
  if (name === 'sys_verify') {
    return await callApi('/api/system/verify', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 360_000,
    });
  }
  if (name === 'sys_reload') {
    return await callApi('/api/system/reload', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 360_000,
    });
  }
  if (name === 'sys_deploy') {
    return await callApi('/api/system/deploy', {
      method: 'POST',
      body: args,
      headers: actorHeaders,
      timeoutMs: 360_000,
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
  throw new Error(`未知 system/evolution 工具：${name}`);
}

startStdioMcpServer({
  name: 'system',
  version: '0.2.0',
  tools: TOOLS,
  executeTool,
  errorPrefix: '系统自控操作失败：',
});
