import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { AgyPermissionMode, CompanionConfig } from '../config.ts';
import { formatLocalClockLabel } from '../life/store.ts';
import {
  emptyAgyUsage,
  trimLogTail,
  type AgyJobActor,
  type AgyJobRow,
  type AgyJobStatus,
  type AgyJobUsage,
  type DevJobStore,
} from './store.ts';

export type AgyQuotaGroupId = 'gemini' | '3p';

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: '5h' | 'weekly' | string;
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

export interface StartAgyJobInput {
  actor: AgyJobActor;
  title: string;
  prompt: string;
  cwd?: string;
  conversationId?: string;
  notifyTargetKey?: string;
  intentId?: number;
  ignoreQuotaWarning?: boolean;
}

export type StartAgyJobResult =
  | {
      started: true;
      job: AgyJobRow;
      quotaWarning: string;
      quota: AgyUsageSnapshot | null;
    }
  | {
      started: false;
      belowThreshold?: true;
      error?: string;
      warning?: string;
      hint?: string;
      quota?: AgyUsageSnapshot | null;
      runningJobs?: Array<{ id: number; title: string; cwd: string; startedAt: number }>;
    };

export interface AgyRunnerStatusSnapshot {
  enabled: boolean;
  cli: string;
  model: string;
  permissionMode: AgyPermissionMode;
  sandbox: boolean;
  defaultProjectsDir: string;
  maxConcurrent: number;
  timeoutMin: number;
  min5hPct: number;
  minWeeklyPct: number;
  usageCacheSec: number;
  runningCount: number;
  runningJobIds: number[];
  counts: ReturnType<DevJobStore['getCounts']>;
  lastUsage: AgyUsageSnapshot | null;
  lastUsageError: string;
}

