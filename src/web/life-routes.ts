import { checkKnownSecretLeak } from '../runtime/outbound-guard.ts';
import { resolveRequestTrust } from './mcp-context.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MemoryStore } from '../memory/store.ts';
import { reviewSelf } from '../life/memory-review.ts';
import path from 'node:path';
import {
  normalizeFreeSolo,
  HHMM_RE,
  normalizeBrainEngineId,
  normalizeOptionalEffort,
  saveConfig,
  type AutonomyConfig,
  type CompanionConfig,
  type LifeRoutineScheduleConfig,
  type MemoryConsolidateRoutineConfig,
} from '../config.ts';
import { isRoutineDueToday, resolveConsolidateQQScopes } from '../life/memory-consolidate.ts';
import type { LifeRunner } from '../life/runner.ts';
import {
  formatLocalDateKey,
  listWorkspaceFiles,
  normalizeTargetKey,
  readWorkspaceFile,
  type DelegateTaskRow,
  type IntentStatus,
  type LifeActor,
  type LifeStore,
} from '../life/store.ts';
import type { QQChannel } from '../qq/channel.ts';
import type { QQMediaService } from '../qq/media-service.ts';
import type { EvalStore } from '../runtime/eval-store.ts';
import type { AttentionScheduler } from '../scheduler/attention.ts';

export interface LifeRouteContext {
  getSecrets?: () => readonly string[];
  getForegroundTurnId?: () => string;
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  evalStore?: EvalStore;
  memoryStore?: MemoryStore;
  lifeStore?: LifeStore;
  lifeRunner?: LifeRunner;
  qqChannel?: QQChannel;
  mediaService?: QQMediaService;
  scheduler?: AttentionScheduler;
  onLifeChange?: () => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

function parseRoutineSchedule(
  raw: unknown,
  prev: LifeRoutineScheduleConfig,
  validProviderIds: Set<string>,
  label: string,
): LifeRoutineScheduleConfig {
  if (!raw || typeof raw !== 'object') return prev;
  const obj = raw as Record<string, unknown>;
  const time = obj.time !== undefined ? String(obj.time ?? '').trim() : prev.time;
  if (!HHMM_RE.test(time)) throw new Error(`${label}触发时间格式无效（需为 HH:MM）`);
  const providerId = obj.providerId !== undefined ? String(obj.providerId ?? '').trim().toLowerCase().slice(0, 64) : prev.providerId;
  if (providerId && !validProviderIds.has(providerId)) {
    throw new Error(`${label}所选供应商不存在：${providerId}`);
  }
  const model = obj.model !== undefined ? String(obj.model ?? '').trim().slice(0, 120) : prev.model;
  const reasoningEffort = obj.reasoningEffort !== undefined ? normalizeOptionalEffort(obj.reasoningEffort) : prev.reasoningEffort;
  return {
    ...(providerId === prev.providerId && model === prev.model && prev.engine ? {engine:prev.engine} : {}),
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : prev.enabled,
    time,
    providerId,
    model,
    reasoningEffort,
  };
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function normalizeGroupIds(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；\r\n]+/)
      : [];
  const out: string[] = [];
  for (const item of items) {
    const clean = String(item ?? '').trim().replace(/^group:/i, '');
    if (!clean) continue;
    if (!/^[1-9]\d{4,19}$/.test(clean)) throw new Error(`无效的群号：${item}`);
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function listKnownGroups(qqChannel?: QQChannel): Array<{ id: string; key: string; name: string; lastMessageAgo?: string }> {
  if (!qqChannel) return [];
  const raw = qqChannel.listConversations({ kind: 'group', onlyUnread: false, limit: 200 });
  const convs = Array.isArray(raw.conversations) ? (raw.conversations as Array<Record<string, unknown>>) : [];
  return convs.map((c) => {
    const key = String(c.key ?? '');
    return {
      id: key.replace(/^group:/, ''),
      key,
      name: String(c.name ?? key),
      ...(typeof c.lastMessageAgo === 'string' && c.lastMessageAgo ? { lastMessageAgo: c.lastMessageAgo } : {}),
    };
  });
}

export function buildLifeStatusSnapshot(deps: {
  getConfig: () => CompanionConfig;
  lifeStore?: LifeStore;
  lifeRunner?: LifeRunner;
  qqChannel?: QQChannel;
}): Record<string, unknown> | null {
  if (!deps.lifeStore) return null;
  const cfg = deps.getConfig();
  const memCfg = cfg.autonomy.routines.memory_consolidate;
  const runnerStatus = deps.lifeRunner?.getStatus() ?? null;
  return {
    freeSolo: cfg.autonomy.freeSolo,
    memoryRoutine: {
      id: 'memory_consolidate',
      label: '夜间爬楼与记忆整理',
      enabled: memCfg.enabled,
      time: memCfg.time,
      providerId: memCfg.providerId,
      model: memCfg.model,
      reasoningEffort: memCfg.reasoningEffort,
      useGroupWhitelist: memCfg.useGroupWhitelist,
      groups: memCfg.groups,
      state: deps.lifeStore.getRoutineState('memory_consolidate'),
      trackedScopeCount: deps.lifeStore.listMemoryScopeCursors().length,
    },
    running: Boolean(runnerStatus?.runningRoutine),
    runner: runnerStatus,
    state: deps.lifeStore.getState(),
    counts: deps.lifeStore.getCounts(),
    candidateRevision: deps.lifeStore.getCandidateRevision(),
    ownerQQ: cfg.qq.ownerQQ || '',
    proactiveMode: cfg.autonomy.proactiveMode,
    proactiveAllowPrivate: cfg.autonomy.proactiveAllowPrivate,
    proactiveAllowGroups: cfg.autonomy.proactiveAllowGroups,
    knownGroups: listKnownGroups(deps.qqChannel),
  };
}

export async function handleLifeRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: LifeRouteContext,
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith('/api/life')) return false;

