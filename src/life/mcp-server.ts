import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = process.env.LIFE_MCP_ACTOR === 'solo' ? 'solo' : 'foreground';
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'self_state_get',
    description:
      '查看自己当前的自然语言状态、待办预约（self_intents）、待交接念头（self_thoughts）以及允许主动开新话题的群白名单元数据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'self_state_update',
    description:
      '用一两句自然的口语更新自己当下的状态或正在琢磨的小事（会轻量附在后续唤醒的时间头里，用于保持连续生活感）。',
    inputSchema: {
      type: 'object',
      properties: {
        statusText: { type: 'string', maxLength: 120, description: '当下状态，例如“刚翻了会儿新游戏评价，挺有意思”' },
        focus: { type: 'string', maxLength: 80, description: '可选，近期在追的话题或活动焦点' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'self_schedule_create',
    description:
      '给自己定一个未来的内部提醒/预约，或立刻把后台任务派给自主活动（inMinutes=0）。答应别人的事用 reminder（兑现承诺，不受主动开话题群白名单限制）；事后关心用 followup；跨天活动节点用 activity；独自查资料/写笔记/动手写代码与开发协作（含查 agy 额度与进度）用 solo。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['reminder', 'followup', 'activity', 'solo'], description: '默认 reminder' },
        title: { type: 'string', minLength: 1, maxLength: 100, description: '简短标题，例如“喊哥哥打本”或“写个倒计时小工具”' },
        reason: { type: 'string', maxLength: 1200, description: '醒来或后台执行时的具体原因、需求摘要或上下文线索' },
        targetKey: { type: 'string', description: '可选目标会话（private:QQ号、group:群号 或 webui；kind=solo 若是替对方交办任务以便回报请填原会话，纯独处自查留空）' },
        dueAt: { type: 'string', description: '触发时间 ISO 8601（带时区如 2026-12-13T19:45:00+08:00），与 inMinutes 二选一' },
        inMinutes: { type: 'number', minimum: 0, maximum: 525600, description: '多少分钟后触发（传 0 立即触发），与 dueAt 二选一' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_schedule_list',
    description: '列出自己的预约提醒列表（默认只看 pending 待触发项）。',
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
    description: '将指定 ID 的预约标记为已完成（done）或取消（canceled）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['done', 'canceled'], description: '默认 canceled' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_thought_push',
    description:
      '在独处逛网/整理笔记后，如果真的攒出值得分享或发起小活动的念头，提交一张简短念头卡片（≤ 400 字，别抄大段网页正文）交由前台在合适时机决定是否发出；没什么想说的就不要硬推。',
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 1, maxLength: 400, description: '浓缩后的想法或想吐槽的点（口语简述）' },
        targetKey: { type: 'string', description: '可选建议对象（private:QQ号、group:群号，留空默认号主私聊）' },
        mood: { type: 'string', maxLength: 40, description: '可选当下情绪/语气提示，例如“觉得好玩”“想吐槽”' },
        kind: { type: 'string', enum: ['share', 'activity', 'checkin'], description: '默认 share' },
        ttlHours: { type: 'number', minimum: 0.25, maximum: 168, description: '可选有效小时数，过期自动失效' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'self_thought_resolve',
    description: '将已交接给前台的念头卡片标记为已发送（sent）或略过（dismissed）。',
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
];

function readConfigRaw(): Record<string, unknown> {
  try {
    let raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function getApiBase(): string {
  const envPort = Number(process.env.QQ_COMPANION_PORT);
  const cfgPort = Number(readConfigRaw().port);
  const port = Number.isInteger(envPort) && envPort > 0 ? envPort : (Number.isInteger(cfgPort) && cfgPort > 0 ? cfgPort : 3200);
  return `http://127.0.0.1:${port}`;
}

function getConsoleToken(): string {
  const configured = String(readConfigRaw().consoleToken ?? '').trim();
  if (TOKEN_RE.test(configured)) return configured;
  try {
    const token = fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
    if (TOKEN_RE.test(token)) return token;
  } catch {}
  return '';
}

async function callApi(apiPath: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const token = getConsoleToken();
  const headers: Record<string, string> = {
    ...(token ? { 'x-console-token': token } : {}),
    ...(init.body ? { 'content-type': 'application/json' } : {}),
  };
  const res = await fetch(`${getApiBase()}${apiPath}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : `HTTP ${res.status}`);
  return parsed;
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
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
      body: JSON.stringify({ ...args, updatedBy: ACTOR }),
    });
  }
  if (name === 'self_schedule_create') {
    return await callApi('/api/life/intents', {
      method: 'POST',
      body: JSON.stringify({ ...args, createdBy: ACTOR }),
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
      body: JSON.stringify({ id: args.id, status: args.status === 'done' ? 'done' : 'canceled' }),
    });
  }
  if (name === 'self_thought_push') {
    return await callApi('/api/life/thoughts', {
      method: 'POST',
      body: JSON.stringify(args),
    });
  }
  if (name === 'self_thought_resolve') {
    return await callApi('/api/life/thoughts/resolve', {
      method: 'POST',
      body: JSON.stringify(args),
    });
  }
  throw new Error(`未知 life 工具：${name}`);
}

function sendFrame(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  const id = msg.id;
  const method = String(msg.method ?? '');
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'life', version: '0.1.0' },
      },
    });
    return;
  }
  if (method === 'ping') {
    sendFrame({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    sendFrame({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const toolName = String(params.name ?? '');
    const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    try {
      const data = await executeTool(toolName, toolArgs);
      sendFrame({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
      });
    } catch (err) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `调用失败：${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        },
      });
    }
    return;
  }
  sendFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    void handleRequest(JSON.parse(trimmed) as Record<string, unknown>);
  } catch {}
});
