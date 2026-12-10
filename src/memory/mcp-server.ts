import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'memory_index',
    description:
      '列出本地长期活页纸记忆目录（self.md、scopes/{group,private}-<id>.md、people/<userId>.md、diary/YYYY-MM.md）及大小/更新时间。传 scope 可仅看当前场合可见的笔记。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: '可选作用域过滤：self、group:<群号> 或 private:<QQ号>' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description:
      '整页读取指定长期活页纸笔记。读取 person:<QQ号> 时强烈建议附带当前 scope（group:<群号> 或 private:<QQ号>），只取基本印象与当前场合小节，避免跨群串台。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '目标：self、group:<群号>、private:<QQ号>、person:<QQ号> 或 diary:<YYYY-MM>',
        },
        scope: { type: 'string', description: '可选作用域过滤：self、group:<群号> 或 private:<QQ号>' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description:
      '按关键词检索本地长期记忆与月度记录。交流涉及跨天旧事、约定、偏好或对方问“还记得吗”时主动调用；建议在群聊/私聊里传 scope 避免跨场合泄漏。若命中带 (id:<messageId>) 的旧事件且需看原话，可用 qq_get_conversation_history 按锚点回查。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 400, description: '关键词（空格分隔多词）' },
        scope: { type: 'string', description: '可选作用域过滤：self、group:<群号> 或 private:<QQ号>' },
        kind: { type: 'string', enum: ['self', 'scope', 'person', 'diary'], description: '可选文档分类' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '最多返回篇数，默认 10' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_note',
    description:
      '向指定活页纸追加一条带日期的简短笔记。仅用于当下明确要求“记住这个”或立刻需要落盘的重要约定/结论；常规日常对话无需打断节奏，留给后台夜间爬楼统一整理。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '目标：self、group:<群号>、private:<QQ号>、person:<QQ号> 或 diary:<YYYY-MM>',
        },
        text: { type: 'string', minLength: 1, maxLength: 1200, description: '精炼的单条事实/约定/偏好（不含凭据密钥）' },
        scope: { type: 'string', description: '写入 person:<QQ号> 或 diary:<YYYY-MM> 时必填当前来源：self、group:<群号> 或 private:<QQ号>' },
      },
      required: ['target', 'text'],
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

async function callApi(apiPath: string, init: RequestInit = {}): Promise<unknown> {
  const token = getConsoleToken();
  const res = await fetch(`${getApiBase()}${apiPath}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { 'x-console-token': token } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok === false) {
    throw new Error(typeof body.error === 'string' && body.error ? body.error : `HTTP ${res.status}`);
  }
  return Object.hasOwn(body, 'result') ? body.result : body;
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  if (name === 'memory_index') {
    const qs = args.scope ? `?scope=${encodeURIComponent(String(args.scope))}` : '';
    const result = await callApi(`/api/memory/index${qs}`);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  if (name === 'memory_read') {
    const result = await callApi('/api/memory/read', { method: 'POST', body: JSON.stringify(args) });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  if (name === 'memory_search') {
    const result = await callApi('/api/memory/search', { method: 'POST', body: JSON.stringify(args) });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  if (name === 'memory_note') {
    const result = await callApi('/api/memory/note', { method: 'POST', body: JSON.stringify(args) });
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  throw new Error(`未知记忆工具：${name}`);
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
        serverInfo: { name: 'memory', version: '0.2.0' },
      },
    });
    return;
  }
  if (method === 'ping') { sendFrame({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') { sendFrame({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return; }
  if (method === 'tools/call') {
    const toolName = String(params.name ?? '');
    const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    try {
      const result = await executeTool(toolName, toolArgs);
      sendFrame({ jsonrpc: '2.0', id, result });
    } catch (err) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `长期记忆操作失败：${err instanceof Error ? err.message : String(err)}` }], isError: true },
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
