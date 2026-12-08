import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CompanionConfig } from '../config.ts';

export type IntentKind = 'reminder' | 'followup' | 'activity' | 'solo';
export type IntentStatus = 'pending' | 'triggered' | 'done' | 'canceled' | 'expired';
export type LifeActor = 'foreground' | 'solo' | 'webui' | 'system';

export type ThoughtKind = 'share' | 'activity' | 'checkin';
export type ThoughtStatus = 'ready' | 'handed_off' | 'sent' | 'dismissed' | 'expired';

export interface SelfIntentRow {
  id: number;
  kind: IntentKind;
  title: string;
  reason: string;
  targetKey: string;
  allowAgy: boolean;
  dueAt: number;
  status: IntentStatus;
  createdBy: LifeActor;
  createdAt: number;
  updatedAt: number;
  triggeredAt: number;
}

export interface SelfThoughtRow {
  id: number;
  kind: ThoughtKind;
  summary: string;
  targetKey: string;
  mood: string;
  status: ThoughtStatus;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  handedOffAt: number;
}

export interface SelfStateRecord {
  statusText: string;
  focus: string;
  updatedBy: LifeActor;
  updatedAt: number;
}

export interface ProactiveLogRecord {
  targetKey: string;
  lastProactiveAt: number;
  lastKind: string;
  awaitingReply: boolean;
  dailyDate: string;
  dailyCount: number;
}

export interface ProactiveEligibility {
  allowed: boolean;
  resolvedKey: string;
  reason: string;
  nextAllowedAt?: number;
}

export interface WorkspaceFileEntry {
  path: string;
  bytes: number;
  updatedAt: number;
}

const VALID_INTENT_KINDS = new Set<IntentKind>(['reminder', 'followup', 'activity', 'solo']);
const VALID_INTENT_STATUSES = new Set<IntentStatus>(['pending', 'triggered', 'done', 'canceled', 'expired']);
const VALID_THOUGHT_KINDS = new Set<ThoughtKind>(['share', 'activity', 'checkin']);
const VALID_THOUGHT_STATUSES = new Set<ThoughtStatus>(['ready', 'handed_off', 'sent', 'dismissed', 'expired']);
const VALID_ACTORS = new Set<LifeActor>(['foreground', 'solo', 'webui', 'system']);
const TARGET_KEY_RE = /^(group|private):([1-9]\d{4,19})$/;
const MAX_WORKSPACE_PREVIEW_BYTES = 64 * 1024;
const MAX_WORKSPACE_FILES = 120;

