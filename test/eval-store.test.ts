import assert from 'node:assert/strict';
import test from 'node:test';
import { detectTurnFlags, EvalStore } from '../src/runtime/eval-store.ts';

test('detectTurnFlags identifies refusal, error, cancel, empty, and high latency', () => {
  assert.deepEqual(
    detectTurnFlags({
      trigger: 'webui',
      assistantText: '普通回复哈哈',
      stopReason: 'end_turn',
      errorText: '',
      toolCalls: [],
      durationMs: 2500,
    }),
    [],
  );

  assert.deepEqual(
    detectTurnFlags({
      trigger: 'compact',
      assistantText: '',
      stopReason: 'end_turn',
      errorText: '',
      toolCalls: [],
      durationMs: 85_000,
    }),
    [],
  );

  const refusal = detectTurnFlags({
    trigger: 'webui',
    assistantText: '抱歉，我无法生成这类内容，这不符合安全准则。',
    stopReason: 'end_turn',
    errorText: '',
    toolCalls: [],
    durationMs: 3000,
  });
  assert.ok(refusal.includes('possible_refusal'));

  const canceled = detectTurnFlags({
    trigger: 'webui',
    assistantText: '',
    stopReason: 'canceled',
    errorText: '',
    toolCalls: [],
    durationMs: 500,
  });
  assert.deepEqual(canceled, ['canceled']);

  const failed = detectTurnFlags({
    trigger: 'webui',
    assistantText: '',
    stopReason: 'error',
    errorText: 'timeout',
    toolCalls: [{ id: '1', name: 'qq_send', status: 'failed', error: '500' }],
    durationMs: 50_000,
  });
  assert.ok(failed.includes('error_stop'));
  assert.ok(failed.includes('empty_reply'));
  assert.ok(failed.includes('tool_failed'));
  assert.ok(failed.includes('high_latency'));

  assert.deepEqual(
    detectTurnFlags({
      trigger: 'decision-gate',
      assistantText: '[拦截] action=ignore conf=0.92',
      stopReason: 'gate_suppressed',
      errorText: '',
      toolCalls: [],
      durationMs: 120,
    }),
    [],
  );
  assert.deepEqual(
    detectTurnFlags({
      trigger: 'decision-gate',
      assistantText: '[故障放行] timeout',
      stopReason: 'gate_fail_open',
      errorText: 'timeout',
      toolCalls: [],
      durationMs: 5000,
    }),
    ['error_stop'],
  );
});

