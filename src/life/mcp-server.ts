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
    name: 'self_workspace', description: '只读工作区相对路径。按行读，递归搜，start 从 1 或 next 续查。',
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
    description: '近况、独处、待办和联系范围。外部仅见本场合可分享经历。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'self_state_update',
    description: '更新近况。外部只提候选。',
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
    description: '预约提醒、跟进、活动或后台定时。dueAt 与 inMinutes 二选一。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['reminder', 'followup', 'activity', 'solo'] },
        title: { type: 'string', minLength: 1, maxLength: 100 },
        reason: { type: 'string', maxLength: 1200 },
        targetKey: { type: 'string', description: 'private:QQ号、group:群号或 webui' },
        dueAt: { type: 'string', description: '带时区 ISO 时间' },
        inMinutes: { type: 'number', minimum: 0, maximum: 525600 },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_schedule_list',
    description: '查预约，默认 pending。',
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
    description: '完成或取消预约。',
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
    description: '留念头给前台择机分享。',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 400 },
        targetKey: { type: 'string', description: '默认号主私聊' },
        mood: { type: 'string', maxLength: 40 },
        kind: { type: 'string', enum: ['share', 'activity', 'checkin'] },
        ttlHours: { type: 'number', minimum: 0.25, maximum: 168 },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_thought_resolve',
    description: '标记念头已发或略过。',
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
    name: 'self_draw',
    description: 'agy 后台绘图。参考图传公网图片直链、本会话 qqimg: 或成品路径。另用 qq_send_image 发图。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' }, prompt: { type: 'string' }, aspectRatio: { type: 'string' },
        referencePaths: { type: 'array', items: { type: 'string' } },
        baseId: { type: 'integer', description: '续画任务号，默认沿用参考图，[] 清空' },
        ...(origin === 'foreground' ? {
          requestMessageId: { type: 'string', description: '委托原消息 id: 或 seq:' },
          ack: { type: 'string', description: 'QQ 先接一句，本轮已接可省' },
          continueTurn: { type: 'boolean', description: 'QQ 接单即结束，另有操作时设 true' },
        } : {}),
      },
      required: ['prompt'], additionalProperties: false,
    },
  },
  {
    name: 'self_delegate',
    description: '委派调查、本机操作、PowerShell、只读查 QQ。向发起者回报。自身缺陷用 evo_propose。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        prompt: { type: 'string', minLength: 1, maxLength: 24000 },
        engine: { type: 'string', enum: ['grok', 'agy', 'agy-acp', 'native'] },
        model: { type: 'string' },
        cwd: { type: 'string' },
        ...(origin === 'foreground' ? {
          ack: { type: 'string', description: 'QQ 先接一句，本轮已接可省' },
          notifyTargetKey: { type: 'string', description: '控制台可指定回报场合' },
        } : {}),
        resumeId: { type: 'integer', minimum: 0, description: '续做填旧编号，否则 0' },
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_delegate_list',
    description: '按 id 查结果、等待或取消委派。前台查绘图立即返回进度，完成后另行回报。',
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

function drawingReceipt(raw: unknown, prompt?: unknown) {
  if (!raw) return;
  const { requestMessageId, requesterId, requestText, referencePaths, referenceCheck, originalId, previousId, aspectRatio,
    outputPath, width, height, deliveryStatus, sentMessageId, deliveryError } =
    raw as Record<string, unknown>;
  return { requestMessageId, requesterId, previousId, originalId, referenceCheck, outputPath, width, height, deliveryStatus, sentMessageId, deliveryError,
    ...(typeof prompt === 'string' && {requestText,referencePaths,aspectRatio,prompt:prompt.slice(0,8000)}) };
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
  if (name === 'self_delegate' || name === 'self_draw') {
    const result = await callApi(name === 'self_draw' ? '/api/life/drawings' : '/api/life/delegates', { method: 'POST', body: args, timeoutMs: 30_000 });
    if (!result.started) throw Error(String(result.error));
    const { id, status, replyTarget, drawing } = result.task as Record<string, unknown>;
    return { id, status, phase: result.phase, reused: result.reused, replyTarget, drawing: drawingReceipt(drawing), acknowledged: result.acknowledged, sentAck: result.sentAck };
  }
  if (name === 'self_delegate_list') {
    if (args.cancel) return callApi('/api/life/delegates/cancel', { method: 'POST', body: { id: args.id } });
    const qs = new URLSearchParams({ limit: String(args.limit ?? 8) });
    if (args.id) qs.set('id', String(args.id));
    if (args.waitSec) qs.set('waitSec', String(args.waitSec));
    const data = await callApi('/api/life/delegates?' + qs, { timeoutMs: 65_000 });
    const items = data.items as Array<Record<string, unknown>>;
    return { items: items.map(({ id, title, status, phase, parentTaskId, summary, errorText, review, drawing, prompt }) =>
      ({ id, title, status, phase, parentTaskId: parentTaskId || undefined,
        drawing: args.id ? drawingReceipt(drawing,prompt) : undefined,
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
