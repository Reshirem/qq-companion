import { summarizeFailures } from '../failure-review.ts';
import { foregroundEvent } from '../foreground-event.ts';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import type { ReasoningEffort } from '../../config.ts';
import { formatLocalClockLabel } from '../../life/store.ts';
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
import { buildCarryoverPrompt, shouldCarryOver, stripCompactionWrapper } from '../grok-acp.ts';
import { ensureAgyBrainBundle, type ExtensionSkillLink, type McpServerEntry, type PluginGuardMode } from '../plugin-bundle.ts';

export type AgyQuotaGroupId = 'gemini' | '3p' | 'unknown';

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  remainingPct: number;
  resetTime: string;
  resetLabel: string;
  description: string;
}

export interface AgyQuotaGroup {
  groupId: AgyQuotaGroupId | string;
  name: string;
  description: string;
  buckets: AgyQuotaBucket[];
  pct5h: number | null;
  reset5h: string;
  reset5hLabel: string;
  pctWeekly: number | null;
  resetWeekly: string;
  resetWeeklyLabel: string;
  below5h: boolean;
  belowWeekly: boolean;
  belowThreshold: boolean;
}

export interface AgyUsageSnapshot {
  ok: boolean;
  fetchedAt: number;
  cached: boolean;
  model: string;
  targetGroupId: AgyQuotaGroupId;
  thresholds: { min5hPct: number; minWeeklyPct: number };
  groups: AgyQuotaGroup[];
  targetGroup: (AgyQuotaGroup & { warningText: string }) | null;
  error?: string;
}

export interface AgyModelOption {
  id: string;
  label: string;
  group: AgyQuotaGroupId;
}

export type AgyExecFn = (
  cli: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export type AgySpawnFn = (
  cli: string,
  args: string[],
  cwd: string,
) => ChildProcessWithoutNullStreams;

export interface AgyBrainOptions {
  rootDir: string;
  slot: string;
  cli?: string;
  /** Additional workspace root granted via --add-dir (defaults to rootDir, or an isolated worktree dir). */
  workspaceDir?: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  systemPrompt: string;
  roleName: string;
  coreBytes: number;
  roleBytes: number;
  coreOverBudget: boolean;
  gitCommit?: string;
  getGitCommit?: () => string;
  sessionId?: string;
  pendingCarryover?: string;
  mcpServers?: Record<string, McpServerEntry>;
  skills?: readonly ExtensionSkillLink[];
  trustedExtensionIds?: readonly string[];
  guardMode?: PluginGuardMode;
  evalStore?: EvalStore;
  onSessionIdChange?: (sessionId: string) => void;
  onCarryoverChange?: (summary: string) => void;
  onTrustTierChange?: (tier: TrustTier, turnId: string, noTools: boolean) => void;
  execCommand?: AgyExecFn;
  spawnProcess?: AgySpawnFn;
}

const DEFAULT_AGY_MODELS: AvailableModelOption[] = [
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)', efforts: ['low', 'medium', 'high'] },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)', efforts: ['low', 'medium', 'high'] },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)', efforts: ['low', 'medium', 'high'] },
];

export function inferAgyQuotaGroup(modelId: string): AgyQuotaGroupId {
  const m = String(modelId ?? '').trim().toLowerCase();
  if (m.startsWith('claude') || m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) {
    return '3p';
  }
  return m.startsWith('gemini') ? 'gemini' : 'unknown';
}

function cleanResetIso(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const ms = Date.parse(s);
  if (!Number.isFinite(ms) || ms <= 86_400_000) return '';
  return new Date(ms).toISOString();
}

function roundPct(fraction: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  return Math.round(clamped * 1000) / 10;
}

function detectGroupId(groupName: string, buckets: readonly AgyQuotaBucket[]): AgyQuotaGroupId | string {
  const ids = buckets.map((b) => b.id.toLowerCase());
  if (ids.some((id) => id.startsWith('gemini'))) return 'gemini';
  if (ids.some((id) => id.startsWith('3p') || id.startsWith('claude') || id.startsWith('gpt'))) return '3p';
  const low = groupName.toLowerCase();
  if (low.includes('gemini')) return 'gemini';
  if (low.includes('claude') || low.includes('gpt')) return '3p';
  return low || 'unknown';
}