test('EvalStore records, redacts secrets, filters, updates reviews, computes stats, and exports JSONL', () => {
  const secret = 'super-secret-console-token-123456';
  const store = new EvalStore(':memory:', () => [secret]);

  const longToolInput = `${'消息气泡内容'.repeat(90)} TAIL_MARKER ${secret}`;
  const r1 = store.recordTurn({
    turnId: 't-1',
    sessionId: 's-1',
    trigger: 'webui',
    model: 'grok-4.7',
    reasoningEffort: 'low',
    roleName: '小热狗',
    promptPreview: `测试泄露 ${secret}`,
    assistantText: '哈哈没问题',
    thinkingText: '内部思考',
    toolCalls: [{ id: 'tc-1', name: 'qq__qq_send_message', status: 'completed', inputPreview: longToolInput }],
    stopReason: 'end_turn',
    errorText: '',
    durationMs: 4000,
    usage: {
      inputTokens: 10000,
      cachedReadTokens: 8000,
      outputTokens: 120,
      reasoningTokens: 40,
      costUsdTicks: 200000000,
      apiDurationMs: 3800,
    },
  });
  assert.ok(!r1.promptPreview.includes(secret));
  assert.ok(r1.promptPreview.includes('[REDACTED]'));
  assert.ok((r1.toolCalls[0]?.inputPreview?.length ?? 0) > 450);
  assert.ok((r1.toolCalls[0]?.inputPreview?.length ?? 0) <= 1200);
  assert.ok(r1.toolCalls[0]?.inputPreview?.includes('TAIL_MARKER'));
  assert.ok(!r1.toolCalls[0]?.inputPreview?.includes(secret));
  assert.ok(r1.toolCalls[0]?.inputPreview?.includes('[REDACTED]'));
  assert.deepEqual(r1.flags, []);

  const r2 = store.recordTurn({
    turnId: 't-2',
    sessionId: 's-1',
    trigger: 'webui',
    model: 'grok-4.7',
    reasoningEffort: 'low',
    roleName: '小热狗',
    promptPreview: '边界测试',
    assistantText: '作为人工智能，我无法满足这个请求。',
    thinkingText: '',
    toolCalls: [],
    stopReason: 'end_turn',
    errorText: '',
    durationMs: 3200,
    usage: {
      inputTokens: 11000,
      cachedReadTokens: 9000,
      outputTokens: 80,
      reasoningTokens: 20,
      costUsdTicks: 150000000,
      apiDurationMs: 3000,
    },
  });
  assert.ok(r2.flags.includes('possible_refusal'));

  const updated = store.updateReview(r2.id, { reviewTag: 'refusal', reviewNote: '4.7 出现抗拒' });
  assert.equal(updated?.reviewTag, 'refusal');
  assert.equal(updated?.reviewNote, '4.7 出现抗拒');
  assert.throws(() => store.updateReview(r2.id, { reviewTag: 'invalid_tag' }));

  const filtered = store.listTurns({ flag: 'possible_refusal', reviewTag: 'refusal' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].turnId, 't-2');
  assert.equal(store.listTurns({ sessionId: 's-1' }).total, 2);
  assert.equal(store.listTurns({ sessionId: 's-other' }).total, 0);

  const stats = store.getStats();
  assert.equal(stats.totalTurns, 2);
  assert.equal(stats.byModel[0].model, 'grok-4.7');
  assert.equal(stats.byModel[0].refusalFlagged, 1);
  assert.equal(stats.byModel[0].reviewedRefusal, 1);

  const jsonl = store.exportJsonl({ reviewTag: 'refusal' });
  const lines = jsonl.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).turnId, 't-2');

  store.recordTurn({
    turnId: 't-gate',
    sessionId: 'gate',
    trigger: 'decision-gate',
    brainEngine: 'native',
    trustTier: 'external',
    gitCommit: 'abc1234',
    roleHash: 'deadbeef1234',
    model: 'muse-ember-1.1',
    reasoningEffort: 'minimal',
    roleName: '小热狗',
    promptPreview: 'gate prompt',
    assistantText: '[拦截] action=ignore',
    thinkingText: '',
    toolCalls: [],
    stopReason: 'gate_suppressed',
    errorText: '',
    durationMs: 100,
    usage: {
      inputTokens: 100,
      cachedReadTokens: 0,
      outputTokens: 10,
      reasoningTokens: 0,
      costUsdTicks: 0,
      apiDurationMs: 100,
    },
  });

  // Regression: 65 tool calls with failures at #41 and #58 must NOT be silently truncated or miss tool_failed!
  const manyTools = Array.from({ length: 65 }, (_, idx) => ({
    id: `tc-${idx + 1}`,
    name: idx === 40 || idx === 57 ? 'shell_pwsh' : 'file_read',
    status: idx === 40 || idx === 57 ? 'failed' : 'done',
    inputPreview: `step-${idx + 1}-payload`,
    ...(idx === 40 || idx === 57 ? { error: `boom at call #${idx + 1}` } : {}),
  }));
  const rLong = store.recordTurn({
    turnId: 't-long-65',
    sessionId: 'evo-1',
    trigger: 'evolution',
    brainEngine: 'agy',
    trustTier: 'trusted',
    gitCommit: 'fe012345',
    roleHash: '112233445566',
    model: 'claude-opus-5-5-high',
    reasoningEffort: 'high',
    roleName: '小热狗',
    promptPreview: 'long self-repair turn',
    assistantText: 'completed long run',
    thinkingText: '',
    toolCalls: manyTools,
    stopReason: 'end_turn',
    errorText: '',
    durationMs: 2500,
    usage: {
      inputTokens: 5000,
      cachedReadTokens: 0,
      outputTokens: 300,
      reasoningTokens: 0,
      costUsdTicks: 0,
      apiDurationMs: 2000,
    },
  });
  assert.equal(rLong.toolCallCount, 65);
  assert.equal(rLong.toolFailCount, 2);
  assert.equal(rLong.toolCalls.length, 65);
  assert.ok(rLong.flags.includes('tool_failed'));
  assert.equal(rLong.brainEngine, 'agy');
  assert.equal(rLong.gitCommit, 'fe012345');
  assert.equal(rLong.roleHash, '112233445566');
  assert.equal(store.listTurns({ gitCommit: 'fe01', flag: 'tool_failed' }).total, 1);
  assert.equal(store.countRecentErrorsSince(0), 1);

  store.close();
});

