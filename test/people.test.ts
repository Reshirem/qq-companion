import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PeopleStore } from '../src/qq/people.ts';

test('PeopleStore observes cards, resolves speakers and alias mentions, respects confirmed locks, merges, and imports legacy JSON', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-people-'));
  const filePath = path.join(tmpDir, 'qq-people.json');
  const store = new PeopleStore(filePath, { flushDelayMs: 0 });

  // Observe group cards across two groups and ignore self
  assert.equal(store.observe({ userId: '10001', key: 'group:88888', card: '我自己', ignoreUserId: '10001' }), null);
  store.observe({ userId: '20001', key: 'group:88888', nickname: '原昵称A', card: '画师甲', ignoreUserId: '10001' });
  store.observe({ userId: '20001', key: 'group:99999', nickname: '原昵称A', card: '别群名片A', ignoreUserId: '10001' });

  // Agent upsert adds aliases, relation, and impression
  const up1 = store.upsertByAgent({
    userId: '20001',
    name: '阿甲',
    addAliases: ['老甲', '画手甲'],
    relation: '同好群画师',
    impression: '擅长画龙，说话很幽默',
  });
  assert.equal(up1.ok, true);
  assert.equal(up1.person.name, '阿甲');
  assert.deepEqual(up1.person.aliases, ['老甲', '画手甲']);

  // Manual save + confirmed lock protects filled fields from agent overwrite
  const p2 = store.saveManual({
    userIds: ['20002'],
    name: '哥哥',
    aliases: ['号主大人'],
    relation: '哥哥',
    impression: '一直照顾我',
    confirmed: true,
  });
  const lockedRes = store.upsertByAgent({
    userId: '20002',
    name: '误改称呼',
    removeAliases: ['号主大人'],
    addAliases: ['笨蛋哥哥'],
    relation: '路人',
  });
  assert.deepEqual(lockedRes.lockedFields, ['name', 'relation', 'aliases(remove)']);
  assert.equal(lockedRes.person.name, '哥哥');
  assert.ok((lockedRes.person.aliases as string[]).includes('号主大人'));
  assert.ok((lockedRes.person.aliases as string[]).includes('笨蛋哥哥'));

  // resolveForMessages returns compact profiles for direct speakers AND alias-mentioned people
  const resolved = store.resolveForMessages({
    key: 'group:88888',
    ownerQQ: '20002',
    selfUserId: '10001',
    messages: [
      { messageId: 'id:1', userId: '20001', sender: '画师甲', text: '听说哥哥今天买新耳机了？', time: 1000 },
    ],
  });
  assert.equal(resolved['20001']?.name, '阿甲');
  assert.equal('otherCards' in (resolved['20001'] ?? {}), false);
  assert.equal(store.getByUserId('20001')?.groupCards['group:99999']?.card, '别群名片A');
  assert.equal(resolved['20002']?.name, '哥哥');
  assert.equal(resolved['20002']?.isOwner, true);
  assert.equal(resolved['20002']?.mentionedByAlias, true);

  // Merge alt account into primary person
  const alt = store.saveManual({ userIds: ['20009'], name: '小号甲', aliases: ['备用号'] });
  const primary = store.getByUserId('20001')!;
  const merged = store.mergePeople(primary.id, alt.id);
  assert.deepEqual(merged.userIds, ['20001', '20009']);
  assert.ok(merged.aliases.includes('小号甲'));
  assert.ok(merged.aliases.includes('备用号'));
  assert.equal(store.getById(alt.id), null);

  // Non-destructive legacy qq-bridge JSON import
  const legacyFile = path.join(tmpDir, 'legacy-people.json');
  fs.writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    people: [
      {
        id: 'p_legacy1',
        userIds: ['30001'],
        name: '龙獭',
        aliases: ['獭獭'],
        qqNickname: '獭',
        groupCards: { 'group:88888': { card: '战斗獭獭', seenAt: '2026-12-01T00:00:00.000Z' } },
        relation: '群友',
        impression: '经常开包',
        confirmed: true,
        source: 'manual',
        seenCount: 12,
        firstSeenAt: '2026-11-01T00:00:00.000Z',
        lastSeenAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      // Existing userId 20002 should NOT overwrite locked name '哥哥'
      {
        id: 'p_legacy2',
        userIds: ['20002'],
        name: '旧名字',
        aliases: ['老别名'],
        qqNickname: '',
        groupCards: {},
        relation: '',
        impression: '',
        confirmed: false,
        source: 'auto',
      },
    ],
  }));
  const imp = store.importFromFile(legacyFile);
  assert.equal(imp.imported, 1);
  assert.equal(imp.updated, 1);
  assert.equal(store.getByUserId('30001')?.name, '龙獭');
  assert.equal(store.getByUserId('20002')?.name, '哥哥');
  assert.ok(store.getByUserId('20002')?.aliases.includes('老别名'));

  // Reload from disk preserves all entries
  store.flush();
  const reloaded = new PeopleStore(filePath, { flushDelayMs: 0 });
  assert.equal(reloaded.getStats().total, 3);
  assert.equal(reloaded.deletePerson(p2.id), true);
  assert.equal(reloaded.getStats().total, 2);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