export function parseAgyUsageJson(
  raw: string,
  opts: { model: string; min5hPct: number; minWeeklyPct: number; fetchedAt: number },
): AgyUsageSnapshot {
  const targetGroupId = inferAgyQuotaGroup(opts.model);
  const thresholds = { min5hPct: opts.min5hPct, minWeeklyPct: opts.minWeeklyPct };
  const text = String(raw ?? '').trim();
  if (!text) {
    return {
      ok: false,
      fetchedAt: opts.fetchedAt,
      cached: false,
      model: opts.model,
      targetGroupId,
      thresholds,
      groups: [],
      targetGroup: null,
      error: 'agy usage 返回为空',
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') throw Error();
  } catch {
    return {
      ok: false,
      fetchedAt: opts.fetchedAt,
      cached: false,
      model: opts.model,
      targetGroupId,
      thresholds,
      groups: [],
      targetGroup: null,
      error: '无法解析 agy usage 返回的额度信息',
    };
  }

  const cmd = (parsed.command ?? (parsed.result as Record<string, unknown> | undefined)?.command) as
    | Record<string, unknown>
    | undefined;
  const data = (cmd?.data ?? parsed.data ?? {}) as Record<string, unknown>;
  const rawGroups = Array.isArray(data.groups) ? (data.groups as Array<Record<string, unknown>>) : [];

  const groups: AgyQuotaGroup[] = rawGroups.map((g) => {
    const rawBuckets = Array.isArray(g.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];
    const buckets: AgyQuotaBucket[] = rawBuckets.flatMap((b) => {
      const raw = b.remaining_fraction ?? b.remainingFraction;
      if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return [];
      const frac = Number(raw);
      if (!Number.isFinite(frac) || frac < 0 || frac > 1) return [];
      const resetTime = cleanResetIso(b.reset_time ?? b.resetTime);
      const resetLabel = resetTime ? formatLocalClockLabel(Date.parse(resetTime)) : '';
      return {
        id: String(b.id ?? ''),
        name: String(b.name ?? ''),
        window: String(b.window ?? ''),
        remainingFraction: frac,
        remainingPct: roundPct(frac),
        resetTime,
        resetLabel,
        description: String(b.description ?? ''),
      };
    });
    const b5 = buckets.find((b) => b.window === '5h' || b.id.endsWith('-5h'));
    const bw = buckets.find((b) => b.window === 'weekly' || b.id.endsWith('-weekly'));
    const pct5h = b5 ? b5.remainingPct : null;
    const pctWeekly = bw ? bw.remainingPct : null;
    const below5h = pct5h !== null && opts.min5hPct > 0 && pct5h < opts.min5hPct;
    const belowWeekly = pctWeekly !== null && opts.minWeeklyPct > 0 && pctWeekly < opts.minWeeklyPct;
    const name = String(g.name ?? '');
    return {
      groupId: detectGroupId(name, buckets),
      name,
      description: String(g.description ?? ''),
      buckets,
      pct5h,
      reset5h: b5?.resetTime ?? '',
      reset5hLabel: b5?.resetLabel ?? '',
      pctWeekly,
      resetWeekly: bw?.resetTime ?? '',
      resetWeeklyLabel: bw?.resetLabel ?? '',
      below5h,
      belowWeekly,
      belowThreshold: below5h || belowWeekly,
    };
  });

  const matched = targetGroupId === 'unknown' ? null : groups.find(g => g.groupId === targetGroupId);
  let targetGroup: (AgyQuotaGroup & { warningText: string }) | null = null;
  if (matched) {
    const reasons: string[] = [];
    if (matched.below5h) {
      reasons.push(`5h 剩余 ${matched.pct5h}% < 预留线 ${opts.min5hPct}%${matched.reset5hLabel ? `（预计 ${matched.reset5hLabel} 刷新）` : ''}`);
    }
    if (matched.belowWeekly) {
      reasons.push(`周额度剩余 ${matched.pctWeekly}% < 预留线 ${opts.minWeeklyPct}%${matched.resetWeeklyLabel ? `（预计 ${matched.resetWeeklyLabel} 刷新）` : ''}`);
    }
    targetGroup = {
      ...matched,
      warningText: reasons.length ? `${matched.name} 配额低于预留线：${reasons.join('；')}` : '',
    };
  }

  return {
    ok: groups.length > 0,
    fetchedAt: opts.fetchedAt,
    cached: false,
    model: opts.model,
    targetGroupId,
    thresholds,
    groups,
    targetGroup,
    ...(groups.length === 0 ? { error: 'agy usage 未返回配额分组数据' } : {}),
  };
}

export function parseAgyModelsOutput(raw: string): AgyModelOption[] {
  const out: AgyModelOption[] = [];
  const seen = new Set<string>();
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Usage:') || trimmed.startsWith('Fetching ')) continue;
    const parts = trimmed.split('\t');
    const id = String(parts[0] ?? '').trim();
    // Login prompts and callback URLs can appear on stdout when a session expires.
    if (!/^[\w][\w.+-]{0,119}$/.test(id) || seen.has(id) || /https?:\/\//i.test(trimmed)) continue;
    seen.add(id);
    const label = String(parts[1] ?? id).trim() || id;
    out.push({ id, label, group: inferAgyQuotaGroup(id) });
  }
  return out;
}

export function defaultExecAgy(
  cli: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`执行 ${cli} ${args[0] ?? ''} 超时`));
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

