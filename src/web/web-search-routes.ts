import type { IncomingMessage, ServerResponse } from 'node:http';
import { saveConfig, type CompanionConfig, type WebSearchConfig } from '../config.ts';
import type { WebSearchService } from '../web-search/service.ts';
import { readPublicImage } from '../media/public-image.ts';
import { normalizeImageForModel } from '../media/normalize.ts';

export interface WebSearchRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  webSearch?: WebSearchService;
  getSecrets?: () => readonly string[];
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

export async function handleWebSearchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: WebSearchRouteContext,
): Promise<boolean> {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/web')) return false;

  if (!ctx.webSearch) {
    ctx.sendJson(res, 503, { error: '联网查资料服务未初始化' });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/web/status') {
    ctx.sendJson(res, 200, ctx.webSearch.getStatus());
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/web/config') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const prev = cfg.webSearch;

    const tavilyEnv = body.tavilyApiKeyEnv !== undefined ? String(body.tavilyApiKeyEnv ?? '').trim() : prev.tavilyApiKeyEnv;
    const deepseekEnv = body.deepseekApiKeyEnv !== undefined ? String(body.deepseekApiKeyEnv ?? '').trim() : prev.deepseekApiKeyEnv;
    if ((tavilyEnv && !ENV_RE.test(tavilyEnv)) || (deepseekEnv && !ENV_RE.test(deepseekEnv))) {
      ctx.sendJson(res, 400, { error: '环境变量名格式无效' });
      return true;
    }

    let nextTavilyKey = prev.tavilyApiKey;
    if (body.clearTavilyApiKey === true) nextTavilyKey = '';
    else if (typeof body.tavilyApiKey === 'string' && body.tavilyApiKey.trim()) nextTavilyKey = body.tavilyApiKey.trim();

    let nextDeepseekKey = prev.deepseekApiKey;
    if (body.clearDeepseekApiKey === true) nextDeepseekKey = '';
    else if (typeof body.deepseekApiKey === 'string' && body.deepseekApiKey.trim()) nextDeepseekKey = body.deepseekApiKey.trim();

    const nextBase = typeof body.deepseekBaseUrl === 'string' && body.deepseekBaseUrl.trim()
      ? body.deepseekBaseUrl.trim().replace(/\/+$/, '')
      : prev.deepseekBaseUrl;
    if (nextBase) {
      let u: URL;
      try { u = new URL(nextBase); } catch {
        ctx.sendJson(res, 400, { error: 'DeepSeek 搜索接口地址无效' });
        return true;
      }
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
        ctx.sendJson(res, 400, { error: 'DeepSeek 搜索接口地址仅支持无凭据 http/https' });
        return true;
      }
    }

    const nextWebSearch: WebSearchConfig = {
      enabled: typeof body.enabled === 'boolean' ? body.enabled : prev.enabled,
      priority: body.priority === 'deepseek-first' ? 'deepseek-first' : (body.priority === 'tavily-first' ? 'tavily-first' : prev.priority),
      tavilyApiKey: nextTavilyKey,
      tavilyApiKeyEnv: tavilyEnv,
      deepseekApiKey: nextDeepseekKey,
      deepseekApiKeyEnv: deepseekEnv,
      deepseekBaseUrl: nextBase,
      deepseekModel: typeof body.deepseekModel === 'string' && body.deepseekModel.trim()
        ? body.deepseekModel.trim().slice(0, 120)
        : prev.deepseekModel,
      bingFallback: typeof body.bingFallback === 'boolean' ? body.bingFallback : prev.bingFallback,
      maxResults: clampInt(body.maxResults, prev.maxResults, 1, 10),
      maxFetchChars: clampInt(body.maxFetchChars, prev.maxFetchChars, 1_000, 12_000),
      timeoutMs: clampInt(body.timeoutMs, prev.timeoutMs, 3_000, 60_000),
    };

    const nextCfg: CompanionConfig = { ...cfg, webSearch: nextWebSearch };
    ctx.setConfig(nextCfg);
    saveConfig(ctx.rootDir, nextCfg);
    ctx.webSearch.clearCache();
    ctx.sendJson(res, 200, { ok: true, webSearch: ctx.webSearch.getStatus() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/web/test') {
    const body = await ctx.readJsonBody(req);
    const override: Partial<WebSearchConfig> = {};
    if (body.priority === 'tavily-first' || body.priority === 'deepseek-first') override.priority = body.priority;
    if (typeof body.tavilyApiKey === 'string' && body.tavilyApiKey.trim()) override.tavilyApiKey = body.tavilyApiKey.trim();
    if (typeof body.tavilyApiKeyEnv === 'string') override.tavilyApiKeyEnv = body.tavilyApiKeyEnv.trim();
    if (typeof body.deepseekApiKey === 'string' && body.deepseekApiKey.trim()) override.deepseekApiKey = body.deepseekApiKey.trim();
    if (typeof body.deepseekApiKeyEnv === 'string') override.deepseekApiKeyEnv = body.deepseekApiKeyEnv.trim();
    if (typeof body.deepseekBaseUrl === 'string' && body.deepseekBaseUrl.trim()) override.deepseekBaseUrl = body.deepseekBaseUrl.trim();
    if (typeof body.deepseekModel === 'string' && body.deepseekModel.trim()) override.deepseekModel = body.deepseekModel.trim();
    if (typeof body.bingFallback === 'boolean') override.bingFallback = body.bingFallback;
    const result = await ctx.webSearch.testConnectivity(override);
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/web/search') {
    const body = await ctx.readJsonBody(req);
    const result = await ctx.webSearch.search({
      query: String(body.query ?? ''),
      maxResults: body.maxResults != null ? Number(body.maxResults) : undefined,
      topic: body.topic === 'news' ? 'news' : 'general',
      timeRange: typeof body.timeRange === 'string' ? body.timeRange : undefined,
    });
    ctx.sendJson(res, 200, { ok: true, result });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/web/fetch') {
    const body = await ctx.readJsonBody(req);
    if (body.image === true) {
      const { enabled, timeoutMs } = ctx.getConfig().webSearch;
      if (!enabled) throw Error('联网查资料未启用');
      const bytes = await readPublicImage(String(body.url ?? ''), {secrets:ctx.getSecrets?.(),timeoutMs});
      const image = await normalizeImageForModel(bytes,'image/png');
      if (!image.ok || !image.buffer) throw Error('网络参考图预览失败');
      ctx.sendJson(res,200,{ ok:true, image:{data:image.buffer.toString('base64'),mimeType:image.mimeType} });
      return true;
    }
    const result = await ctx.webSearch.fetchPage({
      url: String(body.url ?? ''),
      maxChars: body.maxChars != null ? Number(body.maxChars) : undefined,
    });
    ctx.sendJson(res, 200, { ok: true, result });
    return true;
  }

  return false;
}
