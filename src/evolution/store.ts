import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatLocalClockLabel } from '../life/store.ts';
import type { TrustTier } from '../runtime/brain.ts';

export type EvolutionGoalKind = 'bugfix' | 'capability' | 'refactor' | 'persona' | 'project' | 'explore';
export type IdeaOrigin = 'self' | 'suggestion' | 'assigned' | 'legacy';
export type OwnerDecision = 'approve' | 'defer' | 'reject';
export type EvolutionGoalStatus = 'proposed' | 'pending_approval' | 'queued' | 'active' | 'observing' | 'completed' | 'abandoned';
export type EvolutionRunMode = 'worktree' | 'hot_reload';
export type EvolutionRunVerdict = 'in_progress' | 'observing' | 'kept' | 'reverted' | 'failed';
export type EvolutionObservationProfile = 'life' | 'relationship' | 'runtime';

export interface EvolutionGoalRow {
  id: number;
  title: string;
  kind: EvolutionGoalKind;
  trustOrigin: TrustTier;
  sourceScope: string;
  candidateId: number | null;
  originalMotive: string;
  originalEvidence: string;
  sourceActor: string;
  sourceTurnId: string;
  sourceTaskId: number | null;
  ideaOrigin: IdeaOrigin;
  evidence: string;
  assessment: string;
  ownerDecision: OwnerDecision | null;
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
  observationProfile: EvolutionObservationProfile;
  observationExpiresAt: number;
  extendedCount: number;
  verdict: EvolutionRunVerdict;
  verdictEvidence: string;
  createdAt: number;
  updatedAt: number;
}

const VALID_GOAL_KINDS = new Set<EvolutionGoalKind>(['bugfix', 'capability', 'refactor', 'persona', 'project', 'explore']);
const VALID_GOAL_STATUSES = new Set<EvolutionGoalStatus>(['proposed', 'pending_approval', 'queued', 'active', 'observing', 'completed', 'abandoned']);
const VALID_VERDICTS = new Set<EvolutionRunVerdict>(['in_progress', 'observing', 'kept', 'reverted', 'failed']);
const VALID_OBSERVATION_PROFILES = new Set<EvolutionObservationProfile>(['life', 'relationship', 'runtime']);

