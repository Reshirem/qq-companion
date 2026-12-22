import path from 'node:path';
import { inspectWorkspace } from './workspace.ts';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = (process.env.LIFE_MCP_ACTOR || 'foreground') === 'foreground' ? 'foreground' : 'solo';
const callCompanionApi = createCompanionApiClient(ROOT);

const origin = process.env.LIFE_ORIGIN || process.env.LIFE_MCP_ACTOR || ACTOR;
const TOOLS: readonly McpToolDef[] = [
  ...(origin === 'foreground' ? [{
    name: 'self_workspace', description: '只读工作区和交付物。path 相对工作区。read 按行，search 递归搜文本，start 从 1 或 next 续查。',
    inputSchema: { type: 'object' as const, properties: {
      action: { type: 'string', enum: ['list','stat','read','search'] },
      path: { type: 'string' }, query: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' },
    }, required: ['action'], additionalProperties: false },
  }] : []),
  ...(origin === 'free_solo' ? [{
    name: 'self_next_solo', description: '安排下次独处，dueAt 为带时区的 ISO 时间，至少 15 分钟后。',
    inputSchema: { type: 'object' as const, properties: { dueAt: { type: 'string' }, reason: { type: 'string' } }, required: ['dueAt'] },
  }, {
    name: 'self_candidate_list', description: '查看私人候选，传 id 读缘由和进展。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'integer', minimum: 1 },
        kind: { type: 'string', enum: ['interest', 'state', 'all'] },
        status: { type: 'string', enum: ['candidate', 'active', 'paused', 'dismissed', 'done', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  }, {
    name: 'self_candidate_decide', description: '决定私人候选的去留或补充下一步。',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['active', 'paused', 'dismissed', 'done'] },
        rationale: { type: 'string', maxLength: 600 },
        nextStep: { type: 'string', maxLength: 300 },
        detail: { type: 'string', maxLength: 600 },
      },
      required: ['id', 'status'],
      additionalProperties: false,
    },
  }] : []),
  {
    name: 'self_state_get',
    description: '回想近况、关注点和上次独处，查看待办数量与联系范围。外部仅返回本会话可分享的经历。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'self_state_update',
    description: '更新生活状态或关注点。外部场合仅提交候选。',
    inputSchema: {
      type: 'object',
      properties: {
        statusText: { type: 'string', maxLength: 120 },
        focus: { type: 'string', maxLength: 80 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'self_schedule_create',
    description: '创建内部预约提醒（reminder 承诺提醒 / followup 事后关心 / activity 活动 / solo 后台定时；dueAt 与 inMinutes 二选一）。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['reminder', 'followup', 'activity', 'solo'] },
        title: { type: 'string', minLength: 1, maxLength: 100 },
        reason: { type: 'string', maxLength: 1200 },
        targetKey: { type: 'string', description: '目标会话：private:QQ号 / group:群号 / webui' },
        dueAt: { type: 'string', description: 'ISO 8601 触发时间（带时区）' },
        inMinutes: { type: 'number', minimum: 0, maximum: 525600, description: '多少分钟后触发（0 立即）' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_schedule_list',
    description: '列出预约提醒（默认 pending）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'triggered', 'done', 'canceled', 'expired', 'all'] },
        kind: { type: 'string', enum: ['reminder', 'followup', 'activity', 'solo', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'self_schedule_cancel',
    description: '将预约标记为已完成（done）或取消（canceled）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['done', 'canceled'] },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_thought_push',
    description: '提交一条简短念头卡片（≤400 字）交前台择机分享。',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 400 },
        targetKey: { type: 'string', description: '可选目标会话（留空默认号主私聊）' },
        mood: { type: 'string', maxLength: 40, description: '语气提示' },
        kind: { type: 'string', enum: ['share', 'activity', 'checkin'] },
        ttlHours: { type: 'number', minimum: 0.25, maximum: 168 },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_thought_resolve',
    description: '将念头卡片标记为已发送（sent）或略过（dismissed）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['sent', 'dismissed'] },
      },
      required: ['id', 'status'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_delegate',
    description: '委派调查或本机操作，可执行 PowerShell、只读查 QQ。结果交还发起者，续做传 resumeId。上报自身缺陷用 evo_propose。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        prompt: { type: 'string', minLength: 1, maxLength: 24000, description: '问题、必要线索和需要核实的证据' },
        engine: { type: 'string', enum: ['grok', 'agy', 'native'] },
        model: { type: 'string' },
        cwd: { type: 'string' },
        ...(origin === 'foreground' ? {
          ack: { type: 'string', description: 'QQ 聊天先发给原场合的一句话，本轮已接话可省略' },
          notifyTargetKey: { type: 'string', description: '控制台可指定回报场合' },
        } : {}),
        resumeId: { type: 'integer', minimum: 0, description: '新任务填 0，续做才填旧编号' },
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_delegate_list',
    description: '查委派进度。传 id 取结果，可等待 waitSec 秒或用 cancel 取消任务及其子任务。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1 },
        waitSec: { type: 'integer', minimum: 0, maximum: 60 },
        cancel: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
];

async function callApi(
  apiPath: string,
  opts: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<Record<string, unknown>> {
  return await callCompanionApi<Record<string, unknown>>(apiPath, {
    method: opts.method,
    body: opts.body,
    headers: { 'x-mcp-actor': origin, 'x-life-task': process.env.LIFE_TASK_ID || '', 'x-life-target': process.env.LIFE_TARGET || '' },
    timeoutMs: opts.timeoutMs ?? 20_000,
  });
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (origin === 'free_solo' && name === 'self_next_solo') return callApi('/api/life/solo/next', { method: 'POST', body: args });
  if (origin === 'foreground' && name === 'self_workspace') {
    return inspectWorkspace(path.join(ROOT,'state','workspace'),args);
  }
  if (origin === 'free_solo' && name === 'self_candidate_list') {
    const qs = new URLSearchParams();
    if (args.id) qs.set('id', String(args.id));
    if (args.kind && args.kind !== 'all') qs.set('kind', String(args.kind));
    if (args.status && args.status !== 'all') qs.set('status', String(args.status));
    qs.set('limit', String(args.limit ?? 20));
    return callApi(`/api/life/candidates?${qs}`);
  }
  if (origin === 'free_solo' && name === 'self_candidate_decide') {
    return callApi('/api/life/candidates/decide', { method: 'POST', body: args });
  }
  if (name === 'self_state_get') return callApi('/api/life/state');
  if (name === 'self_state_update') {
    return await callApi('/api/life/state', {
      method: 'POST',
      body: { ...args, updatedBy: ACTOR },
    });
  }
  if (name === 'self_schedule_create') {
    return await callApi('/api/life/intents', {
      method: 'POST',
      body: { ...args, createdBy: ACTOR },
    });
  }
  if (name === 'self_schedule_list') {
    const qs = new URLSearchParams();
    qs.set('status', String(args.status ?? 'pending'));
    if (args.kind) qs.set('kind', String(args.kind));
    qs.set('limit', String(args.limit ?? 8));
    return await callApi(`/api/life/intents?${qs}`);
  }
  if (name === 'self_schedule_cancel') {
    return await callApi('/api/life/intents/update', {
      method: 'POST',
      body: { id: args.id, status: args.status === 'done' ? 'done' : 'canceled' },
    });
  }
  if (name === 'self_thought_push') {
    return await callApi('/api/life/thoughts', {
      method: 'POST',
      body: args,
    });
  }
  if (name === 'self_thought_resolve') {
    return await callApi('/api/life/thoughts/resolve', {
      method: 'POST',
      body: args,
    });
  }
  if (name === 'self_delegate') {
    const result = await callApi('/api/life/delegates', { method: 'POST', body: args, timeoutMs: 30_000 });
    if (!result.started) throw Error(String(result.error));
    const { id, status, replyTarget } = result.task as Record<string, unknown>;
    return { id, status, phase: result.phase, reused: result.reused, replyTarget, acknowledged: result.acknowledged, sentAck: result.sentAck };
  }
  if (name === 'self_delegate_list') {
    if (args.cancel) return callApi('/api/life/delegates/cancel', { method: 'POST', body: { id: args.id } });
    const qs = new URLSearchParams({ limit: String(args.limit ?? 8) });
    if (args.id) qs.set('id', String(args.id));
    if (args.waitSec) qs.set('waitSec', String(args.waitSec));
    const data = await callApi('/api/life/delegates?' + qs, { timeoutMs: 65_000 });
    const items = data.items as Array<Record<string, unknown>>;
    return { items: items.map(({ id, title, status, phase, parentTaskId, summary, errorText, review }) =>
      ({ id, title, status, phase, parentTaskId: parentTaskId || undefined,
        consumed: data.consumed || undefined,
        review: data.consumed ? review : undefined,
        result: String(summary || errorText || '').slice(0, args.id ? 8000 : 160) })) };
  }
  throw new Error(`未知 life 工具：${name}`);
}

startStdioMcpServer({
  name: 'life',
  version: '0.2.0',
  tools: TOOLS,
  executeTool,
  errorPrefix: '调用失败：',
});
