import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { EvolutionRunner } from '../src/evolution/runner.ts';
import { EvolutionStore } from '../src/evolution/store.ts';
import { getGitHead } from '../src/evolution/worktree.ts';
import { runAnonymousReplay, scenarios } from '../src/evolution/replay.ts';
import { LifeStore } from '../src/life/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { createWebServer } from '../src/web/server.ts';
import type { ExtensionRegistry } from '../src/extensions/registry.ts';

test('offline verification records anonymous scenarios, rejects model failure and preserves the pause', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'qqc-verifier-'));
  const source = path.resolve(import.meta.dirname,'..');
  const db = path.join(rootDir,'state','fixture.sqlite');
  const lifeStore = new LifeStore(db);
  const evolutionStore = new EvolutionStore(db,rootDir);
  const cfg = loadConfig(rootDir);
  let failModel = false;
  const runner = new EvolutionRunner({
    rootDir, lifeStore, evolutionStore, getConfig: () => cfg, brainManager: {} as BrainManager,
    getMcpSnapshot: () => ({mcpServers:{}, skills:[], trustedExtensionIds:[]}),
    verifyRepositoryImpl: async () => ({ok:true, steps:[], summary:'unit', touchedProtectedFiles:[]}),
    replayImpl: (dir,commit) => runAnonymousReplay(dir,commit,failModel),
  });
  t.after(() => {
    runner.stop(); lifeStore.close(); evolutionStore.close();
    fs.rmSync(rootDir,{recursive:true,force:true});
  });
  evolutionStore.setMeta('paused','1');
  const goal = evolutionStore.createGoal({title:'fixture'});
  const run = evolutionStore.createRun({goalId:goal.id,mode:'worktree',worktreeDir:source,
    baseCommit:getGitHead(source),acceptanceCriteria:'must pass'});
  const good = await runner.verifyRun({runId:run.id});
  assert.ok(good.ok,JSON.stringify(good.replay?.cases.filter(c=>!c.passed)));
  assert.deepEqual(evolutionStore.listReplays(run.id).map(row=>row.scenarioId),scenarios);
  failModel = true;
  const bad = await runner.verifyRun({runId:run.id});
  assert.equal(bad.ok,false);
  const failures = evolutionStore.listReplays(run.id).filter(row=>!row.passed);
  assert.equal(failures.length,1);
  assert.match(failures[0].details,/模拟模型失败/);
  assert.equal(evolutionStore.getMeta('paused'),'1');
  assert.equal(evolutionStore.getRun(run.id)?.verdict,'in_progress');
});

