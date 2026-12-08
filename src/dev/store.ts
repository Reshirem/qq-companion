import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgyPermissionMode } from '../config.ts';
import { redactText } from '../runtime/outbound-guard.ts';

export type AgyJobActor = 'solo' | 'webui';
export type AgyJobStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'timeout'
  | 'interrupted';

export interface AgyJobUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
}

export interface AgyJobRow {
  id: number;
  actor: AgyJobActor;
  title: string;
  prompt: string;
  cwd: string;
  model: string;
  permissionMode: AgyPermissionMode;
  sandbox: boolean;
  conversationId: string;
  notifyTargetKey: string;
  intentId: number;
  status: AgyJobStatus;
  summary: string;
  errorText: string;
  logTail: string;
  usage: AgyJobUsage;
  quotaWarning: string;
  numTurns: number;
  createdAt: number;
  startedAt: number;
  finishedAt: number;
  notifiedAt: number;
}

export interface AgyJobCounts {
  running: number;
  completed: number;
  failed: number;
  total: number;
}

const VALID_STATUSES = new Set<AgyJobStatus>([
  'running',
  'completed',
  'failed',
  'canceled',
  'timeout',
  'interrupted',
]);

const MAX_LOG_TAIL_CHARS = 16_000;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_ERROR_CHARS = 1_200;
const MAX_PROMPT_CHARS = 24_000;

export function emptyAgyUsage(): AgyJobUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
}

function parseUsageJson(raw: unknown): AgyJobUsage {
  if (typeof raw !== 'string' || !raw.trim()) return emptyAgyUsage();
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    return {
      inputTokens: Number(obj.inputTokens ?? obj.input_tokens ?? 0) || 0,
      outputTokens: Number(obj.outputTokens ?? obj.output_tokens ?? 0) || 0,
      thinkingTokens: Number(obj.thinkingTokens ?? obj.thinking_tokens ?? 0) || 0,
      cacheReadTokens: Number(obj.cacheReadTokens ?? obj.cache_read_tokens ?? 0) || 0,
      totalTokens: Number(obj.totalTokens ?? obj.total_tokens ?? 0) || 0,
    };
  } catch {
    return emptyAgyUsage();
  }
}

function mapJob(row: Record<string, unknown>): AgyJobRow {
  return {
    id: Number(row.id),
    actor: String(row.actor ?? 'solo') === 'webui' ? 'webui' : 'solo',
    title: String(row.title ?? ''),
    prompt: String(row.prompt ?? ''),
    cwd: String(row.cwd ?? ''),
    model: String(row.model ?? ''),
    permissionMode: String(row.permission_mode ?? 'auto') as AgyPermissionMode,
    sandbox: Number(row.sandbox ?? 0) === 1,
    conversationId: String(row.conversation_id ?? ''),
    notifyTargetKey: String(row.notify_target_key ?? ''),
    intentId: Number(row.intent_id ?? 0),
    status: String(row.status ?? 'running') as AgyJobStatus,
    summary: String(row.summary ?? ''),
    errorText: String(row.error_text ?? ''),
    logTail: String(row.log_tail ?? ''),
    usage: parseUsageJson(row.usage_json),
    quotaWarning: String(row.quota_warning ?? ''),
    numTurns: Number(row.num_turns ?? 0),
    createdAt: Number(row.created_at ?? 0),
    startedAt: Number(row.started_at ?? 0),
    finishedAt: Number(row.finished_at ?? 0),
    notifiedAt: Number(row.notified_at ?? 0),
  };
}

export function trimLogTail(text: string): string {
  if (text.length <= MAX_LOG_TAIL_CHARS) return text;
  return text.slice(text.length - MAX_LOG_TAIL_CHARS);
}

export class DevJobStore {
  private readonly db: DatabaseSync;
  private readonly getSecrets: () => readonly string[];
  private readonly nowFn: () => number;

