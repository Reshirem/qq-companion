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
    name: 'web_search',
    description:
      '联网搜索最新资料、新闻、攻略、梗或百科信息（后台已按配置自动优先 Tavily → DeepSeek → Bing 路由并控制返回精简度，直接调用即可）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 300, description: '搜索关键词或自然语言问题' },
        maxResults: { type: 'integer', minimum: 1, maximum: 10, description: '可选，默认 5 条' },
        topic: { type: 'string', enum: ['general', 'news'], description: '默认 general；查近期新闻时可传 news' },
        timeRange: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '可选时效过滤（Tavily 支持）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'web_fetch',
    description:
      '读取指定公网网页链接（http/https）的精简正文，适合打开群友分享的链接或搜索结果里的具体页面；遇到动态渲染或反爬页会自动走 Tavily 提取。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 8, description: '目标公网网页 URL（http:// 或 https://）' },
        maxChars: { type: 'integer', minimum: 500, maximum: 12000, description: '可选最大返回字数，默认 5000' },
      },
      required: ['url'],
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

async function callApi(apiPath: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const token = getConsoleToken();
  const res = await fetch(`${getApiBase()}${apiPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000),
  });
  const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : `HTTP ${res.status}`);
  return parsed;
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (name === 'web_search') {
    const data = await callApi('/api/web/search', args);
    return { content: [{ type: 'text', text: JSON.stringify(data.result ?? data) }] };
  }
  if (name === 'web_fetch') {
    const data = await callApi('/api/web/fetch', args);
    return { content: [{ type: 'text', text: JSON.stringify(data.result ?? data) }] };
  }
  return { isError: true, content: [{ type: 'text', text: `未知联网工具：${name}` }] };
}

function sendRpc(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: Record<string, unknown>;
  try {
    req = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = req.id;
  const method = String(req.method ?? '');
  const params = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;

  if (id === undefined) return;

  if (method === 'initialize') {
    sendRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'qq-companion-web', version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    sendRpc({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const name = String(params.name ?? '');
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    executeTool(name, args)
      .then((result) => sendRpc({ jsonrpc: '2.0', id, result }))
      .catch((err: unknown) =>
        sendRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `联网工具失败：${err instanceof Error ? err.message : String(err)}` }],
          },
        }),
      );
    return;
  }

  sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
});
