import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CompanionConfig, LifeRoutineId } from '../config.ts';
import type { FailureReview } from '../runtime/failure-review.ts';
import type { BrainEngineId, BrainProfileConfig, TrustTier } from '../runtime/brain.ts';

export type IntentKind = 'reminder' | 'followup' | 'activity' | 'solo';
export type IntentStatus = 'pending' | 'triggered' | 'done' | 'canceled' | 'expired';
export type LifeActor = 'foreground' | 'solo' | 'webui' | 'system';
export type DelegateTaskStatus = 'running' | 'completed' | 'failed' | 'canceled';

export interface Drawing {
  previousId?: number;
  originalId?: number;
  account: string;
  requesterId: string;
  requestMessageId: string;
  requestText: string;
  requestRecalled?: boolean;
  referencePaths: string[];
  referenceCheck?: 'passed' | 'missing' | 'unknown';
  aspectRatio?: string;
  inputKey?: string;
  outputPath?: string;
  width?: number;
  height?: number;
  deliveryStatus: 'private' | 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'withdrawn';
  deliveryError?: string;
  sentImageMd5?: string;
  sentMessageId?: string;
  reported?: boolean;
}

export interface DelegateTaskRow {
  drawing?: Drawing;
  review?: FailureReview;
  parentTaskId?: number;
  sourceScope?: string;
  replyTarget?: string;
  id: number;
  title: string;
  prompt: string;
  trustOrigin?: TrustTier;
  engine: BrainEngineId;
  providerId?: string;
  reasoningEffort?: BrainProfileConfig['reasoningEffort'];
  model: string;
  cwd: string;
  notifyTargetKey: string;
  conversationId: string;
  status: DelegateTaskStatus;
  summary: string;
  errorText: string;
  startedAt: number;
  finishedAt: number;
}

export type RoutineRunStatus = '' | 'ok' | 'skipped' | 'error' | 'canceled';

const initialSolo = {
  lastExperience: null as { at: number; summary: string } | null,
  nextAt: 0, reason: '', planned: false, failures: 0, startedAt: 0,
  lastAt: 0, lastStatus: '' as RoutineRunStatus, lastSummary: '', lastError: '', lastEvalId: 0,
};
export type SoloState = typeof initialSolo;

export interface LifeRoutineStateRow {
  id: LifeRoutineId;
  lastAutoDate: string;
  lastRunAt: number;
  lastDurationMs: number;
  lastStatus: RoutineRunStatus;
  lastSummary: string;
  lastError: string;
  cursorId: number;
}

export interface MemoryPersonRetry {
  afterUnixSec: number;
  afterNativeId: string;
  messageIds: string[];
  speakerIds: string[];
}

export interface MemoryScopeCursorRow {
  sourceKey: string;
  lastUnixSec: number;
  lastNativeId: string;
  updatedAt: number;
}

export type PromptChangeTarget = 'core' | 'role_base' | 'role_ext' | 'gate_hint' | 'code_note';
export type PromptChangeOp = 'add' | 'refine' | 'merge' | 'remove';
export type PromptChangeSourceKind = 'recurring_pattern' | 'owner_review';
export type PromptChangeStatus = 'applied' | 'rolled_back' | 'note';

export interface PromptChangeRow {
  id: number;
  roleName: string;
  target: PromptChangeTarget;
  op: PromptChangeOp;
  sourceKind: PromptChangeSourceKind;
  evidenceIds: number[];
  title: string;
  rationale: string;
  antiPatternCheck: string;
  findText: string;
  replaceText: string;
  beforeContent: string;
  afterContent: string;
  backupPath: string;
  status: PromptChangeStatus;
  createdAt: number;
  updatedAt: number;
}

export type ThoughtKind = 'share' | 'activity' | 'checkin';
export type ThoughtStatus = 'ready' | 'handed_off' | 'sent' | 'dismissed' | 'expired';

export type LifeCandidateKind = 'interest' | 'state';
export type LifeCandidateStatus = 'candidate' | 'active' | 'paused' | 'dismissed' | 'done';

export interface LifeCandidateRow {
  id: number;
  kind: LifeCandidateKind;
  title: string;
  detail: string;
  sourceScope: string;
  trustOrigin: TrustTier;
  sourceEvalId: number;
  stateFields: string;
  evidenceHash: string;
  status: LifeCandidateStatus;
  rationale: string;
  nextStep: string;
  createdAt: number;
  updatedAt: number;
}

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
const VALID_CANDIDATE_KINDS = new Set<LifeCandidateKind>(['interest', 'state']);
const VALID_CANDIDATE_STATUSES = new Set<LifeCandidateStatus>(['candidate', 'active', 'paused', 'dismissed', 'done']);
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

