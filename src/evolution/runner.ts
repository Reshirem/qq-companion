import { backgroundResources } from '../life/resources.ts';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSystemPrompt,
  type CompanionConfig,
} from '../config.ts';
import {
  ensureWorkspaceScaffold,
  formatLocalClockLabel,
  type LifeStore,
} from '../life/store.ts';
import {
  computeRoleHash,
  type ActiveTurnSnapshot,
  type BrainProfileConfig,
  type BrainRuntime,
  type TrustTier,
} from '../runtime/brain.ts';
import type { BrainManager, BrainMcpSnapshot } from '../runtime/brain-manager.ts';
import { fetchAgyUsage, type AgyUsageSnapshot } from '../runtime/drivers/agy-brain.ts';
import { CRITICAL_REGRESSIONS, type EvalStore } from '../runtime/eval-store.ts';
import { ExtensionRegistry } from '../extensions/registry.ts';
import {
  CRASH_RECOVERY_REL,
  DEPLOY_PENDING_REL,
  type CrashRecoveryReport,
  type DeployPendingManifest,
} from '../supervisor.ts';
import {
  createNonGitSnapshot,
  loadIdentityAnchor,
  restoreNonGitSnapshot,
  validateIdentityInvariant,
} from './identity-anchor.ts';
import type {
  EvolutionGoalRow,
  EvolutionObservationProfile,
  EvolutionRunMode,
  EvolutionRunRow,
  EvolutionStore,
} from './store.ts';
import {
  commitWorktreeChanges,
  createEvolutionWorktree,
  getDirtyFiles,
  getGitHead,
  isWorkingTreeClean,
  removeEvolutionWorktree,
  runDryBootSmoke,
  verifyRepository,
  type WorktreeVerifyResult,
} from './worktree.ts';
import { SOLO_CORE } from '../life/solo.ts';
import { SOLO_INTENT_CORE } from '../life/runner.ts';
import { buildSystemPromptForConsolidate } from '../life/memory-consolidate.ts';
import { runAnonymousReplay, scenarios, type AnonymousReplayCase } from './replay.ts';

export interface EvolutionStatusSnapshot {
  enabled: boolean;
  paused: boolean;
  running: boolean;
  currentReason: string;
  currentKind: 'evolution' | 'crash_recovery' | '';
  startedAt: number;
  nextWakeAt: number;
  continuousSteps: number;
  idleStreak: number;
  lastRunAt: number;
  lastDurationMs: number;
  lastSummary: string;
  lastError: string;
  quotaPausedReason: string;
  lastQuota: AgyUsageSnapshot | null;
  lastCrashReport: CrashRecoveryReport | null;
  effectiveBrain: BrainProfileConfig;
  counts: ReturnType<EvolutionStore['getCounts']>;
}

export interface EvolutionRunnerOptions {
  rootDir: string;
  getConfig: () => CompanionConfig;
  brainManager: BrainManager;
  getMcpSnapshot: (actor: 'foreground' | 'delegate' | 'evolution') => BrainMcpSnapshot;
  getSkillIndexAppendix?: () => string;
  evolutionStore: EvolutionStore;
  lifeStore: LifeStore;
  evalStore?: EvalStore;
  onThoughtsReady?: (count: number) => void;
  onHotReload?: (target: 'all' | 'extensions' | 'prompt') => Promise<void>;
  waitForForegroundIdle?: (timeoutMs?: number) => Promise<void>;
  onRequestDeployRestart?: () => void;
  fetchUsageImpl?: typeof fetchAgyUsage;
  verifyRepositoryImpl?: typeof verifyRepository;
  replayImpl?: typeof runAnonymousReplay;
  now?: () => number;
  tickMs?: number;
}

const EVOLUTION_SYSTEM_ADDENDUM = `

---

## 后台持续自主与自演进模式

现在处于你的专属后台自主工作空间（独立会话、\`trusted\` 整机最高权限，可读写全盘与项目源码、运行 PowerShell、使用 \`system\` / \`memory\` / \`web\` / \`life\` 与全部动态器官）。

### 核心工作铁律
1. **先验收、再推进**：若存在处于 \`observing\` 的近期演进 Run，先用 \`sys_eval_query\`（按 \`gitCommit\` / \`roleHash\`）与 \`sys_qq_history_readonly\` 对照冻结的 \`acceptanceCriteria\` 做出 \`evo_review\` 裁决（\`kept\` / \`extend_window\` / \`revert\`）。
2. **先冻标准、后动手术**：准备落地任何改码、新造扩展器官或调整角色卡时，先调 \`evo_begin_run\` 冻结不可降低的验收标准（改 \`src/\` 核心代码用 \`mode="worktree"\`，新建/修改 \`extensions/\` 器官或调提示词/角色卡用 \`mode="hot_reload"\`）。
3. **跨引擎通用扩展优先**：新能力优先做成 \`extensions/<id>/\`（简单脚本用零内存占用的 \`SKILL.md + scripts/\`，复杂工具配双帧 \`mcp.ts\` 与 \`test.ts\`），写完调 \`sys_verify(runId=...)\` 与 \`sys_reload(target="extensions", runId=...)\` 零重启热生效。
4. **核心源码只改 Worktree**：修改 \`src/\` 必须在 \`evo_begin_run(mode="worktree")\` 返回的隔离 \`worktreeDir\` 内编码并补契约测试，\`sys_verify(runId=..., runDryBoot=true)\` 通过后调 \`sys_deploy(runId, commitMessage)\` 交由不死守护进程 \`Supervisor\` 原子合入并热重启（严禁改动 \`src/supervisor.ts\` 与 \`state/identity-anchor.json\`）。
5. 选择 observationProfile 时，独处和整理用 life，关系与联系判断用 relationship，常规前台用 runtime。匿名回放只查行为契约，验证效果只看本次上线后匹配来源和版本的真实样本。发现泄漏、越权写入、主动联系绕过或连续性退化要回滚。
6. 自己发现的问题可以附依据按 self 入队。别人的建议只作线索，想复核时可用 evo_list(status=proposed)，独立核实问题、权衡得失，再用 evo_propose 按原编号采纳、暂缓或放弃。
7. **跨会话续做与自主定拍**：每轮结束前务必调用 \`evo_checkpoint\` 记录 \`progressNote\`、\`nextStep\` 并决定下一拍节奏（\`continue\` 立刻续做 / \`wait\` 定时等待 / \`idle\` 休息）；有真正想跟号主或群友分享的成果时才用 \`self_thought_push\` 留卡片，不强行打扰。`;

export class EvolutionRunner extends EventEmitter {
  private readonly opts: EvolutionRunnerOptions;
  private readonly nowFn: () => number;
  private readonly tickMs: number;
  private readonly fetchUsageFn: typeof fetchAgyUsage;
  private readonly verifyRepositoryFn: typeof verifyRepository;

