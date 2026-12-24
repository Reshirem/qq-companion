import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig, type CompanionConfig } from '../src/config.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { clearProviderModelsCache, fetchProviderModels, resolveProviderModelMeta, resolveProviderUrls } from '../src/runtime/llm-providers.ts';
import { withRouting } from '../src/runtime/routing-config.ts';
import { ChannelRouter } from '../src/runtime/channel-router.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeConfig(
  overrides: Partial<CompanionConfig['decisionGate']> = {},
  providerOverrides?: Partial<CompanionConfig['llmProviders']['providers'][0]>,
): CompanionConfig {
  const base = loadConfig(path.join(ROOT,'test','absent-fixture'));
  const provider = {
    ...base.llmProviders.providers[0],
    apiKey: 'test-decision-key-123456',
    ...providerOverrides,
  };
  return {
    ...base,
    llmProviders: { providers: [provider] },
    decisionGate: {
      ...base.decisionGate,
      enabled: true,
      dryRun: false,
      providerId: provider.id,
      model: 'muse-ember-1.1',
      fallbackModel: 'jev-1.14',
      ignoreConfidence: 0.78,
      ...overrides,
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function chatJsonResponse(content: string, usage?: Record<string, unknown>, status = 200): Response {
  return jsonResponse(
    {
      choices: [{ message: { content } }],
      ...(usage ? { usage } : {}),
    },
    status,
  );
}

test('DecisionGate bypasses cleanly when disabled without recording eval rows', async () => {
  const store = new EvalStore(':memory:');
  const gate = new DecisionGate({ getConfig: () => makeConfig({ enabled: false }), evalStore: store });
  const res = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 2,
    messages: [],
    lastAiReplyAgo: '1m',
    roleName: '小热狗',
  });
  assert.equal(res.skipped, true);
  assert.equal(res.shouldWake, true);
  assert.equal(store.listTurns().total, 0);
  store.close();
});

test('DecisionGate uses zero-cost fastpath for cold lone sticker and logs to eval_turns', async () => {
  const store = new EvalStore(':memory:');
  let fetched = 0;
  const gate = new DecisionGate({
    getConfig: () => makeConfig({ dryRun: false }),
    evalStore: store,
    fetchImpl: (async () => {
      fetched += 1;
      return jsonResponse({});
    }) as typeof fetch,
  });

  const res = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'cold',
    unreadCount: 1,
    messages: [{ messageId: 'id:1', userId: '20002', sender: '友', text: '[动画表情]', time: Date.now(), mediaKinds: ['sticker'] }],
    lastAiReplyAgo: '',
    roleName: '小热狗',
  });
  assert.equal(fetched, 0);
  assert.equal(res.shouldSuppress, true);
  assert.equal(res.shouldWake, false);
  const rows = store.listTurns({ trigger: 'decision-gate' });
  assert.equal(rows.total, 1);
  assert.equal(rows.items[0].stopReason, 'gate_suppressed');
  assert.equal(rows.items[0].model, 'fastpath:idle-lone-sticker');
  store.close();
});

