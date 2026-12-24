import { collectConfigSecrets } from '../config.ts';
import { resolveProviderModelMeta } from '../runtime/llm-providers.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  buildSystemPrompt,
  listRoleCards,
  normalizeEffort,
  saveConfig,
  type CompanionConfig,
} from '../config.ts';
import type { EvolutionRunner } from '../evolution/runner.ts';
import type { EvolutionStore } from '../evolution/store.ts';
import { loadIdentityAnchor } from '../evolution/identity-anchor.ts';
import type { ExtensionRegistry } from '../extensions/registry.ts';
import type { LifeRunner } from '../life/runner.ts';
import type { LifeStore } from '../life/store.ts';
import type { MemoryStore } from '../memory/store.ts';
import type { QQCardService } from '../qq/card-service.ts';
import type { QQChannel } from '../qq/channel.ts';
import type { MarketStickerStore } from '../qq/market-stickers.ts';
import type { QQMediaService } from '../qq/media-service.ts';
import type { BrainManager } from '../runtime/brain-manager.ts';
import type { AudioInput } from '../runtime/audio-input.ts';
import type { EvalStore } from '../runtime/eval-store.ts';
import {
  restoreManagedGrokConfig,
  syncManagedGrokModelConfig,
  type ManagedGrokConfigSnapshot,
} from '../runtime/grok-acp.ts';
import type { AttentionScheduler } from '../scheduler/attention.ts';
import type { DecisionGate } from '../scheduler/decision-gate.ts';
import type { WebSearchService } from '../web-search/service.ts';
import { buildLifeStatusSnapshot, handleLifeRoutes } from './life-routes.ts';
import { handleMediaRoutes } from './media-routes.ts';
import { handleMemoryRoutes } from './memory-routes.ts';
import { handleQQRoutes, serializeSafeProviders } from './qq-routes.ts';
import { channelError } from '../runtime/routing-config.ts';
import { saveRoutingConfig } from './routing-routes.ts';
import { handleSystemRoutes } from './system-routes.ts';
import { handleWebSearchRoutes } from './web-search-routes.ts';

export interface WebServerDeps {
  audioInput?: AudioInput;
  rootDir: string;
  dryRun?: boolean;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  consoleToken: string;
  runtime: BrainManager;
  evalStore: EvalStore;
  extensionRegistry: ExtensionRegistry;
  evolutionStore: EvolutionStore;
  evolutionRunner: EvolutionRunner;
  lifeRunner?: LifeRunner;
  onHotReload: (target: 'all' | 'extensions' | 'prompt') => Promise<void>;
  qqChannel?: QQChannel;
  mediaService?: QQMediaService;
  cardService?: QQCardService;
  marketStickers?: MarketStickerStore;
  memoryStore?: MemoryStore;
  webSearch?: WebSearchService;
  scheduler?: AttentionScheduler;
  decisionGate?: DecisionGate;
  lifeStore?: LifeStore;
}

const MAX_BODY_BYTES = 1024 * 1024;
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  const host = String(hostHeader ?? '').trim().toLowerCase();
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host);
}

