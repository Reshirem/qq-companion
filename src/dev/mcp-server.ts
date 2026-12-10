import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const DEFAULT_NOTIFY_KEY = String(process.env.DEV_DEFAULT_NOTIFY_KEY ?? '').trim();
const DEFAULT_INTENT_ID = Math.max(0, Math.round(Number(process.env.DEV_INTENT_ID ?? 0) || 0));
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'agy_usage',
    description:
      '查询本机 Antigravity CLI (agy) 当前配额余量（Gemini 与 Claude/GPT 两组 × 5h/周窗口、精确 reset_time），以及当前配置模型是否低于设定软阈值。启动 agy_run 前建议先调用一次。',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'true 强制跳过短缓存实时查询，默认 false' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agy_run',
    description:
      '异步启动一个后台 agy CLI 开发任务（立即返回 jobId，不阻塞当前会话；完成后自动回流结果）。优先使用策略：凡涉及写功能代码、做页面/工具/原型（含 MVP）、改已有仓库、安装构建或复杂排查部署，默认先查 agy_usage，余量充足就交给本工具异步完成，避免在当前会话输出大段代码；仅改几行配置/笔记、查状态或几十行内小片段时自己顺手做。prompt 请写成简洁任务书（目标、目录/已有文件路径、关键约束、验收标准），勿粘贴整段闲聊历史。模型与权限模式由用户在控制台统一配置。若配额低于软阈值，默认先返回警告与 reset_time 而不扣额度；确认仍要立即执行时传 ignoreQuotaWarning=true。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120, description: '简短任务标题' },
        prompt: { type: 'string', minLength: 1, maxLength: 24000, description: '结构化简短任务书（目标、目录/已有文件、约束、验收标准）' },
        cwd: { type: 'string', description: '可选工作目录：留空落默认项目根目录；相对路径解析到该目录下；绝对路径允许任意本机目录' },
        conversationId: { type: 'string', description: '可选，传入已有 agy 任务的 conversationId 以续跑/追改' },
        ignoreQuotaWarning: { type: 'boolean', description: '仅在已看过配额软警告且确认仍需立即执行时传 true' },
        notifyTargetKey: { type: 'string', description: '可选完成回报目标会话（private:QQ号、group:群号 或 webui）；留空默认继承当前交办来源，纯独处立项留空转念头卡片' },
      },
      required: ['title', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_status',
    description: '查询指定 agy 开发任务的状态、conversationId、耗时、token 用量、摘要与可选日志尾部。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'integer', minimum: 1 },
        includeLog: { type: 'boolean', description: '是否附带最近日志尾部，默认 false' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'agy_list',
    description: '列出近期的 agy 后台开发任务（默认返回最近 10 条）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'running', 'completed', 'failed', 'canceled', 'timeout', 'interrupted'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'agy_cancel',
    description: '中止一个正在运行的 agy 后台开发任务。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'integer', minimum: 1 },
      },
      required: ['jobId'],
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

function getPort(): number {
  const fromEnv = Number(process.env.QQ_COMPANION_PORT);
  if (Number.isInteger(fromEnv) && fromEnv >= 1024 && fromEnv <= 65535) return fromEnv;
  const fromCfg = Number(readConfigRaw().port);
  if (Number.isInteger(fromCfg) && fromCfg >= 1024 && fromCfg <= 65535) return fromCfg;
  return 3200;
}

function getConsoleToken(): string {
  const fromEnv = String(process.env.QQ_COMPANION_TOKEN ?? '').trim();
  if (TOKEN_RE.test(fromEnv)) return fromEnv;
  const fromCfg = String(readConfigRaw().consoleToken ?? '').trim();
  if (TOKEN_RE.test(fromCfg)) return fromCfg;
  try {
    const t = fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
    if (TOKEN_RE.test(t)) return t;
  } catch {}
  throw new Error('无法读取 consoleToken，请确认 qq-companion 正在运行');
}

async function callApi(
  endpoint: string,
  init: { method?: string; body?: unknown } = {},
  timeoutMs = 30_000,
): Promise<unknown> {
  const token = getConsoleToken();
  const url = `http://127.0.0.1:${getPort()}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        'X-Console-Token': token,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const errObj = parsed as { error?: string };
      throw new Error(errObj?.error || `HTTP ${res.status}`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (name === 'agy_usage') {
    const qs = args.refresh === true ? '?refresh=true' : '';
    const data = await callApi(`/api/dev/usage${qs}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'agy_run') {
    const notifyTargetKey =
      args.notifyTargetKey !== undefined ? String(args.notifyTargetKey ?? '').trim() : DEFAULT_NOTIFY_KEY;
    const data = await callApi('/api/dev/jobs', {
      method: 'POST',
      body: {
        actor: 'solo',
        title: args.title,
        prompt: args.prompt,
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.conversationId !== undefined ? { conversationId: args.conversationId } : {}),
        ...(args.ignoreQuotaWarning === true ? { ignoreQuotaWarning: true } : {}),
        notifyTargetKey,
        intentId: DEFAULT_INTENT_ID,
      },
    });
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'agy_status') {
    const id = Math.round(Number(args.jobId));
    if (!Number.isInteger(id) || id <= 0) throw new Error('无效的 jobId');
    const data = (await callApi(`/api/dev/jobs/${id}`)) as { job?: Record<string, unknown> };
    if (data?.job && args.includeLog !== true) {
      const { logTail: _omit, ...rest } = data.job;
      return { content: [{ type: 'text', text: JSON.stringify({ job: rest }, null, 2) }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'agy_list') {
    const qs = new URLSearchParams();
    if (args.status) qs.set('status', String(args.status));
    qs.set('limit', String(args.limit ?? 10));
    const data = await callApi(`/api/dev/jobs?${qs}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  if (name === 'agy_cancel') {
    const id = Math.round(Number(args.jobId));
    if (!Number.isInteger(id) || id <= 0) throw new Error('无效的 jobId');
    const data = await callApi(`/api/dev/jobs/${id}/cancel`, { method: 'POST', body: {} });
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  }
  throw new Error(`未知工具：${name}`);
}

let outputMode: 'lsp' | 'ndjson' = 'ndjson';

function sendFrame(payload: unknown): void {
  const json = JSON.stringify(payload);
  if (outputMode === 'lsp') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  const id = msg.id;
  const method = String(msg.method ?? '');
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05';
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'qq-companion-dev', version: '0.1.0' },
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
    const toolArgs = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;
    try {
      const result = await executeTool(toolName, toolArgs);
      sendFrame({ jsonrpc: '2.0', id, result });
    } catch (err) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `错误：${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        },
      });
    }
    return;
  }
  sendFrame({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

let modeLocked = false;
let lspBuffer = Buffer.alloc(0);

function pumpLsp(): void {
  while (true) {
    const headerEnd = lspBuffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const header = lspBuffer.slice(0, headerEnd).toString('utf8');
    const m = /content-length:\s*(\d+)/i.exec(header);
    if (!m) {
      lspBuffer = lspBuffer.slice(headerEnd + 4);
      continue;
    }
    const len = Number(m[1]);
    const total = headerEnd + 4 + len;
    if (lspBuffer.length < total) return;
    const body = lspBuffer.slice(headerEnd + 4, total).toString('utf8');
    lspBuffer = lspBuffer.slice(total);
    try {
      const msg = JSON.parse(body) as Record<string, unknown>;
      void handleRequest(msg);
    } catch {}
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!modeLocked) {
    const t = line.trim();
    if (!t) return;
    if (/^content-length:/i.test(t)) {
      modeLocked = true;
      outputMode = 'lsp';
      rl.pause();
      lspBuffer = Buffer.from(`${line}\r\n`, 'utf8');
      process.stdin.on('data', (chunk: Buffer) => {
        lspBuffer = Buffer.concat([lspBuffer, chunk]);
        pumpLsp();
      });
      return;
    }
    modeLocked = true;
    outputMode = 'ndjson';
  }
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    void handleRequest(msg);
  } catch {}
});
