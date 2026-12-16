import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = process.env.SYSTEM_MCP_ACTOR === 'evolution' ? 'evolution' : 'foreground';
const callApi = createCompanionApiClient(ROOT);

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'sys_introspect',
    description:
      '查看自身运行全景：当前前后双脑引擎与模型、agy 实时配额余量、Git HEAD 与脏状态、最小身份锚点、已挂载 extensions 器官列表、以及当前演进账本状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'sys_eval_query',
    description:
      '查询 SQLite eval_turns 留底（含完整工具调用、报错、耗时、gitCommit 与 roleHash 版本戳），用于排查问题或对比演进上线前后的真实表现。',
    inputSchema: {
      type: 'object',
      properties: {
        afterId: { type: 'integer', minimum: 0, description: '仅返回 id > afterId 的回合' },
        trigger: { type: 'string', description: '可选触发类型：qq-p1/qq-p2/qq-p3/webui/evolution/delegate 等' },
        gitCommit: { type: 'string', description: '可选按源码 commit 短哈希前缀过滤' },
        roleHash: { type: 'string', description: '可选按系统提示词版本哈希过滤' },
        flag: { type: 'string', description: '可选按异常标记过滤：tool_failed / error_stop / empty_reply / high_latency / possible_refusal' },
        reviewTag: { type: 'string', description: '可选按号主标评过滤：ok / refusal / ooc / typo / drift' },
        q: { type: 'string', description: '可选关键词搜索' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sys_qq_history_readonly',
    description:
      '【后台只读无痕反查】直接查阅指定 QQ 会话的近期或指定时段聊天记录（含自己发出消息前后的真实反应），绝不修改前台未读游标与上下文已读缓存。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '会话键，例如 group:123456 或 private:123456' },
        afterUnixSec: { type: 'integer', description: '可选起始 Unix 秒时间戳' },
        anchorMessageId: { type: 'string', description: '可选锚点消息 ID' },
        count: { type: 'integer', minimum: 1, maximum: 200, description: '默认 30' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_propose',
    description:
      '向持续自主演进账本登记一条新目标、能力点子、工程缺陷或体验痛点（所有回合含群聊均可安全调用；外部来源自动标记 trustOrigin=external 留待后台独立甄别）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120, description: '简明目标标题' },
        kind: { type: 'string', enum: ['bugfix', 'capability', 'refactor', 'persona', 'project', 'explore'], description: '默认 explore' },
        hypothesis: { type: 'string', maxLength: 2000, description: '观察到的现象/痛点、预期改进方向及理由' },
        nextStep: { type: 'string', maxLength: 1000, description: '建议的第一步可执行动作' },
        sourceScope: { type: 'string', description: '可选来源会话，如 group:xxx / private:xxx / webui' },
        priority: { type: 'integer', minimum: 1, maximum: 10, description: '优先级 1-10' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_list',
    description: '列出当前演进目标（goals）、实验运行记录（runs）与后台委派任务（delegates）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'all', 'queued', 'active', 'observing', 'completed', 'abandoned'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'evo_begin_run',
    description:
      '【仅 trusted】正式启动一项演进实验：前置冻结不可篡改的 acceptanceCriteria（验收条件），自动留存非 Git 资产快照（roles/config）；若 mode="worktree" 会自动基于当前 HEAD 建立隔离 git worktree 供安全修改核心源码。',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'integer', minimum: 1 },
        mode: { type: 'string', enum: ['worktree', 'hot_reload'], description: '改 src/ 核心代码用 worktree；纯新建 extensions 器官或改角色卡/提示词用 hot_reload' },
        acceptanceCriteria: { type: 'string', minLength: 10, maxLength: 2000, description: '必须预先写清可观察的成功/验收条件（创建后冻结不可降低标准）' },
        observationMinTurns: { type: 'integer', minimum: 1, maximum: 100, description: '上线后需观察的最少前台回合数，默认 10' },
      },
      required: ['goalId', 'mode', 'acceptanceCriteria'],
      additionalProperties: false,
    },
  },
  {
    name: 'evo_checkpoint',
    description:
      '【仅 trusted】保存当前演进目标的跨会话进度、下一步动作与下一拍调度节奏（continue 紧接继续 / wait 等待观察或事件 / idle 休息）；无活跃目标的巡检或休息回合可省略 goalId 仅设置下拍节奏。',
    inputSchema: {
      type: 'object',
      properties: {
        goalId: { type: 'integer', minimum: 1, description: '可选目标 ID；无活跃目标时可省略，仅更新下拍调度节奏' },
        status: { type: 'string', enum: ['queued', 'active', 'observing', 'completed', 'abandoned'] },
        progressNote: { type: 'string', maxLength: 3000, description: '本轮已完成内容与中间结论' },
        nextStep: { type: 'string', maxLength: 1000, description: '下一轮醒来直接执行的下一步' },
        pace: { type: 'string', enum: ['continue', 'wait', 'idle'], description: '下一拍节奏' },
        waitMinutes: { type: 'number', minimum: 1, maximum: 10080, description: 'pace=wait 时多少分钟后再醒来' },
        paceReason: { type: 'string', maxLength: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'evo_review',
    description:
      '【仅 trusted】对处于 observing 观测期的实验 Run 做出裁决：kept（有效固化）、extend_window（无负面但场景尚不足，柔性顺延观察窗）或 revert（退化/未达标，自动触发回滚）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        decision: { type: 'string', enum: ['kept', 'extend_window', 'revert'] },
        evidence: { type: 'string', minLength: 5, maxLength: 3000, description: '基于真实留底与反应写出的验收证据' },
        extendHours: { type: 'number', minimum: 1, maximum: 168, description: 'decision=extend_window 时顺延小时数，默认 24' },
      },
      required: ['runId', 'decision', 'evidence'],
      additionalProperties: false,
    },
  },
  {
    name: 'sys_verify',
    description:
      '【仅 trusted】在指定目录（默认主目录，或传 worktreeDir / runId）执行完整验证：保护边界校验 + tsc --noEmit + 全体单元测试 + 扩展测试 + 可选隔离干跑启动探活。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1, description: '可选，自动定位该 run 的隔离 worktree 目录' },
        targetDir: { type: 'string', description: '可选显式验证目录' },
        runDryBoot: { type: 'boolean', description: '是否执行隔离干跑启动探活，默认 true' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sys_reload',
    description:
      '【仅 trusted】0ms 零重启热生效：重新扫描挂载 extensions/ 动态器官、重载 prompts/core.md 与角色卡、或登记 hot_reload 实验 Run 进入 observing 观测期。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['all', 'extensions', 'prompt'], description: '默认 all' },
        runId: { type: 'integer', minimum: 1, description: '可选，将该 hot_reload 实验正式推入 observing 观测期' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sys_deploy',
    description:
      '【仅 trusted】事务级自部署：对指定 worktree Run 执行最终全量预检 → 在隔离分支提交候选 Commit → 校验主目录无人工未提交冲突 → 通知不死守护进程 Supervisor 执行 git merge --ff-only 与秒级热重启（带 20s 健康检查与崩溃自动回滚）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'integer', minimum: 1 },
        commitMessage: { type: 'string', minLength: 4, maxLength: 200, description: '清晰的 Git Commit 说明' },
      },
      required: ['runId', 'commitMessage'],
      additionalProperties: false,
    },
  },
  {
    name: 'sys_rollback',
    description:
      '【仅 trusted】一键回滚指定演进 Run（恢复配对的非 Git 角色卡/配置快照；若为 worktree 源码发布则通知 Supervisor 回退到 baseCommit 并重启）。',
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
  {
    name: 'sys_delegate',
    description:
      '【仅 trusted】在前台秒级异步派发一项后台重活/深度编码/整机调研任务（默认使用后台演进大脑，不阻塞当前聊天），完成后自动唤醒前台汇报结果。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        prompt: { type: 'string', minLength: 1, maxLength: 24000, description: '清晰任务书（目标、相关路径、验收标准）' },
        engine: { type: 'string', enum: ['grok', 'agy', 'native'], description: '可选指定执行引擎，留空走后台演进大脑配置' },
        model: { type: 'string', description: '可选指定模型' },
        cwd: { type: 'string', description: '可选工作目录，默认项目根目录' },
        notifyTargetKey: { type: 'string', description: '完成回报会话，如 webui / private:号主QQ' },
        conversationId: { type: 'string', description: '可选，续跑已有任务的会话 ID' },
        ignoreQuota: { type: 'boolean', description: '是否无视 agy 配额软预留线立即执行' },
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
  },
];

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