// Only the CLI response is shared. Model groups and reserves belong to the caller.
type RawUsage = { stdout: string; fetchedAt: number };
const usageCache = new Map<string, RawUsage>();
const pendingUsage = new Map<string, Promise<RawUsage>>();
const modelsCache = new Map<string, { at: number; items: AgyModelOption[] }>();

export async function fetchAgyUsage(options: {
  cli?: string;
  model: string;
  min5hPct: number;
  minWeeklyPct: number;
  cacheSec?: number;
  refresh?: boolean;
  execCommand?: AgyExecFn;
}): Promise<AgyUsageSnapshot> {
  const cli = options.cli || 'agy';
  const cached = usageCache.get(cli);
  const fresh = !options.refresh && cached && Date.now() - cached.fetchedAt < Math.max(5, options.cacheSec ?? 60) * 1000;
  try {
    let raw: RawUsage;
    if (fresh) raw = cached;
    else {
      let pending = pendingUsage.get(cli);
      if (!pending) {
        const exec = options.execCommand ?? defaultExecAgy;
        pending = exec(cli, ['usage', '--json'], 20_000).then(res => {
          if (res.code !== 0) throw Error('agy usage 失败');
          return {stdout:res.stdout,fetchedAt:Date.now()};
        }).finally(() => pendingUsage.delete(cli));
        pendingUsage.set(cli,pending);
      }
      raw = await pending;
    }
    const snap = parseAgyUsageJson(raw.stdout, { ...options, fetchedAt:raw.fetchedAt });
    if (snap.ok) usageCache.set(cli,raw);
    return {...snap,cached:!!fresh};
  } catch {
    return {
      ok: false,
      fetchedAt: Date.now(),
      cached: false,
      model: options.model,
      targetGroupId: inferAgyQuotaGroup(options.model),
      thresholds: { min5hPct: options.min5hPct, minWeeklyPct: options.minWeeklyPct },
      groups: [],
      targetGroup: null,
      error: '未能获取 agy 额度，请检查 CLI 和登录状态',
    };
  }
}

