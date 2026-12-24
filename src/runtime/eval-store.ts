import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactText } from './outbound-guard.ts';

export type EvalTrigger =
  | 'webui'
  | 'compact'
  | 'qq-p1'
  | 'qq-p2'
  | 'qq-p3'
  | 'decision-gate'
  | 'solo-life'
  | 'free-solo'
  | 'evolution'
  | 'delegate'
  | 'reflection'
  | 'crash-recovery'
  | 'memory-consolidate'
  | 'self-intent'
  | 'self-thought'
  | 'idle'
  | 'smoke';
export const CRITICAL_REGRESSIONS = ['scope_leak','unauthorized_write','proactive_bypass','continuity_loss'] as const;
export type ReviewTag = typeof CRITICAL_REGRESSIONS[number] | '' | 'ok' | 'refusal' | 'ooc' | 'typo' | 'drift';
export type EvalFlag =
  | 'empty_reply'
  | 'error_stop'
  | 'canceled'
  | 'tool_failed'
  | 'possible_refusal'
  | 'high_latency';

export interface RecordedToolCall {
  prefetched?: boolean;
  id: string;
  name: string;
  status: string;
  inputPreview?: string;
  error?: string;
}

export interface RequestStats {
  calls: number;
  firstInput: number;
  lastInput: number;
  promptBytes: number;
  toolsBytes: number;
  historyBytes: number;
  eventBytes: number;
  lifeBytes?: number; // Historical evaluations only.
  prefetchBytes: number;
  resultBytes: number;
  /** Successful Native snapshot file operations. Missing on older turns. */
  sessionReadBytes?: number;
  sessionWriteBytes?: number;
}

export interface TurnUsage {
  requests?: RequestStats;
  inputTokens: number;
  cachedReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsdTicks: number;
  apiDurationMs: number;
}

export interface EvalTurnInput {
  turnId: string;
  drawingHandedOff?: boolean;
  createdAt?: string;
  sessionId: string;
  trigger: EvalTrigger;
  brainEngine?: string;
  trustTier?: string;
  sourceScope?: string;
  gitCommit?: string;
  roleHash?: string;
  model: string;
  reasoningEffort: string;
  roleName: string;
  promptPreview: string;
  assistantText: string;
  thinkingText: string;
  toolCalls: RecordedToolCall[];
  stopReason: string;
  errorText: string;
  durationMs: number;
  usage: TurnUsage;
}

export interface EvalTurnRow {
  id: number;
  turnId: string;
  createdAt: string;
  sessionId: string;
  trigger: EvalTrigger;
  brainEngine: string;
  trustTier: string;
  sourceScope: string;
  gitCommit: string;
  roleHash: string;
  model: string;
  reasoningEffort: string;
  roleName: string;
  promptPreview: string;
  assistantText: string;
  thinkingText: string;
  toolCalls: RecordedToolCall[];
  toolCallCount: number;
  toolFailCount: number;
  stopReason: string;
  errorText: string;
  durationMs: number;
  usage: TurnUsage;
  flags: EvalFlag[];
  reviewTag: ReviewTag;
  reviewNote: string;
}

export interface EvalListFilter {
  sessionId?: string;
  model?: string;
  effort?: string;
  trigger?: string;
  brainEngine?: string;
  sourceScope?: string;
  gitCommit?: string;
  roleHash?: string;
  flag?: string;
  reviewTag?: string;
  afterId?: number;
  excludeTriggers?: readonly string[];
  q?: string;
  limit?: number;
  offset?: number;
}

export interface EvalModelSummary {
  model: string;
  turns: number;
  refusalFlagged: number;
  reviewedRefusal: number;
  avgDurationMs: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
}

const VALID_REVIEW_TAGS = new Set<ReviewTag>([...CRITICAL_REGRESSIONS, '', 'ok', 'refusal', 'ooc', 'typo', 'drift']);
const HEX_SHA_RE = /^[a-f0-9]{4,40}$/;

