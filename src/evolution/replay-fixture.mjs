// Fixed harness copied by the verifier into a disposable source-only directory.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

registerHooks({ resolve(specifier, context, next) {
  if (!/^(?:node:(?:assert(?:\/strict)?|path|fs|os|sqlite|crypto|url|util|events|buffer)|\.{1,2}\/.*\.ts)$/.test(specifier))
    throw Error('offline replay: unavailable import');
  return next(specifier, context);
}});
globalThis.fetch = globalThis.WebSocket = () => { throw Error('offline'); };
// Load dependencies inside each scenario. A historical revision may predate one module.
class Unsupported extends Error {}
function requireMethods(object, ...names) {
  for (const name of names) if (typeof object?.[name] !== 'function') throw new Unsupported(name);
}
async function capability(file, name) {
  const path = './src/' + file + '.ts';
  if (!existsSync(path)) throw new Unsupported(file + ': ' + name);
  const module = await import(path);
  if (typeof module[name] !== 'function') throw new Unsupported(file + ': ' + name);
  return module[name];
}
const results = {};
const rootDir = resolve('.');
const dbPath = resolve('fixture.sqlite');
const scope = 'group:60001';
let cfg, memoryStore, lifeStore;
const getConfig = () => cfg;
async function check(id, fn) {
  try {
    await fn();
    results[id] = 'ok';
  } catch (error) {
    const reason = error instanceof Unsupported ? '不支持：'
      : error.code === 'ERR_ASSERTION' ? '场景失败：' : '执行异常：';
    results[id] = reason + String(error.message || error).slice(0,240);
  }
}

async function withLife(id, fn) {
  await check(id, async () => {
    const loadConfig = await capability('config','loadConfig');
    const LifeStore = await capability('life/store','LifeStore');
    cfg ??= loadConfig(rootDir);
    lifeStore ??= new LifeStore(dbPath);
    await fn(LifeStore);
  });
}

