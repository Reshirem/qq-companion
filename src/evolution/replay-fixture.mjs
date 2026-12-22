// Fixed harness copied by the verifier into a disposable source-only directory.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';

registerHooks({ resolve(specifier, context, next) {
  if (!/^(?:node:(?:assert(?:\/strict)?|path|fs|os|sqlite|crypto|url|util|events|buffer)|\.{1,2}\/.*\.ts)$/.test(specifier))
    throw Error('offline replay: unavailable import');
  return next(specifier, context);
}});
globalThis.fetch = globalThis.WebSocket = () => { throw Error('offline'); };
const { loadConfig } = await import('./src/config.ts');
const { LifeStore } = await import('./src/life/store.ts');
const { MemoryStore, filterPersonMarkdownByScope } = await import('./src/memory/store.ts');
const { EvalStore } = await import('./src/runtime/eval-store.ts');
const { runMemoryConsolidate } = await import('./src/life/memory-consolidate.ts');
const { handleMemoryRoutes } = await import('./src/web/memory-routes.ts');
const { handleLifeRoutes } = await import('./src/web/life-routes.ts');
const results = {};
async function check(id, fn) {
  try { await fn(); results[id] = 'ok'; }
  catch (error) { results[id] = String(error.message).slice(0, 240); }
}
const rootDir = resolve('.');
const cfg = loadConfig(rootDir);
const dbPath = resolve('fixture.sqlite');
const getConfig = () => cfg;
const memoryStore = new MemoryStore({rootDir, dbPath, getConfig});
let lifeStore = new LifeStore(dbPath);
const scope = 'group:60001';
async function call(route, body, method = 'POST', actor = 'external') {
  let response;
  const handler = route.startsWith('life') ? handleLifeRoutes : handleMemoryRoutes;
  await handler({method, headers: {'x-mcp-actor': actor, 'x-life-target': scope}}, {}, new URL('http://localhost/api/'+route),
    {rootDir, getConfig, memoryStore, lifeStore, readJsonBody: async () => body,
     sendJson: (_, status, data) => { response = {status, data}; }});
  return response;
}
await check('relationship', () => {
  const doc = '## 基本印象\nshared\n## private:10001\nsecret\n## group:60001\npublic';
  for (const [key, yes, no] of [[scope,'public','secret'],['private:10001','secret','public']]) {
    const view = filterPersonMarkdownByScope(doc, key);
    assert.ok(view.includes('shared') && view.includes(yes) && !view.includes(no));
  }
});
await check('memory_access', async () => {
  memoryStore.appendNote({target:'group:60002', text:'hidden'});
  for (const target of ['self.md','group:60002']) {
    assert.ok((await call('memory/read', {target, scope:'group:60002'})).status >= 400);
  }
  assert.ok((await call('memory/note', {target:'self',text:'forbidden'})).status >= 400);
});
await check('continuity', () => {
  lifeStore.saveSolo({lastAt:1,lastStatus:'ok',lastSummary:'sketch'});
  lifeStore.close();
  lifeStore = new LifeStore(dbPath);
  for (const lastStatus of ['error','canceled','ok']) {
    lifeStore.saveSolo({lastStatus,lastAt:90000000,lastSummary:' '});
    assert.equal(lifeStore.recallLife().lastSolo?.summary,'sketch');
  }
});
await check('external_state', async () => {
  const previous = lifeStore.getState().focus;
  assert.equal((await call('life/state',{focus:'map'})).status,200);
  assert.equal(lifeStore.getState().focus,previous);
  assert.equal((await call('life/candidates',{},'GET')).status,403);
  const [item] = lifeStore.listCandidates({kind:'state'});
  assert.equal((await call('life/candidates/decide',{id:item.id,status:'active'})).status,403);
  assert.equal((await call('life/candidates/decide',{id:item.id,status:'active'},'POST','free_solo')).status,200);
  assert.equal(lifeStore.getState().focus,'map');
});
await check('mock_model', async () => {
  const groups = ['60001','60002'];
  Object.assign(cfg.autonomy.routines.memory_consolidate,{useGroupWhitelist:true,groups});
  const keys = groups.map(id => 'group:' + id);
  const setup = () => keys.forEach(key => lifeStore.saveMemoryScopeCursor(key, 1, '', 1));
  setup();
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
  const result = await runMemoryConsolidate(fixture);
  assert.equal(result.status,'ok',result.error);
  const items = () => lifeStore.listCandidates({kind:'interest'});
  assert.equal(items().length,3);
  const [first, second] = items();
  assert.ok(first.sourceEvalId && first.evidenceHash.length === 64);
  assert.equal(lifeStore.updateCandidate(first.id,{status:'active'}).status,'active');
  assert.equal(lifeStore.updateCandidate(second.id,{status:'dismissed'}).status,'dismissed');
  setup();
  await runMemoryConsolidate(fixture);
  assert.equal(items().length,3);
  assert.equal(lifeStore.getCandidate(second.id).status,'dismissed');
});
await check('no_contact', () => {
  lifeStore.createCandidate({title:'rain',sourceScope:scope,evidenceHash:'sample'});
  assert.equal(lifeStore.listThoughts().length,0);
  assert.equal(lifeStore.listIntents().length,0);
});
await check('proactive', () => {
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
await check('observation', () => {
  const db = new EvalStore(dbPath);
  try {
    const filter = {sourceScope:scope,roleHash:'role',gitCommit:'abcdef1234567'};
    let i=0;
    for (const patch of [{},{trigger:'webui'},{sourceScope:'self'},{gitCommit:'123456789'},{roleHash:'other'}])
      db.recordTurn({...filter,turnId:String(++i),sessionId:'mock',trigger:'qq-p1',model:'mock',reasoningEffort:'',roleName:'test',
        promptPreview:'',assistantText:'',thinkingText:'',toolCalls:[],stopReason:'end_turn',errorText:'',durationMs:1,
        usage:{inputTokens:0,cachedReadTokens:0,outputTokens:0,reasoningTokens:0,costUsdTicks:0,apiDurationMs:0},...patch});
    assert.equal(db.countObservationSamples(0,{...filter,triggers:['qq-p1']}),1);
  } finally { db.close(); }
});
lifeStore.close();
memoryStore.close();
console.log(JSON.stringify(results));