export async function fetchAgyModels(options: {
  cli?: string;
  refresh?: boolean;
  execCommand?: AgyExecFn;
} = {}): Promise<{ ok: boolean; items: AgyModelOption[]; error?: string }> {
  const cached = modelsCache.get(options.cli || 'agy');
  if (!options.refresh && cached && Date.now() - cached.at < 5 * 60_000) {
    return { ok: true, items: cached.items };
  }
  const exec = options.execCommand ?? defaultExecAgy;
  try {
    const res = await exec(options.cli || 'agy', ['models'], 15_000);
    if (res.code !== 0) throw Error('agy models 失败');
    const items = parseAgyModelsOutput(res.stdout);
    if (!items.length) throw new Error('agy models 未返回任何模型');
    modelsCache.set(options.cli || 'agy', { at: Date.now(), items });
    return { ok: true, items };
  } catch {
    return {
      ok: false,
      items: DEFAULT_AGY_MODELS.map((m) => ({ id: m.id, label: m.name, group: inferAgyQuotaGroup(m.id) })),
      error: '未能获取 agy 模型目录，请检查 CLI 和登录状态',
    };
  }
}

const AGY_EMBEDDED_EFFORT_RE = /-(?:none|minimal|low|medium|high|xhigh|max)$/i;

export function agyModelHasEmbeddedEffort(model: string): boolean {
  return AGY_EMBEDDED_EFFORT_RE.test(String(model ?? '').trim());
}

export function buildAgyTurnArgs(params: {
  prompt: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  addDir?: string;
  conversationId?: string;
  timeoutSec?: number;
}): string[] {
  const args = [
    '-p', params.prompt,
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--dangerously-skip-permissions',
  ];
  const cleanModel = params.model.trim();
  if (params.addDir) args.push('--add-dir', params.addDir);
  if (cleanModel) args.push('--model', cleanModel);
  const effort = params.reasoningEffort;
  // agy model IDs like `gemini-4-neon-xhigh` / `claude-opus-5-5-high` already encode effort;
  // passing a separate `--effort` flag conflicts with them in agy CLI.
  if (effort && effort !== 'minimal' && !agyModelHasEmbeddedEffort(cleanModel)) {
    args.push('--effort', effort);
  }
  if (params.conversationId?.trim()) {
    args.push('--conversation', params.conversationId.trim());
  }
  if (params.timeoutSec && params.timeoutSec > 0) {
    args.push('--print-timeout', `${Math.ceil(params.timeoutSec)}s`);
  }
  return args;
}

export interface ParsedAgyEvent {
  conversationId?: string;
  textDelta?: string;
  thoughtDelta?: string;
  tool?: RecordedToolCall;
  terminal?: {
    status: string;
    conversationId?: string;
    response: string;
    errorText?: string;
    usage?: TurnUsage;
  };
}

function extractAgyUsage(raw: unknown): TurnUsage {
  const u = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    inputTokens: Number(u.input_tokens ?? u.inputTokens ?? 0) || 0,
    cachedReadTokens: Number(u.cache_read_tokens ?? u.cacheReadTokens ?? 0) || 0,
    outputTokens: Number(u.output_tokens ?? u.outputTokens ?? 0) || 0,
    reasoningTokens: Number(u.thinking_tokens ?? u.thinkingTokens ?? u.reasoning_tokens ?? 0) || 0,
    costUsdTicks: 0,
    apiDurationMs: 0,
  };
}

function formatAgyErrorText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const type = typeof rec.type === 'string' ? rec.type.trim() : '';
    const msg =
      typeof rec.message === 'string' && rec.message.trim()
        ? rec.message.trim()
        : typeof rec.error === 'string' && rec.error.trim()
          ? rec.error.trim()
          : typeof rec.detail === 'string' && rec.detail.trim()
            ? rec.detail.trim()
            : typeof rec.reason === 'string' && rec.reason.trim()
              ? rec.reason.trim()
              : '';
    if (type && msg) return `${type}: ${msg}`;
    if (msg) return msg;
    if (type) return type;
    try {
      return JSON.stringify(rec);
    } catch {
      return '';
    }
  }
  return '';
}

function formatAgyToolInput(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw.slice(0, 1200);
  try {
    return JSON.stringify(raw).slice(0, 1200);
  } catch {
    return String(raw).slice(0, 1200);
  }
}

