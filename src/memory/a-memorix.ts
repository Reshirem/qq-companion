import crypto from 'node:crypto';
import { resolveMemoryApiKey, type CompanionConfig, type MemoryConfig } from '../config.ts';

export type MemoryOrigin = 'qq' | 'assistant';
export type MemorySearchMode = 'SEARCH_MODE_SEARCH' | 'SEARCH_MODE_TIME' | 'SEARCH_MODE_HYBRID';

export interface MemoryHit {
  memoryId: string;
  kind: string;
  title: string;
  content: string;
  score: number;
  source: string;
  metadata: Record<string, unknown>;
}

export interface MemorySearchResult {
  summary: string;
  hits: MemoryHit[];
  degraded: boolean;
  retrievalReady: boolean;
  retrievalMode: string;
}

export interface MemoryRecord {
  memoryId: string;
  externalId: string;
  sourceType: string;
  source: string;
  content: string;
  metadata: Record<string, unknown>;
  tags: string[];
  participants: string[];
  createdAt: string | null;
  updatedAt: string | null;
  observedAt: string | null;
  validFrom: string | null;
  validTo: string | null;
}

export interface MemoryStatusSnapshot {
  enabled: boolean;
  configured: boolean;
  baseUrl: string;
  namespace: string;
  hasApiKey: boolean;
  keySource: 'config' | 'env' | 'none';
  matchedEnv: string;
  hasSavedConfigKey: boolean;
  apiKeyEnv: string;
  timeoutMs: number;
  error: string;
}

