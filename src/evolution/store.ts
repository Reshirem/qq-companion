import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatLocalClockLabel } from '../life/store.ts';
import type { BrainEngineId, TrustTier } from '../runtime/brain.ts';

export type EvolutionGoalKind = 'bugfix' | 'capability' | 'refactor' | 'persona' | 'project' | 'explore';
export type EvolutionGoalStatus = 'queued' | 'active' | 'observing' | 'completed' | 'abandoned';
export type EvolutionRunMode = 'worktree' | 'hot_reload';
export type EvolutionRunVerdict = 'in_progress' | 'observing' | 'kept' | 'reverted' | 'failed';
export type DelegateTaskStatus = 'running' | 'completed' | 'failed' | 'canceled';

export interface EvolutionGoalRow {
  id: number;
  title: string;
  kind: EvolutionGoalKind;
  trustOrigin: TrustTier;
  sourceScope: string;
  priority: number;
  status: EvolutionGoalStatus;
  hypothesis: string;
  progressNote: string;
  nextStep: string;
  createdAt: number;
  updatedAt: number;
}

export interface EvolutionRunRow {
  id: number;
  goalId: number;
  mode: EvolutionRunMode;
  acceptanceCriteria: string;
  worktreeDir: string;
  worktreeBranch: string;
  baseCommit: string;
  appliedCommit: string;
  snapshotDir: string;
  targetRoleHash: string;
  startTurnId: number;
  observationMinTurns: number;
  observationExpiresAt: number;
  extendedCount: number;
  verdict: EvolutionRunVerdict;
  verdictEvidence: string;
  createdAt: number;
  updatedAt: number;
}