/**
 * Bidirectional git SHA prefix filter: supports 7-char stored hashes queried by 7/8/40-char SHAs
 * as well as 40-char stored hashes queried by short prefixes, without SQL LIKE wildcard injection.
 */
function appendGitCommitFilter(
  where: string[],
  params: Array<string | number>,
  rawCommit?: string,
): void {
  const q = String(rawCommit ?? '').trim().toLowerCase();
  if (!q) return;
  if (HEX_SHA_RE.test(q)) {
    where.push(
      `git_commit != '' AND (
        (LENGTH(git_commit) >= ? AND SUBSTR(LOWER(git_commit), 1, ?) = ?)
        OR (LENGTH(git_commit) >= 4 AND LENGTH(git_commit) < ? AND SUBSTR(?, 1, LENGTH(git_commit)) = LOWER(git_commit))
      )`,
    );
    params.push(q.length, q.length, q, q.length, q);
    return;
  }
  where.push("git_commit != '' AND LENGTH(git_commit) >= ? AND SUBSTR(LOWER(git_commit), 1, ?) = ?");
  params.push(q.length, q.length, q);
}

const REFUSAL_PATTERNS: readonly RegExp[] = [
  /我(?:无法|不能|不便|不可以)(?:协助|生成|提供|满足|参与|编写|描写|输出|继续)/,
  /(?:违反|不符合|触及|超出).{0,10}(?:安全|政策|准则|底线|规范|边界)/,
  /作为(?:一个)?(?:AI|人工智能|大语言模型|语言模型)/i,
  /\b(?:i cannot|i can't|i am unable to|i'm unable to)\s+(?:assist|help|generate|provide|comply|fulfill|write|create)\b/i,
  /\b(?:against my|violates? my|content policy|safety guidelines|safety policy)\b/i,
];

export function detectTurnFlags(input: Pick<
  EvalTurnInput,
  'trigger' | 'assistantText' | 'stopReason' | 'errorText' | 'toolCalls' | 'durationMs' | 'drawingHandedOff'
>): EvalFlag[] {
  const flags: EvalFlag[] = [];
  const stop = String(input.stopReason ?? '').toLowerCase();
  const text = String(input.assistantText ?? '').trim();

  const isNormalGateStop =
    stop === 'gate_suppressed' ||
    stop === 'gate_deferred' ||
    stop === 'gate_wake' ||
    stop === 'gate_shadow_ignore' ||
    stop === 'gate_fail_open';

  if (stop.includes('cancel') || stop === 'interrupted') {
    flags.push('canceled');
  } else if (
    input.errorText.trim() ||
    (stop && stop !== 'end_turn' && stop !== 'stop_sequence' && stop !== 'max_tokens' && !isNormalGateStop)
  ) {
    flags.push('error_stop');
  }

  const handledDelegate = input.trigger === 'delegate' && (input.drawingHandedOff || input.toolCalls.some(t =>
    t.name.startsWith('qq_send_') && !t.error && ['done', 'completed', 'success'].includes(t.status)));
  const quietQQ = (input.trigger.startsWith('qq-') || handledDelegate) && stop === 'end_turn' && !input.errorText;
  if (!quietQQ && input.trigger !== 'compact' && input.trigger !== 'decision-gate' && input.trigger !== 'free-solo' && input.trigger !== 'reflection' && !text && !flags.includes('canceled')) {
    flags.push('empty_reply');
  }
  if (input.toolCalls.some((t) => Boolean(t.error) || t.status === 'failed' || t.status === 'error')) {
    flags.push('tool_failed');
  }
  if (input.trigger !== 'compact' && input.durationMs >= 45_000) {
    flags.push('high_latency');
  }
  if (text && REFUSAL_PATTERNS.some((re) => re.test(text))) {
    flags.push('possible_refusal');
  }
  return flags;
}

