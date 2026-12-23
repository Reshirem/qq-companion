import { resolveWebSearchKeys, type CompanionConfig, type WebSearchConfig, type WebSearchPriority } from '../config.ts';
import { publicImageUrl } from '../media/public-image.ts';

export type WebSearchProviderId = 'tavily' | 'deepseek' | 'bing';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet?: string;
  publishedAt?: string;
}

export interface WebSearchResponse {
  query: string;
  provider: WebSearchProviderId;
  fallbackUsed?: boolean;
  cached?: boolean;
  results: WebSearchResultItem[];
}

export interface WebFetchResponse {
  url: string;
  imageUrls?: string[];
  finalUrl?: string;
  title?: string;
  via: 'direct' | 'tavily-extract';
  truncated: boolean;
  chars: number;
  content: string;
}

export interface WebSearchStatusSnapshot {
  enabled: boolean;
  priority: WebSearchPriority;
  tavilyReady: boolean;
  tavilySource: 'config' | 'env' | 'none';
  tavilyMatchedEnv: string;
  hasSavedTavilyKey: boolean;
  tavilyApiKeyEnv: string;
  deepseekReady: boolean;
  deepseekSource: 'config' | 'env' | 'none';
  deepseekMatchedEnv: string;
  hasSavedDeepseekKey: boolean;
  deepseekApiKeyEnv: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
  bingFallback: boolean;
  maxResults: number;
  maxFetchChars: number;
  timeoutMs: number;
  activeChain: WebSearchProviderId[];
}