test('console contracts keep private detail out of events, bind evidence and preserve independent interest decisions', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'qqc-console-'));
  const db = path.join(rootDir,'state','fixture.sqlite');
  const cfg = loadConfig(rootDir);
  const getConfig = () => cfg;
  const evalStore = new EvalStore(db);
  const lifeStore = new LifeStore(db);
  const evolutionStore = new EvolutionStore(db,rootDir);
  const memoryStore = new MemoryStore({rootDir,dbPath:db,getConfig});
  const token = 'anonymous-local-console';
  const scope = 'group:60001';
  const runtime = Object.assign(new EventEmitter(),{
    getStatus: () => ({state:'ready'}), getActiveTurn: () => ({turnId:'anon-turn'}),
  }) as unknown as BrainManager;
  const evolutionRunner = new EvolutionRunner({
    rootDir, getConfig, brainManager:runtime, lifeStore, evolutionStore, evalStore,
    getMcpSnapshot: () => ({mcpServers:{}, skills:[], trustedExtensionIds:[]}),
  });
  evolutionStore.setMeta('paused','1');
  const server = createWebServer({
    rootDir, dryRun:true, getConfig, setConfig:()=>{}, consoleToken:token, runtime, evalStore,
    lifeStore, memoryStore, evolutionStore, evolutionRunner,
    scheduler:Object.assign(new EventEmitter(),{
      getActiveTrustTier:()=> 'external',getActiveSourceScope:()=>scope,
    }) as any,
    extensionRegistry:{list:()=>[]} as unknown as ExtensionRegistry, onHotReload:async()=>{},
  });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort(); server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    evolutionRunner.stop(); lifeStore.close(); memoryStore.close(); evolutionStore.close(); evalStore.close();
    fs.rmSync(rootDir,{recursive:true,force:true});
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  cfg.port = address.port;
  const base = 'http://127.0.0.1:'+address.port+'/api/';
  async function call(route:string, body?:object, actor='webui', expected=200) {
    const result = await fetch(base+route,{
      method:body?'POST':'GET',headers:{'x-console-token':token,'x-mcp-actor':actor,
        'x-life-target':'private:88888','content-type':'application/json'},
      body:body?JSON.stringify(body):undefined,
    });
    const data = await result.json() as any;
    assert.equal(result.status,expected,route+JSON.stringify(data));
    return data;
  }
  const events = await fetch(base+'events',{headers:{'x-console-token':token},signal:abort.signal});
  assert.equal(events.status,200);
  const reader=events.body!.getReader();
  await reader.read();
  lifeStore.updateState({focus:'existing'});
  const receipt=await call('life/state',{statusText:'private-body',scope:'private:88888'},'foreground');
  assert.equal(receipt.queued,true);
  assert.equal(receipt.candidate,undefined);
  assert.equal(lifeStore.getState().statusText,'');
  const event = new TextDecoder().decode((await reader.read()).value);
  assert.match(event,/life_status/);
  assert.doesNotMatch(event,/private-body|existing|lastExperience/);
  await reader.cancel();
  evalStore.recordTurn({
    turnId:'anon-turn',sessionId:'test',trigger:'qq-p1',sourceScope:scope,model:'mock',
    reasoningEffort:'',roleName:'anon',promptPreview:'',assistantText:'',thinkingText:'',toolCalls:[],
    stopReason:'end_turn',errorText:'',durationMs:1,
    usage:{inputTokens:0,cachedReadTokens:0,outputTokens:0,reasoningTokens:0,costUsdTicks:0,apiDurationMs:0},
  });
  const [summary]=(await call('life/candidates')).items;
  assert.equal(summary.sourceScope,scope);
  assert.equal(summary.detail,undefined);
  const detail=(await call('life/candidates?id='+summary.id)).item;
  assert.equal(detail.detail,'private-body');
  assert.equal(detail.sourceEvalId,1);
  for(const actor of ['foreground','external','delegate','evolution']) {
    await call('life/candidates',undefined,actor,403);
    await call('life/candidates/decide',{id:summary.id,status:'active'},actor,403);
  }
  await call('life/candidates/decide',{id:summary.id,status:'active'},'free_solo');
  assert.equal(lifeStore.getState().focus,'existing');
  assert.equal(lifeStore.getState().statusText,'private-body');
  const interest=lifeStore.createCandidate({title:'sketch',sourceScope:scope,trustOrigin:'external',evidenceHash:'anon'});
  await call('life/candidates/decide',{id:interest.id,status:'paused'},'free_solo');
  await call('evolution/goals',{candidateId:interest.id,title:'art'},'free_solo',400);
  await call('life/candidates/decide',{id:interest.id,status:'active',nextStep:'pencil'},'free_solo');
  assert.equal(evolutionStore.listGoals().length,0);
  assert.equal(lifeStore.listThoughts().length,0);
  await call('evolution/goals',{candidateId:interest.id,title:'art'},'foreground',403);
  const linked=await call('evolution/goals',{candidateId:interest.id,title:'art',runNow:true},'free_solo');
  assert.equal(linked.goal.candidateId,interest.id);
  assert.equal(linked.goal.sourceScope,scope);
  assert.equal(linked.goal.trustOrigin,'external');
  assert.equal(linked.startedNow,false);
  assert.equal(evolutionStore.getMeta('paused'),'1');
  const brief=await call('evolution/state?brief=1',undefined,'foreground');
  assert.deepEqual(brief.goals,[]);
  await call('evolution/state',undefined,'foreground',403);
  assert.equal((await call('evolution/state')).goals[0].candidateId,interest.id);
  assert.equal(evolutionStore.listRuns().length,0);
  memoryStore.writeDoc('person:10001','## 基本印象\nshared\n## group:60001\nsketch\n## private:10001\nprivate-body');
  lifeStore.seedMemoryScopeCursorIfMissing(scope,1,1);
  const index=await call('memory/index?admin=1&scope='+scope);
  assert.equal(index.result.sources[0].sourceKey,scope);
  const page=await call('memory/read',{target:'person:10001',scope,admin:true});
  assert.match(page.result.content,/shared[\s\S]*sketch/);
  assert.doesNotMatch(page.result.content,/private-body/);
});
