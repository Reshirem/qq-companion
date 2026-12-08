import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { ReasoningEffort } from '../config.ts';
import type { EvalStore, EvalTrigger, EvalTurnRow, RecordedToolCall, TurnUsage } from './eval-store.ts';

export type RuntimeConnectionState = 'stopped' | 'starting' | 'ready' | 'busy' | 'error';

export interface AvailableModelOption {
  id: string;
  name: string;
  efforts: ReasoningEffort[];
}

export interface ContextUsageSnapshot {
  tokens: number;
  modelCalls: number;
  lastTurnInputTokens: number;
  lastTurnCachedTokens: number;
  chatMessages: number;
  source: 'compaction' | 'turn' | 'session_file' | 'none';
  lastCompaction: { before: number; after: number; at: string } | null;
}

export interface ActiveTurnSnapshot {
  turnId: string;
  promptPreview: string;
  text: string;
  thinking: string;
  tools: RecordedToolCall[];
}

export interface AcpStatusSnapshot {
  state: RuntimeConnectionState;
  sessionId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  roleName: string;
  coreBytes: number;
  roleBytes: number;
  coreOverBudget: boolean;
  availableModels: AvailableModelOption[];
  activeTurnId: string;
  lastError: string;
  pid: number | null;
  context: ContextUsageSnapshot;
}

export interface GrokAcpOptions {
  cli: string;
  cwd: string;
  pluginDir: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  systemPrompt: string;
  roleName: string;
  coreBytes: number;
  roleBytes: number;
  coreOverBudget: boolean;
  sessionId?: string;
  evalStore?: EvalStore;
  onSessionIdChange?: (sessionId: string) => void;
}

