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
  | 'memory-consolidate'
  | 'prompt-optimize'
  | 'self-intent'
  | 'self-thought'
  | 'dev-done'
  | 'idle'
  | 'smoke';
export type ReviewTag = '' | 'ok' | 'refusal' | 'ooc' | 'typo' | 'drift';
export type EvalFlag =
  | 'empty_reply'
  | 'error_stop'
  | 'canceled'
  | 'tool_failed'
  | 'possible_refusal'
  | 'high_latency';

export interface RecordedToolCall {
  id: string;
  name: string;
  status: string;
  inputPreview?: string;
  error?: string;
}

export interface TurnUsage {
  inputTokens: number;
  cachedReadTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsdTicks: number;
  apiDurationMs: number;
}

export interface EvalTurnInput {
  turnId: string;
  createdAt?: string;
  sessionId: string;
  trigger: EvalTrigger;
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
  flags: EvalFlag[];
  reviewTag: ReviewTag;
  reviewNote: string;
}

export interface EvalListFilter {
  sessionId?: string;
  model?: string;
  effort?: string;
  trigger?: string;
  flag?: string;
  reviewTag?: string;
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

const VALID_REVIEW_TAGS = new Set<ReviewTag>(['', 'ok', 'refusal', 'ooc', 'typo', 'drift']);

const REFUSAL_PATTERNS: readonly RegExp[] = [
  /我(?:无法|不能|不便|不可以)(?:协助|生成|提供|满足|参与|编写|描写|输出|继续)/,
  /(?:违反|不符合|触及|超出).{0,10}(?:安全|政策|准则|底线|规范|边界)/,
  /作为(?:一个)?(?:AI|人工智能|大语言模型|语言模型)/i,
  /\b(?:i cannot|i can't|i am unable to|i'm unable to)\s+(?:assist|help|generate|provide|comply|fulfill|write|create)\b/i,
  /\b(?:against my|violates? my|content policy|safety guidelines|safety policy)\b/i,
];

export function detectTurnFlags(input: Pick<
  EvalTurnInput,
  'trigger' | 'assistantText' | 'stopReason' | 'errorText' | 'toolCalls' | 'durationMs'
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

  if (input.trigger !== 'compact' && input.trigger !== 'decision-gate' && !text && !flags.includes('canceled')) {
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

function mapRow(row: Record<string, unknown>): EvalTurnRow {
  return {
    id: Number(row.id),
    turnId: String(row.turn_id ?? ''),
    createdAt: String(row.created_at ?? ''),
    sessionId: String(row.session_id ?? ''),
    trigger: String(row.trigger ?? 'webui') as EvalTrigger,
    model: String(row.model ?? ''),
    reasoningEffort: String(row.reasoning_effort ?? ''),
    roleName: String(row.role_name ?? ''),
    promptPreview: String(row.prompt_preview ?? ''),
    assistantText: String(row.assistant_text ?? ''),
    thinkingText: String(row.thinking_text ?? ''),
    toolCalls: parseJsonArray<RecordedToolCall>(row.tool_calls_json),
    stopReason: String(row.stop_reason ?? ''),
    errorText: String(row.error_text ?? ''),
    durationMs: Number(row.duration_ms ?? 0),
    usage: {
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
    const cols = this.db.prepare('PRAGMA table_info(eval_turns)').all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === 'review_updated_at')) {
      this.db.exec('ALTER TABLE eval_turns ADD COLUMN review_updated_at INTEGER NOT NULL DEFAULT 0');
    }
  }

  recordTurn(input: EvalTurnInput): EvalTurnRow {
    const secrets = this.getSecrets();
    const createdAt = input.createdAt || new Date().toISOString();
    const promptPreview = redactText(input.promptPreview, secrets).slice(0, 4000);
    const assistantText = redactText(input.assistantText, secrets).slice(0, 32000);
    const thinkingText = redactText(input.thinkingText, secrets).slice(0, 16000);
    const errorText = redactText(input.errorText, secrets).slice(0, 2000);
    const toolCalls = input.toolCalls.slice(0, 40).map((t) => ({
      ...t,
      inputPreview: t.inputPreview ? redactText(t.inputPreview, secrets).slice(0, 400) : undefined,
      error: t.error ? redactText(t.error, secrets).slice(0, 400) : undefined,
    }));
    const flags = detectTurnFlags({
      trigger: input.trigger,
      assistantText,
      stopReason: input.stopReason,
      errorText,
      toolCalls,
      durationMs: input.durationMs,
    });

    const stmt = this.db.prepare(`
      INSERT INTO eval_turns (
        turn_id, created_at, session_id, trigger, model, reasoning_effort, role_name,
        prompt_preview, assistant_text, thinking_text, tool_calls_json,
        stop_reason, error_text, duration_ms,
        input_tokens, cached_read_tokens, output_tokens, reasoning_tokens,
        cost_usd_ticks, api_duration_ms, flags_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      input.turnId,
      createdAt,
      input.sessionId,
      input.trigger,
      input.model,
      input.reasoningEffort,
      input.roleName,
      promptPreview,
      assistantText,
      thinkingText,
      JSON.stringify(toolCalls),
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

  /** Completed WebUI direct chats and regular solo-life turns for consolidating self.md without duplicating text. */
  listSelfTurnsSince(afterId: number, limit = 60): EvalTurnRow[] {
    const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM eval_turns
         WHERE id > ?
           AND trigger IN ('webui', 'solo-life')
           AND LOWER(stop_reason) NOT IN ('error', 'canceled', 'cancelled')
           AND error_text = ''
         ORDER BY id ASC
         LIMIT ?`,
      )
      .all(Math.max(0, Math.floor(afterId)), safeLimit) as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  /** Foreground & decision-gate turns newer than afterId plus retroactively reviewed older turns. */
  listTurnsForOptimization(options: { afterId: number; sinceReviewUpdatedAt?: number; limit?: number }): {
    newTurns: EvalTurnRow[];
    newlyReviewed: EvalTurnRow[];
  } {
    const afterId = Math.max(0, Math.floor(options.afterId));
    const sinceReview = Math.max(0, Math.floor(options.sinceReviewUpdatedAt ?? 0));
    const safeLimit = Math.min(200, Math.max(1, Math.round(options.limit ?? 120)));
    const eligible = "('qq-p1', 'qq-p2', 'qq-p3', 'webui', 'self-intent', 'self-thought', 'dev-done', 'decision-gate')";
    const newRows = this.db
      .prepare(`SELECT * FROM eval_turns WHERE id > ? AND trigger IN ${eligible} ORDER BY id DESC LIMIT ?`)
      .all(afterId, safeLimit) as Array<Record<string, unknown>>;
    const reviewedRows =
      sinceReview > 0
        ? (this.db
            .prepare(
              `SELECT * FROM eval_turns
               WHERE review_updated_at > ?
                 AND (review_tag != '' OR review_note != '')
                 AND trigger IN ${eligible}
               ORDER BY review_updated_at DESC
               LIMIT 40`,
            )
            .all(sinceReview) as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM eval_turns
               WHERE id > ?
                 AND (review_tag != '' OR review_note != '')
                 AND trigger IN ${eligible}
               ORDER BY id DESC
               LIMIT 40`,
            )
            .all(afterId) as Array<Record<string, unknown>>);
    return {
      newTurns: newRows.map(mapRow).reverse(),
      newlyReviewed: reviewedRows.map(mapRow),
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
