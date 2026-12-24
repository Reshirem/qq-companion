import { spawn, spawnSync } from 'node:child_process';
import type { McpServerEntry } from './plugin-bundle.ts';

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolCallResult {
  content: McpContentBlock[];
  isError: boolean;
}

export interface McpClientHandle {
  serverId: string;
  tools: McpToolSpec[];
  callTool: (
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number; meta?: Record<string, string> },
  ) => Promise<McpToolCallResult>;
  close: () => void;
}

export const MAX_TOOL_TEXT_CHARS = 28_000;
const HEADER_DELIM = Buffer.from('\r\n\r\n');
const HEADER_DELIM_LF = Buffer.from('\n\n');

function normalizeMcpBlocks(raw: unknown): McpContentBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: McpContentBlock[] = [];
  let remainingText = MAX_TOOL_TEXT_CHARS;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    if (b.type === 'image' && typeof b.data === 'string' && b.data.trim()) {
      const mimeType = typeof b.mimeType === 'string' && b.mimeType.trim() ? b.mimeType.trim() : 'image/png';
      out.push({ type: 'image', data: b.data.trim(), mimeType });
      continue;
    }
    const text = typeof b.text === 'string' ? b.text : `[${String(b.type ?? 'block')}]`;
    if (!text) continue;
    if (remainingText <= 0) continue;
    if (text.length > remainingText) {
      out.push({ type: 'text', text: `${text.slice(0, remainingText)}\n…(已按长度预算截断)` });
      remainingText = 0;
    } else {
      out.push({ type: 'text', text });
      remainingText -= text.length;
    }
  }
  return out.length ? out : [{ type: 'text', text: '{}' }];
}

/**
 * Pure Buffer dual-framing stdio MCP client:
 * - Writes NDJSON JSON-RPC frames (supported directly by qq-companion's stdio-server and modern MCP servers).
 * - Automatically parses incoming responses in BOTH NDJSON and Content-Length (LSP) framing.
 * - Preserves multimodal image content blocks for vision-capable models.
 */
