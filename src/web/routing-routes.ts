import type { IncomingMessage, ServerResponse } from 'node:http';
import { saveConfig, type CompanionConfig } from '../config.ts';
import { ChannelRouter } from '../runtime/channel-router.ts';
import { channelCatalog, isAgy, profileKey, sceneConfig, scenes, withRouting } from '../runtime/routing-config.ts';
import { defaultExecAgy, fetchAgyModels } from '../runtime/drivers/agy-brain.ts';
import { listProviderModels } from '../runtime/llm-providers.ts';
import { resolveRequestTrust } from './mcp-context.ts';
import { NonRetryableTurnError, type BrainStatusSnapshot } from '../runtime/brain.ts';
import type { SystemRouteContext } from './system-routes.ts';

function snapshot(ctx: SystemRouteContext) {
  const cfg = ctx.getConfig();
  const router = ctx.brainManager.router;
  const entries = scenes.map(scene => {
    const route = sceneConfig(cfg, scene);
    return [scene, { ...route, last: router.last(scene) }] as const;
  });
  const profiles = new Map(entries.flatMap(([, route]) =>
    [route.resolved, ...route.fallbacks.map(step => step.profile), ...(route.last ? [route.last.profile] : [])]
      .map(profile => [profileKey(cfg, profile), profile] as const)));
  const channels = channelCatalog(cfg).map(channel => ({
    ...channel,
    capabilities: [...profiles.values()].filter(p => p.providerId
      ? channel.kind === 'api' && p.providerId === channel.id
      : channel.kind === (isAgy(p.engine) ? 'agy' : p.engine)).map(p => ctx.brainManager.channelCapabilities(p)),
  }));
  return { ok: true, channels, scenes: Object.fromEntries(entries), agyCli: cfg.brain.agyCli, grokCli: cfg.brain.grokCli };
}

async function testChannel(cfg: CompanionConfig, kind: string, id: string) {
  const channel = channelCatalog(cfg).find(c => c.kind === kind && c.id === id);
  if (!channel?.enabled) return { ok: false, message: channel ? '渠道已停用' : '渠道不存在' };
  if (kind === 'grok') {
    const result = await defaultExecAgy(cfg.brain.grokCli, ['--version'], 10_000).catch(() => null);
    return result?.code === 0 ? { ok: true, message: 'Grok CLI 可执行，未检查账号和模型' }
      : { ok: false, message: '无法运行 Grok CLI，请检查路径' };
  }
  const models = kind === 'agy'
    ? await fetchAgyModels({ cli: cfg.brain.agyCli, refresh: true }).then(r => r.ok ? r.items : null)
    : await listProviderModels(cfg.llmProviders.providers.find(p => p.id === id)!, true).then(r =>
      r.ok ? r.models.map(m => ({ id: m.id, label: m.name })) : null);
  return models ? { ok: true, models, message: '已读取 ' + models.length + ' 个模型，未进行推理' }
    : { ok: false, message: '无法读取模型目录，请检查地址、凭据或本机登录状态' };
}

type ConfigHost = Pick<SystemRouteContext, 'getConfig' | 'setConfig' | 'rootDir' | 'brainManager'>;