export interface WebSearchServiceOptions {
  getConfig: () => CompanionConfig;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 64;
const MAX_DIRECT_BYTES = 1_500_000;
const MIN_READABLE_HTML_CHARS = 120;
const MAX_REDIRECTS = 3;
const DEEPSEEK_SEARCH_TOOL_TYPE = 'web_search_20250305';
const VALID_TIME_RANGES = new Set(['day', 'week', 'month', 'year']);

function isPrivateOrLocalHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::' || host.startsWith('::ffff:')) return true;
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function normalizePublicUrl(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/#\d+$/, '');
  if (!/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    if (isPrivateOrLocalHost(u.hostname)) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function decodeHtmlEntities(text: string): string {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

function publicImageLinks(html: string, base: string) {
  const urls = new Set<string>();
  let budget = 2400;
  for (const match of html.matchAll(/<(meta|img|source)\b[^>]{1,4096}>/gi)) {
    const fields = new Map([...match[0].matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map(m=>[m[1].toLowerCase(),m[2] ?? m[3] ?? m[4]]));
    const meta = match[1].toLowerCase() === 'meta';
    if (meta && !/^(?:og:image(?::(?:url|secure_url))?|twitter:image(?::src)?)$/i.test(fields.get('property') || fields.get('name') || '')) continue;
    if (fields.get('width') === '1' && fields.get('height') === '1') continue;
    const variants = fields.get('srcset')?.split(',').map(value=>value.trim().split(/\s+/));
    const largest = variants?.sort((a,b)=>(parseFloat(b[1]) || 1) - (parseFloat(a[1]) || 1))[0]?.[0];
    const raw = meta ? fields.get('content') : largest || fields.get('data-src') ||
      (match[1].toLowerCase() === 'img' ? fields.get('src') : undefined);
    if (!raw || /(?:^|\/)1x1\.(?:png|gif)(?:[?#]|$)/i.test(raw)) continue;
    try {
      const url = publicImageUrl(new URL(decodeHtmlEntities(raw),base).href);
      if (urls.has(url) || url.length > budget) continue;
      urls.add(url);
      budget -= url.length;
      if (urls.size === 5) break;
    } catch { /* Not a public image candidate. */ }
  }
  return urls.size ? [...urls] : undefined;
}

export function extractReadableHtml(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 180) : '';
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const source = bodyMatch ? bodyMatch[1] : html;
  const cleaned = source
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|template|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

export function parseBingRss(xml: string, maxResults = 5): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const pickTag = (block: string, tag: string): string => {
    const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
    return m ? decodeHtmlEntities(m[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
  };
  for (const m of String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const url = normalizePublicUrl(pickTag(block, 'link'));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = pickTag(block, 'title').slice(0, 180);
    const snippet = pickTag(block, 'description').slice(0, 420);
    results.push({ title: title || url, url, ...(snippet ? { snippet } : {}) });
    if (results.length >= maxResults) break;
  }
  return results;
}

export function parseDeepSeekSearchResponse(payload: unknown, maxResults = 5): WebSearchResultItem[] {
  const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const blocks = Array.isArray(obj.content) ? (obj.content as Array<Record<string, unknown>>) : [];
  const resultBlocks = blocks.filter((b) => b?.type === 'web_search_tool_result');
  if (!resultBlocks.length) {
    throw new Error('DeepSeek 未返回 web_search_tool_result');
  }
  const snippets = new Map<string, string>();
  for (const block of blocks) {
    if (block?.type !== 'text' || !Array.isArray(block.citations)) continue;
    for (const cite of block.citations as Array<Record<string, unknown>>) {
      const url = normalizePublicUrl(cite?.url);
      if (!url || snippets.has(url)) continue;
      const text = String(cite?.cited_text ?? '').trim();
      if (text) snippets.set(url, text);
    }
  }
  const seen = new Set<string>();
  const results: WebSearchResultItem[] = [];
  for (const block of resultBlocks) {
    const items = Array.isArray(block.content) ? (block.content as Array<Record<string, unknown>>) : [];
    for (const item of items) {
      if (item?.type !== 'web_search_result') continue;
      const url = normalizePublicUrl(item.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = String(item.title ?? '').trim().slice(0, 180);
      const snippet = String(snippets.get(url) ?? '').trim().slice(0, 420);
      const publishedAt = item.page_age ? String(item.page_age).trim().slice(0, 40) : '';
      results.push({
        title: title || url,
        url,
        ...(snippet ? { snippet } : {}),
        ...(publishedAt ? { publishedAt } : {}),
      });
      if (results.length >= maxResults) return results;
    }
  }
  return results;
}

async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remain = maxBytes - total;
    if (remain <= 0) {
      try { await reader.cancel(); } catch {}
      break;
    }
    if (value.byteLength > remain) {
      chunks.push(value.subarray(0, remain));
      total += remain;
      try { await reader.cancel(); } catch {}
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

function buildProviderChain(ws: WebSearchConfig, tavilyKey: string, deepseekKey: string): WebSearchProviderId[] {
  const ordered: WebSearchProviderId[] = ws.priority === 'deepseek-first'
    ? ['deepseek', 'tavily']
    : ['tavily', 'deepseek'];
  const chain: WebSearchProviderId[] = [];
  for (const p of ordered) {
    if (p === 'tavily' && tavilyKey) chain.push('tavily');
    if (p === 'deepseek' && deepseekKey) chain.push('deepseek');
  }
  if (ws.bingFallback) chain.push('bing');
  return chain;
}

export class WebSearchService {
  private readonly getConfig: () => CompanionConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private readonly cache = new Map<string, { at: number; value: WebSearchResponse }>();

  constructor(options: WebSearchServiceOptions) {
    this.getConfig = options.getConfig;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowFn = options.now ?? (() => Date.now());
  }

  clearCache(): void {
    this.cache.clear();
  }

  getStatus(): WebSearchStatusSnapshot {
    const ws = this.getConfig().webSearch;
    const keys = resolveWebSearchKeys(ws);
    return {
      enabled: ws.enabled,
      priority: ws.priority,
      tavilyReady: Boolean(keys.tavily.key),
      tavilySource: keys.tavily.source,
      tavilyMatchedEnv: keys.tavily.matchedEnv,
      hasSavedTavilyKey: Boolean(ws.tavilyApiKey),
      tavilyApiKeyEnv: ws.tavilyApiKeyEnv,
      deepseekReady: Boolean(keys.deepseek.key),
      deepseekSource: keys.deepseek.source,
      deepseekMatchedEnv: keys.deepseek.matchedEnv,
      hasSavedDeepseekKey: Boolean(ws.deepseekApiKey),
      deepseekApiKeyEnv: ws.deepseekApiKeyEnv,
      deepseekBaseUrl: ws.deepseekBaseUrl,
      deepseekModel: ws.deepseekModel,
      bingFallback: ws.bingFallback,
      maxResults: ws.maxResults,
      maxFetchChars: ws.maxFetchChars,
      timeoutMs: ws.timeoutMs,
      activeChain: buildProviderChain(ws, keys.tavily.key, keys.deepseek.key),
    };
  }

  private async searchViaTavily(
    query: string,
    apiKey: string,
    opts: { maxResults: number; topic: 'general' | 'news'; timeRange: string; timeoutMs: number },
  ): Promise<WebSearchResultItem[]> {
    const body: Record<string, unknown> = {
      query,
      max_results: opts.maxResults,
      topic: opts.topic,
      search_depth: 'basic',
      include_answer: false,
      include_raw_content: false,
    };
    if (opts.timeRange && VALID_TIME_RANGES.has(opts.timeRange)) body.time_range = opts.timeRange;
    const res = await this.fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const text = await readTextLimited(res, 512_000);
    if (!res.ok) {
      let detail = '';
      try {
        const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown };
        const raw = parsed.detail ?? parsed.error ?? parsed.message;
        if (typeof raw === 'string') detail = raw.slice(0, 160);
      } catch {}
      throw new Error(`Tavily HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }
    const parsed = JSON.parse(text) as { results?: Array<Record<string, unknown>> };
    const seen = new Set<string>();
    const out: WebSearchResultItem[] = [];
    for (const item of Array.isArray(parsed.results) ? parsed.results : []) {
      const url = normalizePublicUrl(item.url);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const title = String(item.title ?? '').trim().slice(0, 180);
      const snippet = String(item.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 420);
      const publishedAt = item.published_date ? String(item.published_date).trim().slice(0, 40) : '';
      out.push({
        title: title || url,
        url,
        ...(snippet ? { snippet } : {}),
        ...(publishedAt ? { publishedAt } : {}),
      });
      if (out.length >= opts.maxResults) break;
    }
    return out;
  }

  private async searchViaDeepSeek(
    query: string,
    apiKey: string,
    ws: WebSearchConfig,
    maxResults: number,
  ): Promise<WebSearchResultItem[]> {
    const base = ws.deepseekBaseUrl.replace(/\/+$/, '');
    const endpoint = `${base}/messages`;
    const u = new URL(endpoint);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('DeepSeek 搜索地址无效');
    if (u.username || u.password) throw new Error('DeepSeek 搜索地址不能包含凭据');
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'x-api-key': apiKey,
        authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        model: ws.deepseekModel || 'deepseek-v4-flash',
        max_tokens: 2048,
        messages: [{ role: 'user', content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }] }],
        tools: [{ type: DEEPSEEK_SEARCH_TOOL_TYPE, name: 'web_search', max_uses: 3 }],
      }),
      signal: AbortSignal.timeout(ws.timeoutMs),
    });
    const text = await readTextLimited(res, 1_000_000);
    if (!res.ok) {
      let detail = '';
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        const raw = typeof parsed.error === 'string' ? parsed.error : (parsed.error?.message ?? parsed.message);
        if (typeof raw === 'string') detail = raw.slice(0, 160);
      } catch {}
      throw new Error(`DeepSeek 搜索 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
    }
    return parseDeepSeekSearchResponse(JSON.parse(text), maxResults);
  }

  private async searchViaBing(query: string, maxResults: number, timeoutMs: number): Promise<WebSearchResultItem[]> {
    const rssUrl = new URL('https://cn.bing.com/search');
    rssUrl.searchParams.set('q', query);
    rssUrl.searchParams.set('format', 'rss');
    rssUrl.searchParams.set('count', String(Math.min(15, maxResults + 2)));
    rssUrl.searchParams.set('setlang', 'zh-hans');
    rssUrl.searchParams.set('cc', 'CN');
    const res = await this.fetchImpl(rssUrl.toString(), {
      method: 'GET',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) qq-companion/0.1' },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 12_000)),
    });
    if (!res.ok) throw new Error(`Bing RSS HTTP ${res.status}`);
    const xml = await readTextLimited(res, 512_000);
    return parseBingRss(xml, maxResults);
  }

  async search(
    params: { query: string; maxResults?: number; topic?: 'general' | 'news'; timeRange?: string },
    override?: Partial<WebSearchConfig>,
  ): Promise<WebSearchResponse> {
    const ws: WebSearchConfig = { ...this.getConfig().webSearch, ...(override ?? {}) };
    if (!ws.enabled && !override) throw new Error('联网查资料未启用（可在控制台「供应商与决策」开启）');
    const query = String(params.query ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!query) throw new Error('搜索关键词不能为空');

    const maxResults = Math.min(10, Math.max(1, Math.round(Number(params.maxResults) || ws.maxResults || 5)));
    const topic: 'general' | 'news' = params.topic === 'news' ? 'news' : 'general';
    const timeRange = VALID_TIME_RANGES.has(String(params.timeRange ?? '').trim()) ? String(params.timeRange).trim() : '';

    const keys = resolveWebSearchKeys(ws);
    const chain = buildProviderChain(ws, keys.tavily.key, keys.deepseek.key);
    if (!chain.length) {
      throw new Error('尚未配置 Tavily / DeepSeek 搜索 Key，且已关闭 Bing 兜底');
    }

    const cacheKey = `${chain.join(',')}|${topic}|${timeRange}|${maxResults}|${query}`;
    const now = this.nowFn();
    if (!override) {
      const hit = this.cache.get(cacheKey);
      if (hit && now - hit.at <= CACHE_TTL_MS) {
        return { ...hit.value, cached: true };
      }
    }

    const errors: string[] = [];
    for (let i = 0; i < chain.length; i++) {
      const provider = chain[i];
      try {
        const results =
          provider === 'tavily'
            ? await this.searchViaTavily(query, keys.tavily.key, { maxResults, topic, timeRange, timeoutMs: ws.timeoutMs })
            : provider === 'deepseek'
              ? await this.searchViaDeepSeek(query, keys.deepseek.key, ws, maxResults)
              : await this.searchViaBing(query, maxResults, ws.timeoutMs);

        if (results.length > 0 || i === chain.length - 1) {
          const out: WebSearchResponse = {
            query,
            provider,
            ...(i > 0 ? { fallbackUsed: true } : {}),
            results,
          };
          if (!override) {
            this.cache.set(cacheKey, { at: now, value: out });
            if (this.cache.size > CACHE_MAX_ENTRIES) {
              const oldest = this.cache.keys().next().value;
              if (oldest) this.cache.delete(oldest);
            }
          }
          return out;
        }
        errors.push(`${provider}: 无命中`);
      } catch (err) {
        errors.push(`${provider}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`联网搜索全部失败（${errors.join('；')}）`);
  }

  private async extractViaTavily(url: string, apiKey: string, timeoutMs: number): Promise<{ title?: string; content: string }> {
    const res = await this.fetchImpl('https://api.tavily.com/extract', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ urls: [url] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readTextLimited(res, 1_000_000);
    if (!res.ok) throw new Error(`Tavily Extract HTTP ${res.status}`);
    const parsed = JSON.parse(text) as { results?: Array<{ raw_content?: string; title?: string }> };
    const first = Array.isArray(parsed.results) ? parsed.results[0] : null;
    const content = String(first?.raw_content ?? '').trim();
    if (!content) throw new Error('Tavily Extract 未提取到正文');
    return { title: first?.title ? String(first.title).trim().slice(0, 180) : undefined, content };
  }

  private async fetchDirectPage(startUrl: string, timeoutMs: number): Promise<{ finalUrl: string; title: string; text: string; isHtml: boolean; imageUrls?: string[] }> {
    let currentUrl = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await this.fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 15_000)),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc || hop === MAX_REDIRECTS) throw new Error(`网页重定向次数过多（HTTP ${res.status}）`);
        const nextUrl = normalizePublicUrl(new URL(loc, currentUrl).toString());
        if (!nextUrl) throw new Error('网页重定向到不允许的地址，已拒绝');
        currentUrl = nextUrl;
        continue;
      }
      if (!res.ok) throw new Error(`直连网页 HTTP ${res.status}`);
      const ctype = String(res.headers.get('content-type') ?? '').toLowerCase();
      if (ctype && !/text\/|json|xml|javascript|xhtml/.test(ctype)) {
        throw new Error(`非文本网页类型（${ctype.split(';')[0]}）`);
      }
      const body = await readTextLimited(res, MAX_DIRECT_BYTES);
      const isHtml = ctype.includes('html') || /^\s*<!doctype\s+html|<html\b/i.test(body.slice(0, 400));
      if (isHtml) {
        const extracted = extractReadableHtml(body);
        return { finalUrl: currentUrl, title: extracted.title, text: extracted.text, isHtml: true, imageUrls:publicImageLinks(body,currentUrl) };
      }
      return { finalUrl: currentUrl, title: '', text: body.trim(), isHtml: false };
    }
    throw new Error('网页抓取失败');
  }

  async fetchPage(params: { url: string; maxChars?: number }): Promise<WebFetchResponse> {
    const ws = this.getConfig().webSearch;
    if (!ws.enabled) throw new Error('联网查资料未启用（可在控制台「供应商与决策」开启）');
    const url = normalizePublicUrl(params.url);
    if (!url) throw new Error('无效或不允许访问的网页地址（仅支持公网 http/https）');

    const maxChars = Math.min(12_000, Math.max(500, Math.round(Number(params.maxChars) || ws.maxFetchChars || 5_000)));
    const tavilyKey = resolveWebSearchKeys(ws).tavily.key;

    let directResult: Awaited<ReturnType<WebSearchService['fetchDirectPage']>> | null = null;
    let directError = '';
    try {
      directResult = await this.fetchDirectPage(url, ws.timeoutMs);
    } catch (err) {
      directError = err instanceof Error ? err.message : String(err);
      if (directError.includes('不允许的地址')) throw new Error(directError);
    }

    const needsExtract = !directResult || (directResult.isHtml && directResult.text.length < MIN_READABLE_HTML_CHARS);
    if (needsExtract && tavilyKey) {
      try {
        const extracted = await this.extractViaTavily(directResult?.finalUrl || url, tavilyKey, ws.timeoutMs);
        const truncated = extracted.content.length > maxChars;
        const content = truncated ? `${extracted.content.slice(0, maxChars)}\n…(正文已按上限截断)` : extracted.content;
        return {
          url,
          ...(directResult?.finalUrl && directResult.finalUrl !== url ? { finalUrl: directResult.finalUrl } : {}),
          ...(extracted.title || directResult?.title ? { title: extracted.title || directResult?.title } : {}),
          via: 'tavily-extract',
          imageUrls: directResult?.imageUrls,
          truncated,
          chars: content.length,
          content,
        };
      } catch (err) {
        if (!directResult) {
          throw new Error(`抓取网页失败（直连：${directError}；Tavily 提取：${err instanceof Error ? err.message : String(err)}）`);
        }
      }
    }

    if (!directResult) {
      throw new Error(`抓取网页失败：${directError || '未知错误'}`);
    }
    const truncated = directResult.text.length > maxChars;
    const content = truncated ? `${directResult.text.slice(0, maxChars)}\n…(正文已按上限截断)` : directResult.text;
    return {
      url,
      ...(directResult.finalUrl !== url ? { finalUrl: directResult.finalUrl } : {}),
      ...(directResult.title ? { title: directResult.title } : {}),
      via: 'direct',
      imageUrls: directResult.imageUrls,
      truncated,
      chars: content.length,
      content: content || '（页面未提取到可读文本，可能是纯前端渲染页面；配置 Tavily Key 后可自动深度提取）',
    };
  }

  async testConnectivity(override?: Partial<WebSearchConfig>): Promise<{
    ok: boolean;
    latencyMs: number;
    provider?: WebSearchProviderId;
    fallbackUsed?: boolean;
    hits?: number;
    message: string;
  }> {
    const started = Date.now();
    try {
      const res = await this.search({ query: 'Node.js latest LTS release', maxResults: 3 }, { ...override, enabled: true });
      return {
        ok: true,
        latencyMs: Date.now() - started,
        provider: res.provider,
        fallbackUsed: res.fallbackUsed,
        hits: res.results.length,
        message: `连通正常（命中源：${res.provider}${res.fallbackUsed ? '，已触发回退' : ''} · 返回 ${res.results.length} 条）`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
