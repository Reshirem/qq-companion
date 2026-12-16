import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { LlmProviderConfig, ReasoningEffort } from '../../config.ts';
import {
  computeRoleHash,
  type ActiveTurnSnapshot,
  type AvailableModelOption,
  type BrainRuntime,
  type BrainStatusSnapshot,
  type BrainTurnOptions,
  type BrainTurnResult,
  type ContextUsageSnapshot,
  type RuntimeConnectionState,
  type SystemPromptBundle,
  type TrustTier,
} from '../brain.ts';
import type { EvalStore, EvalTrigger, EvalTurnRow, RecordedToolCall, TurnUsage } from '../eval-store.ts';
import { buildCarryoverPrompt, stripCompactionWrapper } from '../grok-acp.ts';
import { resolveProviderApiKey, resolveProviderUrls } from '../llm-providers.ts';
import type { McpServerEntry } from '../plugin-bundle.ts';
import { evaluateToolTrust } from '../trust-gate.ts';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface OpenAiToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface McpClientHandle {
  serverId: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  close: () => void;
}

export interface NativeBrainOptions {
  rootDir: string;
  slot: string;
  workspaceDir?: string;
  getProvider: (providerId: string) => LlmProviderConfig | undefined;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  systemPrompt: string;
  roleName: string;
  coreBytes: number;
  roleBytes: number;
  coreOverBudget: boolean;
  gitCommit?: string;
  sessionId?: string;
  pendingCarryover?: string;
  mcpServers?: Record<string, McpServerEntry>;
  trustedExtensionIds?: readonly string[];
  maxSteps?: number;
  evalStore?: EvalStore;
  fetchImpl?: typeof fetch;
  onSessionIdChange?: (sessionId: string) => void;
  onCarryoverChange?: (summary: string) => void;
  onTrustTierChange?: (tier: TrustTier, turnId: string) => void;
}

const HOST_TOOLS: readonly OpenAiToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'shell_pwsh',
      description: '在专用 Windows 主机执行 PowerShell 命令并返回标准输出与退出码（仅 trusted 回合可用）。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的 PowerShell 命令' },
          cwd: { type: 'string', description: '可选工作目录，默认当前项目目录' },
          timeoutSec: { type: 'number', description: '超时秒数，默认 60' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_read',
      description: '读取本机文本文件（支持按行范围切片）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件绝对路径或相对当前目录路径' },
          startLine: { type: 'integer', description: '可选起始行（1-based）' },
          endLine: { type: 'integer', description: '可选结束行（inclusive）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_write',
      description: '创建或覆写文本文件。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目标文件路径' },
          content: { type: 'string', description: '完整文件内容' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'file_edit',
      description: '对现有文件执行精确文本替换。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目标文件路径' },
          target: { type: 'string', description: '需唯一匹配的旧文本片段' },
          replacement: { type: 'string', description: '替换后的新文本' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
];

