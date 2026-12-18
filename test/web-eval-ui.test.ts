import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CompanionConfig } from '../src/config.ts';
import type { EvolutionRunner } from '../src/evolution/runner.ts';
import type { EvolutionStore } from '../src/evolution/store.ts';
import type { ExtensionRegistry } from '../src/extensions/registry.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { createWebServer } from '../src/web/server.ts';
import {
  fmtDateHeading,
  fmtDateTime,
  fmtTime,
  groupItemsByLocalDate,
  localDateKey,
  TRIGGER_LABELS,
} from '../src/web/public/api.js';
import { EvalTurnDetail, EvalTurnList } from '../src/web/public/panels/eval.js';

interface RenderedNode {
  type?: unknown;
  props?: Record<string, unknown> & { children?: unknown };
}

function walkVNode(node: unknown, visitor: (el: { tag: string; props: Record<string, unknown>; text: string }) => void): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    return node.map((child) => walkVNode(child, visitor)).join('');
  }
  const vnode = node as RenderedNode;
  if (typeof vnode.type === 'function') {
    const rendered = (vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props ?? {});
    return walkVNode(rendered, visitor);
  }
  const props = vnode.props ?? {};
  const text = walkVNode(props.children, visitor);
  if (typeof vnode.type === 'string') {
    visitor({ tag: vnode.type, props, text });
  }
  return text;
}

function collectByClass(vnode: unknown, className: string): Array<{ tag: string; props: Record<string, unknown>; text: string }> {
  const hits: Array<{ tag: string; props: Record<string, unknown>; text: string }> = [];
  walkVNode(vnode, (el) => {
    const cls = String(el.props.class ?? el.props.className ?? '');
    if (cls.split(/\s+/).includes(className)) {
      hits.push(el);
    }
  });
  return hits;
}

test('web api date helpers format local dates, compact/cross-year timestamps, headings, and date groups accurately', () => {
  const now = new Date(2026, 11, 18, 12, 0, 0); // 2026-12-18 周五 12:00:00 local
  const todayMorning = new Date(2026, 11, 18, 9, 5, 7);
  const yesterdayEvening = new Date(2026, 11, 17, 23, 59, 58);
  const twoDaysAgo = new Date(2026, 11, 16, 8, 30, 0);
  const lastYear = new Date(2025, 11, 31, 22, 15, 4);

  assert.equal(localDateKey(todayMorning.toISOString()), '2026-12-18');
  assert.equal(localDateKey(''), '');
  assert.equal(localDateKey('not-a-date'), '');

  assert.equal(fmtTime(todayMorning.toISOString()), '09:05:07');
  assert.equal(fmtTime(''), '');
  assert.equal(fmtTime(0), '');

  assert.equal(fmtDateTime(todayMorning.toISOString()), '2026-12-18 09:05:07');
  assert.equal(fmtDateTime(todayMorning.toISOString(), { withWeekday: true }), '2026-12-18 周五 09:05:07');
  assert.equal(fmtDateTime(todayMorning.toISOString(), { compact: true, now }), '12-18 09:05:07');
  assert.equal(fmtDateTime(yesterdayEvening.toISOString(), { compact: true, now }), '12-17 23:59:58');
  assert.equal(fmtDateTime(lastYear.toISOString(), { compact: true, now }), '2025-12-31 22:15:04');
  assert.equal(fmtDateTime(todayMorning.getTime()), '2026-12-18 09:05:07');
  assert.equal(fmtDateTime('invalid'), '');

  assert.equal(fmtDateHeading(todayMorning.toISOString(), now), '2026-12-18 周五 · 今天');
  assert.equal(fmtDateHeading(yesterdayEvening.toISOString(), now), '2026-12-17 周四 · 昨天');
  assert.equal(fmtDateHeading(twoDaysAgo.toISOString(), now), '2026-12-16 周三');
  assert.equal(fmtDateHeading(lastYear.toISOString(), now), '2025-12-31 周三');
  assert.equal(fmtDateHeading(null, now), '');

  const grouped = groupItemsByLocalDate(
    [
      { id: 4, createdAt: todayMorning.toISOString() },
      { id: 3, createdAt: new Date(2026, 11, 18, 0, 1, 2).toISOString() },
      { id: 2, createdAt: yesterdayEvening.toISOString() },
      { id: 1, createdAt: '' },
    ],
    now,
  );
  assert.equal(grouped.length, 3);
  assert.deepEqual(
    grouped.map((g: { dateKey: string; heading: string; items: Array<{ id: number }> }) => ({
      dateKey: g.dateKey,
      heading: g.heading,
      ids: g.items.map((x) => x.id),
    })),
    [
      { dateKey: '2026-12-18', heading: '2026-12-18 周五 · 今天', ids: [4, 3] },
      { dateKey: '2026-12-17', heading: '2026-12-17 周四 · 昨天', ids: [2] },
      { dateKey: 'unknown', heading: '未知日期', ids: [1] },
    ],
  );

  assert.equal(TRIGGER_LABELS.evolution, '自主成长');
  assert.equal(TRIGGER_LABELS.delegate, '后台委派');
  assert.equal(TRIGGER_LABELS['crash-recovery'], '崩溃自修');
});

