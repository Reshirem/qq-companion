import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { MemoryStore, splicePersonScopeSection } from '../src/memory/store.ts';
import { handleMemoryRoutes } from '../src/web/memory-routes.ts';
import { connectMcpServer } from '../src/runtime/mcp-client.ts';
import { recentHistory } from '../src/runtime/recent-history.ts';

function request(method: string, headers: Record<string, string>, body: Record<string, unknown> = {}) {
  return { method, headers } as any;
}

async function callRoute(
  req: any,
  pathname: string,
  memoryStore: MemoryStore,
  body: Record<string, unknown> = {},
  source = 'group:10001',
  tier = 'external',
) {
  let response: { status: number; body: any } | undefined;
  await handleMemoryRoutes(req, {} as any, new URL(`http://127.0.0.1${pathname}`), {
    rootDir: '',
    getConfig: () => loadConfig(''),
    setConfig: () => {},
    memoryStore,
    qqChannel: { isKeyAllowed: (key: string) => ['group:10001', 'private:30003'].includes(key) },
    scheduler: {
      getActiveTrustTier: () => tier,
      getActiveSourceScope: () => source,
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

test('foreground memory tools can explicitly recall one allowed QQ scope without changing the source', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-recall-'));
  const cfg = loadConfig(rootDir);
  const store = new MemoryStore({ rootDir, dbPath: path.join(rootDir, 'test.sqlite'), getConfig: () => cfg });
  t.after(() => { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const group = 'group:10001', recallScope = 'private:30003';
  store.writeDoc('self', '私人日记');
  store.writeDoc(group, '群内约定');
  store.writeDoc(recallScope, '私聊约定');
  store.writeDoc('person:30003', [
    '旧记录', '## 基本印象', '喜欢画画', '## ' + group, '群内约定',
    '## ' + recallScope, '私聊约定', '## group:10002', '其他群记录',
  ].join('\n'));
  store.writeDoc('diary:2026-12', '[self] 私人日记\n[group:10001] 群内约定\n[private:30003] 私聊约定');

  const server = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const response = await callRoute(req, req.url!, store, payload ? JSON.parse(payload) : {});
    res.writeHead(response.status).end(JSON.stringify(response.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = await connectMcpServer('memory', {
    command: process.execPath, args: [path.resolve('src/memory/mcp-server.ts')],
    env: { QQ_COMPANION_ROOT: rootDir, QQ_COMPANION_PORT: String(address.port), LIFE_MCP_ACTOR: 'foreground' },
  });
  assert.ok(client);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool(name, args);
    const block = reply.content[0];
    assert.ok(block.type === 'text' && !reply.isError, JSON.stringify(reply));
    return JSON.parse(block.text);
  };
  const page = await call('memory_read', { target: recallScope, recallScope });
  assert.equal(page.scopedFilter, recallScope);
  assert.equal(page.content.trim(), '私聊约定');
  const person = await call('memory_read', { target: 'person:30003', recallScope });
  assert.match(person.content, /喜欢画画[\s\S]*私聊约定/);
  assert.doesNotMatch(person.content, /旧记录|群内约定|其他群记录/);
  const diary = await call('memory_read', { target: 'diary:2026-12', recallScope });
  assert.equal(diary.content.trim(), '[private:30003] 私聊约定');
  const index = await call('memory_index', { recallScope });
  assert.deepEqual(index.items.map((item: { target: string }) => item.target), [recallScope, 'person:30003', 'diary:2026-12']);
  const search = await call('memory_search', { query: '约定', recallScope });
  assert.equal(search.scope, recallScope);
  assert.match(JSON.stringify(search.hits), /私聊约定/);
  assert.doesNotMatch(JSON.stringify(search.hits), /群内约定/);
  const current = await call('memory_read', { target: 'person:30003', scope: recallScope });
  assert.match(current.content, /群内约定/);
  assert.doesNotMatch(current.content, /私聊约定/);
  assert.deepEqual(client.tools.filter(tool => Object.hasOwn(tool.inputSchema.properties as object, 'recallScope'))
    .map(tool => tool.name), ['memory_index', 'memory_read', 'memory_search']);

  const foreground = request('POST', { 'x-mcp-actor': 'foreground' });
  const owner = await callRoute(foreground,'/api/memory/read',store,{target:'person:30003'},recallScope,'trusted');
  assert.match(owner.body.result.content,/私聊约定/);
  assert.doesNotMatch(owner.body.result.content,/群内约定|其他群记录/);
  const ownerIndex = await callRoute(request('GET',{'x-mcp-actor':'foreground'}),'/api/memory/index',store,{},recallScope,'trusted');
  assert.equal(ownerIndex.body.result.scope,recallScope);
  const inverse = await callRoute(foreground, '/api/memory/read', store, { target: group, recallScope: group }, recallScope);
  assert.equal(inverse.body.result.content.trim(), '群内约定');
  for (const body of [
    { target: 'self', recallScope, admin: true }, { target: group, recallScope },
    ...['self', 'all', '', 'group:10002', [recallScope]].map(key => ({ target: 'person:30003', recallScope: key })),
  ]) assert.ok((await callRoute(foreground, '/api/memory/read', store, body)).status >= 400);
  const delegate = request('POST', { 'x-mcp-actor': 'external', 'x-life-target': group, 'x-life-task': '42' });
  const lookup = { target: 'person:30003', recallScope };
  assert.ok((await callRoute(delegate, '/api/memory/read', store, lookup)).status >= 400);
  assert.ok((await callRoute(foreground, '/api/memory/read', store, lookup, '')).status >= 400);
  assert.ok((await callRoute(foreground, '/api/memory/note', store, { ...lookup, text: '越界' })).status >= 400);
  assert.doesNotMatch(store.readRawRel('people/30003.md'), /越界/);

  // Explicit null optional recallScope/scope/limit must behave as omitted and never trigger cross-scope denial or limit=0
  const trustedSelfRead = await callRoute(
    foreground,
    '/api/memory/read',
    store,
    { target: 'self', scope: null, recallScope: null },
    recallScope,
    'trusted',
  );
  assert.equal(trustedSelfRead.status, 200);
  assert.match(trustedSelfRead.body.result.content, /私人日记/);

  const trustedSearchNull = await callRoute(
    foreground,
    '/api/memory/search',
    store,
    { query: '私聊', scope: null, recallScope: null, limit: null },
    recallScope,
    'trusted',
  );
  assert.equal(trustedSearchNull.status, 200);
  assert.ok((trustedSearchNull.body.result.hits as unknown[]).length >= 1);

  const noteNullRecall = await callRoute(
    foreground,
    '/api/memory/note',
    store,
    { target: 'person:30003', text: '正常补记', scope: null, recallScope: null },
    group,
  );
  assert.equal(noteNullRecall.status, 200);
});

test('recent history drops cross-scope lookups while retaining same-scope tool pairs', () => {
  const origin = { sourceScope: 'group:10001', trustTier: 'external' } as const;
  const user = { role: 'user' as const, content: '本轮', timestamp: 1, origin };
  const other = 'private:30003';
  const calls: Array<{ id: string; name: string; arguments: Record<string, string> }> = [
    { id: 'a', name: 'memory_read', arguments: { target: 'person:30003' } },
    { id: 'b', name: 'memory_read', arguments: { target: 'person:30003', recallScope: other } },
    { id: 'c', name: 'qq_get_conversation_history', arguments: { key: other } },
    { id: 'd', name: 'qq_get_conversation_history', arguments: { key: origin.sourceScope } },
    { id: 'e', name: 'memory_read', arguments: { target: 'person:30003', scope: other } },
    { id: 'f', name: 'memory_read', arguments: { target: other } },
  ];
  const view = recentHistory([user, {
    role: 'assistant', timestamp: 1, stopReason: 'toolUse', api: 'openai-completions', provider: 'mock', model: 'mock',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: calls.map(call => ({ type: 'toolCall' as const, ...call })),
  }, ...calls.map(({ id, name }) => ({
    role: 'toolResult' as const, timestamp: 2, toolName: name, toolCallId: id, isError: false,
    content: [{ type: 'text' as const, text: JSON.stringify({ messages: [{ text: id }],
      ...(name === 'qq_get_conversation_history' && {recentDrawings:[{request:'上一位委托人的绘图摘要'}]}) }) }],
  }))], origin);
  assert.deepEqual(view.flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : []), ['a', 'd']);
  assert.doesNotMatch(JSON.stringify(view), /private:30003/);
  assert.doesNotMatch(JSON.stringify(view), /上一位委托人/);
  const delegated = (id: string, ack: string, sentAck: boolean, name = 'self_delegate') => [user, {
    role: 'assistant' as const, timestamp: 1, stopReason: 'toolUse' as const,
    api:'openai-completions' as const, provider:'mock', model:'mock',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{type:'toolCall' as const,id,name,arguments:{title:'查证',ack}}],
  }, {
    role:'toolResult' as const, timestamp:2, toolName:name, toolCallId:id, isError:false,
    content:[{type:'text' as const,text:JSON.stringify({id:1, acknowledged:true, sentAck})}],
  }];
  const turns = [...delegated('1','已接话',true), ...delegated('2','未采用的措辞',false),
    ...delegated('3','我来画',true,'self_draw'), ...delegated('4','未采用的措辞',false,'self_draw')];
  const recent = JSON.stringify(recentHistory(turns, origin));
  assert.match(recent, /已接话/);
  assert.doesNotMatch(recent, /未采用的措辞/);
  const older = JSON.stringify(recentHistory([...turns, ...view, ...view], origin));
  assert.match(older, /已接话/);
  assert.match(older, /我来画/);
  assert.doesNotMatch(older, /未采用的措辞/);
});
