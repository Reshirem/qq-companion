import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  normalizeAgyPermissionMode,
  saveConfig,
  type CompanionConfig,
  type DevConfig,
} from '../config.ts';
import type { AgyDevRunner } from '../dev/agy-runner.ts';
import type { DevJobStore } from '../dev/store.ts';
import { normalizeTargetKey } from '../life/store.ts';

export interface DevRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  devStore?: DevJobStore;
  devRunner?: AgyDevRunner;
  onDevChange?: () => void;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

export async function handleDevRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: DevRouteContext,
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith('/api/dev')) return false;

  if (!ctx.devStore || !ctx.devRunner) {
    ctx.sendJson(res, 503, { error: '开发协作模块未初始化' });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/dev/status') {
    ctx.sendJson(res, 200, ctx.devRunner.getStatus());
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/dev/usage') {
    const refresh = url.searchParams.get('refresh') === 'true' || url.searchParams.get('refresh') === '1';
    const snap = await ctx.devRunner.getUsage({ refresh });
    ctx.sendJson(res, 200, snap);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/dev/models') {
    const refresh = url.searchParams.get('refresh') === 'true' || url.searchParams.get('refresh') === '1';
    const data = await ctx.devRunner.listModels({ refresh });
    ctx.sendJson(res, 200, data);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/dev/config') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const prev = cfg.dev;
    const nextDev: DevConfig = {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : prev.enabled,
      cli: body.cli !== undefined ? (String(body.cli ?? '').trim().slice(0, 260) || 'agy') : prev.cli,
      model: body.model !== undefined ? (String(body.model ?? '').trim().slice(0, 120) || prev.model) : prev.model,
      permissionMode:
        body.permissionMode !== undefined
          ? normalizeAgyPermissionMode(body.permissionMode, prev.permissionMode)
          : prev.permissionMode,
      sandbox: typeof body.sandbox === 'boolean' ? body.sandbox : prev.sandbox,
      defaultProjectsDir:
        body.defaultProjectsDir !== undefined
          ? (String(body.defaultProjectsDir ?? '').trim().slice(0, 260) || 'state/grok-workspace/projects')
          : prev.defaultProjectsDir,
      maxConcurrent: clampInt(body.maxConcurrent, prev.maxConcurrent, 1, 4),
      timeoutMin: clampInt(body.timeoutMin, prev.timeoutMin, 0, 180),
      min5hPct: clampInt(body.min5hPct, prev.min5hPct, 0, 100),
      minWeeklyPct: clampInt(body.minWeeklyPct, prev.minWeeklyPct, 0, 100),
      usageCacheSec: clampInt(body.usageCacheSec, prev.usageCacheSec, 5, 600),
    };
    const nextCfg: CompanionConfig = { ...cfg, dev: nextDev };
    saveConfig(ctx.rootDir, nextCfg);
    ctx.setConfig(nextCfg);
    ctx.devRunner.emitStatus();
    ctx.onDevChange?.();
    ctx.sendJson(res, 200, { ok: true, dev: nextDev, status: ctx.devRunner.getStatus() });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/dev/jobs') {
    const status = url.searchParams.get('status') || 'all';
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 20;
    const items = ctx.devStore.listJobs({ status, limit }).map(({ logTail: _omit, ...rest }) => rest);
    ctx.sendJson(res, 200, { items });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/dev/jobs') {
    const body = await ctx.readJsonBody(req);
    let notifyTargetKey = '';
    try {
      notifyTargetKey = normalizeTargetKey(body.notifyTargetKey, { allowWebui: true });
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
    const result = await ctx.devRunner.startJob({
      actor: body.actor === 'solo' ? 'solo' : 'webui',
      title: String(body.title ?? ''),
      prompt: String(body.prompt ?? ''),
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : undefined,
      notifyTargetKey,
      intentId: body.intentId !== undefined ? Number(body.intentId) : 0,
      ignoreQuotaWarning: body.ignoreQuotaWarning === true,
    });
    if (result.started) {
      ctx.sendJson(res, 202, result);
      return true;
    }
    if (result.belowThreshold) {
      // Soft warning (200 so MCP tool returns structured JSON instead of throwing hard error)
      ctx.sendJson(res, 200, result);
      return true;
    }
    const status = result.runningJobs ? 409 : 400;
    ctx.sendJson(res, status, { error: result.error || '无法启动 agy 任务', ...result });
    return true;
  }

  const cancelMatch = /^\/api\/dev\/jobs\/(\d+)\/cancel$/.exec(pathname);
  if (req.method === 'POST' && cancelMatch) {
    const id = Number(cancelMatch[1]);
    const canceled = ctx.devRunner.cancelJob(id);
    if (!canceled) {
      const existing = ctx.devStore.getJob(id);
      if (!existing) {
        ctx.sendJson(res, 404, { error: `未找到任务 #${id}` });
        return true;
      }
      ctx.sendJson(res, 409, { error: `任务 #${id} 当前状态为 ${existing.status}，无需中止`, canceled: false });
      return true;
    }
    ctx.sendJson(res, 200, { ok: true, canceled: true, jobId: id });
    return true;
  }

  const detailMatch = /^\/api\/dev\/jobs\/(\d+)$/.exec(pathname);
  if (req.method === 'GET' && detailMatch) {
    const id = Number(detailMatch[1]);
    const job = ctx.devStore.getJob(id);
    if (!job) {
      ctx.sendJson(res, 404, { error: `未找到任务 #${id}` });
      return true;
    }
    ctx.sendJson(res, 200, { job });
    return true;
  }

  return false;
}