export type ExecCommandFn = (
  cli: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export type SpawnAgyFn = (
  cli: string,
  args: string[],
  cwd: string,
) => ChildProcessWithoutNullStreams;

export interface AgyDevRunnerOptions {
  rootDir: string;
  getConfig: () => CompanionConfig;
  store: DevJobStore;
  onJobFinished?: (job: AgyJobRow) => void;
  execCommand?: ExecCommandFn;
  spawnProcess?: SpawnAgyFn;
  now?: () => number;
}

export function inferAgyQuotaGroup(modelId: string): AgyQuotaGroupId {
  const m = String(modelId ?? '').trim().toLowerCase();
  if (m.startsWith('claude') || m.startsWith('gpt') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) {
    return '3p';
  }
  return 'gemini';
}

function cleanResetIso(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const ms = Date.parse(s);
  if (!Number.isFinite(ms) || ms <= 86_400_000) return '';
  return new Date(ms).toISOString();
}

function formatResetLabel(iso: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return formatLocalClockLabel(ms);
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

/** Parse official `agy usage --json` stdout into normalized dual-group quota snapshot. */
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
  } catch (err) {
    return {
      ok: false,
      fetchedAt: opts.fetchedAt,
      cached: false,
      model: opts.model,
      targetGroupId,
      thresholds,
      groups: [],
      targetGroup: null,
      error: `无法解析 agy usage JSON：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const cmd = (parsed.command ?? (parsed.result as Record<string, unknown> | undefined)?.command) as
    | Record<string, unknown>
    | undefined;
  const data = (cmd?.data ?? parsed.data ?? {}) as Record<string, unknown>;
  const rawGroups = Array.isArray(data.groups) ? (data.groups as Array<Record<string, unknown>>) : [];

  const groups: AgyQuotaGroup[] = rawGroups.map((g) => {
    const rawBuckets = Array.isArray(g.buckets) ? (g.buckets as Array<Record<string, unknown>>) : [];
    const buckets: AgyQuotaBucket[] = rawBuckets.map((b) => {
      const frac = Number(b.remaining_fraction ?? b.remainingFraction ?? 0);
      const resetTime = cleanResetIso(b.reset_time ?? b.resetTime);
      return {
        id: String(b.id ?? ''),
        name: String(b.name ?? ''),
        window: String(b.window ?? ''),
        remainingFraction: Number.isFinite(frac) ? frac : 0,
        remainingPct: roundPct(frac),
        resetTime,
        resetLabel: formatResetLabel(resetTime),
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

  const matched = groups.find((g) => g.groupId === targetGroupId) ?? groups[0] ?? null;
  let targetGroup: (AgyQuotaGroup & { warningText: string }) | null = null;
  if (matched) {
    const reasons: string[] = [];
    if (matched.below5h) {
      reasons.push(
        `5h 剩余 ${matched.pct5h}% < 阈值 ${opts.min5hPct}%${matched.reset5hLabel ? `（预计 ${matched.reset5hLabel} 刷新）` : ''}`,
      );
    }
    if (matched.belowWeekly) {
      reasons.push(
        `周额度剩余 ${matched.pctWeekly}% < 阈值 ${opts.minWeeklyPct}%${matched.resetWeeklyLabel ? `（预计 ${matched.resetWeeklyLabel} 刷新）` : ''}`,
      );
    }
    targetGroup = {
      ...matched,
      warningText: reasons.length ? `${matched.name} 配额低于阈值：${reasons.join('；')}` : '',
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

/** Parse `agy models` stdout (`<id>\t<label>`). */
export function parseAgyModelsOutput(raw: string): AgyModelOption[] {
  const out: AgyModelOption[] = [];
  const seen = new Set<string>();
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Usage:')) continue;
    const parts = trimmed.split('\t');
    const id = String(parts[0] ?? '').trim();
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = String(parts[1] ?? id).trim() || id;
    out.push({ id, label, group: inferAgyQuotaGroup(id) });
  }
  return out;
}

export function buildAgyPrintArgs(params: {
  prompt: string;
  model: string;
  permissionMode: AgyPermissionMode;
  sandbox: boolean;
  conversationId?: string;
  timeoutMin: number;
}): string[] {
  const args: string[] = [
    '-p',
    params.prompt,
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
  ];
  const model = params.model.trim();
  if (model) args.push('--model', model);
  if (params.permissionMode === 'bypass') {
    args.push('--dangerously-skip-permissions');
  } else {
    args.push('--mode', params.permissionMode);
  }
  if (params.sandbox) args.push('--sandbox');
  const convId = String(params.conversationId ?? '').trim();
  if (convId) args.push('--conversation', convId);
  if (params.timeoutMin > 0) args.push('--print-timeout', `${params.timeoutMin}m`);
  return args;
}

export interface ParsedAgyStreamEvent {
  conversationId?: string;
  logLine?: string;
  terminal?: {
    status: Exclude<AgyJobStatus, 'running'>;
    conversationId?: string;
    response: string;
    errorText?: string;
    numTurns?: number;
    usage?: AgyJobUsage;
  };
}

function extractUsage(raw: unknown): AgyJobUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
  const outputTokens = Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
  const thinkingTokens = Number(u.thinking_tokens ?? u.thinkingTokens ?? 0) || 0;
  const cacheReadTokens = Number(u.cache_read_tokens ?? u.cacheReadTokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens ?? u.totalTokens ?? inputTokens + outputTokens + thinkingTokens) || 0;
  return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens };
}

function mapTerminalStatus(raw: unknown): Exclude<AgyJobStatus, 'running'> {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'SUCCESS' || s === 'COMPLETED' || s === 'OK') return 'completed';
  if (s === 'CANCELED' || s === 'CANCELLED') return 'canceled';
  if (s === 'TIMEOUT' || s === 'TIMED_OUT') return 'timeout';
  return 'failed';
}

function compactText(raw: unknown, maxLen = 220): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

/** Parse one NDJSON line emitted by `agy -p --output-format stream-json`. */
export function parseAgyStreamLine(line: string): ParsedAgyStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) {
    return { logLine: compactText(trimmed, 300) };
  }
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return { logLine: compactText(trimmed, 300) };
  }

  const event = String(obj.event ?? obj.type ?? '').trim().toLowerCase();
  const topConvId = String(obj.conversation_id ?? obj.conversationId ?? obj.session_id ?? '').trim();

  if (event === 'result' || obj.result && typeof obj.result === 'object') {
    const res = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<string, unknown>;
    const convId = String(res.conversation_id ?? res.conversationId ?? topConvId).trim();
    const status = mapTerminalStatus(res.status ?? (res.error ? 'ERROR' : 'SUCCESS'));
    const response = String(res.response ?? res.text ?? res.output ?? '').trim();
    const errorText = String(res.error ?? res.error_message ?? res.message ?? '').trim();
    const numTurns = Number(res.num_turns ?? res.numTurns ?? 0) || 0;
    const usage = extractUsage(res.usage);
    return {
      ...(convId ? { conversationId: convId } : {}),
      logLine: `[${status}] ${compactText(response || errorText || '任务结束', 240)}`,
      terminal: {
        status,
        ...(convId ? { conversationId: convId } : {}),
        response,
        ...(status !== 'completed' ? { errorText: errorText || response || `agy 返回状态 ${String(res.status ?? 'ERROR')}` } : {}),
        numTurns,
        usage,
      },
    };
  }

  if (event === 'init') {
    const initObj = (obj.init && typeof obj.init === 'object' ? obj.init : obj) as Record<string, unknown>;
    const convId = String(initObj.conversation_id ?? initObj.conversationId ?? topConvId).trim();
    const model = String(initObj.model ?? '').trim();
    return {
      ...(convId ? { conversationId: convId } : {}),
      logLine: `[init]${model ? ` model=${model}` : ''}${convId ? ` conv=${convId.slice(0, 8)}` : ''}`,
    };
  }

  if (event === 'error') {
    const msg = compactText(obj.error ?? obj.message ?? trimmed, 300);
    return {
      ...(topConvId ? { conversationId: topConvId } : {}),
      logLine: `[error] ${msg}`,
    };
  }

  // Incremental step_update / tool / delta events
  const step = (obj.step ?? obj.step_update ?? obj.update ?? obj.data ?? obj) as Record<string, unknown>;
  const stepType = String(step.step_type ?? step.type ?? obj.step_type ?? event ?? 'step').trim();
  const toolName = String(step.tool_name ?? step.toolName ?? step.tool ?? step.name ?? '').trim();
  const toolStatus = String(step.status ?? step.state ?? '').trim();
  const textSnippet = compactText(
    step.summary ?? step.title ?? step.text ?? step.delta ?? step.content ?? step.thought ?? step.message ?? '',
    220,
  );
  if (!toolName && !textSnippet) {
    return topConvId ? { conversationId: topConvId } : null;
  }
  const tag = toolName ? `${toolName}${toolStatus ? `:${toolStatus}` : ''}` : stepType;
  return {
    ...(topConvId ? { conversationId: topConvId } : {}),
    logLine: textSnippet ? `[${tag}] ${textSnippet}` : `[${tag}]`,
  };
}

function defaultExecCommand(
  cli: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`执行 ${cli} ${args[0] ?? ''} 超时（${Math.round(timeoutMs / 1000)}s）`));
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

function defaultSpawnAgy(cli: string, args: string[], cwd: string): ChildProcessWithoutNullStreams {
  return spawn(cli, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

interface ActiveJobHandle {
  jobId: number;
  title: string;
  cwd: string;
  startedAt: number;
  child: ChildProcessWithoutNullStreams;
  cancelRequested: boolean;
  timedOut: boolean;
  timer: NodeJS.Timeout | null;
}

export class AgyDevRunner extends EventEmitter {
  private readonly rootDir: string;
  private readonly getConfig: () => CompanionConfig;
  private readonly store: DevJobStore;
  private readonly onJobFinished?: (job: AgyJobRow) => void;
  private readonly execCommand: ExecCommandFn;
  private readonly spawnProcess: SpawnAgyFn;
  private readonly nowFn: () => number;

  private readonly active = new Map<number, ActiveJobHandle>();
  private lastUsage: AgyUsageSnapshot | null = null;
  private lastUsageError = '';
  private cachedModels: { at: number; items: AgyModelOption[] } | null = null;

  constructor(options: AgyDevRunnerOptions) {
    super();
    this.rootDir = options.rootDir;
    this.getConfig = options.getConfig;
    this.store = options.store;
    this.onJobFinished = options.onJobFinished;
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnAgy;
    this.nowFn = options.now ?? (() => Date.now());

    this.store.markInterruptedOnBoot();
  }

  getStatus(): AgyRunnerStatusSnapshot {
    const dev = this.getConfig().dev;
    return {
      enabled: dev.enabled,
      cli: dev.cli,
      model: dev.model,
      permissionMode: dev.permissionMode,
      sandbox: dev.sandbox,
      defaultProjectsDir: dev.defaultProjectsDir,
      maxConcurrent: dev.maxConcurrent,
      timeoutMin: dev.timeoutMin,
      min5hPct: dev.min5hPct,
      minWeeklyPct: dev.minWeeklyPct,
      usageCacheSec: dev.usageCacheSec,
      runningCount: this.active.size,
      runningJobIds: [...this.active.keys()],
      counts: this.store.getCounts(),
      lastUsage: this.lastUsage,
      lastUsageError: this.lastUsageError,
    };
  }

  emitStatus(): void {
    this.emit('status', this.getStatus());
  }

  resolveJobCwd(rawCwd?: string): string {
    const dev = this.getConfig().dev;
    const baseDir = path.resolve(this.rootDir, dev.defaultProjectsDir || 'state/grok-workspace/projects');
    const clean = String(rawCwd ?? '').trim();
    const target = !clean ? baseDir : path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);
    fs.mkdirSync(target, { recursive: true });
    return target;
  }

  async getUsage(options: { refresh?: boolean } = {}): Promise<AgyUsageSnapshot> {
    const dev = this.getConfig().dev;
    const now = this.nowFn();
    const cacheMs = Math.max(5, dev.usageCacheSec) * 1000;
    if (
      !options.refresh &&
      this.lastUsage &&
      this.lastUsage.ok &&
      now - this.lastUsage.fetchedAt < cacheMs &&
      this.lastUsage.model === dev.model &&
      this.lastUsage.thresholds.min5hPct === dev.min5hPct &&
      this.lastUsage.thresholds.minWeeklyPct === dev.minWeeklyPct
    ) {
      return { ...this.lastUsage, cached: true };
    }

    try {
      const res = await this.execCommand(dev.cli, ['usage', '--json'], 20_000);
      if (res.code !== 0 && !res.stdout.trim()) {
        throw new Error(res.stderr.trim() || `agy usage 退出码 ${res.code}`);
      }
      const snap = parseAgyUsageJson(res.stdout, {
        model: dev.model,
        min5hPct: dev.min5hPct,
        minWeeklyPct: dev.minWeeklyPct,
        fetchedAt: this.nowFn(),
      });
      if (snap.ok) {
        this.lastUsage = snap;
        this.lastUsageError = '';
      } else {
        this.lastUsageError = snap.error || '配额解析失败';
      }
      this.emitStatus();
      return snap;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastUsageError = msg.slice(0, 300);
      this.emitStatus();
      return {
        ok: false,
        fetchedAt: this.nowFn(),
        cached: false,
        model: dev.model,
        targetGroupId: inferAgyQuotaGroup(dev.model),
        thresholds: { min5hPct: dev.min5hPct, minWeeklyPct: dev.minWeeklyPct },
        groups: [],
        targetGroup: null,
        error: this.lastUsageError,
      };
    }
  }

  async listModels(options: { refresh?: boolean } = {}): Promise<{ ok: boolean; items: AgyModelOption[]; error?: string }> {
    const dev = this.getConfig().dev;
    const now = this.nowFn();
    if (!options.refresh && this.cachedModels && now - this.cachedModels.at < 5 * 60_000) {
      return { ok: true, items: this.cachedModels.items };
    }
    try {
      const res = await this.execCommand(dev.cli, ['models'], 15_000);
      if (res.code !== 0 && !res.stdout.trim()) {
        throw new Error(res.stderr.trim() || `agy models 退出码 ${res.code}`);
      }
      const items = parseAgyModelsOutput(res.stdout);
      if (items.length > 0) {
        this.cachedModels = { at: this.nowFn(), items };
        return { ok: true, items };
      }
      throw new Error('agy models 未返回任何可用模型');
    } catch (err) {
      const fallback: AgyModelOption[] = dev.model
        ? [{ id: dev.model, label: `${dev.model} (当前配置)`, group: inferAgyQuotaGroup(dev.model) }]
        : [];
      return {
        ok: false,
        items: fallback,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async startJob(input: StartAgyJobInput): Promise<StartAgyJobResult> {
    const dev = this.getConfig().dev;
    if (!dev.enabled) {
      return { started: false, error: 'agy 开发协作尚未启用（请在控制台「自主生活 → 开发协作」开启）' };
    }
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim();
    const prompt = String(input.prompt ?? '').trim();
    if (!title) return { started: false, error: '任务标题 title 不能为空' };
    if (!prompt) return { started: false, error: '任务说明 prompt 不能为空' };

    if (this.active.size >= dev.maxConcurrent) {
      return {
        started: false,
        error: `已达最大并发上限（${this.active.size}/${dev.maxConcurrent}），请等待当前任务完成或取消后再启动`,
        runningJobs: [...this.active.values()].map((h) => ({
          id: h.jobId,
          title: h.title,
          cwd: h.cwd,
          startedAt: h.startedAt,
        })),
      };
    }

    let cwd: string;
    try {
      cwd = this.resolveJobCwd(input.cwd);
    } catch (err) {
      return { started: false, error: `无法准备工作目录：${err instanceof Error ? err.message : String(err)}` };
    }

    // Soft quota check before spending any quota
    const quota = await this.getUsage({ refresh: true });
    const warning = quota.ok && quota.targetGroup?.belowThreshold ? quota.targetGroup.warningText : '';
    if (warning && input.ignoreQuotaWarning !== true) {
      return {
        started: false,
        belowThreshold: true,
        warning,
        quota,
        hint: '当前配额低于设定阈值（仅软提醒，未硬拦）。可先自己写轻量原型、用 self_schedule_create 约到刷新时间后再执行，或传 ignoreQuotaWarning=true 立即启动。',
      };
    }

    const quotaWarning = warning || (!quota.ok && quota.error ? `用量查询失败（已放行）：${quota.error}` : '');
    const job = this.store.createJob({
      actor: input.actor,
      title,
      prompt,
      cwd,
      model: dev.model,
      permissionMode: dev.permissionMode,
      sandbox: dev.sandbox,
      conversationId: input.conversationId,
      notifyTargetKey: input.notifyTargetKey,
      intentId: input.intentId,
      quotaWarning,
    });

    const args = buildAgyPrintArgs({
      prompt,
      model: dev.model,
      permissionMode: dev.permissionMode,
      sandbox: dev.sandbox,
      conversationId: input.conversationId,
      timeoutMin: dev.timeoutMin,
    });

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnProcess(dev.cli, args, cwd);
      try { child.stdin.end(); } catch {}
    } catch (err) {
      const msg = `无法启动 ${dev.cli}：${err instanceof Error ? err.message : String(err)}`;
      const failed = this.store.finishJob(job.id, { status: 'failed', errorText: msg });
      this.emitStatus();
      if (failed) {
        this.emit('job_done', failed);
        this.onJobFinished?.(failed);
      }
      return { started: false, error: msg };
    }

    const handle: ActiveJobHandle = {
      jobId: job.id,
      title: job.title,
      cwd,
      startedAt: job.startedAt,
      child,
      cancelRequested: false,
      timedOut: false,
      timer: null,
    };

    if (dev.timeoutMin > 0) {
      const hardMs = dev.timeoutMin * 60_000 + 30_000;
      handle.timer = setTimeout(() => {
        if (!this.active.has(job.id)) return;
        handle.timedOut = true;
        try { child.kill(); } catch {}
      }, hardMs);
      handle.timer.unref();
    }

    this.active.set(job.id, handle);
    this.emit('job_start', job);
    this.emitStatus();

    let logTail = '';
    let stderrTail = '';
    let convId = job.conversationId;
    let lastTextLine = '';
    let terminal: ParsedAgyStreamEvent['terminal'] | undefined;
    let lastFlushAt = 0;

    const pushLog = (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      const stamped = `${clean}\n`;
      logTail = trimLogTail(logTail + stamped);
      const now = this.nowFn();
      this.emit('job_log', { jobId: job.id, line: clean, at: now });
      if (now - lastFlushAt >= 1500) {
        lastFlushAt = now;
        this.store.updateProgress(job.id, { conversationId: convId, logTail });
      }
    };

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const ev = parseAgyStreamLine(line);
      if (!ev) return;
      if (ev.conversationId && ev.conversationId !== convId) {
        convId = ev.conversationId;
        this.store.updateProgress(job.id, { conversationId: convId });
      }
      if (ev.logLine) {
        lastTextLine = ev.logLine;
        pushLog(ev.logLine);
      }
      if (ev.terminal) {
        terminal = ev.terminal;
        if (ev.terminal.conversationId) convId = ev.terminal.conversationId;
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const s = chunk.toString('utf8');
      stderrTail = trimLogTail(stderrTail + s);
      for (const l of s.split(/\r?\n/)) {
        const t = l.trim();
        if (t) pushLog(`[stderr] ${compactText(t, 280)}`);
      }
    });

    let finalized = false;
    const finalize = (code: number | null, spawnErr?: Error) => {
      if (finalized) return;
      finalized = true;
      rl.close();
      if (handle.timer) clearTimeout(handle.timer);
      this.active.delete(job.id);

      let status: Exclude<AgyJobStatus, 'running'>;
      let summary = terminal?.response || '';
      let errorText = terminal?.errorText || '';

      if (handle.cancelRequested) {
        status = 'canceled';
        errorText = errorText || '已手动中止';
      } else if (handle.timedOut) {
        status = 'timeout';
        errorText = errorText || `执行超过 ${dev.timeoutMin} 分钟已自动中止`;
      } else if (spawnErr) {
        status = 'failed';
        errorText = `启动/运行失败：${spawnErr.message}`;
      } else if (terminal) {
        status = terminal.status;
      } else if (code === 0) {
        status = 'completed';
        summary = summary || lastTextLine || '任务已退出（无结构化结果正文）';
      } else {
        status = 'failed';
        errorText = stderrTail.trim().slice(-600) || `agy 进程异常退出（code=${String(code)}）`;
      }

      const finished = this.store.finishJob(job.id, {
        status,
        conversationId: convId,
        summary,
        errorText,
        logTail,
        usage: terminal?.usage ?? emptyAgyUsage(),
        numTurns: terminal?.numTurns ?? 0,
      });
      this.emitStatus();
      if (finished) {
        this.emit('job_done', finished);
        try {
          this.onJobFinished?.(finished);
        } catch (err) {
          console.warn(`[dev] onJobFinished 回调异常：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Refresh cached quota asynchronously in background after completion
      void this.getUsage({ refresh: true }).catch(() => {});
    };

    child.on('error', (err) => finalize(null, err));
    child.on('close', (code) => finalize(code));

    return { started: true, job, quotaWarning, quota: quota.ok ? quota : null };
  }

  cancelJob(jobId: number): boolean {
    const handle = this.active.get(jobId);
    if (!handle) return false;
    handle.cancelRequested = true;
    try {
      handle.child.kill();
    } catch {}
    const forceTimer = setTimeout(() => {
      if (!this.active.has(jobId)) return;
      try { handle.child.kill('SIGKILL'); } catch {}
    }, 3_000);
    forceTimer.unref();
    return true;
  }

  stop(): void {
    for (const handle of this.active.values()) {
      handle.cancelRequested = true;
      if (handle.timer) clearTimeout(handle.timer);
      try { handle.child.kill(); } catch {}
    }
    this.active.clear();
  }
}