const ORIGINS = new Set<MemoryOrigin>(['qq', 'assistant']);
const SEARCH_MODES = new Set<MemorySearchMode>(['SEARCH_MODE_SEARCH', 'SEARCH_MODE_TIME', 'SEARCH_MODE_HYBRID']);
const NAMESPACE_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export function normalizeMemoryBaseUrl(value: unknown): string {
  const url = new URL(String(value || 'http://127.0.0.1:8080').trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('A_Memorix 地址只允许 HTTP 或 HTTPS');
  }
  if (url.username || url.password) {
    throw new Error('A_Memorix 地址不能包含用户名或密码');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

export function normalizeMemoryNamespace(value: unknown): string {
  const ns = String(value || '').trim();
  if (!NAMESPACE_RE.test(ns)) {
    throw new Error('A_Memorix namespace 必须是 1～128 位小写 ASCII 字母/数字开头，含字母数字点下划线横线');
  }
  return ns;
}

export function validMemoryId(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0 && id.trim().length <= 300 && !/placeholder|see\s+summary/i.test(id);
}

function uniqueStrings(items: unknown[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function extractSupersededIds(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const m = metadata as Record<string, unknown>;
  const raw = [m.supersedes, m.supersededIds].flat();
  return uniqueStrings(raw.filter((v): v is string => typeof v === 'string').flatMap((s) => s.split(',')));
}

function parseOrigin(value: unknown, fallback: MemoryOrigin = 'assistant'): MemoryOrigin {
  const v = String(value || fallback).trim().toLowerCase() as MemoryOrigin;
  if (!ORIGINS.has(v)) throw new Error('记忆来源只能是 qq 或 assistant');
  return v;
}

function parseSearchMode(value: unknown): MemorySearchMode {
  const v = String(value || 'SEARCH_MODE_SEARCH').trim().toUpperCase() as MemorySearchMode;
  if (!SEARCH_MODES.has(v)) {
    throw new Error('记忆检索模式只能是 SEARCH_MODE_SEARCH、SEARCH_MODE_TIME 或 SEARCH_MODE_HYBRID');
  }
  return v;
}

function normalizeLimit(value: unknown, fallback = 8, max = 50): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

function parseReplacementTargets(memoryId: unknown, memoryIds: unknown): string[] {
  if (memoryId !== undefined && memoryIds !== undefined) {
    throw new Error('请只填写 memoryId 或 memoryIds 之一');
  }
  let raw = memoryIds ?? memoryId;
  if (typeof raw === 'string' && raw.trim().startsWith('[') && raw.trim().endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) raw = parsed;
    } catch {}
  }
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.every(validMemoryId)) {
    throw new Error('请提供真实 memoryId，不能使用空值或占位符');
  }
  const targets = [...new Set(list.map((id) => id.trim()))];
  if (!targets.length || targets.length > 10) {
    throw new Error('一次只能合并或替换 1 至 10 个 memoryId');
  }
  return targets;
}

function extractSourceKeys(ctx: unknown): string[] {
  if (typeof ctx !== 'string') return [];
  return [...new Set(ctx.match(/\b(?:group|private):\d+\b/g) ?? [])];
}

function buildReplacementMetadata(
  records: MemoryRecord[],
  metadata: Record<string, unknown>,
  origin: MemoryOrigin,
  targets: string[],
): Record<string, unknown> {
  const ancestors = uniqueStrings(records.flatMap((r) => extractSupersededIds(r.metadata))).filter((id) => !targets.includes(id));
  const merged: Record<string, unknown> = {
    ...records[0].metadata,
    ...metadata,
    supersedes: targets.length === 1 ? targets[0] : targets,
    evidenceReferences: uniqueStrings([
      ...records.flatMap((r) => (Array.isArray(r.metadata.evidenceReferences) ? r.metadata.evidenceReferences : [])),
      ...(Array.isArray(metadata.evidenceReferences) ? metadata.evidenceReferences : []),
    ]).slice(0, 20),
  };
  delete merged.supersededIds;
  if (ancestors.length) merged.supersededIds = ancestors;

  const contexts: unknown[] = records.map((r) => r.metadata.sourceContext);
  if (Object.hasOwn(metadata, 'sourceContext')) contexts.push(metadata.sourceContext);
  const keyLists = contexts.map(extractSourceKeys);

  if (targets.length === 1) {
    const origKeys = keyLists[0];
    const nextKeys = keyLists[keyLists.length - 1];
    if (origKeys.length === 1 && (nextKeys.length !== 1 || nextKeys[0] !== origKeys[0])) {
      throw new Error('替换记忆时请保留原有的 QQ 来源（group:群号 或 private:QQ号）');
    }
    return merged;
  }

  const involvesQQ =
    origin === 'qq' ||
    records.some((r) => String(r.metadata.origin || r.sourceType).trim().toLowerCase() === 'qq') ||
    keyLists.some((l) => l.length > 0);
  if (involvesQQ) {
    if (keyLists.some((l) => l.length === 0) || new Set(keyLists.flat()).size !== 1) {
      throw new Error('QQ 记忆只能合并相同来源的记录，请核实每条 sourceContext 中的 group:群号 或 private:QQ号');
    }
  }

  const notes = uniqueStrings(contexts.filter((c): c is string => typeof c === 'string').flatMap((c) => c.split('\n')));
  if (notes.length) merged.sourceContext = notes.join('\n');
  return merged;
}

function readErrorSnippet(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>;
    const errObj = p.error && typeof p.error === 'object' ? (p.error as Record<string, unknown>) : null;
    const msg = p.message ?? errObj?.message ?? p.error ?? p.detail;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 500);
  }
  return fallback;
}

export class AMemorixGateway {
  private readonly getConfig: () => CompanionConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly replacing = new Set<string>();

