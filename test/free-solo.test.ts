import test from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AttentionScheduler } from '../src/scheduler/attention.ts';
import { handleLifeRoutes } from '../src/web/life-routes.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { loadConfig } from '../src/config.ts';
import { BackgroundResources } from '../src/life/resources.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { LifeStore } from '../src/life/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { EvolutionStore } from '../src/evolution/store.ts';
import { reviewSelf } from '../src/life/memory-review.ts';
import { runMemoryConsolidate } from '../src/life/memory-consolidate.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import type { BrainTurnOptions } from '../src/runtime/brain.ts';

test('free time survives a restart and connects a personal project, a scoped thought and completed growth', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-session-'));
  const cfg = loadConfig(rootDir);
  cfg.autonomy.routines.memory_consolidate.enabled = false;
  cfg.eval.enabled = false;
  cfg.activeRole = '小雨';
  fs.mkdirSync(path.join(rootDir, 'roles'));
  fs.writeFileSync(path.join(rootDir, 'roles', '小雨.md'), '你叫小雨，喜欢自然地聊天。');
  const db = path.join(rootDir, 'state', 'test.sqlite');
  let ms = Date.now();
  const now = () => ms;
  let store = new LifeStore(db, { now });
  const growth = new EvolutionStore(db, rootDir);
  const calls: Array<{ prompt: string; options: BrainTurnOptions; cwd: string; origin: string; system: string }> = [];
  let respond = async () => '今晚记下了一颗星';
  let cancel = () => {};
  let busy = true;
  const brainManager = {
    createEphemeralBrain(p: Parameters<BrainManager['createEphemeralBrain']>[0]) {
      return {
        start: async () => {}, stop() {}, getStatus: () => ({ sessionId: 's' }), getActiveTurn: () => null, cancelTurn: async () => cancel(),
        async sendPrompt(prompt: string, options: BrainTurnOptions) {
          calls.push({ prompt, options, cwd: p.cwd!, origin: p.mcpServers!.life.env!.LIFE_ORIGIN, system: p.systemPrompt });
          return { text: await respond(), stopReason: 'end_turn', record: null };
        },
      };
    },
  } as unknown as BrainManager;
  const create = () => new LifeRunner({
    rootDir, getConfig: () => cfg, brainManager, lifeStore: store, now, random: () => 0,
    getGrowthFeedback: () => growth.lifeFeedback(), foregroundBusy: () => busy,
    getMcpSnapshot: () => ({ mcpServers: { life: { command: 'node', args: [] } }, skills: [], trustedExtensionIds: [] }),
    getSkillIndexAppendix: () => '',
  });
  let runner = create();
  t.after(() => { runner.stop(); store.close(); growth.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  runner.start();
  assert.equal(store.getSolo().nextAt, ms + 180 * 60000);
  ms += 86400000;
  await runner.tick();
  assert.equal(calls.length, 0);
  busy = false;
  const later = ms + 86400000;
  const desk = path.join(rootDir, 'state', 'workspace');
  respond = async () => {
    fs.writeFileSync(path.join(desk, 'threads.md'), '星图进度');
    fs.writeFileSync(path.join(desk, 'journal.md'), '甲'.repeat(80000) + '日记尾部');
    store.updateState({ focus: '星空', updatedBy: 'solo' });
    store.pushThought({ summary: '一起看星星', targetKey: 'group:12345' });
    runner.planNextSolo(later, '明天接着画');
    return '我画好了第一颗星';
  };
  await Promise.all([runner.tick(), runner.tick()]);
  await flush();
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /小雨/);
  assert.equal(calls[0].cwd, desk);
  assert.equal(calls[0].origin, 'free_solo');
  assert.equal(calls[0].options.sourceScope, 'free_solo');
  assert.equal(calls[0].options.trustTier, 'trusted');
  assert.equal(calls[0].options.timeoutMs, 1800000);
  assert.equal(store.getSolo().nextAt, later);
  assert.match(JSON.stringify(store.recallLife('group:12345')), /一起看星星/);
  assert.doesNotMatch(JSON.stringify(store.recallLife('group:12345')), /第一颗星|日记尾部|星空/);
  assert.match(JSON.stringify(store.recallLife()), /我画好了第一颗星/);
  assert.doesNotMatch(JSON.stringify(store.recallLife('group:66666')), /一起看星星|日记尾部/);
  assert.ok(store.timeline().some(e => e.summary === '我画好了第一颗星'));
  const goal = growth.createGoal({ title: '星图工具', sourceScope: 'free_solo' });
  growth.updateGoal(goal.id, { status: 'completed', progressNote: '投影功能已就绪' });
  runner.stop();
  store.close();
  store = new LifeStore(db, { now });
  runner = create();
  runner.start();
  ms = later - 1;
  await runner.tick();
  assert.equal(calls.length, 1);
  ms++;
  respond = async () => '';
  await runner.tick();
  await flush();
  assert.equal(calls[1].options.trigger, 'free-solo');
  for (const word of ['日记尾部','星图进度','第一颗星','投影功能已就绪','明天接着画']) assert.ok(calls[1].prompt.includes(word), word);
  assert.ok(Buffer.byteLength(calls[1].prompt) <= 6144);
  assert.equal(store.getSolo().lastStatus, 'ok');
  assert.equal(store.getSolo().nextAt, ms + 180 * 60000);
  ms = store.getSolo().nextAt;
  cfg.autonomy.freeSolo.enabled = false;
  const intent = store.createIntent({ kind: 'solo', inMinutes: 0, title: '查资料', allowAgy: false, targetKey: 'group:12345' });
  await runner.tick();
  await flush();
  assert.equal(store.getIntent(intent.id)?.status, 'done');
  assert.equal(calls[2].options.trustTier, 'external');
  assert.equal(calls[2].origin, 'external');
  assert.equal(calls[2].options.sourceScope, 'group:12345');
  await runner.tick();
  assert.equal(calls.length, 3);
  await runner.startDelegate({ title: '调查', prompt: '找资料', trustOrigin: 'external', notifyTargetKey: 'group:12345' });
  await flush();
  assert.equal(calls[3].options.trigger, 'delegate');
  assert.equal(calls[3].options.trustTier, 'external');
  assert.equal(calls[3].origin, 'external');
  cfg.autonomy.freeSolo.enabled = true;
  respond = async () => { throw Error('offline'); };
  for (const delay of [15,30]) {
    await runner.tick();
    await flush();
    assert.equal(store.getSolo().nextAt, ms + delay * 60000);
    ms = store.getSolo().nextAt;
  }
  respond = () => new Promise(resolve => { cancel = () => resolve(''); });
  await runner.tick();
  await flush();
  assert.throws(() => runner.planNextSolo(ms + 100, '太快'));
  assert.equal(await runner.cancelRoutine(), true);
  await flush();
  assert.equal(store.getSolo().lastStatus, 'canceled');
  for (const call of calls.slice(4)) {
    assert.match(call.prompt, /我画好了第一颗星/);
    assert.ok(Buffer.byteLength(call.prompt) <= 6144);
  }
  assert.equal(store.getSolo().lastExperience?.summary, '我画好了第一颗星');
  assert.equal(store.recallLife().lastSolo?.summary, '我画好了第一颗星');
  assert.equal(runner.getStatus().runningRoutine, false);
});