  constructor(
    dbPath: string,
    options: { getSecrets?: () => readonly string[]; now?: () => number } = {},
  ) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.getSecrets = options.getSecrets ?? (() => []);
    this.nowFn = options.now ?? (() => Date.now());
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS agy_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor TEXT NOT NULL DEFAULT 'solo',
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT NOT NULL,
        permission_mode TEXT NOT NULL DEFAULT 'auto',
        sandbox INTEGER NOT NULL DEFAULT 0,
        conversation_id TEXT NOT NULL DEFAULT '',
        notify_target_key TEXT NOT NULL DEFAULT '',
        intent_id INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        summary TEXT NOT NULL DEFAULT '',
        error_text TEXT NOT NULL DEFAULT '',
        log_tail TEXT NOT NULL DEFAULT '',
        usage_json TEXT NOT NULL DEFAULT '{}',
        quota_warning TEXT NOT NULL DEFAULT '',
        num_turns INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL DEFAULT 0,
        notified_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_agy_jobs_status_created ON agy_jobs(status, created_at DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  private scrub(text: string, maxLen: number, keepTail = false): string {
    const clean = redactText(String(text ?? ''), this.getSecrets());
    if (clean.length <= maxLen) return clean;
    return keepTail ? clean.slice(clean.length - maxLen) : clean.slice(0, maxLen);
  }

  markInterruptedOnBoot(): number {
    const now = this.nowFn();
    const info = this.db
      .prepare(
        `UPDATE agy_jobs
         SET status = 'interrupted',
             error_text = CASE WHEN error_text = '' THEN '服务重启，后台 agy 子进程已中断' ELSE error_text END,
             finished_at = CASE WHEN finished_at = 0 THEN ? ELSE finished_at END
         WHERE status = 'running'`,
      )
      .run(now);
    return Number(info.changes);
  }

  createJob(input: {
    actor: AgyJobActor;
    title: string;
    prompt: string;
    cwd: string;
    model: string;
    permissionMode: AgyPermissionMode;
    sandbox: boolean;
    conversationId?: string;
    notifyTargetKey?: string;
    intentId?: number;
    quotaWarning?: string;
  }): AgyJobRow {
    const now = this.nowFn();
    const title = this.scrub(input.title.replace(/\s+/g, ' ').trim(), 120);
    const prompt = this.scrub(input.prompt.trim(), MAX_PROMPT_CHARS);
    if (!title) throw new Error('任务标题 title 不能为空');
    if (!prompt) throw new Error('任务说明 prompt 不能为空');
    const cwd = String(input.cwd ?? '').trim();
    if (!cwd) throw new Error('工作目录 cwd 不能为空');

    const res = this.db
      .prepare(
        `INSERT INTO agy_jobs (
          actor, title, prompt, cwd, model, permission_mode, sandbox,
          conversation_id, notify_target_key, intent_id, status,
          quota_warning, created_at, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
      )
      .run(
        input.actor === 'webui' ? 'webui' : 'solo',
        title,
        prompt,
        cwd,
        String(input.model ?? '').trim(),
        input.permissionMode,
        input.sandbox ? 1 : 0,
        String(input.conversationId ?? '').trim().slice(0, 120),
        String(input.notifyTargetKey ?? '').trim().toLowerCase().slice(0, 64),
        Math.max(0, Math.round(Number(input.intentId) || 0)),
        this.scrub(input.quotaWarning ?? '', 400),
        now,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM agy_jobs WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return mapJob(row);
  }

  getJob(id: number): AgyJobRow | null {
    const row = this.db.prepare('SELECT * FROM agy_jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapJob(row) : null;
  }

  listJobs(options: { status?: string; limit?: number } = {}): AgyJobRow[] {
    const rawStatus = String(options.status ?? 'all').trim().toLowerCase() as AgyJobStatus;
    const limit = Math.min(100, Math.max(1, Math.round(Number(options.limit) || 20)));
    if (options.status && options.status !== 'all' && VALID_STATUSES.has(rawStatus)) {
      const rows = this.db
        .prepare('SELECT * FROM agy_jobs WHERE status = ? ORDER BY id DESC LIMIT ?')
        .all(rawStatus, limit) as Array<Record<string, unknown>>;
      return rows.map(mapJob);
    }
    const rows = this.db
      .prepare('SELECT * FROM agy_jobs ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapJob);
  }

  updateProgress(id: number, patch: { conversationId?: string; logTail?: string }): void {
    const sets: string[] = [];
    const args: Array<string | number> = [];
    if (patch.conversationId !== undefined && patch.conversationId.trim()) {
      sets.push('conversation_id = ?');
      args.push(patch.conversationId.trim().slice(0, 120));
    }
    if (patch.logTail !== undefined) {
      sets.push('log_tail = ?');
      args.push(this.scrub(patch.logTail, MAX_LOG_TAIL_CHARS, true));
    }
    if (!sets.length) return;
    args.push(id);
    this.db.prepare(`UPDATE agy_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  }

  finishJob(
    id: number,
    result: {
      status: Exclude<AgyJobStatus, 'running'>;
      conversationId?: string;
      summary?: string;
      errorText?: string;
      logTail?: string;
      usage?: AgyJobUsage;
      numTurns?: number;
    },
  ): AgyJobRow | null {
    const now = this.nowFn();
    const prev = this.getJob(id);
    if (!prev) return null;
    const convId = result.conversationId?.trim() || prev.conversationId;
    const summary = result.summary !== undefined ? this.scrub(result.summary.trim(), MAX_SUMMARY_CHARS) : prev.summary;
    const errorText = result.errorText !== undefined ? this.scrub(result.errorText.trim(), MAX_ERROR_CHARS) : prev.errorText;
    const logTail = result.logTail !== undefined ? this.scrub(result.logTail, MAX_LOG_TAIL_CHARS, true) : prev.logTail;
    const usageJson = JSON.stringify(result.usage ?? prev.usage);
    const numTurns = result.numTurns !== undefined ? Math.max(0, Math.round(result.numTurns)) : prev.numTurns;
    this.db
      .prepare(
        `UPDATE agy_jobs
         SET status = ?, conversation_id = ?, summary = ?, error_text = ?,
             log_tail = ?, usage_json = ?, num_turns = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(result.status, convId, summary, errorText, logTail, usageJson, numTurns, now, id);
    return this.getJob(id);
  }

  markNotified(id: number): void {
    this.db.prepare('UPDATE agy_jobs SET notified_at = ? WHERE id = ?').run(this.nowFn(), id);
  }

  getCounts(): AgyJobCounts {
    const row = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
          SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN status IN ('failed', 'timeout', 'interrupted') THEN 1 ELSE 0 END) AS failed,
          COUNT(*) AS total
         FROM agy_jobs`,
      )
      .get() as Record<string, unknown> | undefined;
    return {
      running: Number(row?.running ?? 0),
      completed: Number(row?.completed ?? 0),
      failed: Number(row?.failed ?? 0),
      total: Number(row?.total ?? 0),
    };
  }
}