export interface DelegateTaskRow {
  id: number;
  title: string;
  prompt: string;
  trustOrigin?: TrustTier;
  engine: BrainEngineId;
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

const VALID_GOAL_KINDS = new Set<EvolutionGoalKind>(['bugfix', 'capability', 'refactor', 'persona', 'project', 'explore']);
const VALID_GOAL_STATUSES = new Set<EvolutionGoalStatus>(['queued', 'active', 'observing', 'completed', 'abandoned']);
const VALID_VERDICTS = new Set<EvolutionRunVerdict>(['in_progress', 'observing', 'kept', 'reverted', 'failed']);

function mapGoal(r: Record<string, unknown>): EvolutionGoalRow {
  return {
    id: Number(r.id),
    title: String(r.title ?? ''),
    kind: (VALID_GOAL_KINDS.has(r.kind as EvolutionGoalKind) ? r.kind : 'explore') as EvolutionGoalKind,
    trustOrigin: r.trust_origin === 'external' ? 'external' : 'trusted',
    sourceScope: String(r.source_scope ?? ''),
    priority: Number(r.priority ?? 5),
    status: (VALID_GOAL_STATUSES.has(r.status as EvolutionGoalStatus) ? r.status : 'queued') as EvolutionGoalStatus,
    hypothesis: String(r.hypothesis ?? ''),
    progressNote: String(r.progress_note ?? ''),
    nextStep: String(r.next_step ?? ''),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapRun(r: Record<string, unknown>): EvolutionRunRow {
  return {
    id: Number(r.id),
    goalId: Number(r.goal_id),
    mode: r.mode === 'hot_reload' ? 'hot_reload' : 'worktree',
    acceptanceCriteria: String(r.acceptance_criteria ?? ''),
    worktreeDir: String(r.worktree_dir ?? ''),
    worktreeBranch: String(r.worktree_branch ?? ''),
    baseCommit: String(r.base_commit ?? ''),
    appliedCommit: String(r.applied_commit ?? ''),
    snapshotDir: String(r.snapshot_dir ?? ''),
    targetRoleHash: String(r.target_role_hash ?? ''),
    startTurnId: Number(r.start_turn_id ?? 0),
    observationMinTurns: Number(r.observation_min_turns ?? 10),
    observationExpiresAt: Number(r.observation_expires_at ?? 0),
    extendedCount: Number(r.extended_count ?? 0),
    verdict: (VALID_VERDICTS.has(r.verdict as EvolutionRunVerdict) ? r.verdict : 'in_progress') as EvolutionRunVerdict,
    verdictEvidence: String(r.verdict_evidence ?? ''),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapDelegate(r: Record<string, unknown>): DelegateTaskRow {
  return {
    id: Number(r.id),
    title: String(r.title ?? ''),
    prompt: String(r.prompt ?? ''),
    trustOrigin: r.trust_origin === 'external' ? 'external' : 'trusted',
    engine: (r.engine === 'agy' || r.engine === 'native' ? r.engine : 'grok') as BrainEngineId,
    model: String(r.model ?? ''),
    cwd: String(r.cwd ?? ''),
    notifyTargetKey: String(r.notify_target_key ?? ''),
    conversationId: String(r.conversation_id ?? ''),
    status: String(r.status ?? 'running') as DelegateTaskStatus,
    summary: String(r.summary ?? ''),
    errorText: String(r.error_text ?? ''),
    startedAt: Number(r.started_at ?? 0),
    finishedAt: Number(r.finished_at ?? 0),
  };
}

export class EvolutionStore {
  private readonly db: DatabaseSync;
  private readonly rootDir: string;

  constructor(dbPath: string, rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS evolution_goals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'explore',
        trust_origin TEXT NOT NULL DEFAULT 'trusted',
        source_scope TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 5,
        status TEXT NOT NULL DEFAULT 'queued',
        hypothesis TEXT NOT NULL DEFAULT '',
        progress_note TEXT NOT NULL DEFAULT '',
        next_step TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evo_goals_status ON evolution_goals(status, priority DESC, updated_at DESC);

      CREATE TABLE IF NOT EXISTS evolution_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'worktree',
        acceptance_criteria TEXT NOT NULL,
        worktree_dir TEXT NOT NULL DEFAULT '',
        worktree_branch TEXT NOT NULL DEFAULT '',
        base_commit TEXT NOT NULL DEFAULT '',
        applied_commit TEXT NOT NULL DEFAULT '',
        snapshot_dir TEXT NOT NULL DEFAULT '',
        target_role_hash TEXT NOT NULL DEFAULT '',
        start_turn_id INTEGER NOT NULL DEFAULT 0,
        observation_min_turns INTEGER NOT NULL DEFAULT 10,
        observation_expires_at INTEGER NOT NULL DEFAULT 0,
        extended_count INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT 'in_progress',
        verdict_evidence TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evo_runs_verdict ON evolution_runs(verdict, updated_at DESC);

      CREATE TABLE IF NOT EXISTS delegate_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        trust_origin TEXT NOT NULL DEFAULT 'trusted',
        engine TEXT NOT NULL DEFAULT 'agy',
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

      CREATE TABLE IF NOT EXISTS evolution_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.ensureColumn('delegate_tasks', 'trust_origin', "TEXT NOT NULL DEFAULT 'trusted'");
    this.markInterruptedDelegates();
  }

  private ensureColumn(table: string, col: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
  }

  private markInterruptedDelegates(): void {
    const now = Date.now();
    this.db
      .prepare(`UPDATE delegate_tasks SET status = 'failed', error_text = '进程重启中断', finished_at = ? WHERE status = 'running'`)
      .run(now);
  }

  getMeta(key: string, fallback = ''): string {
    const row = this.db.prepare('SELECT value FROM evolution_meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value ?? fallback;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO evolution_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value ?? ''));
  }

  createGoal(input: {
    title?: string;
    text?: string;
    kind?: EvolutionGoalKind;
    trustOrigin?: TrustTier;
    sourceScope?: string;
    priority?: number;
    hypothesis?: string;
    nextStep?: string;
    status?: EvolutionGoalStatus;
  }): EvolutionGoalRow {
    const rawBody = String(input.hypothesis ?? input.text ?? '').trim();
    const rawTitle = String(input.title ?? '').replace(/\s+/g, ' ').trim();
    const derivedTitle = (() => {
      if (rawTitle) return rawTitle.slice(0, 120);
      const firstLine = rawBody.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
      const compact = firstLine.replace(/\s+/g, ' ');
      return compact.length > 36 ? `${compact.slice(0, 36)}…` : compact;
    })();
    if (!derivedTitle) throw new Error('任务内容或标题不能为空');
    const title = derivedTitle;
    const hypothesis = (rawBody || rawTitle).slice(0, 2000);
    const kind: EvolutionGoalKind = VALID_GOAL_KINDS.has(input.kind as EvolutionGoalKind)
      ? (input.kind as EvolutionGoalKind)
      : 'explore';
    const trustOrigin: TrustTier = input.trustOrigin === 'external' ? 'external' : 'trusted';
    const status: EvolutionGoalStatus = VALID_GOAL_STATUSES.has(input.status as EvolutionGoalStatus)
      ? (input.status as EvolutionGoalStatus)
      : 'queued';
    const priority = Math.max(1, Math.min(10, Math.round(Number(input.priority ?? (trustOrigin === 'trusted' ? 6 : 4)))));
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO evolution_goals (title, kind, trust_origin, source_scope, priority, status, hypothesis, progress_note, next_step, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
      )
      .run(
        title,
        kind,
        trustOrigin,
        String(input.sourceScope ?? '').trim().slice(0, 80),
        priority,
        status,
        hypothesis,
        String(input.nextStep ?? '').trim().slice(0, 1000),
        now,
        now,
      );
    const row = this.getGoal(Number(info.lastInsertRowid))!;
    this.syncMarkdownChronicle();
    return row;
  }

  getGoal(id: number): EvolutionGoalRow | null {
    const raw = this.db.prepare('SELECT * FROM evolution_goals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return raw ? mapGoal(raw) : null;
  }

  listGoals(filter: { status?: EvolutionGoalStatus | 'all' | 'open'; limit?: number } = {}): EvolutionGoalRow[] {
    const limit = Math.min(100, Math.max(1, Number(filter.limit) || 30));
    let where = '';
    const params: Array<string | number> = [];
    if (filter.status === 'open') {
      where = "WHERE status IN ('active', 'observing', 'queued')";
    } else if (filter.status && filter.status !== 'all') {
      where = 'WHERE status = ?';
      params.push(filter.status);
    }
    const rows = this.db
      .prepare(`SELECT * FROM evolution_goals ${where} ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'observing' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END, priority DESC, updated_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map(mapGoal);
  }

  updateGoal(
    id: number,
    patch: Partial<Pick<EvolutionGoalRow, 'status' | 'priority' | 'hypothesis' | 'progressNote' | 'nextStep'>>,
  ): EvolutionGoalRow | null {
    const cur = this.getGoal(id);
    if (!cur) return null;
    const status = patch.status && VALID_GOAL_STATUSES.has(patch.status) ? patch.status : cur.status;
    const priority = patch.priority !== undefined ? Math.max(1, Math.min(10, Math.round(patch.priority))) : cur.priority;
    const hypothesis = patch.hypothesis !== undefined ? String(patch.hypothesis).trim().slice(0, 2000) : cur.hypothesis;
    const progressNote = patch.progressNote !== undefined ? String(patch.progressNote).trim().slice(0, 3000) : cur.progressNote;
    const nextStep = patch.nextStep !== undefined ? String(patch.nextStep).trim().slice(0, 1000) : cur.nextStep;
    this.db
      .prepare('UPDATE evolution_goals SET status = ?, priority = ?, hypothesis = ?, progress_note = ?, next_step = ?, updated_at = ? WHERE id = ?')
      .run(status, priority, hypothesis, progressNote, nextStep, Date.now(), id);
    const updated = this.getGoal(id);
    this.syncMarkdownChronicle();
    return updated;
  }

  /** Creates a new experiment run with immutable pre-registered acceptanceCriteria. */
  createRun(input: {
    goalId: number;
    mode: EvolutionRunMode;
    acceptanceCriteria: string;
    worktreeDir?: string;
    worktreeBranch?: string;
    baseCommit?: string;
    snapshotDir?: string;
    startTurnId?: number;
    observationMinTurns?: number;
  }): EvolutionRunRow {
    const criteria = String(input.acceptanceCriteria ?? '').trim().slice(0, 2000);
    if (!criteria) throw new Error('必须预先冻结可观察的验收条件 acceptanceCriteria');
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO evolution_runs (
          goal_id, mode, acceptance_criteria, worktree_dir, worktree_branch,
          base_commit, applied_commit, snapshot_dir, target_role_hash,
          start_turn_id, observation_min_turns, observation_expires_at,
          extended_count, verdict, verdict_evidence, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '', ?, '', ?, ?, 0, 0, 'in_progress', '', ?, ?)`,
      )
      .run(
        input.goalId,
        input.mode,
        criteria,
        String(input.worktreeDir ?? ''),
        String(input.worktreeBranch ?? ''),
        String(input.baseCommit ?? ''),
        String(input.snapshotDir ?? ''),
        Math.max(0, Math.floor(input.startTurnId ?? 0)),
        Math.max(1, Math.min(200, Math.round(input.observationMinTurns ?? 10))),
        now,
        now,
      );
    this.updateGoal(input.goalId, { status: 'active' });
    return this.getRun(Number(info.lastInsertRowid))!;
  }

  getRun(id: number): EvolutionRunRow | null {
    const raw = this.db.prepare('SELECT * FROM evolution_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return raw ? mapRun(raw) : null;
  }

  listRuns(filter: { goalId?: number; verdict?: EvolutionRunVerdict | 'all'; limit?: number } = {}): EvolutionRunRow[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (filter.goalId) {
      where.push('goal_id = ?');
      params.push(filter.goalId);
    }
    if (filter.verdict && filter.verdict !== 'all') {
      where.push('verdict = ?');
      params.push(filter.verdict);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(100, Math.max(1, Number(filter.limit) || 30));
    const rows = this.db
      .prepare(`SELECT * FROM evolution_runs ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map(mapRun);
  }

  /** Notice: acceptanceCriteria is intentionally immutable and omitted from patch. */
  updateRun(
    id: number,
    patch: Partial<Pick<
      EvolutionRunRow,
      | 'appliedCommit'
      | 'targetRoleHash'
      | 'startTurnId'
      | 'observationExpiresAt'
      | 'extendedCount'
      | 'verdict'
      | 'verdictEvidence'
      | 'worktreeDir'
      | 'worktreeBranch'
      | 'snapshotDir'
    >>,
  ): EvolutionRunRow | null {
    const cur = this.getRun(id);
    if (!cur) return null;
    const verdict = patch.verdict && VALID_VERDICTS.has(patch.verdict) ? patch.verdict : cur.verdict;
    this.db
      .prepare(
        `UPDATE evolution_runs SET
          applied_commit = ?, target_role_hash = ?, start_turn_id = ?,
          observation_expires_at = ?, extended_count = ?, verdict = ?, verdict_evidence = ?,
          worktree_dir = ?, worktree_branch = ?, snapshot_dir = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.appliedCommit !== undefined ? patch.appliedCommit : cur.appliedCommit,
        patch.targetRoleHash !== undefined ? patch.targetRoleHash : cur.targetRoleHash,
        patch.startTurnId !== undefined ? patch.startTurnId : cur.startTurnId,
        patch.observationExpiresAt !== undefined ? patch.observationExpiresAt : cur.observationExpiresAt,
        patch.extendedCount !== undefined ? patch.extendedCount : cur.extendedCount,
        verdict,
        patch.verdictEvidence !== undefined ? String(patch.verdictEvidence).slice(0, 3000) : cur.verdictEvidence,
        patch.worktreeDir !== undefined ? patch.worktreeDir : cur.worktreeDir,
        patch.worktreeBranch !== undefined ? patch.worktreeBranch : cur.worktreeBranch,
        patch.snapshotDir !== undefined ? patch.snapshotDir : cur.snapshotDir,
        Date.now(),
        id,
      );
    const updated = this.getRun(id);
    this.syncMarkdownChronicle();
    return updated;
  }

  createDelegateTask(input: {
    title: string;
    prompt: string;
    trustOrigin?: TrustTier;
    engine: BrainEngineId;
    model: string;
    cwd: string;
    notifyTargetKey?: string;
    conversationId?: string;
  }): DelegateTaskRow {
    const now = Date.now();
    const trustOrigin: TrustTier = input.trustOrigin === 'external' ? 'external' : 'trusted';
    const info = this.db
      .prepare(
        `INSERT INTO delegate_tasks (title, prompt, trust_origin, engine, model, cwd, notify_target_key, conversation_id, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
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
        now,
      );
    return this.getDelegateTask(Number(info.lastInsertRowid))!;
  }

  getDelegateTask(id: number): DelegateTaskRow | null {
    const raw = this.db.prepare('SELECT * FROM delegate_tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return raw ? mapDelegate(raw) : null;
  }

  finishDelegateTask(
    id: number,
    patch: { status: Exclude<DelegateTaskStatus, 'running'>; summary?: string; errorText?: string; conversationId?: string },
  ): DelegateTaskRow | null {
    const cur = this.getDelegateTask(id);
    if (!cur) return null;
    this.db
      .prepare(
        `UPDATE delegate_tasks SET status = ?, summary = ?, error_text = ?, conversation_id = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        patch.status,
        String(patch.summary ?? '').slice(0, 4000),
        String(patch.errorText ?? '').slice(0, 2000),
        patch.conversationId !== undefined ? patch.conversationId : cur.conversationId,
        Date.now(),
        id,
      );
    return this.getDelegateTask(id);
  }

  listDelegateTasks(limit = 20): DelegateTaskRow[] {
    const rows = this.db
      .prepare('SELECT * FROM delegate_tasks ORDER BY id DESC LIMIT ?')
      .all(Math.min(50, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map(mapDelegate);
  }

  getCounts(): {
    queuedGoals: number;
    activeGoals: number;
    observingRuns: number;
    keptRuns: number;
    revertedRuns: number;
    runningDelegates: number;
  } {
    const g = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS q,
          SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS a
         FROM evolution_goals`,
      )
      .get() as Record<string, number>;
    const r = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN verdict = 'observing' THEN 1 ELSE 0 END) AS o,
          SUM(CASE WHEN verdict = 'kept' THEN 1 ELSE 0 END) AS k,
          SUM(CASE WHEN verdict = 'reverted' THEN 1 ELSE 0 END) AS rv
         FROM evolution_runs`,
      )
      .get() as Record<string, number>;
    const d = this.db
      .prepare(`SELECT COUNT(*) AS c FROM delegate_tasks WHERE status = 'running'`)
      .get() as { c?: number };
    return {
      queuedGoals: Number(g?.q ?? 0),
      activeGoals: Number(g?.a ?? 0),
      observingRuns: Number(r?.o ?? 0),
      keptRuns: Number(r?.k ?? 0),
      revertedRuns: Number(r?.rv ?? 0),
      runningDelegates: Number(d?.c ?? 0),
    };
  }

  /** Renders human/AI-readable chronicle at state/EVOLUTION.md */
  syncMarkdownChronicle(): void {
    try {
      const goals = this.listGoals({ status: 'all', limit: 30 });
      const runs = this.listRuns({ verdict: 'all', limit: 25 });
      const lines: string[] = [
        '# 自主演进编年史（state/EVOLUTION.md）',
        '',
        `> 自动同步于 ${formatLocalClockLabel(Date.now())}`,
        '',
        '## 当前活跃与排队目标',
      ];
      const openGoals = goals.filter((g) => g.status === 'active' || g.status === 'observing' || g.status === 'queued');
      if (!openGoals.length) {
        lines.push('- （暂无活跃目标）');
      } else {
        for (const g of openGoals) {
          lines.push(`- **#${g.id} [${g.status}/${g.kind}/${g.trustOrigin}] ${g.title}**（优先级 ${g.priority}）`);
          if (g.hypothesis) lines.push(`  - 假设/动机：${g.hypothesis}`);
          if (g.progressNote) lines.push(`  - 进展：${g.progressNote}`);
          if (g.nextStep) lines.push(`  - 下一步：${g.nextStep}`);
        }
      }
      lines.push('', '## 近期实验与发布记录');
      if (!runs.length) {
        lines.push('- （暂无实验记录）');
      } else {
        for (const r of runs) {
          const sha = r.appliedCommit ? ` \`${r.appliedCommit.slice(0, 8)}\`` : '';
          lines.push(`- **Run #${r.id} (Goal #${r.goalId}, ${r.mode}, ${r.verdict})${sha}**`);
          lines.push(`  - 冻结验收标准：${r.acceptanceCriteria}`);
          if (r.verdictEvidence) lines.push(`  - 观测结论：${r.verdictEvidence}`);
        }
      }
      const target = path.join(this.rootDir, 'state', 'EVOLUTION.md');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, lines.join('\n') + '\n', 'utf8');
    } catch {}
  }

  close(): void {
    try { this.db.close(); } catch {}
  }
}
