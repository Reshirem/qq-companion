import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { loadConfig } from '../src/config.ts';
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
  assert.equal(calls[0].options.trustTier, 'trusted');
  assert.equal(calls[0].options.timeoutMs, 1800000);
  assert.equal(store.getSolo().nextAt, later);
  assert.match(store.foregroundSummary('group:12345',''), /一起看星星/);
  assert.doesNotMatch(store.foregroundSummary('group:66666',''), /一起看星星|日记尾部/);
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