test('DecisionGate uses chat-gate primary with minimal reasoning, ignores confidence threshold, falls back to jev-1.14 System One on any error, and fails open only when both fail', async () => {
  const store = new EvalStore(':memory:');
  let cfg = makeConfig({ dryRun: false, ignoreConfidence: 0.99 });
  const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let scenario:
    | 'primary_ignore'
    | 'primary_wake_machine_reason'
    | 'primary_bad_json_fb_low_conf_ignore'
    | 'primary_500_fb_high_conf_ignore'
    | 'both_fail' = 'primary_ignore';

  const gate = new DecisionGate({
    getConfig: () => cfg,
    evalStore: store,
    fetchImpl: (async (url, init) => {
      const urlStr = String(url);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url: urlStr, headers, body });

      const isSystemOne = urlStr.includes('/systemone');
      if (scenario === 'primary_ignore') {
        assert.equal(isSystemOne, false);
        return chatJsonResponse('{"summary":"","action":"ignore","reason":"只是在玩梗"}', {
          prompt_tokens: 200,
          completion_tokens: 18,
          opencode: { allowance: 0.00002 },
        });
      }
      if (scenario === 'primary_wake_machine_reason') {
        assert.equal(isSystemOne, false);
        return jsonResponse({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                reasoning: '群里继续追问上一局输赢，需要角色回应。',
                content: '{"summary":"还在对一局游戏的输赢","action":"wake","reason":"systemone:wake"}',
              },
            },
          ],
        });
      }
      if (scenario === 'primary_bad_json_fb_low_conf_ignore') {
        if (!isSystemOne) return chatJsonResponse('not valid json');
        return jsonResponse({
          answers: { action: { choice: 'ignore', confidence: 0.62 } },
          usage: { input_tokens: 180, output_tokens: 8 },
        });
      }
      if (scenario === 'primary_500_fb_high_conf_ignore') {
        if (!isSystemOne) return jsonResponse({ error: 'upstream 500' }, 500);
        return jsonResponse({
          answers: { action: { choice: 'ignore', confidence: 0.91 } },
          usage: { input_tokens: 180, output_tokens: 8 },
        });
      }
      // both_fail
      if (!isSystemOne) return jsonResponse({ error: 'rate limited' }, 429);
      return jsonResponse({ error: 'systemone down' }, 503);
    }) as typeof fetch,
  });

  // 1) Primary chat-gate: sends reasoning_effort="minimal", max_tokens=1024, no images, direct ignore even with ignoreConfidence=0.99
  scenario = 'primary_ignore';
  const r1 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 2,
    messages: [{ messageId: 'id:1', userId: '20002', sender: '甲', text: '哈哈哈哈接个梗', time: Date.now() }],
    images: [{ mimeType: 'image/jpeg', base64: 'AAAA' }],
    lastAiReplyAgo: '30s',
    roleName: '小热狗',
  });
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.endsWith('/chat/completions'));
  assert.equal(requests[0].headers['x-opencode-session'], 'qq-companion-decision-gate');
  assert.equal(requests[0].body.model, 'muse-ember-1.1');
  assert.equal(requests[0].body.temperature, 0);
  assert.equal(requests[0].body.max_tokens, 1024);
  assert.equal(requests[0].body.reasoning_effort, 'minimal');
  assert.deepEqual(requests[0].body.response_format, { type: 'json_object' });
  const msgs0 = requests[0].body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(typeof msgs0[1].content, 'string');
  assert.ok(!JSON.stringify(requests[0].body).includes('image_url'));
  assert.equal(r1.shouldSuppress, true);
  assert.equal(r1.shouldWake, false);
  assert.equal(r1.usedModel, 'muse-ember-1.1');
  assert.equal(r1.usedFallback, false);
  assert.equal(r1.reason, '只是在玩梗');
  assert.equal(r1.summary, '');
  assert.equal(r1.summaryUpdated, true);

  // 2) Machine-tag reason stripped, priorSummary + age appear in wire AND eval_turns promptPreview, thinkingText saved
  scenario = 'primary_wake_machine_reason';
  const r2 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:2', userId: '20002', sender: '甲', text: '你觉得这个咋样', time: Date.now() }],
    lastAiReplyAgo: '40s',
    roleName: '小热狗',
    priorSummary: '刚才还在聊午饭吃什么',
    priorSummaryAge: '2m',
  });
  const priorMsgs = requests.at(-1)?.body.messages as Array<{ content: string }>;
  assert.ok(String(priorMsgs[1].content).includes('【上轮群聊摘要（2m前）】\n刚才还在聊午饭吃什么'));
  assert.equal(r2.shouldWake, true);
  assert.equal(r2.usedFallback, false);
  assert.equal(r2.reason, '');
  assert.equal(r2.summary, '还在对一局游戏的输赢');
  assert.equal(r2.summaryUpdated, true);

  // 3) Invalid JSON on primary -> falls back to System One jev-1.14; ignore below ignoreConfidence lets through
  cfg = makeConfig({ dryRun: false, ignoreConfidence: 0.78 });
  scenario = 'primary_bad_json_fb_low_conf_ignore';
  const reqBefore3 = requests.length;
  const r3 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:3', userId: '20002', sender: '甲', text: '继续聊刚才那个', time: Date.now() }],
    lastAiReplyAgo: '45s',
    roleName: '小热狗',
    priorSummary: '旧摘要不应送进备用路径',
  });
  assert.equal(requests.length - reqBefore3, 2);
  assert.ok(requests[reqBefore3].url.endsWith('/chat/completions'));
  assert.ok(requests[reqBefore3 + 1].url.endsWith('/systemone'));
  assert.ok(!String(requests[reqBefore3 + 1].body.state).includes('旧摘要不应送进备用路径'));
  assert.equal(requests[reqBefore3 + 1].body.model, 'jev-1.14');
  assert.equal(r3.usedFallback, true);
  assert.equal(r3.usedModel, 'jev-1.14');
  assert.equal(r3.shouldSuppress, false);
  assert.equal(r3.shouldWake, true);
  assert.equal(r3.summary, '');
  assert.equal(r3.summaryUpdated, false);

  // 4) HTTP 500 on primary -> falls back to System One jev-1.14; ignore >= ignoreConfidence suppresses
  scenario = 'primary_500_fb_high_conf_ignore';
  const r4 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:4', userId: '20002', sender: '乙', text: '纯复读', time: Date.now() }],
    lastAiReplyAgo: '50s',
    roleName: '小热狗',
  });
  assert.equal(r4.usedFallback, true);
  assert.equal(r4.usedModel, 'jev-1.14');
  assert.equal(r4.shouldSuppress, true);
  assert.equal(r4.shouldWake, false);

  // 5) Both primary and fallback fail -> fail-open
  scenario = 'both_fail';
  const reqBefore5 = requests.length;
  const r5 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:5', userId: '20002', sender: '乙', text: '问个问题', time: Date.now() }],
    lastAiReplyAgo: '1m',
    roleName: '小热狗',
  });
  assert.equal(requests.length - reqBefore5, 2);
  assert.equal(r5.failOpen, true);
  assert.equal(r5.shouldWake, true);
  assert.equal(r5.usedFallback, true);
  assert.equal(r5.usedModel, 'jev-1.14');

  // 6) Dry-Run mode shadows primary ignore without suppressing
  cfg = makeConfig({ dryRun: true, ignoreConfidence: 0.99 });
  scenario = 'primary_ignore';
  const r6 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:6', userId: '20002', sender: '乙', text: '水一句', time: Date.now() }],
    lastAiReplyAgo: '1m',
    roleName: '小热狗',
  });
  assert.equal(r6.shouldWake, true);
  assert.equal(r6.shouldSuppress, false);

  const logged = store.listTurns({ trigger: 'decision-gate' });
  assert.equal(logged.total, 6);
  // Most recent first: r6, r5, r4, r3, r2, r1
  assert.deepEqual(
    logged.items.map((x) => x.stopReason),
    ['gate_shadow_ignore', 'gate_fail_open', 'gate_suppressed', 'gate_wake', 'gate_wake', 'gate_suppressed'],
  );
  assert.deepEqual(
    logged.items.map((x) => x.model),
    ['muse-ember-1.1', 'jev-1.14', 'jev-1.14', 'jev-1.14', 'muse-ember-1.1', 'muse-ember-1.1'],
  );
  assert.ok(logged.items[0].assistantText.includes('fallback=false'));
  assert.ok(logged.items[1].assistantText.includes('fallback=true') && logged.items[1].assistantText.includes('model=jev-1.14'));
  assert.ok(logged.items[2].assistantText.includes('fallback=true') && logged.items[2].assistantText.includes('model=jev-1.14'));
  // r2 is logged.items[4]: verify promptPreview contains the rolling summary block and thinkingText was recorded
  assert.ok(logged.items[4].promptPreview.includes('【上轮群聊摘要（2m前）】\n刚才还在聊午饭吃什么'));
  assert.ok(logged.items[4].thinkingText.includes('继续追问上一局输赢'));
  assert.ok(logged.items[4].assistantText.includes('摘要：还在对一局游戏的输赢'));
  assert.ok(logged.items[5].assistantText.includes('fallback=false') && logged.items[5].assistantText.includes('model=muse-ember-1.1'));
  store.close();
});