export async function connectMcpServer(
  serverId: string,
  entry: McpServerEntry,
  options: { initTimeoutMs?: number } = {},
): Promise<McpClientHandle | null> {
  const child = spawn(entry.command, entry.args, {
    env: { ...process.env, ...(entry.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let nextId = 1;
  let closed = false;
  let rxBuf: Buffer = Buffer.alloc(0);
  const pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
      cleanupAbort?: () => void;
    }
  >();

  const rejectAll = (err: Error) => {
    for (const slot of pending.values()) {
      clearTimeout(slot.timer);
      slot.cleanupAbort?.();
      slot.reject(err);
    }
    pending.clear();
  };

  const dispatchMessage = (rawJson: string) => {
    const trimmed = rawJson.trim();
    if (!trimmed.startsWith('{')) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const id = Number(msg.id);
    const slot = pending.get(id);
    if (!slot) return;
    pending.delete(id);
    clearTimeout(slot.timer);
    slot.cleanupAbort?.();
    if (msg.error) {
      const errObj = msg.error as Record<string, unknown>;
      slot.reject(new Error(String(errObj.message ?? 'MCP error')));
    } else {
      slot.resolve(msg.result);
    }
  };

  const drainBuffer = () => {
    while (rxBuf.length > 0) {
      // Skip leading CR/LF whitespace
      let offset = 0;
      while (offset < rxBuf.length && (rxBuf[offset] === 0x0d || rxBuf[offset] === 0x0a)) {
        offset++;
      }
      if (offset > 0) rxBuf = rxBuf.subarray(offset);
      if (rxBuf.length === 0) break;

      // Detect Content-Length header frame (case-insensitive ASCII check)
      const headPreview = rxBuf.subarray(0, Math.min(32, rxBuf.length)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        let delimIdx = rxBuf.indexOf(HEADER_DELIM);
        let delimLen = 4;
        if (delimIdx === -1) {
          delimIdx = rxBuf.indexOf(HEADER_DELIM_LF);
          delimLen = 2;
        }
        if (delimIdx === -1) break; // Wait for full header
        const headerText = rxBuf.subarray(0, delimIdx).toString('ascii');
        const m = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!m) {
          rxBuf = rxBuf.subarray(delimIdx + delimLen);
          continue;
        }
        const contentLength = Number(m[1]);
        const bodyStart = delimIdx + delimLen;
        if (rxBuf.length < bodyStart + contentLength) break; // Wait for full body
        const payload = rxBuf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        rxBuf = rxBuf.subarray(bodyStart + contentLength);
        dispatchMessage(payload);
        continue;
      }

      // NDJSON line frame
      const nlIdx = rxBuf.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = rxBuf.subarray(0, nlIdx).toString('utf8');
      rxBuf = rxBuf.subarray(nlIdx + 1);
      dispatchMessage(line);
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
    drainBuffer();
  });
  child.on('error', (err) => {
    rejectAll(new Error(`MCP ${serverId} 进程异常：${err.message}`));
  });
  child.on('close', (code) => {
    if (!closed) {
      rejectAll(new Error(`MCP ${serverId} 已退出 (code=${code ?? 'null'})`));
    }
  });

  const rpc = (
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error(`MCP ${serverId} 已关闭`));
        return;
      }
      if (opts.signal?.aborted) {
        reject(new Error('已中止'));
        return;
      }
      const id = nextId++;
      const timeoutMs = Math.max(2_000, opts.timeoutMs ?? 60_000);
      const timer = setTimeout(() => {
        const s = pending.get(id);
        if (!s) return;
        pending.delete(id);
        s.cleanupAbort?.();
        reject(new Error(`MCP ${serverId}.${method} 超时`));
      }, timeoutMs);
      timer.unref();

      let cleanupAbort: (() => void) | undefined;
      if (opts.signal) {
        const onAbort = () => {
          const s = pending.get(id);
          if (!s) return;
          pending.delete(id);
          clearTimeout(s.timer);
          reject(new Error('已中止'));
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => opts.signal?.removeEventListener('abort', onAbort);
      }

      pending.set(id, { resolve, reject, timer, cleanupAbort });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        cleanupAbort?.();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  const notify = (method: string, params: Record<string, unknown> = {}) => {
    if (closed) return;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {}
  };

  const close = () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error(`MCP ${serverId} 已关闭`));
    try { child.stdin.end(); } catch {}
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
  };

  try {
    const initTimeoutMs = options.initTimeoutMs ?? 10_000;
    await rpc(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'qq-companion-native', version: '0.3.0' },
      },
      { timeoutMs: initTimeoutMs },
    );
    notify('notifications/initialized', {});
    const listRes = (await rpc('tools/list', {}, { timeoutMs: initTimeoutMs })) as {
      tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: Record<string, unknown> }>;
    };
    const tools: McpToolSpec[] = Array.isArray(listRes?.tools)
      ? listRes.tools
          .filter((t) => t && typeof t.name === 'string' && t.name.trim())
          .map((t) => ({
            name: String(t.name).trim(),
            description: String(t.description ?? ''),
            inputSchema:
              t.inputSchema && typeof t.inputSchema === 'object'
                ? t.inputSchema
                : { type: 'object', properties: {} },
          }))
      : [];

    return {
      serverId,
      tools,
      callTool: async (name, args, callOpts) => {
        const res = (await rpc(
          'tools/call',
          { name, arguments: args, _meta:callOpts?.meta },
          { timeoutMs: callOpts?.timeoutMs ?? (serverId === 'system' ? 250_000 : serverId === 'qq' ? 190_000 : 90_000), signal: callOpts?.signal },
        )) as { content?: unknown; isError?: boolean };
        return {
          content: normalizeMcpBlocks(res?.content),
          isError: Boolean(res?.isError),
        };
      },
      close,
    };
  } catch {
    close();
    return null;
  }
}
