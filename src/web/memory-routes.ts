import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { saveConfig, type CompanionConfig, type MemoryConfig } from '../config.ts';
import { MEMORY_SOFT_LIMITS, type MemoryStore } from '../memory/store.ts';
import type { PeopleStore } from '../qq/people.ts';

export interface MemoryRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  peopleStore?: PeopleStore;
  memoryStore?: MemoryStore;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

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

  // --- Long-Term Memory (local Markdown living notes + SQLite FTS5) routes ---
  if (pathname.startsWith('/api/memory/')) {
    if (!ctx.memoryStore) {
      ctx.sendJson(res, 503, { error: '长期记忆存储未初始化' });
      return true;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/memory/status') {
        ctx.sendJson(res, 200, ctx.memoryStore.getStatus());
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/config') {
        const body = await ctx.readJsonBody(req);
        const cfg = ctx.getConfig();
        const nextMemory: MemoryConfig = {
          enabled: typeof body.enabled === 'boolean' ? body.enabled : cfg.memory.enabled,
        };
        const nextCfg: CompanionConfig = { ...cfg, memory: nextMemory };
        ctx.setConfig(nextCfg);
        saveConfig(ctx.rootDir, nextCfg);
        ctx.sendJson(res, 200, { ok: true, memory: ctx.memoryStore.getStatus() });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/memory/index') {
        const scope = url.searchParams.get('scope') || undefined;
        const bypassEnabled = url.searchParams.get('admin') === '1';
        const items = ctx.memoryStore.listIndex({ scope, bypassEnabled });
        ctx.sendJson(res, 200, {
          ok: true,
          result: { scope: scope || '', items, softLimits: MEMORY_SOFT_LIMITS },
          status: ctx.memoryStore.getStatus(),
        });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/read') {
        const body = await ctx.readJsonBody(req);
        const result = ctx.memoryStore.readTarget({
          target: String(body.target ?? ''),
          scope: typeof body.scope === 'string' && body.scope ? body.scope : undefined,
          bypassEnabled: body.admin === true,
        });
        ctx.sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/search') {
        const body = await ctx.readJsonBody(req);
        const result = ctx.memoryStore.search({
          query: String(body.query ?? ''),
          scope: typeof body.scope === 'string' && body.scope ? body.scope : undefined,
          kind: typeof body.kind === 'string' && body.kind ? body.kind : undefined,
          limit: body.limit !== undefined ? Number(body.limit) : undefined,
          bypassEnabled: body.admin === true,
        });
        ctx.sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/note') {
        const body = await ctx.readJsonBody(req);
        const result = ctx.memoryStore.appendNote({
          target: String(body.target ?? ''),
          text: String(body.text ?? ''),
          scope: typeof body.scope === 'string' && body.scope ? body.scope : undefined,
        });
        ctx.sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/write') {
        const body = await ctx.readJsonBody(req);
        const target = String(body.relPath ?? body.target ?? '').trim();
        const doc = ctx.memoryStore.writeDoc(target, String(body.content ?? ''), { bypassEnabled: true });
        ctx.sendJson(res, 200, { ok: true, doc, memory: ctx.memoryStore.getStatus() });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/delete') {
        const body = await ctx.readJsonBody(req);
        const target = String(body.relPath ?? body.target ?? '').trim();
        const deleted = ctx.memoryStore.deleteDoc(target);
        ctx.sendJson(res, 200, { ok: true, deleted, memory: ctx.memoryStore.getStatus() });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/reindex') {
        const summary = ctx.memoryStore.syncIndex(true);
        ctx.sendJson(res, 200, { ok: true, ...summary, memory: ctx.memoryStore.getStatus() });
        return true;
      }
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  return false;
}