function isAllowedOrigin(originHeader: string | undefined, expectedPort: number): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    const h = u.hostname.toLowerCase();
    const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    return (h === '127.0.0.1' || h === 'localhost' || h === '[::1]') && p === expectedPort;
  } catch {
    return false;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON 请求体必须是对象'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

export function createWebServer(deps: WebServerDeps): http.Server {
  const publicDir = path.join(deps.rootDir, 'src', 'web', 'public');
  const vendorFiles: Record<string, string> = {
    '/vendor/preact.mjs': path.join(deps.rootDir, 'node_modules', 'preact', 'dist', 'preact.mjs'),
    '/vendor/hooks.mjs': path.join(deps.rootDir, 'node_modules', 'preact', 'hooks', 'dist', 'hooks.mjs'),
    '/vendor/htm.mjs': path.join(deps.rootDir, 'node_modules', 'htm', 'dist', 'htm.mjs'),
  };

  const sseClients = new Set<ServerResponse>();
  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  };

  for (const evName of ['status', 'turn_start', 'text_delta', 'thought_delta', 'tool_call', 'tool_update', 'turn_end']) {
    deps.runtime.on(evName, (payload: unknown) => broadcast(evName, payload));
  }
  const broadcastLife = () => {
    if (deps.lifeStore) broadcast('life_status', {
      running: Boolean(deps.lifeRunner?.getStatus().runningRoutine), counts: deps.lifeStore.getCounts(),
    });
  };
  const broadcastEvolution = () => {
    const { running, paused } = deps.evolutionRunner.getStatus();
    broadcast('evo_status', { running, paused });
  };
  deps.qqChannel?.on('status', (payload: unknown) => broadcast('qq_status', payload));
  deps.scheduler?.on('status', (payload: unknown) => broadcast('scheduler_status', payload));
  deps.evolutionRunner.on('status', () => {
    broadcastEvolution();
  });
  deps.evolutionRunner.on('evo_turn_end', () => broadcast('evo_turn_end', {}));
  deps.lifeRunner?.on('status', () => {
    broadcastLife();
  });
  deps.lifeRunner?.on('delegate_done', () => {
    broadcast('delegate_done', {});
    broadcastLife();
  });

  const keepalive = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
    }
  }, 20_000);
  keepalive.unref();

  const server = http.createServer(async (req, res) => {
    const cfg = deps.getConfig();
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: '仅允许本机回环访问' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${cfg.port}`);
    const pathname = url.pathname;

    // Static vendor ESM & UI assets (no auth required for HTML/CSS/JS shell; all /api/* require token)
    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      const vendorPath = vendorFiles[pathname];
      if (vendorPath && fs.existsSync(vendorPath)) {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
        fs.createReadStream(vendorPath).pipe(res);
        return;
      }
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = path.resolve(publicDir, rel);
      if (!target.startsWith(publicDir + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(target).pipe(res);
      return;
    }

    // Loopback-only lightweight health probe for Supervisor & dry-run verification (no secrets exposed)
    if (req.method === 'GET' && pathname === '/api/health') {
      const rt = deps.runtime.getStatus();
      const brainHealthy = deps.dryRun ? true : (rt.state === 'ready' || rt.state === 'busy');
      sendJson(res, brainHealthy ? 200 : 503, {
        ok: brainHealthy,
        dryRun: Boolean(deps.dryRun),
        pid: process.pid,
        supervised: process.env.QQ_COMPANION_SUPERVISED === '1',
        brainEngine: rt.engine,
        brainState: rt.state,
        uptimeMs: Math.round(process.uptime() * 1000),
      });
      return;
    }

    // Security baseline #1: loopback Origin check + single consoleToken auth for all /api/*
    if (!isAllowedOrigin(req.headers.origin, cfg.port)) {
      sendJson(res, 403, { error: 'Origin 不匹配' });
      return;
    }
    const headerToken = String(req.headers['x-console-token'] ?? '').trim();
    const queryToken =
      pathname === '/api/events' ||
      pathname === '/api/eval/export.jsonl' ||
      pathname === '/api/market-stickers/preview'
        ? String(url.searchParams.get('token') ?? '').trim()
        : '';
    const supplied = headerToken || queryToken;
    if (!supplied || !safeTokenEquals(supplied, deps.consoleToken)) {
      sendJson(res, 401, { error: '未提供有效的 consoleToken' });
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: status\ndata: ${JSON.stringify(deps.runtime.getStatus())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const roles = listRoleCards(deps.rootDir, cfg);
        const skillAppendix = deps.extensionRegistry.buildSkillIndexPrompt();
        const promptInfo = buildSystemPrompt(deps.rootDir, cfg, { includeExtended: true, extraAppendix: skillAppendix });
        sendJson(res, 200, {
          supervised: process.env.QQ_COMPANION_SUPERVISED === '1',
          runtime: deps.runtime.getStatus(),
          activeTurn: deps.runtime.getActiveTurn?.() ?? null,
          qq: deps.qqChannel?.getStatus() ?? null,
          voice: deps.mediaService?.voiceStatus?.() ?? null,
          audioInput: deps.audioInput?.status() ?? null,
          scheduler: deps.scheduler?.getStatus() ?? null,
          decisionBaseRole: deps.decisionGate?.getBaseRoleSnapshot() ?? null,
          memory: deps.memoryStore?.getStatus() ?? null,
          webSearch: deps.webSearch?.getStatus() ?? null,
          life: buildLifeStatusSnapshot({
            getConfig: deps.getConfig,
            lifeStore: deps.lifeStore,
            lifeRunner: deps.lifeRunner,
            qqChannel: deps.qqChannel,
          }),
          evolution: deps.evolutionRunner.getStatus(),
          activeEvoTurn: deps.evolutionRunner.getActiveTurn(),
          extensions: deps.extensionRegistry.list(),
          identityAnchor: loadIdentityAnchor(deps.rootDir),
          config: {
            port: cfg.port,
            activeRole: cfg.activeRole,
            rolesDir: cfg.rolesDir,
            brain: cfg.brain,
            evolution: cfg.evolution,
            grok: cfg.grok,
            qq: cfg.qq,
            scheduler: cfg.scheduler,
            autonomy: cfg.autonomy,
            decisionGate: cfg.decisionGate,
            providers: serializeSafeProviders(cfg),
          },
          roles,
          promptMeta: {
            coreBytes: promptInfo.coreBytes,
            roleBytes: promptInfo.roleBytes,
            baseRoleBytes: promptInfo.baseRoleBytes,
            extendedRoleBytes: promptInfo.extendedRoleBytes,
            hasExtendedRole: promptInfo.hasExtendedRole,
            coreOverBudget: promptInfo.coreOverBudget,
          },
          stats: deps.evalStore.getStats(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/prompt') {
        const skillAppendix = deps.extensionRegistry.buildSkillIndexPrompt();
        sendJson(res, 200, buildSystemPrompt(deps.rootDir, cfg, { includeExtended: true, extraAppendix: skillAppendix }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const text = String(body.text ?? '');
        if (!text.trim()) {
          sendJson(res, 400, { error: '消息内容不能为空' });
          return;
        }
        deps.evolutionRunner.notifyNewActivity();
        const out = await deps.runtime.sendPrompt(text, { trigger: 'webui', trustTier: 'trusted' });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/cancel') {
        const canceled = await deps.runtime.cancelTurn();
        sendJson(res, 200, { canceled });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/compact') {
        const body = await readJsonBody(req);
        const guidance = typeof body.guidance === 'string' && body.guidance.trim()
          ? body.guidance.trim()
          : cfg.grok.compactPrompt;
        const record = await deps.runtime.compact(guidance);
        sendJson(res, 200, { ok: true, record });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/runtime/model') {
        const body = await readJsonBody(req);
        const foreground = cfg.brain.foreground;
        const before = deps.runtime.getStatus();
        const grok = foreground.engine === 'grok';
        const providerId = body.providerId !== undefined
          ? String(body.providerId ?? '').trim().toLowerCase().slice(0, 64)
          : foreground.providerId;
        const model = String(body.model ?? foreground.model).replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
        let effort = normalizeEffort(body.reasoningEffort, foreground.reasoningEffort);
        if (!model) {
          sendJson(res, 400, { error: '模型名不能为空' });
          return;
        }
        if (before.state === 'busy') {
          sendJson(res, 409, { error: '当前回合正在运行，请等待结束或先中止后再切换模型' });
          return;
        }
        if (before.state === 'starting') {
          sendJson(res, 409, { error: '前台引擎正在切换，请刷新后重试' });
          return;
        }
        if (foreground.engine === 'native' && !providerId) {
          sendJson(res, 400, { error: 'Native 需要选择供应商' });
          return;
        }
        if ((foreground.engine === 'agy' || foreground.engine === 'agy-acp') && providerId) {
          sendJson(res, 400, { error: 'agy 使用 CLI 自带的模型渠道' });
          return;
        }
        const unavailable = channelError(cfg, { ...foreground, providerId });
        if (unavailable) {
          sendJson(res, 400, { error: unavailable });
          return;
        }
        let snapshot: ManagedGrokConfigSnapshot | null = null;
        let profileKey = model;
        try {
          if (providerId) {
            const provider = cfg.llmProviders.providers.find((p) => p.id === providerId);
            if (!provider) {
              sendJson(res, 400, { error: `未找到供应商「${providerId}」` });
              return;
            }
            if (provider.enabled === false) {
              sendJson(res, 400, { error: '供应商已停用' });
              return;
            }
            const meta = await resolveProviderModelMeta(provider, model);
            if (deps.getConfig() !== cfg || deps.runtime.getStatus().state === 'busy') {
              sendJson(res, 409, { error: '前台或配置已变化，请刷新后重试' });
              return;
            }
            if (meta?.efforts?.length && !meta.efforts.includes(effort)) {
              effort = meta.efforts[0];
            }
            if (grok) {
              snapshot = syncManagedGrokModelConfig({ provider, modelId: model, meta });
              profileKey = snapshot.profileKey;
            }
          } else if (grok) {
            snapshot = syncManagedGrokModelConfig(null);
            // Native Grok models only advertise their own tier menu (low..xhigh);
            // clamp wider upstream tiers (e.g. max) back to a supported/native effort.
            const nativeMeta = deps.runtime.getStatus().availableModels.find((m) => m.id === model);
            if (nativeMeta?.efforts?.length && !nativeMeta.efforts.includes(effort)) {
              effort = nativeMeta.efforts.includes(foreground.reasoningEffort)
                ? foreground.reasoningEffort
                : nativeMeta.efforts[0];
            }
          }
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }

        const nextProfile = { ...foreground, providerId, model, reasoningEffort: effort };
        try {
          const nextCfg: CompanionConfig = {
            ...cfg,
            brain: { ...cfg.brain, foreground: nextProfile },
            grok: grok ? { ...cfg.grok, providerId, model, reasoningEffort: effort } : cfg.grok,
          };
          const status = await saveRoutingConfig({
            rootDir: deps.rootDir, getConfig: deps.getConfig, setConfig: deps.setConfig, brainManager: deps.runtime,
          }, cfg, nextCfg, {
            change: true, managedModel: grok ? profileKey : undefined,
            validate(status) {
              if (grok && providerId && status.state === 'ready' && status.availableModels.length > 0 &&
                !status.availableModels.some(m => m.id === profileKey)) {
                throw Error('Grok CLI 重载后未识别模型「' + profileKey + '」，已回滚 ~/.grok/config.toml');
              }
            },
          });
          deps.scheduler?.clearBackoff();
          sendJson(res, 200, {
            ok: true,
            runtime: status,
            brain: nextCfg.brain,
            grok: nextCfg.grok,
            managedProfileKey: snapshot?.profileKey ?? '',
            configUpdated: snapshot?.changed ?? false,
          });
        } catch (err) {
          if (snapshot) restoreManagedGrokConfig(snapshot);
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/runtime/role') {
        const body = await readJsonBody(req);
        const activeRole = String(body.activeRole ?? '').trim();
        const resetSession = body.resetSession === true;
        const nextCfg: CompanionConfig = { ...cfg, activeRole };
        const built = buildSystemPrompt(deps.rootDir, nextCfg, {
          includeExtended: true,
          extraAppendix: deps.extensionRegistry.buildSkillIndexPrompt(),
        });
        const status = await deps.runtime.reloadSystemPrompt(
          {
            systemPrompt: built.prompt,
            roleName: built.roleName,
            coreBytes: built.coreBytes,
            roleBytes: built.roleBytes,
            coreOverBudget: built.coreOverBudget,
          },
          { resetSession },
        );
        deps.scheduler?.clearBackoff();
        deps.setConfig(nextCfg);
        saveConfig(deps.rootDir, nextCfg);
        sendJson(res, 200, {
          ok: true,
          runtime: status,
          decisionBaseRole: deps.decisionGate?.getBaseRoleSnapshot() ?? null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/runtime/session/reset') {
        const built = buildSystemPrompt(deps.rootDir, cfg, {
          includeExtended: true,
          extraAppendix: deps.extensionRegistry.buildSkillIndexPrompt(),
        });
        const status = await deps.runtime.reloadSystemPrompt(
          {
            systemPrompt: built.prompt,
            roleName: built.roleName,
            coreBytes: built.coreBytes,
            roleBytes: built.roleBytes,
            coreOverBudget: built.coreOverBudget,
          },
          { resetSession: true },
        );
        deps.scheduler?.clearBackoff();
        sendJson(res, 200, { ok: true, runtime: status });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/eval/turns') {
        const turnId = Number(url.searchParams.get('id'));
        if (turnId > 0) {
          const item = deps.evalStore.getTurn(turnId);
          sendJson(res, 200, { items: item ? [item] : [], stats: deps.evalStore.getStats() });
          return;
        }
        const result = deps.evalStore.listTurns({
          sessionId: url.searchParams.get('sessionId') || undefined,
          model: url.searchParams.get('model') || undefined,
          effort: url.searchParams.get('effort') || undefined,
          trigger: url.searchParams.get('trigger') || undefined,
          flag: url.searchParams.get('flag') || undefined,
          reviewTag: url.searchParams.get('reviewTag') || undefined,
          q: url.searchParams.get('q') || undefined,
          limit: Number(url.searchParams.get('limit')) || 60,
          offset: Number(url.searchParams.get('offset')) || 0,
        });
        sendJson(res, 200, { ...result, stats: deps.evalStore.getStats() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/eval/review') {
        const body = await readJsonBody(req);
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) {
          sendJson(res, 400, { error: '无效的记录 ID' });
          return;
        }
        const updated = deps.evalStore.updateReview(id, {
          reviewTag: typeof body.reviewTag === 'string' ? body.reviewTag : undefined,
          reviewNote: typeof body.reviewNote === 'string' ? body.reviewNote : undefined,
        });
        if (!updated) {
          sendJson(res, 404, { error: '找不到该留底记录' });
          return;
        }
        sendJson(res, 200, { ok: true, item: updated, stats: deps.evalStore.getStats() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/eval/export.jsonl') {
        const content = deps.evalStore.exportJsonl({
          model: url.searchParams.get('model') || undefined,
          flag: url.searchParams.get('flag') || undefined,
          reviewTag: url.searchParams.get('reviewTag') || undefined,
          q: url.searchParams.get('q') || undefined,
        });
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': 'attachment; filename="eval-baseline.jsonl"',
          'Cache-Control': 'no-store',
        });
        res.end(content);
        return;
      }

      if (
        await handleSystemRoutes(req, res, url, {
          rootDir: deps.rootDir,
          getConfig: deps.getConfig,
          setConfig: deps.setConfig,
          brainManager: deps.runtime,
          evalStore: deps.evalStore,
          extensionRegistry: deps.extensionRegistry,
          evolutionStore: deps.evolutionStore,
          evolutionRunner: deps.evolutionRunner,
          scheduler: deps.scheduler,
          onHotReload: deps.onHotReload,
          onEvolutionChange: broadcastEvolution,
          readJsonBody,
          sendJson,
        })
      ) {
        return;
      }

      if (
        await handleLifeRoutes(req, res, url, {
          getForegroundTurnId: () => deps.runtime.getActiveTurn?.()?.turnId || '',
          getSecrets: () => collectConfigSecrets(deps.getConfig(), deps.consoleToken),
          memoryStore: deps.memoryStore,
          rootDir: deps.rootDir,
          getConfig: deps.getConfig,
          setConfig: deps.setConfig,
          evalStore: deps.evalStore,
          lifeStore: deps.lifeStore,
          lifeRunner: deps.lifeRunner,
          qqChannel: deps.qqChannel,
          mediaService: deps.mediaService,
          scheduler: deps.scheduler,
          onLifeChange: broadcastLife,
          readJsonBody,
          sendJson,
        })
      ) {
        return;
      }

      if (
        await handleWebSearchRoutes(req, res, url, {
          rootDir: deps.rootDir,
          getConfig: deps.getConfig,
          setConfig: deps.setConfig,
          webSearch: deps.webSearch,
          getSecrets: () => collectConfigSecrets(deps.getConfig(), deps.consoleToken),
          readJsonBody,
          sendJson,
        })
      ) {
        return;
      }

      if (
        await handleMemoryRoutes(req, res, url, {
          lifeStore: deps.lifeStore,
          rootDir: deps.rootDir,
          getConfig: deps.getConfig,
          setConfig: deps.setConfig,
          memoryStore: deps.memoryStore,
          qqChannel: deps.qqChannel,
          scheduler: deps.scheduler,
          readJsonBody,
          sendJson,
        })
      ) {
        return;
      }

      // Check QQ actor permissions before falling through to card and media routes.
      if (
        await handleQQRoutes(req, res, url, {
          rootDir: deps.rootDir,
          getConfig: deps.getConfig,
          setConfig: deps.setConfig,
          qqChannel: deps.qqChannel,
          scheduler: deps.scheduler,
          decisionGate: deps.decisionGate,
          readJsonBody,
          sendJson,
        })
      ) {
        return;
      }

      if (
        await handleMediaRoutes(req, res, url, {
          audioInput: deps.audioInput,
          scheduler: deps.scheduler,
          lifeStore: deps.lifeStore,
          lifeRunner: deps.lifeRunner,
          qqChannel: deps.qqChannel,
          getConfig: deps.getConfig,
          mediaService: deps.mediaService,
          cardService: deps.cardService,
          marketStickers: deps.marketStickers,
          getMediaRoot: () => deps.qqChannel?.getMediaHost().getNativeQQ()?.mediaRoot || '',
          readJsonBody,
          sendJson,
        })
      ) {
        return;
      }

      sendJson(res, 404, { error: '接口不存在' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  server.on('close', () => {
    clearInterval(keepalive);
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
  });

  return server;
}