  if (!ctx.lifeStore) {
    ctx.sendJson(res, 503, { error: '生活账本未初始化' });
    return true;
  }

  const { actor, trustTier, sourceScope: source, parentTaskId, replyTarget } = resolveRequestTrust(req, ctx.scheduler);
  const external = trustTier === 'external';
  if (external && !['/api/life/state', '/api/life/intents', '/api/life/intents/update', '/api/life/thoughts',
    '/api/life/thoughts/resolve', '/api/life/drawings', '/api/life/delegates', '/api/life/delegates/cancel'].includes(pathname)) {
    ctx.sendJson(res, 403, { error: '当前场合不可访问私人生活' });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/life/memory-review' && ctx.memoryStore) {
    const body = await ctx.readJsonBody(req);
    try {
      const result = reviewSelf(ctx.memoryStore, body.apply === true ? {
        revision: String(body.revision), lines: Array.isArray(body.lines) ? body.lines.map(Number) : [],
      } : undefined);
      ctx.sendJson(res, 200, result);
    } catch (e) { ctx.sendJson(res, 409, { error: String(e) }); }
    return true;
  }
  const background = !['foreground', 'webui'].includes(actor);
  const scoped = actor !== 'webui' && (background || external);
  const currentAccount = (task: DelegateTaskRow) => actor === 'webui' || !task.drawing ||
    ((!task.drawing.account || ctx.qqChannel?.getStatus().account === task.drawing.account) &&
      (!/^(private|group):/.test(source) || (task.sourceScope === source && task.trustOrigin === trustTier)));
  const canAccess = (task: DelegateTaskRow | null) => task && currentAccount(task) && (!scoped ||
    (task.replyTarget === replyTarget && task.trustOrigin === trustTier && task.sourceScope === source));
  if (external && !source) {
    ctx.sendJson(res, 403, { error: '缺少来源' });
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/life/timeline') {
    ctx.sendJson(res, 200, { items: ctx.lifeStore.timeline() });
    return true;
  }
  if (req.method === 'POST' && ['/api/life/solo/run', '/api/life/solo/cancel', '/api/life/solo/next'].includes(pathname) && ctx.lifeRunner) {
    if (pathname.endsWith('/next') && actor === 'free_solo') {
      const body = await ctx.readJsonBody(req);
      try {
        ctx.sendJson(res, 200, ctx.lifeRunner.planNextSolo(Date.parse(String(body.dueAt)), String(body.reason || '')));
      } catch (e) { ctx.sendJson(res, 400, { error: String(e) }); }
      return true;
    }
    if (actor !== 'webui') { ctx.sendJson(res, 403, { error: '仅可在控制台手动操作' }); return true; }
    const ok = pathname.endsWith('/run') ? ctx.lifeRunner.startFreeSolo()
      : pathname.endsWith('/cancel') && ctx.lifeRunner.getStatus().routineKind === 'free_solo' && await ctx.lifeRunner.cancelRoutine();
    ctx.sendJson(res, ok ? 200 : 409, ok ? { ok } : { error: '当前忙碌、有到期任务或没有正在独处的会话' });
    return true;
  }