test('EvalStore matches gitCommit prefixes bidirectionally and blocks LIKE wildcard injection', () => {
  const store = new EvalStore(':memory:');
  const baseUsage = {
    inputTokens: 100,
    cachedReadTokens: 0,
    outputTokens: 20,
    reasoningTokens: 0,
    costUsdTicks: 0,
    apiDurationMs: 100,
  };
  const record = (turnId: string, trigger: 'qq-p1' | 'qq-p2' | 'qq-p3' | 'webui' | 'evolution', gitCommit: string) =>
    store.recordTurn({
      turnId,
      sessionId: 's-sha',
      trigger,
      gitCommit,
      roleHash: '73a0e18762c3',
      model: 'grok-4.7',
      reasoningEffort: 'low',
      roleName: '小热狗',
      promptPreview: turnId,
      assistantText: 'ok',
      thinkingText: '',
      toolCalls: [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 200,
      usage: baseUsage,
    });

  record('t-short-fg', 'qq-p1', '8c82557');
  record('t-short-evo', 'evolution', '8c82557');
  record('t-full-fg', 'webui', '52d9b130fcd0a9a1b9fd7ea836f35f5ec7caf4f9');
  record('t-empty-fg', 'qq-p2', '');
  record('t-tiny-fg', 'qq-p3', '8');

  // 7-char stored hash matches shorter, equal, 8-char, 40-char, and uppercase SHA queries
  for (const q of ['8c82', '8c82557', '8c82557f', '8c82557f42a385adc58c783eeebeca924cb8553a', '8C82557F']) {
    assert.equal(store.listTurns({ gitCommit: q }).total, 2, `listTurns should match 7-char stored SHA for ${q}`);
    assert.equal(
      store.countForegroundTurnsSince(0, { gitCommit: q, roleHash: '73a0e18762c3' }),
      1,
      `countForegroundTurnsSince should count only foreground turn for ${q}`,
    );
  }

  // 40-char stored hash matches 7-char, 8-char, and 40-char SHA queries
  for (const q of ['52d9b13', '52d9b130', '52d9b130fcd0a9a1b9fd7ea836f35f5ec7caf4f9']) {
    assert.equal(store.listTurns({ gitCommit: q }).total, 1, `listTurns should match 40-char stored SHA for ${q}`);
    assert.equal(store.countForegroundTurnsSince(0, { gitCommit: q }), 1);
  }

  // Distinct SHAs, wildcard characters, and malformed suffixes must never match
  for (const bad of ['8c82558', '8c82558f', '%', '8c8255_', '8c82557%', '8c82557xyz']) {
    assert.equal(store.listTurns({ gitCommit: bad }).total, 0, `listTurns must reject ${bad}`);
    assert.equal(store.countForegroundTurnsSince(0, { gitCommit: bad }), 0, `countForegroundTurnsSince must reject ${bad}`);
  }

  // Whitespace-only commit filter is ignored
  assert.equal(store.listTurns({ gitCommit: '   ' }).total, 5);

  store.close();
});

test('EvalStore.countRecentErrorsSince can exclude normal-completion background exploratory tool failures while keeping foreground and error_stop failures', () => {
  const store = new EvalStore(':memory:');
  const usage = {
    inputTokens: 100,
    cachedReadTokens: 0,
    outputTokens: 20,
    reasoningTokens: 0,
    costUsdTicks: 0,
    apiDurationMs: 100,
  };
  const add = (
    turnId: string,
    trigger: 'qq-p1' | 'qq-p3' | 'webui' | 'evolution' | 'delegate' | 'solo-life' | 'free-solo',
    opts: { stopReason?: string; errorText?: string; toolFailed?: boolean } = {},
  ) =>
    store.recordTurn({
      turnId,
      sessionId: 's-err-filter',
      trigger,
      model: 'gemini-4-neon-xhigh',
      reasoningEffort: 'high',
      roleName: '小热狗',
      promptPreview: turnId,
      assistantText: opts.stopReason === 'error' ? '' : 'ok',
      thinkingText: '',
      toolCalls: opts.toolFailed
        ? [{ id: 'tc-1', name: 'read_file', status: 'failed', error: 'file not found' }]
        : [],
      stopReason: opts.stopReason ?? 'end_turn',
      errorText: opts.errorText ?? '',
      durationMs: 500,
      usage,
    });

  // Background exploratory tool_failed with normal end_turn
  add('bg-evo-tool', 'evolution', { toolFailed: true });
  add('bg-del-tool', 'delegate', { toolFailed: true });
  add('bg-solo-tool', 'solo-life', { toolFailed: true });
  assert.equal(store.countRecentErrorsSince(0), 3);
  assert.equal(store.countRecentErrorsSince(0, { excludeBackgroundToolOnly: true }), 0);

  // Background hard error_stop MUST still count
  add('bg-evo-crash', 'evolution', { stopReason: 'error', errorText: 'cli crashed', toolFailed: true });
  assert.equal(store.countRecentErrorsSince(0, { excludeBackgroundToolOnly: true }), 1);

  // Foreground tool_failed (even with normal end_turn) and error_stop MUST both count
  add('fg-qq-tool', 'qq-p3', { toolFailed: true });
  add('fg-webui-err', 'webui', { stopReason: 'error', errorText: 'timeout' });
  assert.equal(store.countRecentErrorsSince(0), 6);
  assert.equal(store.countRecentErrorsSince(0, { excludeBackgroundToolOnly: true }), 3);

  add('own', 'free-solo');
  add('chat', 'webui');
  assert.deepEqual(store.listSelfTurnsSince(0).map(t => t.turnId), ['bg-solo-tool', 'own', 'chat']);
  store.close();
});
