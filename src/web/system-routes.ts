import { handleRoutingRoutes, saveRoutingConfig } from './routing-routes.ts';
import { defaultPolicy, isAgy, sceneConfig } from '../runtime/routing-config.ts';
import { ExternalSuggestionsClosed } from '../evolution/store.ts';
import { resolveRequestTrust } from './mcp-context.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  normalizeBrainEngineId,
  normalizeEffort,
  saveConfig,
  type CompanionConfig,
} from '../config.ts';
import {
  loadIdentityAnchor,
  updateIdentityAnchor,
} from '../evolution/identity-anchor.ts';
import type { EvolutionRunner } from '../evolution/runner.ts';
import type {
  EvolutionGoalKind,
  EvolutionGoalStatus,
  EvolutionRunMode,
  EvolutionObservationProfile,
  EvolutionStore,
} from '../evolution/store.ts';
import { getDirtyFiles, getGitCurrentBranch, getGitHead, runGit } from '../evolution/worktree.ts';
import type { ExtensionRegistry } from '../extensions/registry.ts';
import type { BrainProfileConfig, TrustTier } from '../runtime/brain.ts';
import type { BrainManager } from '../runtime/brain-manager.ts';
import { fetchAgyModels, fetchAgyUsage } from '../runtime/drivers/agy-brain.ts';
import type { EvalStore } from '../runtime/eval-store.ts';
import type { AttentionScheduler } from '../scheduler/attention.ts';

export interface SystemRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  brainManager: BrainManager;
  evalStore: EvalStore;
  extensionRegistry: ExtensionRegistry;
  evolutionStore: EvolutionStore;
  evolutionRunner: EvolutionRunner;
  scheduler?: AttentionScheduler;
  onHotReload: (target: 'all' | 'extensions' | 'prompt') => Promise<void>;
  onEvolutionChange?: () => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

