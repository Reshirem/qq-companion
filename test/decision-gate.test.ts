import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, type CompanionConfig } from '../src/config.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { fetchProviderModels, resolveProviderUrls } from '../src/runtime/llm-providers.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeConfig(overrides: Partial<CompanionConfig['decisionGate']> = {}, providerOverrides?: Partial<CompanionConfig['llmProviders']['providers'][0]>): CompanionConfig {
  const base = loadConfig(ROOT);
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
      model: 'gemini-decision-1',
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

test('DecisionGate evaluates System One block/pass, respects dryRun, falls back on policy 400, and records eval_turns', async () => {
  const store = new EvalStore(':memory:');
  let cfg = makeConfig({ dryRun: false, ignoreConfidence: 0.78 });
  const calledModels: string[] = [];

  const gate = new DecisionGate({
    getConfig: () => cfg,
    evalStore: store,
    fetchImpl: (async (_url, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calledModels.push(payload.model);
      if (calledModels.length === 1) {
        return jsonResponse({
          answers: { action: { choice: 'ignore', confidence: 0.91 } },
          usage: { input_tokens: 200, output_tokens: 10, opencode: { allowance: 0.00002 } },
        });
      }
      if (calledModels.length === 2) {
        return jsonResponse({ error: 'blocked by safety policy' }, 400);
      }
      return jsonResponse({
        answers: { action: { choice: 'wake', confidence: 0.85 } },
        usage: { input_tokens: 180, output_tokens: 8 },
      });
    }) as typeof fetch,
  });

  // 1) Active high-confidence ignore -> suppressed & recorded
  const r1 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 2,
    messages: [{ messageId: 'id:1', userId: '20002', sender: '甲', text: '哈哈哈哈', time: Date.now() }],
    lastAiReplyAgo: '30s',
    roleName: '小热狗',
  });
  assert.equal(r1.shouldSuppress, true);
  assert.equal(r1.shouldWake, false);

  // 2) Policy 400 on primary -> retries fallbackModel and passes
  const r2 = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:2', userId: '20002', sender: '甲', text: '继续聊刚才那个', time: Date.now() }],
    lastAiReplyAgo: '40s',
    roleName: '小热狗',
  });
  assert.equal(r2.usedFallback, true);
  assert.equal(r2.usedModel, 'jev-1.14');
  assert.equal(r2.shouldWake, true);
  assert.deepEqual(calledModels, ['gemini-decision-1', 'gemini-decision-1', 'jev-1.14']);

  // 3) Dry-Run mode shadows ignore without suppressing
  cfg = makeConfig({ dryRun: true, ignoreConfidence: 0.78 });
  const dryGate = new DecisionGate({
    getConfig: () => cfg,
    evalStore: store,
    fetchImpl: (async () => jsonResponse({ answers: { action: { choice: 'ignore', confidence: 0.95 } } })) as typeof fetch,
  });
  const r3 = await dryGate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [{ messageId: 'id:3', userId: '20002', sender: '乙', text: '水一句', time: Date.now() }],
    lastAiReplyAgo: '1m',
    roleName: '小热狗',
  });
  assert.equal(r3.shouldWake, true);
  assert.equal(r3.shouldSuppress, false);

  const logged = store.listTurns({ trigger: 'decision-gate' });
  assert.equal(logged.total, 3);
  assert.deepEqual(
    logged.items.map((x) => x.stopReason),
    ['gate_shadow_ignore', 'gate_wake', 'gate_suppressed'],
  );
  store.close();
});

test('DecisionGate supports custom OpenAI JSON endpoint and fails open safely on error', async () => {
  const store = new EvalStore(':memory:');
  const customCfg = makeConfig(
    { model: 'qwen-flash', fallbackModel: '' },
    { id: 'local-openai', preset: 'custom', baseUrl: 'http://127.0.0.1:9999/v1', systemOneUrl: '' },
  );

  const okGate = new DecisionGate({
    getConfig: () => customCfg,
    evalStore: store,
    fetchImpl: (async () =>
      jsonResponse({
        choices: [{ message: { content: '{"action":"ignore","confidence":0.88,"reason":"纯水群"}' } }],
        usage: { prompt_tokens: 150, completion_tokens: 20 },
      })) as typeof fetch,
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

  // Network error -> fail-open & logged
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

  const turns = store.listTurns({ trigger: 'decision-gate' });
  assert.equal(turns.items[0].stopReason, 'gate_fail_open');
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

test('DecisionGate marks unread boundary, sends multimodal images to gemini-decision-1, and strips images on jev fallback', async () => {
  const sentBodies: Array<{ model: string; state: unknown }> = [];
  const cfg = makeConfig({ dryRun: false, includeImages: true, model: 'gemini-decision-1', fallbackModel: 'jev-1.14' });
  const gate = new DecisionGate({
    getConfig: () => cfg,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string; state: unknown };
      sentBodies.push(body);
      if (sentBodies.length === 1) return jsonResponse({ error: 'safety blocked' }, 400);
      return jsonResponse({ answers: { action: { choice: 'wake', confidence: 0.85 } } });
    }) as typeof fetch,
  });

  const res = await gate.evaluateGroupWake({
    scopeKey: 'group:12345',
    mode: 'hot',
    unreadCount: 1,
    messages: [
      { messageId: 'id:1', userId: '20002', sender: '甲', text: '旧消息'.repeat(100), time: 1000 },
      { messageId: 'id:2', userId: '20003', sender: '乙', text: '看这张新图', time: 2000, hasMedia: true },
      { messageId: 'id:3', userId: '10001', sender: '小热狗', text: '刚发出的回复', time: 2500, isSelf: true },
    ],
    images: [{ mimeType: 'image/jpeg', base64: 'AAAA' }],
    lastAiReplyAgo: '30s',
    roleName: '小热狗',
  });
  assert.equal(res.usedFallback, true);
  assert.equal(Array.isArray(sentBodies[0].state), true);
  const textState = String(sentBodies[1].state);
  assert.ok(textState.includes('长消息已截断'));
  assert.ok(textState.indexOf('以下为新增未读') < textState.indexOf('看这张新图'));
  assert.equal(typeof sentBodies[1].state, 'string');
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
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      gatePrompts.push(String(body.state ?? ''));
      return jsonResponse({ answers: { action: { choice: 'wake', confidence: 0.9 } } });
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
          { id: 'qwen4-max', name: 'Duplicate', type: 'chat' },
        ],
      })) as typeof fetch,
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(
    okRes.models.map((m) => m.id),
    ['deepseek-v4.1-flash', 'qwen4-max', 'jev-1.14', 'text-embedding-3-small'],
  );
  assert.equal(okRes.models[1].contextWindow, 262144);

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