// All three foreground editors use the same staged selection. Failed writes
// restore the actual running driver, including a sticky fallback.
export async function saveRoutingConfig(ctx: ConfigHost, cfg: CompanionConfig, next: CompanionConfig, options: {
  change: boolean;
  resetSession?: boolean;
  carryover?: boolean;
  managedModel?: string;
  validate?: (status: BrainStatusSnapshot) => void;
}) {
  const manager = ctx.brainManager;
  const before = manager.getStatus();
  const staged = new ChannelRouter(() => next);
  const restart = isAgy(before.engine) ? cfg.brain.agyCli !== next.brain.agyCli
    : before.engine === 'grok' && cfg.brain.grokCli !== next.brain.grokCli;
  const checkVersion = () => {
    if (ctx.getConfig() !== cfg) throw Error('配置已变化，请刷新后重试');
  };
  const previous = options.change ? manager.activeProfile() : undefined;
  let switched = false;
  let saved = false;
  const persist = () => {
    try {
      checkVersion();
      saveConfig(ctx.rootDir, next);
      ctx.setConfig(next);
      saved = true;
    } catch (error) {
      // A configuration write failure cannot be remedied by trying another model.
      throw new NonRetryableTurnError(error instanceof Error ? error.message : String(error));
    }
  };
  try {
    if (previous) {
      const plan = await staged.plan('foreground', { initialize:true });
      // A paused route can still be saved. It must not start a disabled CLI.
      if (plan.ok) await staged.run(plan, async (profile, index) => {
        checkVersion();
        const validate = index === 0 ? options.validate : undefined;
        const status = await manager.switchForegroundBrain(profile, {
          config: next, resetSession: options.resetSession, forceRestart: restart,
          managedModel: profile.engine === 'grok' && index === 0 ? options.managedModel : undefined,
          beforeReplace(status) {
            validate?.(status);
            persist();
          },
          carryoverGuidance: options.carryover && before.engine !== profile.engine ? next.brain.compactPrompt : undefined,
        });
        // A hot model switch keeps the original session, so it can be reversed in place.
        switched = !saved;
        if (switched) validate?.(status);
      });
    }
    if (!saved) persist();
    if (previous) manager.router.acceptSelection('foreground', staged);
    return manager.getStatus();
  } catch (error) {
    if (previous && switched) await manager.switchForegroundBrain(previous, { config: cfg, forceRestart: restart });
    throw error;
  }
}

export async function handleRoutingRoutes(req: IncomingMessage, res: ServerResponse, url: URL, ctx: SystemRouteContext) {
  if (url.pathname !== '/api/brain/routing' && url.pathname !== '/api/brain/channel-test') return false;
  if (resolveRequestTrust(req, ctx.scheduler).actor !== 'webui') {
    ctx.sendJson(res, 403, { error: '仅允许在控制台管理渠道' });
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'POST') return false;
  const body: Record<string, unknown> = req.method === 'POST' ? await ctx.readJsonBody(req) : Object.fromEntries(url.searchParams);
  const cfg = ctx.getConfig();
  if (url.pathname === '/api/brain/channel-test') {
    ctx.sendJson(res, 200, await testChannel(cfg, String(body.kind), String(body.id)));
    return true;
  }
  if (req.method === 'GET') {
    ctx.sendJson(res, 200, snapshot(ctx));
    return true;
  }
  let next: CompanionConfig;
  try { next = withRouting(cfg, body); }
  catch (error) {
    ctx.sendJson(res, 400, { error: (error as Error).message });
    return true;
  }
  const manager = ctx.brainManager;
  const before = manager.getStatus();
  const restart = isAgy(before.engine) ? cfg.brain.agyCli !== next.brain.agyCli
    : before.engine === 'grok' && cfg.brain.grokCli !== next.brain.grokCli;
  const change = restart || body.resetSession === true || Object.hasOwn(body.scenes ?? {}, 'foreground') ||
    (isAgy(before.engine) && cfg.brain.agyEnabled !== next.brain.agyEnabled) ||
    (before.engine === 'grok' && cfg.brain.grokEnabled !== next.brain.grokEnabled);
  if (change && (before.state === 'busy' || before.state === 'starting')) {
    ctx.sendJson(res, 409, { error: '前台正在启动或生成中，请稍后再切换' });
    return true;
  }
  await saveRoutingConfig(ctx, cfg, next, {
    change, resetSession: body.resetSession === true, carryover: body.carryover === true,
  });
  for (const scene of scenes) if (Object.hasOwn(body.scenes ?? {}, scene)) manager.router.reset(scene);
  if (change) ctx.scheduler?.clearBackoff();
  ctx.onEvolutionChange?.();
  ctx.sendJson(res, 200, snapshot(ctx));
  return true;
}
