import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = process.env.LIFE_MCP_ACTOR === 'solo' ? 'solo' : 'foreground';
const callCompanionApi = createCompanionApiClient(ROOT);

const origin = process.env.LIFE_ORIGIN || ACTOR;
const TOOLS: readonly McpToolDef[] = [
  ...(origin === 'free_solo' ? [{
    name: 'self_next_solo', description: '安排下次独处，dueAt 为带时区的 ISO 时间，至少 15 分钟后。',
    inputSchema: { type: 'object' as const, properties: { dueAt: { type: 'string' }, reason: { type: 'string' } }, required: ['dueAt'] },
  }] : []),
  {
    name: 'self_state_get',
    description: '查看当下自记生活状态、待办预约、念头卡片与主动发话群白名单。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'self_state_update',
    description: '更新当下自然语言生活状态或近期关注点。',
    inputSchema: {
      type: 'object',
      properties: {
        statusText: { type: 'string', maxLength: 120, description: '当下状态短句' },
        focus: { type: 'string', maxLength: 80, description: '近期关注焦点' },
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
        title: { type: 'string', minLength: 1, maxLength: 100, description: '简短标题' },
        reason: { type: 'string', maxLength: 1200, description: '原因或上下文' },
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
        summary: { type: 'string', minLength: 1, maxLength: 400, description: '想法简述' },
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
    description: '异步派发日常后台子 Agent 执行多步调查、资料深查或排查（独立于自主成长），完成后自动回流结果。',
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
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_delegate_list',
    description: '列出近期日常后台委派任务及结果状态。',
    inputSchema: {
      type: 'object',
      properties: {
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
    headers: { 'x-mcp-actor': origin, 'x-life-target': process.env.LIFE_TARGET || '' },
    timeoutMs: opts.timeoutMs ?? 20_000,
  });
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (origin === 'free_solo' && name === 'self_next_solo') return callApi('/api/life/solo/next', { method: 'POST', body: args });
  if (name === 'self_state_get') {
    const [status, intents, thoughts] = await Promise.all([
      callApi('/api/life/status'),
      callApi('/api/life/intents?status=pending&limit=20'),
      callApi('/api/life/thoughts?status=ready&limit=15'),
    ]);
    return {
      now: new Date().toISOString(),
      state: status.state,
      proactiveAllowPrivate: status.proactiveAllowPrivate,
      proactiveAllowGroups: status.proactiveAllowGroups,
      ownerQQ: status.ownerQQ,
      pendingIntents: intents.items ?? [],
      readyThoughts: thoughts.items ?? [],
    };
  }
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
    if (args.limit != null) qs.set('limit', String(args.limit));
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
    return await callApi('/api/life/delegates', {
      method: 'POST',
      body: args,
      timeoutMs: 30_000,
    });
  }
  if (name === 'self_delegate_list') {
    const qs = args.limit != null ? `?limit=${encodeURIComponent(String(args.limit))}` : '';
    return await callApi(`/api/life/delegates${qs}`);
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