export interface ParsedAcpUpdate {
  kind: 'text_delta' | 'thought_delta' | 'tool_call' | 'tool_update' | 'models' | 'other';
  text?: string;
  tool?: RecordedToolCall;
  models?: AvailableModelOption[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
  touch?: () => void;
}

const DEFAULT_MODELS: AvailableModelOption[] = [
  { id: 'grok-4.7', name: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'grok-4.6', name: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'grok-4.5', name: 'Grok 4.5', efforts: ['low', 'medium', 'high'] },
  { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast (2x)', efforts: ['low', 'medium', 'high', 'xhigh'] },
];

export function extractAcpUsage(result: unknown): TurnUsage {
  const root = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const meta = (root._meta && typeof root._meta === 'object' ? root._meta : {}) as Record<string, unknown>;
  const usage = (meta.usage && typeof meta.usage === 'object' ? meta.usage : meta) as Record<string, unknown>;
  return {
    inputTokens: Number(usage.inputTokens ?? meta.inputTokens ?? 0) || 0,
    cachedReadTokens: Number(usage.cachedReadTokens ?? meta.cachedReadTokens ?? 0) || 0,
    outputTokens: Number(usage.outputTokens ?? meta.outputTokens ?? 0) || 0,
    reasoningTokens: Number(usage.reasoningTokens ?? meta.reasoningTokens ?? 0) || 0,
    costUsdTicks: Number(usage.costUsdTicks ?? 0) || 0,
    apiDurationMs: Number(usage.apiDurationMs ?? 0) || 0,
  };
}

export type ParsedXaiContextUpdate =
  | { kind: 'compaction'; before: number; after: number }
  | { kind: 'turn_usage'; inputTokens: number; cachedReadTokens: number; modelCalls: number; singleCallTokens: number }
  | { kind: 'other' };

export function parseXaiContextUpdate(update: unknown): ParsedXaiContextUpdate {
  if (!update || typeof update !== 'object') return { kind: 'other' };
  const u = update as Record<string, unknown>;
  const kind = String(u.sessionUpdate ?? '');
  if (kind === 'auto_compact_completed') {
    const before = Math.max(0, Math.round(Number(u.tokens_before) || 0));
    const after = Math.max(0, Math.round(Number(u.tokens_after) || 0));
    if (after > 0) return { kind: 'compaction', before, after };
    return { kind: 'other' };
  }
  if (kind === 'turn_completed') {
    const usageObj = (u.usage && typeof u.usage === 'object' ? u.usage : {}) as Record<string, unknown>;
    const inputTokens = Math.max(0, Math.round(Number(usageObj.inputTokens) || 0));
    const cachedReadTokens = Math.max(0, Math.round(Number(usageObj.cachedReadTokens) || 0));
    const modelCalls = Math.max(1, Math.round(Number(usageObj.modelCalls) || 1));
    if (inputTokens > 0) {
      return {
        kind: 'turn_usage',
        inputTokens,
        cachedReadTokens,
        modelCalls,
        singleCallTokens: Math.round(inputTokens / modelCalls),
      };
    }
  }
  return { kind: 'other' };
}

export function parseAcpSessionUpdate(update: unknown): ParsedAcpUpdate {
  if (!update || typeof update !== 'object') return { kind: 'other' };
  const u = update as Record<string, unknown>;
  const type = String(u.sessionUpdate ?? '');

  if (type === 'agent_message_chunk') {
    const content = u.content as Record<string, unknown> | undefined;
    const text = typeof content?.text === 'string' ? content.text : '';
    return text ? { kind: 'text_delta', text } : { kind: 'other' };
  }
  if (type === 'agent_thought_chunk') {
    const content = u.content as Record<string, unknown> | undefined;
    const text = typeof content?.text === 'string' ? content.text : '';
    return text ? { kind: 'thought_delta', text } : { kind: 'other' };
  }
  if (type === 'tool_call' || type === 'tool_call_update') {
    const id = String(u.toolCallId ?? u.id ?? '');
    const name = String(u.title ?? u.toolName ?? u.kind ?? 'tool');
    const status = String(u.status ?? (type === 'tool_call' ? 'running' : 'done'));
    const rawInput = u.rawInput !== undefined ? JSON.stringify(u.rawInput).slice(0, 300) : undefined;
    const errText = status === 'failed' || status === 'error'
      ? String((u.rawOutput as Record<string, unknown> | undefined)?.error ?? u.error ?? 'tool failed').slice(0, 300)
      : undefined;
    return {
      kind: type === 'tool_call' ? 'tool_call' : 'tool_update',
      tool: { id, name, status, inputPreview: rawInput, error: errText },
    };
  }
  return { kind: 'other' };
}

function parseModelsFromList(rawModels: unknown): AvailableModelOption[] {
  if (!Array.isArray(rawModels)) return [];
  const list: AvailableModelOption[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const id = String(m.modelId ?? '').trim();
    if (!id) continue;
    const name = String(m.name ?? id);
    const meta = (m._meta && typeof m._meta === 'object' ? m._meta : {}) as Record<string, unknown>;
    const rawEfforts = Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : [];
    const efforts = rawEfforts
      .map((e) => String((e as Record<string, unknown>)?.value ?? (e as Record<string, unknown>)?.id ?? ''))
      .filter((v): v is ReasoningEffort => v === 'low' || v === 'medium' || v === 'high' || v === 'xhigh');
    list.push({ id, name, efforts: efforts.length ? efforts : ['low', 'medium', 'high'] });
  }
  return list;
}

function killChildTree(child: ChildProcess | null): void {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {}
}

function emptyContextUsage(): ContextUsageSnapshot {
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

function fmtK(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

const COMPANION_GROK_OVERLAY = {
  features: {
    image_gen: false,
    video_gen: false,
    backend_tools: false,
    web_fetch: false,
    feedback: false,
    send_feedback_tool: false,
    ask_user_question: false,
    turn_summary: false,
    session_recap: false,
    title_refresh: false,
    codebase_indexing: false,
  },
};

/** Process-only Grok CLI env overlay for qq-companion (leaves user's global terminal grok untouched). */
export function buildGrokChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  defaultModel?: string,
): NodeJS.ProcessEnv {
  let mergedOverlay: Record<string, unknown> = {
    features: { ...COMPANION_GROK_OVERLAY.features },
  };
  if (baseEnv.GROK_CONFIG) {
    try {
      const existing = JSON.parse(baseEnv.GROK_CONFIG) as Record<string, unknown>;
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        const existingFeatures =
          existing.features && typeof existing.features === 'object' && !Array.isArray(existing.features)
            ? (existing.features as Record<string, unknown>)
            : {};
        mergedOverlay = {
          ...existing,
          features: { ...COMPANION_GROK_OVERLAY.features, ...existingFeatures },
        };
      }
    } catch {}
  }
  const cleanModel = String(defaultModel ?? '').trim();
  if (cleanModel) {
    const existingModels =
      mergedOverlay.models && typeof mergedOverlay.models === 'object' && !Array.isArray(mergedOverlay.models)
        ? (mergedOverlay.models as Record<string, unknown>)
        : {};
    mergedOverlay.models = { ...existingModels, default: cleanModel };
  }
  return {
    ...baseEnv,
    GROK_MEMORY: baseEnv.GROK_MEMORY ?? '0',
    GROK_BACKEND_SEARCH: baseEnv.GROK_BACKEND_SEARCH ?? '0',
    GROK_WEB_FETCH: baseEnv.GROK_WEB_FETCH ?? '0',
    GROK_IMAGE_EDIT: baseEnv.GROK_IMAGE_EDIT ?? '0',
    GROK_WORKFLOWS: baseEnv.GROK_WORKFLOWS ?? '0',
    GROK_FEEDBACK_ENABLED: baseEnv.GROK_FEEDBACK_ENABLED ?? '0',
    GROK_ASK_USER_QUESTION: baseEnv.GROK_ASK_USER_QUESTION ?? '0',
    GROK_TURN_SUMMARY: baseEnv.GROK_TURN_SUMMARY ?? '0',
    GROK_SESSION_RECAP: baseEnv.GROK_SESSION_RECAP ?? '0',
    GROK_TITLE_REFRESH: baseEnv.GROK_TITLE_REFRESH ?? '0',
    GROK_CONFIG: JSON.stringify(mergedOverlay),
  };
}

export const DISALLOWED_BUILTIN_TOOLS =
  'web_search,web_fetch,image_edit,image_gen,scheduler_create,scheduler_list,scheduler_delete';

export function buildGrokAgentArgs(opts: {
  pluginDir: string;
  model: string;
  reasoningEffort: ReasoningEffort;
}): string[] {
  return [
    '--disable-web-search',
    '--disallowed-tools', DISALLOWED_BUILTIN_TOOLS,
    'agent',
    '--no-leader',
    '--plugin-dir', opts.pluginDir,
    '--always-approve',
    '-m', opts.model,
    '--reasoning-effort', opts.reasoningEffort,
    'stdio',
  ];
}

/**
 * Sync target model ID into Grok's local session summary.json before cold session/resume.
 * Workaround for Grok CLI 1.0.100:
 * 1) session/set_model rebuilds the system prompt and discards systemPromptOverride;
 * 2) custom relay profiles save the upstream wire model ID (e.g. "grok-4.7") instead of the profile key ("grok-4.7-relay").
 */
export function syncSessionSummaryModel(cwd: string, sessionId: string, model: string, grokHome = path.join(os.homedir(), '.grok')): boolean {
  const cleanSid = sessionId.trim();
  const cleanModel = model.trim();
  if (!cwd || !cleanSid || !cleanModel) return false;
  const summaryFile = path.join(grokHome, 'sessions', encodeURIComponent(cwd), cleanSid, 'summary.json');
  try {
    if (!fs.existsSync(summaryFile)) return false;
    const raw = JSON.parse(fs.readFileSync(summaryFile, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    if (raw.current_model_id === cleanModel) return false;
    raw.current_model_id = cleanModel;
    const tmp = `${summaryFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
    fs.renameSync(tmp, summaryFile);
    return true;
  } catch {
    return false;
  }
}

export class GrokAcpRuntime extends EventEmitter {
  private opts: GrokAcpOptions;
  private child: ChildProcess | null = null;
  private nextRpcId = 1;
  private pending = new Map<number, PendingRpc>();
  private state: RuntimeConnectionState = 'stopped';
  private sessionId: string;
  private availableModels: AvailableModelOption[] = [...DEFAULT_MODELS];
  private activeTurnId = '';
  private lastError = '';
  private stderrTail = '';
  private context: ContextUsageSnapshot = emptyContextUsage();
  private currentTurnBuffer: {
    promptPreview: string;
    text: string;
    thinking: string;
    tools: Map<string, RecordedToolCall>;
    sawTurnCompletedUsage?: boolean;
  } | null = null;
  private startPromise: Promise<void> | null = null;

  constructor(options: GrokAcpOptions) {
    super();
    this.opts = { ...options };
    this.sessionId = options.sessionId?.trim() ?? '';
  }

  getStatus(): AcpStatusSnapshot {
    return {
      state: this.state,
      sessionId: this.sessionId,
      model: this.opts.model,
      reasoningEffort: this.opts.reasoningEffort,
      roleName: this.opts.roleName,
      coreBytes: this.opts.coreBytes,
      roleBytes: this.opts.roleBytes,
      coreOverBudget: this.opts.coreOverBudget,
      availableModels: this.availableModels,
      activeTurnId: this.activeTurnId,
      lastError: this.lastError,
      pid: this.child?.pid ?? null,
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

  /** Best-effort read of grok's local session files to hydrate live context size on resume / turn end. */
  private hydrateContextFromSessionFiles(includeUsage = false): void {
    if (!this.sessionId || !this.opts.cwd) return;
    const sessionDir = path.join(os.homedir(), '.grok', 'sessions', encodeURIComponent(this.opts.cwd), this.sessionId);
    try {
      const summaryFile = path.join(sessionDir, 'summary.json');
      if (fs.existsSync(summaryFile)) {
        const sum = JSON.parse(fs.readFileSync(summaryFile, 'utf8')) as Record<string, unknown>;
        const msgCount = Number(sum.num_chat_messages);
        if (Number.isFinite(msgCount) && msgCount >= 0) this.context.chatMessages = Math.round(msgCount);
      }
    } catch {}
    if (!includeUsage) return;
    try {
      const usageFile = path.join(sessionDir, 'usage.json');
      if (!fs.existsSync(usageFile)) return;
      const raw = JSON.parse(fs.readFileSync(usageFile, 'utf8')) as { turns?: Array<Record<string, unknown>> };
      const last = Array.isArray(raw.turns) && raw.turns.length ? raw.turns[raw.turns.length - 1] : null;
      if (!last) return;
      const inTok = Number(last.inputTokens) || 0;
      const cachedTok = Number(last.cachedReadTokens) || 0;
      const calls = Math.max(1, Math.round(Number(last.modelCalls) || 1));
      if (inTok > 0) {
        this.context = {
          ...this.context,
          tokens: Math.round(inTok / calls),
          modelCalls: calls,
          lastTurnInputTokens: inTok,
          lastTurnCachedTokens: cachedTok,
          source: 'session_file',
        };
      }
    } catch {}
  }

  private setState(next: RuntimeConnectionState, error = ''): void {
    this.state = next;
    if (error) this.lastError = error;
    else if (next === 'ready' || next === 'busy') this.lastError = '';
    this.emit('status', this.getStatus());
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.child?.stdin?.writable) {
      throw new Error('Grok ACP 进程未就绪');
    }
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  private callRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
    options: { resetOnActivity?: boolean; onTimeout?: () => void } = {},
  ): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const slot: PendingRpc = { resolve, reject, timer: null };
      const armTimer = () => {
        if (slot.timer) clearTimeout(slot.timer);
        if (timeoutMs <= 0) {
          slot.timer = null;
          return;
        }
        slot.timer = setTimeout(() => {
          this.pending.delete(id);
          try { options.onTimeout?.(); } catch {}
          const label = options.resetOnActivity
            ? `ACP RPC ${method} 静默超时（连续 ${Math.round(timeoutMs / 1000)}s 无进展）`
            : `ACP RPC ${method} 超时（${Math.round(timeoutMs / 1000)}s）`;
          reject(new Error(label));
        }, timeoutMs);
      };
      if (options.resetOnActivity && timeoutMs > 0) {
        slot.touch = armTimer;
      }
      armTimer();
      this.pending.set(id, slot);
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (slot.timer) clearTimeout(slot.timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private touchPendingRpc(): void {
    for (const slot of this.pending.values()) {
      slot.touch?.();
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const slot = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (slot.timer) clearTimeout(slot.timer);
      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>;
        slot.reject(new Error(String(errObj.message ?? JSON.stringify(errObj))));
      } else {
        slot.resolve(msg.result);
      }
      return;
    }

    const method = String(msg.method ?? '');
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

    if (method === '_x.ai/models/update') {
      const models = parseModelsFromList(params.availableModels);
      if (models.length) {
        this.availableModels = models;
        this.emit('status', this.getStatus());
      }
      return;
    }

    if (method === '_x.ai/session/update') {
      this.touchPendingRpc();
      const parsed = parseXaiContextUpdate(params.update);
      if (parsed.kind === 'compaction') {
        this.context = {
          ...this.context,
          tokens: parsed.after,
          source: 'compaction',
          lastCompaction: { before: parsed.before, after: parsed.after, at: new Date().toISOString() },
        };
        if (this.currentTurnBuffer && !this.currentTurnBuffer.text.trim()) {
          const pct = parsed.before > 0 ? Math.max(0, Math.round(((parsed.before - parsed.after) / parsed.before) * 100)) : 0;
          this.currentTurnBuffer.text = `上下文压缩完成：${fmtK(parsed.before)} → ${fmtK(parsed.after)} tokens（减少 ${pct}%）`;
        }
        this.hydrateContextFromSessionFiles(false);
        this.emit('context_reset', { reason: 'compaction', before: parsed.before, after: parsed.after });
        this.emit('status', this.getStatus());
        return;
      }
      if (parsed.kind === 'turn_usage') {
        this.context = {
          ...this.context,
          tokens: parsed.singleCallTokens,
          modelCalls: parsed.modelCalls,
          lastTurnInputTokens: parsed.inputTokens,
          lastTurnCachedTokens: parsed.cachedReadTokens,
          source: 'turn',
        };
        if (this.currentTurnBuffer) this.currentTurnBuffer.sawTurnCompletedUsage = true;
        this.hydrateContextFromSessionFiles(false);
        this.emit('status', this.getStatus());
        return;
      }
      return;
    }

    if (method === 'session/update') {
      this.touchPendingRpc();
      const parsed = parseAcpSessionUpdate(params.update);
      if (parsed.kind === 'text_delta' && parsed.text) {
        if (this.currentTurnBuffer) this.currentTurnBuffer.text += parsed.text;
        this.emit('text_delta', { turnId: this.activeTurnId, text: parsed.text });
      } else if (parsed.kind === 'thought_delta' && parsed.text) {
        if (this.currentTurnBuffer) this.currentTurnBuffer.thinking += parsed.text;
        this.emit('thought_delta', { turnId: this.activeTurnId, text: parsed.text });
      } else if ((parsed.kind === 'tool_call' || parsed.kind === 'tool_update') && parsed.tool) {
        if (this.currentTurnBuffer) {
          const prev = this.currentTurnBuffer.tools.get(parsed.tool.id);
          this.currentTurnBuffer.tools.set(parsed.tool.id || `t-${this.currentTurnBuffer.tools.size}`, {
            id: parsed.tool.id,
            name: parsed.tool.name !== 'tool' ? parsed.tool.name : (prev?.name ?? parsed.tool.name),
            status: parsed.tool.status || prev?.status || 'running',
            inputPreview: parsed.tool.inputPreview ?? prev?.inputPreview,
            error: parsed.tool.error ?? prev?.error,
          });
        }
        this.emit(parsed.kind, { turnId: this.activeTurnId, tool: parsed.tool });
      }
    }
  }

  async start(options: { resetSession?: boolean } = {}): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart(options).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(options: { resetSession?: boolean }): Promise<void> {
    this.stop();
    if (options.resetSession) {
      this.sessionId = '';
      this.opts.onSessionIdChange?.('');
    }
    this.setState('starting');
    this.stderrTail = '';

    const args = buildGrokAgentArgs({
      pluginDir: this.opts.pluginDir,
      model: this.opts.model,
      reasoningEffort: this.opts.reasoningEffort,
    });

    const child = spawn(this.opts.cli, args, {
      cwd: this.opts.cwd,
      env: buildGrokChildEnv(process.env, this.opts.model),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => this.handleLine(line));
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
    });
    child.on('error', (err) => {
      this.rejectAllPending(new Error(`无法启动 grok CLI：${err.message}`));
      this.setState('error', `无法启动 grok CLI：${err.message}`);
    });
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.child = null;
      const reason = `grok ACP 进程退出（code=${code ?? 'null'}）${this.stderrTail ? `：${this.stderrTail.trim().slice(-240)}` : ''}`;
      this.rejectAllPending(new Error(reason));
      if (this.state !== 'stopped') {
        this.setState('error', reason);
      }
    });

    try {
      const initResult = (await this.callRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'qq-companion', version: '0.1.0' },
        _meta: {
          systemPromptOverride: this.opts.systemPrompt,
          startupHints: { nonInteractive: true, retryDeadlineSecs: 180 },
        },
      })) as Record<string, unknown>;

      const initMeta = (initResult?._meta ?? {}) as Record<string, unknown>;
      const modelState = (initMeta.modelState ?? {}) as Record<string, unknown>;
      const parsedModels = parseModelsFromList(modelState.availableModels);
      if (parsedModels.length) this.availableModels = parsedModels;

      await this.callRpc('authenticate', {
        methodId: 'cached_token',
        _meta: { headless: true },
      });

      let sid = '';
      if (this.sessionId) {
        try {
          syncSessionSummaryModel(this.opts.cwd, this.sessionId, this.opts.model);
          const resumed = (await this.callRpc('session/resume', {
            sessionId: this.sessionId,
            cwd: this.opts.cwd,
            mcpServers: [],
            _meta: { systemPromptOverride: this.opts.systemPrompt },
          })) as Record<string, unknown>;
          sid = String(resumed?.sessionId ?? this.sessionId);
        } catch {
          sid = '';
        }
      }

      if (!sid) {
        const created = (await this.callRpc('session/new', {
          cwd: this.opts.cwd,
          mcpServers: [],
          _meta: {
            sessionKind: 'headless',
            systemPromptOverride: this.opts.systemPrompt,
          },
        })) as Record<string, unknown>;
        sid = String(created?.sessionId ?? '');
      }

      if (!sid) throw new Error('ACP 未返回有效的 sessionId');
      const resumedSame = Boolean(this.sessionId && sid === this.sessionId && !options.resetSession);
      this.sessionId = sid;
      this.opts.onSessionIdChange?.(sid);
      if (resumedSame) {
        this.hydrateContextFromSessionFiles(true);
      } else {
        this.context = emptyContextUsage();
        this.emit('context_reset', { reason: 'new_session', sessionId: sid });
      }

      // Avoid session/set_model on startup: Grok CLI 1.0.100 rebuilds and discards systemPromptOverride
      // whenever set_model changes models. Model is selected via GROK_CONFIG.models.default + summary.json sync,
      // while reasoning_effort uses set_config_option (which never rewrites the system prompt).
      await this.applyReasoningEffort(this.opts.reasoningEffort);
      this.setState('ready');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.stop();
      this.setState('error', msg);
      throw err;
    }
  }

  private async applyReasoningEffort(effort: ReasoningEffort): Promise<void> {
    if (!this.sessionId) return;
    try {
      await this.callRpc('session/set_config_option', {
        sessionId: this.sessionId,
        configId: 'reasoning_effort',
        value: effort,
      });
    } catch {
      // Ignore if current model or mock server does not support reasoning_effort config option
    }
  }

  async setModel(model: string, reasoningEffort: ReasoningEffort): Promise<AcpStatusSnapshot> {
    if (this.state === 'busy') {
      throw new Error('当前回合正在运行，请等待结束或先中止后再切换模型');
    }
    if (this.state === 'starting' || this.startPromise) {
      throw new Error('ACP 正在启动中，请稍候完成后再切换模型');
    }
    const modelChanged = model !== this.opts.model;
    this.opts.model = model;
    this.opts.reasoningEffort = reasoningEffort;
    if (this.state === 'ready' && this.sessionId) {
      if (modelChanged) {
        // Cold-resume the same sessionId with updated default model + systemPromptOverride
        // so Grok CLI switches models without discarding the role system prompt.
        await this.start({ resetSession: false });
      } else {
        await this.applyReasoningEffort(reasoningEffort);
      }
    }
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  async reloadSystemPrompt(
    next: Pick<GrokAcpOptions, 'systemPrompt' | 'roleName' | 'coreBytes' | 'roleBytes' | 'coreOverBudget'>,
    options: { resetSession?: boolean } = {},
  ): Promise<AcpStatusSnapshot> {
    if (this.state === 'busy') {
      throw new Error('当前回合正在运行，请先中止后再重载提示词或重置会话');
    }
    if (this.state === 'starting' || this.startPromise) {
      throw new Error('ACP 正在启动中，请稍候完成后再切换或重置会话');
    }
    this.opts = { ...this.opts, ...next };
    await this.start({ resetSession: options.resetSession });
    return this.getStatus();
  }

  async sendPrompt(
    text: string,
    options: { trigger?: EvalTrigger; timeoutMs?: number } = {},
  ): Promise<{ turnId: string; text: string; thinking: string; stopReason: string; usage: TurnUsage; record: EvalTurnRow | null }> {
    const prompt = String(text ?? '').trim();
    if (!prompt) throw new Error('输入内容不能为空');
    if (this.state === 'busy') throw new Error('上一轮对话仍在生成中，请稍候或点击中止');
    if (this.state !== 'ready' || !this.child) {
      await this.start();
    }

    const trigger: EvalTrigger = options.trigger ?? 'webui';
    const turnId = `turn-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    const turnBuf = {
      promptPreview: prompt.slice(0, 400),
      text: '',
      thinking: '',
      tools: new Map<string, RecordedToolCall>(),
      sawTurnCompletedUsage: false,
    };
    this.activeTurnId = turnId;
    this.currentTurnBuffer = turnBuf;
    this.setState('busy');
    this.emit('turn_start', { turnId, trigger, promptPreview: turnBuf.promptPreview, model: this.opts.model, effort: this.opts.reasoningEffort });

    let stopReason = 'error';
    let errorText = '';
    let usage: TurnUsage = {
      inputTokens: 0,
      cachedReadTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsdTicks: 0,
      apiDurationMs: 0,
    };

    try {
      const res = (await this.callRpc(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text: prompt }],
        },
        options.timeoutMs ?? 300_000,
        {
          resetOnActivity: true,
          onTimeout: () => {
            if (this.sessionId && this.child?.stdin?.writable) {
              try {
                this.sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
              } catch {}
            }
          },
        },
      )) as Record<string, unknown>;
      stopReason = String(res?.stopReason ?? 'end_turn');
      usage = extractAcpUsage(res);
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
      stopReason = errorText.toLowerCase().includes('cancel') ? 'canceled' : 'error';
    }

    const durationMs = Date.now() - startedAt;
    const buf = this.currentTurnBuffer ?? turnBuf;
    const assistantText = buf.text.trim();
    const thinkingText = buf.thinking.trim();
    const toolCalls = [...buf.tools.values()];

    if (!buf?.sawTurnCompletedUsage && usage.inputTokens > 0) {
      const estCalls = Math.max(1, toolCalls.length + 1);
      this.context = {
        ...this.context,
        tokens: Math.round(usage.inputTokens / estCalls),
        modelCalls: estCalls,
        lastTurnInputTokens: usage.inputTokens,
        lastTurnCachedTokens: usage.cachedReadTokens,
        source: 'turn',
      };
      this.hydrateContextFromSessionFiles(false);
    }

    this.currentTurnBuffer = null;
    this.activeTurnId = '';
    if (this.child) {
      this.setState('ready');
    }

    const record = this.opts.evalStore
      ? this.opts.evalStore.recordTurn({
          turnId,
          sessionId: this.sessionId,
          trigger,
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

    this.emit('turn_end', { turnId, stopReason, errorText, durationMs, usage, record });
    if (errorText && stopReason === 'error') {
      throw new Error(errorText);
    }
    return { turnId, text: assistantText, thinking: thinkingText, stopReason, usage, record };
  }

  async cancelTurn(): Promise<boolean> {
    if (this.state !== 'busy' || !this.sessionId || !this.child) return false;
    try {
      this.sendRaw({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: this.sessionId },
      });
      return true;
    } catch {
      return false;
    }
  }

  async compact(guidance: string): Promise<EvalTurnRow | null> {
    const clean = guidance.trim();
    const cmd = clean ? `/compact ${clean}` : '/compact';
    const out = await this.sendPrompt(cmd, { trigger: 'compact', timeoutMs: 180_000 });
    return out.record;
  }

  private rejectAllPending(err: Error): void {
    for (const [id, slot] of this.pending) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(err);
      this.pending.delete(id);
    }
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.activeTurnId = '';
    this.currentTurnBuffer = null;
    this.rejectAllPending(new Error('Grok ACP 运行时已停止'));
    if (child) killChildTree(child);
    this.setState('stopped');
  }
}