test('DecisionGate supports custom OpenAI JSON endpoint, plain key-value fallback, and fails open safely on error', async () => {
  const store = new EvalStore(':memory:');
  const customCfg = makeConfig(
    { model: 'qwen-flash', fallbackModel: '' },
    { id: 'local-openai', preset: 'custom', baseUrl: 'http://127.0.0.1:9999/v1', systemOneUrl: '' },
  );

  const seenBodies: Array<Record<string, unknown>> = [];
  let replyText = '{"summary":"群友互道早安","action":"ignore","reason":"纯水群"}';
  const okGate = new DecisionGate({
    getConfig: () => customCfg,
    evalStore: store,
    fetchImpl: (async (_url, init) => {
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return chatJsonResponse(replyText, { prompt_tokens: 150, completion_tokens: 20 });
    }) as typeof fetch,
  });
  const r1 = await okGate.evaluateGroupWake({
    scopeKey: 'group:55555',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:10', userId: '30001', sender: '丙', text: '早安', time: Date.now() }],
    lastAiReplyAgo: '2m',
    roleName: '小热狗',
  });
  assert.equal(r1.shouldSuppress, true);
  assert.equal(r1.reason, '纯水群');
  assert.equal(r1.summary, '群友互道早安');
  assert.equal(seenBodies[0].reasoning_effort, 'minimal');
  assert.equal(seenBodies[0].max_tokens, 1024);

  // Plain key-value fallback when a custom model ignores JSON mode
  replyText = 'summary: 群里在约晚上打游戏\naction: wake\nreason: 邀请一起联机';
  const rPlain = await okGate.evaluateGroupWake({
    scopeKey: 'group:55555',
    mode: 'cold',
    unreadCount: 1,
    messages: [{ messageId: 'id:10b', userId: '30001', sender: '丙', text: '晚上来一局吗', time: Date.now() }],
    lastAiReplyAgo: '',
    roleName: '小热狗',
  });
  assert.equal(rPlain.shouldWake, true);
  assert.equal(rPlain.summary, '群里在约晚上打游戏');
  assert.equal(rPlain.reason, '邀请一起联机');
  assert.equal(rPlain.summaryUpdated, true);
  replyText = '{"summary":"","action":"ignore","reason":"纯水群"}';

  // Network error with no System One fallback -> fail-open & logged with fallback=false
  const errGate = new DecisionGate({
    getConfig: () => customCfg,
    evalStore: store,
    fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch,
  });
  const r2 = await errGate.evaluateGroupWake({
    scopeKey: 'group:55555',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:11', userId: '30001', sender: '丙', text: '有人吗', time: Date.now() }],
    lastAiReplyAgo: '2m',
    roleName: '小热狗',
  });
  assert.equal(r2.failOpen, true);
  assert.equal(r2.shouldWake, true);
  assert.equal(r2.usedFallback, false);

  const turns = store.listTurns({ trigger: 'decision-gate' });
  assert.equal(turns.items[0].stopReason, 'gate_fail_open');
  assert.ok(turns.items[0].assistantText.includes('fallback=false'));
  assert.ok(turns.items[0].flags.includes('error_stop'));

  const testOk = await okGate.testConnectivity();
  assert.equal(testOk.ok, true);
  assert.equal(testOk.protocol, 'chat_completions');
  assert.equal(testOk.action, 'ignore');

  const testMissing = await okGate.testConnectivity({ providerId: 'nonexistent' });
  assert.equal(testMissing.ok, false);
  assert.equal(testMissing.reason, 'missing_provider');
  store.close();
});