function requireTrusted(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: SystemRouteContext,
  actionName: string,
): boolean {
  const trust = resolveRequestTrust(req, ctx.scheduler);
  if (trust.trustTier !== 'trusted') {
    ctx.sendJson(res, 403, {
      error: `操作 ${actionName} 仅限受信任回合（控制台 / 号主纯私聊 / 后台演进）执行；当前外部群聊回合已拦截，请改用 evo_propose 登记提案。`,
    });
    return false;
  }
  return true;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

export async function handleSystemRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: SystemRouteContext,
): Promise<boolean> {
  const { pathname } = url;
  const handled =
    pathname.startsWith('/api/system') ||
    pathname.startsWith('/api/evolution') ||
    pathname.startsWith('/api/extensions') ||
    pathname.startsWith('/api/brain') ||
    pathname === '/api/identity-anchor';
  if (!handled) return false;
  if (await handleRoutingRoutes(req, res, url, ctx)) return true;

  // ---- Identity Anchor (owner-managed via WebUI, read-only for AI) ----
  if (req.method === 'GET' && pathname === '/api/identity-anchor') {
    ctx.sendJson(res, 200, { anchor: loadIdentityAnchor(ctx.rootDir) });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/identity-anchor') {
    const trust = resolveRequestTrust(req, ctx.scheduler);
    if (trust.actor !== 'webui') {
      ctx.sendJson(res, 403, { error: '最小身份锚点仅允许号主在 WebUI 控制台修改' });
      return true;
    }
    const body = await ctx.readJsonBody(req);
    const updated = updateIdentityAnchor(ctx.rootDir, {
      lockedRoleName: body.lockedRoleName !== undefined ? String(body.lockedRoleName) : undefined,
      ownerQQ: body.ownerQQ !== undefined ? String(body.ownerQQ) : undefined,
      accountOwnership: body.accountOwnership !== undefined ? String(body.accountOwnership) : undefined,
      ownerRelationSummary: body.ownerRelationSummary !== undefined ? String(body.ownerRelationSummary) : undefined,
      immutableBoundaries: Array.isArray(body.immutableBoundaries) ? body.immutableBoundaries.map(String) : undefined,
    });
    ctx.sendJson(res, 200, { ok: true, anchor: updated });
    return true;
  }

  // ---- Pluggable Brain Controls (grok / agy / native) ----
  if (req.method === 'GET' && pathname === '/api/brain/agy-catalog') {
    const cfg = ctx.getConfig();
    if (cfg.brain.agyEnabled === false) {
      ctx.sendJson(res, 200, { ok: false, message: 'agy 渠道已停用' });
      return true;
    }
    const refresh = url.searchParams.get('refresh') === 'true';
    const [models, usage] = await Promise.all([
      fetchAgyModels({ cli: cfg.brain.agyCli, refresh }),
      fetchAgyUsage({
        cli: cfg.brain.agyCli,
        model: '',
        min5hPct: 0, minWeeklyPct: 0,
        refresh,
      }),
    ]);
    ctx.sendJson(res, 200, { models, usage });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/brain/config') {
    if (!requireTrusted(req, res, ctx, 'brain_config')) return true;
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();

    const parseProfile = (raw: unknown, prev: BrainProfileConfig): BrainProfileConfig => {
      if (!raw || typeof raw !== 'object') return prev;
      const o = raw as Record<string, unknown>;
      return {
        engine: o.engine !== undefined ? normalizeBrainEngineId(o.engine, prev.engine) : prev.engine,
        providerId: o.providerId !== undefined ? String(o.providerId ?? '').trim().toLowerCase().slice(0, 64) : prev.providerId,
        model: o.model !== undefined ? String(o.model ?? '').trim().slice(0, 120) || prev.model : prev.model,
        reasoningEffort: o.reasoningEffort !== undefined ? normalizeEffort(o.reasoningEffort, prev.reasoningEffort) : prev.reasoningEffort,
      };
    };

    const nextFg = parseProfile(body.foreground, cfg.brain.foreground);
    if (body.foreground && nextFg.engine === 'native') {
      nextFg.providerId ||= cfg.llmProviders.providers[0]?.id ?? '';
      if (!cfg.llmProviders.providers.some(p => p.id === nextFg.providerId)) {
        ctx.sendJson(res, 400, { error: `未找到供应商「${nextFg.providerId}」` });
        return true;
      }
    }
    if (body.foreground && isAgy(nextFg.engine)) nextFg.providerId = '';
    const nextEvo = parseProfile(body.evolution, cfg.brain.evolution);
    let nextDelegate = cfg.brain.delegate;
    if (body.delegate === null) {
      nextDelegate = null;
    } else if (body.delegate && typeof body.delegate === 'object') {
      nextDelegate = parseProfile(
        body.delegate,
        cfg.brain.delegate ?? {
          engine: 'native',
          providerId: cfg.brain.foreground.providerId || cfg.llmProviders.providers[0]?.id || '',
          model: cfg.brain.foreground.model || '',
          reasoningEffort: 'medium',
        },
      );
    }
    let nextFallback = cfg.brain.fallback;
    if (body.fallback === null) {
      nextFallback = null;
    } else if (body.fallback && typeof body.fallback === 'object') {
      nextFallback = parseProfile(
        body.fallback,
        cfg.brain.fallback ?? {
          engine: 'native',
          providerId: cfg.brain.foreground.providerId || cfg.llmProviders.providers[0]?.id || '',
          model: cfg.brain.foreground.model || '',
          reasoningEffort: 'medium',
        },
      );
    }

    for (const [raw, profile] of [[body.evolution, nextEvo], [body.delegate, nextDelegate], [body.fallback, nextFallback]] as const) {
      if (!raw || !profile) continue;
      if (isAgy(profile.engine)) profile.providerId = '';
      if (profile.engine === 'native') profile.providerId ||= cfg.llmProviders.providers[0]?.id ?? '';
      if (profile.providerId && !cfg.llmProviders.providers.some(p => p.id === profile.providerId)) {
        ctx.sendJson(res, 400, { error: '未找到供应商「' + profile.providerId + '」' });
        return true;
      }
    }
    const before = ctx.brainManager.getStatus();
    const fgChanged =
      nextFg.engine !== cfg.brain.foreground.engine ||
      nextFg.providerId !== cfg.brain.foreground.providerId ||
      nextFg.model !== cfg.brain.foreground.model ||
      nextFg.reasoningEffort !== cfg.brain.foreground.reasoningEffort ||
      (body.foreground && nextFg.engine === 'native' &&
        (before.engine !== nextFg.engine || before.providerId !== nextFg.providerId ||
          before.model !== nextFg.model || before.reasoningEffort !== nextFg.reasoningEffort));
    if (fgChanged && (before.state === 'busy' || before.state === 'starting')) {
      ctx.sendJson(res, 409, { error: '前台主脑正在启动或生成中，请稍后再切换' });
      return true;
    }

    const nextCfg: CompanionConfig = {
      ...cfg,
      brain: {
        ...cfg.brain,
        foreground: nextFg,
        delegate: nextDelegate,
        evolution: nextEvo,
        fallback: nextFallback,
        ...(typeof body.grokCli === 'string' && body.grokCli.trim() ? { grokCli: body.grokCli.trim() } : {}),
        ...(typeof body.agyCli === 'string' && body.agyCli.trim() ? { agyCli: body.agyCli.trim() } : {}),
      },
      grok: {
        ...cfg.grok,
        ...(nextFg.engine === 'grok'
          ? { providerId: nextFg.providerId, model: nextFg.model, reasoningEffort: nextFg.reasoningEffort }
          : {}),
      },
    };
    const chain = cfg.brain.routes?.evolution;
    if (body.fallback !== undefined && chain) {
      const fallbacks = nextFallback
        ? [{profile:nextFallback,policy:chain.fallbacks[0]?.policy ?? {...defaultPolicy}}, ...chain.fallbacks.slice(1)]
        : [];
      nextCfg.brain.routes = {...cfg.brain.routes, evolution:{...chain,fallbacks}};
    }
    const runtimeStatus = await saveRoutingConfig(ctx, cfg, nextCfg, {
      change: !!fgChanged, resetSession: body.resetSession === true, carryover: body.carryover === true,
    });
    if (fgChanged) ctx.scheduler?.clearBackoff();
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, { ok: true, brain: nextCfg.brain, runtime: runtimeStatus });
    return true;
  }

  // ---- Dynamic Extensions (Organs) ----
  if (req.method === 'GET' && pathname === '/api/extensions') {
    ctx.sendJson(res, 200, { items: ctx.extensionRegistry.list() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/extensions/reload') {
    if (!requireTrusted(req, res, ctx, 'extensions_reload')) return true;
    await ctx.onHotReload('extensions');
    ctx.sendJson(res, 200, { ok: true, items: ctx.extensionRegistry.list() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/extensions/toggle') {
    if (!requireTrusted(req, res, ctx, 'extensions_toggle')) return true;
    const body = await ctx.readJsonBody(req);
    const id = String(body.id ?? '').trim();
    const enabled = body.enabled === true;
    const item = ctx.extensionRegistry.setEnabled(id, enabled);
    await ctx.onHotReload('extensions');
    ctx.sendJson(res, 200, { ok: true, item, items: ctx.extensionRegistry.list() });
    return true;
  }

  // ---- System Introspection / Telemetry / Verify / Reload / Deploy / Rollback ----
  if (req.method === 'GET' && pathname === '/api/system/introspect') {
    const cfg = ctx.getConfig();
    const { trustTier, sourceScope, actor } = resolveRequestTrust(req, ctx.scheduler);
    const external = trustTier === 'external';
    if (external && !sourceScope) {
      ctx.sendJson(res, 403, { error: '缺少来源' });
      return true;
    }
    const runtime = {
      actor,
      foreground: ctx.brainManager.engine,
      delegate: cfg.brain.delegate?.model ? cfg.brain.delegate.engine : cfg.brain.foreground.engine,
      localWork: actor === 'foreground' ? 'self_delegate' : actor === 'delegate' ? 'worker' : actor,
      reportDefect: 'evo_propose',
      uptimeSec: Math.floor(process.uptime()),
      processRssBytes: process.memoryUsage.rss(),
      recording: cfg.eval.enabled,
      ...ctx.evalStore.runtimeStats(external ? sourceScope : undefined),
    };
    // Keep private configuration, paths, error bodies and account identity out of external context.
    if (external) {
      ctx.sendJson(res, 200, { runtime });
      return true;
    }
    const recentCommitsRes = runGit(ctx.rootDir, ['log', '-n', '10', '--oneline']);
    const route = sceneConfig(cfg, isAgy(cfg.brain.evolution.engine) ? 'evolution' : 'foreground');
    const agyUsage = cfg.brain.agyEnabled !== false && isAgy(route.resolved.engine)
      ? await fetchAgyUsage({
          cli: cfg.brain.agyCli, model: route.resolved.model,
          min5hPct: route.policy.reserve5hPct, minWeeklyPct: route.policy.reserveWeeklyPct,
        }) : null;

    ctx.sendJson(res, 200, {
      runtime,
      supervised: process.env.QQ_COMPANION_SUPERVISED === '1',
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      git: {
        branch: getGitCurrentBranch(ctx.rootDir),
        head: getGitHead(ctx.rootDir),
        shortHead: getGitHead(ctx.rootDir, true),
        dirtyFiles: getDirtyFiles(ctx.rootDir),
        recentCommits: recentCommitsRes.ok ? recentCommitsRes.stdout.split(/\r?\n/).filter(Boolean) : [],
      },
      brains: {
        foreground: ctx.brainManager.getStatus(),
        delegateConfig: cfg.brain.delegate,
        evolutionConfig: cfg.brain.evolution,
        fallbackConfig: cfg.brain.fallback,
        agyUsage,
      },
      identityAnchor: loadIdentityAnchor(ctx.rootDir),
      extensions: ctx.extensionRegistry.list().map((e) => ({
        id: e.id,
        name: e.name,
        enabled: e.enabled,
        trust: e.trust,
        hasSkill: e.hasSkill,
        hasMcp: e.hasMcp,
        error: e.error,
      })),
      evolution: ctx.evolutionRunner.getStatus(),
      recentErrorTurns: ctx.evalStore.listTurns({ flag: 'tool_failed', limit: 5 }).items.map((t) => ({
        id: t.id,
        trigger: t.trigger,
        model: t.model,
        gitCommit: t.gitCommit,
        toolCallCount: t.toolCallCount,
        toolFailCount: t.toolFailCount,
        errorText: t.errorText,
      })),
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/system/eval-query') {
    if (!requireTrusted(req, res, ctx, 'sys_eval_query')) return true;
    const excludeRaw = url.searchParams.get('excludeTriggers') || 'decision-gate';
    const result = ctx.evalStore.listTurns({
      afterId: url.searchParams.get('afterId') ? Number(url.searchParams.get('afterId')) : undefined,
      trigger: url.searchParams.get('trigger') || undefined,
      brainEngine: url.searchParams.get('brainEngine') || undefined,
      gitCommit: url.searchParams.get('gitCommit') || undefined,
      sourceScope: url.searchParams.get('sourceScope') || undefined,
      roleHash: url.searchParams.get('roleHash') || undefined,
      flag: url.searchParams.get('flag') || undefined,
      reviewTag: url.searchParams.get('reviewTag') || undefined,
      excludeTriggers: excludeRaw ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
      q: url.searchParams.get('q') || undefined,
      limit: Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20)),
      offset: Math.max(0, Number(url.searchParams.get('offset')) || 0),
    });
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/system/verify') {
    if (!requireTrusted(req, res, ctx, 'sys_verify')) return true;
    const body = await ctx.readJsonBody(req);
    const result = await ctx.evolutionRunner.verifyRun({
      runId: body.runId ? Number(body.runId) : undefined,
      targetDir: typeof body.targetDir === 'string' ? body.targetDir : undefined,
      runDryBoot: body.runDryBoot !== false,
    });
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/system/reload') {
    if (!requireTrusted(req, res, ctx, 'sys_reload')) return true;
    const body = await ctx.readJsonBody(req);
    const target = (body.target === 'extensions' || body.target === 'prompt' ? body.target : 'all') as 'all' | 'extensions' | 'prompt';
    if (body.runId === undefined && resolveRequestTrust(req, ctx.scheduler).actor === 'evolution') {
      ctx.sendJson(res, 400, { error: '成长热重载需要 runId' });
      return true;
    }
    if (body.runId !== undefined) {
      const runId = Number(body.runId);
      if (!Number.isSafeInteger(runId) || ctx.evolutionStore.getRun(runId)?.mode !== 'hot_reload' || ctx.evolutionStore.getRun(runId)?.verdict !== 'in_progress') {
        ctx.sendJson(res, 400, { error: '无效热重载实验' });
        return true;
      }
      const verify = await ctx.evolutionRunner.verifyRun({ runId, runDryBoot: true });
      if (!verify.ok) {
        ctx.sendJson(res, 409, { error: verify.summary, verify });
        return true;
      }
    }
    await ctx.onHotReload(target);
    let run = null;
    if (body.runId && Number.isInteger(Number(body.runId))) {
      run = await ctx.evolutionRunner.markHotReloadObserving(Number(body.runId));
    }
    ctx.sendJson(res, 200, { ok: true, target, run, extensions: ctx.extensionRegistry.list().length });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/system/deploy') {
    if (!requireTrusted(req, res, ctx, 'sys_deploy')) return true;
    const body = await ctx.readJsonBody(req);
    const runId = Number(body.runId);
    const commitMessage = String(body.commitMessage ?? '').trim();
    if (!Number.isInteger(runId) || runId <= 0 || !commitMessage) {
      ctx.sendJson(res, 400, { error: '必须提供有效的 runId 与 commitMessage' });
      return true;
    }
    const result = await ctx.evolutionRunner.deployWorktreeRun({ runId, commitMessage });
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/system/rollback') {
    if (!requireTrusted(req, res, ctx, 'sys_rollback')) return true;
    const body = await ctx.readJsonBody(req);
    const runId = Number(body.runId);
    if (!Number.isInteger(runId) || runId <= 0) {
      ctx.sendJson(res, 400, { error: '无效的 runId' });
      return true;
    }
    const result = await ctx.evolutionRunner.rollbackRun({
      runId,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/system/git-diff') {
    const sha = String(url.searchParams.get('commit') ?? '').trim();
    if (!/^[a-f0-9]{6,40}$/i.test(sha)) {
      ctx.sendJson(res, 400, { error: '无效的 commit SHA' });
      return true;
    }
    const resGit = runGit(ctx.rootDir, ['show', '--stat', '--patch', sha]);
    ctx.sendJson(res, 200, { ok: resGit.ok, diff: resGit.stdout.slice(0, 60_000), error: resGit.stderr });
    return true;
  }

  // ---- Evolution Ledger & Loop Controls ----
  if (req.method === 'GET' && pathname === '/api/evolution/state') {
    const statusParam = (url.searchParams.get('status') || 'all') as EvolutionGoalStatus | 'all' | 'open';
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    if (url.searchParams.has('brief')) {
      const { sourceScope, trustTier } = resolveRequestTrust(req, ctx.scheduler);
      const goals = ctx.evolutionStore.listGoals({ status: statusParam, limit,
        sourceScope: trustTier === 'trusted' ? undefined : sourceScope });
      const runs = ctx.evolutionStore.listRuns({ verdict: 'all', limit });
      ctx.sendJson(res, 200, {
        goals: goals.map(({ id, title, status, nextStep, priority, ideaOrigin, hypothesis, assessment, evidence, sourceScope }) =>
          ({ id, title, status, priority, ideaOrigin, sourceScope, nextStep: nextStep.slice(0, 160),
            ...(status === 'proposed' ? { hypothesis: hypothesis.slice(0, 500), assessment, evidence } : {}) })),
        runs: runs.filter(r => goals.some(g => g.id === r.goalId))
          .map((run) => {
            return {
              id: run.id, goalId: run.goalId, mode: run.mode, verdict: run.verdict,
              observationProfile: run.observationProfile,
              observedSamples: ctx.evolutionRunner.getObservationSampleCount(run),
              replayPassed: ctx.evolutionRunner.replayStatus(run.id),
            };
          }),
      });
      return true;
    }
    if (!requireTrusted(req, res, ctx, 'evolution_details')) return true;
    ctx.sendJson(res, 200, {
      status: ctx.evolutionRunner.getStatus(),
      activeTurn: ctx.evolutionRunner.getActiveTurn(),
      ...(resolveRequestTrust(req, ctx.scheduler).actor === 'webui' && {
        requireExternalApproval: ctx.evolutionStore.requireExternalApproval,
        approvals: ctx.evolutionStore.listGoals({ status: 'pending_approval', limit: 100 }),
      }),
      goals: ctx.evolutionStore.listGoals({ status: statusParam, limit }),
      runs: ctx.evolutionStore.listRuns({ verdict: 'all', limit }).map((run) => ({
        ...run,
        candidateId: ctx.evolutionStore.getGoal(run.goalId)?.candidateId,
        replayPassed: ctx.evolutionRunner.replayStatus(run.id),
        regressions: ctx.evolutionRunner.getObservationSampleCount(run, true),
        observationHashes: ctx.evolutionRunner.getObservationHashes(run),
        observedSamples: ctx.evolutionRunner.getObservationSampleCount(run),
        replays: ctx.evolutionStore.listReplays(run.id),
      })),
      extensions: ctx.extensionRegistry.list(),
      identityAnchor: loadIdentityAnchor(ctx.rootDir),
    });
    return true;
  }

  if (req.method === 'POST' && (pathname === '/api/evolution/approval-policy' || pathname === '/api/evolution/approvals')) {
    if (resolveRequestTrust(req, ctx.scheduler).actor !== 'webui') {
      ctx.sendJson(res, 403, { error: '外部建议审核仅供号主在控制台操作' });
      return true;
    }
    const body = await ctx.readJsonBody(req);
    if (pathname === '/api/evolution/approval-policy') {
      if (typeof body.enabled !== 'boolean') {
        ctx.sendJson(res, 400, { error: '请指定是否接收外部成长建议' });
        return true;
      }
      ctx.evolutionStore.requireExternalApproval = body.enabled;
      ctx.onEvolutionChange?.();
      ctx.sendJson(res, 200, { ok: true, requireExternalApproval: body.enabled });
      return true;
    }
    const { id, decision } = body;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
        (decision !== 'approve' && decision !== 'defer' && decision !== 'reject')) {
      ctx.sendJson(res, 400, { error: '请指定待审建议编号和批准、暂缓或拒绝决定' });
      return true;
    }
    const goal = ctx.evolutionStore.decideApproval(id, decision);
    if (!goal) {
      ctx.sendJson(res, 409, { error: '建议未提交审核或已处理，请刷新列表' });
      return true;
    }
    if (goal.status === 'queued') ctx.evolutionRunner.wakeForNewGoal(goal);
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, { ok: true, goal });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/config') {
    if (!requireTrusted(req, res, ctx, 'evolution_config')) return true;
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const prev = cfg.evolution;
    const nextEvo = {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : prev.enabled,
      reserve5hPct: clampInt(body.reserve5hPct, prev.reserve5hPct, 0, 100),
      reserveWeeklyPct: clampInt(body.reserveWeeklyPct, prev.reserveWeeklyPct, 0, 100),
      idleIntervalMin: clampInt(body.idleIntervalMin, prev.idleIntervalMin, 5, 1_440),
      maxContinuousSteps: clampInt(body.maxContinuousSteps, prev.maxContinuousSteps, 1, 20),
      observationTurns: clampInt(body.observationTurns, prev.observationTurns, 1, 100),
      autoTriggerOnErrors: clampInt(body.autoTriggerOnErrors, prev.autoTriggerOnErrors, 0, 50),
      allowCuriosityProactive: typeof body.allowCuriosityProactive === 'boolean' ? body.allowCuriosityProactive : prev.allowCuriosityProactive,
      timeoutMs: clampInt(body.timeoutMs, prev.timeoutMs, 60_000, 3_600_000),
    };
    const nextCfg = structuredClone(cfg);
    nextCfg.evolution = nextEvo;
    const policy = nextCfg.brain.routes?.evolution?.policy;
    if (policy) Object.assign(policy, { reserve5hPct: nextEvo.reserve5hPct, reserveWeeklyPct: nextEvo.reserveWeeklyPct });
    saveConfig(ctx.rootDir, nextCfg);
    ctx.setConfig(nextCfg);
    ctx.evolutionRunner.emitStatus();
    ctx.sendJson(res, 200, { ok: true, evolution: nextEvo, status: ctx.evolutionRunner.getStatus() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/goals') {
    // Open to ALL trust tiers — external turns are automatically stamped trustOrigin='external'
    const trust = resolveRequestTrust(req, ctx.scheduler);
    const body = await ctx.readJsonBody(req);
    if (trust.trustTier === 'external' && !trust.sourceScope) {
      ctx.sendJson(res, 403, { error: '缺少来源' });
      return true;
    }
    const evidence = typeof body.evidence === 'string' ? body.evidence.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const proposalId = Number(body.proposalId ?? 0);
    // The former schema had no neutral ID or decision. Some clients filled both on new self reports.
    const legacyReport = body.ideaOrigin === 'self' && title && body.decision === 'adopt';
    if (legacyReport && Number.isSafeInteger(proposalId) && proposalId > 0) {
      const referenced = ctx.evolutionStore.getGoal(proposalId);
      if (referenced?.ideaOrigin === 'suggestion' && referenced.title === title &&
          (trust.trustTier === 'trusted' || referenced.sourceScope === trust.sourceScope && !referenced.candidateId)) {
        ctx.sendJson(res, 400, { error: '已有建议请用 suggestion 和原编号复核，独立发现请用 decision=create、proposalId=0。' });
        return true;
      }
    }
    const decision = legacyReport ? 'create' : body.decision ?? (proposalId === 0 ? 'create' : undefined);
    if (decision !== 'create') {
      if (body.ideaOrigin === 'self' || !Number.isSafeInteger(proposalId) || proposalId < 1 ||
          (decision !== 'adopt' && decision !== 'defer' && decision !== 'dismiss')) {
        ctx.sendJson(res, 400, { error: '新建用 decision=create、proposalId=0。复核用 suggestion、已有建议编号和 adopt/defer/dismiss。' });
        return true;
      }
      const proposal = ctx.evolutionStore.getGoal(proposalId);
      if (!proposal || (trust.trustTier === 'external' && (proposal.sourceScope !== trust.sourceScope || proposal.candidateId))) {
        ctx.sendJson(res, 404, { error: '找不到建议。复核请从 evo_list(status=proposed) 取编号，新建用 decision=create、proposalId=0。' });
        return true;
      }
      try {
        const goal = ctx.evolutionStore.decideSuggestion(proposal.id, decision,
          typeof body.assessment === 'string' ? body.assessment : '', evidence);
        if (goal.status === 'queued') ctx.evolutionRunner.wakeForNewGoal(goal);
        ctx.onEvolutionChange?.();
        ctx.sendJson(res, 200, { ok: true, goal, startedNow: false });
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    const hasCandidateId = body.candidateId !== undefined && body.candidateId !== null && String(body.candidateId).trim() !== '';
    const candidateId = hasCandidateId ? Number(body.candidateId) : undefined;
    if (candidateId !== undefined && (!['webui', 'free_solo'].includes(trust.actor) || trust.trustTier !== 'trusted' || !Number.isSafeInteger(candidateId) || candidateId <= 0)) {
      ctx.sendJson(res, 403, { error: '只有受信任回合可以关联已采纳的生活候选' });
      return true;
    }
    let candidate;
    try {
      candidate = candidateId === undefined ? undefined : ctx.evolutionRunner.getAdoptedCandidate(candidateId);
    } catch (error) {
      ctx.sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
    // A person's suggestion remains a lead even in an owner chat. Direct console assignments are explicit.
    const ideaOrigin = body.ideaOrigin === 'suggestion' ? 'suggestion'
      : body.ideaOrigin === 'self' ? 'self'
      : trust.actor === 'webui' ? 'assigned'
      : candidate ? 'self' : 'suggestion';
    if (ideaOrigin === 'self' && !evidence && !candidate) {
      ctx.sendJson(res, 400, { error: '请说明自主分析的依据，尚未核实可记为 suggestion' });
      return true;
    }
    const reflectionId = Number(req.headers['x-reflection-eval'] || 0);
    const reflected = reflectionId ? ctx.evalStore.getTurn(reflectionId) : null;
    if (reflectionId && (!reflected || reflected.sourceScope !== trust.sourceScope || reflected.trustTier !== trust.trustTier)) {
      ctx.sendJson(res, 403, { error: '复盘来源不匹配' });
      return true;
    }
    const sourceTurnId = candidate?.sourceEvalId ? ctx.evalStore.getTurn(candidate.sourceEvalId)?.turnId
      : reflected?.turnId ?? (trust.actor === 'foreground' ? ctx.brainManager.getActiveTurn?.()?.turnId : undefined);
    let sourceTaskId = trust.parentTaskId;
    if (reflected?.trigger === 'delegate') {
      try {
        const event = JSON.parse(reflected.promptPreview);
        if (event.event === 'delegate.result' && Number.isSafeInteger(event.id)) sourceTaskId = event.id;
      } catch { /* preview may be truncated */ }
    }
    let goal;
    try {
      goal = ctx.evolutionStore.createGoal({
        ideaOrigin,
        originalMotive: candidate?.detail || candidate?.title,
        sourceActor: reflected ? 'reflection' : trust.actor,
        sourceTurnId,
        sourceTaskId,
        evidence: evidence || (candidate ? candidate.rationale || '自主采纳的兴趣 #' + candidate.id : ''),
        title,
        text: typeof body.text === 'string' ? body.text : '',
        kind: (body.kind as EvolutionGoalKind) || 'explore',
        trustOrigin: candidate?.trustOrigin ?? trust.trustTier,
        sourceScope: candidate?.sourceScope ?? trust.sourceScope,
        candidateId,
        priority: body.priority != null ? Number(body.priority) : undefined,
        hypothesis: typeof body.hypothesis === 'string' ? body.hypothesis : '',
        nextStep: typeof body.nextStep === 'string' ? body.nextStep : '',
      });
    } catch (err) {
      if (!(err instanceof ExternalSuggestionsClosed)) throw err;
      ctx.sendJson(res, 403, { error: err.message });
      return true;
    }
    let startedNow = false;
    if (goal.status === 'queued' && !candidate && body.runNow === true && trust.actor === 'webui'
        && !ctx.evolutionRunner.getStatus().paused && !ctx.evolutionRunner.getStatus().running) {
      startedNow = true;
      void ctx.evolutionRunner.runNow(`直派任务：${goal.title}`, true);
    } else if (!candidate && goal.status === 'queued') {
      ctx.evolutionRunner.wakeForNewGoal(goal);
    }
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, { ok: true, goal, startedNow });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/goals/update') {
    if (!requireTrusted(req, res, ctx, 'evo_goal_update')) return true;
    const body = await ctx.readJsonBody(req);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      ctx.sendJson(res, 400, { error: '无效的 goal id' });
      return true;
    }
    const updated = ctx.evolutionStore.updateGoal(id, {
      status: body.status as EvolutionGoalStatus | undefined,
      priority: body.priority != null ? Number(body.priority) : undefined,
      hypothesis: typeof body.hypothesis === 'string' ? body.hypothesis : undefined,
      progressNote: typeof body.progressNote === 'string' ? body.progressNote : undefined,
      nextStep: typeof body.nextStep === 'string' ? body.nextStep : undefined,
    });
    if (!updated) {
      ctx.sendJson(res, 404, { error: `找不到 Goal #${id}` });
      return true;
    }
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, { ok: true, goal: updated });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/runs/begin') {
    if (!requireTrusted(req, res, ctx, 'evo_begin_run')) return true;
    const body = await ctx.readJsonBody(req);
    const result = ctx.evolutionRunner.beginRun({
      goalId: Number(body.goalId),
      mode: (body.mode === 'hot_reload' ? 'hot_reload' : 'worktree') as EvolutionRunMode,
      acceptanceCriteria: String(body.acceptanceCriteria ?? ''),
      observationMinTurns: body.observationMinTurns != null ? Number(body.observationMinTurns) : undefined,
      observationProfile: ['life', 'relationship', 'runtime'].includes(String(body.observationProfile))
        ? String(body.observationProfile) as EvolutionObservationProfile : undefined,
    });
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/checkpoint') {
    if (!requireTrusted(req, res, ctx, 'evo_checkpoint')) return true;
    const body = await ctx.readJsonBody(req);
    const hasGoalId = body.goalId !== undefined && body.goalId !== null && String(body.goalId).trim() !== '';
    let goal = null;
    if (hasGoalId) {
      const goalId = Number(body.goalId);
      goal = ctx.evolutionStore.updateGoal(goalId, {
        status: body.status as EvolutionGoalStatus | undefined,
        progressNote: typeof body.progressNote === 'string' ? body.progressNote : undefined,
        nextStep: typeof body.nextStep === 'string' ? body.nextStep : undefined,
      });
      if (!goal) {
        ctx.sendJson(res, 404, { error: `找不到 Goal #${goalId}` });
        return true;
      }
    }
    const pace = body.pace === 'continue' || body.pace === 'wait' || body.pace === 'idle' ? body.pace : null;
    const waitMinutes = body.waitMinutes != null ? Number(body.waitMinutes) : undefined;
    const paceReason =
      typeof body.paceReason === 'string' && body.paceReason.trim()
        ? body.paceReason.trim()
        : !hasGoalId && typeof body.progressNote === 'string' && body.progressNote.trim()
          ? body.progressNote.trim().slice(0, 200)
          : undefined;
    if (pace) {
      ctx.evolutionRunner.setNextPace({
        pace,
        waitMinutes,
        reason: paceReason,
      });
    } else if (!hasGoalId) {
      ctx.sendJson(res, 400, { error: '省略 goalId 时请至少提供 pace（continue / wait / idle）' });
      return true;
    }
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, { ok: true, goal, ...(pace ? { pace } : {}) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/runs/review') {
    if (!requireTrusted(req, res, ctx, 'evo_review')) return true;
    const body = await ctx.readJsonBody(req);
    const decision = body.decision;
    if (decision !== 'kept' && decision !== 'extend_window' && decision !== 'revert') {
      ctx.sendJson(res, 400, { error: 'decision 仅支持 kept / extend_window / revert' });
      return true;
    }
    const result = await ctx.evolutionRunner.reviewRun({
      runId: Number(body.runId),
      decision,
      evidence: String(body.evidence ?? ''),
      regression: String(body.regression || ''),
      extendHours: body.extendHours != null ? Number(body.extendHours) : undefined,
    });
    ctx.onEvolutionChange?.();
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/run') {
    if (!requireTrusted(req, res, ctx, 'evolution_run')) return true;
    const body = await ctx.readJsonBody(req);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '控制台手动触发自主演进';
    void ctx.evolutionRunner.runNow(reason, body.ignoreQuota !== false);
    ctx.sendJson(res, 202, { ok: true, started: true, status: ctx.evolutionRunner.getStatus() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/pause') {
    if (!requireTrusted(req, res, ctx, 'evolution_pause')) return true;
    const body = await ctx.readJsonBody(req);
    ctx.evolutionRunner.setPaused(body.paused !== false);
    ctx.sendJson(res, 200, { ok: true, status: ctx.evolutionRunner.getStatus() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/evolution/cancel') {
    if (!requireTrusted(req, res, ctx, 'evolution_cancel')) return true;
    const canceled = await ctx.evolutionRunner.cancel();
    ctx.sendJson(res, 200, { ok: true, canceled, status: ctx.evolutionRunner.getStatus() });
    return true;
  }

  return false;
}
