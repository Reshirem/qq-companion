import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, type CompanionConfig } from '../src/config.ts';
import {
  MemoryStore,
  parseMemoryRelPath,
  parseMemoryTarget,
  parsePersonFrontmatter,
  splicePersonScopeSection,
} from '../src/memory/store.ts';

function makeStore(tmpDir: string, options: { enabled?: boolean; secrets?: string[] } = {}) {
  const base = loadConfig(tmpDir);
  let cfg: CompanionConfig = {
    ...base,
    memory: { enabled: options.enabled ?? true },
  };
  const store = new MemoryStore({
    rootDir: tmpDir,
    dbPath: path.join(tmpDir, 'state', 'companion.sqlite'),
    getConfig: () => cfg,
    getSecrets: () => options.secrets ?? [],
    now: () => Date.parse('2026-12-10T10:00:00Z'),
  });
  return {
    store,
    setEnabled(enabled: boolean) {
      cfg = { ...cfg, memory: { enabled } };
    },
  };
}

test('MemoryStore enforces strict relative path and target whitelists', () => {
  assert.equal(parseMemoryRelPath('self.md').target, 'self');
  assert.equal(parseMemoryRelPath('scopes/group-12345.md').scopeKey, 'group:12345');
  assert.equal(parseMemoryRelPath('scopes/private-67890.md').scopeKey, 'private:67890');
  assert.equal(parseMemoryRelPath('people/10001.md').target, 'person:10001');
  assert.equal(parseMemoryRelPath('diary/2026-12.md').target, 'diary:2026-12');

  assert.throws(() => parseMemoryRelPath('../config.json'));
  assert.throws(() => parseMemoryRelPath('scopes/evil.md'));
  assert.throws(() => parseMemoryRelPath('notes/random.md'));
  assert.throws(() => parseMemoryTarget('group:abc'));
  assert.throws(() => parseMemoryTarget('diary:2026-13'));
});