export function formatLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatLocalClockLabel(ms: number): string {
  const d = new Date(ms);
  const weeks = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${weeks[d.getDay()]} ${hh}:${mm}`;
}

export function normalizeTargetKey(raw: unknown, options: { allowWebui?: boolean } = {}): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'any' || s === 'auto') return '';
  if (options.allowWebui && s === 'webui') return 'webui';
  const m = TARGET_KEY_RE.exec(s);
  if (!m) {
    throw new Error(
      options.allowWebui
        ? `无效的目标会话 key：${raw}（应为 private:QQ号、group:群号、webui 或留空）`
        : `无效的目标会话 key：${raw}（应为 private:QQ号、group:群号 或留空）`,
    );
  }
  return `${m[1]}:${m[2]}`;
}

function normalizeActor(raw: unknown, fallback: LifeActor = 'foreground'): LifeActor {
  const s = String(raw ?? '').trim().toLowerCase() as LifeActor;
  return VALID_ACTORS.has(s) ? s : fallback;
}

function cleanSingleLine(raw: unknown, maxLen: number): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function mapIntent(row: Record<string, unknown>): SelfIntentRow {
  return {
    id: Number(row.id),
    kind: String(row.kind ?? 'reminder') as IntentKind,
    title: String(row.title ?? ''),
    reason: String(row.reason ?? ''),
    targetKey: String(row.target_key ?? ''),
    allowAgy: row.allow_agy === undefined ? true : Number(row.allow_agy) !== 0,
    dueAt: Number(row.due_at ?? 0),
    status: String(row.status ?? 'pending') as IntentStatus,
    createdBy: String(row.created_by ?? 'foreground') as LifeActor,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    triggeredAt: Number(row.triggered_at ?? 0),
  };
}

function mapThought(row: Record<string, unknown>): SelfThoughtRow {
  return {
    id: Number(row.id),
    kind: String(row.kind ?? 'share') as ThoughtKind,
    summary: String(row.summary ?? ''),
    targetKey: String(row.target_key ?? ''),
    mood: String(row.mood ?? ''),
    status: String(row.status ?? 'ready') as ThoughtStatus,
    expiresAt: Number(row.expires_at ?? 0),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    handedOffAt: Number(row.handed_off_at ?? 0),
  };
}

function mapProactiveLog(row: Record<string, unknown>): ProactiveLogRecord {
  return {
    targetKey: String(row.target_key ?? ''),
    lastProactiveAt: Number(row.last_proactive_at ?? 0),
    lastKind: String(row.last_kind ?? ''),
    awaitingReply: Number(row.awaiting_reply ?? 0) === 1,
    dailyDate: String(row.daily_date ?? ''),
    dailyCount: Number(row.daily_count ?? 0),
  };
}

export class LifeStore {
  private readonly db: DatabaseSync;
  private readonly nowFn: () => number;

  constructor(dbPath: string, options: { now?: () => number } = {}) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.nowFn = options.now ?? (() => Date.now());
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS self_intents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        reason TEXT NOT NULL,
        target_key TEXT NOT NULL DEFAULT '',
        allow_agy INTEGER NOT NULL DEFAULT 1,
        due_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_by TEXT NOT NULL DEFAULT 'foreground',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        triggered_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_intents_status_due ON self_intents(status, due_at);

      CREATE TABLE IF NOT EXISTS self_thoughts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL DEFAULT 'share',
        summary TEXT NOT NULL,
        target_key TEXT NOT NULL DEFAULT '',
        mood TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ready',
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        handed_off_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_thoughts_status_exp ON self_thoughts(status, expires_at);

      CREATE TABLE IF NOT EXISTS self_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status_text TEXT NOT NULL DEFAULT '',
        focus TEXT NOT NULL DEFAULT '',
        updated_by TEXT NOT NULL DEFAULT 'system',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS proactive_log (
        target_key TEXT PRIMARY KEY,
        last_proactive_at INTEGER NOT NULL DEFAULT 0,
        last_kind TEXT NOT NULL DEFAULT '',
        awaiting_reply INTEGER NOT NULL DEFAULT 0,
        daily_date TEXT NOT NULL DEFAULT '',
        daily_count INTEGER NOT NULL DEFAULT 0
      );
    `);
    const intentCols = this.db.prepare('PRAGMA table_info(self_intents)').all() as Array<{ name?: string }>;
    if (!intentCols.some((c) => c.name === 'allow_agy')) {
      this.db.exec('ALTER TABLE self_intents ADD COLUMN allow_agy INTEGER NOT NULL DEFAULT 1');
    }
  }

  close(): void {
    this.db.close();
  }

  getState(): SelfStateRecord {
    const row = this.db
      .prepare('SELECT status_text, focus, updated_by, updated_at FROM self_state WHERE id = 1')
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      return { statusText: '', focus: '', updatedBy: 'system', updatedAt: 0 };
    }
    return {
      statusText: String(row.status_text ?? ''),
      focus: String(row.focus ?? ''),
      updatedBy: normalizeActor(row.updated_by, 'system'),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  updateState(input: { statusText?: string; focus?: string; updatedBy?: LifeActor }): SelfStateRecord {
    const prev = this.getState();
    const statusText = input.statusText !== undefined ? cleanSingleLine(input.statusText, 120) : prev.statusText;
    const focus = input.focus !== undefined ? cleanSingleLine(input.focus, 80) : prev.focus;
    const updatedBy = normalizeActor(input.updatedBy, 'foreground');
    const now = this.nowFn();
    this.db
      .prepare(
        `INSERT INTO self_state (id, status_text, focus, updated_by, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status_text = excluded.status_text,
           focus = excluded.focus,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(statusText, focus, updatedBy, now);
    return { statusText, focus, updatedBy, updatedAt: now };
  }

  createIntent(input: {
    kind?: string;
    title: string;
    reason?: string;
    targetKey?: string;
    allowAgy?: boolean;
    dueAt?: number | string;
    inMinutes?: number;
    createdBy?: LifeActor;
  }): SelfIntentRow {
    const now = this.nowFn();
    const rawKind = String(input.kind ?? 'reminder').trim().toLowerCase() as IntentKind;
    const kind: IntentKind = VALID_INTENT_KINDS.has(rawKind) ? rawKind : 'reminder';
    const title = cleanSingleLine(input.title, 100);
    if (!title) throw new Error('预约标题 title 不能为空');
    const reason = cleanSingleLine(input.reason ?? '', 1200);
    const targetKey = normalizeTargetKey(input.targetKey, { allowWebui: true });
    const allowAgy = input.allowAgy === false ? 0 : 1;

    let dueAt = 0;
    if (input.inMinutes !== undefined && input.inMinutes !== null && String(input.inMinutes).trim() !== '') {
      const mins = Number(input.inMinutes);
      if (!Number.isFinite(mins) || mins < 0 || mins > 60 * 24 * 365) {
        throw new Error('inMinutes 需在 0 到 525600（1 年）之间');
      }
      dueAt = now + Math.round(mins * 60_000);
    } else if (typeof input.dueAt === 'number' && Number.isFinite(input.dueAt)) {
      dueAt = Math.round(input.dueAt);
    } else if (typeof input.dueAt === 'string' && input.dueAt.trim()) {
      const parsed = Date.parse(input.dueAt.trim());
      if (!Number.isFinite(parsed)) {
        throw new Error(`无法解析 dueAt 时间：${input.dueAt}（请使用 ISO 8601 或传 inMinutes）`);
      }
      dueAt = parsed;
    } else {
      throw new Error('必须提供 dueAt（ISO 时间/毫秒时间戳）或 inMinutes');
    }

    const createdBy = normalizeActor(input.createdBy, 'foreground');
    const res = this.db
      .prepare(
        `INSERT INTO self_intents (kind, title, reason, target_key, allow_agy, due_at, status, created_by, created_at, updated_at, triggered_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, 0)`,
      )
      .run(kind, title, reason, targetKey, allowAgy, dueAt, createdBy, now, now);
    const row = this.db
      .prepare('SELECT * FROM self_intents WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return mapIntent(row);
  }

  getIntent(id: number): SelfIntentRow | null {
    const row = this.db.prepare('SELECT * FROM self_intents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapIntent(row) : null;
  }

  listIntents(options: { status?: string; kind?: string; limit?: number } = {}): SelfIntentRow[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options.status && options.status !== 'all') {
      const st = String(options.status).trim().toLowerCase() as IntentStatus;
      if (VALID_INTENT_STATUSES.has(st)) {
        clauses.push('status = ?');
        args.push(st);
      }
    }
    if (options.kind && options.kind !== 'all') {
      const k = String(options.kind).trim().toLowerCase() as IntentKind;
      if (VALID_INTENT_KINDS.has(k)) {
        clauses.push('kind = ?');
        args.push(k);
      }
    }
    const limit = Math.min(200, Math.max(1, Math.round(Number(options.limit) || 50)));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const order = options.status === 'pending' ? 'ORDER BY due_at ASC, id ASC' : 'ORDER BY CASE status WHEN \'pending\' THEN 0 ELSE 1 END, due_at ASC, id DESC';
    const rows = this.db
      .prepare(`SELECT * FROM self_intents ${where} ${order} LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(mapIntent);
  }

  claimNextDueIntent(options: { soloOnly?: boolean; nowMs?: number } = {}): SelfIntentRow | null {
    const now = options.nowMs ?? this.nowFn();
    const kindClause = options.soloOnly ? "kind = 'solo'" : "kind != 'solo'";
    const row = this.db
      .prepare(
        `SELECT * FROM self_intents
         WHERE status = 'pending' AND ${kindClause} AND due_at <= ?
         ORDER BY CASE kind WHEN 'reminder' THEN 0 WHEN 'followup' THEN 1 WHEN 'activity' THEN 2 ELSE 3 END, due_at ASC, id ASC
         LIMIT 1`,
      )
      .get(now) as Record<string, unknown> | undefined;
    if (!row) return null;
    const id = Number(row.id);
    const info = this.db
      .prepare(
        `UPDATE self_intents SET status = 'triggered', triggered_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(now, now, id);
    if (Number(info.changes) === 0) return null;
    return this.getIntent(id);
  }

  updateIntentStatus(id: number, status: IntentStatus): SelfIntentRow | null {
    if (!VALID_INTENT_STATUSES.has(status)) throw new Error(`无效预约状态：${status}`);
    const now = this.nowFn();
    const info = this.db
      .prepare('UPDATE self_intents SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, id);
    if (Number(info.changes) === 0) return null;
    return this.getIntent(id);
  }

  expireStaleThoughts(nowMs = this.nowFn()): number {
    const info = this.db
      .prepare("UPDATE self_thoughts SET status = 'expired', updated_at = ? WHERE status = 'ready' AND expires_at <= ?")
      .run(nowMs, nowMs);
    return Number(info.changes);
  }

  pushThought(input: {
    kind?: string;
    summary: string;
    targetKey?: string;
    mood?: string;
    ttlHours?: number;
    defaultTtlHours?: number;
  }): SelfThoughtRow {
    const now = this.nowFn();
    const rawKind = String(input.kind ?? 'share').trim().toLowerCase() as ThoughtKind;
    const kind: ThoughtKind = VALID_THOUGHT_KINDS.has(rawKind) ? rawKind : 'share';
    const summary = cleanSingleLine(input.summary, 400);
    if (!summary) throw new Error('念头摘要 summary 不能为空');
    const targetKey = normalizeTargetKey(input.targetKey);
    const mood = cleanSingleLine(input.mood ?? '', 40);
    const ttlRaw = input.ttlHours ?? input.defaultTtlHours ?? 12;
    const ttlHours = Math.min(168, Math.max(0.25, Number.isFinite(Number(ttlRaw)) ? Number(ttlRaw) : 12));
    const expiresAt = now + Math.round(ttlHours * 3_600_000);

    const res = this.db
      .prepare(
        `INSERT INTO self_thoughts (kind, summary, target_key, mood, status, expires_at, created_at, updated_at, handed_off_at)
         VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, 0)`,
      )
      .run(kind, summary, targetKey, mood, expiresAt, now, now);
    const row = this.db
      .prepare('SELECT * FROM self_thoughts WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return mapThought(row);
  }

  getThought(id: number): SelfThoughtRow | null {
    const row = this.db.prepare('SELECT * FROM self_thoughts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapThought(row) : null;
  }

  listThoughts(options: { status?: string; limit?: number; nowMs?: number } = {}): SelfThoughtRow[] {
    this.expireStaleThoughts(options.nowMs ?? this.nowFn());
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options.status && options.status !== 'all') {
      const st = String(options.status).trim().toLowerCase() as ThoughtStatus;
      if (VALID_THOUGHT_STATUSES.has(st)) {
        clauses.push('status = ?');
        args.push(st);
      }
    }
    const limit = Math.min(200, Math.max(1, Math.round(Number(options.limit) || 40)));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM self_thoughts ${where}
         ORDER BY CASE status WHEN 'ready' THEN 0 WHEN 'handed_off' THEN 1 ELSE 2 END, created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(mapThought);
  }

  resolveThought(id: number, status: 'sent' | 'dismissed' | 'handed_off'): SelfThoughtRow | null {
    const now = this.nowFn();
    const info =
      status === 'handed_off'
        ? this.db
            .prepare("UPDATE self_thoughts SET status = 'handed_off', handed_off_at = ?, updated_at = ? WHERE id = ? AND status = 'ready'")
            .run(now, now, id)
        : this.db
            .prepare('UPDATE self_thoughts SET status = ?, updated_at = ? WHERE id = ?')
            .run(status, now, id);
    if (Number(info.changes) === 0) return null;
    return this.getThought(id);
  }

  getProactiveLog(targetKey: string): ProactiveLogRecord | null {
    const row = this.db
      .prepare('SELECT * FROM proactive_log WHERE target_key = ?')
      .get(targetKey) as Record<string, unknown> | undefined;
    return row ? mapProactiveLog(row) : null;
  }

  markIncomingReply(targetKey: string): void {
    const key = String(targetKey ?? '').trim().toLowerCase();
    if (!key) return;
    this.db.prepare('UPDATE proactive_log SET awaiting_reply = 0 WHERE target_key = ? AND awaiting_reply = 1').run(key);
  }

  recordProactiveSent(targetKey: string, kind: string, nowMs = this.nowFn()): ProactiveLogRecord {
    const key = normalizeTargetKey(targetKey);
    if (!key) throw new Error('recordProactiveSent 需要具体 targetKey');
    const today = formatLocalDateKey(nowMs);
    const prev = this.getProactiveLog(key);
    const dailyCount = prev && prev.dailyDate === today ? prev.dailyCount + 1 : 1;
    this.db
      .prepare(
        `INSERT INTO proactive_log (target_key, last_proactive_at, last_kind, awaiting_reply, daily_date, daily_count)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(target_key) DO UPDATE SET
           last_proactive_at = excluded.last_proactive_at,
           last_kind = excluded.last_kind,
           awaiting_reply = 1,
           daily_date = excluded.daily_date,
           daily_count = excluded.daily_count`,
      )
      .run(key, nowMs, cleanSingleLine(kind, 32), today, dailyCount);
    return this.getProactiveLog(key)!;
  }

  checkProactiveEligibility(
    rawTargetKey: string,
    cfg: Pick<CompanionConfig, 'qq' | 'autonomy'>,
    options: { nowMs?: number; isChannelKeyAllowed?: (key: string) => boolean } = {},
  ): ProactiveEligibility {
    const now = options.nowMs ?? this.nowFn();
    let resolvedKey = '';
    try {
      resolvedKey = normalizeTargetKey(rawTargetKey);
    } catch {
      return { allowed: false, resolvedKey: '', reason: 'invalid_target' };
    }
    if (!resolvedKey) {
      const owner = String(cfg.qq.ownerQQ ?? '').trim();
      if (!owner) return { allowed: false, resolvedKey: '', reason: 'no_target' };
      resolvedKey = `private:${owner}`;
    }

    const m = TARGET_KEY_RE.exec(resolvedKey);
    if (!m) return { allowed: false, resolvedKey: '', reason: 'invalid_target' };
    const [, kind, peerId] = m;

    if (options.isChannelKeyAllowed && !options.isChannelKeyAllowed(resolvedKey)) {
      return { allowed: false, resolvedKey, reason: 'channel_disallowed' };
    }

    if (kind === 'private') {
      if (!cfg.autonomy.proactiveAllowPrivate) {
        return { allowed: false, resolvedKey, reason: 'private_disabled' };
      }
    } else if (!cfg.autonomy.proactiveAllowGroups.includes(peerId)) {
      return { allowed: false, resolvedKey, reason: 'group_not_whitelisted' };
    }

    const log = this.getProactiveLog(resolvedKey);
    if (log) {
      if (cfg.autonomy.requireReplyBeforeFollowup && log.awaitingReply) {
        return { allowed: false, resolvedKey, reason: 'awaiting_reply' };
      }
      const cooldownMs = cfg.autonomy.proactiveCooldownMin * 60_000;
      if (log.lastProactiveAt > 0 && now - log.lastProactiveAt < cooldownMs) {
        return {
          allowed: false,
          resolvedKey,
          reason: 'cooldown',
          nextAllowedAt: log.lastProactiveAt + cooldownMs,
        };
      }
      const today = formatLocalDateKey(now);
      if (log.dailyDate === today && log.dailyCount >= cfg.autonomy.maxDailyProactivePerKey) {
        return { allowed: false, resolvedKey, reason: 'daily_cap' };
      }
    }

    return { allowed: true, resolvedKey, reason: 'ok' };
  }

  claimNextEligibleThought(
    cfg: Pick<CompanionConfig, 'qq' | 'autonomy'>,
    options: { nowMs?: number; isChannelKeyAllowed?: (key: string) => boolean } = {},
  ): { thought: SelfThoughtRow; resolvedKey: string } | null {
    const now = options.nowMs ?? this.nowFn();
    this.expireStaleThoughts(now);
    const rows = this.db
      .prepare("SELECT * FROM self_thoughts WHERE status = 'ready' AND expires_at > ? ORDER BY created_at ASC, id ASC LIMIT 30")
      .all(now) as Array<Record<string, unknown>>;
    for (const raw of rows) {
      const thought = mapThought(raw);
      const elig = this.checkProactiveEligibility(thought.targetKey, cfg, {
        nowMs: now,
        isChannelKeyAllowed: options.isChannelKeyAllowed,
      });
      if (!elig.allowed) continue;
      const claimed = this.resolveThought(thought.id, 'handed_off');
      if (claimed) return { thought: claimed, resolvedKey: elig.resolvedKey };
    }
    return null;
  }

  getCounts(nowMs = this.nowFn()): { pendingIntents: number; readyThoughts: number; handedOffThoughts: number } {
    this.expireStaleThoughts(nowMs);
    const pendingIntents = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM self_intents WHERE status = 'pending'").get() as Record<string, unknown>).c ?? 0,
    );
    const readyThoughts = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM self_thoughts WHERE status = 'ready'").get() as Record<string, unknown>).c ?? 0,
    );
    const handedOffThoughts = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM self_thoughts WHERE status = 'handed_off'").get() as Record<string, unknown>).c ?? 0,
    );
    return { pendingIntents, readyThoughts, handedOffThoughts };
  }
}

export function ensureWorkspaceScaffold(workspaceDir: string): void {
  fs.mkdirSync(path.join(workspaceDir, 'projects'), { recursive: true });
}

function resolveInsideWorkspace(workspaceDir: string, relPath: string): string {
  const cleanRel = String(relPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.split('/').includes('..')) {
    throw new Error('无效的工作区相对路径');
  }
  const realRoot = fs.realpathSync(workspaceDir);
  const candidate = path.resolve(realRoot, cleanRel);
  if (!fs.existsSync(candidate)) {
    throw new Error(`工作区文件不存在：${cleanRel}`);
  }
  const realTarget = fs.realpathSync(candidate);
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('拒绝访问工作区外部路径');
  }
  return realTarget;
}

export function listWorkspaceFiles(workspaceDir: string): WorkspaceFileEntry[] {
  if (!fs.existsSync(workspaceDir)) return [];
  const realRoot = fs.realpathSync(workspaceDir);
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const out: WorkspaceFileEntry[] = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 4 || out.length >= MAX_WORKSPACE_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= MAX_WORKSPACE_FILES) break;
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      let realFull: string;
      let st: fs.Stats;
      try {
        realFull = fs.realpathSync(full);
        st = fs.statSync(realFull);
      } catch {
        continue;
      }
      const normFull = process.platform === 'win32' ? realFull.toLowerCase() : realFull;
      const rel = path.relative(normRoot, normFull);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (st.isDirectory()) {
        walk(realFull, depth + 1);
      } else if (st.isFile()) {
        out.push({
          path: path.relative(realRoot, realFull).replace(/\\/g, '/'),
          bytes: st.size,
          updatedAt: Math.round(st.mtimeMs),
        });
      }
    }
  };

  walk(realRoot, 0);
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

export function readWorkspaceFile(workspaceDir: string, relPath: string): { path: string; bytes: number; truncated: boolean; content: string } {
  if (!fs.existsSync(workspaceDir)) throw new Error('工作区目录尚未创建');
  const target = resolveInsideWorkspace(workspaceDir, relPath);
  const st = fs.statSync(target);
  if (!st.isFile()) throw new Error('目标不是普通文件');
  const fd = fs.openSync(target, 'r');
  try {
    const readLen = Math.min(st.size, MAX_WORKSPACE_PREVIEW_BYTES);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, 0);
    if (buf.includes(0)) throw new Error('不支持预览二进制文件');
    return {
      path: path.relative(fs.realpathSync(workspaceDir), target).replace(/\\/g, '/'),
      bytes: st.size,
      truncated: st.size > MAX_WORKSPACE_PREVIEW_BYTES,
      content: buf.toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}