function mapGoal(r: Record<string, unknown>): EvolutionGoalRow {
  return {
    id: Number(r.id),
    title: String(r.title ?? ''),
    kind: (VALID_GOAL_KINDS.has(r.kind as EvolutionGoalKind) ? r.kind : 'explore') as EvolutionGoalKind,
    trustOrigin: r.trust_origin === 'external' ? 'external' : 'trusted',
    sourceScope: String(r.source_scope ?? ''),
    originalMotive: String(r.original_motive || r.hypothesis || r.title || ''),
    originalEvidence: String(r.original_evidence ?? ''),
    sourceActor: String(r.source_actor ?? ''),
    sourceTurnId: String(r.source_turn_id ?? ''),
    sourceTaskId: Number(r.source_task_id) || null,
    ideaOrigin: (r.idea_origin || 'legacy') as IdeaOrigin,
    evidence: String(r.evidence ?? ''),
    assessment: String(r.assessment ?? ''),
    ownerDecision: (r.owner_decision || null) as OwnerDecision | null,
    candidateId: Number(r.candidate_id ?? 0) > 0 ? Number(r.candidate_id) : null,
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
    observationProfile: VALID_OBSERVATION_PROFILES.has(r.observation_profile as EvolutionObservationProfile)
      ? r.observation_profile as EvolutionObservationProfile : 'runtime',
    observationExpiresAt: Number(r.observation_expires_at ?? 0),
    extendedCount: Number(r.extended_count ?? 0),
    verdict: (VALID_VERDICTS.has(r.verdict as EvolutionRunVerdict) ? r.verdict : 'in_progress') as EvolutionRunVerdict,
    verdictEvidence: String(r.verdict_evidence ?? ''),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

export class ExternalSuggestionsClosed extends Error {
  constructor() { super('号主已关闭外部成长建议，不能提交或采纳。'); }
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
        observation_profile TEXT NOT NULL DEFAULT 'runtime',
        observation_expires_at INTEGER NOT NULL DEFAULT 0,
        extended_count INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT 'in_progress',
        verdict_evidence TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evo_runs_verdict ON evolution_runs(verdict, updated_at DESC);

      CREATE TABLE IF NOT EXISTS evolution_replays (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        scenario_id TEXT NOT NULL,
        baseline TEXT NOT NULL DEFAULT '',
        candidate TEXT NOT NULL DEFAULT '',
        passed INTEGER NOT NULL DEFAULT 0,
        details TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evo_replays_run ON evolution_replays(run_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS evolution_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    const runCols = new Set(
      (this.db.prepare('PRAGMA table_info(evolution_runs)').all() as Array<{ name?: string }>).map((c) => String(c.name ?? '')),
    );
    if (!runCols.has('observation_profile')) {
      this.db.exec("ALTER TABLE evolution_runs ADD COLUMN observation_profile TEXT NOT NULL DEFAULT 'runtime'");
    }
    const goalCols = new Set(
      (this.db.prepare('PRAGMA table_info(evolution_goals)').all() as Array<{ name?: string }>).map((c) => String(c.name ?? '')),
    );
    if (!goalCols.has('candidate_id')) {
      this.db.exec('ALTER TABLE evolution_goals ADD COLUMN candidate_id INTEGER');
    }
    for (const column of ['original_motive', 'original_evidence', 'source_actor', 'source_turn_id']) {
      if (!goalCols.has(column)) this.db.exec(`ALTER TABLE evolution_goals ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
    }
    if (!goalCols.has('source_task_id')) this.db.exec('ALTER TABLE evolution_goals ADD COLUMN source_task_id INTEGER');
    if (!goalCols.has('evidence')) this.db.exec("ALTER TABLE evolution_goals ADD COLUMN evidence TEXT NOT NULL DEFAULT ''");
    if (!goalCols.has('assessment')) this.db.exec("ALTER TABLE evolution_goals ADD COLUMN assessment TEXT NOT NULL DEFAULT ''");
    if (!goalCols.has('owner_decision')) this.db.exec('ALTER TABLE evolution_goals ADD COLUMN owner_decision TEXT');
    if (!goalCols.has('idea_origin')) {
      // Only unstarted external inbox items were ambiguously queued in older releases.
      this.db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE evolution_goals ADD COLUMN idea_origin TEXT NOT NULL DEFAULT 'legacy';
        UPDATE evolution_goals SET status = 'proposed', idea_origin = 'suggestion'
        WHERE status = 'queued' AND trust_origin = 'external' AND candidate_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM evolution_runs WHERE goal_id = evolution_goals.id);
        COMMIT;`);
    }
    // Older releases could queue a reviewed suggestion without owner approval.
    this.db.exec(`UPDATE evolution_goals SET status = 'pending_approval'
      WHERE status = 'queued' AND idea_origin = 'suggestion'
        AND (trust_origin = 'external' OR source_scope LIKE 'group:%')
        AND COALESCE(owner_decision,'') != 'approve'
        AND NOT EXISTS (SELECT 1 FROM evolution_runs WHERE goal_id = evolution_goals.id)`);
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

  get requireExternalApproval(): boolean {
    return this.getMeta('require_external_approval') === '1';
  }

  set requireExternalApproval(enabled: boolean) {
    this.setMeta('require_external_approval', enabled ? '1' : '0');
  }

  createGoal(input: {
    title?: string;
    text?: string;
    kind?: EvolutionGoalKind;
    trustOrigin?: TrustTier;
    sourceScope?: string;
    candidateId?: number;
    originalMotive?: string;
    sourceActor?: string;
    sourceTurnId?: string;
    sourceTaskId?: number;
    ideaOrigin?: Exclude<IdeaOrigin, 'legacy'>;
    evidence?: string;
    priority?: number;
    hypothesis?: string;
    nextStep?: string;
    status?: EvolutionGoalStatus;
  }): EvolutionGoalRow {
    const rawBody = String(input.hypothesis ?? '').trim() || String(input.text ?? '').trim();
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
    const evidence = String(input.evidence ?? '').trim().slice(0, 1000);
    const sourceScope = String(input.sourceScope ?? '').trim().slice(0, 80);
    const external = trustOrigin === 'external' || sourceScope.startsWith('group:');
    const ideaOrigin = kind === 'persona' && external ? 'suggestion'
      : input.ideaOrigin ?? (trustOrigin === 'external' && !input.candidateId ? 'suggestion' : 'self');
    if (external && ideaOrigin === 'suggestion' && !this.requireExternalApproval) throw new ExternalSuggestionsClosed();
    if (input.ideaOrigin === 'self' && !evidence) throw new Error('自主分析需要说明依据');
    if (input.status === 'pending_approval') throw new Error('外部建议需先完成独立复核');
    const status: EvolutionGoalStatus = ideaOrigin === 'suggestion' ? 'proposed' : VALID_GOAL_STATUSES.has(input.status as EvolutionGoalStatus)
      ? (input.status as EvolutionGoalStatus)
      : 'queued';
    const priority = Math.max(1, Math.min(10, Math.round(Number(input.priority ?? (trustOrigin === 'trusted' ? 6 : 4)))));
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO evolution_goals (title, kind, trust_origin, source_scope, candidate_id, original_motive, original_evidence, source_actor, source_turn_id, source_task_id, idea_origin, evidence, priority, status, hypothesis, progress_note, next_step, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
      )
      .run(
        title,
        kind,
        trustOrigin,
        sourceScope,
        Number.isSafeInteger(input.candidateId) && Number(input.candidateId) > 0 ? Number(input.candidateId) : null,
        (input.originalMotive || hypothesis).slice(0, 2000),
        evidence,
        (input.sourceActor || '').slice(0, 80),
        (input.sourceTurnId || '').slice(0, 120),
        input.sourceTaskId || null,
        ideaOrigin,
        evidence,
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

  lifeFeedback(): string {
    return this.db.prepare(`SELECT title, progress_note FROM evolution_goals
      WHERE source_scope = 'free_solo' AND status = 'completed' ORDER BY updated_at DESC LIMIT 3`)
      .all().map(row => String(row.title).slice(0, 60) + ' 已完成 ' + String(row.progress_note).slice(0, 100)).join('\n');
  }

  getGoal(id: number): EvolutionGoalRow | null {
    const raw = this.db.prepare('SELECT * FROM evolution_goals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return raw ? mapGoal(raw) : null;
  }

  decideSuggestion(id: number, decision: 'adopt' | 'defer' | 'dismiss', assessment: string, evidence = ''): EvolutionGoalRow {
    const reason = assessment.trim().slice(0, 1000);
    const basis = evidence.trim().slice(0, 1000);
    if (!reason || !['adopt', 'defer', 'dismiss'].includes(decision)) throw new Error('需要有效决定和判断理由');
    if (decision === 'adopt' && !basis) throw new Error('采纳建议需要独立核实的依据');
    const proposal = this.getGoal(id);
    const external = proposal?.trustOrigin === 'external' || proposal?.sourceScope.startsWith('group:');
    if (decision === 'adopt' && external && !this.requireExternalApproval) throw new ExternalSuggestionsClosed();
    const status = decision === 'adopt' ? (external ? 'pending_approval' : 'queued') : decision === 'dismiss' ? 'abandoned' : 'proposed';
    const { changes } = this.db.prepare(`UPDATE evolution_goals
      SET status = ?, evidence = ?, assessment = ?, updated_at = ?
      WHERE id = ? AND idea_origin = 'suggestion' AND status = 'proposed'`)
      .run(status, basis, reason, Date.now(), id);
    if (!changes) throw new Error('建议不存在或已处理');
    this.syncMarkdownChronicle();
    return this.getGoal(id)!;
  }

  decideApproval(id: number, decision: OwnerDecision): EvolutionGoalRow | null {
    if (decision === 'approve' && !this.requireExternalApproval) return null;
    const status = decision === 'approve' ? 'queued' : decision === 'reject' ? 'abandoned' : 'pending_approval';
    const { changes } = this.db.prepare(`UPDATE evolution_goals
      SET status = ?, owner_decision = ?, updated_at = ?
      WHERE id = ? AND status = 'pending_approval' AND idea_origin = 'suggestion'
        AND (trust_origin = 'external' OR source_scope LIKE 'group:%')`)
      .run(status, decision, Date.now(), id);
    if (!changes) return null;
    this.syncMarkdownChronicle();
    return this.getGoal(id)!;
  }

  requireRunnableGoal(id: number): EvolutionGoalRow {
    const goal = this.getGoal(id);
    if (!goal) throw new Error(`找不到演进目标 Goal #${id}`);
    if (goal.status === 'pending_approval') throw new Error('等待号主审核，不能开始实验');
    if (goal.status === 'proposed' || goal.status === 'abandoned') throw new Error('尚未采纳或已放弃，不能开始实验');
    return goal;
  }

  listGoals(filter: { status?: EvolutionGoalStatus | 'all' | 'open'; limit?: number; sourceScope?: string } = {}): EvolutionGoalRow[] {
    const limit = Math.min(100, Math.max(1, Number(filter.limit) || 30));
    let where = '';
    const params: Array<string | number> = [];
    if (filter.status === 'open') {
      where = "WHERE status IN ('active', 'observing', 'queued')";
    } else if (filter.status && filter.status !== 'all') {
      where = 'WHERE status = ?';
      params.push(filter.status);
    }
    if (filter.sourceScope !== undefined) {
      where += (where ? ' AND ' : 'WHERE ') + 'source_scope = ? AND candidate_id IS NULL';
      params.push(filter.sourceScope);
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
    if (cur.status === 'pending_approval' || patch.status === 'pending_approval') {
      throw new Error('待审建议仅可通过号主审核处理');
    }
    const status = patch.status && VALID_GOAL_STATUSES.has(patch.status) ? patch.status : cur.status;
    if (status !== cur.status && (status === 'proposed' || cur.status === 'proposed' ||
        (cur.ideaOrigin === 'suggestion' && cur.status === 'abandoned'))) {
      throw new Error('建议需通过独立判断处理');
    }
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
    observationProfile?: EvolutionObservationProfile;
  }): EvolutionRunRow {
    this.requireRunnableGoal(input.goalId);
    const criteria = String(input.acceptanceCriteria ?? '').trim().slice(0, 2000);
    if (!criteria) throw new Error('必须预先冻结可观察的验收条件 acceptanceCriteria');
    const now = Date.now();
    const observationProfile = VALID_OBSERVATION_PROFILES.has(input.observationProfile as EvolutionObservationProfile)
      ? input.observationProfile as EvolutionObservationProfile
      : 'runtime';
    const info = this.db
      .prepare(
        `INSERT INTO evolution_runs (
          goal_id, mode, acceptance_criteria, worktree_dir, worktree_branch,
          base_commit, applied_commit, snapshot_dir, target_role_hash,
          start_turn_id, observation_min_turns, observation_profile, observation_expires_at,
          extended_count, verdict, verdict_evidence, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, '', ?, '', ?, ?, ?, 0, 0, 'in_progress', '', ?, ?)`,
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
        observationProfile,
        now,
        now,
      );
    this.updateGoal(input.goalId, { status: 'active' });
    return this.getRun(Number(info.lastInsertRowid))!;
  }

  recordReplay(input: {
    runId: number;
    scenarioId: string;
    baseline?: string;
    candidate?: string;
    passed: boolean;
    details?: string;
  }): void {
    this.db.prepare(`
      INSERT INTO evolution_replays (run_id, scenario_id, baseline, candidate, passed, details, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.runId,
      String(input.scenarioId ?? '').trim().slice(0, 120),
      String(input.baseline ?? '').slice(0, 4000),
      String(input.candidate ?? '').slice(0, 4000),
      input.passed ? 1 : 0,
      String(input.details ?? '').slice(0, 4000),
      Date.now(),
    );
  }

  clearReplays(runId: number): void {
    this.db.prepare('DELETE FROM evolution_replays WHERE run_id = ?').run(runId);
  }

  listReplays(runId: number): Array<{
    id: number;
    runId: number;
    scenarioId: string;
    baseline: string;
    candidate: string;
    passed: boolean;
    details: string;
    createdAt: number;
  }> {
    const rows = this.db.prepare('SELECT * FROM evolution_replays WHERE run_id = ? ORDER BY id ASC').all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      runId: Number(r.run_id),
      scenarioId: String(r.scenario_id ?? ''),
      baseline: String(r.baseline ?? ''),
      candidate: String(r.candidate ?? ''),
      passed: Number(r.passed ?? 0) === 1,
      details: String(r.details ?? ''),
      createdAt: Number(r.created_at ?? 0),
    }));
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

  getCounts(): {
    proposedGoals: number;
    pendingApprovals: number;
    queuedGoals: number;
    activeGoals: number;
    observingRuns: number;
    keptRuns: number;
    revertedRuns: number;
  } {
    const g = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'proposed' THEN 1 ELSE 0 END) AS p,
          SUM(CASE WHEN status = 'pending_approval' THEN 1 ELSE 0 END) AS pending,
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
    return {
      proposedGoals: Number(g?.p ?? 0),
      pendingApprovals: Number(g?.pending ?? 0),
      queuedGoals: Number(g?.q ?? 0),
      activeGoals: Number(g?.a ?? 0),
      observingRuns: Number(r?.o ?? 0),
      keptRuns: Number(r?.k ?? 0),
      revertedRuns: Number(r?.rv ?? 0),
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
          if (g.evidence) lines.push(`  - 依据：${g.evidence}`);
          if (g.assessment) lines.push(`  - 取舍：${g.assessment}`);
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