test('DecisionGate marks unread boundary, never sends images to primary chat-gate, strips images on jev-1.14 fallback, and only attaches images on multimodal System One fallback', async () => {
  const sampleMessages = [
    { messageId: 'id:1', userId: '20002', sender: '甲', text: '旧消息'.repeat(100), time: 1000 },
    { messageId: 'id:2', userId: '20003', sender: '乙', text: '看这张新图', time: 2000, hasMedia: true },
    { messageId: 'id:3', userId: '10001', sender: '小热狗', text: '刚发出的回复', time: 2500, isSelf: true },
  ];
  const sampleImages = [{ mimeType: 'image/jpeg', base64: 'AAAA' }];

  // Case A: default fallback jev-1.14 -> primary has no images, jev-1.14 fallback also strips images
  const jevRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const jevCfg = makeConfig({ dryRun: false, includeImages: true, model: 'muse-ember-1.1', fallbackModel: 'jev-1.14' });
  const jevGate = new DecisionGate({
    getConfig: () => jevCfg,
    fetchImpl: (async (url, init) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      jevRequests.push({ url: urlStr, body });
      if (!urlStr.includes('/systemone')) return jsonResponse({ error: 'timeout or failure' }, 502);
      return jsonResponse({ answers: { action: { choice: 'wake', confidence: 0.85 } } });
    }) as typeof fetch,
  });

  const jevRes = await jevGate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: sampleMessages,
    images: sampleImages,
    lastAiReplyAgo: '30s',
    roleName: '小热狗',
  });
  assert.equal(jevRes.usedFallback, true);
  assert.equal(jevRes.usedModel, 'jev-1.14');
  assert.equal(jevRequests.length, 2);
  assert.ok(jevRequests[0].url.endsWith('/chat/completions'));
  assert.ok(!JSON.stringify(jevRequests[0].body).includes('image_url'));
  assert.ok(jevRequests[1].url.endsWith('/systemone'));
  assert.equal(jevRequests[1].body.model, 'jev-1.14');
  assert.equal(typeof jevRequests[1].body.state, 'string');
  const textState = String(jevRequests[1].body.state);
  assert.ok(textState.includes('长消息已截断'));
  assert.ok(textState.indexOf('以下为新增未读') < textState.indexOf('看这张新图'));

  // Case B: multimodal System One fallback model -> primary still sends no images, only System One fallback carries images
  const mmRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const mmCfg = makeConfig({ dryRun: false, includeImages: true, model: 'muse-ember-1.1', fallbackModel: 'gpt-6-luna-decision' });
  const mmGate = new DecisionGate({
    getConfig: () => mmCfg,
    fetchImpl: (async (url, init) => {
      const urlStr = String(url);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      mmRequests.push({ url: urlStr, body });
      if (!urlStr.includes('/systemone')) return jsonResponse({ error: 'primary error' }, 500);
      return jsonResponse({ answers: { action: { choice: 'wake', confidence: 0.85 } } });
    }) as typeof fetch,
  });

  const mmRes = await mmGate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: sampleMessages,
    images: sampleImages,
    lastAiReplyAgo: '30s',
    roleName: '小热狗',
  });
  assert.equal(mmRes.usedFallback, true);
  assert.equal(mmRes.usedModel, 'gpt-6-luna-decision');
  assert.equal(mmRequests.length, 2);
  assert.ok(mmRequests[0].url.endsWith('/chat/completions'));
  assert.ok(!JSON.stringify(mmRequests[0].body).includes('image_url'));
  assert.ok(mmRequests[1].url.endsWith('/systemone'));
  assert.equal(Array.isArray(mmRequests[1].body.state), true);
  assert.ok(JSON.stringify(mmRequests[1].body.state).includes('data:image/jpeg;base64,AAAA'));
});