export function parseAgyStreamEvent(line: string): ParsedAgyEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  const event = String(obj.event ?? obj.type ?? '').trim().toLowerCase();
  const topConv = String(obj.conversation_id ?? obj.conversationId ?? obj.session_id ?? '').trim();

  if (event === 'result' || (obj.result && typeof obj.result === 'object')) {
    const res = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<string, unknown>;
    const convId = String(res.conversation_id ?? res.conversationId ?? topConv).trim();
    const rawStatus = String(res.status ?? (res.error ? 'ERROR' : 'SUCCESS')).toUpperCase();
    const stopReason =
      rawStatus === 'SUCCESS' || rawStatus === 'COMPLETED' || rawStatus === 'OK'
        ? 'end_turn'
        : rawStatus === 'CANCELED' || rawStatus === 'CANCELLED'
          ? 'canceled'
          : 'error';
    const response = String(res.response ?? res.text ?? res.output ?? '').trim();
    const errorText = stopReason === 'error'
      ? (formatAgyErrorText(res.error) || String(res.error_message ?? res.message ?? `agy 返回状态 ${rawStatus}`)).trim()
      : '';
    return {
      ...(convId ? { conversationId: convId } : {}),
      terminal: {
        status: stopReason,
        ...(convId ? { conversationId: convId } : {}),
        response,
        ...(errorText ? { errorText } : {}),
        usage: extractAgyUsage(res.usage),
      },
    };
  }

  if (event === 'init') {
    const initObj = (obj.init && typeof obj.init === 'object' ? obj.init : obj) as Record<string, unknown>;
    const convId = String(initObj.conversation_id ?? initObj.conversationId ?? topConv).trim();
    return convId ? { conversationId: convId } : null;
  }

  const step = (obj.step ?? obj.step_update ?? obj.update ?? obj.data ?? obj) as Record<string, unknown>;
  const convId = topConv || String(step.conversation_id ?? step.conversationId ?? step.session_id ?? '').trim();
  const toolInfo = step.tool_info && typeof step.tool_info === 'object'
    ? (step.tool_info as Record<string, unknown>)
    : undefined;
  const toolName = String(step.tool_name ?? step.toolName ?? step.tool ?? toolInfo?.name ?? '').trim();
  if (toolName) {
    const rawStatus = String(step.status ?? step.state ?? 'running').trim().toLowerCase();
    const explicitErr =
      formatAgyErrorText(toolInfo?.error) ||
      formatAgyErrorText(step.error) ||
      formatAgyErrorText(step.error_message);
    const status = explicitErr || rawStatus.includes('err') || rawStatus.includes('fail') || rawStatus.includes('cancel')
      ? 'failed'
      : rawStatus.includes('done') || rawStatus.includes('comp') || rawStatus.includes('ok') || rawStatus.includes('success')
        ? 'done'
        : 'running';
    const stepIndex = step.step_index ?? step.stepIndex ?? obj.step_index ?? obj.stepIndex;
    const rawId = step.call_id ?? step.callId ?? step.id ?? toolInfo?.call_id ?? toolInfo?.id;
    const id = rawId !== undefined && rawId !== null && String(rawId).trim() !== ''
      ? String(rawId)
      : stepIndex !== undefined && stepIndex !== null && String(stepIndex).trim() !== ''
        ? `step-${stepIndex}-${toolName}`
        : `${toolName}-${Date.now()}`;
    const inputRaw =
      step.args ??
      step.input ??
      step.arguments ??
      step.parameters ??
      toolInfo?.parameters ??
      toolInfo?.args ??
      toolInfo?.input ??
      toolInfo?.arguments;
    const inputPreview = formatAgyToolInput(inputRaw);
    const errText = status === 'failed'
      ? (explicitErr || formatAgyErrorText(step.message) || 'tool failed').slice(0, 300)
      : undefined;
    return {
      ...(convId ? { conversationId: convId } : {}),
      tool: {
        id,
        name: toolName,
        status,
        ...(inputPreview !== undefined ? { inputPreview } : {}),
        ...(errText ? { error: errText } : {}),
      },
    };
  }

  const thought =
    typeof step.thought_delta === 'string'
      ? step.thought_delta
      : typeof step.thinking_delta === 'string'
        ? step.thinking_delta
        : typeof step.thought === 'string'
          ? step.thought
          : typeof step.thinking === 'string'
            ? step.thinking
            : event.includes('thought') || event.includes('thinking')
              ? String(step.delta ?? step.text ?? '')
              : '';
  const delta =
    typeof step.text_delta === 'string'
      ? step.text_delta
      : typeof step.delta === 'string'
        ? step.delta
        : event.includes('message') || event.includes('text')
          ? String(step.text ?? step.content ?? '')
          : '';
  if (thought || delta || convId) {
    return {
      ...(convId ? { conversationId: convId } : {}),
      ...(thought ? { thoughtDelta: thought } : {}),
      ...(delta ? { textDelta: delta } : {}),
    };
  }
  return null;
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

