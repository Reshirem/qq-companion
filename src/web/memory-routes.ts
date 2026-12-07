import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { saveConfig, type CompanionConfig, type MemoryConfig } from '../config.ts';
import {
  normalizeMemoryBaseUrl,
  normalizeMemoryNamespace,
  type AMemorixGateway,
} from '../memory/a-memorix.ts';
import type { AMemorixServiceManager } from '../memory/service.ts';
import type { PeopleStore } from '../qq/people.ts';

export interface MemoryRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  peopleStore?: PeopleStore;
  memoryGateway?: AMemorixGateway;
  memoryService?: AMemorixServiceManager;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function resolveLegacyPeopleInfo(rootDir: string, cfg: CompanionConfig): { available: boolean; count: number; path: string } {
  const candidate = path.resolve(rootDir, cfg.qq.ntqqStateDir || './state', 'qq-people.json');
  const localPath = path.resolve(rootDir, 'state', 'qq-people.json');
  if (candidate === localPath || !fs.existsSync(candidate)) {
    return { available: false, count: 0, path: '' };
  }
  try {
    let raw = fs.readFileSync(candidate, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw) as { version?: number; people?: unknown[] };
    if (parsed?.version === 1 && Array.isArray(parsed.people)) {
      return { available: true, count: parsed.people.length, path: candidate };
    }
  } catch {}
  return { available: false, count: 0, path: '' };
}