test('DecisionGate injects base role card directly, isolates .ext.md, respects useBaseRoleCard toggle and max-char truncation, and includes role section in testConnectivity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-role-base-'));
  try {
    const rolesDir = path.join(tmpDir, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    const baseBody = '# 角色卡：小热狗\nBASE_ROLE_INTEREST_GPU_AND_GAMES';
    const extBody = 'EXTENDED_PRIVATE_CONTENT_MUST_NEVER_ENTER_GATE';
    fs.writeFileSync(path.join(rolesDir, '小热狗.md'), baseBody, 'utf8');
    fs.writeFileSync(path.join(rolesDir, '小热狗.ext.md'), extBody, 'utf8');

    let cfg: CompanionConfig = {
      ...makeConfig({
        dryRun: false,
        useBaseRoleCard: true,
        roleWakeHint: '近期关注新游戏测试',
      }),
      rolesDir: './roles',
      activeRole: '小热狗',
    };

    const gatePrompts: string[] = [];
    const fakeFetch = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const userMsg = body.messages?.find((m) => m.role === 'user')?.content ?? '';
      gatePrompts.push(String(userMsg));
      return chatJsonResponse('{"action":"wake","reason":"问角色显卡看法"}');
    }) as typeof fetch;

    const gate = new DecisionGate({ rootDir: tmpDir, getConfig: () => cfg, fetchImpl: fakeFetch });
    const snap = gate.getBaseRoleSnapshot();
    assert.equal(snap.enabled, true);
    assert.equal(snap.roleName, '小热狗');
    assert.equal(snap.hasExtended, true);
    assert.equal(snap.truncated, false);

    // 1. Base role card + wake hint injected; .ext.md and raw group ID excluded
    await gate.evaluateGroupWake({
      scopeKey: 'group:88888',
      mode: 'cold',
      unreadCount: 1,
      messages: [{ messageId: 'id:1', userId: '20002', sender: '友', text: '聊显卡超频', time: 1_750_000_030_000 }],
      lastAiReplyAgo: '',
      roleName: '小热狗',
    });
    assert.ok(gatePrompts[0].includes('BASE_ROLE_INTEREST_GPU_AND_GAMES'));
    assert.ok(gatePrompts[0].includes('近期关注新游戏测试'));
    assert.ok(!gatePrompts[0].includes('EXTENDED_PRIVATE_CONTENT_MUST_NEVER_ENTER_GATE'));
    assert.ok(!gatePrompts[0].includes('group:88888'));

    // 2. testConnectivity() also embeds the base role section (without .ext.md)
    const conn = await gate.testConnectivity();
    assert.equal(conn.ok, true);
    assert.equal(conn.protocol, 'chat_completions');
    assert.ok(gatePrompts[1].includes('BASE_ROLE_INTEREST_GPU_AND_GAMES'));
    assert.ok(!gatePrompts[1].includes('EXTENDED_PRIVATE_CONTENT_MUST_NEVER_ENTER_GATE'));

    // 3. Disabling useBaseRoleCard omits base body while retaining roleName and roleWakeHint
    cfg = { ...cfg, decisionGate: { ...cfg.decisionGate, useBaseRoleCard: false } };
    assert.equal(gate.getBaseRoleSnapshot().enabled, false);
    await gate.evaluateGroupWake({
      scopeKey: 'group:88888',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ messageId: 'id:2', userId: '20002', sender: '友', text: '接着聊', time: 2000 }],
      lastAiReplyAgo: '10s',
      roleName: '小热狗',
    });
    assert.ok(gatePrompts[2].includes('小热狗'));
    assert.ok(gatePrompts[2].includes('近期关注新游戏测试'));
    assert.ok(!gatePrompts[2].includes('BASE_ROLE_INTEREST_GPU_AND_GAMES'));

    // 4. Oversized base card is deterministically truncated at MAX_GATE_BASE_ROLE_CHARS
    cfg = { ...cfg, decisionGate: { ...cfg.decisionGate, useBaseRoleCard: true } };
    fs.writeFileSync(path.join(rolesDir, '小热狗.md'), '字'.repeat(3500) + 'TAIL_MARKER', 'utf8');
    const truncSnap = gate.getBaseRoleSnapshot();
    assert.equal(truncSnap.truncated, true);
    assert.ok(truncSnap.chars > truncSnap.maxChars);
    await gate.evaluateGroupWake({
      scopeKey: 'group:88888',
      mode: 'hot',
      unreadCount: 1,
      messages: [{ messageId: 'id:3', userId: '20002', sender: '友', text: '测试截断', time: 3000 }],
      lastAiReplyAgo: '20s',
      roleName: '小热狗',
    });
    assert.ok(!gatePrompts[3].includes('TAIL_MARKER'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveProviderUrls derives /models URLs and fetchProviderModels normalizes, sorts, deduplicates, and redacts errors', async () => {
  const baseProvider = makeConfig().llmProviders.providers[0];
  assert.equal(
    resolveProviderUrls({ ...baseProvider, preset: 'opencode-go' }).modelsUrl,
    'https://opencode.ai/inference/go/openai/v1/models',
  );
  assert.equal(
    resolveProviderUrls({ ...baseProvider, preset: 'opencode-console' }).modelsUrl,
    'https://opencode.ai/inference/openai/v1/models',
  );
  assert.equal(
    resolveProviderUrls({ ...baseProvider, preset: 'custom', baseUrl: 'https://relay.example/v1/chat/completions' }).modelsUrl,
    'https://relay.example/v1/models',
  );
  assert.equal(
    resolveProviderUrls({ ...baseProvider, preset: 'custom', baseUrl: '' }).modelsUrl,
    '',
  );

  const okRes = await fetchProviderModels({
    provider: { ...baseProvider, preset: 'opencode-go' },
    fetchImpl: (async () =>
      jsonResponse({
        object: 'list',
        data: [
          { id: 'text-embedding-3-small', type: 'embedding' },
          { id: 'jev-1.14', name: 'Jev 1.14', type: 'decision' },
          { id: 'qwen4-max', name: 'Qwen4 Max', type: 'chat', limit: { context: 262144 } },
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', type: 'chat' },
          {
            id: 'muse-ember-1.1-free',
            name: 'Muse Ember 1.1 Free',
            type: 'chat',
            capabilities: { reasoning: { supported: true, effort: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'bogus'] } },
          },
          { id: 'qwen4-max', name: 'Duplicate', type: 'chat' },
        ],
      })) as typeof fetch,
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(
    okRes.models.map((m) => m.id),
    ['deepseek-v4.1-flash', 'muse-ember-1.1-free', 'qwen4-max', 'jev-1.14', 'text-embedding-3-small'],
  );
  assert.equal(okRes.models[2].contextWindow, 262144);
  // Upstream tiers beyond Grok's native menu survive (bogus values dropped).
  assert.deepEqual(okRes.models[1].efforts, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

  const errRes = await fetchProviderModels({
    provider: { ...baseProvider, preset: 'opencode-go' },
    fetchImpl: (async () => new Response('invalid key oc_sk_secret_token_xyz', { status: 401 })) as typeof fetch,
  });
  assert.equal(errRes.ok, false);
  assert.ok(!errRes.message.includes('oc_sk_secret_token_xyz'));

  const noUrlRes = await fetchProviderModels({
    provider: { ...baseProvider, preset: 'custom', baseUrl: '' },
  });
  assert.equal(noUrlRes.ok, false);
});

test('gate routes Jev and catalog decision models directly through System One for both test and live calls', async () => {
  const cfg = makeConfig({ model: 'jev-1.16', includeImages: true });
  const calls: Array<{url: string; body: Record<string, unknown>}> = [];
  let confidence = 0.9;
  const gate = new DecisionGate({
    getConfig: () => cfg,
    resolveModel: async (_, name) => name === 'catalog-only' ? { type: 'decision', vision: true } : null,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({url: String(url), body});
      if (body.model === 'catalog-only' && confidence === 0) return jsonResponse({error:{type:'RegionError'}},403);
      if (String(url).endsWith('/chat/completions')) return chatJsonResponse('{"action":"ignore","summary":"聊天摘要","reason":"闲聊"}');
      return jsonResponse({answers:{ action:{choice:'ignore', confidence} }});
    },
  });
  const event = { scopeKey:'group:12345', mode:'hot' as const, unreadCount:1,
    messages:[{messageId:'id:1',text:'早上好',time:Date.now(),userId:'12345',sender:'甲'}],
    roleName:'小雨', lastAiReplyAgo:'30s', images:[{mimeType:'image/jpeg',base64:'AAAA'}] };
  const conn = await gate.testConnectivity();
  assert.equal(conn.protocol, 'systemone');
  assert.equal(conn.confidence, 0.9);
  let imageLoads = 0;
  const a = await gate.evaluateGroupWake({ ...event, loadImages: async () => { imageLoads++; return event.images; } });
  assert.equal(imageLoads, 0);
  assert.equal(a.usedFallback,false);
  assert.equal(a.shouldSuppress,true);
  assert.equal(a.summaryUpdated,false);
  assert.equal(calls.length,2);
  for (const {url,body} of calls) {
    assert.ok(url.endsWith('/systemone'));
    assert.equal(body.model,'jev-1.16');
    assert.equal(typeof body.state,'string');
    assert.ok(body.questions);
    assert.equal(body.messages, undefined);
  }
  confidence = 0.2;
  cfg.decisionGate.model = 'catalog-only';
  const b = await gate.evaluateGroupWake(event);
  assert.equal(b.shouldSuppress,false);
  assert.equal(b.shouldWake,true);
  assert.ok(Array.isArray(calls.at(-1)?.body.state));
  confidence = 0;
  cfg.decisionGate.fallbackModel = 'muse-ember-1.1';
  const c = await gate.evaluateGroupWake(event);
  assert.equal(c.usedFallback,true);
  assert.equal(c.shouldSuppress,true);
  assert.equal(c.summaryUpdated,true);
  assert.equal(c.summary,'聊天摘要');
  assert.ok(calls.at(-1)?.url.endsWith('/chat/completions'));
  assert.match((await gate.testConnectivity()).message, /403.*地区/);
  cfg.decisionGate.fallbackModel = cfg.decisionGate.model;
  const before = calls.length;
  assert.equal((await gate.evaluateGroupWake(event)).failOpen,true);
  assert.equal(calls.length, before+1);
});

test('gate and connectivity share the provider catalog and respect actual model types on the wire', async t => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [
        { id: 'custom-judge', type: 'System One' },
        { id: 'my-decision-chat', type: 'chat' },
      ] }));
    } else if (req.url === '/systemone/v1/systemone') {
      res.end(JSON.stringify({ answers: { action: { choice: 'wake', confidence: 0.94 } } }));
    } else if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wake","summary":"hello"}' } }] }));
    } else {
      res.writeHead(404).end();
    }
  });
  const id = 'local-gate-test';
  t.after(() => { clearProviderModelsCache(id); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = 'http://127.0.0.1:' + addr.port;
  const cfg = makeConfig({ model: 'custom-judge' }, {
    id, preset: 'custom', baseUrl: origin + '/v1', systemOneUrl: origin,
  });
  const gate = new DecisionGate({ getConfig: () => cfg, resolveModel: resolveProviderModelMeta });
  const [a, b] = await Promise.all([gate.testConnectivity(), gate.testConnectivity()]);
  assert.ok(a.ok && b.ok);
  assert.equal(a.protocol, 'systemone');
  const chat = await gate.testConnectivity({ model: 'my-decision-chat' });
  assert.equal(chat.protocol, 'chat_completions');
  assert.equal(chat.summary, 'hello');
  assert.deepEqual(paths, ['/v1/models', '/systemone/v1/systemone', '/systemone/v1/systemone', '/v1/chat/completions']);
  const provider = cfg.llmProviders.providers[0];
  provider.systemOneUrl = '';
  const missing = await gate.testConnectivity({ model: 'jev-1.16' });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /未配置 System One/);
  assert.equal(paths.length, 4);
  provider.baseUrl = '';
  provider.systemOneUrl = origin;
  assert.equal((await gate.testConnectivity({ model: 'opaque' })).protocol, 'systemone');
  assert.equal(paths.at(-1), '/systemone/v1/systemone');
});