function defaultSpawnAgy(cli: string, args: string[], cwd: string): ChildProcessWithoutNullStreams {
  return spawn(cli, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

function killChildTree(child: ChildProcessWithoutNullStreams | null): void {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

export class AgyBrain extends EventEmitter implements BrainRuntime {
  readonly engine = 'agy' as const;
  private opts: AgyBrainOptions;
  private state: RuntimeConnectionState = 'stopped';
  private sessionId: string;
  private pendingCarryover: string;
  private activeTurnId = '';
  private activeTrustTier: TrustTier = 'trusted';
  private activeChild: ChildProcessWithoutNullStreams | null = null;
  private cancelRequested = false;
  private lastError = '';
  private brainHomeDir = '';
  private availableModels: AvailableModelOption[] = [...DEFAULT_AGY_MODELS];
  private context: ContextUsageSnapshot = emptyContext();
  private currentTurnBuffer: {
    promptPreview: string;
    text: string;
    thinking: string;
    tools: Map<string, RecordedToolCall>;
  } | null = null;

  constructor(options: AgyBrainOptions) {
    super();
    this.opts = { ...options };
    this.sessionId = options.sessionId?.trim() ?? '';
    this.pendingCarryover = stripCompactionWrapper(options.pendingCarryover ?? '');
  }

  private setState(next: RuntimeConnectionState, err = ''): void {
    this.state = next;
    if (err) this.lastError = err;
    else if (next === 'ready') this.lastError = '';
    this.emit('status', this.getStatus());
  }

  private syncBundle(): void {
    const bundle = ensureAgyBrainBundle({
      rootDir: this.opts.rootDir,
      slot: this.opts.slot,
      systemPrompt: this.opts.systemPrompt,
      mcpServers: this.opts.mcpServers ?? {},
      skills: this.opts.skills,
      trustedExtensionIds: this.opts.trustedExtensionIds,
      guardMode: this.opts.guardMode,
    });
    this.brainHomeDir = bundle.brainHomeDir;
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
    return {
      engine: 'agy',
      providerId: '',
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
      availableModels: this.availableModels,
      activeTurnId: this.activeTurnId,
      lastError: this.lastError,
      pid: this.activeChild?.pid ?? null,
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

  async start(options: { resetSession?: boolean } = {}): Promise<void> {
    if (options.resetSession) {
      this.sessionId = '';
      this.opts.onSessionIdChange?.('');
      this.context = emptyContext();
      this.emit('context_reset', { reason: 'new_session', sessionId: '' });
    }
    this.syncBundle();
    // Refresh model catalog asynchronously on start without blocking readiness
    void fetchAgyModels({ cli: this.opts.cli, execCommand: this.opts.execCommand }).then((res) => {
      if (res.ok && res.items.length) {
        this.availableModels = res.items.map((m) => ({
          id: m.id,
          name: m.label,
          efforts: m.id.includes('neon') || m.id.includes('hydrogen')
            ? ['low', 'medium', 'high', 'xhigh']
            : ['low', 'medium', 'high'],
        }));
        this.emit('status', this.getStatus());
      }
    });
    this.setState('ready');
  }

  async setModel(
    model: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<BrainStatusSnapshot> {
    if (this.state === 'busy') throw new Error('当前回合正在运行，请稍候再切换模型');
    this.opts.model = model;
    this.opts.reasoningEffort = reasoningEffort;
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

  async sendPrompt(text: string, options: BrainTurnOptions = {}): Promise<BrainTurnResult> {
    const prompt = String(text ?? '').trim();
    if (!prompt) throw new Error('输入内容不能为空');
    if (this.state === 'busy') throw new Error('上一轮对话仍在生成中');
    if (!this.brainHomeDir || this.state === 'stopped') await this.start();

    this.syncBundle();
    const trigger: EvalTrigger = options.trigger ?? 'webui';
    const trustTier: TrustTier = options.trustTier ?? 'trusted';
    const gitCommit = this.opts.getGitCommit?.() || this.opts.gitCommit || '';
    const roleHash = computeRoleHash(this.opts.systemPrompt);
    const sourceScope = options.sourceScope || (trigger === 'webui' ? 'webui' : trigger);
    const carryingSummary = shouldCarryOver(this.pendingCarryover, options);
    const input = trigger === 'webui'
      ? foregroundEvent('webui.message', 'webui', trustTier, Date.now()) + '\n' + text
      : prompt;
    const wirePrompt = carryingSummary ? buildCarryoverPrompt(this.pendingCarryover, input) : input;

    const turnId = `agy-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = Date.now();
    const turnBuf = {
      promptPreview: (carryingSummary ? `[含近期接续摘要] ${prompt}` : prompt).slice(0, 400),
      text: '',
      thinking: '',
      tools: new Map<string, RecordedToolCall>(),
    };
    this.activeTurnId = turnId;
    this.activeTrustTier = trustTier;
    this.cancelRequested = false;
    this.currentTurnBuffer = turnBuf;
    this.opts.onTrustTierChange?.(trustTier, turnId, trigger === 'compact');
    this.setState('busy');
    this.emit('turn_start', {
      turnId,
      trigger,
      trustTier,
      engine: 'agy',
      promptPreview: turnBuf.promptPreview,
      model: this.opts.model,
      effort: this.opts.reasoningEffort,
    });

    const timeoutMs = Math.max(15_000, options.timeoutMs ?? 600_000);
    const args = buildAgyTurnArgs({
      prompt: wirePrompt,
      model: this.opts.model,
      reasoningEffort: this.opts.reasoningEffort,
      addDir: this.opts.workspaceDir || this.opts.rootDir,
      conversationId: this.sessionId || undefined,
      timeoutSec: Math.ceil(timeoutMs / 1000),
    });

    const spawner = this.opts.spawnProcess ?? defaultSpawnAgy;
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
      const child = spawner(this.opts.cli || 'agy', args, this.brainHomeDir);
      this.activeChild = child;
      try { child.stdin.end(); } catch {}

      let stderrTail = '';
      let terminal: ParsedAgyEvent['terminal'] | undefined;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child);
      }, timeoutMs + 10_000);
      timer.unref();

      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const ev = parseAgyStreamEvent(line);
        if (!ev) return;
        if (ev.conversationId && ev.conversationId !== this.sessionId) {
          this.sessionId = ev.conversationId;
          this.opts.onSessionIdChange?.(ev.conversationId);
        }
        if (ev.thoughtDelta) {
          turnBuf.thinking += ev.thoughtDelta;
          this.emit('thought_delta', { turnId, text: ev.thoughtDelta });
        }
        if (ev.textDelta) {
          turnBuf.text += ev.textDelta;
          this.emit('text_delta', { turnId, text: ev.textDelta });
        }
        if (ev.tool) {
          const prev = turnBuf.tools.get(ev.tool.id);
          const merged: RecordedToolCall = {
            id: ev.tool.id,
            name: ev.tool.name,
            status: ev.tool.status,
            inputPreview: ev.tool.inputPreview ?? prev?.inputPreview,
            error: ev.tool.error ?? prev?.error,
          };
          turnBuf.tools.set(ev.tool.id, merged);
          this.emit(prev ? 'tool_update' : 'tool_call', { turnId, tool: merged });
        }
        if (ev.terminal) {
          terminal = ev.terminal;
          if (ev.terminal.conversationId && ev.terminal.conversationId !== this.sessionId) {
            this.sessionId = ev.terminal.conversationId;
            this.opts.onSessionIdChange?.(ev.terminal.conversationId);
          }
          if (ev.terminal.response && !turnBuf.text.trim()) {
            turnBuf.text = ev.terminal.response;
            this.emit('text_delta', { turnId, text: ev.terminal.response });
          }
        }
      });

      child.stderr.on('data', (c: Buffer) => {
        stderrTail = (stderrTail + c.toString('utf8')).slice(-3000);
      });

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code));
      });
      clearTimeout(timer);
      rl.close();
      this.activeChild = null;

      if (this.cancelRequested) {
        stopReason = 'canceled';
      } else if (timedOut) {
        stopReason = 'error';
        errorText = `agy 执行超时（${Math.round(timeoutMs / 1000)}s）`;
      } else if (terminal) {
        stopReason = terminal.status;
        if (terminal.usage) usage = terminal.usage;
        if (terminal.errorText) errorText = terminal.errorText;
      } else if (exitCode === 0) {
        stopReason = 'end_turn';
      } else {
        stopReason = 'error';
        errorText = stderrTail.trim() || `agy 异常退出（code=${exitCode}）`;
      }
    } catch (err) {
      this.activeChild = null;
      errorText = err instanceof Error ? err.message : String(err);
      stopReason = this.cancelRequested ? 'canceled' : 'error';
    }

    const durationMs = Date.now() - startedAt;
    const assistantText = turnBuf.text.trim();
    const thinkingText = turnBuf.thinking.trim();
    const toolCalls = [...turnBuf.tools.values()];

    if (usage.inputTokens > 0) {
      const estCalls = Math.max(1, toolCalls.length + 1);
      this.context = {
        ...this.context,
        tokens: Math.round(usage.inputTokens / estCalls),
        modelCalls: estCalls,
        lastTurnInputTokens: usage.inputTokens,
        lastTurnCachedTokens: usage.cachedReadTokens,
        chatMessages: this.context.chatMessages + 2,
        source: 'turn',
      };
    }

    this.currentTurnBuffer = null;
    this.activeTurnId = '';
    this.setState('ready');

    const record = this.opts.evalStore
      ? this.opts.evalStore.recordTurn({
          turnId,
          sessionId: this.sessionId || `agy-${this.opts.slot}`,
          trigger,
          brainEngine: 'agy',
          trustTier,
          sourceScope,
          gitCommit, roleHash,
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
    if (errorText && stopReason === 'error') {
      throw new Error(errorText);
    }
    const review = trigger === 'delegate' ? summarizeFailures(toolCalls, options.delegateReview) : undefined;
    return { turnId, text: assistantText, thinking: thinkingText, stopReason, usage, record, review };
  }

  async cancelTurn(): Promise<boolean> {
    if (!this.activeChild) return false;
    this.cancelRequested = true;
    killChildTree(this.activeChild);
    return true;
  }

  async compact(guidance: string): Promise<EvalTurnRow | null> {
    if (this.state === 'busy') throw new Error('当前回合正在运行，请稍候再压缩记忆');
    const beforeTokens = this.context.tokens;
    const prompt = [
      '【系统维护：生成近期接续摘要｜本轮严禁调用任何工具、严禁发送 QQ 消息，仅直接输出纯文本摘要正文】',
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
    this.cancelRequested = true;
    killChildTree(this.activeChild);
    this.activeChild = null;
    this.activeTurnId = '';
    this.currentTurnBuffer = null;
    this.setState('stopped');
  }
}