async function connectMcpServer(serverId: string, entry: McpServerEntry): Promise<McpClientHandle | null> {
  const child = spawn(entry.command, entry.args, {
    env: { ...process.env, ...(entry.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t || !t.startsWith('{')) return;
    try {
      const msg = JSON.parse(t) as Record<string, unknown>;
      const id = Number(msg.id);
      const slot = pending.get(id);
      if (!slot) return;
      pending.delete(id);
      clearTimeout(slot.timer);
      if (msg.error) slot.reject(new Error(String((msg.error as Record<string, unknown>).message ?? 'MCP error')));
      else slot.resolve(msg.result);
    } catch {}
  });

  const rpc = (method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${serverId}.${method} 超时`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  const close = () => {
    for (const s of pending.values()) {
      clearTimeout(s.timer);
      s.reject(new Error('MCP 已关闭'));
    }
    pending.clear();
    try { rl.close(); } catch {}
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
  };

  try {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'native-brain', version: '0.2.0' } }, 10_000);
    const listRes = (await rpc('tools/list', {}, 10_000)) as { tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> };
    const tools = Array.isArray(listRes?.tools) ? listRes.tools : [];
    return {
      serverId,
      tools,
      callTool: async (name, args) => {
        const res = (await rpc('tools/call', { name, arguments: args }, 60_000)) as {
          content?: Array<{ type: string; text?: string }>;
          isError?: boolean;
        };
        const text = (res?.content ?? []).map((b) => b.text || `[${b.type}]`).join('\n');
        if (res?.isError) throw new Error(text || '工具执行失败');
        return text || '{}';
      },
      close,
    };
  } catch {
    close();
    return null;
  }
}

function emptyContext(): ContextUsageSnapshot {
  return {
    tokens: 0,
    modelCalls: 0,
    lastTurnInputTokens: 0,
    lastTurnCachedTokens: 0,
    chatMessages: 0,
    source: 'none',
    lastCompaction: null,
  };
}

export class NativeApiBrain extends EventEmitter implements BrainRuntime {
  readonly engine = 'native' as const;
  private opts: NativeBrainOptions;
  private state: RuntimeConnectionState = 'stopped';
  private sessionId: string;
  private pendingCarryover: string;
  private history: ChatMessage[] = [];
  private mcpClients: McpClientHandle[] = [];
  private mcpToolMap = new Map<string, { serverId: string; client: McpClientHandle }>();
  private activeTurnId = '';
  private activeTrustTier: TrustTier = 'trusted';
  private activeAbort: AbortController | null = null;
  private lastError = '';
  private context: ContextUsageSnapshot = emptyContext();
  private currentTurnBuffer: {
    promptPreview: string;
    text: string;
    thinking: string;
    tools: Map<string, RecordedToolCall>;
  } | null = null;

  constructor(options: NativeBrainOptions) {
    super();
    this.opts = { ...options };
    this.sessionId = options.sessionId?.trim() || `native-${crypto.randomBytes(6).toString('hex')}`;
    this.pendingCarryover = stripCompactionWrapper(options.pendingCarryover ?? '');
  }

  private sessionFilePath(): string {
    return path.join(this.opts.rootDir, 'state', 'native-sessions', `${this.sessionId}.json`);
  }

  private loadHistory(): void {
    try {
      const raw = fs.readFileSync(this.sessionFilePath(), 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.history = parsed as ChatMessage[];
        this.context.chatMessages = this.history.length;
      }
    } catch {
      this.history = [];
    }
  }

  private saveHistory(): void {
    const file = this.sessionFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Keep bounded transcript tail so single-session JSON never balloons unbounded
    const trimmed = this.history.length > 160 ? this.history.slice(-160) : this.history;
    this.history = trimmed;
    fs.writeFileSync(file, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  }

  private setState(next: RuntimeConnectionState, err = ''): void {
    this.state = next;
    if (err) this.lastError = err;
    else if (next === 'ready') this.lastError = '';
    this.emit('status', this.getStatus());
  }

  getPendingCarryover(): string {
    return this.pendingCarryover;
  }

  setPendingCarryover(summary: string): void {
    const clean = stripCompactionWrapper(summary);
    if (clean === this.pendingCarryover) return;
    this.pendingCarryover = clean;
    this.opts.onCarryoverChange?.(clean);
  }

  getStatus(): BrainStatusSnapshot {
    const available: AvailableModelOption[] = this.opts.model
      ? [{ id: this.opts.model, name: `${this.opts.providerId}/${this.opts.model}`, efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] }]
      : [];
    return {
      engine: 'native',
      providerId: this.opts.providerId,
      gitCommit: this.opts.gitCommit ?? '',
      roleHash: computeRoleHash(this.opts.systemPrompt),
      trustTier: this.activeTrustTier,
      state: this.state,
      sessionId: this.sessionId,
      model: this.opts.model,
      reasoningEffort: this.opts.reasoningEffort,
      roleName: this.opts.roleName,
      coreBytes: this.opts.coreBytes,
      roleBytes: this.opts.roleBytes,
      coreOverBudget: this.opts.coreOverBudget,
      availableModels: available,
      activeTurnId: this.activeTurnId,
      lastError: this.lastError,
      pid: process.pid,
      context: { ...this.context, lastCompaction: this.context.lastCompaction ? { ...this.context.lastCompaction } : null },
    };
  }

  getActiveTurn(): ActiveTurnSnapshot | null {
    if (!this.activeTurnId || !this.currentTurnBuffer) return null;
    return {
      turnId: this.activeTurnId,
      promptPreview: this.currentTurnBuffer.promptPreview,
      text: this.currentTurnBuffer.text,
      thinking: this.currentTurnBuffer.thinking,
      tools: [...this.currentTurnBuffer.tools.values()].map((t) => ({ ...t })),
    };
  }

  private closeMcpClients(): void {
    for (const c of this.mcpClients) c.close();
    this.mcpClients = [];
    this.mcpToolMap.clear();
  }

  async start(options: { resetSession?: boolean } = {}): Promise<void> {
    this.closeMcpClients();
    if (options.resetSession) {
      this.sessionId = `native-${crypto.randomBytes(6).toString('hex')}`;
      this.history = [];
      this.context = emptyContext();
      this.opts.onSessionIdChange?.(this.sessionId);
      this.emit('context_reset', { reason: 'new_session', sessionId: this.sessionId });
    } else {
      this.opts.onSessionIdChange?.(this.sessionId);
      this.loadHistory();
    }

    const entries = Object.entries(this.opts.mcpServers ?? {});
    const connected = await Promise.all(entries.map(([id, entry]) => connectMcpServer(id, entry)));
    for (const client of connected) {
      if (!client) continue;
      this.mcpClients.push(client);
      for (const tool of client.tools) {
        this.mcpToolMap.set(tool.name, { serverId: client.serverId, client });
      }
    }
    this.setState('ready');
  }

  async setModel(
    model: string,
    reasoningEffort: ReasoningEffort,
    options: { forceRestart?: boolean; providerId?: string } = {},
  ): Promise<BrainStatusSnapshot> {
    if (this.state === 'busy') throw new Error('当前回合正在运行，请稍候再切换模型');
    this.opts.model = model;
    this.opts.reasoningEffort = reasoningEffort;
    if (options.providerId !== undefined) this.opts.providerId = options.providerId;
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async reloadSystemPrompt(
    next: SystemPromptBundle,
    options: { resetSession?: boolean } = {},
  ): Promise<BrainStatusSnapshot> {
    if (this.state === 'busy') throw new Error('当前回合正在运行，请稍候再重载提示词');
    this.opts = { ...this.opts, ...next };
    if (options.resetSession) this.setPendingCarryover('');
    await this.start({ resetSession: options.resetSession });
    return this.getStatus();
  }

  private buildOpenAiTools(): OpenAiToolSchema[] {
    const out: OpenAiToolSchema[] = [...HOST_TOOLS];
    for (const c of this.mcpClients) {
      for (const t of c.tools) {
        out.push({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.inputSchema || { type: 'object', properties: {} },
          },
        });
      }
    }
    return out;
  }

  private async executeToolCall(name: string, args: Record<string, unknown>, trustTier: TrustTier): Promise<string> {
    const workspaceRoot = this.opts.workspaceDir || this.opts.rootDir;
    const scratchDir = path.join(this.opts.rootDir, 'state', 'workspace');
    const trustedServerSet = new Set((this.opts.trustedExtensionIds ?? []).map((s) => s.toLowerCase()));
    const mapped = this.mcpToolMap.get(name);
    const qualifiedName = mapped ? `mcp__${mapped.serverId}__${name}` : name;

    const decision = evaluateToolTrust({
      rootDir: this.opts.rootDir,
      workspaceDir: scratchDir,
      cwd: workspaceRoot,
      trustTier,
      toolName: qualifiedName,
      toolInput: args,
      extraTrustedServerPrefixes: trustedServerSet,
    });
    if (!decision.allowed) {
      throw new Error(decision.reason);
    }

    if (name === 'shell_pwsh') {
      const cmd = String(args.command ?? '').trim();
      if (!cmd) throw new Error('command 不能为空');
      const cwd = args.cwd ? path.resolve(workspaceRoot, String(args.cwd)) : workspaceRoot;
      const timeoutMs = Math.min(300_000, Math.max(5_000, (Number(args.timeoutSec) || 60) * 1000));
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
      });
      const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      return JSON.stringify({ code: res.status, output: out.slice(-12_000) });
    }
    if (name === 'file_read') {
      const target = path.resolve(workspaceRoot, String(args.path ?? ''));
      const raw = fs.readFileSync(target, 'utf8');
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(lines.length, Number(args.endLine) || start + 400);
      return lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n').slice(0, 32_000);
    }
    if (name === 'file_write') {
      const target = path.resolve(workspaceRoot, String(args.path ?? ''));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(args.content ?? ''), 'utf8');
      return JSON.stringify({ ok: true, path: target, bytes: Buffer.byteLength(String(args.content ?? ''), 'utf8') });
    }
    if (name === 'file_edit') {
      const target = path.resolve(workspaceRoot, String(args.path ?? ''));
      const old = fs.readFileSync(target, 'utf8');
      const needle = String(args.target ?? '');
      const rep = String(args.replacement ?? '');
      const parts = old.split(needle);
      if (parts.length !== 2) throw new Error(`target 命中 ${parts.length - 1} 次（要求唯一命中 1 次）`);
      fs.writeFileSync(target, parts[0] + rep + parts[1], 'utf8');
      return JSON.stringify({ ok: true, path: target });
    }
    if (mapped) {
      return await mapped.client.callTool(name, args);
    }
    throw new Error(`未知工具：${name}`);
  }

  async sendPrompt(text: string, options: BrainTurnOptions = {}): Promise<BrainTurnResult> {
    const prompt = String(text ?? '').trim();
    if (!prompt) throw new Error('输入内容不能为空');
    if (this.state === 'busy') throw new Error('上一轮对话仍在生成中');
    if (this.state === 'stopped') await this.start();

    const provider = this.opts.getProvider(this.opts.providerId);
    if (!provider) throw new Error(`找不到 Native 大脑配置的供应商：${this.opts.providerId || '(空)'}`);
    const apiKey = resolveProviderApiKey(provider);
    if (!apiKey) throw new Error(`供应商「${provider.name}」未配置 API Key`);
    const urls = resolveProviderUrls(provider);
    if (!urls.chatCompletionsUrl) throw new Error(`供应商「${provider.name}」未配置有效接口地址`);

    const trigger: EvalTrigger = options.trigger ?? 'webui';
    const trustTier: TrustTier = options.trustTier ?? 'trusted';
    const carryingSummary = trigger !== 'compact' && Boolean(this.pendingCarryover);
    const wirePrompt = carryingSummary ? buildCarryoverPrompt(this.pendingCarryover, prompt) : prompt;

    const turnId = `native-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    const turnBuf = {
      promptPreview: (carryingSummary ? `[含近期接续摘要] ${prompt}` : prompt).slice(0, 400),
      text: '',
      thinking: '',
      tools: new Map<string, RecordedToolCall>(),
    };
    this.activeTurnId = turnId;
    this.activeTrustTier = trustTier;
    this.currentTurnBuffer = turnBuf;
    const abort = new AbortController();
    this.activeAbort = abort;
    this.opts.onTrustTierChange?.(trustTier, turnId);
    this.setState('busy');
    this.emit('turn_start', {
      turnId,
      trigger,
      trustTier,
      engine: 'native',
      promptPreview: turnBuf.promptPreview,
      model: this.opts.model,
      effort: this.opts.reasoningEffort,
    });

    const timeoutMs = Math.max(15_000, options.timeoutMs ?? 300_000);
    const timer = setTimeout(() => abort.abort(new Error('timeout')), timeoutMs);
    timer.unref();

    const workingMessages: ChatMessage[] = [
      { role: 'system', content: this.opts.systemPrompt },
      ...this.history,
      { role: 'user', content: wirePrompt },
    ];
    const tools = trigger === 'compact' ? [] : this.buildOpenAiTools();
    const maxSteps = trigger === 'compact' ? 1 : Math.max(1, this.opts.maxSteps ?? 25);
    const fetchFn = this.opts.fetchImpl ?? fetch;

    let stopReason = 'end_turn';
    let errorText = '';
    const usage: TurnUsage = {
      inputTokens: 0,
      cachedReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsdTicks: 0,
      apiDurationMs: 0,
    };
    let modelCalls = 0;

    try {
      for (let step = 0; step < maxSteps; step++) {
        modelCalls++;
        const payload: Record<string, unknown> = {
          model: this.opts.model,
          messages: workingMessages,
          ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
          ...(this.opts.reasoningEffort && this.opts.reasoningEffort !== 'none'
            ? { reasoning_effort: this.opts.reasoningEffort }
            : {}),
        };
        const tApi = Date.now();
        const res = await fetchFn(urls.chatCompletionsUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            ...(urls.isOpenCode ? { 'x-opencode-session': `qq-companion-${this.opts.slot}` } : {}),
          },
          body: JSON.stringify(payload),
          signal: abort.signal,
        });
        usage.apiDurationMs += Date.now() - tApi;
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok) {
          const errObj = body.error as Record<string, unknown> | undefined;
          throw new Error(String(errObj?.message ?? body.message ?? `HTTP ${res.status}`));
        }
        const u = (body.usage ?? {}) as Record<string, unknown>;
        usage.inputTokens += Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
        usage.outputTokens += Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
        const detail = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
        usage.cachedReadTokens += Number(detail.cached_tokens ?? 0) || 0;
        const outDetail = (u.completion_tokens_details ?? {}) as Record<string, unknown>;
        usage.reasoningTokens += Number(outDetail.reasoning_tokens ?? 0) || 0;

        const choice = (Array.isArray(body.choices) ? body.choices[0] : {}) as Record<string, unknown>;
        const msg = (choice?.message ?? {}) as Record<string, unknown>;
        const reasoning = String(msg.reasoning_content ?? msg.reasoning ?? '').trim();
        if (reasoning) {
          turnBuf.thinking += (turnBuf.thinking ? '\n' : '') + reasoning;
          this.emit('thought_delta', { turnId, text: reasoning });
        }
        const content = typeof msg.content === 'string' ? msg.content : '';
        const calls = Array.isArray(msg.tool_calls)
          ? (msg.tool_calls as Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>)
          : [];

        workingMessages.push({
          role: 'assistant',
          content: content || null,
          ...(calls.length ? { tool_calls: calls } : {}),
        });

        if (content) {
          turnBuf.text += (turnBuf.text ? '\n' : '') + content;
          this.emit('text_delta', { turnId, text: content });
        }

        if (!calls.length) {
          stopReason = String(choice?.finish_reason ?? 'end_turn') === 'length' ? 'max_tokens' : 'end_turn';
          break;
        }

        for (const call of calls) {
          const callId = call.id || `tc-${Date.now()}-${turnBuf.tools.size}`;
          const toolName = call.function?.name || 'unknown';
          let parsedArgs: Record<string, unknown> = {};
          try { parsedArgs = JSON.parse(call.function?.arguments || '{}') as Record<string, unknown>; } catch {}
          const rec: RecordedToolCall = {
            id: callId,
            name: toolName,
            status: 'running',
            inputPreview: JSON.stringify(parsedArgs).slice(0, 1200),
          };
          turnBuf.tools.set(callId, rec);
          this.emit('tool_call', { turnId, tool: rec });

          let toolResult = '';
          try {
            toolResult = await this.executeToolCall(toolName, parsedArgs, trustTier);
            rec.status = 'done';
          } catch (err) {
            rec.status = 'failed';
            rec.error = (err instanceof Error ? err.message : String(err)).slice(0, 400);
            toolResult = `错误：${rec.error}`;
          }
          this.emit('tool_update', { turnId, tool: { ...rec } });
          workingMessages.push({
            role: 'tool',
            tool_call_id: callId,
            name: toolName,
            content: toolResult.slice(0, 24_000),
          });
        }
      }
      if (trigger !== 'compact') {
        this.history = workingMessages.slice(1);
        this.saveHistory();
      }
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
      stopReason = abort.signal.aborted && errorText !== 'timeout' ? 'canceled' : 'error';
    } finally {
      clearTimeout(timer);
      if (this.activeAbort === abort) this.activeAbort = null;
    }

    const durationMs = Date.now() - startedAt;
    const assistantText = turnBuf.text.trim();
    const thinkingText = turnBuf.thinking.trim();
    const toolCalls = [...turnBuf.tools.values()];

    if (usage.inputTokens > 0) {
      this.context = {
        ...this.context,
        tokens: Math.round(usage.inputTokens / Math.max(1, modelCalls)),
        modelCalls,
        lastTurnInputTokens: usage.inputTokens,
        lastTurnCachedTokens: usage.cachedReadTokens,
        chatMessages: this.history.length,
        source: 'turn',
      };
    }

    this.currentTurnBuffer = null;
    this.activeTurnId = '';
    this.setState('ready');

    const record = this.opts.evalStore
      ? this.opts.evalStore.recordTurn({
          turnId,
          sessionId: this.sessionId,
          trigger,
          brainEngine: 'native',
          trustTier,
          gitCommit: this.opts.gitCommit ?? '',
          roleHash: computeRoleHash(this.opts.systemPrompt),
          model: this.opts.model,
          reasoningEffort: this.opts.reasoningEffort,
          roleName: this.opts.roleName,
          promptPreview: prompt,
          assistantText,
          thinkingText,
          toolCalls,
          stopReason,
          errorText,
          durationMs,
          usage,
        })
      : null;

    if (carryingSummary && stopReason === 'end_turn') {
      this.setPendingCarryover('');
    }
    this.emit('turn_end', { turnId, trigger, stopReason, errorText, durationMs, usage, record });
    if (errorText && stopReason === 'error') throw new Error(errorText);
    return { turnId, text: assistantText, thinking: thinkingText, stopReason, usage, record };
  }

  async cancelTurn(): Promise<boolean> {
    if (!this.activeAbort) return false;
    this.activeAbort.abort(new Error('canceled'));
    return true;
  }

  async compact(guidance: string): Promise<EvalTurnRow | null> {
    if (this.state === 'busy') throw new Error('当前回合正在运行，请稍候再压缩记忆');
    const beforeTokens = this.context.tokens;
    const prompt = [
      '【系统维护：生成近期接续摘要｜本轮严禁调用任何工具，直接输出中文纯文本接续摘要】',
      '',
      guidance.trim() || '请用中文客观第三人称整理近期延续的聊天脉络、有效思考结论与未完成事项。',
    ].join('\n');
    const out = await this.sendPrompt(prompt, { trigger: 'compact', trustTier: 'trusted', timeoutMs: 180_000 });
    const summary = stripCompactionWrapper(out.text);
    if (summary.length < 40) throw new Error('接续摘要过短，保留原会话');
    this.setPendingCarryover(summary);
    await this.start({ resetSession: true });
    const afterTokens = Math.max(1, Math.round(Buffer.byteLength(summary, 'utf8') * 0.6));
    this.context = {
      ...this.context,
      tokens: afterTokens,
      source: 'compaction',
      lastCompaction: { before: beforeTokens, after: afterTokens, at: new Date().toISOString() },
    };
    this.emit('status', this.getStatus());
    return out.record;
  }

  stop(): void {
    try { this.activeAbort?.abort(new Error('stopped')); } catch {}
    this.activeAbort = null;
    this.closeMcpClients();
    this.activeTurnId = '';
    this.currentTurnBuffer = null;
    this.setState('stopped');
  }
}
