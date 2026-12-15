import type { IncomingMessage, ServerResponse } from 'node:http';
import { saveConfig, type CompanionConfig, type MemoryConfig } from '../config.ts';
import { MEMORY_SOFT_LIMITS, parsePersonFrontmatter, type MemoryStore } from '../memory/store.ts';

export interface MemoryRouteQQChannelLike {
  getScopeDisplayName?(scopeKey: string): string;
  getKnownUserDisplayName?(userId: string): string;
}

export interface MemoryRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  memoryStore?: MemoryStore;
  qqChannel?: MemoryRouteQQChannelLike;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

function resolveDocTitle(
  doc: { kind: string; target: string; scopeKey?: string; title?: string; content?: string },
  qqChannel?: MemoryRouteQQChannelLike,
): string {
  if (doc.title) return doc.title;
  if (doc.kind === 'scope') {
    const key = doc.scopeKey || doc.target;
    return qqChannel?.getScopeDisplayName?.(key) || '';
  }
  if (doc.kind === 'person') {
    if (doc.content) {
      const fromFm = parsePersonFrontmatter(doc.content).meta.name;
      if (fromFm) return fromFm;
    }
    const uid = doc.target.startsWith('person:') ? doc.target.slice('person:'.length) : '';
    return uid ? (qqChannel?.getKnownUserDisplayName?.(uid) || '') : '';
  }
  return '';
}

export async function handleMemoryRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: MemoryRouteContext,
): Promise<boolean> {
  const { pathname } = url;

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
        const items = ctx.memoryStore.listIndex({ scope, bypassEnabled }).map((item) => {
          const title = resolveDocTitle(item, ctx.qqChannel);
          return title ? { ...item, title } : item;
        });
        ctx.sendJson(res, 200, {
          ok: true,
          result: { scope: scope || '', items, softLimits: MEMORY_SOFT_LIMITS },
          status: ctx.memoryStore.getStatus(),
        });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/read') {
        const body = await ctx.readJsonBody(req);
        const rawResult = ctx.memoryStore.readTarget({
          target: String(body.target ?? ''),
          scope: typeof body.scope === 'string' && body.scope ? body.scope : undefined,
          bypassEnabled: body.admin === true,
        });
        const title = resolveDocTitle(rawResult, ctx.qqChannel);
        const result = title ? { ...rawResult, title } : rawResult;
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