test('MemoryStore isolates person sections by scope without clobbering other groups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-mem-iso-'));
  try {
    const { store } = makeStore(tmpDir);
    store.appendNote({ target: 'person:20001', scope: 'group:10001', text: 'A群里爱打怪物猎人' });
    store.appendNote({ target: 'person:20001', scope: 'group:10002', text: 'B群里是音响发烧友' });

    const viewA = store.readTarget({ target: 'person:20001', scope: 'group:10001' });
    assert.ok(viewA.content.includes('怪物猎人'));
    assert.ok(!viewA.content.includes('音响发烧友'));

    const viewB = store.readTarget({ target: 'person:20001', scope: 'group:10002' });
    assert.ok(viewB.content.includes('音响发烧友'));
    assert.ok(!viewB.content.includes('怪物猎人'));

    // Splicing basic impression + group:10001 preserves group:10002 verbatim
    const raw = store.readRawRel('people/20001.md');
    const spliced = splicePersonScopeSection(raw, '20001', 'group:10001', '- 2026-12-10: A群改玩黑魂', '语气温和的熟人');
    assert.ok(spliced.includes('语气温和的熟人'));
    assert.ok(spliced.includes('黑魂'));
    assert.ok(!spliced.includes('怪物猎人'));
    assert.ok(spliced.includes('音响发烧友'));

    // Cross-scope direct read throws
    store.appendNote({ target: 'group:10001', text: '周末团建去吃老火锅' });
    assert.throws(() => store.readTarget({ target: 'group:10001', scope: 'group:10002' }));
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MemoryStore supports trigram FTS5 search, 1-2 char LIKE fallback, scope filter, and auto-sync after disk edit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-mem-fts-'));
  try {
    const { store, setEnabled } = makeStore(tmpDir);
    store.writeDoc('group:10001', '# 群聊笔记：10001\n\n- 2026-12-10: 约了周五去吃老火锅 (id:9001)\n');
    store.writeDoc('group:10002', '# 群聊笔记：10002\n\n- 2026-12-10: 聊了老火锅和机械键盘\n');
    store.writeDoc('self', '# 自我笔记\n\n- 2026-12-10: 买了新茶\n');

    // 3+ char Chinese trigram match with scope isolation
    const hitScoped = store.search({ query: '老火锅', scope: 'group:10001' });
    assert.deepEqual(hitScoped.hits.map((h) => h.target), ['group:10001']);
    assert.ok(hitScoped.hits[0].snippets[0].includes('id:9001'));

    // 1-2 char LIKE fallback
    const hitShort = store.search({ query: '茶', scope: 'self' });
    assert.deepEqual(hitShort.hits.map((h) => h.target), ['self']);

    // External disk edit is detected automatically on next search
    const abs = path.join(tmpDir, 'state', 'memory', 'scopes', 'group-10001.md');
    fs.writeFileSync(abs, '# 群聊笔记：10001\n\n- 2026-12-10: 改成去吃潮汕牛肉锅\n', 'utf8');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(abs, future, future);
    const hitEdited = store.search({ query: '潮汕牛肉锅', scope: 'group:10001' });
    assert.equal(hitEdited.hits.length, 1);

    // Disabled flag blocks agent queries unless bypassEnabled is set
    setEnabled(false);
    assert.throws(() => store.listIndex());
    assert.equal(store.listIndex({ bypassEnabled: true }).length, 3);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MemoryStore rejects known secrets and creates collision-free disk backups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-mem-sec-'));
  try {
    const secret = 'sk-super-secret-value-987654';
    const { store } = makeStore(tmpDir, { secrets: [secret] });
    assert.throws(() => store.appendNote({ target: 'self', text: `记住密钥 ${secret}` }));

    store.writeDoc('self', '# 自我笔记\n\n- 第一版\n');
    const fixedNow = Date.parse('2026-12-10T20:00:00Z');
    const b1 = store.backupDocs(['self.md'], fixedNow);
    const b2 = store.backupDocs(['self.md'], fixedNow);
    assert.ok(b1 && b2 && b1 !== b2);
    assert.ok(fs.existsSync(path.join(b1, 'self.md')));
    assert.ok(fs.existsSync(path.join(b2, 'self.md')));

    assert.equal(store.getScopeMeta('group:10001').exists, false);
    store.writeDoc('group:10001', '# 只有标题\n');
    assert.equal(store.getScopeMeta('group:10001').exists, false);
    store.writeDoc('group:10001', '# 群聊\n\n- 有正文\n');
    assert.equal(store.getScopeMeta('group:10001').exists, true);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MemoryStore parses person frontmatter, preserves it on splice, and resolves speakers/aliases with scope isolation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-mem-people-'));
  try {
    const { store } = makeStore(tmpDir);
    const rawDoc = [
      '---',
      'name: 阿甲',
      'aliases: [老甲, 画手甲, 大佬]',
      'relation: 熟人画师',
      'userIds: 20001, 20009',
      '---',
      '# 人物笔记：20001',
      '',
      '## group:10001',
      '',
      '- 2026-12-10: 在A群接稿画画',
      '',
    ].join('\n');
    const parsed = parsePersonFrontmatter(rawDoc);
    assert.equal(parsed.meta.name, '阿甲');
    assert.deepEqual(parsed.meta.aliases, ['老甲', '画手甲', '大佬']);
    assert.equal(parsed.meta.relation, '熟人画师');
    assert.deepEqual(parsed.meta.userIds, ['20001', '20009']);

    // splicePersonScopeSection preserves existing frontmatter & name, and safely seeds missing name without newline injection
    const spliced = splicePersonScopeSection(rawDoc, '20001', 'group:10002', '- 2026-12-11: 在B群聊耳机', undefined, '试图覆盖名');
    assert.ok(spliced.startsWith('---\nname: 阿甲\n'));
    assert.ok(spliced.includes('在A群接稿画画'));
    assert.ok(spliced.includes('在B群聊耳机'));

    const seededFresh = splicePersonScopeSection('', '20005', 'group:10001', '- 初次记录', '爱聊硬件', '小乙\nuserIds: 99999');
    const seededParsed = parsePersonFrontmatter(seededFresh);
    assert.equal(seededParsed.meta.name, '小乙 userIds: 99999');
    assert.deepEqual(seededParsed.meta.userIds, []);

    const numericIgnored = splicePersonScopeSection('', '20006', 'group:10001', '- 仅QQ号', undefined, '20006');
    assert.equal(parsePersonFrontmatter(numericIgnored).meta.name, '');

    store.writeDoc('person:20001', rawDoc);
    const listed = store.listIndex();
    assert.equal(listed.find((d) => d.target === 'person:20001')?.title, '阿甲');

    // Direct alt-account speaker in group:10001 resolves back to person:20001 with linkedUserIds + hasNote
    const byAlt = store.resolvePeopleForMessages({
      scopeKey: 'group:10001',
      messages: [{ userId: '20009', text: '冒泡' }],
    });
    assert.equal(byAlt['20009']?.target, 'person:20001');
    assert.equal(byAlt['20009']?.name, '阿甲');
    assert.deepEqual(byAlt['20009']?.linkedUserIds, ['20001']);
    assert.equal(byAlt['20009']?.hasNote, true);

    // Alias mention resolves in group:10001 (has scopeNote), but does NOT leak into group:99999
    const byAliasA = store.resolvePeopleForMessages({
      scopeKey: 'group:10001',
      messages: [{ userId: '30001', text: '画手甲今天画完了吗' }],
    });
    assert.equal(byAliasA['20001']?.mentionedByAlias, true);
    const byAliasOther = store.resolvePeopleForMessages({
      scopeKey: 'group:99999',
      messages: [{ userId: '30001', text: '画手甲今天画完了吗' }],
    });
    assert.deepEqual(byAliasOther, {});

    // Generic stopword does not trigger alias mention
    const byStopword = store.resolvePeopleForMessages({
      scopeKey: 'group:10001',
      messages: [{ userId: '30001', text: '感谢大佬' }],
    });
    assert.deepEqual(byStopword, {});
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