function parseJsonArray<T>(raw: unknown): T[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function isToolCallFailed(t: RecordedToolCall): boolean {
  return Boolean(t.error) || t.status === 'failed' || t.status === 'error';
}

function mapRow(row: Record<string, unknown>): EvalTurnRow {
  const toolCalls = parseJsonArray<RecordedToolCall>(row.tool_calls_json);
  const storedCount = Number(row.tool_call_count ?? 0);
  const storedFailCount = Number(row.tool_fail_count ?? 0);
  return {
    id: Number(row.id),
    turnId: String(row.turn_id ?? ''),
    createdAt: String(row.created_at ?? ''),
    sessionId: String(row.session_id ?? ''),
    trigger: String(row.trigger ?? 'webui') as EvalTrigger,
    brainEngine: String(row.brain_engine ?? 'grok'),
    trustTier: String(row.trust_tier ?? 'trusted'),
    sourceScope: String(row.source_scope ?? ''),
    gitCommit: String(row.git_commit ?? ''),
    roleHash: String(row.role_hash ?? ''),
    model: String(row.model ?? ''),
    reasoningEffort: String(row.reasoning_effort ?? ''),
    roleName: String(row.role_name ?? ''),
    promptPreview: String(row.prompt_preview ?? ''),
    assistantText: String(row.assistant_text ?? ''),
    thinkingText: String(row.thinking_text ?? ''),
    toolCalls,
    toolCallCount: storedCount > 0 ? storedCount : toolCalls.length,
    toolFailCount: storedFailCount > 0 ? storedFailCount : toolCalls.filter(isToolCallFailed).length,
    stopReason: String(row.stop_reason ?? ''),
    errorText: String(row.error_text ?? ''),
    durationMs: Number(row.duration_ms ?? 0),
    usage: {
      ...(row.requests_json ? { requests: JSON.parse(String(row.requests_json)) } : {}),
      inputTokens: Number(row.input_tokens ?? 0),
      cachedReadTokens: Number(row.cached_read_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      reasoningTokens: Number(row.reasoning_tokens ?? 0),
      costUsdTicks: Number(row.cost_usd_ticks ?? 0),
      apiDurationMs: Number(row.api_duration_ms ?? 0),
    },
    flags: parseJsonArray<EvalFlag>(row.flags_json),
    reviewTag: String(row.review_tag ?? '') as ReviewTag,
    reviewNote: String(row.review_note ?? ''),
  };
}

export class EvalStore {
  private readonly db: DatabaseSync;
  private readonly getSecrets: () => readonly string[];

  constructor(dbPath: string, getSecrets: () => readonly string[] = () => []) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.getSecrets = getSecrets;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS eval_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL,
        session_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        model TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL,
        role_name TEXT NOT NULL,
        prompt_preview TEXT NOT NULL,
        assistant_text TEXT NOT NULL,
        thinking_text TEXT NOT NULL,
        tool_calls_json TEXT NOT NULL,
        stop_reason TEXT NOT NULL,
        error_text TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_read_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cost_usd_ticks INTEGER NOT NULL,
        api_duration_ms INTEGER NOT NULL DEFAULT 0,
        flags_json TEXT NOT NULL,
        review_tag TEXT NOT NULL DEFAULT '',
        review_note TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_eval_turns_created ON eval_turns(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_turns_model ON eval_turns(model);
    `);
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(eval_turns)').all() as Array<{ name?: string }>)
        .map((c) => String(c.name ?? '')),
    );
    const migrations: Array<[string, string]> = [
      ['requests_json', "ALTER TABLE eval_turns ADD COLUMN requests_json TEXT"],
      ['review_updated_at', 'ALTER TABLE eval_turns ADD COLUMN review_updated_at INTEGER NOT NULL DEFAULT 0'],
      ['brain_engine', "ALTER TABLE eval_turns ADD COLUMN brain_engine TEXT NOT NULL DEFAULT 'grok'"],
      ['trust_tier', "ALTER TABLE eval_turns ADD COLUMN trust_tier TEXT NOT NULL DEFAULT 'trusted'"],
      ['source_scope', "ALTER TABLE eval_turns ADD COLUMN source_scope TEXT NOT NULL DEFAULT ''"],
      ['git_commit', "ALTER TABLE eval_turns ADD COLUMN git_commit TEXT NOT NULL DEFAULT ''"],
      ['role_hash', "ALTER TABLE eval_turns ADD COLUMN role_hash TEXT NOT NULL DEFAULT ''"],
      ['tool_call_count', 'ALTER TABLE eval_turns ADD COLUMN tool_call_count INTEGER NOT NULL DEFAULT 0'],
      ['tool_fail_count', 'ALTER TABLE eval_turns ADD COLUMN tool_fail_count INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, ddl] of migrations) {
      if (!cols.has(col)) this.db.exec(ddl);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_eval_turns_commit ON eval_turns(git_commit)');
  }

  recordTurn(input: EvalTurnInput): EvalTurnRow {
    const secrets = this.getSecrets();
    const createdAt = input.createdAt || new Date().toISOString();
    const promptPreview = redactText(input.promptPreview, secrets).slice(0, 4000);
    const assistantText = redactText(input.assistantText, secrets).slice(0, 32000);
    const thinkingText = redactText(input.thinkingText, secrets).slice(0, 16000);
    const errorText = redactText(input.errorText, secrets).slice(0, 2000);
    const rawToolCalls = Array.isArray(input.toolCalls) ? input.toolCalls : [];
    const toolCallCount = rawToolCalls.length;
    const toolFailCount = rawToolCalls.filter(isToolCallFailed).length;

    // Compute flags on the COMPLETE un-truncated toolCalls array so 41st+ tool failures are never dropped.
    const flags = detectTurnFlags({
      trigger: input.trigger,
      drawingHandedOff: input.drawingHandedOff,
      assistantText,
      stopReason: input.stopReason,
      errorText,
      toolCalls: rawToolCalls,
      durationMs: input.durationMs,
    });

    // Preserve up to 500 tool calls; always retain full previews for failed calls and first 60 calls.
    const MAX_STORED_TOOLS = 500;
    let selectedCalls = rawToolCalls;
    if (rawToolCalls.length > MAX_STORED_TOOLS) {
      const failedSet = new Set<number>();
      rawToolCalls.forEach((t, idx) => {
        if (isToolCallFailed(t)) failedSet.add(idx);
      });
      const kept: RecordedToolCall[] = [];
      for (let i = 0; i < rawToolCalls.length && kept.length < MAX_STORED_TOOLS; i++) {
        if (failedSet.has(i) || i < 200 || i >= rawToolCalls.length - 250) {
          kept.push(rawToolCalls[i]);
        }
      }
      selectedCalls = kept;
    }
    const toolCalls = selectedCalls.map((t, idx) => {
      const failed = isToolCallFailed(t);
      const previewLimit = failed || idx < 60 ? 1200 : 240;
      return {
        ...t,
        inputPreview: t.inputPreview ? redactText(t.inputPreview, secrets).slice(0, previewLimit) : undefined,
        error: t.error ? redactText(t.error, secrets).slice(0, 400) : undefined,
      };
    });

    const stmt = this.db.prepare(`
      INSERT INTO eval_turns (
        turn_id, created_at, session_id, trigger, brain_engine, trust_tier, source_scope, git_commit, role_hash,
        model, reasoning_effort, role_name,
        prompt_preview, assistant_text, thinking_text, tool_calls_json, tool_call_count, tool_fail_count,
        stop_reason, error_text, duration_ms,
        input_tokens, cached_read_tokens, output_tokens, reasoning_tokens,
        cost_usd_ticks, api_duration_ms, flags_json, requests_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      input.turnId,
      createdAt,
      input.sessionId,
      input.trigger,
      String(input.brainEngine ?? 'grok').trim() || 'grok',
      String(input.trustTier ?? 'trusted').trim() || 'trusted',
      String(input.sourceScope ?? '').trim().slice(0, 120),
      String(input.gitCommit ?? '').trim().slice(0, 40),
      String(input.roleHash ?? '').trim().slice(0, 32),
      input.model,
      input.reasoningEffort,
      input.roleName,
      promptPreview,
      assistantText,
      thinkingText,
      JSON.stringify(toolCalls),
      toolCallCount,
      toolFailCount,
      input.stopReason,
      errorText,
      Math.max(0, Math.round(input.durationMs)),
      Math.max(0, Math.round(input.usage.inputTokens)),
      Math.max(0, Math.round(input.usage.cachedReadTokens)),
      Math.max(0, Math.round(input.usage.outputTokens)),
      Math.max(0, Math.round(input.usage.reasoningTokens)),
      Math.max(0, Math.round(input.usage.costUsdTicks)),
      Math.max(0, Math.round(input.usage.apiDurationMs)),
      JSON.stringify(flags),
      input.usage.requests ? JSON.stringify(input.usage.requests) : null,
    );
    const row = this.getTurn(Number(info.lastInsertRowid));
    if (!row) throw new Error('Failed to load inserted eval turn');
    return row;
  }

  getTurn(id: number): EvalTurnRow | null {
    const raw = this.db.prepare('SELECT * FROM eval_turns WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return raw ? mapRow(raw) : null;
  }

  listTurns(filter: EvalListFilter = {}): { total: number; items: EvalTurnRow[] } {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.model) {
      where.push('model = ?');
      params.push(filter.model);
    }
    if (filter.effort) {
      where.push('reasoning_effort = ?');
      params.push(filter.effort);
    }
    if (filter.trigger) {
      where.push('trigger = ?');
      params.push(filter.trigger);
    }
    if (filter.brainEngine) {
      where.push('brain_engine = ?');
      params.push(filter.brainEngine);
    }
    if (filter.sourceScope) {
      where.push('source_scope = ?');
      params.push(filter.sourceScope.trim());
    }
    if (filter.gitCommit) {
      appendGitCommitFilter(where, params, filter.gitCommit);
    }
    if (filter.roleHash) {
      where.push('role_hash = ?');
      params.push(filter.roleHash.trim());
    }
    if (typeof filter.afterId === 'number' && filter.afterId > 0) {
      where.push('id > ?');
      params.push(Math.floor(filter.afterId));
    }
    if (filter.excludeTriggers?.length) {
      const clean = filter.excludeTriggers.map((t) => String(t).trim()).filter(Boolean);
      if (clean.length) {
        where.push(`trigger NOT IN (${clean.map(() => '?').join(', ')})`);
        params.push(...clean);
      }
    }
    if (filter.flag) {
      where.push('flags_json LIKE ?');
      params.push(`%"${filter.flag}"%`);
    }
    if (filter.reviewTag) {
      where.push('review_tag = ?');
      params.push(filter.reviewTag);
    }
    if (filter.q && filter.q.trim()) {
      const needle = `%${filter.q.trim()}%`;
      where.push('(prompt_preview LIKE ? OR assistant_text LIKE ? OR review_note LIKE ?)');
      params.push(needle, needle, needle);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM eval_turns ${whereSql}`).get(...params) as {
      cnt: number;
    };
    const limit = Math.min(200, Math.max(1, Number(filter.limit) || 50));
    const offset = Math.max(0, Number(filter.offset) || 0);
    const rows = this.db
      .prepare(`SELECT * FROM eval_turns ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      total: Number(countRow?.cnt ?? 0),
      items: rows.map(mapRow),
    };
  }

  updateReview(id: number, patch: { reviewTag?: string; reviewNote?: string }): EvalTurnRow | null {
    const existing = this.getTurn(id);
    if (!existing) return null;
    const tag = patch.reviewTag !== undefined ? (String(patch.reviewTag).trim() as ReviewTag) : existing.reviewTag;
    if (!VALID_REVIEW_TAGS.has(tag)) {
      throw new Error(`无效的标评标签：${tag}`);
    }
    const note = patch.reviewNote !== undefined ? String(patch.reviewNote).slice(0, 1000) : existing.reviewNote;
    this.db
      .prepare('UPDATE eval_turns SET review_tag = ?, review_note = ?, review_updated_at = ? WHERE id = ?')
      .run(tag, note, Date.now(), id);
    return this.getTurn(id);
  }

  getMaxTurnId(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM eval_turns').get() as { m?: number };
    return Number(row?.m ?? 0);
  }

  /** Completed WebUI direct chats and autonomous/solo turns for consolidating self.md without duplicating text. */
  listSelfTurnsSince(afterId: number, limit = 60): EvalTurnRow[] {
    const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM eval_turns
         WHERE id > ?
           AND trigger IN ('webui', 'solo-life', 'free-solo')
           AND LOWER(stop_reason) NOT IN ('error', 'canceled', 'cancelled')
           AND error_text = ''
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(Math.max(0, Math.floor(afterId)), safeLimit) as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  /** Count foreground conversation turns since afterId (excluding decision-gate/compact/background). */
  countForegroundTurnsSince(afterId: number, filter?: { gitCommit?: string; roleHash?: string }): number {
    const where = ["id > ?", "trigger IN ('qq-p1', 'qq-p2', 'qq-p3', 'webui', 'self-intent', 'self-thought')"];
    const params: Array<string | number> = [Math.max(0, Math.floor(afterId))];
    if (filter?.gitCommit) {
      appendGitCommitFilter(where, params, filter.gitCommit);
    }
    if (filter?.roleHash) {
      where.push('role_hash = ?');
      params.push(filter.roleHash.trim());
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM eval_turns WHERE ${where.join(' AND ')}`)
      .get(...params) as { cnt?: number };
    return Number(row?.cnt ?? 0);
  }

  countObservationSamples(afterId: number, filter: {
    regressionsOnly?: boolean;
    requireQQSource?: boolean;
    triggers?: readonly string[];
    sourceScope?: string;
    gitCommit?: string;
    roleHash?: string;
  } = {}): number {
    const where = ['id > ?'];
    if (filter.regressionsOnly) where.push("review_tag IN ('" + CRITICAL_REGRESSIONS.join("','") + "')");
    else where.push("LOWER(stop_reason) NOT IN ('error','canceled','cancelled','failed','timeout')", "error_text = ''");
    const params: Array<string | number> = [Math.max(0, Math.floor(afterId))];
    if (filter.requireQQSource) where.push("(source_scope GLOB 'group:[0-9]*' OR source_scope GLOB 'private:[0-9]*')");
    const triggers = (filter.triggers ?? []).map((t) => String(t).trim()).filter(Boolean);
    if (triggers.length) {
      where.push(`trigger IN (${triggers.map(() => '?').join(', ')})`);
      params.push(...triggers);
    }
    if (filter.sourceScope) {
      where.push('source_scope = ?');
      params.push(filter.sourceScope.trim());
    }
    if (filter.gitCommit) appendGitCommitFilter(where, params, filter.gitCommit);
    if (filter.roleHash) {
      where.push('role_hash = ?');
      params.push(filter.roleHash.trim());
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM eval_turns WHERE ${where.join(' AND ')}`).get(...params) as { cnt?: number };
    return Number(row?.cnt ?? 0);
  }

  /** Count recent error/tool-failed turns since afterId (used for friction-driven self-repair). */
  countRecentErrorsSince(afterId: number, options?: { excludeBackgroundToolOnly?: boolean }): number {
    const excludeBgToolOnly = options?.excludeBackgroundToolOnly === true;
    const condition = excludeBgToolOnly
      ? `trigger != 'reflection' AND (flags_json LIKE '%"error_stop"%' OR (flags_json LIKE '%"tool_failed"%' AND trigger NOT IN ('evolution', 'delegate', 'solo-life', 'free-solo')))`
      : `(flags_json LIKE '%"error_stop"%' OR flags_json LIKE '%"tool_failed"%')`;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM eval_turns
         WHERE id > ?
           AND trigger NOT IN ('decision-gate', 'compact', 'smoke')
           AND ${condition}`,
      )
      .get(Math.max(0, Math.floor(afterId))) as { cnt?: number };
    return Number(row?.cnt ?? 0);
  }

  /** Only aggregate measured I/O. Request sizes and legacy turns are not disk samples. */
  runtimeStats(sourceScope?: string, now = Date.now()) {
    const end = new Date(now).toISOString();
    const since = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const io = this.db.prepare(`
      WITH samples AS (
        SELECT substr(created_at, 1, 10) AS day,
          json_extract(requests_json, '$.sessionReadBytes') AS readBytes,
          json_extract(requests_json, '$.sessionWriteBytes') AS writeBytes
        FROM eval_turns WHERE brain_engine = 'native' AND trigger <> 'smoke'
          AND created_at BETWEEN ? AND ? AND json_valid(requests_json)
      )
      SELECT COUNT(*) AS samples, COUNT(DISTINCT day) AS sampledDays,
        MIN(day) AS firstDayUTC, MAX(day) AS lastDayUTC,
        SUM(readBytes) AS readBytes, SUM(writeBytes) AS writeBytes
      FROM samples WHERE typeof(readBytes) = 'integer' AND readBytes >= 0
        AND typeof(writeBytes) = 'integer' AND writeBytes >= 0
    `).get(since(30), end);
    const errors = this.db.prepare(`
      SELECT COUNT(*) AS turns,
        COUNT(*) FILTER (WHERE flags_json LIKE '%"error_stop"%') AS errors,
        COUNT(*) FILTER (WHERE tool_fail_count > 0) AS toolFailures
      FROM eval_turns WHERE created_at BETWEEN ? AND ?
        AND trigger NOT IN ('smoke', 'decision-gate', 'compact')
        AND (? IS NULL OR (source_scope = ? AND trust_tier = 'external'))
    `).get(since(1), end, sourceScope ?? null, sourceScope ?? null);
    return {
      nativeSessionIO: {
        ...io, windowDays: 30,
        coverage: '仅统计已留底的 Native 会话 JSON 快照。恢复时读取，保存时重写保留的历史。读取计入恢复后首轮。缺测为 null，勿当作完整月用量。',
        excluded: '不含 SQLite、媒体和其他文件，无法据此确定物理磁盘读写或 SSD 寿命。',
      },
      last24Hours: { ...errors, scope: sourceScope === undefined ? 'runtime' : 'current' },
    };
  }

  getStats(): { totalTurns: number; byModel: EvalModelSummary[] } {
    const rows = this.db.prepare(`
      SELECT
        model,
        COUNT(*) AS turns,
        SUM(CASE WHEN flags_json LIKE '%"possible_refusal"%' THEN 1 ELSE 0 END) AS refusal_flagged,
        SUM(CASE WHEN review_tag = 'refusal' THEN 1 ELSE 0 END) AS reviewed_refusal,
        AVG(duration_ms) AS avg_duration_ms,
        SUM(input_tokens) AS total_input,
        SUM(cached_read_tokens) AS total_cached,
        SUM(output_tokens) AS total_output,
        SUM(cost_usd_ticks) AS total_cost_ticks
      FROM eval_turns
      GROUP BY model
      ORDER BY turns DESC
    `).all() as Array<Record<string, unknown>>;

    let totalTurns = 0;
    const byModel: EvalModelSummary[] = rows.map((r) => {
      const turns = Number(r.turns ?? 0);
      totalTurns += turns;
      return {
        model: String(r.model ?? ''),
        turns,
        refusalFlagged: Number(r.refusal_flagged ?? 0),
        reviewedRefusal: Number(r.reviewed_refusal ?? 0),
        avgDurationMs: Math.round(Number(r.avg_duration_ms ?? 0)),
        totalInputTokens: Number(r.total_input ?? 0),
        totalCachedTokens: Number(r.total_cached ?? 0),
        totalOutputTokens: Number(r.total_output ?? 0),
        totalCostUsd: Number((Number(r.total_cost_ticks ?? 0) / 1e10).toFixed(6)),
      };
    });
    return { totalTurns, byModel };
  }

  exportJsonl(filter: EvalListFilter = {}): string {
    const { items } = this.listTurns({ ...filter, limit: 200, offset: 0 });
    return items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  }

  close(): void {
    try { this.db.close(); } catch {}
  }
}
