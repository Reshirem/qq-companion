import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { runMemoryConsolidate, type RoutineInvokeFn } from '../src/life/memory-consolidate.ts';
import { LifeStore } from '../src/life/store.ts';
import { MemoryStore, splicePersonScopeSection } from '../src/memory/store.ts';

const scope = 'group:10001';
const other = 'private:10002';
const person = 'person:20001';
const unixSec = 1_750_000_001;
const message = { userId: '20001', sender: '甲', messageId: '101', time: unixSec * 1000, text: '周二去天文台' };
const first = { unixSec, nativeId: '101', message };

function fixture(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-reliable-memory-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.allow.groups = ['10001'];
  const dbPath = path.join(rootDir, 'state', 'test.sqlite');
  const getConfig = () => cfg;
  let lifeStore = new LifeStore(dbPath);
  const memoryStore = new MemoryStore({ rootDir, dbPath, getConfig });
  t.after(() => {
    memoryStore.close();
    lifeStore.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  lifeStore.saveMemoryScopeCursor(scope, unixSec - 1, '100');
  const rows = [first];
  const run = (invokeModel: RoutineInvokeFn, mode: 'manual' | 'auto' = 'manual') => runMemoryConsolidate({
    rootDir, mode, getConfig, getSecrets: () => [], memoryStore, lifeStore, invokeModel,
    isCanceled: () => false,
    qqChannel: {
      isKeyAllowed: key => key === scope,
      listConversations: () => ({ conversations: [{ key: scope }] }),
      readScopeMessagesSince: async (key, cursor) => {
        assert.equal(key, scope);
        return rows.filter(r => r.unixSec > cursor.afterUnixSec ||
          (r.unixSec === cursor.afterUnixSec && Number(r.nativeId) > Number(cursor.afterNativeId)));
      },
    },
  });
  return {
    rootDir, memoryStore, rows, run, lifeStore,
    restart() { lifeStore.close(); lifeStore = new LifeStore(dbPath); },
    last: () => lifeStore.getMemoryScopeCursor(scope)?.lastNativeId,
  };
}

function output(...blocks: string[]): RoutineInvokeFn {
  return async () => ({ ok: true, text: ['<<<SCOPE>>>', ...blocks, '<<<END>>>'].join('\n') });
}

test('#4 comment 2: missing messages in the oldest repair do not starve newer repairs', async t => {
  const { run, rows, memoryStore, last } = fixture(t);
  const bad = output('已保存', '<<<PERSON:20001|note>>>', '填'.repeat(2000));
  await run(bad, 'auto');
  rows.splice(0, 1, { ...first, nativeId: '102', message: { ...message, messageId: '102', text: '观察流星' } });
  await run(bad, 'auto');
  assert.equal(last(), '102');
  const unavailable = await run(async () => assert.fail('no evidence'));
  assert.match(unavailable.error, /原消息/);
  await run(output('UNCHANGED', '<<<PERSON:20001|note>>>', '观察流星'));
  assert.match(memoryStore.readTarget({ target: person, scope }).content, /观察流星/);
  assert.equal(last(), '102');
  assert.match((await run(async () => assert.fail('no evidence'))).error, /原消息/);
});

test('#4 comment 2: an unknown person never discards valid people, the page or progress', async t => {
  const { run, memoryStore, last, restart } = fixture(t);
  const result = await run(output('周二去天文台', '<<<PERSON:20002|note>>>', '不在本批',
    '<<<PERSON:20001|note>>>', '喜欢观星'));
  assert.equal(result.status, 'ok', result.error);
  assert.match(result.error, /20002/);
  assert.equal(memoryStore.readTarget({ target: 'person:20002' }).found, false);
  assert.match(memoryStore.readTarget({ target: person, scope }).content, /喜欢观星/);
  assert.match(memoryStore.readTarget({ target: scope }).content, /天文台/);
  restart();
  assert.equal(last(), '101');
  assert.equal((await run(async () => assert.fail('unexpected replay'))).status, 'skipped');
});

test('#4 comment 2: nightly edits and ordinary notes budget only the changed sections', async t => {
  const { memoryStore, run, last } = fixture(t);
  const old = splicePersonScopeSection('', '20001', other, '以前'.repeat(730), '星图爱好者', '甲');
  memoryStore.writeDoc(person, old);
  const change = '本群'.repeat(450);
  const result = await run(output('本周活动', '<<<PERSON:20001|note>>>', change));
  assert.equal(result.status, 'ok', result.error);
  assert.equal(last(), '101');
  memoryStore.appendNote({ target: person, scope, text: '下周拍星轨' });
  const visible = memoryStore.readTarget({ target: person, scope }).content;
  assert.ok(visible.includes(change));
  assert.match(visible, /星图爱好者/);
  assert.match(visible, /下周拍星轨/);
  assert.doesNotMatch(visible, /以前/);
  assert.equal(memoryStore.readTarget({ target: person, scope: other }).content.includes('以前'.repeat(730)), true);
  assert.throws(() => memoryStore.appendNote({ target: person, scope, text: '填'.repeat(1200) }), /上限/);
});

test('#4 comment 2: failed speaker edits survive restart for manual repair without reapplying the batch', async t => {
  const { memoryStore, rows, run, last, restart } = fixture(t);
  memoryStore.appendNote({ scope, target: person, text: '旧记录' });
  const result = await run(output('本周活动', '<<<PERSON:20001|note>>>', '填'.repeat(2000),
    '<<<DIARY>>>', '2026-12-03 旧活动'));
  assert.equal(result.status, 'ok', result.error);
  assert.match(result.error, /20001.*上限/);
  assert.equal(last(), '101');
  assert.match(memoryStore.readTarget({ target: person, scope }).content, /旧记录/);
  restart();
  rows.push({ ...first, nativeId: '102', message: { ...message, messageId: '102', text: '新活动' } });
  assert.equal((await run(output('新活动'), 'auto')).status, 'ok');
  assert.equal(last(), '102');
  const repaired = await run(async ({ userPrompt }) => {
    assert.ok(userPrompt.includes('周二去天文台'));
    assert.ok(!userPrompt.includes('新活动'));
    return { ok: true, text: '<<<SCOPE>>>\n过时活动\n<<<PERSON:20001|note>>>\n已补记\n<<<DIARY>>>\n2026-12-04 错误归档\n<<<END>>>' };
  });
  assert.equal(repaired.status, 'ok', repaired.error);
  assert.equal(last(), '102');
  assert.match(memoryStore.readTarget({ target: person, scope }).content, /已补记/);
  assert.match(memoryStore.readTarget({ target: scope }).content, /新活动/);
  assert.doesNotMatch(memoryStore.readTarget({ target: 'diary:2026-12' }).content, /错误归档/);
  assert.equal((await run(async () => assert.fail('already repaired'))).status, 'skipped');
});

test('#4 comment 2: truncation and failed cursor persistence remain retryable without duplicate archives', async t => {
  const { memoryStore, lifeStore, run, last } = fixture(t);
  const truncated = await run(async () => ({ ok: true, text: '<<<SCOPE>>>\n半截' }));
  assert.equal(truncated.status, 'error');
  assert.equal(last(), '100');
  const restore = t.mock.method(lifeStore, 'saveMemoryScopeCursor', () => { throw Error('disk full'); });
  const report = output('活动', '<<<DIARY>>>', '2026-12-01 看星星', '<<<INTEREST>>>', '学习天文学');
  assert.equal((await run(report)).status, 'error');
  assert.equal(last(), '100');
  restore.mock.restore();
  assert.equal((await run(report)).status, 'ok');
  assert.equal(last(), '101');
  assert.equal(memoryStore.readTarget({ target: 'diary:2026-12' }).content.match(/看星星/g)?.length, 1);
  assert.equal(lifeStore.listCandidates().length, 1);
});

test('#4 comment 3: hidden long-token hits cannot suppress short-token matches; visible exact wins', t => {
  const { memoryStore } = fixture(t);
  const find = () => memoryStore.search({ query: '天文台 AI', scope }).hits;
  memoryStore.writeDoc(scope, '我们聊 AI');
  assert.deepEqual(find().map(h => h.target), [scope]);
  memoryStore.appendNote({ target: person, scope: other, text: '天文台 AI 只在私聊' });
  assert.deepEqual(find().map(h => h.target), [scope]);
  memoryStore.appendNote({ target: person, scope, text: '天文台的新闻' });
  assert.deepEqual(find().map(h => h.target).sort(), [scope, person]);
  memoryStore.writeDoc(scope, '天文台 AI');
  const exact = find();
  assert.equal(exact[0].target, scope);
  assert.deepEqual(exact[0].snippets, ['天文台 AI']);
  assert.ok(!JSON.stringify(exact).includes('只在私聊'));
});

test('#4 comment 3: filtering 80 more relevant hidden documents cannot hide a valid matching page', t => {
  const { rootDir, memoryStore } = fixture(t);
  memoryStore.writeDoc(scope, '可见记录 天文台 ' + '长'.repeat(200));
  for (let n = 0; n < 85; n++) {
    fs.writeFileSync(path.join(rootDir, 'state', 'memory', 'people', (30000 + n) + '.md'),
      '## private:10002\n天文台 '.repeat(5));
  }
  assert.deepEqual(memoryStore.search({ query: '天文台', scope, limit: 1 }).hits.map(h => h.target), [scope]);
});
