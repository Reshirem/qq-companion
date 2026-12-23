import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectConfigSecrets, loadConfig, type CompanionConfig, type WebSearchConfig } from '../src/config.ts';
import { WebSearchService } from '../src/web-search/service.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeWebConfig(overrides: Partial<WebSearchConfig> = {}): CompanionConfig {
  const base = loadConfig(ROOT);
  return {
    ...base,
    webSearch: {
      ...base.webSearch,
      enabled: true,
      priority: 'tavily-first',
      tavilyApiKey: 'tvly-dev-test-secret-123456',
      tavilyApiKeyEnv: '',
      deepseekApiKey: 'sk-ds-test-secret-654321',
      deepseekApiKeyEnv: '',
      deepseekBaseUrl: 'https://api.deepseek.com/anthropic/v1',
      deepseekModel: 'deepseek-v4-flash',
      bingFallback: true,
      maxResults: 5,
      maxFetchChars: 5000,
      timeoutMs: 10_000,
      ...overrides,
    },
  };
}

test('WebSearchService routes tavily-first -> deepseek -> bing, honors cache TTL and deepseek-first, and registers secrets', async () => {
  const cfg = makeWebConfig();
  const secrets = collectConfigSecrets(cfg, 'tok-1234567890123456');
  assert.ok(secrets.includes('tvly-dev-test-secret-123456'));
  assert.ok(secrets.includes('sk-ds-test-secret-654321'));

  let currentNow = 1_700_000_000_000;
  let tavilyMode: 'ok' | 'rate_limit' = 'ok';
  let deepseekMode: 'ok' | 'error' = 'ok';
  const calls: string[] = [];

  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    const headers = (init?.headers ?? {}) as Record<string, string>;

    if (u === 'https://api.tavily.com/search') {
      assert.equal(headers.authorization, 'Bearer tvly-dev-test-secret-123456');
      if (tavilyMode === 'rate_limit') {
        return new Response(JSON.stringify({ detail: 'rate limit exceeded' }), { status: 429 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      assert.equal(body.search_depth, 'basic');
      return new Response(JSON.stringify({
        results: [
          {
            title: 'Node.js 24 LTS Release',
            url: 'https://nodejs.org/en/blog/release/v24.0.0',
            content: 'Node.js 24 includes built-in sqlite and TypeScript stripping.',
            published_date: '2026-05-01',
          },
          {
            title: 'Localhost leaked result should be filtered',
            url: 'http://127.0.0.1:3200/secret',
            content: 'ignored',
          },
        ],
      }), { status: 200 });
    }

    if (u === 'https://api.deepseek.com/anthropic/v1/messages') {
      assert.equal(headers['x-api-key'], 'sk-ds-test-secret-654321');
      if (deepseekMode === 'error') {
        return new Response(JSON.stringify({ error: { message: 'insufficient balance' } }), { status: 402 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ type?: string }> };
      assert.equal(body.tools?.[0]?.type, 'web_search_20250305');
      return new Response(JSON.stringify({
        content: [
          {
            type: 'web_search_tool_result',
            content: [
              {
                type: 'web_search_result',
                title: 'DeepSeek 联网搜索结果',
                url: 'https://example.org/ds-article',
                page_age: '2d',
              },
            ],
          },
          {
            type: 'text',
            text: 'Summary',
            citations: [
              {
                url: 'https://example.org/ds-article',
                cited_text: '来自 DeepSeek 引用片段的精简正文。',
              },
            ],
          },
        ],
      }), { status: 200 });
    }

    if (u.startsWith('https://cn.bing.com/search?')) {
      const xml = `<?xml version="1.0" encoding="utf-8"?>
        <rss><channel>
          <item>
            <title><![CDATA[Bing &amp; Fallback Title]]></title>
            <link>https://example.net/bing-hit</link>
            <description>Bing &lt;b&gt;snippet&lt;/b&gt; content</description>
          </item>
        </channel></rss>`;
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }

    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  let activeCfg = cfg;
  const svc = new WebSearchService({
    getConfig: () => activeCfg,
    fetchImpl: fakeFetch,
    now: () => currentNow,
  });

  // 1. tavily-first hits Tavily and filters non-public URLs
  const r1 = await svc.search({ query: 'Node.js 24 LTS' });
  assert.equal(r1.provider, 'tavily');
  assert.equal(r1.fallbackUsed, undefined);
  assert.equal(r1.cached, undefined);
  assert.equal(r1.results.length, 1);
  assert.equal(r1.results[0].url, 'https://nodejs.org/en/blog/release/v24.0.0');
  assert.equal(calls.length, 1);

  // 2. Identical query within 5 minutes returns cached result without calling fetch
  currentNow += 60_000;
  const r1Cached = await svc.search({ query: 'Node.js 24 LTS' });
  assert.equal(r1Cached.cached, true);
  assert.equal(r1Cached.provider, 'tavily');
  assert.equal(calls.length, 1);

  // 3. Cache expires after 5 minutes; Tavily 429 falls back to DeepSeek
  currentNow += 5 * 60_000 + 1_000;
  tavilyMode = 'rate_limit';
  const r2 = await svc.search({ query: 'Node.js 24 LTS' });
  assert.equal(r2.provider, 'deepseek');
  assert.equal(r2.fallbackUsed, true);
  assert.equal(r2.results[0].title, 'DeepSeek 联网搜索结果');
  assert.equal(r2.results[0].snippet, '来自 DeepSeek 引用片段的精简正文。');

  // 4. Both Tavily and DeepSeek fail -> falls back to Bing RSS
  deepseekMode = 'error';
  const r3 = await svc.search({ query: 'fallback bing query' });
  assert.equal(r3.provider, 'bing');
  assert.equal(r3.fallbackUsed, true);
  assert.equal(r3.results[0].title, 'Bing & Fallback Title');
  assert.equal(r3.results[0].snippet, 'Bing snippet content');

  // 5. deepseek-first calls DeepSeek before Tavily
  tavilyMode = 'ok';
  deepseekMode = 'ok';
  activeCfg = makeWebConfig({ priority: 'deepseek-first' });
  svc.clearCache();
  calls.length = 0;
  const r4 = await svc.search({ query: '中文游戏攻略' });
  assert.equal(r4.provider, 'deepseek');
  assert.equal(r4.fallbackUsed, undefined);
  assert.deepEqual(calls, ['https://api.deepseek.com/anthropic/v1/messages']);
});

test('WebSearchService.fetchPage blocks local/private targets, extracts direct HTML with truncation, and falls back to Tavily Extract', async () => {
  const cfg = makeWebConfig({ maxFetchChars: 600 });

  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u === 'https://example.com/redirect-local') {
      return new Response('', {
        status: 302,
        headers: { location: 'http://127.0.0.1:3200/api/status' },
      });
    }
    if (u === 'https://example.com/article') {
      const longPara = '这是一段足够长的公开文章正文内容用于测试直连网页正文提取与长度截断逻辑。'.repeat(30);
      const html = `<!doctype html><html><head><title>测试文章 &amp; 指南</title><style>body{color:red}</style></head>
        <body><nav>导航菜单</nav><script>alert("xss")</script><main><h1>标题</h1><p>${longPara}</p></main><footer>页脚</footer></body></html>`;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (u === 'https://example.com/spa-shell') {
      return new Response('<!doctype html><html><head><title>SPA App</title></head><body><div id="root">Loading...</div></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u === 'https://example.com/blocked') {
      return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://api.tavily.com/extract') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { urls?: string[] };
      const target = body.urls?.[0] ?? '';
      return new Response(JSON.stringify({
        results: [
          {
            url: target,
            title: `Extracted: ${target}`,
            raw_content: '由 Tavily Extract 渲染并提取到的完整正文内容。',
          },
        ],
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const svc = new WebSearchService({ getConfig: () => cfg, fetchImpl: fakeFetch });

  // Loopback / private / non-http targets must be rejected before any network request
  for (const badUrl of [
    'http://127.0.0.1:3200/api/status',
    'http://localhost:8080/v1/memories',
    'http://192.168.1.10/',
    'http://[::1]:3200/',
    'http://[::ffff:127.0.0.1]:3200/',
    'file:///C:/Windows/win.ini',
  ]) {
    await assert.rejects(() => svc.fetchPage({ url: badUrl }), /不允许访问|公网/);
  }

  // Redirect into loopback must also fail immediately even when Tavily key is configured
  await assert.rejects(() => svc.fetchPage({ url: 'https://example.com/redirect-local' }), /不允许的地址/);

  // Direct HTML fetch strips script/style/nav/footer and enforces maxChars truncation
  const direct = await svc.fetchPage({ url: 'https://example.com/article', maxChars: 500 });
  assert.equal(direct.via, 'direct');
  assert.equal(direct.title, '测试文章 & 指南');
  assert.equal(direct.truncated, true);
  assert.ok(!direct.content.includes('alert("xss")'));
  assert.ok(!direct.content.includes('导航菜单'));
  assert.ok(direct.content.includes('正文已按上限截断'));

  // Empty JS SPA shell (<120 readable chars) falls back to Tavily Extract
  const spa = await svc.fetchPage({ url: 'https://example.com/spa-shell' });
  assert.equal(spa.via, 'tavily-extract');
  assert.ok(spa.content.includes('Tavily Extract'));

  // HTTP 403 direct fetch falls back to Tavily Extract
  const blocked = await svc.fetchPage({ url: 'https://example.com/blocked' });
  assert.equal(blocked.via, 'tavily-extract');
  assert.ok(blocked.content.includes('Tavily Extract'));
});

test('web_fetch exposes bounded public image candidates in page order without downloading them', async () => {
  const cfg = makeWebConfig({tavilyApiKey:''});
  const html = '<meta property="og:image" content="/cover.jpg"><body>' +
    '<img src="https://localhost/local.png"><img src="./other.png?a=1&amp;b=2">' +
    '<img src="/cover.jpg"><img src="data:image/png;base64,noise">' + 'content '.repeat(40) + '</body>';
  let hits = 0;
  const svc = new WebSearchService({ getConfig:()=>cfg, fetchImpl:async()=>{
    hits++;
    return new Response(html,{headers:{'content-type':'text/html'}});
  } });
  const page = await svc.fetchPage({url:'https://app.example/official/index'});
  assert.deepEqual(page.imageUrls, ['https://app.example/cover.jpg','https://app.example/official/other.png?a=1&b=2']);
  assert.equal(hits,1);
});

test('picture elements provide an actual source instead of a tracking pixel or placeholder', async () => {
  const cfg = makeWebConfig({tavilyApiKey:''});
  const html = '<picture><source srcset="/photo-small.webp 100w, /photo.webp 400w" type="image/webp">' +
    '<img src="/assets/artwork/1x1.gif"></picture><img srcset="tiny.png 1x, large.png 2x">' +
    '<img src="/tracker.jpg" width="1" height="1">' + 'content '.repeat(40);
  const svc = new WebSearchService({ getConfig:()=>cfg, fetchImpl:async()=>new Response(html,{headers:{'content-type':'text/html'}}) });
  const page = await svc.fetchPage({url:'https://app.example/official/index'});
  assert.deepEqual(page.imageUrls, ['https://app.example/photo.webp','https://app.example/official/large.png']);
});

test('web stdio MCP server responds to initialize and exposes strictly web_search and web_fetch', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'web-search', 'mcp-server.ts')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: child.stdout });
  const replies: Array<Record<string, unknown>> = [];
  rl.on('line', (line) => {
    try { replies.push(JSON.parse(line) as Record<string, unknown>); } catch {}
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');

  const deadline = Date.now() + 5000;
  while (replies.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill();

  assert.equal(replies.length, 2);
  const tools = ((replies[1].result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
  assert.deepEqual(tools, ['web_search', 'web_fetch']);
});
