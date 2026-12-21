import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { MemoryStore, splicePersonScopeSection } from '../src/memory/store.ts';
import { handleMemoryRoutes } from '../src/web/memory-routes.ts';

function request(method: string, headers: Record<string, string>, body: Record<string, unknown> = {}) {
  return { method, headers } as any;
}

async function callRoute(
  req: any,
  pathname: string,
  memoryStore: MemoryStore,
  body: Record<string, unknown> = {},
) {
  let response: { status: number; body: any } | undefined;
  await handleMemoryRoutes(req, {} as any, new URL(`http://127.0.0.1${pathname}`), {
    rootDir: '',
    getConfig: () => loadConfig(''),
    setConfig: () => {},
    memoryStore,
    scheduler: {
      getActiveTrustTier: () => 'external',
      getActiveSourceScope: () => 'group:10001',
    } as any,
    readJsonBody: async () => body,
    sendJson: (_res, status, value) => { response = { status, body: value }; },
  });
  return response!;
}

test('external memory routes bind reads and notes to the active source scope', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-route-scope-'));
  const cfg = loadConfig(rootDir);
  const store = new MemoryStore({ rootDir, dbPath: path.join(rootDir, 'state', 'test.sqlite'), getConfig: () => cfg });
  t.after(() => { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  store.appendNote({ target: 'person:20001', scope: 'group:10001', text: 'A场合经历' });
  store.appendNote({ target: 'person:20001', scope: 'group:10002', text: 'B场合经历' });
  store.appendNote({ target: 'group:10001', text: 'A群记录' });

  assert.throws(() => splicePersonScopeSection('', '30003', 'group:10001', '旧内容\n## private:30003\n越界'), /另起/);
  store.writeDoc('self.md', 'private-secret');
  store.writeDoc('people/30003.md', [
    '---', 'name: 示例', 'legacy: private-secret', '---', '旧笔记 private-secret', '## 基本印象','共享绘画兴趣',
    '## private:30003', 'private-secret 私聊未完', '## group:10001', '群里画展',
  ].join('\n'));
  store.writeDoc('diary/2026-12.md', '- 2026-12-01 [private:30003]: private-secret [group:10001]\n- 2026-12-02 [group:10001]: 群里画展');
  const external = { 'x-mcp-actor': 'external', 'x-life-target': 'group:10001' };
  const foreground = { 'x-mcp-actor':'foreground', 'x-life-target':'private:30003' };
  for (const target of ['self.md','scopes/private-30003.md','private:30003']) {
    const blocked = await callRoute(request('POST',foreground), '/api/memory/read',store,{ target,scope:'self',admin:true });
    assert.equal(blocked.status,400);
  }
  for (const scopeKey of ['private:30003','group:10001']) {
    const profile = store.resolvePeopleForMessages({scopeKey,messages:[{userId:'30003'}]})['30003'];
    assert.equal(profile.basicImpression,'共享绘画兴趣');
    assert.equal(profile.scopeNote,scopeKey.startsWith('group') ? '群里画展' : 'private-secret 私聊未完');
  }
  for (const target of ['person:30003', 'diary/2026-12.md']) {
    const result = await callRoute(request('POST', foreground), '/api/memory/read',store,{ target,scope:'private:30003' });
    assert.equal(result.status,200);
    assert.match(result.body.result.content,/群里画展/);
    assert.doesNotMatch(result.body.result.content,/private-secret/);
  }
  const hits = await callRoute(request('POST',foreground), '/api/memory/search',store,{query:'private-secret',scope:'private:30003'});
  assert.deepEqual(hits.body.result.hits,[]);
  for (const target of ['self.md','group:10001','group:10002']) {
    const blocked = await callRoute(request('POST', foreground), '/api/memory/note',store,{ target,text:'越界' });
    assert.equal(blocked.status,400);
  }
  assert.equal((await callRoute(request('POST',{}), '/api/memory/read',store,{target:'self'})).body.result.content.trim(),'private-secret');
  const person = await callRoute(request('POST', external), '/api/memory/read', store, {
    target: 'person:20001', scope: 'group:10002',
  });
  assert.equal(person.status, 200);
  assert.match(person.body.result.content, /A场合经历/);
  assert.doesNotMatch(person.body.result.content, /B场合经历/);

  const self = await callRoute(request('POST', external), '/api/memory/read', store, { target: 'self' });
  assert.equal(self.status, 400);

  const otherNote = await callRoute(request('POST', external), '/api/memory/note', store, {
    target: 'person:20001', scope: 'group:10002', text: '越界记录',
  });
  assert.equal(otherNote.status, 200);
  const personRaw = store.readRawRel('people/20001.md');
  assert.match(personRaw, /越界记录/);
  assert.match(personRaw, /## group:10001/);
  assert.doesNotMatch(personRaw, /## group:10002[\s\S]*越界记录/);

  const index = await callRoute(request('GET', external), '/api/memory/index?scope=group%3A10002', store);
  assert.equal(index.status, 200);
  assert.deepEqual(index.body.result.scope, 'group:10001');
  assert.ok(index.body.result.items.some((item: any) => item.target === 'group:10001'));
  assert.ok(!index.body.result.items.some((item: any) => item.target === 'group:10002'));
});