test('cold gate skips only live failures and preserves the last group summary', async () => {
  for (const missing of [false,true]) for (const dryRun of [false,true]) for (const mode of ['hot','cold'] as const) {
    const cfg = makeConfig({dryRun, ...(missing ? {providerId:'missing'} : {})});
    let calls = 0;
    const gate = new DecisionGate({getConfig:()=>cfg,fetchImpl:async()=>{ calls++; throw Error('offline'); }});
    const r = await gate.evaluateGroupWake({scopeKey:'group:12345',mode,unreadCount:2,messages:[],
      lastAiReplyAgo:'',roleName:'demo', priorSummary:'topic'});
    assert.equal(calls, missing ? 0 : 2);
    const skip = mode==='cold' && !dryRun;
    assert.equal(r.shouldWake,!skip);
    assert.equal(r.failOpen,!skip);
    assert.equal(r.shouldSuppress,skip);
    assert.equal(r.summaryUpdated,false);
  }
});

test('门禁按场景切换不同供应商和协议，备用省略旧摘要，记录实际渠道及全部用量', async () => {
  const initial = makeConfig({ model:'same', fallbackModel:'' }, {
    id:'primary',preset:'custom', baseUrl:'https://primary.test/v1',wireApi:'openai-completions',
  });
  initial.llmProviders.providers.push({...initial.llmProviders.providers[0], id:'backup', apiKey:'fallback-key',
    baseUrl:'https://backup.test/v1',wireApi:'openai-responses'});
  const profile = {engine:'native', providerId:'backup', model:'same', reasoningEffort:'low'};
  const cfg = withRouting(initial, {scenes:{gate:{fallbacks:[{profile}]}}});
  const router = new ChannelRouter(()=>cfg);
  const calls: Array<{url:string;auth:string|null;body:string}> = [];
  const store = new EvalStore(':memory:');
  const gate = new DecisionGate({getConfig:()=>cfg, router, evalStore:store, fetchImpl: async (url,init) => {
    calls.push({url:String(url), auth:new Headers(init?.headers).get('authorization'),body:String(init?.body)});
    return calls.length === 1 ? chatJsonResponse('??',{prompt_tokens:9, completion_tokens:1})
      : jsonResponse({output_text:'{"action":"wake","summary":"新摘要"}',usage:{input_tokens:7, output_tokens:2}});
  }});
  try {
    const res = await gate.evaluateGroupWake({scopeKey:'group:12345', mode:'hot',unreadCount:1,messages:[],
      priorSummary:'旧摘要正文',roleName:'测试',lastAiReplyAgo:'2m'});
    assert.equal(res.action,'wake');
    assert.equal(res.summaryUpdated,true);
    assert.equal(res.usedFallback,true);
    assert.equal(calls[1].url,'https://backup.test/v1/responses');
    assert.equal(calls[1].auth,'Bearer fallback-key');
    assert.match(calls[0].body,/旧摘要正文/);
    assert.doesNotMatch(calls[1].body,/旧摘要正文/);
    assert.equal(JSON.parse(calls[1].body).reasoning.effort,'low');
    assert.equal(router.last('gate')?.profile.providerId,'backup');
    assert.equal(store.listTurns().items[0].usage.inputTokens,16);
    const explicit = await gate.testConnectivity({ providerId:'backup', model:'same' });
    assert.equal(explicit.protocol,'openai-responses');
  } finally { store.close(); }
});
