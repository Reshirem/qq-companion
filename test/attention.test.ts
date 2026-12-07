import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import type { IncomingQQEvent } from '../src/qq/channel.ts';
import type { EvalTrigger } from '../src/runtime/eval-store.ts';
import { AttentionScheduler, formatMetadataWakePrompt, type RuntimeLike } from '../src/scheduler/attention.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class FakeRuntime extends EventEmitter implements RuntimeLike {
  state: 'ready' | 'busy' = 'ready';
  prompts: Array<{ text: string; trigger?: EvalTrigger }> = [];

  getStatus() {
    return { state: this.state, roleName: '小热狗' };
  }

  async sendPrompt(text: string, options?: { trigger?: EvalTrigger }) {
    this.prompts.push({ text, trigger: options?.trigger });
    return {};
  }
}

class FakeChannel extends EventEmitter {
  lastReply = new Map<string, number>();
  unread = new Map<string, number>();
  delivered: Array<{ key: string; seq: number }> = [];

  getLastAiReplyAt(key: string): number {
    return this.lastReply.get(key) ?? 0;
  }

  getUnreadCount(key: string): number {
    return this.unread.get(key) ?? 1;
  }

  async getRecentContext() {
    return {
      messages: [{ messageId: 'id:20', userId: '20002', sender: '友', text: '聊点啥', time: Date.now() }],
      lastAiReplyAgo: '15s',
      unreadCount: 1,
    };
  }

  markDelivered(key: string, seq: number): void {
    this.delivered.push({ key, seq });
  }
}

function makeEvent(overrides: Partial<IncomingQQEvent> = {}): IncomingQQEvent {
  return {
    key: 'group:88888',
    kind: 'group',
    peerId: '88888',
    messageId: '7001',
    seq: 1,
    userId: '20002',
    senderName: '甲',
    isOwner: false,
    text: '敏感正文不应该出现在系统唤醒词里',
    mediaKinds: [],
    time: Date.now(),
    unreadCount: 1,
    directWakeReason: null,
    isPoke: false,
    ...overrides,
  };
}

test('formatMetadataWakePrompt contains only metadata and never embeds chat body', () => {
  const prompt = formatMetadataWakePrompt([
    { key: 'group:88888', priority: 1, reason: 'atMention', userId: '20002', messageId: '7001', seq: 2, unreadCount: 3, at: 1 },
  ]);
  assert.ok(prompt.includes('group:88888'));
  assert.ok(prompt.includes('id:7001 / seq:2'));
  assert.ok(!prompt.includes('敏感正文'));
});