export async function handleMemoryRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: MemoryRouteContext,
): Promise<boolean> {
  const { pathname } = url;

  // --- People Profile routes ---
  if (pathname === '/api/people' || pathname.startsWith('/api/people/')) {
    if (!ctx.peopleStore) {
      ctx.sendJson(res, 503, { error: '人物画像库未初始化' });
      return true;
    }
    const cfg = ctx.getConfig();

    if (req.method === 'GET' && pathname === '/api/people') {
      const mode = url.searchParams.get('mode') || '';
      if (mode === 'agent') {
        const data = ctx.peopleStore.searchForAgent({
          userId: url.searchParams.get('userId') || undefined,
          query: url.searchParams.get('q') || undefined,
          key: url.searchParams.get('key') || undefined,
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
          ownerQQ: cfg.qq.ownerQQ,
        });
        ctx.sendJson(res, 200, data);
        return true;
      }
      const data = ctx.peopleStore.list({
        query: url.searchParams.get('q') || '',
        key: url.searchParams.get('key') || '',
        onlyNamed: url.searchParams.get('onlyNamed') === 'true',
        confirmedOnly: url.searchParams.get('confirmedOnly') === 'true',
        offset: url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : 0,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 100,
      });
      const legacy = resolveLegacyPeopleInfo(ctx.rootDir, cfg);
      ctx.sendJson(res, 200, { ...data, ownerQQ: cfg.qq.ownerQQ, legacyImport: { available: legacy.available, count: legacy.count } });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/people/agent-upsert') {
      const body = await ctx.readJsonBody(req);
      const result = ctx.peopleStore.upsertByAgent({
        userId: body.userId as string | number,
        name: typeof body.name === 'string' ? body.name : undefined,
        addAliases: body.addAliases,
        removeAliases: body.removeAliases,
        relation: typeof body.relation === 'string' ? body.relation : undefined,
        impression: typeof body.impression === 'string' ? body.impression : undefined,
        ownerQQ: cfg.qq.ownerQQ,
      });
      ctx.sendJson(res, 200, result);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/people/save') {
      const body = await ctx.readJsonBody(req);
      const person = ctx.peopleStore.saveManual({
        id: typeof body.id === 'string' ? body.id : undefined,
        userIds: body.userIds,
        name: typeof body.name === 'string' ? body.name : undefined,
        aliases: body.aliases,
        relation: typeof body.relation === 'string' ? body.relation : undefined,
        impression: typeof body.impression === 'string' ? body.impression : undefined,
        confirmed: typeof body.confirmed === 'boolean' ? body.confirmed : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, person });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/people/merge') {
      const body = await ctx.readJsonBody(req);
      const person = ctx.peopleStore.mergePeople(String(body.targetId ?? ''), String(body.sourceId ?? ''));
      ctx.sendJson(res, 200, { ok: true, person });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/people/delete') {
      const body = await ctx.readJsonBody(req);
      const deleted = ctx.peopleStore.deletePerson(String(body.id ?? ''));
      ctx.sendJson(res, 200, { ok: true, deleted });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/people/import-legacy') {
      const legacy = resolveLegacyPeopleInfo(ctx.rootDir, cfg);
      if (!legacy.available || !legacy.path) {
        ctx.sendJson(res, 404, { error: '未检测到可导入的旧 qq-people.json 文件' });
        return true;
      }
      const result = ctx.peopleStore.importFromFile(legacy.path);
      ctx.sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    return false;
  }

  // --- Long-Term Memory (A_Memorix) routes ---
  if (pathname.startsWith('/api/memory/')) {
    if (!ctx.memoryGateway) {
      ctx.sendJson(res, 503, { error: '长期记忆网关未初始化' });
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/memory/status') {
      ctx.sendJson(res, 200, ctx.memoryGateway.getStatus());
      return true;
    }

    if (req.method === 'GET' && pathname === '/api/memory/service') {
      if (!ctx.memoryService) {
        ctx.sendJson(res, 503, { error: '本地记忆服务管理器未初始化' });
        return true;
      }
      ctx.sendJson(res, 200, await ctx.memoryService.getStatus());
      return true;
    }

    if (req.method === 'POST' && (pathname === '/api/memory/service/start' || pathname === '/api/memory/service/stop' || pathname === '/api/memory/service/restart')) {
      if (!ctx.memoryService) {
        ctx.sendJson(res, 503, { error: '本地记忆服务管理器未初始化' });
        return true;
      }
      const service = pathname.endsWith('/start')
        ? await ctx.memoryService.start()
        : pathname.endsWith('/stop')
          ? await ctx.memoryService.stop()
          : await ctx.memoryService.restart();
      ctx.sendJson(res, 200, { ok: true, service });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/config') {
      const body = await ctx.readJsonBody(req);
      const cfg = ctx.getConfig();
      const prev = cfg.memory;

      const nextBaseUrl = body.baseUrl !== undefined ? normalizeMemoryBaseUrl(body.baseUrl) : prev.baseUrl;
      const nextNamespace = body.namespace !== undefined ? normalizeMemoryNamespace(body.namespace) : prev.namespace;
      const nextApiKeyEnv = body.apiKeyEnv !== undefined ? String(body.apiKeyEnv ?? '').trim() : prev.apiKeyEnv;
      if (nextApiKeyEnv && !ENV_RE.test(nextApiKeyEnv)) {
        ctx.sendJson(res, 400, { error: '环境变量名格式无效' });
        return true;
      }

      let nextApiKey = prev.apiKey;
      if (body.clearApiKey === true) nextApiKey = '';
      else if (typeof body.apiKey === 'string' && body.apiKey.trim()) nextApiKey = body.apiKey.trim();

      const rawTimeout = Number(body.timeoutMs);
      const nextTimeout = Number.isFinite(rawTimeout)
        ? Math.max(1_000, Math.min(120_000, Math.round(rawTimeout)))
        : prev.timeoutMs;

      const nextMemory: MemoryConfig = {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : prev.enabled,
        baseUrl: nextBaseUrl,
        namespace: nextNamespace,
        apiKey: nextApiKey,
        apiKeyEnv: nextApiKeyEnv,
        timeoutMs: nextTimeout,
      };
      const nextCfg: CompanionConfig = { ...cfg, memory: nextMemory };
      ctx.setConfig(nextCfg);
      saveConfig(ctx.rootDir, nextCfg);
      ctx.sendJson(res, 200, { ok: true, memory: ctx.memoryGateway.getStatus() });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/test') {
      const body = await ctx.readJsonBody(req);
      const override: Partial<MemoryConfig> = {};
      if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) override.baseUrl = body.baseUrl.trim();
      if (typeof body.namespace === 'string' && body.namespace.trim()) override.namespace = body.namespace.trim();
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) override.apiKey = body.apiKey.trim();
      if (typeof body.apiKeyEnv === 'string') override.apiKeyEnv = body.apiKeyEnv.trim();
      if (body.timeoutMs !== undefined && Number.isFinite(Number(body.timeoutMs))) override.timeoutMs = Number(body.timeoutMs);
      const result = await ctx.memoryGateway.testConnectivity(override);
      ctx.sendJson(res, 200, result);
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/search') {
      const body = await ctx.readJsonBody(req);
      const result = await ctx.memoryGateway.search({
        query: typeof body.query === 'string' ? body.query : undefined,
        limit: body.limit !== undefined ? Number(body.limit) : undefined,
        origin: typeof body.origin === 'string' && body.origin ? body.origin : undefined,
        mode: typeof body.mode === 'string' && body.mode ? body.mode : undefined,
        timeStart: typeof body.timeStart === 'string' && body.timeStart ? body.timeStart : undefined,
        timeEnd: typeof body.timeEnd === 'string' && body.timeEnd ? body.timeEnd : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, result });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/save') {
      const body = await ctx.readJsonBody(req);
      const result = await ctx.memoryGateway.save({
        content: String(body.content ?? ''),
        origin: typeof body.origin === 'string' ? body.origin : undefined,
        metadata: body.metadata && typeof body.metadata === 'object' ? (body.metadata as Record<string, unknown>) : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        participants: Array.isArray(body.participants) ? body.participants.map(String) : undefined,
        observedAt: typeof body.observedAt === 'string' ? body.observedAt : undefined,
        externalId: typeof body.externalId === 'string' ? body.externalId : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, result });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/read') {
      const body = await ctx.readJsonBody(req);
      const result = await ctx.memoryGateway.read({
        memoryId: typeof body.memoryId === 'string' ? body.memoryId : undefined,
        externalId: typeof body.externalId === 'string' ? body.externalId : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, result });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/replace') {
      const body = await ctx.readJsonBody(req);
      const result = await ctx.memoryGateway.replace({
        memoryId: typeof body.memoryId === 'string' ? body.memoryId : undefined,
        memoryIds: body.memoryIds as string | string[] | undefined,
        content: String(body.content ?? ''),
        origin: typeof body.origin === 'string' ? body.origin : undefined,
        metadata: body.metadata && typeof body.metadata === 'object' ? (body.metadata as Record<string, unknown>) : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        participants: Array.isArray(body.participants) ? body.participants.map(String) : undefined,
        observedAt: typeof body.observedAt === 'string' ? body.observedAt : undefined,
        externalId: typeof body.externalId === 'string' ? body.externalId : undefined,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, result });
      return true;
    }

    if (req.method === 'POST' && pathname === '/api/memory/forget') {
      const body = await ctx.readJsonBody(req);
      const result = await ctx.memoryGateway.remove({
        memoryId: String(body.memoryId ?? ''),
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, result });
      return true;
    }
  }

  return false;
}
