import fs from 'node:fs';
import path from 'node:path';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

export interface StdioMcpServerOptions {
  name: string;
  version?: string;
  tools: readonly McpToolDef[] | (() => readonly McpToolDef[]);
  executeTool: (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => Promise<McpToolResult | unknown>;
  errorPrefix?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

function readConfigRaw(rootDir: string): Record<string, unknown> {
  try {
    let raw = fs.readFileSync(path.join(rootDir, 'config.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function resolveCompanionPort(rootDir: string): number {
  const fromEnv = Number(process.env.QQ_COMPANION_PORT);
  if (Number.isInteger(fromEnv) && fromEnv >= 1024 && fromEnv <= 65535) return fromEnv;
  const fromCfg = Number(readConfigRaw(rootDir).port);
  if (Number.isInteger(fromCfg) && fromCfg >= 1024 && fromCfg <= 65535) return fromCfg;
  return 3200;
}

export function resolveCompanionToken(rootDir: string): string {
  const fromEnv = String(process.env.QQ_COMPANION_TOKEN ?? '').trim();
  if (TOKEN_RE.test(fromEnv)) return fromEnv;
  const fromCfg = String(readConfigRaw(rootDir).consoleToken ?? '').trim();
  if (TOKEN_RE.test(fromCfg)) return fromCfg;
  try {
    const t = fs.readFileSync(path.join(rootDir, 'state', 'console-token'), 'utf8').trim();
    if (TOKEN_RE.test(t)) return t;
  } catch {}
  return '';
}

export interface CompanionApiCallOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export function createCompanionApiClient(rootDir: string) {
  return async function callCompanionApi<T = Record<string, unknown>>(
    endpoint: string,
    opts: CompanionApiCallOptions = {},
  ): Promise<T> {
    const token = resolveCompanionToken(rootDir);
    const port = resolveCompanionPort(rootDir);
    const url = `http://127.0.0.1:${port}${endpoint}`;
    const res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: {
        ...(token ? { 'x-console-token': token } : {}),
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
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
    return parsed as T;
  };
}

function normalizeToolResult(raw: unknown): McpToolResult {
  if (raw && typeof raw === 'object' && Array.isArray((raw as McpToolResult).content)) {
    return raw as McpToolResult;
  }
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
  return { content: [{ type: 'text', text }] };
}

/**
 * Dual-framing stdio MCP server supporting both Content-Length (LSP/standard MCP)
 * and newline-delimited JSON (NDJSON) transports transparently across grok, agy, and custom clients.
 */
export function startStdioMcpServer(options: StdioMcpServerOptions): { close: () => void } {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const version = options.version ?? '0.2.0';
  const errorPrefix = options.errorPrefix ?? '调用失败：';

  let outputMode: 'lsp' | 'ndjson' | '' = '';
  let rxBuffer = Buffer.alloc(0);

  function sendFrame(payload: Record<string, unknown>): void {
    const json = JSON.stringify(payload);
    if (outputMode === 'lsp') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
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
          serverInfo: { name: options.name, version },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendFrame({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      const tools = typeof options.tools === 'function' ? options.tools() : options.tools;
      sendFrame({ jsonrpc: '2.0', id, result: { tools } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = String(params.name ?? '');
      const toolArgs = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>;
      try {
        const tools = typeof options.tools === 'function' ? options.tools() : options.tools;
        if (!tools.some(t => t.name === toolName)) throw Error('当前会话无此工具');
        const meta = params._meta && typeof params._meta === 'object' ? params._meta as Record<string, unknown> : undefined;
        const res = await options.executeTool(toolName, toolArgs, meta);
        sendFrame({ jsonrpc: '2.0', id, result: normalizeToolResult(res) });
      } catch (err) {
        sendFrame({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `${errorPrefix}${err instanceof Error ? err.message : String(err)}` }],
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

  function pumpBuffer(): void {
    while (rxBuffer.length > 0) {
      if (!outputMode) {
        // Strip leading blank lines/whitespace before detecting wire framing
        let start = 0;
        while (start < rxBuffer.length && (rxBuffer[start] === 0x20 || rxBuffer[start] === 0x09 || rxBuffer[start] === 0x0d || rxBuffer[start] === 0x0a)) {
          start++;
        }
        if (start > 0) rxBuffer = rxBuffer.subarray(start);
        if (rxBuffer.length === 0) return;
        const headSample = rxBuffer.subarray(0, Math.min(32, rxBuffer.length)).toString('utf8');
        if (/^content-length:/i.test(headSample)) {
          outputMode = 'lsp';
        } else if (headSample.startsWith('{') || headSample.startsWith('[')) {
          outputMode = 'ndjson';
        } else if (rxBuffer.length < 16 && 'content-length:'.startsWith(headSample.toLowerCase())) {
          // Wait for more bytes to decide
          return;
        } else {
          outputMode = 'ndjson';
        }
      }

      if (outputMode === 'lsp') {
        const crlf = rxBuffer.indexOf('\r\n\r\n');
        const lf = rxBuffer.indexOf('\n\n');
        let headerEnd = -1;
        let sepLen = 4;
        if (crlf >= 0 && (lf < 0 || crlf < lf)) {
          headerEnd = crlf;
          sepLen = 4;
        } else if (lf >= 0) {
          headerEnd = lf;
          sepLen = 2;
        }
        if (headerEnd < 0) return;
        const header = rxBuffer.subarray(0, headerEnd).toString('utf8');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) {
          rxBuffer = rxBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const len = Number(m[1]);
        const total = headerEnd + sepLen + len;
        if (rxBuffer.length < total) return;
        const body = rxBuffer.subarray(headerEnd + sepLen, total).toString('utf8');
        rxBuffer = rxBuffer.subarray(total);
        try {
          const msg = JSON.parse(body) as Record<string, unknown>;
          void handleRequest(msg);
        } catch {}
        continue;
      }

      // NDJSON framing
      const nl = rxBuffer.indexOf(0x0a);
      if (nl < 0) return;
      const line = rxBuffer.subarray(0, nl).toString('utf8').trim();
      rxBuffer = rxBuffer.subarray(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        void handleRequest(msg);
      } catch {}
    }
  }

  const onData = (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    rxBuffer = Buffer.concat([rxBuffer, buf]);
    pumpBuffer();
  };

  input.on('data', onData);
  input.resume();

  return {
    close: () => {
      try { input.off('data', onData); } catch {}
    },
  };
}