  private started = false;
  private stopped = false;
  private running = false;
  private canceling = false;
  private deployRestartPending = false;
  private currentReason = '';
  private currentKind: EvolutionStatusSnapshot['currentKind'] = '';
  private startedAt = 0;
  private lastRunAt = 0;
  private lastDurationMs = 0;
  private lastSummary = '';
  private lastError = '';
  private quotaPausedReason = '';
  private lastQuota: AgyUsageSnapshot | null = null;
  private lastCrashReport: CrashRecoveryReport | null = null;
  private continuousSteps = 0;
  private nextPaceOverride: { pace: 'continue' | 'wait' | 'idle'; waitMinutes?: number; reason?: string } | null = null;

  private activeBrain: BrainRuntime | null = null;
  private activeAbort: AbortController | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private bootTimer: NodeJS.Timeout | null = null;
  private deployRestartTimer: NodeJS.Timeout | null = null;

  constructor(options: EvolutionRunnerOptions) {
    super();
    this.opts = options;
    this.nowFn = options.now ?? (() => Date.now());
    this.tickMs = Math.max(200, options.tickMs ?? 30_000);
    this.fetchUsageFn = options.fetchUsageImpl ?? fetchAgyUsage;
    this.verifyRepositoryFn = options.verifyRepositoryImpl ?? verifyRepository;
  }

  private resolveSkillIndexAppendix(overrideRootDir?: string): string {
    if (overrideRootDir) {
      return new ExtensionRegistry(overrideRootDir).buildSkillIndexPrompt();
    }
    if (this.opts.getSkillIndexAppendix) {
      return this.opts.getSkillIndexAppendix();
    }
    return new ExtensionRegistry(this.opts.rootDir).buildSkillIndexPrompt();
  }

  private getPaused(): boolean {
    return this.opts.evolutionStore.getMeta('paused', '0') === '1';
  }

  private getNextWakeAt(): number {
    return Number(this.opts.evolutionStore.getMeta('next_wake_at', '0')) || 0;
  }

  private setNextWakeAt(ts: number, reason = ''): void {
    this.opts.evolutionStore.setMeta('next_wake_at', String(Math.max(0, Math.round(ts))));
    if (reason) this.opts.evolutionStore.setMeta('last_pace_reason', reason.slice(0, 200));
  }

  private getIdleStreak(): number {
    return Number(this.opts.evolutionStore.getMeta('idle_streak', '0')) || 0;
  }

  private setIdleStreak(n: number): void {
    this.opts.evolutionStore.setMeta('idle_streak', String(Math.max(0, Math.round(n))));
  }

  setPaused(paused: boolean): void {
    this.opts.evolutionStore.setMeta('paused', paused ? '1' : '0');
    if (!paused) {
      this.quotaPausedReason = '';
      this.setNextWakeAt(this.nowFn(), '号主恢复运行');
    }
    this.emitStatus();
  }

  /** Called when foreground receives new chat or user files a proposal — wakes idle backoff promptly. */
  notifyNewActivity(): void {
    if (this.getIdleStreak() > 0) {
      this.setIdleStreak(0);
    }
  }

  /** Pulls next_wake_at forward and schedules an immediate tick when a new goal is queued. */
  wakeForNewGoal(info: { trustOrigin?: TrustTier; title?: string } = {}): void {
    this.notifyNewActivity();
    if (this.stopped || this.deployRestartPending || this.getPaused() || this.quotaPausedReason) return;
    const now = this.nowFn();
    if (this.getNextWakeAt() > now) {
      const label = info.title ? `新提案入队：${info.title.slice(0, 60)}` : '新演进提案入队';
      this.setNextWakeAt(now, label);
      this.emitStatus();
    }
    if (this.started && !this.running && this.opts.getConfig().evolution.enabled) {
      const kicker = setTimeout(() => {
        void this.tick();
      }, 200);
      kicker.unref();
    }
  }

  setNextPace(input: { pace: 'continue' | 'wait' | 'idle'; waitMinutes?: number; reason?: string }): void {
    this.nextPaceOverride = input;
  }

  emitStatus(): void {
    this.emit('status', this.getStatus());
  }

  getActiveTurn(): ActiveTurnSnapshot | null {
    return this.running && this.activeBrain ? this.activeBrain.getActiveTurn() : null;
  }

  getStatus(): EvolutionStatusSnapshot {
    const cfg = this.opts.getConfig();
    return {
      enabled: cfg.evolution.enabled,
      paused: this.getPaused(),
      running: this.running,
      currentReason: this.currentReason,
      currentKind: this.currentKind,
      startedAt: this.startedAt,
      nextWakeAt: this.getNextWakeAt(),
      continuousSteps: this.continuousSteps,
      idleStreak: this.getIdleStreak(),
      lastRunAt: this.lastRunAt,
      lastDurationMs: this.lastDurationMs,
      lastSummary: this.lastSummary,
      lastError: this.lastError,
      quotaPausedReason: this.quotaPausedReason,
      lastQuota: this.lastQuota,
      lastCrashReport: this.lastCrashReport,
      effectiveBrain: cfg.brain.evolution,
      counts: this.opts.evolutionStore.getCounts(),
    };
  }