test('P1 direct wake bypasses decision-gate, queues while busy, and flushes on turn_end', async () => {
  const base = loadConfig(ROOT);
  const cfg = { ...base, decisionGate: { ...base.decisionGate, enabled: true, dryRun: false } };
  let gateCalled = 0;
  const gate = new DecisionGate({
    getConfig: () => cfg,
    fetchImpl: (async () => {
      gateCalled += 1;
      return new Response('{}');
    }) as typeof fetch,
  });
  const channel = new FakeChannel();
  const runtime = new FakeRuntime();
  runtime.state = 'busy';

  const sched = new AttentionScheduler({
    getConfig: () => cfg,
    channel,
    decisionGate: gate,
    runtime,
    p1MergeMs: 10,
  });
  sched.start();

  channel.emit('incoming', makeEvent({ directWakeReason: 'atMention', seq: 5 }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(runtime.prompts.length, 0);
  assert.equal(sched.getStatus().pendingCount, 1);

  runtime.state = 'ready';
  runtime.emit('turn_end');
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(gateCalled, 0);
  assert.equal(runtime.prompts.length, 1);
  assert.equal(runtime.prompts[0].trigger, 'qq-p1');
  assert.ok(!runtime.prompts[0].text.includes('敏感正文'));
  assert.deepEqual(channel.delivered, [{ key: 'group:88888', seq: 5 }]);
  sched.stop();
});

test('P2 hot-group debounce consults decision-gate and respects block vs wake decisions', async () => {
  const base = loadConfig(ROOT);
  const cfg = {
    ...base,
    llmProviders: { providers: [{ ...base.llmProviders.providers[0], apiKey: 'test-key-123456' }] },
    scheduler: { ...base.scheduler, hotWindowMs: 60_000, hotDebounceMs: 25, hotExtendMs: 20, hotMaxDebounceMs: 60 },
    decisionGate: { ...base.decisionGate, enabled: true, dryRun: false, ignoreConfidence: 0.75 },
  };
  let nextAction: 'ignore' | 'wake' = 'ignore';
  const gate = new DecisionGate({
    getConfig: () => cfg,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ answers: { action: { choice: nextAction, confidence: 0.92 } } }), { status: 200 })) as typeof fetch,
  });
  const channel = new FakeChannel();
  channel.lastReply.set('group:88888', Date.now());
  const runtime = new FakeRuntime();
  const sched = new AttentionScheduler({
    getConfig: () => cfg,
    channel,
    decisionGate: gate,
    runtime,
    p1MergeMs: 10,
  });
  sched.start();

  // First passive hot-group burst -> blocked by decision-gate
  channel.emit('incoming', makeEvent({ seq: 10 }));
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(runtime.prompts.length, 0);
  assert.equal(gate.getStats().suppressed, 1);

  // Second passive hot-group burst -> passed by decision-gate -> wakes runtime as qq-p2
  nextAction = 'wake';
  channel.emit('incoming', makeEvent({ seq: 11, messageId: '7002' }));
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(runtime.prompts.length, 1);
  assert.equal(runtime.prompts[0].trigger, 'qq-p2');
  sched.stop();
});

