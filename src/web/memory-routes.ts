import type { LifeStore } from '../life/store.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { saveConfig, type CompanionConfig, type MemoryConfig } from '../config.ts';
import { MEMORY_SOFT_LIMITS, parseMemoryTarget, parsePersonFrontmatter, type MemoryStore } from '../memory/store.ts';
import { resolveRequestTrust } from './mcp-context.ts';
import type { AttentionScheduler } from '../scheduler/attention.ts';

const QQ_SCOPE = /^(?:group|private):[1-9]\d{4,19}$/;

export interface MemoryRouteQQChannelLike {
  isKeyAllowed?(key: string): boolean;
  getScopeDisplayName?(scopeKey: string): string;
  getKnownUserDisplayName?(userId: string): string;
}

export interface MemoryRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  memoryStore?: MemoryStore;
  lifeStore?: LifeStore;
  qqChannel?: MemoryRouteQQChannelLike;
  scheduler?: AttentionScheduler;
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
      const trust = resolveRequestTrust(req, ctx.scheduler);
      const external = trust.trustTier === 'external';
      if (external && !QQ_SCOPE.test(trust.sourceScope)) {
        ctx.sendJson(res, 403, { error: '缺少当前场合来源' });
        return true;
      }
      const effectiveScope = (value: unknown) => external ? trust.sourceScope :
        typeof value === 'string' && value.trim() ? value.trim() : undefined;
      const qqForeground = trust.actor === 'foreground' && QQ_SCOPE.test(trust.sourceScope);
      const readScope = (value: unknown, recall: unknown, target?: string) => {
        if (recall === undefined) {
          const explicit = effectiveScope(value);
          if (explicit || !qqForeground) return explicit;
          return target && QQ_SCOPE.test(target) ? target : trust.sourceScope;
        }
        if (!qqForeground ||
            typeof recall !== 'string' || !QQ_SCOPE.test(recall) || !ctx.qqChannel?.isKeyAllowed?.(recall)) {
          throw new Error('仅 QQ 前台可主动回想一个允许访问的会话');
        }
        return recall;
      };
      if (req.method === 'GET' && pathname === '/api/memory/status') {
        ctx.sendJson(res, 200, external ? { enabled:ctx.getConfig().memory.enabled, scope:trust.sourceScope } : ctx.memoryStore.getStatus());
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/config') {
        if (external) throw new Error('外部回合不能修改记忆配置');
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
        const scope = readScope(url.searchParams.get('scope'), url.searchParams.get('recallScope') ?? undefined);
        const bypassEnabled = !external && url.searchParams.get('admin') === '1';
        const items = ctx.memoryStore.listIndex({ scope, bypassEnabled }).map((item) => {
          const title = resolveDocTitle(item, ctx.qqChannel);
          return title ? { ...item, title } : item;
        });
        ctx.sendJson(res, 200, {
          ok: true,
          result: { scope: scope || '', items, softLimits: MEMORY_SOFT_LIMITS,
            sources: bypassEnabled ? ctx.lifeStore?.listMemoryScopeCursors()
              .filter(row => !scope || row.sourceKey === scope)
              .map(({sourceKey, updatedAt}) => ({sourceKey, updatedAt})) : undefined },
          status: external ? undefined : ctx.memoryStore.getStatus(),
        });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/read') {
        const body = await ctx.readJsonBody(req);
        const target = String(body.target ?? '').trim();
        const scope = readScope(body.scope, body.recallScope, target);
        if (external || body.recallScope !== undefined) {
          const info = parseMemoryTarget(target);
          if (info.kind === 'self') throw new Error('场合查询不能访问私人自我记忆');
          if (info.kind === 'scope' && info.scopeKey !== scope) throw new Error('目标场合与查询范围不一致');
        }
        const rawResult = ctx.memoryStore.readTarget({
          target,
          scope,
          bypassEnabled: !external && body.admin === true,
        });
        const title = resolveDocTitle(rawResult, ctx.qqChannel);
        const result = title ? { ...rawResult, title } : rawResult;
        ctx.sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/search') {
        const body = await ctx.readJsonBody(req);
        const scope = readScope(body.scope, body.recallScope);
        const kind = typeof body.kind === 'string' && body.kind ? body.kind : undefined;
        if (external && kind === 'self') throw new Error('外部回合不能检索私人自我记忆');
        const result = ctx.memoryStore.search({
          query: String(body.query ?? ''),
          scope,
          kind,
          limit: body.limit !== undefined ? Number(body.limit) : undefined,
          bypassEnabled: !external && body.admin === true,
        });
        ctx.sendJson(res, 200, { ok: true, result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/note') {
        const body = await ctx.readJsonBody(req);
        const target = String(body.target ?? '').trim();
        if (body.recallScope !== undefined) throw new Error('recallScope 只用于读取记忆');
        const scope = effectiveScope(body.scope);
        if (external) {
          const { kind } = parseMemoryTarget(target);
          if (kind !== 'person' && kind !== 'diary') throw new Error('外部回合只能追加人物场合小节或当前场合月记');
        }
        const result = ctx.memoryStore.appendNote({
          target,
          text: String(body.text ?? ''),
          scope,
        });
        ctx.sendJson(res, 200, { ok: true, result: external ? { target: result.target, scope, saved: true } : result });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/write') {
        if (external) throw new Error('外部回合不能整页覆盖长期记忆');
        const body = await ctx.readJsonBody(req);
        const target = String(body.relPath ?? body.target ?? '').trim();
        const doc = ctx.memoryStore.writeDoc(target, String(body.content ?? ''), { bypassEnabled: true });
        ctx.sendJson(res, 200, { ok: true, doc, memory: ctx.memoryStore.getStatus() });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/delete') {
        if (external) throw new Error('外部回合不能删除长期记忆');
        const body = await ctx.readJsonBody(req);
        const target = String(body.relPath ?? body.target ?? '').trim();
        const deleted = ctx.memoryStore.deleteDoc(target);
        ctx.sendJson(res, 200, { ok: true, deleted, memory: ctx.memoryStore.getStatus() });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/memory/reindex') {
        if (external) throw new Error('外部回合不能重建长期记忆索引');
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
