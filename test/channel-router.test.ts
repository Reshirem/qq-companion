import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.ts';
import { withRouting } from '../src/runtime/routing-config.ts';
import { ChannelRouter, runBrainAttempt } from '../src/runtime/channel-router.ts';
import { NonRetryableTurnError, type BrainRuntime } from '../src/runtime/brain.ts';
import { parseAgyUsageJson } from '../src/runtime/drivers/agy-brain.ts';

const acp = {engine:'agy-acp',model:'gemini-4-neon-high',providerId:'',reasoningEffort:'high'} as const;
const api = {engine:'native',model:'same',providerId:'a',reasoningEffort:'low'} as const;
function source() {
  const cfg=loadConfig(import.meta.dirname + '/absent-fixture');
  cfg.llmProviders.providers=['a','b'].map(id=>({id,name:id,preset:'custom',
    apiKey:'sensitive',apiKeyEnv:'',baseUrl:'https://example.test',systemOneUrl:''}));
  return cfg;
}
test('同一账号的四个使用位置各自判断，首选和备用独立处理未知，暂停具有明确刷新时间',async()=>{
  let pct=20;
  const cfg=withRouting(source(),{scenes:{
    foreground:{primary:acp,policy:{reserve5hPct:10}},
    delegate:{primary:null,policy:{reserve5hPct:21,autoReturn:false},
      fallbacks:[{profile:api,policy:{onUnknown:'next'}},{profile:{...api,providerId:'b'}}]},
    solo:{primary:null,policy:{reserve5hPct:31,onLow:'pause'},fallbacks:[{profile:api}]},
    evolution:{primary:acp,policy:{reserve5hPct:50,onLow:'use'}},
  }});
  const now=Date.now();
  const router=new ChannelRouter(()=>cfg,async opts=>parseAgyUsageJson(JSON.stringify({data:{groups:[{
    name:'Gemini',buckets:[{window:'5h',remaining_fraction:pct/100,reset_time:new Date(now+3600000).toISOString()}],
  }]}}),{...opts,fetchedAt:now}));
  assert.equal((await router.plan('foreground')).profile.engine,'agy-acp');
  assert.equal((await router.plan('evolution')).profile.engine,'agy-acp');
  const solo=await router.plan('solo');
  assert.equal(solo.ok,false);
  if (!solo.ok) assert.ok(solo.wakeAt>=now+3600000);
  const ask=async()=>router.run(await router.plan('delegate'),async p=>p.providerId);
  assert.equal(await ask(),'b');
  pct=100;
  assert.equal(await ask(),'b');
  router.reset('delegate');
  assert.equal(await ask(),'');
  assert.equal((await router.plan('solo')).ok,true);
});
test('仅可重试尚未行动的临时故障，永久错误直接换渠道，操作后失败不重放，不记录私人报错',async()=>{
  const cfg=withRouting(source(),{scenes:{foreground:{primary:api,policy:{retries:2,retryDelayMs:0},
    fallbacks:[{profile:{...api,providerId:'b'}}]}}});
  const router=new ChannelRouter(()=>cfg);
  const calls:string[]=[];
  await router.run(await router.plan('foreground'),async p=>{
    calls.push(p.providerId);
    if (calls.length===1) throw Error('HTTP 503');
    if (calls.length===2) throw Error('401 sensitive');
  });
  assert.deepEqual(calls,['a','a','b']);
  assert.equal(router.last('foreground')?.index,1);
  assert.doesNotMatch(JSON.stringify(router.last('foreground')),/sensitive/);
  const brain=new EventEmitter() as BrainRuntime;
  await assert.rejects(router.run(await router.plan('foreground'),async p=>{
    calls.push(p.providerId);
    return runBrainAttempt(brain,async()=>{brain.emit('tool_call',{});throw Error('HTTP 503');});
  }),NonRetryableTurnError);
  assert.equal(calls.length,4);
  assert.equal(brain.listenerCount('tool_call'),0);
});
test('停用渠道不发请求，不用成长额度推断绘图，取消时停止备用链',async()=>{
  const cfg=withRouting(source(),{scenes:{foreground:{primary:api,fallbacks:[{profile:acp}]},
    drawing:{policy:{onUnknown:'pause',reserve5hPct:50}}}});
  cfg.llmProviders.providers[0].enabled=false;
  const router=new ChannelRouter(()=>cfg,async()=>{throw Error('不应查 agy');});
  assert.equal((await router.plan('drawing')).ok,false);
  assert.equal((await router.plan('foreground')).profile.engine,'agy-acp');
  cfg.llmProviders.providers[0].enabled=true;
  const abort=new AbortController();
  let count=0;
  await assert.rejects(router.run(await router.plan('foreground'),async()=>{
    count++;abort.abort();throw Error('503');
  },abort.signal));
  assert.equal(count,1);
  assert.equal(router.last('foreground')?.status,'canceled');
});