test('EvalTurnList and EvalTurnDetail render date dividers, compact per-item dates, and full detail timestamps', () => {
  const now = new Date(2026, 11, 18, 12, 0, 0);
  const t1 = new Date(2026, 11, 18, 10, 36, 45).toISOString();
  const t2 = new Date(2026, 11, 18, 8, 12, 3).toISOString();
  const t3 = new Date(2026, 11, 17, 21, 4, 9).toISOString();
  const t4 = new Date(2025, 11, 31, 23, 58, 1).toISOString();

  const items = [
    {
      id: 104,
      createdAt: t1,
      trigger: 'evolution',
      brainEngine: 'agy',
      trustTier: 'trusted',
      gitCommit: '6fb3058311c9d7e5',
      model: 'gemini-4-neon-xhigh',
      reasoningEffort: 'medium',
      roleName: '小热狗',
      promptPreview: '直派任务：网页的评估留底看不出是几号的',
      assistantText: '已完成修复',
      thinkingText: '',
      toolCalls: [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 3200,
      usage: { inputTokens: 1000, cachedReadTokens: 500, outputTokens: 80, reasoningTokens: 0, costUsdTicks: 0 },
      flags: [],
      reviewTag: '',
      reviewNote: '',
    },
    {
      id: 103,
      createdAt: t2,
      trigger: 'qq-p1',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'low',
      roleName: '小热狗',
      promptPreview: '早安消息',
      assistantText: '早呀',
      durationMs: 1200,
      usage: { costUsdTicks: 0 },
      flags: [],
      reviewTag: '',
      reviewNote: '',
    },
    {
      id: 102,
      createdAt: t3,
      trigger: 'qq-p3',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'low',
      roleName: '小热狗',
      promptPreview: '昨晚群聊',
      assistantText: '看完了',
      durationMs: 2500,
      usage: { costUsdTicks: 0 },
      flags: [],
      reviewTag: '',
      reviewNote: '',
    },
    {
      id: 101,
      createdAt: t4,
      trigger: 'webui',
      model: 'gpt-6.3-astra',
      reasoningEffort: '',
      roleName: '小热狗',
      promptPreview: '跨年旧留底',
      assistantText: '新年好',
      durationMs: 900,
      usage: { costUsdTicks: 0 },
      flags: [],
      reviewTag: '',
      reviewNote: '',
    },
  ];

  const listVNode = EvalTurnList({ items, selectedId: 104, onSelect: () => {}, now });
  const dividers = collectByClass(listVNode, 'eval-date-divider').map((el) => el.text);
  assert.deepEqual(dividers, [
    '2026-12-18 周五 · 今天2 条',
    '2026-12-17 周四 · 昨天1 条',
    '2025-12-31 周三1 条',
  ]);

  const timeEls = collectByClass(listVNode, 'eval-item-time');
  assert.deepEqual(
    timeEls.map((el) => ({ text: el.text, title: el.props.title })),
    [
      { text: '12-18 10:36:45', title: '2026-12-18 周五 10:36:45' },
      { text: '12-18 08:12:03', title: '2026-12-18 周五 08:12:03' },
      { text: '12-17 21:04:09', title: '2026-12-17 周四 21:04:09' },
      { text: '2025-12-31 23:58:01', title: '2025-12-31 周三 23:58:01' },
    ],
  );

  const emptyVNode = EvalTurnList({ items: [], selectedId: null, onSelect: () => {}, now });
  assert.equal(walkVNode(emptyVNode, () => {}), '暂无匹配的留底记录');

  const detailVNode = EvalTurnDetail({
    selected: items[0],
    noteDraft: '',
    saving: false,
    onNoteInput: () => {},
    onSaveReview: () => {},
  });
  const detailHeadText = collectByClass(detailVNode, 'eval-detail-head')[0]?.text ?? '';
  assert.ok(detailHeadText.includes('#104'));
  assert.ok(detailHeadText.includes('2026-12-18 周五 10:36:45'));
  assert.ok(detailHeadText.includes('自主成长'));
  assert.ok(detailHeadText.includes('trusted'));
  assert.ok(detailHeadText.includes('6fb3058'));
  assert.ok(detailHeadText.includes('gemini-4-neon-xhigh (medium)'));
  assert.ok(detailHeadText.includes('引擎：agy'));

  const missingTimeDetail = EvalTurnDetail({
    selected: { ...items[0], createdAt: '' },
    noteDraft: '',
    saving: false,
    onNoteInput: () => {},
    onSaveReview: () => {},
  });
  assert.ok((collectByClass(missingTimeDetail, 'eval-detail-head')[0]?.text ?? '').includes('未知时间'));

  const emptyDetail = EvalTurnDetail({
    selected: null,
    noteDraft: '',
    saving: false,
    onNoteInput: () => {},
    onSaveReview: () => {},
  });
  assert.equal(walkVNode(emptyDetail, () => {}), '点击左侧一条留底查看完整上下文与标评');
});

test('createWebServer serves eval panel static assets and multi-day createdAt turns over loopback HTTP', async () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const evalStore = new EvalStore(':memory:');
  const token = 'test-console-token-0123456789abcdef';

  const day1Iso = '2026-12-17T03:15:20.000Z';
  const day2Iso = '2026-12-18T02:36:45.000Z';
  const baseUsage = {
    inputTokens: 100,
    cachedReadTokens: 0,
    outputTokens: 20,
    reasoningTokens: 0,
    costUsdTicks: 0,
    apiDurationMs: 100,
  };
  evalStore.recordTurn({
    turnId: 'day-1',
    createdAt: day1Iso,
    sessionId: 's-ui',
    trigger: 'qq-p1',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    roleName: '小热狗',
    promptPreview: '昨天留底',
    assistantText: 'ok',
    thinkingText: '',
    toolCalls: [],
    stopReason: 'end_turn',
    errorText: '',
    durationMs: 200,
    usage: baseUsage,
  });
  evalStore.recordTurn({
    turnId: 'day-2',
    createdAt: day2Iso,
    sessionId: 's-ui',
    trigger: 'evolution',
    model: 'gemini-4-neon-xhigh',
    reasoningEffort: 'medium',
    roleName: '小热狗',
    promptPreview: '今天留底',
    assistantText: 'ok',
    thinkingText: '',
    toolCalls: [],
    stopReason: 'end_turn',
    errorText: '',
    durationMs: 300,
    usage: baseUsage,
  });

  let boundPort = 0;
  const runtimeStub = Object.assign(new EventEmitter(), {
    getStatus: () => ({ engine: 'native', state: 'ready' }),
  }) as unknown as BrainManager;
  const evoRunnerStub = Object.assign(new EventEmitter(), {
    getStatus: () => ({ running: false }),
  }) as unknown as EvolutionRunner;

  const server = createWebServer({
    rootDir,
    dryRun: true,
    getConfig: () => ({ port: boundPort } as CompanionConfig),
    setConfig: () => {},
    consoleToken: token,
    runtime: runtimeStub,
    evalStore,
    extensionRegistry: {} as ExtensionRegistry,
    evolutionStore: {} as EvolutionStore,
    evolutionRunner: evoRunnerStub,
    onHotReload: async () => {},
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  boundPort = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  try {
    for (const [assetPath, expectedMime] of [
      ['/api.js', 'text/javascript'],
      ['/panels/eval.js', 'text/javascript'],
      ['/panels/chat.js', 'text/javascript'],
      ['/styles.css', 'text/css'],
    ] as const) {
      const res = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `${assetPath} should return 200`);
      assert.ok((res.headers.get('content-type') ?? '').includes(expectedMime));
    }

    const unauth = await fetch(`${baseUrl}/api/eval/turns`);
    assert.equal(unauth.status, 401);

    const turnsRes = await fetch(`${baseUrl}/api/eval/turns?limit=10`, {
      headers: { 'x-console-token': token },
    });
    assert.equal(turnsRes.status, 200);
    const body = (await turnsRes.json()) as { items: Array<{ turnId: string; createdAt: string }> };
    assert.deepEqual(
      body.items.map((it) => ({ turnId: it.turnId, createdAt: it.createdAt })),
      [
        { turnId: 'day-2', createdAt: day2Iso },
        { turnId: 'day-1', createdAt: day1Iso },
      ],
    );
  } finally {
    server.close();
    server.closeAllConnections?.();
    evalStore.close();
  }
});