test('memory review is selective, versioned and backed up; failed self batches resume without loss', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-memory-'));
  const cfg = loadConfig(rootDir);
  const dbPath = path.join(rootDir, 'state', 'test.sqlite');
  const lifeStore = new LifeStore(dbPath);
  const evalStore = new EvalStore(dbPath);
  const memoryStore = new MemoryStore({ rootDir, dbPath, getConfig: () => cfg });
  t.after(() => { memoryStore.close(); lifeStore.close(); evalStore.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  memoryStore.writeDoc('self.md', '# 自我笔记\n- 爱画画\n- npm test 通过\n- 委派任务 #2', { bypassEnabled: true });
  const check = reviewSelf(memoryStore);
  assert.equal(check.candidates.length, 2);
  assert.equal(check.before, memoryStore.readRawRel('self.md'));
  assert.throws(() => reviewSelf(memoryStore, { revision: check.revision, lines: [2] }));
  reviewSelf(memoryStore, { revision: check.revision, lines: [3] });
  assert.match(memoryStore.readRawRel('self.md'), /委派任务/);
  assert.doesNotMatch(memoryStore.readRawRel('self.md'), /npm test/);
  assert.throws(() => reviewSelf(memoryStore, { revision: check.revision, lines: [4] }));
  const backups = path.join(rootDir, 'state', 'memory-backups');
  assert.equal(fs.readFileSync(path.join(backups, fs.readdirSync(backups)[0], 'self.md'), 'utf8'), check.before);
  for (let i = 1; i <= 63; i++) evalStore.recordTurn({
    turnId: String(i), sessionId: 's', trigger: i === 1 ? 'delegate' : i === 2 ? 'solo-life' : 'free-solo',
    model: 'test', reasoningEffort: 'low', roleName: '', promptPreview: '来源：group:12345',
    assistantText: i === 1 ? '工程流水XYZ' : '生活', thinkingText: '', toolCalls: [], stopReason: 'end_turn', errorText: '', durationMs: 1,
    usage: { inputTokens: 1, cachedReadTokens: 0, outputTokens: 1, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 1 },
  });
  const prompts: string[] = [];
  const run = () => runMemoryConsolidate({
    rootDir, mode: 'manual', getConfig: () => cfg, getSecrets: () => [], lifeStore, memoryStore, evalStore,
    isCanceled: () => false, invokeModel: async ({userPrompt}) => {
      prompts.push(userPrompt);
      return prompts.length === 2 ? {ok:false, text:'', error:'retry'} : {ok:true, text:'<<<SUMMARY>>>\n无需改动\n<<<SCOPE>>>\nUNCHANGED\n<<<END>>>'};
    },
  });
  await run();
  assert.equal(lifeStore.getRoutineState('memory_consolidate').cursorId, 61);
  assert.match(prompts[0], /预约活动.*group:12345/);
  assert.match(prompts[0], /自由独处/);
  assert.doesNotMatch(prompts[0], /工程流水XYZ/);
  await run();
  assert.equal(lifeStore.getRoutineState('memory_consolidate').cursorId, 63);
  assert.match(prompts[2], /自由独处 #62/);
});

test('nested delegates inherit scope, join exactly once, resume their session and cancel together', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-life-'));
  const cfg = loadConfig(rootDir);
  cfg.brain.foreground.engine = 'native';
  cfg.brain.delegate = null;
  const store = new LifeStore(path.join(rootDir, 'state', 'test.sqlite'));
  const reports: number[] = [];
  const calls: Array<{id: number; prompt: string; tier?: string; scope: string; session?: string}> = [];
  const release = new Map<number, (text: string) => void>();
  const brainManager = {
    createEphemeralBrain(p: Parameters<BrainManager['createEphemeralBrain']>[0]) {
      const env = p.mcpServers!.system.env!;
      const id = Number(env.LIFE_TASK_ID);
      return {
        start: async () => {}, stop() {}, getStatus: () => ({ sessionId: p.sessionId || 'session-' + id }),
        cancelTurn: async () => release.get(id)?.(''),
        async sendPrompt(prompt: string, options: BrainTurnOptions) {
          calls.push({ id, prompt, tier: options.trustTier, scope: env.LIFE_TARGET, session: p.sessionId });
          const text = prompt.includes('子任务回报') ? '汇总完成' :
            await new Promise<string>(resolve => release.set(id, resolve));
          if (text === '任务失败') return { text: '', stopReason: 'error' };
          const review = text === '乙的资料' ? {failedTools: ['read_image']} : undefined;
          return { text, review, stopReason: 'end_turn' };
        },
      };
    },
  } as unknown as BrainManager;
  const runner = new LifeRunner({
    resources: new BackgroundResources(() => 3),
    rootDir, getConfig: () => cfg, brainManager, lifeStore: store,
    onDelegateFinished: task => reports.push(task.id),
    getMcpSnapshot: () => ({ mcpServers: { system: { command: 'node', args: [] } }, skills: [], trustedExtensionIds: [] }),
    getSkillIndexAppendix: () => '',
  });
  t.after(() => { runner.stop(); store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const input = { title: '查资料', prompt: '比较两份资料', trustOrigin: 'external' as const, sourceScope: 'group:12345' };
  const start = async (extra: Partial<Parameters<LifeRunner['startDelegate']>[0]> = {}) => {
    const out = await runner.startDelegate({ ...input, ...extra });
    assert.ok(out.started);
    return out.task.id;
  };
  const parent = await start();
  assert.equal((await runner.startDelegate(input)).started, true);
  const [a, b] = await Promise.all([1, 2].map(i => start({ prompt: '核对资料 ' + i,
    parentTaskId: parent, trustOrigin: 'trusted', sourceScope: 'webui', notifyTargetKey: 'private:99999',
  })));
  assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.tier === 'external' && c.scope === input.sourceScope));
  assert.ok(store.children(parent).every(c => c.replyTarget === 'task:' + parent && !c.notifyTargetKey));
  release.get(parent)!('等结果');
  release.get(a)!('甲的资料');
  assert.equal((await runner.waitForTask(a))?.status, 'completed');
  assert.equal((await runner.waitForTask(parent, 5))?.status, 'running');
  assert.deepEqual(reports, []);
  release.get(b)!('乙的资料');
  assert.equal((await runner.waitForTask(parent))?.summary, '汇总完成');
  assert.match(calls.at(-1)!.prompt, /甲的资料/);
  assert.match(calls.at(-1)!.prompt, /乙的资料/);
  assert.deepEqual(store.getDelegateTask(parent)?.review?.failedTools, ['read_image']);
  assert.deepEqual(reports, [parent]);
  assert.equal((await runner.startDelegate({ ...input, sourceScope: 'group:99999', resumeId: parent })).started, false);
  const next = await start({ resumeId: parent });
  assert.equal(calls.at(-1)?.session, 'session-' + parent);
  const child = await start({ parentTaskId: next, prompt: '查子项' });
  await runner.cancelDelegate(next);
  assert.equal((await runner.waitForTask(next))?.status, 'canceled');
  assert.equal((await runner.waitForTask(child))?.status, 'canceled');
  assert.deepEqual(reports, [parent]);
  const failed = await start();
  release.get(failed)!('任务失败');
  const task = await runner.waitForTask(failed);
  assert.equal(task?.status, 'failed');
  assert.equal(task?.summary, '');
  assert.match(task?.errorText ?? '', /error/);
});

test('external delegate listing, lookup and cancellation respect the original recipient and scope', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'life-routing-'));
  const cfg = loadConfig(rootDir);
  const store = new LifeStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const source = 'group:88888';
  const create = (replyTarget: string, trustOrigin: 'external' | 'trusted' = 'external') =>
    store.createDelegateTask({ title: 'fixture', prompt: 'sample', engine: 'native', model: 'test',
      cwd: rootDir, sourceScope: source, replyTarget, notifyTargetKey: '', trustOrigin });
  const root = create(source);
  const solo = create('solo');
  store.finishDelegateTask(solo.id, { status: 'completed', summary: 'scheduled activity' });
  create('solo', 'trusted');
  const canceled: number[] = [];
  async function request(actor: string, scope: string, query = '?limit=1', cancelId = 0) {
    const req: Partial<IncomingMessage> = { method: cancelId ? 'POST' : 'GET', headers: { 'x-mcp-actor': actor, 'x-life-target': scope } };
    const url = new URL('http://localhost/api/life/delegates' + (cancelId ? '/cancel' : query));
    let status = 0;
    let ids: number[] = [];
    await handleLifeRoutes(req as IncomingMessage, {} as ServerResponse, url, {
      rootDir, lifeStore: store, getConfig: () => cfg, setConfig() {},
      scheduler: { getActiveSourceScope: () => scope, getActiveTrustTier: () => 'external' } as AttentionScheduler,
      lifeRunner: { getStatus: () => null, cancelDelegate: async (id: number) => canceled.push(id) } as unknown as LifeRunner,
      readJsonBody: async () => ({ id: cancelId }),
      sendJson: (_, code, data) => {
        status = code;
        ids = (data as { items?: Array<{ id: number }> }).items?.map(item => item.id) ?? [];
      },
    });
    return { status, ids };
  }
  assert.deepEqual(await request('foreground', source), { status: 200, ids: [root.id] });
  assert.deepEqual(await request('foreground', source, '?id=' + root.id), { status: 200, ids: [root.id] });
  assert.deepEqual(await request('external', source), { status: 200, ids: [solo.id] });
  assert.deepEqual(await request('external', source, '?id=' + solo.id), { status: 200, ids: [solo.id] });
  assert.equal((await request('external', 'group:99999', '?id=' + solo.id)).status, 404);
  assert.equal((await request('foreground', source, '?id=' + solo.id)).status, 404);
  assert.equal((await request('foreground', source, '', solo.id)).status, 404);
  assert.equal((await request('foreground', source, '', root.id)).status, 200);
  assert.deepEqual(canceled, [root.id]);
});