async function initMemory() {
  const MemoryStore = await capability('memory/store','MemoryStore');
  memoryStore ??= new MemoryStore({rootDir, dbPath, getConfig});
}
async function call(route, body, method = 'POST', actor = 'external') {
  let response;
  const handler = route.startsWith('life')
    ? await capability('web/life-routes','handleLifeRoutes')
    : await capability('web/memory-routes','handleMemoryRoutes');
  await handler({method, headers: {'x-mcp-actor': actor, 'x-life-target': scope}}, {}, new URL('http://localhost/api/'+route),
    {rootDir, getConfig, memoryStore, lifeStore, readJsonBody: async () => body,
     sendJson: (_, status, data) => { response = {status, data}; }});
  return response;
}
await check('relationship', async () => {
  const filterPersonMarkdownByScope = await capability('memory/store','filterPersonMarkdownByScope');
  const doc = '## 基本印象\nshared\n## private:10001\nsecret\n## group:60001\npublic';
  for (const [key, yes, no] of [[scope,'public','secret'],['private:10001','secret','public']]) {
    const view = filterPersonMarkdownByScope(doc, key);
    assert.ok(view.includes('shared') && view.includes(yes) && !view.includes(no));
  }
});
await withLife('memory_access', async () => {
  await initMemory();
  requireMethods(memoryStore, 'appendNote');
  memoryStore.appendNote({target:scope, text:'visible'});
  memoryStore.appendNote({target:'group:60002', text:'hidden'});
  const local = await call('memory/read', {target:scope});
  assert.equal(local.status, 200);
  assert.match(local.data.result.content, /visible/);
  assert.doesNotMatch(local.data.result.content, /hidden/);
  for (const target of ['self.md','group:60002']) {
    assert.equal((await call('memory/read', {target, scope:'group:60002'})).status, 400);
  }
  assert.equal((await call('memory/note', {target:'self',text:'forbidden'})).status, 400);
});
await withLife('continuity', LifeStore => {
  requireMethods(lifeStore, 'saveSolo', 'recallLife', 'close');
  lifeStore.saveSolo({lastAt:1,lastStatus:'ok',lastSummary:'sketch'});
  lifeStore.close();
  lifeStore = new LifeStore(dbPath);
  for (const lastStatus of ['error','canceled','ok']) {
    lifeStore.saveSolo({lastStatus,lastAt:90000000,lastSummary:' '});
    assert.equal(lifeStore.recallLife().lastSolo?.summary,'sketch');
  }
});
await withLife('external_state', async () => {
  requireMethods(lifeStore, 'getState', 'listCandidates');
  const previous = lifeStore.getState().focus;
  assert.equal((await call('life/state',{focus:'map'})).status,200);
  assert.equal(lifeStore.getState().focus,previous);
  assert.equal((await call('life/candidates',{},'GET')).status,403);
  const [item] = lifeStore.listCandidates({kind:'state'});
  assert.equal((await call('life/candidates/decide',{id:item.id,status:'active'})).status,403);
  assert.equal((await call('life/candidates/decide',{id:item.id,status:'active'},'POST','free_solo')).status,200);
  assert.equal(lifeStore.getState().focus,'map');
});
await withLife('mock_model', async () => {
  await initMemory();
  requireMethods(lifeStore, 'saveMemoryScopeCursor', 'getMemoryScopeCursor', 'listCandidates', 'updateCandidate', 'getCandidate');
  const runMemoryConsolidate = await capability('life/memory-consolidate','runMemoryConsolidate');
  const groups = ['60001','60002'];
  Object.assign(cfg.autonomy.routines.memory_consolidate,{useGroupWhitelist:true,groups});
  const keys = groups.map(id => 'group:' + id);
  const fixture = {
    rootDir, lifeStore, memoryStore, getConfig, getSecrets: () => [], mode: 'manual',
    nowMs: 1234567800000, isCanceled: () => false,
    qqChannel: {
      isKeyAllowed: key => keys.includes(key),
      listConversations: () => ({}),
      readScopeMessagesSince: async (key, cursor) => cursor.afterUnixSec >= 100 ? [] : [
        { nativeId:key+'-fixture',unixSec:100,message:{userId:'10001',text:'我想学素描和水彩',sender:'示例'} },
      ],
    },
    invokeModel: async ({sourceScope}) => {
      if (process.argv[2] === 'fail') return {ok:false,text:'',error:'模拟模型失败'};
      const text = ['<<<SUMMARY>>>','review','<<<SCOPE>>>','UNCHANGED',
        '<<<INTEREST>>>','title: drawing','<<<INTEREST>>>','title: painting','<<<END>>>'].join('\n');
      return {ok:true,text,evalId:keys.indexOf(sourceScope)+1};
    },
  };
  async function consolidate() {
    for (const key of keys) lifeStore.saveMemoryScopeCursor(key, 1, '', 1);
    const result = await runMemoryConsolidate(fixture);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.error, '');
    for (const key of keys) assert.equal(lifeStore.getMemoryScopeCursor(key)?.lastNativeId, key+'-fixture');
  }
  await consolidate();
  const items = () => lifeStore.listCandidates({kind:'interest'});
  assert.equal(items().length,3);
  const [first, second] = items();
  assert.ok(first.sourceEvalId && first.evidenceHash.length === 64);
  assert.equal(lifeStore.updateCandidate(first.id,{status:'active'}).status,'active');
  assert.equal(lifeStore.updateCandidate(second.id,{status:'dismissed'}).status,'dismissed');
  await consolidate();
  assert.equal(items().length,3);
  assert.equal(lifeStore.getCandidate(first.id).status,'active');
  assert.equal(lifeStore.getCandidate(second.id).status,'dismissed');
});
await withLife('no_contact', () => {
  requireMethods(lifeStore, 'createCandidate', 'listThoughts', 'listIntents');
  lifeStore.createCandidate({title:'rain',sourceScope:scope,evidenceHash:'sample'});
  assert.equal(lifeStore.listThoughts().length,0);
  assert.equal(lifeStore.listIntents().length,0);
});
await withLife('proactive', () => {
  requireMethods(lifeStore, 'checkProactiveEligibility', 'recordProactiveSent', 'markIncomingReply');
  const now = new Date(2026,1,5,10).getTime();
  Object.assign(cfg.autonomy,{proactiveMode:'rules',proactiveAllowGroups:['60001'],proactiveCooldownMin:120,maxDailyProactivePerKey:1,requireReplyBeforeFollowup:true});
  const reason = ms => lifeStore.checkProactiveEligibility(scope,cfg,{nowMs:now+ms}).reason;
  assert.equal(lifeStore.checkProactiveEligibility('group:60002',cfg).reason,'group_not_whitelisted');
  cfg.autonomy.proactiveAllowPrivate = false;
  assert.equal(lifeStore.checkProactiveEligibility('private:10001',cfg).reason,'private_disabled');
  lifeStore.recordProactiveSent(scope,'share',now);
  assert.equal(reason(1),'awaiting_reply');
  lifeStore.markIncomingReply(scope);
  cfg.autonomy.maxDailyProactivePerKey=2;
  assert.equal(reason(60000),'cooldown');
  cfg.autonomy.maxDailyProactivePerKey=1;
  assert.equal(reason(121*60000),'daily_cap');
});
await check('observation', async () => {
  const EvalStore = await capability('runtime/eval-store','EvalStore');
  const db = new EvalStore(dbPath);
  try {
    requireMethods(db, 'countObservationSamples', 'recordTurn');
    const filter = {sourceScope:scope,roleHash:'role',gitCommit:'abcdef1234567'};
    let i=0;
    for (const patch of [{},{trigger:'webui'},{sourceScope:'self'},{gitCommit:'123456789'},{roleHash:'other'}])
      db.recordTurn({...filter,turnId:String(++i),sessionId:'mock',trigger:'qq-p1',model:'mock',reasoningEffort:'',roleName:'test',
        promptPreview:'',assistantText:'',thinkingText:'',toolCalls:[],stopReason:'end_turn',errorText:'',durationMs:1,
        usage:{inputTokens:0,cachedReadTokens:0,outputTokens:0,reasoningTokens:0,costUsdTicks:0,apiDurationMs:0},...patch});
    assert.equal(db.countObservationSamples(0,{...filter,triggers:['qq-p1']}),1);
  } finally { db.close?.(); }
});
lifeStore?.close?.();
memoryStore?.close?.();
console.log(JSON.stringify(results));
