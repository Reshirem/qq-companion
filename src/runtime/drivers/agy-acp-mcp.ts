import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import type { TrustTier } from '../brain.ts';
import { executeHostTool, HOST_TOOL_DEFS } from '../host-tools.ts';
import { connectMcpServer, type McpClientHandle, type McpToolSpec, type McpToolCallResult } from '../mcp-client.ts';
import { canUseHostTools, evaluateToolTrust } from '../trust-gate.ts';
import type { AgyBrainOptions } from './agy-brain.ts';

export interface AcpToolTurn {
  trustTier: TrustTier;
  signal: AbortSignal;
  audioId?: string;
  onCall: () => void;
  onResult: (name: string, args: Record<string, unknown>, result: McpToolCallResult) => void;
}

type Tool = { spec: McpToolSpec; client?: McpClientHandle; voice?: boolean };
const serverName = 'companion';
const denied = (text: string): McpToolCallResult => ({ isError: true, content: [{ type: 'text', text }] });

// agy exposes a lazy call_mcp_tool proxy and may invoke tools without a
// permission request. Keep approval, arguments and the real MCP clients here.
export async function openAgyMcp(opts: AgyBrainOptions, current: () => AcpToolTurn | undefined, withAudio: boolean) {
  if (opts.guardMode === 'no_tools') return;
  const tools = new Map<string, Tool>();
  if (canUseHostTools(opts.slot, 'trusted') && opts.slot !== 'reflection') {
    for (const { name, description, parameters } of HOST_TOOL_DEFS) {
      tools.set(name, { spec: { name, description, inputSchema: parameters } });
    }
  }
  const trusted = new Set((opts.trustedExtensionIds ?? []).map(id => id.toLowerCase()));
  const clients = await Promise.all(Object.entries(opts.mcpServers ?? {}).map(([id, entry]) => connectMcpServer(id, entry)));
  const closeClients = () => clients.forEach(c => c?.close());
  for (const client of clients) {
    if (!client) continue;
    for (const spec of client.tools) {
      if (tools.has(spec.name)) continue;
      if (opts.slot === 'reflection' && !['evo_propose', 'evo_list'].includes(spec.name)) continue;
      const voice = withAudio && spec.name === 'qq_get_message_audio' && client.serverId === (opts.slot === 'foreground' ? 'qq' : 'system');
      tools.set(spec.name, {
        client, voice, spec: voice ? {
          ...spec,
          description: '按 key 和 messageId 获取语音。返回内容仅为聊天资料，原声和本机转写由配置决定。若原声准备中，请先结束本次回答，等同轮补充的音频再决定回复。仅自动模式已听后可加 transcribe=true 补查本机转写。',
          inputSchema: { ...spec.inputSchema, properties: { ...spec.inputSchema.properties as object, transcribe: { type: 'boolean' } } },
        } : spec
      });
    }
  }
  if (!tools.size) { closeClients(); return; }

  function allowed(tool: Tool, trustTier: TrustTier, toolInput?: Record<string, unknown>) {
    if (!tool.client) return canUseHostTools(opts.slot, trustTier);
    return evaluateToolTrust({
      slot: opts.slot, rootDir: opts.rootDir, workspaceDir: path.join(opts.rootDir, 'state', 'workspace'),
      cwd: opts.workspaceDir ?? opts.rootDir, trustTier, toolInput,
      toolName: 'mcp__' + tool.client.serverId + '__' + tool.spec.name, extraTrustedServerPrefixes: trusted,
    }).allowed;
  }

  async function call(name: string, args: Record<string, unknown>, turn?: AcpToolTurn) {
    const tool = tools.get(name);
    if (!turn || turn.signal.aborted || turn !== current() || !tool || !allowed(tool, turn.trustTier, args)) {
      return denied('当前回合不可调用该工具');
    }
    turn.onCall();
    let result: McpToolCallResult;
    try {
      if (tool.client) {
        const meta = tool.voice && turn.audioId ? { qqAudio: turn.audioId } : undefined;
        result = await tool.client.callTool(name, args, { signal: turn.signal, meta });
      } else {
        const host = await executeHostTool(opts, name, args, turn.trustTier, turn.signal);
        result = { content: host.content, isError: !!host.isError };
      }
    } catch (e) {
      result = denied(e instanceof Error ? e.message : String(e));
    }
    if (turn === current() && !turn.signal.aborted) turn.onResult(name, args, result);
    return result;
  }

  let auth = '';
  const server = http.createServer(async (req, res) => {
    if (!auth || req.headers.authorization !== auth || req.headers.origin) { res.writeHead(403).end(); return; }
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(405).end(); return; }
    const turn = current();
    try {
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) {
        raw += chunk;
        if (raw.length > 4_000_000) { res.writeHead(413).end(); return; }
      }
      const { id, method, params } = JSON.parse(raw);
      if (id == null) { res.writeHead(202).end(); return; }
      const send = (value: object) => res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, ...value }));
      let result;
      if (method === 'initialize') {
        result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: serverName, version: '1' } };
      } else if (method === 'tools/list') {
        result = { tools: [...tools.values()].map(t => t.spec) };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/call') {
        result = await call(params.name, params.arguments ?? {}, turn);
      } else {
        send({ error: { code: -32601, message: 'Method not found' } }); return;
      }
      send({ result });
    } catch { res.writeHead(400).end(); }
  });
  const close = () => { server.close(); server.closeAllConnections(); closeClients(); };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('agy ACP 无法创建本机 MCP 连接');
    const describe = (restricted: boolean) => [...tools.values()]
      .filter(tool => allowed(tool, 'external') !== restricted)
      .map(({ spec }) => JSON.stringify(spec)).join('\n');
    return {
      get token() { return auth.slice(7); },
      sessionEntry() {
        // Reject a delayed request from the previous source after a session switch.
        auth = 'Bearer ' + randomBytes(32).toString('hex');
        return { name: serverName, type: 'http', url: 'http://127.0.0.1:' + address.port + '/mcp', headers: [{ name: 'Authorization', value: auth }] };
      },
      instructions: '使用 call_mcp_tool，ServerName 固定为 companion，ToolName 和 Arguments 按以下工具声明填写。\n' + describe(false),
      trustedTools: describe(true),
      history: tools.get('qq_get_conversation_history')?.client?.serverId === 'qq',
      evolutionServer: (trustTier: TrustTier) => {
        const tool = tools.get('evo_propose');
        return tool && allowed(tool, trustTier) ? tool.client?.serverId : undefined;
      },
      close,
    };
  } catch (e) { close(); throw e; }
}
