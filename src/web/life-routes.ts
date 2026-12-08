import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  normalizeOptionalEffort,
  saveConfig,
  type AutonomyConfig,
  type CompanionConfig,
} from '../config.ts';
import type { SoloLifeRunner } from '../life/solo-runner.ts';
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  type IntentStatus,
  type LifeActor,
  type LifeStore,
} from '../life/store.ts';
import type { QQChannel } from '../qq/channel.ts';
import type { AttentionScheduler } from '../scheduler/attention.ts';

export interface LifeRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  lifeStore?: LifeStore;
  soloRunner?: SoloLifeRunner;
  qqChannel?: QQChannel;
  scheduler?: AttentionScheduler;
  onLifeChange?: () => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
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
  soloRunner?: SoloLifeRunner;
  qqChannel?: QQChannel;
}): Record<string, unknown> | null {
  if (!deps.lifeStore) return null;
  const cfg = deps.getConfig();
  return {
    solo: deps.soloRunner?.getStatus() ?? null,
    activeSoloTurn: deps.soloRunner?.getActiveTurn?.() ?? null,
    state: deps.lifeStore.getState(),
    counts: deps.lifeStore.getCounts(),
    ownerQQ: cfg.qq.ownerQQ || '',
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
    ctx.sendJson(res, 503, { error: '自主生活账本未初始化' });
    return true;
  }

  const workspaceDir = path.join(ctx.rootDir, 'state', 'grok-workspace');

  if (req.method === 'GET' && pathname === '/api/life/status') {
    ctx.sendJson(
      res,
      200,
      buildLifeStatusSnapshot({
        getConfig: ctx.getConfig,
        lifeStore: ctx.lifeStore,
        soloRunner: ctx.soloRunner,
        qqChannel: ctx.qqChannel,
      }),
    );
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/config') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const prev = cfg.autonomy;

    const minIntervalMin = clampInt(body.minIntervalMin, prev.minIntervalMin, 15, 1_440);
    const maxIntervalMin = clampInt(body.maxIntervalMin, Math.max(minIntervalMin, prev.maxIntervalMin), minIntervalMin, 1_440);
    let proactiveAllowGroups = prev.proactiveAllowGroups;
    if (body.proactiveAllowGroups !== undefined) {
      try {
        proactiveAllowGroups = normalizeGroupIds(body.proactiveAllowGroups);
      } catch (err) {
        ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }

    const nextAutonomy: AutonomyConfig = {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : prev.enabled,
      minIntervalMin,
      maxIntervalMin,
      model: body.model !== undefined ? String(body.model ?? '').trim().slice(0, 120) : prev.model,
      reasoningEffort: body.reasoningEffort !== undefined ? normalizeOptionalEffort(body.reasoningEffort) : prev.reasoningEffort,
      readOnlyGuard: typeof body.readOnlyGuard === 'boolean' ? body.readOnlyGuard : prev.readOnlyGuard,
      timeoutMs: clampInt(body.timeoutMs, prev.timeoutMs, 30_000, 900_000),
      proactiveAllowPrivate: typeof body.proactiveAllowPrivate === 'boolean' ? body.proactiveAllowPrivate : prev.proactiveAllowPrivate,
      proactiveAllowGroups,
      proactiveCooldownMin: clampInt(body.proactiveCooldownMin, prev.proactiveCooldownMin, 5, 1_440),
      maxDailyProactivePerKey: clampInt(body.maxDailyProactivePerKey, prev.maxDailyProactivePerKey, 1, 20),
      requireReplyBeforeFollowup: typeof body.requireReplyBeforeFollowup === 'boolean' ? body.requireReplyBeforeFollowup : prev.requireReplyBeforeFollowup,
      defaultThoughtTtlHours: clampInt(body.defaultThoughtTtlHours, prev.defaultThoughtTtlHours, 1, 168),
    };

    const nextCfg: CompanionConfig = { ...cfg, autonomy: nextAutonomy };
    saveConfig(ctx.rootDir, nextCfg);
    ctx.setConfig(nextCfg);
    ctx.soloRunner?.reschedule();
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, {
      ok: true,
      autonomy: nextAutonomy,
      life: buildLifeStatusSnapshot({
        getConfig: ctx.getConfig,
        lifeStore: ctx.lifeStore,
        soloRunner: ctx.soloRunner,
        qqChannel: ctx.qqChannel,
      }),
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/state') {
    ctx.sendJson(res, 200, { state: ctx.lifeStore.getState() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/state') {
    const body = await ctx.readJsonBody(req);
    const updated = ctx.lifeStore.updateState({
      statusText: body.statusText !== undefined ? String(body.statusText ?? '') : undefined,
      focus: body.focus !== undefined ? String(body.focus ?? '') : undefined,
      updatedBy: typeof body.updatedBy === 'string' ? (body.updatedBy as LifeActor) : 'webui',
    });
    ctx.onLifeChange?.();
    ctx.sendJson(res, 200, { ok: true, state: updated });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/life/intents') {
    const items = ctx.lifeStore.listIntents({
      status: url.searchParams.get('status') || 'all',
      kind: url.searchParams.get('kind') || 'all',
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 50,
    });
    ctx.sendJson(res, 200, { items });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/intents') {
    const body = await ctx.readJsonBody(req);
    const createdBy: LifeActor = typeof body.createdBy === 'string' ? (body.createdBy as LifeActor) : 'webui';
    // Server-stamped agy privilege: never trust caller-supplied allowAgy for model actors.
    const allowAgy =
      createdBy === 'foreground'
        ? (ctx.scheduler ? ctx.scheduler.isCurrentTurnOwnerAuthorized() : true)
        : createdBy === 'solo'
          ? (ctx.soloRunner ? ctx.soloRunner.isCurrentRunAgyAllowed() : true)
          : true;
    try {
      const item = ctx.lifeStore.createIntent({
        kind: typeof body.kind === 'string' ? body.kind : 'reminder',
        title: String(body.title ?? ''),
        reason: typeof body.reason === 'string' ? body.reason : '',
        targetKey: typeof body.targetKey === 'string' ? body.targetKey : '',
        allowAgy,
        dueAt: typeof body.dueAt === 'string' || typeof body.dueAt === 'number' ? body.dueAt : undefined,
        inMinutes: body.inMinutes !== undefined && body.inMinutes !== null && body.inMinutes !== '' ? Number(body.inMinutes) : undefined,
        createdBy,
      });
      ctx.onLifeChange?.();
      if (item.dueAt <= Date.now()) {
        if (item.kind === 'solo') ctx.soloRunner?.checkDueSoloIntent();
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
    const items = rawItems.map((it) => ({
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
      const item = ctx.lifeStore.pushThought({
        kind: typeof body.kind === 'string' ? body.kind : 'share',
        summary: String(body.summary ?? ''),
        targetKey: typeof body.targetKey === 'string' ? body.targetKey : '',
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
    const existing = ctx.lifeStore.getThought(id);
    if (!existing) {
      ctx.sendJson(res, 404, { error: `未找到念头 #${id}` });
      return true;
    }
    if (existing.status !== 'ready') {
      ctx.sendJson(res, 409, { error: `念头 #${id} 当前状态为 ${existing.status}` });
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

  if (req.method === 'POST' && pathname === '/api/life/solo/run') {
    if (!ctx.soloRunner) {
      ctx.sendJson(res, 503, { error: '后台独处运行器未初始化' });
      return true;
    }
    if (ctx.soloRunner.getStatus().running) {
      ctx.sendJson(res, 409, { error: '后台独处探索正在运行中' });
      return true;
    }
    const body = await ctx.readJsonBody(req);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '控制台手动触发';
    void ctx.soloRunner.runNow(reason);
    ctx.sendJson(res, 202, { ok: true, started: true, solo: ctx.soloRunner.getStatus() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/life/solo/cancel') {
    if (!ctx.soloRunner) {
      ctx.sendJson(res, 503, { error: '后台独处运行器未初始化' });
      return true;
    }
    const canceled = await ctx.soloRunner.cancel();
    ctx.sendJson(res, 200, { ok: true, canceled, solo: ctx.soloRunner.getStatus() });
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