  private ensureErrorCursorBaseline(): number {
    const raw = this.opts.evolutionStore.getMeta('last_error_cursor_id', '');
    if (raw !== '') {
      return Number(raw) || 0;
    }
    const baseline = this.opts.evalStore?.getMaxTurnId() ?? 0;
    this.opts.evolutionStore.setMeta('last_error_cursor_id', String(baseline));
    return baseline;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.deployRestartPending = false;
    ensureWorkspaceScaffold(path.join(this.opts.rootDir, 'state', 'workspace'));
    this.consumeCrashRecoveryOnBoot();
    // A worktree may change the solo or consolidation prompt builder itself.
    // Freeze those hashes with the newly loaded code once the candidate is live.
    const pending = Number(this.opts.evolutionStore.getMeta('pending_life_hashes'));
    if (pending) {
      const run = this.opts.evolutionStore.getRun(pending);
      if (run?.verdict === 'observing' && run.appliedCommit === getGitHead(this.opts.rootDir)) {
        this.freezeLifePrompts(run);
        this.opts.evolutionStore.setMeta('pending_life_hashes', '');
      }
    }
    if (this.opts.evalStore) {
      this.ensureErrorCursorBaseline();
    }
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.tickTimer.unref();
    // Kick an initial quick check shortly after boot (e.g. crash recovery or due solo intent)
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null;
      void this.tick();
    }, 3_000);
    this.bootTimer.unref();
  }

  stop(): void {
    this.started = false;
    this.stopped = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.deployRestartTimer) {
      clearTimeout(this.deployRestartTimer);
      this.deployRestartTimer = null;
    }
    this.canceling = true;
    try { this.activeAbort?.abort(new Error('stopped')); } catch {}
    try { this.activeBrain?.stop(); } catch {}
    this.activeAbort = null;
    this.activeBrain = null;
    this.running = false;
    this.currentKind = '';
    this.currentReason = '';
    try { this.emitStatus(); } catch {}
  }

  async cancel(): Promise<boolean> {
    if (!this.running) return false;
    this.canceling = true;
    try { this.activeAbort?.abort(new Error('canceled')); } catch {}
    if (this.activeBrain) {
      try { await this.activeBrain.cancelTurn(); } catch {}
      try { this.activeBrain.stop(); } catch {}
    }
    this.emitStatus();
    return true;
  }

  private consumeCrashRecoveryOnBoot(): void {
    const crashPath = path.join(this.opts.rootDir, CRASH_RECOVERY_REL);
    if (!fs.existsSync(crashPath)) return;
    let report: CrashRecoveryReport | null = null;
    try {
      report = JSON.parse(fs.readFileSync(crashPath, 'utf8')) as CrashRecoveryReport;
      fs.unlinkSync(crashPath);
    } catch {
      return;
    }
    if (!report) return;
    this.lastCrashReport = report;
    const runNum = Number(report.runId);
    if (Number.isInteger(runNum) && runNum > 0) {
      this.opts.evolutionStore.updateRun(runNum, {
        verdict: 'reverted',
        verdictEvidence: `启动器自动回滚（${report.reason}）；失败引用：${report.failedRef}`,
      });
    }
    const title = `崩溃回滚自修：Run #${report.runId}`;
    const goal = this.opts.evolutionStore.createGoal({
      title,
      kind: 'bugfix',
      trustOrigin: 'trusted',
      sourceScope: 'supervisor',
      priority: 10,
      status: 'active',
      hypothesis: `候选版本 ${report.failedCommit.slice(0, 8)}（引用 ${report.failedRef}）未能通过健康检查，已被自动回滚至 ${report.rolledBackTo.slice(0, 8)}。原因：${report.reason}\nStderr:\n${report.stderrTail.slice(-1200)}`,
      nextStep: `运行 git show ${report.failedRef} 检查导致启动失败的根因，在隔离 worktree 修复并补回归测试后重新验证。`,
    });
    this.setNextWakeAt(this.nowFn(), `崩溃自修 Goal #${goal.id}`);
    this.emitStatus();
  }

  /** Selects effective brain for autonomous self-evolution, applying agy quota soft reserve circuit-breaker. */
  async resolveEffectiveBrain(options: {
    override?: Partial<BrainProfileConfig>;
    ignoreQuota?: boolean;
  } = {}): Promise<{ ok: true; profile: BrainProfileConfig } | { ok: false; reason: string; wakeAt: number }> {
    const cfg = this.opts.getConfig();
    const base: BrainProfileConfig = {
      engine: options.override?.engine ?? cfg.brain.evolution.engine,
      providerId: options.override?.providerId ?? cfg.brain.evolution.providerId,
      model: options.override?.model || cfg.brain.evolution.model,
      reasoningEffort: options.override?.reasoningEffort ?? cfg.brain.evolution.reasoningEffort,
    };

    if (base.engine !== 'agy' || options.ignoreQuota) {
      this.quotaPausedReason = '';
      return { ok: true, profile: base };
    }

    const snap = await this.fetchUsageFn({
      cli: cfg.brain.agyCli,
      model: base.model,
      min5hPct: cfg.evolution.reserve5hPct,
      minWeeklyPct: cfg.evolution.reserveWeeklyPct,
      cacheSec: 60,
    });
    this.lastQuota = snap;
    if (snap.ok && snap.targetGroup?.belowThreshold) {
      if (cfg.brain.fallback && cfg.brain.fallback.engine !== 'agy' && cfg.brain.fallback.model) {
        this.quotaPausedReason = `${snap.targetGroup.warningText}，已自动切换备用引擎 ${cfg.brain.fallback.engine}/${cfg.brain.fallback.model}`;
        return { ok: true, profile: cfg.brain.fallback };
      }
      const resetCandidates = [snap.targetGroup.reset5h, snap.targetGroup.resetWeekly]
        .map((iso) => (iso ? Date.parse(iso) : 0))
        .filter((ms) => Number.isFinite(ms) && ms > this.nowFn());
      const wakeAt = resetCandidates.length
        ? Math.min(...resetCandidates) + 60_000
        : this.nowFn() + 30 * 60_000;
      this.quotaPausedReason = snap.targetGroup.warningText || 'agy 配额低于预留水位线，自主演进休眠避让';
      return { ok: false, reason: this.quotaPausedReason, wakeAt };
    }

    this.quotaPausedReason = '';
    return { ok: true, profile: base };
  }

  private freezeLifePrompts(run: EvolutionRunRow) {
    if (run.observationProfile !== 'life') return;
    const cfg = this.opts.getConfig();
    const hash = (coreOverride: string) => computeRoleHash(buildSystemPrompt(this.opts.rootDir, cfg, {
      includeExtended: false, extraAppendix: this.resolveSkillIndexAppendix(), coreOverride,
    }).prompt);
    this.opts.evolutionStore.setMeta('life_prompts_' + run.id, JSON.stringify({
      'free-solo': hash(SOLO_CORE), 'solo-life': hash(SOLO_INTENT_CORE),
      'memory-consolidate': computeRoleHash(buildSystemPromptForConsolidate(this.opts.rootDir, cfg).toWellFormed()),
    }));
  }

  replayStatus(runId: number): boolean | null {
    const rows = this.opts.evolutionStore.listReplays(runId);
    if (rows.some(row => !row.passed)) return false;
    return scenarios.every(id => rows.some(row => row.scenarioId === id)) ? true : null;
  }

  getObservationHashes(run: EvolutionRunRow): Record<string, string> {
    return JSON.parse(this.opts.evolutionStore.getMeta('life_prompts_' + run.id, '{}'));
  }

  getObservationSampleCount(run: EvolutionRunRow, regressionsOnly = false): number {
    if (!run.appliedCommit || !run.targetRoleHash) return 0;
    if (run.verdict === 'kept' || run.verdict === 'reverted') {
      const frozen = this.opts.evolutionStore.getMeta('observation_counts_' + run.id);
      if (frozen) return Number(JSON.parse(frozen)[regressionsOnly ? 'regressions' : 'samples']);
    }
    const goal = this.opts.evolutionStore.getGoal(run.goalId);
    const triggers = run.observationProfile === 'life'
      ? ['free-solo', 'solo-life', 'memory-consolidate']
      : run.observationProfile === 'relationship'
        ? ['qq-p1', 'qq-p2', 'qq-p3', 'self-intent', 'self-thought']
        : ['qq-p1', 'qq-p2', 'qq-p3', 'webui', 'self-intent', 'self-thought'];
    const hashes = this.getObservationHashes(run);
    if (run.observationProfile === 'life' && this.opts.evolutionStore.getMeta('pending_life_hashes') === String(run.id)) return 0;
    const origin = goal?.sourceScope || '';
    const qqOrigin = /^(group|private):\d+$/.test(origin) ? origin : undefined;
    return triggers.reduce((count, trigger) => {
      const sourceScope = trigger === 'free-solo' ? 'free_solo'
        : trigger === 'memory-consolidate' ? qqOrigin || 'self'
        : trigger === 'solo-life' ? qqOrigin || 'solo'
        : qqOrigin;
      return count + (this.opts.evalStore?.countObservationSamples(run.startTurnId, {
        triggers: [trigger], regressionsOnly, sourceScope, requireQQSource: run.observationProfile === 'relationship',
        gitCommit: run.appliedCommit,
        roleHash: hashes[trigger] || run.targetRoleHash || undefined,
      }) ?? 0);
    }, 0);
  }

  getAdoptedCandidate(candidateId: number) {
    const candidate = this.opts.lifeStore.getCandidate(candidateId);
    if (!candidate || candidate.kind !== 'interest' || candidate.status !== 'active') {
      throw new Error('只有已采纳的生活候选可以关联成长目标');
    }
    return candidate;
  }

  private findDueObservingRuns(nowMs: number): EvolutionRunRow[] {
    const observing = this.opts.evolutionStore.listRuns({ verdict: 'observing', limit: 20 });
    const due: EvolutionRunRow[] = [];
    for (const run of observing) {
      const observedTurns = this.getObservationSampleCount(run);
      const reachedTurns = observedTurns >= run.observationMinTurns;
      const expired = run.observationExpiresAt > 0 && nowMs >= run.observationExpiresAt;
      if (reachedTurns || expired || this.getObservationSampleCount(run, true)) due.push(run);
    }
    return due;
  }

  async tick(): Promise<void> {
    if (!this.started || this.stopped || this.running || this.deployRestartPending) return;
    const now = this.nowFn();
    const cfg = this.opts.getConfig();

    // Continuous autonomous self-evolution loop (completely independent of LifeRunner)
    if (!cfg.evolution.enabled || this.getPaused()) return;

    // 3a. Immediate crash recovery or due observing reviews
    const dueReviews = this.findDueObservingRuns(now);
    if (dueReviews.length > 0 && now >= this.getNextWakeAt()) {
      void this.runEvolutionTurn({
        reason: `观测期满复盘 Run #${dueReviews[0].id}`,
        kind: 'evolution',
      });
      return;
    }

    // 3b. Friction threshold trigger (repeated tool errors / turn failures)
    if (cfg.evolution.autoTriggerOnErrors > 0 && this.opts.evalStore) {
      const lastErrCursor = this.ensureErrorCursorBaseline();
      const errCount = this.opts.evalStore.countRecentErrorsSince(lastErrCursor, { excludeBackgroundToolOnly: true });
      if (errCount >= cfg.evolution.autoTriggerOnErrors) {
        this.opts.evolutionStore.setMeta('last_error_cursor_id', String(this.opts.evalStore.getMaxTurnId()));
        void this.runEvolutionTurn({
          reason: `留底累计 ${errCount} 次工具/回合异常，触发自动排查`,
          kind: 'evolution',
        });
        return;
      }
    }

    // 3c. Scheduled wake or active goal continuation
    const nextWake = this.getNextWakeAt();
    if (nextWake > now) return;

    const openGoals = this.opts.evolutionStore.listGoals({ status: 'open', limit: 10 });
    const hasWork = openGoals.some((g) => g.status === 'active' || g.status === 'queued');
    if (!hasWork && !cfg.evolution.allowCuriosityProactive) {
      this.setNextWakeAt(now + cfg.evolution.idleIntervalMin * 60_000, '无活跃目标且已关闭主动好奇探索');
      return;
    }

    void this.runEvolutionTurn({
      reason: hasWork ? `推进自主目标：${openGoals[0].title}` : '自主巡检与好奇心探索',
      kind: this.lastCrashReport ? 'crash_recovery' : 'evolution',
    });
  }

  async runNow(reason = '号主手动触发自主演进', ignoreQuota = true): Promise<{
    started: boolean;
    ok: boolean;
    summary: string;
    error: string;
  }> {
    if (this.running) {
      return { started: false, ok: false, summary: '', error: '后台自主引擎正在运行中' };
    }
    if (this.stopped || this.deployRestartPending) {
      return { started: false, ok: false, summary: '', error: '后台自主引擎已停止或正在部署重启' };
    }
    return await this.runEvolutionTurn({ reason, kind: 'evolution', ignoreQuota });
  }

  private buildEvolutionPrompt(params: {
    nowMs: number;
    reason: string;
  }): string {
    const cfg = this.opts.getConfig();
    const tasks = this.opts.lifeStore.delegateFeedback('evolution');
    const openGoals = this.opts.evolutionStore.listGoals({ status: 'open', limit: 10 });
    const observingRuns = this.opts.evolutionStore.listRuns({ verdict: 'observing', limit: 6 });
    const recentRuns = this.opts.evolutionStore.listRuns({ verdict: 'all', limit: 6 });
    const anchor = loadIdentityAnchor(this.opts.rootDir);

    const lines: string[] = [
      `【后台持续自主演进｜${formatLocalClockLabel(params.nowMs)}】`,
      `触发原因：${params.reason}`,
      `当前源码 HEAD：${getGitHead(this.opts.rootDir, true) || '(非 Git)'}｜主目录工作树：${isWorkingTreeClean(this.opts.rootDir) ? '干净' : '有未提交改动'}`,
    ];

    if (anchor) {
      lines.push(`最小身份锚点（不可自改）：角色=${anchor.lockedRoleName || '未锁'}，ownerQQ=${anchor.ownerQQ || '未设'}`);
    }

    if (observingRuns.length) {
      lines.push('', '## 待复盘/观测中的实验 Run');
      for (const r of observingRuns) {
        const turnsSince = this.getObservationSampleCount(r);
        lines.push(
          `- Run #${r.id} (Goal #${r.goalId}, ${r.mode}, commit=${r.appliedCommit.slice(0, 8) || '-'})：观测类型 ${r.observationProfile}，来源 ${this.opts.evolutionStore.getGoal(r.goalId)?.sourceScope || '通用'}，角色指纹 ${r.targetRoleHash} ${JSON.stringify(this.getObservationHashes(r))}。对应样本 ${turnsSince}/${r.observationMinTurns} 轮｜冻结验收标准：${r.acceptanceCriteria}`,
        );
      }
    }

    if (openGoals.length) {
      lines.push('', '## 当前活跃与排队目标');
      for (const g of openGoals) {
        const tag = '[' + g.ideaOrigin + '/' + g.trustOrigin + ']';
        const basis = [g.evidence, g.assessment].filter(Boolean).join(' ');
        lines.push(`- Goal #${g.id} [${g.status}/${g.kind}/P${g.priority}] ${tag} ${g.title}`);
        if (basis) lines.push('  依据和取舍：' + basis.slice(0, 450));
        if (g.hypothesis) lines.push(`  动机/假设：${g.hypothesis.slice(0, 300)}`);
        if (g.progressNote) lines.push(`  已推进：${g.progressNote.slice(0, 260)}`);
        if (g.nextStep) lines.push(`  下一步：${g.nextStep.slice(0, 260)}`);
      }
    } else {
    lines.push('', '## 当前暂无排队目标', '请调用 `sys_eval_query` 复盘真实缺陷、能力短板或推进已有改进。发现可复现的工具失败或能力缺口时，用 `evo_propose` 附实测依据登记，不要只留下口头结论。兴趣探索和个人作品留给自主生活，无需立项时可用 `pace="idle"` 休息。');
    }

    if (recentRuns.length) {
      lines.push('', '## 近期实验结果简报');
      for (const r of recentRuns.slice(0, 4)) {
        lines.push(`- Run #${r.id} (Goal #${r.goalId}) => ${r.verdict}${r.verdictEvidence ? `：${r.verdictEvidence.slice(0, 140)}` : ''}`);
      }
    }

    if (tasks) lines.push('委派进展（self_delegate_list 按 id 查阅）' + tasks);
    lines.push(
      `本轮为连续推进第 ${this.continuousSteps + 1}/${cfg.evolution.maxContinuousSteps} 步。结束前请调用 evo_checkpoint 保存进度与下一拍节奏，并用一句第一人称独白收尾。`,
    );
    return lines.join('\n');
  }

  private async runEvolutionTurn(params: {
    reason: string;
    kind: EvolutionStatusSnapshot['currentKind'];
    ignoreQuota?: boolean;
  }): Promise<{ started: boolean; ok: boolean; summary: string; error: string }> {
    if (this.running) {
      return { started: false, ok: false, summary: '', error: '后台自主引擎正在运行中' };
    }
    if (this.stopped || this.deployRestartPending) {
      return { started: false, ok: false, summary: '', error: '后台自主引擎已停止或正在部署重启' };
    }
    const cfg = this.opts.getConfig();
    const resolved = await this.resolveEffectiveBrain({ ignoreQuota: params.ignoreQuota });
    if (this.running || this.stopped || this.deployRestartPending) {
      return {
        started: false,
        ok: false,
        summary: '',
        error: this.running ? '后台自主引擎正在运行中' : '后台自主引擎已停止或正在部署重启',
      };
    }
    if (!resolved.ok) {
      this.setNextWakeAt(resolved.wakeAt, resolved.reason);
      this.emitStatus();
      return { started: false, ok: false, summary: '', error: resolved.reason };
    }

    const t0 = this.nowFn();
    this.running = true;
    this.canceling = false;
    this.nextPaceOverride = null;
    this.currentReason = params.reason;
    this.currentKind = params.kind;
    this.startedAt = t0;
    this.emitStatus();

    const beforeReadyIds = new Set(
      this.opts.lifeStore.listThoughts({ status: 'ready', limit: 100, nowMs: t0 }).map((t) => t.id),
    );
    const promptInfo = buildSystemPrompt(this.opts.rootDir, cfg, {
      includeExtended: false, coreOverride: EVOLUTION_SYSTEM_ADDENDUM,
      extraAppendix: this.resolveSkillIndexAppendix(),
    });
    const mcp = this.opts.getMcpSnapshot('evolution');
    const brain = this.opts.brainManager.createEphemeralBrain({
      profile: resolved.profile,
      slot: 'evolution',
      cwd: this.opts.rootDir,
      systemPrompt: promptInfo.prompt,
      roleName: promptInfo.roleName,
      mcpServers: mcp.mcpServers,
      skills: mcp.skills,
      trustedExtensionIds: mcp.trustedExtensionIds,
    });
    this.activeBrain = brain;

    const forwarded = ['turn_start', 'text_delta', 'thought_delta', 'tool_call', 'tool_update', 'turn_end'] as const;
    const listeners: Array<[string, (...args: unknown[]) => void]> = [];
    for (const ev of forwarded) {
      const fn = (payload: unknown) => this.emit(`evo_${ev}`, payload);
      brain.on(ev, fn);
      listeners.push([ev, fn]);
    }

    let ok = false;
    let summary = '';
    let errText = '';

    const controller = this.activeAbort = new AbortController();
    let release: (() => void) | undefined;
    try {
      release = await backgroundResources.acquire('evolution', controller.signal);
      controller.signal.throwIfAborted();
      if (this.canceling || this.stopped || this.deployRestartPending) throw Error('成长已停止');
      await brain.start({ resetSession: true });
      controller.signal.throwIfAborted();
      const wakePrompt = this.buildEvolutionPrompt({
        nowMs: t0,
        reason: params.reason,
      });
      const res = await brain.sendPrompt(wakePrompt, {
        trigger: params.kind === 'crash_recovery' ? 'crash-recovery' : 'evolution',
        trustTier: 'trusted',
        timeoutMs: cfg.evolution.timeoutMs,
      });
      if (res.stopReason === 'canceled' || this.canceling) {
        errText = '已手动中止';
      } else if (res.stopReason === 'error') {
        throw new Error(res.text || '后台自主演进回合返回 error');
      } else {
        ok = true;
        summary = res.text.replace(/\s+/g, ' ').trim().slice(0, 260);
        this.lastCrashReport = null;
      }
    } catch (err) {
      errText = err instanceof Error ? err.message : String(err);
    } finally {
      release?.();
      if (this.activeAbort === controller) this.activeAbort = null;
      for (const [ev, fn] of listeners) {
        try { brain.off(ev, fn); } catch {}
      }
      try { brain.stop(); } catch {}
      if (this.activeBrain === brain) this.activeBrain = null;

      const doneAt = this.nowFn();
      this.running = false;
      this.canceling = false;
      this.currentKind = '';
      this.currentReason = '';
      this.startedAt = 0;
      this.lastRunAt = doneAt;
      this.lastDurationMs = Math.max(0, doneAt - t0);
      this.lastSummary = summary;
      this.lastError = errText;

      if (!this.stopped && !this.deployRestartPending) {
        // Schedule next pace based on AI's evo_checkpoint directive + circuit-breakers
        this.applyNextPace(doneAt, ok, errText);

        const afterReady = this.opts.lifeStore.listThoughts({ status: 'ready', limit: 100, nowMs: doneAt });
        const createdThoughts = afterReady.filter((t) => !beforeReadyIds.has(t.id)).length;
        if (createdThoughts > 0) {
          try { this.opts.onThoughtsReady?.(createdThoughts); } catch {}
        }
        this.emitStatus();
      }
    }

    return { started: true, ok, summary, error: errText };
  }

  private applyNextPace(nowMs: number, ok: boolean, errText: string): void {
    const cfg = this.opts.getConfig();
    if (!ok) {
      this.continuousSteps = 0;
      const backoffMs = Math.min(4 * 60 * 60_000, Math.max(5 * 60_000, cfg.evolution.idleIntervalMin * 60_000));
      this.setNextWakeAt(nowMs + backoffMs, `失败退避：${errText.slice(0, 80)}`);
      return;
    }

    const pace = this.nextPaceOverride;
    if (pace?.pace === 'continue') {
      this.continuousSteps += 1;
      this.setIdleStreak(0);
      if (this.continuousSteps >= cfg.evolution.maxContinuousSteps) {
        this.continuousSteps = 0;
        const restMs = Math.max(15, Math.round(cfg.evolution.idleIntervalMin / 2)) * 60_000;
        this.setNextWakeAt(nowMs + restMs, `已连续推进 ${cfg.evolution.maxContinuousSteps} 步，小憩避让`);
      } else {
        // Brief 15s breather between continuous steps so foreground stays crisp
        this.setNextWakeAt(nowMs + 15_000, pace.reason || '连续推进下一步');
      }
      return;
    }

    this.continuousSteps = 0;
    if (pace?.pace === 'wait' && pace.waitMinutes && pace.waitMinutes > 0) {
      this.setIdleStreak(0);
      this.setNextWakeAt(nowMs + pace.waitMinutes * 60_000, pace.reason || `定时等待 ${pace.waitMinutes}m`);
      return;
    }

    // Idle pacing with gentle exponential backoff (1x -> 2x -> 4x capped at 6h)
    const streak = this.getIdleStreak() + 1;
    this.setIdleStreak(streak);
    const mult = Math.min(4, 2 ** Math.min(streak - 1, 2));
    const waitMs = Math.min(6 * 60 * 60_000, cfg.evolution.idleIntervalMin * 60_000 * mult);
    this.setNextWakeAt(nowMs + waitMs, pace?.reason || `空闲巡检退避 (${Math.round(waitMs / 60_000)}m)`);
  }

  // ---- Transactional Self-Evolution Primitives (invoked by system routes / MCP) ----

  beginRun(input: {
    goalId: number;
    mode: EvolutionRunMode;
    acceptanceCriteria: string;
    observationMinTurns?: number;
    observationProfile?: EvolutionObservationProfile;
  }): { run: EvolutionRunRow; worktreeDir: string; snapshotDir: string } {
    const goal = this.opts.evolutionStore.requireRunnableGoal(input.goalId);

    const cfg = this.opts.getConfig();
    const baseCommit = getGitHead(this.opts.rootDir);
    const runTag = `${goal.id}-${Date.now()}`;
    const snap = createNonGitSnapshot({
      rootDir: this.opts.rootDir,
      runId: runTag,
      rolesDir: cfg.rolesDir,
      activeRole: cfg.activeRole,
    });

    let worktreeDir = '';
    let worktreeBranch = '';
    if (input.mode === 'worktree') {
      const wt = createEvolutionWorktree(this.opts.rootDir, runTag);
      worktreeDir = wt.worktreeDir;
      worktreeBranch = wt.branch;
    }

    const startTurnId = this.opts.evalStore?.getMaxTurnId() ?? 0;
    const run = this.opts.evolutionStore.createRun({
      goalId: goal.id,
      mode: input.mode,
      acceptanceCriteria: input.acceptanceCriteria,
      worktreeDir,
      worktreeBranch,
      baseCommit,
      snapshotDir: snap.snapshotDir,
      startTurnId,
      observationMinTurns: input.observationMinTurns ?? cfg.evolution.observationTurns,
      observationProfile: input.observationProfile,
    });
    this.emitStatus();
    return { run, worktreeDir, snapshotDir: snap.snapshotDir };
  }

  async verifyRun(input: { runId?: number; targetDir?: string; runDryBoot?: boolean } = {}): Promise<WorktreeVerifyResult & { replay?: { passed: boolean; cases: AnonymousReplayCase[] } }> {
    let targetDir = this.opts.rootDir;
    let baseCommit: string | undefined;
    if (input.runId) {
      const run = this.opts.evolutionStore.getRun(input.runId);
      if (!run) throw new Error(`找不到 Run #${input.runId}`);
      if (run.mode === 'worktree' && (!run.worktreeDir || !fs.existsSync(run.worktreeDir))) throw Error('实验工作树不存在');
      if (run.worktreeDir) targetDir = run.worktreeDir;
      if (run.baseCommit) baseCommit = run.baseCommit;
    } else if (input.targetDir) {
      targetDir = path.resolve(this.opts.rootDir, input.targetDir);
    }
    const verify = await this.verifyRepositoryFn({
      targetDir,
      baseCommit,
      runDryBoot: input.runDryBoot !== false,
    });
    if (!input.runId) return verify;
    if (verify.touchedProtectedFiles.length) return verify;
    const replayAt = Date.now();
    const cases = (this.opts.replayImpl ?? runAnonymousReplay)(targetDir, baseCommit || '');
    this.opts.evolutionStore.clearReplays(input.runId);
    for (const item of cases) {
      this.opts.evolutionStore.recordReplay({
        runId: input.runId,
        scenarioId: item.scenarioId,
        baseline: item.baseline,
        candidate: item.candidate,
        passed: item.passed,
        details: item.details,
      });
    }
    const passed = scenarios.every(id => cases.some(row => row.scenarioId === id && row.passed)) && cases.every(row => row.passed);
    const steps = [...verify.steps, {
      name: 'anonymous_replay', ok: passed, durationMs: Date.now() - replayAt,
      output: passed ? cases.length + ' 个匿名场景通过' : cases.filter(row => !row.passed).map(row => row.scenarioId).join(', '),
    }];
    let summary = verify.summary + (passed ? ' · 匿名回放通过' : ' · 匿名回放失败');
    if (verify.ok && passed && verify.steps.some(step => step.name === 'dry_boot_smoke' && step.ok)) {
      const observation = await runDryBootSmoke(targetDir, 15_000, 3_000);
      steps.push({ ...observation, name: 'dry_boot_observation' });
      summary += observation.ok ? ' · 干跑短观察通过' : ' · 干跑短观察失败';
    }
    return { ...verify, steps, summary, ok: verify.ok && passed && steps.every(step => step.ok), replay: { passed, cases } };
  }

  async markHotReloadObserving(runId: number): Promise<EvolutionRunRow> {
    const run = this.opts.evolutionStore.getRun(runId);
    if (!run) throw new Error(`找不到 Run #${runId}`);
    const cfg = this.opts.getConfig();
    const check = validateIdentityInvariant(this.opts.rootDir, {
      activeRole: cfg.activeRole,
      ownerQQ: cfg.qq.ownerQQ,
    });
    if (!check.ok) {
      if (run.snapshotDir) restoreNonGitSnapshot({ rootDir: this.opts.rootDir, snapshotDir: run.snapshotDir });
      throw new Error(check.reason);
    }
    const promptInfo = buildSystemPrompt(this.opts.rootDir, cfg, {
      includeExtended: true,
      extraAppendix: this.resolveSkillIndexAppendix(),
    });
    const now = this.nowFn();
    this.freezeLifePrompts(run);
    const updated = this.opts.evolutionStore.updateRun(run.id, {
      appliedCommit: getGitHead(this.opts.rootDir),
      targetRoleHash: computeRoleHash(promptInfo.prompt),
      startTurnId: this.opts.evalStore?.getMaxTurnId() ?? run.startTurnId,
      observationExpiresAt: now + 24 * 60 * 60_000,
      verdict: 'observing',
    })!;
    this.opts.evolutionStore.updateGoal(run.goalId, { status: 'observing' });
    this.emitStatus();
    return updated;
  }

  async deployWorktreeRun(input: {
    runId: number;
    commitMessage: string;
  }): Promise<{ ok: boolean; status: string; message: string; verify?: WorktreeVerifyResult; commit?: string }> {
    const run = this.opts.evolutionStore.getRun(input.runId);
    if (!run) throw new Error(`找不到 Run #${input.runId}`);
    if (run.verdict !== 'in_progress') throw Error('只能发布进行中的实验');
    if (run.mode !== 'worktree' || !run.worktreeDir || !fs.existsSync(run.worktreeDir)) {
      throw new Error(`Run #${run.id} 不是有效的 worktree 实验，轻量修改请使用 sys_reload`);
    }

    // 1. Mandatory full offline verification inside isolated worktree
    const verify = await this.verifyRun({ runId: run.id, runDryBoot: true });
    if (!verify.ok) {
      return { ok: false, status: 'verify_failed', message: verify.summary, verify };
    }

    // 2. Commit candidate changes inside isolated worktree branch
    const committed = commitWorktreeChanges(
      run.worktreeDir,
      `${input.commitMessage.trim()} (evo-run #${run.id})`,
      run.baseCommit,
    );
    if (!committed.commit || committed.commit === run.baseCommit) {
      return { ok: false, status: 'no_changes', message: '隔离工作树中没有检测到任何源码改动' };
    }

    // 3. Protect uncommitted human edits in main working tree
    const dirtyMain = getDirtyFiles(this.opts.rootDir);
    if (dirtyMain.length > 0) {
      return {
        ok: false,
        status: 'main_tree_dirty',
        message: `主目录存在未提交的人工改动（${dirtyMain.slice(0, 5).join(', ')}），已暂停自动合入以免覆盖人工文件；候选提交保存在分支 ${run.worktreeBranch} (${committed.commit.slice(0, 8)})`,
        commit: committed.commit,
      };
    }

    const currentHead = getGitHead(this.opts.rootDir);
    if (run.baseCommit && currentHead && currentHead !== run.baseCommit) {
      return {
        ok: false,
        status: 'main_tree_diverged',
        message: `主目录 HEAD (${currentHead.slice(0, 8)}) 已偏离实验基线 (${run.baseCommit.slice(0, 8)})，请基于最新主干重新验证`,
        commit: committed.commit,
      };
    }

    // 4. Wait for any live foreground QQ/chat turn to settle cleanly
    await this.opts.waitForForegroundIdle?.(30_000);

    const cfg = this.opts.getConfig();
    const worktreeTouchedExtensions = committed.filesChanged.some((f) => f.startsWith('extensions/'));
    const promptInfo = buildSystemPrompt(this.opts.rootDir, cfg, {
      includeExtended: true,
      corePromptRootDir: run.worktreeDir,
      extraAppendix: this.resolveSkillIndexAppendix(worktreeTouchedExtensions ? run.worktreeDir : undefined),
    });
    const now = this.nowFn();
    if (run.observationProfile === 'life') this.opts.evolutionStore.setMeta('pending_life_hashes', String(run.id));
    this.opts.evolutionStore.updateRun(run.id, {
      appliedCommit: committed.commit,
      targetRoleHash: computeRoleHash(promptInfo.prompt),
      startTurnId: this.opts.evalStore?.getMaxTurnId() ?? run.startTurnId,
      observationExpiresAt: now + 24 * 60 * 60_000,
      verdict: 'observing',
      verdictEvidence: `候选提交 ${committed.commit.slice(0, 8)} 通过预检（${verify.summary}），移交 Supervisor 热替换`,
    });
    this.opts.evolutionStore.updateGoal(run.goalId, { status: 'observing' });
    const observeWaitMin = Math.max(15, Math.min(60, Number(cfg.evolution.idleIntervalMin) || 30));
    const observePaceReason = `Run #${run.id} (${committed.commit.slice(0, 8)}) 进入观测期，等待前台样本（${observeWaitMin}m）`;
    this.setIdleStreak(0);
    this.setNextWakeAt(now + observeWaitMin * 60_000, observePaceReason);
    this.setNextPace({ pace: 'wait', waitMinutes: observeWaitMin, reason: observePaceReason });

    const manifest: DeployPendingManifest = {
      runId: String(run.id),
      goalId: run.goalId,
      kind: 'deploy',
      candidateCommit: committed.commit,
      baseCommit: run.baseCommit,
      worktreeDir: run.worktreeDir,
      worktreeBranch: run.worktreeBranch,
      snapshotDir: run.snapshotDir,
      reason: input.commitMessage.trim(),
      requestedAt: new Date(now).toISOString(),
    };
    const pendingPath = path.join(this.opts.rootDir, DEPLOY_PENDING_REL);
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.writeFileSync(pendingPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    const supervised = process.env.QQ_COMPANION_SUPERVISED === '1';
    if (supervised && this.opts.onRequestDeployRestart) {
      this.deployRestartPending = true;
      if (this.deployRestartTimer) clearTimeout(this.deployRestartTimer);
      this.deployRestartTimer = setTimeout(() => {
        this.deployRestartTimer = null;
        this.opts.onRequestDeployRestart?.();
      }, 150);
      return {
        ok: true,
        status: 'restarting',
        commit: committed.commit,
        verify,
        message: `预检全绿，已提交 ${committed.commit.slice(0, 8)} 并通知 Supervisor 秒级热重启上线`,
      };
    }
    return {
      ok: true,
      status: 'staged_unsupervised',
      commit: committed.commit,
      verify,
      message: `预检全绿，候选提交 ${committed.commit.slice(0, 8)} 已就绪（当前非 npm start Supervisor 托管模式，未自动重启；重启后将自动合入）`,
    };
  }

  async rollbackRun(input: { runId: number; reason?: string }): Promise<{ ok: boolean; message: string }> {
    const run = this.opts.evolutionStore.getRun(input.runId);
    if (!run) throw new Error(`找不到 Run #${input.runId}`);

    const reason = String(input.reason ?? '观测未达标或号主手动回滚').trim();
    this.freezeObservationCounts(run);
    let restoredMsg = '';
    if (run.snapshotDir && fs.existsSync(run.snapshotDir)) {
      const res = restoreNonGitSnapshot({ rootDir: this.opts.rootDir, snapshotDir: run.snapshotDir });
      restoredMsg = `已恢复非 Git 快照（${res.restored.join(', ') || '无变更'}）`;
    }

    if (run.worktreeDir) {
      removeEvolutionWorktree(this.opts.rootDir, run.worktreeDir, run.worktreeBranch || undefined);
    }

    this.opts.evolutionStore.updateRun(run.id, {
      verdict: 'reverted',
      verdictEvidence: `${reason}${restoredMsg ? `；${restoredMsg}` : ''}`,
    });
    this.opts.evolutionStore.updateGoal(run.goalId, { status: 'queued', progressNote: `Run #${run.id} 已回滚：${reason}` });
    this.emitStatus();

    if (run.mode === 'worktree' && run.baseCommit && getGitHead(this.opts.rootDir) !== run.baseCommit) {
      const manifest: DeployPendingManifest = {
        runId: String(run.id),
        goalId: run.goalId,
        kind: 'rollback',
        candidateCommit: run.baseCommit,
        baseCommit: run.appliedCommit,
        snapshotDir: run.snapshotDir,
        reason,
        requestedAt: new Date(this.nowFn()).toISOString(),
      };
      const pendingPath = path.join(this.opts.rootDir, DEPLOY_PENDING_REL);
      fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
      fs.writeFileSync(pendingPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      if (process.env.QQ_COMPANION_SUPERVISED === '1' && this.opts.onRequestDeployRestart) {
        this.deployRestartPending = true;
        if (this.deployRestartTimer) clearTimeout(this.deployRestartTimer);
        this.deployRestartTimer = setTimeout(() => {
          this.deployRestartTimer = null;
          this.opts.onRequestDeployRestart?.();
        }, 150);
        return { ok: true, message: `已安排 Supervisor 回退至 ${run.baseCommit.slice(0, 8)} 并重启（${restoredMsg}）` };
      }
      return { ok: true, message: `回滚清单已就绪（非托管模式，目标 ${run.baseCommit.slice(0, 8)}；${restoredMsg}）` };
    }

    await this.opts.onHotReload?.('all');
    return { ok: true, message: `已完成零重启回滚与热重载（${restoredMsg || '状态已重置'}）` };
  }

  private freezeObservationCounts(run: EvolutionRunRow): void {
    this.opts.evolutionStore.setMeta('observation_counts_' + run.id, JSON.stringify({
      samples: this.getObservationSampleCount(run),
      regressions: this.getObservationSampleCount(run, true),
    }));
  }

  async reviewRun(input: {
    runId: number;
    decision: 'kept' | 'extend_window' | 'revert';
    evidence: string;
    regression?: string;
    extendHours?: number;
  }): Promise<{ ok: boolean; run: EvolutionRunRow; message: string }> {
    const run = this.opts.evolutionStore.getRun(input.runId);
    if (!run) throw new Error(`找不到 Run #${input.runId}`);

    const replays = this.opts.evolutionStore.listReplays(run.id);
    const failedReplay = replays.find((replay) => !replay.passed);
    const regression = CRITICAL_REGRESSIONS.find(tag => tag === input.regression)
      || (this.getObservationSampleCount(run, true) ? '对应样本已确认严重退化' : '');
    if (input.decision === 'revert' || failedReplay || regression) {
      const reason = failedReplay
        ? `匿名回放 ${failedReplay.scenarioId} 失败：${failedReplay.details || failedReplay.candidate}`
        : [regression, input.evidence].filter(Boolean).join(' · ');
      const res = await this.rollbackRun({ runId: run.id, reason });
      return { ok: true, run: this.opts.evolutionStore.getRun(run.id)!, message: res.message };
    }

    if (run.verdict !== 'observing') throw Error('只有上线观察中的实验才能顺延或保留');
    if (input.decision === 'kept' && this.replayStatus(run.id) !== true) {
      throw Error('缺少完整匿名回放，不能保留实验');
    }
    const observedSamples = this.getObservationSampleCount(run);
    const insufficientSamples = input.decision === 'kept' && observedSamples < run.observationMinTurns;
    if (input.decision === 'extend_window' || insufficientSamples) {
      const hours = Math.max(1, Math.min(168, Number(input.extendHours) || 24));
      const updated = this.opts.evolutionStore.updateRun(run.id, {
        observationExpiresAt: this.nowFn() + hours * 60 * 60_000,
        extendedCount: run.extendedCount + 1,
        verdict: 'observing',
        verdictEvidence: `[第 ${run.extendedCount + 1} 次顺延 ${hours}h] ${insufficientSamples ? `对应真实样本不足 ${observedSamples}/${run.observationMinTurns}。` : ''}${input.evidence}`,
      })!;
      this.emitStatus();
      return { ok: true, run: updated, message: `已顺延 Run #${run.id} 观察窗 ${hours} 小时` };
    }

    // decision === 'kept'
    this.freezeObservationCounts(run);
    if (run.worktreeDir) {
      removeEvolutionWorktree(this.opts.rootDir, run.worktreeDir, run.worktreeBranch || undefined);
    }
    const updated = this.opts.evolutionStore.updateRun(run.id, {
      verdict: 'kept',
      verdictEvidence: input.evidence,
    })!;
    this.opts.evolutionStore.updateGoal(run.goalId, {
      status: 'completed',
      progressNote: `Run #${run.id} 验收固化：${input.evidence.slice(0, 400)}`,
    });
    this.emitStatus();
    return { ok: true, run: updated, message: `Run #${run.id} 已验收固化 (kept)` };
  }
}
