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

const MEMORY_COMMON_PROPS = {
  content: { type: 'string', minLength: 1, maxLength: 20_000, description: '要保存的完整记忆，写清来源、说话人、关键事实与确定程度' },
  tags: { type: 'array', items: { type: 'string', maxLength: 80 }, maxItems: 20, description: '可选检索标签' },
  participants: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 20, description: '可选涉及的人或主体' },
  observedAt: { type: 'string', description: '可选 ISO 观察时间' },
  sourceContext: { type: 'string', maxLength: 2000, description: '来源上下文；涉及 QQ 时写明 group:群号 或 private:QQ号 及相关说话人' },
  confidence: { type: 'string', enum: ['firsthand', 'reported', 'inferred', 'uncertain'], description: '可信程度' },
  evidenceReferences: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 20, description: '相关消息 ID 或事件定位' },
  externalId: { type: 'string', maxLength: 500, description: '可选稳定外部 ID（重试去重）' },
};

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'memory_search',
    description:
      '按自然语言检索 A_Memorix 长期记忆。交流涉及过去经历、约定、偏好或对方问“还记得吗”时主动检索，必要时用 memory_read 核对原记录；不必每条消息都查。记忆用于自己理解，不跨群/跨私聊泄露其他场合的隐私。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 2000, description: '自然语言问题或关键词；仅按时间检索（SEARCH_MODE_TIME）时可省略' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回条数，默认 8' },
        origin: { type: 'string', enum: ['qq', 'assistant'], description: '按来源筛选：qq 或 assistant；省略时两类都查' },
        mode: {
          type: 'string',
          enum: ['SEARCH_MODE_SEARCH', 'SEARCH_MODE_TIME', 'SEARCH_MODE_HYBRID'],
          description: '普通内容检索用 SEARCH_MODE_SEARCH；TIME / HYBRID 需至少提供 timeStart 或 timeEnd',
        },
        timeStart: { type: 'string', description: '可选 ISO 起始时间' },
        timeEnd: { type: 'string', description: '可选 ISO 结束时间' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_save',
    description:
      '将值得长期保留的信息写入长期记忆（如稳定喜好、重要近况、约定、新认识的人或新收获；临时寒暄不存）。存之前先 memory_search 查同题旧记录，已有则优先用 memory_replace 更新合并。',
    inputSchema: {
      type: 'object',
      properties: {
        ...MEMORY_COMMON_PROPS,
        origin: { type: 'string', enum: ['qq', 'assistant'], description: '来源类别：qq（从 QQ 对话读到）或 assistant（自身经历与待办），默认 assistant' },
        supersedes: { type: 'string', maxLength: 300, description: '可选被明确更正的旧 memoryId（保留追溯关系，不自动删旧记录）' },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_replace',
    description:
      '更新过时事实，或将同主题同来源的 1～10 条碎片合并为一条完整记忆。先用 memory_search + memory_read 确认真实 memoryId。严禁跨 QQ 群/私聊合并。保存新记忆后删除旧记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        ...MEMORY_COMMON_PROPS,
        memoryIds: {
          oneOf: [
            { type: 'string', minLength: 1, maxLength: 300 },
            { type: 'array', items: { type: 'string', minLength: 1, maxLength: 300 }, minItems: 1, maxItems: 10 },
          ],
          description: '已核实的旧 memoryId（单个字符串或 1～10 个 ID 数组）',
        },
        origin: { type: 'string', enum: ['qq', 'assistant'], description: '省略时继承第一条旧记录的来源' },
        reason: { type: 'string', maxLength: 500, description: '更正或合并原因' },
      },
      required: ['content', 'memoryIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: '按 memoryId 读取指定长期记忆的完整内容与来源元数据。必须使用 memory_search / memory_save 实际返回的 ID，不得编造或传占位符。',
    inputSchema: {
      type: 'object',
      properties: {
        memoryId: { type: 'string', minLength: 1, maxLength: 300, description: '真实 memoryId' },
      },
      required: ['memoryId'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_forget',
    description: '不可恢复地删除指定 memoryId 的长期记忆，请先确认目标记录无误。',
    inputSchema: {
      type: 'object',
      properties: {
        memoryId: { type: 'string', minLength: 1, maxLength: 300, description: '要删除的 memoryId' },
        reason: { type: 'string', maxLength: 500, description: '删除原因' },
      },
      required: ['memoryId'],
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

async function callMemoryApi(operation: string, payload: Record<string, unknown>): Promise<unknown> {
  const token = getConsoleToken();
  const res = await fetch(`${getApiBase()}/api/memory/${operation}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(125_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || body.ok === false) {
    throw new Error(typeof body.error === 'string' && body.error ? body.error : `HTTP ${res.status}`);
  }
  return Object.hasOwn(body, 'result') ? body.result : body;
}

function packWriteArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { sourceContext, confidence, evidenceReferences, supersedes, ...rest } = args;
  const metadata: Record<string, unknown> = {};
  if (sourceContext !== undefined) metadata.sourceContext = sourceContext;
  if (confidence !== undefined) metadata.confidence = confidence;
  if (evidenceReferences !== undefined) metadata.evidenceReferences = evidenceReferences;
  if (supersedes !== undefined) metadata.supersedes = supersedes;
  return { ...rest, metadata };
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  if (name === 'memory_search') {
    const result = await callMemoryApi('search', args);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  if (name === 'memory_save') {
    const result = await callMemoryApi('save', packWriteArgs(args));
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  if (name === 'memory_replace') {
    const result = await callMemoryApi('replace', packWriteArgs(args));
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  if (name === 'memory_read') {
    const result = await callMemoryApi('read', args);
    const out = result ?? {
      found: false,
      memoryId: args.memoryId,
      note: '该 ID 没有对应记忆。请重新检索并使用实际返回的 ID；不要推断或编造旧记录内容。',
    };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
  }
  if (name === 'memory_forget') {
    const result = await callMemoryApi('forget', args);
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
        serverInfo: { name: 'memory', version: '0.1.0' },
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