  const workspaceDir = path.join(ctx.rootDir, 'state', 'workspace');

  if (req.method === 'GET' && pathname === '/api/life/status') {
    ctx.sendJson(
      res,
      200,
      buildLifeStatusSnapshot({
        getConfig: ctx.getConfig,
        lifeStore: ctx.lifeStore,
        lifeRunner: ctx.lifeRunner,
        qqChannel: ctx.qqChannel,
      }),
    );
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/config') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const prev = cfg.autonomy;

    const proactiveMode = body.proactiveMode === undefined ? prev.proactiveMode : body.proactiveMode;
    if (proactiveMode !== 'rules' && proactiveMode !== 'autonomous') {
      ctx.sendJson(res, 400, { error: '请选择自主联系或使用原有联系规则' });
      return true;
    }
    let proactiveAllowGroups = prev.proactiveAllowGroups;
    if (body.proactiveAllowGroups !== undefined) {
      try {
        proactiveAllowGroups = normalizeGroupIds(body.proactiveAllowGroups);
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    let nextMem: MemoryConsolidateRoutineConfig = prev.routines.memory_consolidate;
    if (body.routines && typeof body.routines === 'object') {
      const rObj = body.routines as Record<string, unknown>;
      const validProviderIds = new Set(cfg.llmProviders.providers.map((p) => p.id));
      try {
        const rawMem = rObj.memory_consolidate && typeof rObj.memory_consolidate === 'object'
          ? (rObj.memory_consolidate as Record<string, unknown>)
          : undefined;
        const baseMem = parseRoutineSchedule(rawMem, nextMem, validProviderIds, '记忆整理任务');
        nextMem = {
          ...baseMem,
          useGroupWhitelist: typeof rawMem?.useGroupWhitelist === 'boolean' ? rawMem.useGroupWhitelist : nextMem.useGroupWhitelist,
          groups: rawMem?.groups !== undefined ? normalizeGroupIds(rawMem.groups) : nextMem.groups,
        };
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    const nextAutonomy: AutonomyConfig = {
      freeSolo: normalizeFreeSolo(body.freeSolo, prev.freeSolo),
      proactiveMode,
      proactiveAllowPrivate: typeof body.proactiveAllowPrivate === 'boolean' ? body.proactiveAllowPrivate : prev.proactiveAllowPrivate,
      proactiveAllowGroups,
      proactiveCooldownMin: clampInt(body.proactiveCooldownMin, prev.proactiveCooldownMin, 5, 1_440),
      maxDailyProactivePerKey: clampInt(body.maxDailyProactivePerKey, prev.maxDailyProactivePerKey, 1, 20),
      requireReplyBeforeFollowup: typeof body.requireReplyBeforeFollowup === 'boolean' ? body.requireReplyBeforeFollowup : prev.requireReplyBeforeFollowup,
      defaultThoughtTtlHours: clampInt(body.defaultThoughtTtlHours, prev.defaultThoughtTtlHours, 1, 168),
      routines: { memory_consolidate: nextMem },
    };

    const nowMs = Date.now();
    const prevMem = prev.routines.memory_consolidate;
    if (nextMem.enabled && isRoutineDueToday(nextMem, '', nowMs) && (!prevMem.enabled || nextMem.time !== prevMem.time)) {
      ctx.lifeStore.markRoutineAutoDate('memory_consolidate', formatLocalDateKey(nowMs));
    }

    const nextCfg: CompanionConfig = { ...cfg, autonomy: nextAutonomy };
    const addedGroup = nextMem.groups.some((g) => !prevMem.groups.includes(g));
    if (
      (!prevMem.enabled && nextMem.enabled) ||
      (nextMem.enabled && prevMem.useGroupWhitelist && !nextMem.useGroupWhitelist) ||
      (nextMem.enabled && addedGroup)
    ) {
      const nowSec = Math.floor(nowMs / 1000);
      for (const key of resolveConsolidateQQScopes(nextCfg, ctx.qqChannel)) {
        ctx.lifeStore.seedMemoryScopeCursorIfMissing(key, nowSec, nowMs);
      }
      if (ctx.evalStore) {
        ctx.lifeStore.seedRoutineCursorIfZero('memory_consolidate', ctx.evalStore.getMaxTurnId(), nowMs);
      }
    }

    saveConfig(ctx.rootDir, nextCfg);
    ctx.setConfig(nextCfg);
    const solo = ctx.lifeStore.getSolo();
    if (!solo.planned && !solo.failures && (prev.freeSolo.minIntervalMin !== nextAutonomy.freeSolo.minIntervalMin ||
      prev.freeSolo.maxIntervalMin !== nextAutonomy.freeSolo.maxIntervalMin)) ctx.lifeRunner?.resetNaturalWake();
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, {
      ok: true,
      autonomy: nextAutonomy,
      life: buildLifeStatusSnapshot({
        getConfig: ctx.getConfig,
        lifeStore: ctx.lifeStore,
        lifeRunner: ctx.lifeRunner,
        qqChannel: ctx.qqChannel,
      }),
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/state') {
    const cfg = ctx.getConfig().autonomy;
    ctx.sendJson(res, 200, external ? ctx.lifeStore.recallLife(source) : {
      ...ctx.lifeStore.recallLife(),
      proactiveMode: cfg.proactiveMode,
      ...(cfg.proactiveMode === 'rules' ? {
        proactiveAllowPrivate: cfg.proactiveAllowPrivate,
        proactiveAllowGroups: cfg.proactiveAllowGroups,
      } : {}),
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/state') {
    const body = await ctx.readJsonBody(req);
    if (![body.focus, body.statusText].every(v => checkKnownSecretLeak(String(v ?? ''), ctx.getSecrets?.() || []).ok)) {
      ctx.sendJson(res, 400, { error: '状态中包含敏感凭据' });
      return true;
    }
    if (external) {
      const focus = body.focus !== undefined ? String(body.focus ?? '') : '';
      const statusText = body.statusText !== undefined ? String(body.statusText ?? '') : '';
      if (!focus.trim() && !statusText.trim()) {
        ctx.sendJson(res, 400, { error: '外部状态候选至少需要 statusText 或 focus' });
        return true;
      }
      try {
        const candidate = ctx.lifeStore.createCandidate({
          kind: 'state',
          sourceTurnId: actor === 'foreground' ? ctx.getForegroundTurnId?.() : ctx.lifeRunner?.getActiveTurnId?.(parentTaskId),
          title: focus.trim() || '近期状态',
          stateFields: focus.trim() ? (statusText.trim() ? ['focus','statusText'] : ['focus']) : ['statusText'],
          detail: statusText,
          sourceScope: source,
          trustOrigin: 'external',
          rationale: '来自当前外部场合的状态提示，等待自由独处决定是否采纳',
        });
        ctx.onLifeChange?.();
        ctx.sendJson(res, 200, { ok: true, queued: Boolean(candidate.id) });
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
    const updated = ctx.lifeStore.updateState({
      statusText: body.statusText != null ? String(body.statusText) : undefined,
      focus: body.focus != null ? String(body.focus) : undefined,
      updatedBy: actor === 'webui' || actor === 'foreground' ? actor : 'solo',
    });
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, { ok: true, state: updated });
    return true;
  }

  if (pathname === '/api/life/candidates' || pathname === '/api/life/candidates/decide') {
    if (external || !['webui', 'free_solo'].includes(actor)) {
      ctx.sendJson(res, 403, { error: '当前回合不能查看或决定私人候选' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/life/candidates') {
      if (url.searchParams.has('id')) {
        const item = ctx.lifeStore.getCandidate(Number(url.searchParams.get('id')));
        ctx.sendJson(res, item ? 200 : 404, item ? { item } : { error: '候选不存在' });
        return true;
      }
      ctx.sendJson(res, 200, {
        items: ctx.lifeStore.listCandidates({
          kind: url.searchParams.get('kind') || undefined,
          status: url.searchParams.get('status') || undefined,
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 30,
        }).map(({id, title, status, kind, sourceScope, updatedAt}) => ({id, title, status, kind, sourceScope, updatedAt})),
      });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/life/candidates/decide') {

      const body = await ctx.readJsonBody(req);
      if (![body.detail, body.rationale, body.nextStep].every(v => checkKnownSecretLeak(String(v ?? ''), ctx.getSecrets?.() || []).ok)) {
        ctx.sendJson(res, 400, { error: '候选中包含敏感凭据' });
        return true;
      }
      const id = Number(body.id);
      const status = String(body.status ?? '').trim().toLowerCase();
      if (!Number.isInteger(id) || id <= 0 || !['active', 'paused', 'dismissed', 'done'].includes(status)) {
        ctx.sendJson(res, 400, { error: '需要有效的候选 id 和 status' });
        return true;
      }
      try {
        const item = ctx.lifeStore.updateCandidate(id, {
          status,
          rationale: body.rationale != null ? String(body.rationale) : undefined,
          nextStep: body.nextStep != null ? String(body.nextStep) : undefined,
          detail: body.detail != null ? String(body.detail) : undefined,
        }, { applyState: status === 'active', updatedBy: actor === 'free_solo' ? 'solo' : 'webui' });
        if (!item) {
          ctx.sendJson(res, 404, { error: `未找到候选 #${id}` });
          return true;
        }
        ctx.onLifeChange?.();
        ctx.sendJson(res, 200, { ok: true, item });
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
  }

  if (req.method === 'GET' && pathname === '/api/life/intents') {
    const items = ctx.lifeStore.listIntents({
      status: url.searchParams.get('status') || 'all',
      kind: url.searchParams.get('kind') || 'all',
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 50,
    });
    ctx.sendJson(res, 200, { items: external ? items.filter(i => i.targetKey === source) : items });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/intents') {
    const body = await ctx.readJsonBody(req);
    const createdBy: LifeActor = typeof body.createdBy === 'string' ? (body.createdBy as LifeActor) : 'webui';
    const allowAgy = !external && (createdBy !== 'foreground' || (ctx.scheduler?.isCurrentTurnOwnerAuthorized() ?? true));
    try {
      const item = ctx.lifeStore.createIntent({
        kind: typeof body.kind === 'string' ? body.kind : 'reminder',
        title: String(body.title ?? ''),
        reason: typeof body.reason === 'string' ? body.reason : '',
        targetKey: external ? source || '' : typeof body.targetKey === 'string' ? body.targetKey : '',
        allowAgy,
        dueAt: typeof body.dueAt === 'string' || typeof body.dueAt === 'number' ? body.dueAt : undefined,
        inMinutes: body.inMinutes !== undefined && body.inMinutes !== null && body.inMinutes !== '' ? Number(body.inMinutes) : undefined,
        createdBy,
      });
      ctx.onLifeChange?.();
      if (item.dueAt <= Date.now()) {
        if (item.kind === 'solo') void ctx.lifeRunner?.tick();
        else ctx.scheduler?.notifyProactiveReady();
      }
      ctx.sendJson(res, 200, { ok: true, item });
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/intents/update') {
    const body = await ctx.readJsonBody(req);
    const id = Number(body.id);
    const status = String(body.status ?? 'canceled').trim().toLowerCase() as IntentStatus;
    if (!Number.isInteger(id) || id <= 0) {
      ctx.sendJson(res, 400, { error: '无效的预约 id' });
      return true;
    }
    try {
      if (external && ctx.lifeStore.getIntent(id)?.targetKey !== source) throw Error('只能操作来源会话预约');
      const item = ctx.lifeStore.updateIntentStatus(id, status);
      if (!item) {
        ctx.sendJson(res, 404, { error: `未找到预约 #${id}` });
        return true;
      }
      ctx.onLifeChange?.();
      ctx.sendJson(res, 200, { ok: true, item });
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/thoughts') {
    const cfg = ctx.getConfig();
    const isChannelKeyAllowed = ctx.qqChannel ? (k: string) => ctx.qqChannel!.isKeyAllowed(k) : undefined;
    const rawItems = ctx.lifeStore.listThoughts({
      status: url.searchParams.get('status') || 'all',
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 40,
    });
    const items = rawItems.filter(i => !external || i.targetKey === source).map((it) => ({
      ...it,
      eligibility:
        it.status === 'ready'
          ? ctx.lifeStore!.checkProactiveEligibility(it.targetKey, cfg, { isChannelKeyAllowed })
          : null,
    }));
    ctx.sendJson(res, 200, { items });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/thoughts') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    try {
      const targetKey = normalizeTargetKey(external ? source : typeof body.targetKey === 'string' ? body.targetKey : '');
      const resolvedKey = targetKey || (cfg.qq.ownerQQ ? 'private:' + cfg.qq.ownerQQ : '');
      if (actor === 'foreground' && ctx.scheduler?.isHandingOffThought?.() && resolvedKey === source) {
        ctx.sendJson(res, 409, { error: '正在交接这段会话的念头，无需再次唤醒自己' });
        return true;
      }
      const item = ctx.lifeStore.pushThought({
        kind: typeof body.kind === 'string' ? body.kind : 'share',
        summary: String(body.summary ?? ''),
        targetKey,
        ownerQQ: external ? undefined : cfg.qq.ownerQQ,
        mood: typeof body.mood === 'string' ? body.mood : '',
        ttlHours: body.ttlHours !== undefined && body.ttlHours !== null && body.ttlHours !== '' ? Number(body.ttlHours) : undefined,
        defaultTtlHours: cfg.autonomy.defaultThoughtTtlHours,
      });
      ctx.onLifeChange?.();
      ctx.sendJson(res, 200, { ok: true, item });
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/thoughts/resolve') {
    const body = await ctx.readJsonBody(req);
    const id = Number(body.id);
    const st = String(body.status ?? '').trim().toLowerCase();
    if (!Number.isInteger(id) || id <= 0) {
      ctx.sendJson(res, 400, { error: '无效的念头 id' });
      return true;
    }
    if (st !== 'sent' && st !== 'dismissed') {
      ctx.sendJson(res, 400, { error: 'status 仅支持 sent 或 dismissed' });
      return true;
    }
    if (external && ctx.lifeStore.getThought(id)?.targetKey !== source) {
      ctx.sendJson(res, 403, { error: '只能操作来源会话念头' });
      return true;
    }
    const item = ctx.lifeStore.resolveThought(id, st);
    if (!item) {
      ctx.sendJson(res, 404, { error: `未找到念头 #${id}` });
      return true;
    }
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, { ok: true, item });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/thoughts/handoff') {
    if (!ctx.scheduler) {
      ctx.sendJson(res, 503, { error: '调度器未初始化' });
      return true;
    }
    const body = await ctx.readJsonBody(req);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      ctx.sendJson(res, 400, { error: '无效的念头 id' });
      return true;
    }
    const result = await ctx.scheduler.handoffThoughtNow(id);
    if (!result.ok) {
      ctx.sendJson(res, 409, { error: result.error || '交接失败' });
      return true;
    }
    ctx.sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/drawings/preview') {
    if (actor !== 'webui') {
      ctx.sendJson(res, 403, { error: '预览接口仅供控制台使用' });
      return true;
    }
    const task = ctx.lifeStore.getDelegateTask(Number(url.searchParams.get('id')));
    if (task?.status !== 'completed' || !task.drawing?.outputPath || !ctx.mediaService) {
      ctx.sendJson(res, 404, { error: '未找到绘图成品' });
      return true;
    }
    ctx.sendJson(res, 200, await ctx.mediaService.viewLocalImage(task.drawing.outputPath));
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/delegates') {
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const withPhase = (task: DelegateTaskRow) => ({ ...task, phase: ctx.lifeRunner?.taskPhase?.(task.id) });
    if (url.searchParams.has('id')) {
      const id = Number(url.searchParams.get('id'));
      const task = ctx.lifeStore.getDelegateTask(id);
      if (!task || !canAccess(task)) {
        ctx.sendJson(res, 404, { error: '未找到可访问的任务' });
        return true;
      }
      const wait = clampInt(url.searchParams.get('waitSec'), 0, 0, 60);
      // A queued child needs its caller to finish this turn and yield the slot.
      const queued = background && ctx.lifeRunner?.taskPhase?.(id) === 'queued';
      const foregroundDrawing = actor === 'foreground' && task.drawing;
      const item = wait && !queued && !foregroundDrawing && ctx.lifeRunner
        ? await ctx.lifeRunner.waitForTask(id, wait * 1000) : task;
      if (item && !currentAccount(item)) {
        ctx.sendJson(res, 404, { error: 'QQ 账号已变更' });
        return true;
      }
      let consumed = false;
      if (item && item.status !== 'running') {
        if (parentTaskId) ctx.lifeRunner?.collectChild(parentTaskId, item);
        if (actor === 'foreground') consumed = ctx.scheduler?.consumeDelegateReport(item.id, source) ?? false;
      }
      ctx.sendJson(res, 200, { items: item ? [withPhase(item)] : [], consumed });
      return true;
    }
    const items = ctx.lifeStore.listDelegateTasks(limit, scoped ? source : undefined, scoped ? replyTarget : undefined, scoped ? trustTier : undefined);
    const runner = scoped ? undefined : ctx.lifeRunner?.getStatus() ?? null;
    if (actor === 'webui') {
      const recent = new Set(items.map(task => task.id));
      for (const { id } of runner?.delegateTasks ?? []) {
        if (recent.has(id)) continue;
        const task = ctx.lifeStore.getDelegateTask(id);
        if (task) items.push(task);
      }
    }
    ctx.sendJson(res, 200, { items: items.filter(currentAccount).map(withPhase), runner });
    return true;
  }

  const draw = pathname === '/api/life/drawings';
  if (req.method === 'POST' && (pathname === '/api/life/delegates' || draw)) {
    if (!ctx.lifeRunner) {
      ctx.sendJson(res, 503, { error: '生活后台委派引擎未初始化' });
      return true;
    }
    const body = await ctx.readJsonBody(req);
    let drawing;
    // Keep ordinary life calls and offline replay independent of network/media modules.
    const drawingTools = draw ? await import('../life/drawing.ts') : undefined;
    if (drawingTools) {
      try {
        drawing = drawingTools.prepareDrawing(body, { source, foreground: actor === 'foreground',
          webEnabled: ctx.getConfig().webSearch.enabled, trustTier,
          channel: ctx.qqChannel, handoff: ctx.scheduler?.drawingHandoff?.(source),
          wakeMessageId: ctx.scheduler?.drawingRequestId?.(source),
          store:ctx.lifeStore, secrets:ctx.getSecrets?.() ?? [] });
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }
    const requested = !draw && typeof body.notifyTargetKey === 'string' ? body.notifyTargetKey.trim() : '';
    const notifyTargetKey = external || background || /^(private|group):/.test(source) ? source : requested || source;
    const acknowledge = actor === 'foreground' ? ctx.scheduler?.prepareDelegate?.(source, body.ack, draw ? 'self_draw' : 'self_delegate') : undefined;
    if (drawing?.requestMessageId && !acknowledge) {
      ctx.sendJson(res, 409, { error:'请在原 QQ 会话发起绘图' });
      return true;
    }
    const resDel = await ctx.lifeRunner.startDelegate({
      drawing,
      beforeStart: drawing?.requestMessageId && acknowledge ? async () => {
        const receipt = await acknowledge();
        drawingTools!.checkDrawingOrigin(ctx.qqChannel!, source, drawing);
        return receipt;
      } : acknowledge,
      title: String(body.title || (draw ? '绘图' : '')),
      prompt: String(body.prompt ?? ''),
      trustOrigin: trustTier,
      engine: !external && body.engine ? normalizeBrainEngineId(body.engine) : undefined,
      model: !external && typeof body.model === 'string' ? body.model.trim() : undefined,
      cwd: !draw && !external && typeof body.cwd === 'string' ? body.cwd.trim() : undefined,
      notifyTargetKey,
      sourceScope: source, parentTaskId, replyTarget: background ? replyTarget : undefined,
      resumeId: draw ? undefined : Number(body.resumeId) || undefined,
      ignoreQuota: !external && body.ignoreQuota === true,
    });
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, resDel.started ? { ...resDel, phase: ctx.lifeRunner.taskPhase?.(resDel.task.id) } : resDel);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/delegates/cancel') {
    if (!ctx.lifeRunner) {
      ctx.sendJson(res, 503, { error: '生活后台委派引擎未初始化' });
      return true;
    }
    const body = await ctx.readJsonBody(req);
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      ctx.sendJson(res, 400, { error: '无效的委派任务 id' });
      return true;
    }
    if (!canAccess(ctx.lifeStore.getDelegateTask(id))) {
      ctx.sendJson(res, 404, { error: '未找到可操作的任务' });
      return true;
    }
    const canceled = await ctx.lifeRunner.cancelDelegate(id);
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, { ok: true, canceled });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/routines/run') {
    if (!ctx.lifeRunner) {
      ctx.sendJson(res, 503, { error: '生活后台引擎未初始化' });
      return true;
    }
    if (ctx.lifeRunner.getStatus().runningRoutine) {
      ctx.sendJson(res, 409, { error: '生活后台任务正在运行中，请稍后再试' });
      return true;
    }
    void ctx.lifeRunner.runMemoryConsolidateNow('manual');
    ctx.sendJson(res, 202, { ok: true, started: true });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/workspace') {
    ctx.sendJson(res, 200, { files: listWorkspaceFiles(workspaceDir) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/workspace/file') {
    const rel = url.searchParams.get('path') || '';
    try {
      ctx.sendJson(res, 200, readWorkspaceFile(workspaceDir, rel));
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  return false;
}