test('Sleep switch holds wakes until awakened and daily clock transitions state', async () => {
  const base = loadConfig(ROOT);
  const cfg = {
    ...base,
    scheduler: {
      ...base.scheduler,
      sleepSchedule: { enabled: true, sleepTime: '23:30', wakeTime: '08:00' },
    },
  };
  const channel = new FakeChannel();
  const runtime = new FakeRuntime();
  const gate = new DecisionGate({ getConfig: () => cfg });
  const sched = new AttentionScheduler({
    getConfig: () => cfg,
    channel,
    decisionGate: gate,
    runtime,
    initialSleeping: true,
    p1MergeMs: 10,
  });
  sched.start();

  // While sleeping, P1 queues but does not invoke runtime
  channel.emit('incoming', makeEvent({ key: 'private:20002', kind: 'private', directWakeReason: 'private', seq: 1 }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(runtime.prompts.length, 0);
  assert.equal(sched.getStatus().pendingCount, 1);

  // Manual wake immediately flushes queued P1
  sched.setSleeping(false);
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(runtime.prompts.length, 1);

  // Scheduled sleep time puts scheduler to sleep
  const at2330 = new Date(2026, 5, 1, 23, 30, 0, 0).getTime();
  sched.checkSleepClock(at2330);
  assert.equal(sched.isSleeping(), true);

  const at0800 = new Date(2026, 5, 2, 8, 0, 0, 0).getTime();
  sched.checkSleepClock(at0800);
  assert.equal(sched.isSleeping(), false);
  sched.stop();
});

test('Passive gate only fetches unread image/sticker media and skips stale wakes cleared during busy turns', async () => {
  const base = loadConfig(ROOT);
  const cfg = {
    ...base,
    llmProviders: { providers: [{ ...base.llmProviders.providers[0], apiKey: 'test-key-123456' }] },
    scheduler: { ...base.scheduler, hotWindowMs: 60_000, hotDebounceMs: 20, hotExtendMs: 15, hotMaxDebounceMs: 50 },
    decisionGate: { ...base.decisionGate, enabled: true, dryRun: false, includeImages: true },
  };

  let gateCalls = 0;
  const gate = new DecisionGate({
    getConfig: () => cfg,
    fetchImpl: (async () => {
      gateCalls += 1;
      return new Response(JSON.stringify({ answers: { action: { choice: 'wake', confidence: 0.9 } } }), { status: 200 });
    }) as typeof fetch,
  });

  const fetchedIds: string[][] = [];
  let unread = 2;
  const channel = new EventEmitter() as EventEmitter & {
    getLastAiReplyAt: () => number;
    getUnreadCount: () => number;
    getRecentContext: () => Promise<{
      messages: Array<{ messageId: string; userId: string; sender: string; text: string; time: number; hasMedia?: boolean; mediaKinds?: string[] }>;
      lastAiReplyAgo: string;
      unreadCount: number;
    }>;
    markDelivered: () => void;
  };
  channel.getLastAiReplyAt = () => Date.now();
  channel.getUnreadCount = () => unread;
  channel.markDelivered = () => {};
  channel.getRecentContext = async () => ({
    unreadCount: unread,
    lastAiReplyAgo: '10s',
    // Deliberately return DESC (newest-first, like NTQQ DB) + a trailing self reply to verify chronological unread slicing.
    messages: [
      { messageId: 'id:self-reply', userId: '10001', sender: '小热狗', text: '[表情]', time: 3500, isSelf: true, hasMedia: true, mediaKinds: ['sticker'] },
      { messageId: 'id:new-img', userId: '20003', sender: '丙', text: '[图片]', time: 3000, hasMedia: true, mediaKinds: ['image'] },
      { messageId: 'id:new-vid', userId: '20002', sender: '乙', text: '[视频]', time: 2000, hasMedia: true, mediaKinds: ['video'] },
      { messageId: 'id:old-img', userId: '20001', sender: '甲', text: '[图片]', time: 1000, hasMedia: true, mediaKinds: ['image'] },
    ],
  });

  const runtime = new FakeRuntime();
  const sched = new AttentionScheduler({
    getConfig: () => cfg,
    channel,
    decisionGate: gate,
    runtime,
    p1MergeMs: 10,
    fetchGateImages: async (_key, ids) => {
      fetchedIds.push([...ids]);
      return [{ mimeType: 'image/png', base64: 'AAAA' }];
    },
  });
  sched.start();

  // Case 1: Only unread image (id:new-img) should be passed; old-img and new-vid must be excluded.
  channel.emit('incoming', makeEvent({ seq: 1, unreadCount: 2 }));
  await new Promise((r) => setTimeout(r, 110));
  assert.deepEqual(fetchedIds, [['id:new-img']]);
  assert.equal(gateCalls, 1);
  assert.equal(runtime.prompts.length, 1);

  // Case 1b: Next passive event (seq 2, text-only) must NOT re-fetch seq 1's already-evaluated image even if unreadCount > 1.
  unread = 3;
  channel.getRecentContext = async () => ({
    unreadCount: unread,
    lastAiReplyAgo: '15s',
    messages: [
      { messageId: 'id:new-text', userId: '20003', sender: '丙', text: '哈哈哈', time: 4000 },
      { messageId: 'id:new-img', userId: '20003', sender: '丙', text: '[图片]', time: 3000, hasMedia: true, mediaKinds: ['image'] },
    ],
  });
  channel.emit('incoming', makeEvent({ seq: 2, unreadCount: 3 }));
  await new Promise((r) => setTimeout(r, 110));
  assert.deepEqual(fetchedIds, [['id:new-img']]);
  assert.equal(gateCalls, 2);

  // Case 2: While runtime is busy, passive debounce defers; if history read clears unread to 0 before turn_end, gate & wake are skipped.
  runtime.state = 'busy';
  channel.emit('incoming', makeEvent({ seq: 3, unreadCount: 1 }));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(gateCalls, 2);

  unread = 0;
  runtime.state = 'ready';
  runtime.emit('turn_end');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(gateCalls, 2);
  assert.equal(runtime.prompts.length, 2);
  sched.stop();
});

test('Model request failures back off exponentially, block bypasses/gate, and reset on clearBackoff or healthy turn_end', async () => {
  const base = loadConfig(ROOT);
  const cfg = {
    ...base,
    llmProviders: { providers: [{ ...base.llmProviders.providers[0], apiKey: 'test-key-123456' }] },
    scheduler: { ...base.scheduler, hotWindowMs: 60_000, hotDebounceMs: 15, hotExtendMs: 10, hotMaxDebounceMs: 30 },
    decisionGate: { ...base.decisionGate, enabled: true, dryRun: false },
  };

  let gateCalls = 0;
  const gate = new DecisionGate({
    getConfig: () => cfg,
    fetchImpl: (async () => {
      gateCalls += 1;
      return new Response(JSON.stringify({ answers: { action: { choice: 'wake', confidence: 0.9 } } }), { status: 200 });
    }) as typeof fetch,
  });

  let now = 1_000_000;
  const channel = new FakeChannel();
  channel.lastReply.set('group:88888', now);

  let failWith: Error | null = new Error('Internal error');
  const runtime = new FakeRuntime();
  runtime.sendPrompt = async (text: string, options?: { trigger?: EvalTrigger }) => {
    runtime.prompts.push({ text, trigger: options?.trigger });
    if (failWith) {
      runtime.emit('turn_end', { stopReason: 'error', errorText: failWith.message });
      throw failWith;
    }
    runtime.emit('turn_end', { stopReason: 'end_turn', errorText: '' });
    return { stopReason: 'end_turn' };
  };

  const sched = new AttentionScheduler({
    getConfig: () => cfg,
    channel,
    decisionGate: gate,
    runtime,
    p1MergeMs: 10,
    retryBaseMs: 30_000,
    retryMaxMs: 90_000,
    now: () => now,
  });
  sched.start();

  // Attempt 1 fails -> backoff 30s, P1 requeued
  channel.emit('incoming', makeEvent({ directWakeReason: 'atMention', seq: 1 }));
  assert.equal(await sched.flush(), false);
  let st = sched.getStatus();
  assert.equal(st.consecutiveErrors, 1);
  assert.equal(st.backoffUntil, 1_030_000);
  assert.equal(st.lastFailureReason, 'Internal error');
  assert.equal(st.pendingCount, 1);
  assert.equal(runtime.prompts.length, 1);

  // During backoff: new P1, explicit flush(), error turn_end, and hot passive chatter must NOT bypass backoff or call gate
  now = 1_010_000;
  channel.lastReply.set('group:99999', now);
  channel.emit('incoming', makeEvent({ directWakeReason: 'atMention', seq: 2, messageId: '7002' }));
  channel.emit('incoming', makeEvent({ key: 'group:99999', seq: 1 }));
  runtime.emit('turn_end', { stopReason: 'error', errorText: 'Internal error' });
  assert.equal(await sched.flush(), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(runtime.prompts.length, 1);
  assert.equal(gateCalls, 0);

  // Attempt 2 at backoff expiry fails -> backoff doubles to 60s
  now = 1_030_000;
  assert.equal(await sched.flush(), false);
  st = sched.getStatus();
  assert.equal(st.consecutiveErrors, 2);
  assert.equal(st.backoffUntil, 1_090_000);
  assert.equal(runtime.prompts.length, 2);

  // Attempt 3 fails -> backoff caps at retryMaxMs (90s, not 120s)
  now = 1_090_000;
  assert.equal(await sched.flush(), false);
  st = sched.getStatus();
  assert.equal(st.consecutiveErrors, 3);
  assert.equal(st.backoffUntil, 1_180_000);
  assert.equal(runtime.prompts.length, 3);

  // Manual clearBackoff() cancels long backoff timer and immediately flushes queued P1
  failWith = null;
  st = sched.clearBackoff({ flushNow: true });
  assert.equal(st.consecutiveErrors, 0);
  assert.equal(st.backoffUntil, 0);
  assert.equal(st.lastFailureReason, '');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(runtime.prompts.length, 4);
  assert.equal(sched.getStatus().pendingCount, 0);

  // External healthy turn_end (e.g. manual WebUI chat succeeds) auto-clears backoff and flushes queued P1
  failWith = new Error('503 upstream unavailable');
  now = 1_200_000;
  channel.emit('incoming', makeEvent({ directWakeReason: 'private', key: 'private:20002', kind: 'private', seq: 3 }));
  assert.equal(await sched.flush(), false);
  assert.equal(sched.getStatus().consecutiveErrors, 1);
  assert.equal(sched.getStatus().backoffUntil, 1_230_000);

  failWith = null;
  runtime.emit('turn_end', { stopReason: 'end_turn', errorText: '' });
  await new Promise((r) => setTimeout(r, 40));
  st = sched.getStatus();
  assert.equal(st.consecutiveErrors, 0);
  assert.equal(st.backoffUntil, 0);
  assert.equal(st.pendingCount, 0);
  assert.equal(runtime.prompts.length, 6);

  sched.stop();
});

test('P1 strong wake re-confirms after mid-turn timeout when unread cleared without reply, and skips if reply already sent', async () => {
  const base = loadConfig(ROOT);
  const cfg = {
    ...base,
    decisionGate: { ...base.decisionGate, enabled: false },
  };
  let now = 2_000_000;
  const channel = new FakeChannel();
  channel.lastReply.set('group:88888', 1_900_000);
  channel.unread.set('group:88888', 1);

  let mode: 'timeout_no_reply' | 'timeout_late_reply' | 'ok' = 'timeout_no_reply';
  const runtime = new FakeRuntime();
  runtime.sendPrompt = async (text: string, options?: { trigger?: EvalTrigger }) => {
    runtime.prompts.push({ text, trigger: options?.trigger });
    // Simulate qq_get_conversation_history clearing unreadCount to 0 mid-turn
    channel.unread.set('group:88888', 0);
    if (mode === 'timeout_no_reply' || mode === 'timeout_late_reply') {
      throw new Error('ACP RPC session/prompt 静默超时（连续 300s 无进展）');
    }
    return { stopReason: 'end_turn' };
  };

  const gate = new DecisionGate({ getConfig: () => cfg });
  const sched = new AttentionScheduler({
    getConfig: () => cfg,
    channel,
    decisionGate: gate,
    runtime,
    p1MergeMs: 10,
    retryBaseMs: 30_000,
    retryMaxMs: 90_000,
    now: () => now,
  });
  sched.start();

  // Case 1: P1 roleCardName times out after clearing unread without sending a reply -> requeued for confirmation
  channel.emit('incoming', makeEvent({ directWakeReason: 'roleCardName:小热狗', seq: 10, messageId: '9001' }));
  assert.equal(await sched.flush(), false);
  assert.equal(channel.getUnreadCount('group:88888'), 0);
  assert.equal(sched.getStatus().pendingCount, 1);

  mode = 'ok';
  now += 30_000;
  assert.equal(await sched.flush(), true);
  assert.equal(runtime.prompts.length, 2);
  assert.ok(runtime.prompts[1].text.includes('确认是否仍适合回应'));
  assert.equal(sched.getStatus().pendingCount, 0);

  // Case 2: P1 atMention times out, but background actually finishes sending reply before retry -> skipped cleanly
  channel.unread.set('group:88888', 1);
  mode = 'timeout_late_reply';
  now += 10_000;
  channel.emit('incoming', makeEvent({ directWakeReason: 'atMention', seq: 11, messageId: '9002' }));
  assert.equal(await sched.flush(), false);
  assert.equal(sched.getStatus().pendingCount, 1);

  // Late background send finishes during backoff window
  channel.lastReply.set('group:88888', now + 5_000);
  mode = 'ok';
  now += 30_000;
  assert.equal(await sched.flush(), false);
  assert.equal(runtime.prompts.length, 3);
  assert.equal(sched.getStatus().pendingCount, 0);

  sched.stop();
});