test('保持备用时，临时覆盖不影响下一轮，失效时每个渠道至多尝试一次',async()=>{
  const cfg=withRouting(source(),{scenes:{foreground:{primary:api,policy:{autoReturn:false},
    fallbacks:[{profile:{...api,providerId:'b'}}]}}});
  const router=new ChannelRouter(()=>cfg);
  const chooseBackup=async()=>router.run(await router.plan('foreground'),async p=>{
    if (p.providerId==='a') throw Error('404');
    return p.providerId;
  });
  assert.equal(await chooseBackup(),'b');
  const options={override:{model:'once'}};
  assert.equal(await router.run(await router.plan('foreground',options),async p=>p.model),'once');
  assert.equal((await router.plan('foreground')).profile.providerId,'b');
  const calls:string[]=[];
  await router.run(await router.plan('foreground'),async p=>{
    calls.push(p.providerId);
    if (p.providerId==='b') throw Error('HTTP 404');
  });
  assert.deepEqual(calls,['b','a']);
  assert.equal(await chooseBackup(),'b');
  cfg.llmProviders.providers[1].enabled=false;
  assert.equal((await router.plan('foreground')).profile.providerId,'a');
});
test('历史预取只是待确认的输入，遇到渠道故障允许切换，实际调用工具后禁止重放',async()=>{
  const brain=new EventEmitter() as BrainRuntime;
  const run=(prefetched:boolean)=>runBrainAttempt(brain,async()=>{
    brain.emit('tool_call',{tool:{name:'qq_get_conversation_history',prefetched}});
    throw Error('HTTP 503');
  });
  await assert.rejects(run(true),e=>e instanceof Error && !(e instanceof NonRetryableTurnError));
  await assert.rejects(run(false),NonRetryableTurnError);
});


test('未知模型、空白余额和无效值均按未知额度处理，明确的 0% 仍会触发预留', async () => {
  let value: unknown = 0.75;
  const cfg = withRouting(source(), { scenes: {
    foreground: { primary: acp, policy: { reserve5hPct: 20, onUnknown: 'pause', onLow: 'next' }, fallbacks: [{ profile: api }] },
  } });
  const router = new ChannelRouter(() => cfg, async options => parseAgyUsageJson(JSON.stringify({
    data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingFraction: value }] }] },
  }), { ...options, fetchedAt: 0 }));
  assert.equal((await router.plan('foreground', { override: { model: 'future-model' } })).ok, false);
  for (value of [null, '', ' ', false, {}, -1, 2]) assert.equal((await router.plan('foreground')).ok, false);
  value = 0;
  assert.equal((await router.plan('foreground')).profile.providerId, 'a');
  value = '0.2';
  assert.equal((await router.plan('foreground')).index, 0);
});

test('请求编号里的数字不触发错误重试或掩盖实际状态码', async () => {
  const cfg = withRouting(source(), {scenes:{foreground:{primary:api,policy:{retries:1,retryDelayMs:0}}}});
  const router = new ChannelRouter(()=>cfg);
  for (const [error, expected] of [['HTTP 400 (request id: req_19503)',1],['HTTP 503 (request id: req_440122)',2]] as const) {
    let calls = 0;
    await assert.rejects(router.run(await router.plan('foreground'), async () => {
      calls++;
      throw Error(error);
    }));
    assert.equal(calls,expected);
  }
});