  constructor(opts: { getConfig: () => CompanionConfig; fetchImpl?: typeof fetch }) {
    this.getConfig = opts.getConfig;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private resolveEffective(override?: Partial<MemoryConfig>) {
    const mem: MemoryConfig = { ...this.getConfig().memory, ...(override ?? {}) };
    const keyInfo = resolveMemoryApiKey(mem);
    let baseUrl = '';
    let namespace = '';
    let configError = '';
    try {
      baseUrl = normalizeMemoryBaseUrl(mem.baseUrl);
      namespace = normalizeMemoryNamespace(mem.namespace || 'qq-companion');
    } catch (err) {
      configError = err instanceof Error ? err.message : String(err);
    }
    return {
      mem,
      enabled: mem.enabled === true,
      baseUrl,
      namespace,
      timeoutMs: Math.max(1_000, Math.min(120_000, Number(mem.timeoutMs) || 45_000)),
      apiKey: keyInfo.key,
      keySource: keyInfo.source,
      matchedEnv: keyInfo.matchedEnv,
      hasSavedConfigKey: Boolean(mem.apiKey.trim()),
      configError,
    };
  }

  getStatus(): MemoryStatusSnapshot {
    const eff = this.resolveEffective();
    const error = eff.configError || (eff.enabled && !eff.apiKey ? '尚未配置 A_Memorix API Key' : '');
    return {
      enabled: eff.enabled,
      configured: eff.enabled && !eff.configError && Boolean(eff.apiKey),
      baseUrl: eff.baseUrl || eff.mem.baseUrl,
      namespace: eff.namespace || eff.mem.namespace,
      hasApiKey: Boolean(eff.apiKey),
      keySource: eff.keySource,
      matchedEnv: eff.matchedEnv,
      hasSavedConfigKey: eff.hasSavedConfigKey,
      apiKeyEnv: eff.mem.apiKeyEnv,
      timeoutMs: eff.timeoutMs,
      error,
    };
  }

  private async request(
    operation: 'search' | 'ingest' | 'get' | 'delete',
    body: Record<string, unknown>,
    opts: { requestTimeoutMs?: number; allowMissing?: boolean; override?: Partial<MemoryConfig>; bypassEnabled?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const eff = this.resolveEffective(opts.override);
    if (!opts.bypassEnabled && !eff.enabled) {
      throw new Error('长期记忆未启用；请在 WebUI「长期记忆」或 config.json 开启 memory.enabled');
    }
    if (eff.configError) throw new Error(eff.configError);
    if (!eff.apiKey) throw new Error('长期记忆尚未配置 A_Memorix namespace API Key');

    const url = `${eff.baseUrl}/v1/namespaces/${encodeURIComponent(eff.namespace)}/memories:${operation}`;
    const timeout = Math.max(1_000, Math.min(eff.timeoutMs, Number(opts.requestTimeoutMs) || eff.timeoutMs));
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${eff.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new Error(`连接 A_Memorix Gateway 失败：${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`);
    }

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {}

    if (
      opts.allowMissing &&
      operation === 'get' &&
      res.status === 404 &&
      payload?.code === 'not_found' &&
      payload?.message === 'memory not found'
    ) {
      return { memory: null };
    }
    if (!res.ok) {
      throw new Error(`A_Memorix ${operation} 失败（HTTP ${res.status}）：${readErrorSnippet(payload, 'Gateway 未返回详细原因')}`);
    }
    if (payload && payload.ok === false) {
      throw new Error(`A_Memorix ${operation} 失败：${readErrorSnippet(payload, 'Gateway 返回失败状态')}`);
    }
    return payload ?? {};
  }

  private makeContext(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      agentId: 'qq-companion',
      requestId: crypto.randomUUID(),
      ...extra,
    };
  }

  async testConnectivity(override?: Partial<MemoryConfig>): Promise<{
    ok: boolean;
    latencyMs: number;
    baseUrl: string;
    namespace: string;
    retrievalReady?: boolean;
    retrievalMode?: string;
    sampleHits?: number;
    message: string;
  }> {
    const eff = this.resolveEffective(override);
    const started = Date.now();
    try {
      const payload = await this.request(
        'search',
        {
          context: this.makeContext(),
          query: 'connectivity check',
          limit: 1,
          mode: 'SEARCH_MODE_SEARCH',
          respectFilter: true,
        },
        { requestTimeoutMs: Math.min(10_000, eff.timeoutMs), override, bypassEnabled: true },
      );
      const hits = Array.isArray(payload.hits) ? payload.hits.length : 0;
      return {
        ok: true,
        latencyMs: Date.now() - started,
        baseUrl: eff.baseUrl,
        namespace: eff.namespace,
        retrievalReady: payload.retrievalReady !== false,
        retrievalMode: String(payload.retrievalMode || ''),
        sampleHits: hits,
        message: 'A_Memorix 连通正常',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        baseUrl: eff.baseUrl || eff.mem.baseUrl,
        namespace: eff.namespace || eff.mem.namespace,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async search(params: {
    query?: string;
    limit?: number;
    origin?: string;
    mode?: string;
    timeStart?: string;
    timeEnd?: string;
    requestTimeoutMs?: number;
  } = {}): Promise<MemorySearchResult> {
    const requestedLimit = normalizeLimit(params.limit, 8, 50);
    const filterOrigin = params.origin ? parseOrigin(params.origin) : '';
    const searchMode = parseSearchMode(params.mode);
    const query = String(params.query ?? '').trim().slice(0, 2000);
    if (searchMode !== 'SEARCH_MODE_TIME' && !query) {
      throw new Error('SEARCH_MODE_SEARCH 和 SEARCH_MODE_HYBRID 必须提供非空 query；仅按时间检索请使用 SEARCH_MODE_TIME');
    }
    if (searchMode !== 'SEARCH_MODE_SEARCH' && !params.timeStart && !params.timeEnd) {
      throw new Error('SEARCH_MODE_TIME 和 SEARCH_MODE_HYBRID 至少需要 timeStart 或 timeEnd');
    }

    const fetchLimit = Math.min(50, Math.max(requestedLimit + 10, filterOrigin ? requestedLimit * 4 : requestedLimit * 2));
    const payload = await this.request(
      'search',
      {
        context: this.makeContext(),
        query,
        limit: fetchLimit,
        mode: searchMode,
        ...(params.timeStart ? { timeStart: new Date(params.timeStart).toISOString() } : {}),
        ...(params.timeEnd ? { timeEnd: new Date(params.timeEnd).toISOString() } : {}),
        respectFilter: true,
      },
      { requestTimeoutMs: params.requestTimeoutMs },
    );

    const rawHits = Array.isArray(payload.hits) ? (payload.hits as Array<Record<string, unknown>>) : [];
    const superseded = new Set(
      rawHits.flatMap((h) => extractSupersededIds(h?.metadata).filter((id) => id !== String(h?.memoryId ?? ''))),
    );
    const seenContent = new Set<string>();
    const filtered = rawHits
      .filter((h) => {
        const meta = h?.metadata && typeof h.metadata === 'object' ? (h.metadata as Record<string, unknown>) : {};
        if (filterOrigin && String(meta.origin ?? '').toLowerCase() !== filterOrigin) return false;
        const mid = String(h?.memoryId ?? '');
        if (mid && superseded.has(mid)) return false;
        const normText = String(h?.content ?? '').trim().replace(/\s+/g, ' ');
        if (normText && seenContent.has(normText)) return false;
        if (normText) seenContent.add(normText);
        return true;
      })
      .slice(0, requestedLimit);

    const summary =
      filtered.length === rawHits.length
        ? String(payload.summary ?? '')
        : filtered
            .slice(0, 5)
            .map((h, i) => {
              const text = String(h?.content ?? '').trim().replace(/\s+/g, ' ');
              return `${i + 1}. ${text.length > 120 ? `${text.slice(0, 120)}...` : text}`;
            })
            .join('\n');

    return {
      summary,
      hits: filtered.map((h) => ({
        memoryId: String(h?.memoryId ?? ''),
        kind: String(h?.kind ?? ''),
        title: String(h?.title ?? ''),
        content: String(h?.content ?? ''),
        score: Number(h?.score ?? 0),
        source: String(h?.source ?? ''),
        metadata: h?.metadata && typeof h.metadata === 'object' ? (h.metadata as Record<string, unknown>) : {},
      })),
      degraded: payload.degraded === true,
      retrievalReady: payload.retrievalReady !== false,
      retrievalMode: String(payload.retrievalMode ?? ''),
    };
  }

  async save(params: {
    content: string;
    origin?: string;
    metadata?: Record<string, unknown>;
    tags?: string[];
    participants?: string[];
    observedAt?: string;
    externalId?: string;
  }): Promise<{ storedIds: string[]; skippedIds: string[]; warnings: string[]; relationExtractionJobId: string }> {
    const text = String(params.content ?? '').trim();
    if (!text) throw new Error('记忆内容不能为空');
    if (text.length > 20_000) throw new Error('记忆内容不能超过 20000 个字符');
    const source = parseOrigin(params.origin, 'assistant');
    const safeMetadata = params.metadata && typeof params.metadata === 'object' && !Array.isArray(params.metadata)
      ? params.metadata
      : {};
    const safeTags = Array.isArray(params.tags) ? params.tags.map((t) => String(t).slice(0, 80)).slice(0, 20) : [];
    const safeParticipants = Array.isArray(params.participants)
      ? params.participants.map((p) => String(p).slice(0, 120)).slice(0, 20)
      : [];
    const obsDate = params.observedAt ? new Date(params.observedAt) : new Date();
    if (!Number.isFinite(obsDate.getTime())) {
      throw new Error('observedAt 需要有效的 ISO 日期或时间，不确定时可省略');
    }
    const observed = obsDate.toISOString();

    const payload = await this.request('ingest', {
      context: this.makeContext({ idempotencyKey: crypto.randomUUID() }),
      externalId: String(params.externalId || `qq-companion:${source}:${crypto.randomUUID()}`),
      sourceType: source,
      text,
      participants: safeParticipants,
      observedAt: observed,
      tags: safeTags,
      metadata: { ...safeMetadata, origin: source, participants: safeParticipants, tags: safeTags, observedAt: observed },
      respectFilter: true,
    });
    const storedIds = Array.isArray(payload.storedIds) ? payload.storedIds : [];
    if (!storedIds.every(validMemoryId)) {
      throw new Error('A_Memorix 返回了无效的 storedIds，无法确认写入');
    }
    return {
      storedIds: storedIds.map((id) => id.trim()),
      skippedIds: Array.isArray(payload.skippedIds) ? payload.skippedIds.map(String) : [],
      warnings: Array.isArray(payload.warnings) ? payload.warnings.map(String) : [],
      relationExtractionJobId: String(payload.relationExtractionJobId ?? ''),
    };
  }

  async read(params: { memoryId?: string; externalId?: string }): Promise<MemoryRecord | null> {
    const mid = String(params.memoryId ?? '').trim();
    const ext = String(params.externalId ?? '').trim();
    if (!mid && !ext) throw new Error('必须提供 memoryId 或 externalId');
    if (mid && !validMemoryId(mid)) throw new Error('memoryId 格式无效或为占位符');

    const payload = await this.request(
      'get',
      {
        context: this.makeContext(),
        ...(mid ? { memoryId: mid } : { externalId: ext }),
      },
      { allowMissing: true },
    );
    const rec = payload.memory && typeof payload.memory === 'object' ? (payload.memory as Record<string, unknown>) : null;
    if (!rec) return null;
    const meta = rec.metadata && typeof rec.metadata === 'object' ? (rec.metadata as Record<string, unknown>) : {};
    return {
      memoryId: String(rec.memoryId ?? ''),
      externalId: String(rec.externalId ?? ''),
      sourceType: String(rec.sourceType ?? ''),
      source: String(rec.source ?? ''),
      content: String(rec.content ?? ''),
      metadata: meta,
      tags: Array.isArray(rec.tags) ? rec.tags.map(String) : (Array.isArray(meta.tags) ? meta.tags.map(String) : []),
      participants: Array.isArray(rec.participants)
        ? rec.participants.map(String)
        : (Array.isArray(meta.participants) ? meta.participants.map(String) : []),
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : null,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : null,
      observedAt: typeof rec.observedAt === 'string' ? rec.observedAt : null,
      validFrom: typeof rec.validFrom === 'string' ? rec.validFrom : null,
      validTo: typeof rec.validTo === 'string' ? rec.validTo : null,
    };
  }

  async remove(params: { memoryId: string; reason?: string }): Promise<{
    deletedCount: number;
    deletedMemoryIds: string[];
    operationId: string;
  }> {
    const id = String(params.memoryId ?? '').trim();
    if (!validMemoryId(id)) throw new Error('memoryId 不能为空或占位符');
    const payload = await this.request('delete', {
      context: this.makeContext({ idempotencyKey: crypto.randomUUID() }),
      memoryId: id,
      reason: String(params.reason ?? 'Removed by companion').slice(0, 500),
    });
    return {
      deletedCount: Number(payload.deletedCount ?? 0),
      deletedMemoryIds: Array.isArray(payload.deletedMemoryIds) ? payload.deletedMemoryIds.map(String) : [],
      operationId: String(payload.operationId ?? ''),
    };
  }

  async replace(params: {
    memoryId?: string;
    memoryIds?: string | string[];
    content: string;
    origin?: string;
    metadata?: Record<string, unknown>;
    tags?: string[];
    participants?: string[];
    observedAt?: string;
    externalId?: string;
    reason?: string;
  }): Promise<{
    memoryId: string;
    replacedIds: string[];
    oldMemoryRetained: boolean;
    retainedIds: string[];
    warning: string;
  }> {
    const targets = parseReplacementTargets(params.memoryId, params.memoryIds);
    if (targets.some((id) => this.replacing.has(id))) {
      throw new Error('目标记忆正在被替换，请稍后重新检索');
    }
    for (const id of targets) this.replacing.add(id);
    try {
      const records: MemoryRecord[] = [];
      for (const id of targets) {
        const rec = await this.read({ memoryId: id });
        if (!rec || rec.memoryId !== id) {
          throw new Error(`未找到要合并/替换的旧记忆：${id}（请先用 memory_search / memory_read 确认真实 memoryId）`);
        }
        records.push(rec);
      }
      const primary = records[0];
      const nextOrigin = parseOrigin(params.origin || primary.metadata.origin || primary.sourceType);
      const mergedMeta = buildReplacementMetadata(records, params.metadata ?? {}, nextOrigin, targets);
      const saved = await this.save({
        content: params.content,
        origin: nextOrigin,
        externalId: params.externalId,
        metadata: mergedMeta,
        participants: params.participants ?? uniqueStrings(records.flatMap((r) => r.participants)),
        tags: params.tags ?? uniqueStrings(records.flatMap((r) => r.tags)),
        observedAt: params.observedAt || primary.observedAt || undefined,
      });
      const newId = saved.storedIds[0]?.trim();
      if (!newId) throw new Error('新记忆未被 A_Memorix 接收，旧记录已保留');

      const replacedIds: string[] = [];
      const retainedIds: string[] = [];
      const warnings: string[] = [];
      for (const id of targets) {
        if (id === newId) continue;
        try {
          const removed = await this.remove({ memoryId: id, reason: params.reason || 'Replaced by updated memory' });
          if (!(removed.deletedCount > 0) || (removed.deletedMemoryIds.length && !removed.deletedMemoryIds.includes(id))) {
            throw new Error('Gateway 未确认删除');
          }
          replacedIds.push(id);
        } catch (err) {
          retainedIds.push(id);
          warnings.push(`新记录已保存，但旧记录 ${id} 未确认删除：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return {
        memoryId: newId,
        replacedIds,
        oldMemoryRetained: retainedIds.length > 0,
        retainedIds,
        warning: warnings.join('；'),
      };
    } finally {
      for (const id of targets) this.replacing.delete(id);
    }
  }
}