function mapLifeCandidate(row: Record<string, unknown>): LifeCandidateRow {
  return {
    id: Number(row.id ?? 0),
    kind: String(row.kind ?? 'interest') as LifeCandidateKind,
    title: String(row.title ?? ''),
    detail: String(row.detail ?? ''),
    sourceScope: String(row.source_scope ?? ''),
    trustOrigin: row.trust_origin === 'external' ? 'external' : 'trusted',
    sourceEvalId: Number(row.source_eval_id ?? 0),
    stateFields: String(row.state_fields || ''),
    evidenceHash: String(row.evidence_hash ?? ''),
    status: String(row.status ?? 'candidate') as LifeCandidateStatus,
    rationale: String(row.rationale ?? ''),
    nextStep: String(row.next_step ?? ''),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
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

function mapDelegate(row: Record<string, unknown>): DelegateTaskRow {
  return {
    drawing: row.drawing_json ? JSON.parse(String(row.drawing_json)) : undefined,
    review: row.review_json ? JSON.parse(String(row.review_json)) : undefined,
    parentTaskId: Number(row.parent_task_id || 0),
    sourceScope: String(row.source_scope || row.notify_target_key || 'webui'),
    replyTarget: String(row.reply_target || row.notify_target_key || 'webui'),
    id: Number(row.id),
    title: String(row.title ?? ''),
    prompt: String(row.prompt ?? ''),
    trustOrigin: row.trust_origin === 'external' ? 'external' : 'trusted',
    engine: (row.engine === 'agy' || row.engine === 'agy-acp' || row.engine === 'native' ? row.engine : 'grok') as BrainEngineId,
    providerId: row.provider_id == null ? undefined : String(row.provider_id),
    reasoningEffort: row.reasoning_effort as BrainProfileConfig['reasoningEffort'] || undefined,
    model: String(row.model ?? ''),
    cwd: String(row.cwd ?? ''),
    notifyTargetKey: String(row.notify_target_key ?? ''),
    conversationId: String(row.conversation_id ?? ''),
    status: String(row.status ?? 'running') as DelegateTaskStatus,
    summary: String(row.summary ?? ''),
    errorText: String(row.error_text ?? ''),
    startedAt: Number(row.started_at ?? 0),
    finishedAt: Number(row.finished_at ?? 0),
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

      CREATE TABLE IF NOT EXISTS free_solo (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS life_events (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, eval_id INTEGER
      );
      CREATE TABLE IF NOT EXISTS self_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status_text TEXT NOT NULL DEFAULT '',
        focus TEXT NOT NULL DEFAULT '',
        updated_by TEXT NOT NULL DEFAULT 'system',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS life_candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL DEFAULT 'interest',
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        source_scope TEXT NOT NULL DEFAULT '',
        trust_origin TEXT NOT NULL DEFAULT 'trusted',
        source_eval_id INTEGER NOT NULL DEFAULT 0,
        source_turn_id TEXT NOT NULL DEFAULT '',
        evidence_hash TEXT NOT NULL DEFAULT '',
        state_fields TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'candidate',
        rationale TEXT NOT NULL DEFAULT '',
        next_step TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_life_candidates_status ON life_candidates(status, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_life_candidates_dedupe
        ON life_candidates(kind, title, source_scope, evidence_hash)
        WHERE evidence_hash <> '';

      CREATE TABLE IF NOT EXISTS proactive_log (
        target_key TEXT PRIMARY KEY,
        last_proactive_at INTEGER NOT NULL DEFAULT 0,
        last_kind TEXT NOT NULL DEFAULT '',
        awaiting_reply INTEGER NOT NULL DEFAULT 0,
        daily_date TEXT NOT NULL DEFAULT '',
        daily_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS life_routine_state (
        id TEXT PRIMARY KEY,
        last_auto_date TEXT NOT NULL DEFAULT '',
        last_run_at INTEGER NOT NULL DEFAULT 0,
        last_duration_ms INTEGER NOT NULL DEFAULT 0,
        last_status TEXT NOT NULL DEFAULT '',
        last_summary TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        cursor_id INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS memory_scope_cursors (
        source_key TEXT PRIMARY KEY,
        last_unix_sec INTEGER NOT NULL,
        last_native_id TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS memory_person_retries (
        source_key TEXT NOT NULL,
        after_unix_sec INTEGER NOT NULL,
        after_native_id TEXT NOT NULL,
        message_ids TEXT NOT NULL,
        speaker_ids TEXT NOT NULL,
        PRIMARY KEY (source_key, after_unix_sec, after_native_id)
      );

      CREATE TABLE IF NOT EXISTS prompt_proposals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role_name TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL,
        op TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'recurring_pattern',
        evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        title TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        anti_pattern_check TEXT NOT NULL DEFAULT '',
        find_text TEXT NOT NULL DEFAULT '',
        replace_text TEXT NOT NULL DEFAULT '',
        before_content TEXT NOT NULL DEFAULT '',
        after_content TEXT NOT NULL DEFAULT '',
        backup_path TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'applied',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS delegate_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        trust_origin TEXT NOT NULL DEFAULT 'trusted',
        engine TEXT NOT NULL DEFAULT 'native',
        model TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        notify_target_key TEXT NOT NULL DEFAULT '',
        conversation_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        summary TEXT NOT NULL DEFAULT '',
        error_text TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_prompt_proposals_created ON prompt_proposals(id DESC);
    `);
    const candidateCols = this.db.prepare('PRAGMA table_info(life_candidates)').all();
    if (!candidateCols.some(row => row.name === 'state_fields')) {
      this.db.exec("ALTER TABLE life_candidates ADD COLUMN state_fields TEXT NOT NULL DEFAULT ''");
    }
    if (!candidateCols.some(row => row.name === 'source_turn_id')) {
      this.db.exec("ALTER TABLE life_candidates ADD COLUMN source_turn_id TEXT NOT NULL DEFAULT ''");
    }
    // The foreground evaluation is inserted after its MCP calls have returned.
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='eval_turns'").get()) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_life_candidate_turn ON life_candidates(source_turn_id) WHERE source_eval_id=0;
        CREATE TRIGGER IF NOT EXISTS link_life_candidate_eval AFTER INSERT ON eval_turns
        WHEN NEW.turn_id <> '' BEGIN
          UPDATE life_candidates SET source_eval_id = NEW.id WHERE source_eval_id=0
            AND source_turn_id=NEW.turn_id AND source_scope=NEW.source_scope;
        END;`);
    }
    const intentCols = this.db.prepare('PRAGMA table_info(self_intents)').all() as Array<{ name?: string }>;
    if (!intentCols.some((c) => c.name === 'allow_agy')) {
      this.db.exec('ALTER TABLE self_intents ADD COLUMN allow_agy INTEGER NOT NULL DEFAULT 1');
    }
    const delCols = this.db.prepare('PRAGMA table_info(delegate_tasks)').all() as Array<{ name?: string }>;
    for (const [name, definition] of Object.entries({
      parent_task_id: 'INTEGER NOT NULL DEFAULT 0',
      source_scope: "TEXT NOT NULL DEFAULT ''",
      reply_target: "TEXT NOT NULL DEFAULT ''",
      review_json: "TEXT NOT NULL DEFAULT ''",
      drawing_json: 'TEXT',
      provider_id: 'TEXT',
      reasoning_effort: 'TEXT',
    })) {
      if (!delCols.some(c => c.name === name)) this.db.exec('ALTER TABLE delegate_tasks ADD COLUMN ' + name + ' ' + definition);
    }
    if (!delCols.some((c) => c.name === 'trust_origin')) {
      this.db.exec("ALTER TABLE delegate_tasks ADD COLUMN trust_origin TEXT NOT NULL DEFAULT 'trusted'");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_drawing_input ON delegate_tasks(json_extract(drawing_json,'$.inputKey') COLLATE NOCASE) WHERE drawing_json IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_drawing_file ON delegate_tasks(json_extract(drawing_json,'$.outputPath') COLLATE NOCASE) WHERE drawing_json IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_drawing_context ON delegate_tasks(source_scope,json_extract(drawing_json,'$.account'),
        json_extract(drawing_json,'$.requesterId'),id DESC) WHERE drawing_json IS NOT NULL;
      UPDATE delegate_tasks SET drawing_json=json_set(drawing_json,'$.deliveryStatus','unknown',
        '$.deliveryError','发送过程中重启，请核对历史','$.reported',0)
        WHERE drawing_json IS NOT NULL AND json_extract(drawing_json,'$.deliveryStatus')='sending';
    `);
    this.markInterruptedDelegates();
  }

  private markInterruptedDelegates(): void {
    this.db
      .prepare(`UPDATE delegate_tasks SET status = 'failed', error_text = '进程重启中断', finished_at = ? WHERE status = 'running'`)
      .run(this.nowFn());
  }

  close(): void {
    this.db.close();
  }

  getSolo(): SoloState {
    const row = this.db.prepare('SELECT data FROM free_solo WHERE id=1').get();
    const state: SoloState = { ...initialSolo, ...(row ? JSON.parse(String(row.data)) : {}) };
    if (!state.lastExperience?.summary.trim() && state.lastStatus === 'ok' && state.lastSummary.trim()) {
      state.lastExperience = { at: state.lastAt, summary: state.lastSummary.trim() };
    }
    return state;
  }

  saveSolo(change: Partial<SoloState>): SoloState {
    const previous = this.getSolo();
    const state = { ...previous, ...change };
    if (change.lastStatus) {
      state.lastExperience = change.lastStatus === 'ok' && change.lastSummary?.trim()
        ? { at: state.lastAt, summary: change.lastSummary.trim() } : previous.lastExperience;
    }
    this.db.prepare('INSERT OR REPLACE INTO free_solo VALUES (1, ?)').run(JSON.stringify(state));
    return state;
  }

  recordLife(kind: 'solo' | 'focus' | 'growth', summary: string, at: number, evalId = 0): void {
    this.db.prepare('INSERT INTO life_events(at, kind, summary, eval_id) VALUES (?, ?, ?, ?)')
      .run(at, kind, summary.slice(0, 800).toWellFormed(), evalId || null);
  }

  timeline(limit = 100) {
    return this.db.prepare(`SELECT at, kind, summary, eval_id AS evalId FROM life_events
      UNION ALL SELECT created_at, 'thought', summary, NULL FROM self_thoughts
      ORDER BY 1 DESC LIMIT ?`).all(limit);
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
    if (focus && focus !== prev.focus) this.recordLife('focus', focus, now);
    return { statusText, focus, updatedBy, updatedAt: now };
  }

  createCandidate(input: {
    kind?: LifeCandidateKind | string;
    title: string;
    detail?: string;
    sourceScope?: string;
    trustOrigin?: TrustTier;
    sourceEvalId?: number;
    sourceTurnId?: string;
    evidenceHash?: string;
    stateFields?: Array<'focus' | 'statusText'>;
    rationale?: string;
    nextStep?: string;
  }): LifeCandidateRow {
    const kindRaw = String(input.kind ?? 'interest').trim().toLowerCase() as LifeCandidateKind;
    const kind = VALID_CANDIDATE_KINDS.has(kindRaw) ? kindRaw : 'interest';
    const title = cleanSingleLine(input.title, 120);
    if (!title) throw new Error('候选标题 title 不能为空');
    const detail = cleanSingleLine(input.detail ?? '', 600);
    const sourceScope = cleanSingleLine(input.sourceScope ?? '', 80).toLowerCase();
    const trustOrigin: TrustTier = input.trustOrigin === 'external' ? 'external' : 'trusted';
    const sourceEvalId = Number.isSafeInteger(input.sourceEvalId) ? Number(input.sourceEvalId) : 0;
    if (!sourceScope) throw Error('缺少候选来源');
    const stateFields = kind === 'state' ? (input.stateFields || ['focus', 'statusText']).join(',') : '';
    const evidenceHash = createHash('sha256').update(JSON.stringify([sourceScope, input.evidenceHash || [input.sourceTurnId || sourceEvalId, title, detail, stateFields]])).digest('hex');
    const status = 'candidate';
    const rationale = cleanSingleLine(input.rationale ?? '', 600);
    const nextStep = cleanSingleLine(input.nextStep ?? '', 300);
    const now = this.nowFn();

    this.db.prepare(`INSERT INTO life_candidates
      (kind, title, detail, source_scope, trust_origin, source_eval_id, evidence_hash, status, rationale, next_step, created_at, updated_at, state_fields, source_turn_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(
      kind, title, detail, sourceScope, trustOrigin, sourceEvalId, evidenceHash, status, rationale, nextStep, now, now, stateFields, input.sourceTurnId || '',
    );
    const row = this.db.prepare('SELECT * FROM life_candidates WHERE kind = ? AND title = ? AND source_scope = ? AND evidence_hash = ?')
      .get(kind, title, sourceScope, evidenceHash)!;
    return mapLifeCandidate(row);
  }

  getCandidateRevision(): number {
    const row = this.db.prepare('SELECT MAX(updated_at) AS revision FROM life_candidates').get();
    return Number(row?.revision || 0);
  }

  getCandidate(id: number): LifeCandidateRow | null {
    const row = this.db.prepare('SELECT * FROM life_candidates WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapLifeCandidate(row) : null;
  }

  listCandidates(options: {
    kind?: LifeCandidateKind | string;
    status?: LifeCandidateStatus | string;
    sourceScope?: string;
    limit?: number;
  } = {}): LifeCandidateRow[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    const kind = String(options.kind ?? '').trim().toLowerCase();
    const status = String(options.status ?? '').trim().toLowerCase();
    if (VALID_CANDIDATE_KINDS.has(kind as LifeCandidateKind)) {
      clauses.push('kind = ?');
      args.push(kind);
    }
    if (VALID_CANDIDATE_STATUSES.has(status as LifeCandidateStatus)) {
      clauses.push('status = ?');
      args.push(status);
    }
    if (options.sourceScope) {
      clauses.push('source_scope = ?');
      args.push(String(options.sourceScope).trim().toLowerCase());
    }
    const limit = Math.min(100, Math.max(1, Math.round(Number(options.limit) || 30)));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM life_candidates ${where}
      ORDER BY CASE status WHEN 'candidate' THEN 0 WHEN 'active' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END,
      updated_at DESC, id DESC LIMIT ?`).all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(mapLifeCandidate);
  }

  updateCandidate(
    id: number,
    input: { status?: LifeCandidateStatus | string; rationale?: string; nextStep?: string; detail?: string },
    options: { applyState?: boolean; updatedBy?: LifeActor } = {},
  ): LifeCandidateRow | null {
    const current = this.getCandidate(id);
    if (!current) return null;
    const statusRaw = input.status === undefined ? current.status : String(input.status).trim().toLowerCase();
    if (!VALID_CANDIDATE_STATUSES.has(statusRaw as LifeCandidateStatus)) throw new Error(`无效候选状态：${input.status}`);
    const status = statusRaw as LifeCandidateStatus;
    const rationale = input.rationale === undefined ? current.rationale : cleanSingleLine(input.rationale, 600);
    const nextStep = input.nextStep === undefined ? current.nextStep : cleanSingleLine(input.nextStep, 300);
    const detail = input.detail === undefined ? current.detail : cleanSingleLine(input.detail, 600);
    const now = this.nowFn();
    this.db.prepare(`UPDATE life_candidates SET status = ?, detail = ?, rationale = ?, next_step = ?, updated_at = ? WHERE id = ?`)
      .run(status, detail, rationale, nextStep, now, id);
    if (options.applyState && current.kind === 'state' && status === 'active') {
      const fields = current.stateFields.split(',');
      this.updateState({
        statusText: fields.includes('statusText') ? detail : undefined,
        focus: fields.includes('focus') ? current.title : undefined,
        updatedBy: options.updatedBy ?? 'solo',
      });
    }
    return this.getCandidate(id);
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

  requeueIntent(id: number, dueAt: number): SelfIntentRow | null {
    const now = this.nowFn();
    const nextDue = Math.max(now, Math.round(dueAt));
    const info = this.db
      .prepare("UPDATE self_intents SET status = 'pending', due_at = ?, updated_at = ? WHERE id = ?")
      .run(nextDue, now, id);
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
    ownerQQ?: string;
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

    const ownerKey = input.ownerQQ ? 'private:' + input.ownerQQ : '';
    const resolvedKey = targetKey || ownerKey;
    const alias = resolvedKey === ownerKey ? '' : resolvedKey;
    const duplicate = this.db.prepare(`
      SELECT * FROM self_thoughts
      WHERE target_key IN (?, ?) AND summary = ? AND kind = ? AND mood = ? AND expires_at > ?
        AND (status IN ('ready', 'handed_off') OR (
          status = 'sent' AND EXISTS (SELECT 1 FROM proactive_log WHERE target_key = ? AND awaiting_reply = 1)
          AND id = (SELECT id FROM self_thoughts WHERE target_key IN (?, ?) AND status = 'sent' ORDER BY updated_at DESC, id DESC LIMIT 1)
        ))
      ORDER BY id DESC LIMIT 1
    `).get(resolvedKey, alias, summary, kind, mood, now, resolvedKey, resolvedKey, alias) as Record<string, unknown> | undefined;
    if (duplicate) return mapThought(duplicate);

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

  recallLife(externalScope?: string) {
    const now = this.nowFn();
    const state = this.getState();
    if (externalScope !== undefined) {
      // Only material explicitly addressed to this conversation is shareable.
      const experiences = this.db.prepare(`SELECT summary, created_at AS at FROM self_thoughts
        WHERE target_key = ? AND target_key <> '' AND status IN ('ready','handed_off','sent')
        AND expires_at > ? ORDER BY created_at DESC, id DESC LIMIT 2`).all(externalScope, now);
      return { now: new Date(now).toISOString(), experiences };
    }
    const solo = this.getSolo();
    const lastSolo = solo.lastExperience;
    return { now: new Date(now).toISOString(), state, lastSolo, counts: this.getCounts() };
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

  releaseThought(id: number): void {
    this.db.prepare(`UPDATE self_thoughts SET status = 'ready', handed_off_at = 0, updated_at = ?
      WHERE id = ? AND status = 'handed_off'`).run(this.nowFn(), id);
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
    if (cfg.autonomy.proactiveMode === 'autonomous') return { allowed: true, resolvedKey, reason: 'ok' };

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

  getCounts(nowMs = this.nowFn()): { pendingIntents: number; readyThoughts: number; handedOffThoughts: number; runningDelegates: number } {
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
    const runningDelegates = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM delegate_tasks WHERE status = 'running'").get() as Record<string, unknown>).c ?? 0,
    );
    return { pendingIntents, readyThoughts, handedOffThoughts, runningDelegates };
  }

  sessionRunning(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM delegate_tasks WHERE conversation_id = ? AND status = 'running'").get(id);
  }

  delegateFeedback(target: string, scope?: string): string {
    return this.listDelegateTasks(5, scope, target)
      .map(t => '#' + t.id + ' ' + t.status + ' ' + t.title.slice(0, 60)).join('、');
  }

  children(parentTaskId: number): DelegateTaskRow[] {
    return this.db.prepare('SELECT * FROM delegate_tasks WHERE parent_task_id = ? ORDER BY id').all(parentTaskId).map(mapDelegate);
  }

  findDrawing(field: 'inputKey' | 'outputPath', value: string): DelegateTaskRow | null {
    const row = this.db.prepare(`SELECT * FROM delegate_tasks WHERE drawing_json IS NOT NULL
      AND json_extract(drawing_json,'$.${field}') COLLATE NOCASE = ?
      AND status IN ('running','completed') ORDER BY id DESC LIMIT 1`).get(value);
    return row ? mapDelegate(row) : null;
  }

  private requestedDrawings(scope: string, account: string, requester: string, tier: TrustTier, messageId?: string) {
    if (!account || !requester || !/^(private|group):/.test(scope)) return [];
    return this.db.prepare(`SELECT * FROM delegate_tasks WHERE drawing_json IS NOT NULL
      AND source_scope=? AND reply_target=source_scope AND trust_origin=? AND parent_task_id=0
      AND json_extract(drawing_json,'$.account')=? AND json_extract(drawing_json,'$.requesterId')=?
      AND json_extract(drawing_json,'$.deliveryStatus') NOT IN ('withdrawn','private')
      AND NOT COALESCE(json_extract(drawing_json,'$.requestRecalled'),0)
      AND json_extract(drawing_json,'$.requestMessageId') <> '' AND status <> 'canceled'
      AND started_at >= ? AND (? IS NULL OR json_extract(drawing_json,'$.requestMessageId')=?)
      ORDER BY id DESC LIMIT 4`).all(scope,tier,account,requester,this.nowFn()-86400_000,
        messageId ?? null,messageId ?? null).map(mapDelegate);
  }

  failedDrawing(scope: string, account: string, requester: string, tier: TrustTier, messageId: string, prompt: string) {
    const [latest,...others] = this.requestedDrawings(scope,account,requester,tier,messageId);
    if (latest?.status === 'failed') return latest;
    // An identical submission after a retry must resolve to the same inputs and deduplication key.
    if (latest?.prompt === prompt.trim()) {
      return others.find(task => task.id === latest.drawing?.previousId && task.status === 'failed');
    }
  }

  recentDrawings(scope: string, account: string, requester: string, tier: TrustTier) {
    const rows = this.requestedDrawings(scope,account,requester,tier);
    const rootId = rows[0]?.drawing?.originalId;
    if (rootId && !rows.some(task=>task.id === rootId)) {
      const root = this.getDelegateTask(rootId);
      if (root?.drawing && root.sourceScope === scope && root.replyTarget === scope &&
          root.drawing.account === account && root.drawing.requesterId === requester && root.trustOrigin === tier &&
          !root.drawing.requestRecalled && root.drawing.deliveryStatus !== 'withdrawn') {
        rows.splice(3,1,root);
      }
    }
    return rows.reverse().map(({id,status,drawing}) => ({
      id, status, previousId:drawing!.previousId, request:[...drawing!.requestText.replace(/\s+/g,' ')].slice(0,78).join(''),
      referenceCount:drawing!.referencePaths.length, delivery:drawing!.deliveryStatus,
    }));
  }

  interruptedDrawings(): DelegateTaskRow[] {
    return this.db.prepare(`SELECT * FROM delegate_tasks WHERE drawing_json IS NOT NULL
      AND status = 'failed' AND error_text = '进程重启中断'`).all().map(mapDelegate);
  }

  drawingReports(): DelegateTaskRow[] {
    return this.db.prepare(`SELECT * FROM delegate_tasks WHERE drawing_json IS NOT NULL
      AND notify_target_key <> '' AND parent_task_id = 0 AND status IN ('completed','failed')
      AND json_extract(drawing_json,'$.deliveryStatus') IN ('pending','failed','unknown')
      AND NOT COALESCE(json_extract(drawing_json,'$.requestRecalled'),0)
      AND NOT COALESCE(json_extract(drawing_json,'$.reported'),0)
      ORDER BY id`).all().map(mapDelegate);
  }

  withdrawDrawings(account: string, source: string, messageId: string) {
    // Withdrawing a request does not undo a send that already happened.
    return this.db.prepare(`UPDATE delegate_tasks SET drawing_json=json_set(drawing_json,
      '$.deliveryStatus',CASE WHEN json_extract(drawing_json,'$.deliveryStatus') IN ('pending','failed')
        THEN 'withdrawn' ELSE json_extract(drawing_json,'$.deliveryStatus') END,
      '$.requestRecalled',json('true'),'$.reported',json('true'))
      WHERE drawing_json IS NOT NULL AND source_scope=? AND json_extract(drawing_json,'$.account')=?
      AND json_extract(drawing_json,'$.requestMessageId')=?
      AND NOT COALESCE(json_extract(drawing_json,'$.requestRecalled'),0)`).run(source,account,messageId).changes;
  }

  recordDrawingReferences(id: number, paths: string[]) {
    this.db.prepare("UPDATE delegate_tasks SET drawing_json=json_set(drawing_json,'$.referencePaths',json(?)) " +
      "WHERE id=? AND status='running' AND drawing_json IS NOT NULL").run(JSON.stringify(paths),id);
  }

  markDrawingReported(id: number) {
    this.db.prepare("UPDATE delegate_tasks SET drawing_json=json_set(drawing_json,'$.reported',json('true')) WHERE id=? AND drawing_json IS NOT NULL").run(id);
  }

  recordDrawingImage(id: number, md5: string) {
    const result = this.db.prepare("UPDATE delegate_tasks SET drawing_json=json_set(drawing_json,'$.sentImageMd5',?) " +
      "WHERE id=? AND json_extract(drawing_json,'$.deliveryStatus')='sending'").run(md5, id);
    if (!result.changes) throw Error('绘图投递状态已变化，未发送');
  }

  setDelivery(id: number, status: 'sending' | 'sent' | 'failed' | 'unknown', messageId = '', error = ''): boolean {
    if (status === 'sent' && !messageId) return false;
    const allowed = status === 'sending' ? ['pending','failed'] : ['sending', status === 'sent' ? 'unknown' : 'sending'];
    const result = this.db.prepare(`UPDATE delegate_tasks SET drawing_json=json_set(drawing_json,'$.deliveryStatus',?,
      '$.sentMessageId',?,'$.deliveryError',?) WHERE id=? AND drawing_json IS NOT NULL AND status='completed'
      AND json_extract(drawing_json,'$.deliveryStatus') IN (?,?)`)
      .run(status, messageId, error.slice(0,300), id, ...allowed);
    return result.changes === 1;
  }

  createDelegateTask(input: {
    drawing?: Drawing;
    review?: FailureReview;
    parentTaskId?: number;
    sourceScope?: string;
    replyTarget?: string;
    title: string;
    prompt: string;
    trustOrigin?: TrustTier;
    engine: BrainEngineId;
    providerId?: string;
    reasoningEffort?: BrainProfileConfig['reasoningEffort'];
    model: string;
    cwd: string;
    notifyTargetKey?: string;
    conversationId?: string;
  }): DelegateTaskRow {
    const now = this.nowFn();
    const trustOrigin: TrustTier = input.trustOrigin === 'external' ? 'external' : 'trusted';
    if (input.drawing?.previousId) {
      const prior = this.getDelegateTask(input.drawing.previousId);
      if (prior?.drawing && prior.sourceScope === input.sourceScope && prior.trustOrigin === trustOrigin &&
          prior.drawing.account === input.drawing.account && prior.drawing.requesterId === input.drawing.requesterId) {
        input.drawing.originalId = prior.drawing.originalId || prior.id;
      }
    }
    const info = this.db
      .prepare(
        `INSERT INTO delegate_tasks (title, prompt, trust_origin, engine, model, cwd, notify_target_key, conversation_id, status, started_at, parent_task_id, source_scope, reply_target, review_json, drawing_json, provider_id, reasoning_effort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.title.slice(0, 120),
        input.prompt.slice(0, 24_000),
        trustOrigin,
        input.engine,
        input.model.slice(0, 120),
        input.cwd.slice(0, 400),
        String(input.notifyTargetKey ?? '').trim().slice(0, 80),
        String(input.conversationId ?? '').trim().slice(0, 120),
        now, input.parentTaskId || 0, input.sourceScope || '', input.replyTarget || '',
        input.review ? JSON.stringify(input.review) : '',
        input.drawing ? JSON.stringify(input.drawing) : null,
        input.providerId ?? null, input.reasoningEffort ?? null,
      );
    return this.getDelegateTask(Number(info.lastInsertRowid))!;
  }

  updateDelegateProfile(id: number, profile: BrainProfileConfig) {
    this.db.prepare("UPDATE delegate_tasks SET engine=?,provider_id=?,model=?,reasoning_effort=? WHERE id=? AND status='running'")
      .run(profile.engine, profile.providerId, profile.model, profile.reasoningEffort, id);
  }

  getDelegateTask(id: number): DelegateTaskRow | null {
    const raw = this.db.prepare('SELECT * FROM delegate_tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return raw ? mapDelegate(raw) : null;
  }

  finishDelegateTask(
    id: number,
    patch: { drawing?: Drawing; status: Exclude<DelegateTaskStatus, 'running'>; review?: FailureReview; summary?: string; errorText?: string; conversationId?: string },
  ): DelegateTaskRow | null {
    const cur = this.getDelegateTask(id);
    if (!cur) return null;
    if (cur.drawing?.deliveryStatus === 'withdrawn' && patch.drawing) {
      patch.drawing = { ...patch.drawing, deliveryStatus:'withdrawn', requestRecalled:true, reported:true };
    }
    this.db
      .prepare(
        `UPDATE delegate_tasks SET status = ?, summary = ?, error_text = ?, conversation_id = ?, finished_at = ?, review_json = COALESCE(?, review_json), drawing_json = COALESCE(?, drawing_json) WHERE id = ?`,
      )
      .run(
        patch.status,
        String(patch.summary ?? '').slice(0, 4000),
        String(patch.errorText ?? '').slice(0, 2000),
        patch.conversationId !== undefined ? patch.conversationId : cur.conversationId,
        this.nowFn(),
        patch.review ? JSON.stringify(patch.review) : null,
        patch.drawing ? JSON.stringify(patch.drawing) : null,
        id,
      );
    return this.getDelegateTask(id);
  }

  listDelegateTasks(limit = 20, scope?: string, target?: string, tier?: TrustTier): DelegateTaskRow[] {
    const rows = this.db.prepare(`
      SELECT * FROM delegate_tasks WHERE (? IS NULL OR source_scope = ?)
        AND (? IS NULL OR reply_target = ?) AND (? IS NULL OR trust_origin = ?)
      ORDER BY id DESC LIMIT ?
    `).all(scope ?? null, scope ?? null, target ?? null, target ?? null, tier ?? null, tier ?? null,
      Math.min(50, Math.max(1, limit)));
    return rows.map(mapDelegate);
  }

  getRoutineState(id: LifeRoutineId): LifeRoutineStateRow {
    const row = this.db.prepare('SELECT * FROM life_routine_state WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        id,
        lastAutoDate: '',
        lastRunAt: 0,
        lastDurationMs: 0,
        lastStatus: '',
        lastSummary: '',
        lastError: '',
        cursorId: 0,
      };
    }
    return {
      id,
      lastAutoDate: String(row.last_auto_date ?? ''),
      lastRunAt: Number(row.last_run_at ?? 0),
      lastDurationMs: Number(row.last_duration_ms ?? 0),
      lastStatus: String(row.last_status ?? '') as RoutineRunStatus,
      lastSummary: String(row.last_summary ?? ''),
      lastError: String(row.last_error ?? ''),
      cursorId: Number(row.cursor_id ?? 0),
    };
  }

  saveRoutineRun(
    id: LifeRoutineId,
    patch: Partial<Omit<LifeRoutineStateRow, 'id'>>,
  ): LifeRoutineStateRow {
    const prev = this.getRoutineState(id);
    const next: LifeRoutineStateRow = {
      id,
      lastAutoDate: patch.lastAutoDate !== undefined ? String(patch.lastAutoDate) : prev.lastAutoDate,
      lastRunAt: patch.lastRunAt !== undefined ? Math.max(0, Math.round(patch.lastRunAt)) : prev.lastRunAt,
      lastDurationMs: patch.lastDurationMs !== undefined ? Math.max(0, Math.round(patch.lastDurationMs)) : prev.lastDurationMs,
      lastStatus: patch.lastStatus !== undefined ? patch.lastStatus : prev.lastStatus,
      lastSummary: patch.lastSummary !== undefined ? String(patch.lastSummary).slice(0, 300) : prev.lastSummary,
      lastError: patch.lastError !== undefined ? String(patch.lastError).slice(0, 400) : prev.lastError,
      cursorId: patch.cursorId !== undefined ? Math.max(0, Math.floor(patch.cursorId)) : prev.cursorId,
    };
    this.db
      .prepare(
        `INSERT INTO life_routine_state (id, last_auto_date, last_run_at, last_duration_ms, last_status, last_summary, last_error, cursor_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_auto_date = excluded.last_auto_date,
           last_run_at = excluded.last_run_at,
           last_duration_ms = excluded.last_duration_ms,
           last_status = excluded.last_status,
           last_summary = excluded.last_summary,
           last_error = excluded.last_error,
           cursor_id = excluded.cursor_id`,
      )
      .run(
        next.id,
        next.lastAutoDate,
        next.lastRunAt,
        next.lastDurationMs,
        next.lastStatus,
        next.lastSummary,
        next.lastError,
        next.cursorId,
      );
    return next;
  }

  markRoutineAutoDate(id: LifeRoutineId, dateKey: string): LifeRoutineStateRow {
    return this.saveRoutineRun(id, { lastAutoDate: dateKey });
  }

  seedRoutineCursorIfZero(id: LifeRoutineId, cursorId: number, _nowMs = this.nowFn()): LifeRoutineStateRow {
    const prev = this.getRoutineState(id);
    if (prev.cursorId > 0 || cursorId <= 0) return prev;
    return this.saveRoutineRun(id, { cursorId });
  }

  // Keep only references. A manual repair re-reads the original messages from QQ.
  nextMemoryPersonRetry(sourceKey: string): MemoryPersonRetry | undefined {
    // Rotate before accessing QQ so even missing evidence or a canceled attempt cannot starve the queue.
    const row = this.db.prepare(`UPDATE memory_person_retries
      SET rowid = (SELECT max(rowid) + 1 FROM memory_person_retries)
      WHERE rowid = (SELECT rowid FROM memory_person_retries WHERE source_key = ? ORDER BY rowid LIMIT 1)
      RETURNING *`).get(sourceKey);
    if (!row) return undefined;
    return {
      afterUnixSec: Number(row.after_unix_sec), afterNativeId: String(row.after_native_id),
      messageIds: JSON.parse(String(row.message_ids)), speakerIds: JSON.parse(String(row.speaker_ids)),
    };
  }

  commitMemoryBatch(sourceKey: string, retry: MemoryPersonRetry, updateProgress: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const key = [sourceKey, retry.afterUnixSec, retry.afterNativeId];
      if (retry.speakerIds.length) {
        this.db.prepare(`INSERT OR REPLACE INTO memory_person_retries
          (source_key, after_unix_sec, after_native_id, message_ids, speaker_ids) VALUES (?, ?, ?, ?, ?)`)
          .run(...key, JSON.stringify(retry.messageIds), JSON.stringify(retry.speakerIds));
      } else {
        this.db.prepare(`DELETE FROM memory_person_retries
          WHERE source_key = ? AND after_unix_sec = ? AND after_native_id = ?`).run(...key);
      }
      updateProgress();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getMemoryScopeCursor(sourceKey: string): MemoryScopeCursorRow | null {
    const key = String(sourceKey ?? '').trim().toLowerCase();
    const row = this.db
      .prepare('SELECT source_key, last_unix_sec, last_native_id, updated_at FROM memory_scope_cursors WHERE source_key = ?')
      .get(key) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      sourceKey: String(row.source_key),
      lastUnixSec: Number(row.last_unix_sec ?? 0),
      lastNativeId: String(row.last_native_id ?? ''),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  listMemoryScopeCursors(): MemoryScopeCursorRow[] {
    const rows = this.db
      .prepare('SELECT source_key, last_unix_sec, last_native_id, updated_at FROM memory_scope_cursors ORDER BY updated_at DESC, source_key ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      sourceKey: String(r.source_key),
      lastUnixSec: Number(r.last_unix_sec ?? 0),
      lastNativeId: String(r.last_native_id ?? ''),
      updatedAt: Number(r.updated_at ?? 0),
    }));
  }

  seedMemoryScopeCursorIfMissing(sourceKey: string, unixSec: number, nowMs = this.nowFn()): MemoryScopeCursorRow {
    const key = normalizeTargetKey(sourceKey);
    if (!key) throw new Error('无效的记忆水位 sourceKey');
    const existing = this.getMemoryScopeCursor(key);
    if (existing) return existing;
    return this.saveMemoryScopeCursor(key, unixSec, '', nowMs);
  }

  saveMemoryScopeCursor(sourceKey: string, unixSec: number, nativeId: string, nowMs = this.nowFn()): MemoryScopeCursorRow {
    const key = normalizeTargetKey(sourceKey);
    if (!key) throw new Error('无效的记忆水位 sourceKey');
    const sec = Math.max(0, Math.floor(unixSec));
    const nid = String(nativeId ?? '').trim();
    this.db
      .prepare(
        `INSERT INTO memory_scope_cursors (source_key, last_unix_sec, last_native_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET
           last_unix_sec = excluded.last_unix_sec,
           last_native_id = excluded.last_native_id,
           updated_at = excluded.updated_at`,
      )
      .run(key, sec, nid, Math.round(nowMs));
    return { sourceKey: key, lastUnixSec: sec, lastNativeId: nid, updatedAt: Math.round(nowMs) };
  }

  private mapPromptChange(row: Record<string, unknown>): PromptChangeRow {
    let evidenceIds: number[] = [];
    try {
      const parsed = JSON.parse(String(row.evidence_ids_json ?? '[]'));
      if (Array.isArray(parsed)) evidenceIds = parsed.map(Number).filter(Number.isInteger);
    } catch {}
    return {
      id: Number(row.id),
      roleName: String(row.role_name ?? ''),
      target: String(row.target ?? 'core') as PromptChangeTarget,
      op: String(row.op ?? 'add') as PromptChangeOp,
      sourceKind: String(row.source_kind ?? 'recurring_pattern') as PromptChangeSourceKind,
      evidenceIds,
      title: String(row.title ?? ''),
      rationale: String(row.rationale ?? ''),
      antiPatternCheck: String(row.anti_pattern_check ?? ''),
      findText: String(row.find_text ?? ''),
      replaceText: String(row.replace_text ?? ''),
      beforeContent: String(row.before_content ?? ''),
      afterContent: String(row.after_content ?? ''),
      backupPath: String(row.backup_path ?? ''),
      status: String(row.status ?? 'applied') as PromptChangeStatus,
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  recordPromptChange(input: Omit<PromptChangeRow, 'id' | 'createdAt' | 'updatedAt'>): PromptChangeRow {
    const now = this.nowFn();
    const res = this.db
      .prepare(
        `INSERT INTO prompt_proposals (
           role_name, target, op, source_kind, evidence_ids_json,
           title, rationale, anti_pattern_check,
           find_text, replace_text, before_content, after_content,
           backup_path, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.roleName,
        input.target,
        input.op,
        input.sourceKind,
        JSON.stringify(input.evidenceIds),
        input.title,
        input.rationale,
        input.antiPatternCheck,
        input.findText,
        input.replaceText,
        input.beforeContent,
        input.afterContent,
        input.backupPath,
        input.status,
        now,
        now,
      );
    return this.getPromptChange(Number(res.lastInsertRowid))!;
  }

  getPromptChange(id: number): PromptChangeRow | null {
    const row = this.db.prepare('SELECT * FROM prompt_proposals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPromptChange(row) : null;
  }

  listPromptChanges(options: { status?: string; limit?: number } = {}): PromptChangeRow[] {
    const limit = Math.min(100, Math.max(1, Math.round(Number(options.limit) || 30)));
    const st = String(options.status ?? 'all').trim().toLowerCase();
    const valid = st === 'applied' || st === 'rolled_back' || st === 'note';
    const rows = (valid
      ? this.db.prepare('SELECT * FROM prompt_proposals WHERE status = ? ORDER BY id DESC LIMIT ?').all(st, limit)
      : this.db.prepare('SELECT * FROM prompt_proposals ORDER BY id DESC LIMIT ?').all(limit)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPromptChange(r));
  }

  hasRolledBackPromptChange(
    roleName: string,
    target: PromptChangeTarget,
    op: PromptChangeOp,
    findText: string,
    replaceText: string,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT id FROM prompt_proposals
         WHERE status = 'rolled_back' AND role_name = ? AND target = ? AND op = ? AND find_text = ? AND replace_text = ?
         LIMIT 1`,
      )
      .get(roleName, target, op, findText, replaceText);
    return Boolean(row);
  }

  markPromptChangeRolledBack(id: number): PromptChangeRow | null {
    const now = this.nowFn();
    const info = this.db
      .prepare("UPDATE prompt_proposals SET status = 'rolled_back', updated_at = ? WHERE id = ? AND status = 'applied'")
      .run(now, id);
    if (Number(info.changes) === 0) return null;
    return this.getPromptChange(id);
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

export function readWorkspaceFile(workspaceDir: string, relPath: string, tail = false): { path: string; bytes: number; truncated: boolean; content: string } {
  if (!fs.existsSync(workspaceDir)) throw new Error('工作区目录尚未创建');
  const target = resolveInsideWorkspace(workspaceDir, relPath);
  const st = fs.statSync(target);
  if (!st.isFile()) throw new Error('目标不是普通文件');
  const fd = fs.openSync(target, 'r');
  try {
    const readLen = Math.min(st.size, MAX_WORKSPACE_PREVIEW_BYTES);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, tail ? st.size - readLen : 0);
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
