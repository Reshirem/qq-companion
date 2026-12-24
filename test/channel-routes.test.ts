import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, saveConfig, loadRuntimeState, saveRuntimeState } from '../src/config.ts';
import { channelCatalog, sceneConfig, withRouting, profileKey } from '../src/runtime/routing-config.ts';
import { fetchAgyModels, fetchAgyUsage, parseAgyModelsOutput } from '../src/runtime/drivers/agy-brain.ts';

function fixture(t:TestContext) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-routing-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cfg=loadConfig(dir);
  cfg.brain.foreground={ engine:'native', providerId:'a', model:'m--v2', reasoningEffort:'medium' };
  cfg.llmProviders.providers=['a','b'].map(id=>({id,name:id,preset:'custom',
    apiKey:'do-not-expose',apiKeyEnv:'',baseUrl:'https://example.test',systemOneUrl:'',wireApi:'openai-responses'}));
  cfg.decisionGate.providerId='a';
  return {cfg,dir};
}
test('旧选型和备用按原场景读取，保存 ACP 后复读，继承只跟随模型，预留彼此独立',t=>{
  const {dir,cfg}=fixture(t);
  cfg.brain.fallback={...cfg.brain.foreground,providerId:'b'};
  saveConfig(dir,cfg);
  const prev=loadConfig(dir);
  assert.deepEqual(sceneConfig(prev,'delegate').resolved,cfg.brain.foreground);
  assert.deepEqual(sceneConfig(prev,'evolution').fallbacks.map(x=>x.profile),[cfg.brain.fallback]);
  assert.equal(sceneConfig(prev,'foreground').fallbacks.length,0);
  const acp={engine:'agy-acp',model:'gemini-4-neon-high',reasoningEffort:'high',providerId:''};
  const next=withRouting(prev,{scenes:{
    foreground:{primary:acp,policy:{reserve5hPct:5},fallbacks:[{profile:cfg.brain.foreground,policy:{reserveWeeklyPct:22}}]},
    delegate:{primary:null,policy:{reserve5hPct:15}},solo:{primary:null,policy:{reserve5hPct:35}},
    memory:{primary:acp},evolution:{policy:{reserve5hPct:67}},
  }});
  saveConfig(dir,next);
  const c=loadConfig(dir);
  for(const s of ['foreground','delegate','solo','memory'] as const) assert.deepEqual(sceneConfig(c,s).resolved,acp);
  assert.deepEqual((['foreground','delegate','solo','evolution'] as const).map(s=>sceneConfig(c,s).policy.reserve5hPct),[5,15,35,67]);
  assert.equal(sceneConfig(c,'foreground').fallbacks[0].policy.reserveWeeklyPct,22);
  assert.equal(sceneConfig(c,'delegate').fallbacks.length,0);
  assert.equal(prev.brain.foreground.engine,'native');
  saveRuntimeState(dir,{sessions:{agy:'print', 'agy-acp':'acp'}});
  saveRuntimeState(dir,{sessions:{native:'api'}});
  assert.equal(loadRuntimeState(dir).sessions['agy-acp'],'acp');
  assert.equal(loadRuntimeState(dir).sessions.agy,'print');
});
test('渠道、协议和原始模型名共同标识能力，目录不泄漏密钥，配置拒绝错误引用',t=>{
  const {cfg}=fixture(t);
  const p=cfg.brain.foreground;
  const key=profileKey(cfg,p);
  assert.notEqual(key,profileKey(cfg,{...p,providerId:'b'}));
  cfg.llmProviders.providers[0].wireApi='openai-completions';
  assert.notEqual(key,profileKey(cfg,p));
  const channels=channelCatalog(cfg);
  assert.deepEqual(channels.find(x=>x.kind==='agy')?.engines.sort(),['agy','agy-acp']);
  assert.doesNotMatch(JSON.stringify(channels),/do-not-expose/);
  for(const scenes of [
    {foreground:{primary:{...p,providerId:'missing'}}}, {gate:{primary:cfg.brain.evolution}},
    {delegate:{fallbacks:[{profile:{...p,engine:'native2'}}]}}, {solo:{policy:{onLow:'???'}}},
    {memory:{primary:{...p,engine:'agy-acp'}}}, {drawing:{primary:p}}, {foreground:{primary:null}},
    {foreground:{policy:{reserve5hPct:-1}}}, {delegate:{fallbacks:[{profile:p}]}},
  ]) assert.throws(()=>withRouting(cfg,{scenes}));
});
test('agy 同账号共享原始额度，同一时刻每次按实际模型和本场景阈值判定，未知分组不借用其他分组',async()=>{
  let count=0;
  const opts={cli:'fixture-usage',model:'gemini-4-neon-high',min5hPct:10,minWeeklyPct:0,execCommand:async()=>{
    count++;
    return {code:0,stderr:'',stdout:JSON.stringify({data:{groups:[{name:'Gemini',buckets:[{id:'gemini-5h',window:'5h',remaining_fraction:0.2}]}]}})};
  }};
  const [a,b]=await Promise.all([fetchAgyUsage(opts),fetchAgyUsage({...opts,min5hPct:50})]);
  assert.equal(a.targetGroup?.belowThreshold,false);
  assert.equal(b.targetGroup?.belowThreshold,true);
  assert.equal((await fetchAgyUsage({...opts,model:'claude-opus-5-5-high'})).targetGroup,null);
  assert.equal(count,1);
});

test('手写场景配置错误只暂停该场景，其他场景继续可用且能从控制台修正', async t=>{
  const {dir,cfg}=fixture(t);
  const invalid={...cfg,brain:{...cfg.brain,routes:{
    delegate:{policy:{reserve5hPct:1001}},foreground:{policy:{reserve5hPct:7}},
  }}};
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(invalid));
  const loaded=loadConfig(dir);
  const {ChannelRouter}=await import('../src/runtime/channel-router.ts');
  assert.equal(sceneConfig(loaded,'foreground').policy.reserve5hPct,7);
  const paused=await new ChannelRouter(()=>loaded).plan('delegate');
  assert.equal(paused.ok,false);
  assert.match(paused.reason,/reserve5hPct/);
  const next=withRouting(loaded,{scenes:{delegate:{policy:{reserve5hPct:20}}}});
  assert.equal((await new ChannelRouter(()=>next).plan('delegate')).ok,true);
});

test('agy 目录和额度失败不把登录提示、命令诊断或无效结果传给控制台', async () => {
  const login = 'https://example.invalid/login?code=private-value';
  const base = {cli:'failed-agy',refresh:true,model:'gemini',min5hPct:5,minWeeklyPct:0};
  for (const response of [
    {code:1,stdout:'gemini-low\tGemini\n',stderr:login},
    {code:1,stdout:'',stderr:login},
    {code:0,stdout:login,stderr:''},
  ]) {
    const opts = {...base,execCommand:async()=>response};
    const models = await fetchAgyModels(opts);
    const usage = await fetchAgyUsage(opts);
    assert.equal(models.ok,false);
    assert.equal(usage.ok,false);
    assert.doesNotMatch(JSON.stringify({models,usage}), /https?:|private-value/);
  }
  const execCommand = async () => { throw Error(login); };
  assert.doesNotMatch(JSON.stringify(await fetchAgyUsage({...base,execCommand})), /private-value/);
  assert.doesNotMatch(JSON.stringify(await fetchAgyModels({...base,execCommand})), /private-value/);
  assert.deepEqual(parseAgyModelsOutput(login+'\ngemini-4-neon-high\tGemini\n').map(m=>m.id), ['gemini-4-neon-high']);
});
