import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { parseRoute } from '../src/web/public/navigation.js';
import { RoutingPanel } from '../src/web/public/panels/routing.js';
import { ProvidersPanel } from '../src/web/public/panels/providers.js';
import { QQSettingsPanel } from '../src/web/public/panels/qq-settings.js';
import { ChatPanel } from '../src/web/public/panels/chat.js';

// Render the actual Preact components and capture only the public HTTP requests.
class Dom {
  data = ''; value = ''; localName = ''; checked = false; disabled = false;
  style = {}; onclick = null; onchange = null; oninput = null; onsubmit = null;
  handlers: Record<string, (event: object) => unknown> = {};
  children: Dom[] = [];
  parentNode?: Dom;
  attributes = new Map<string, string>();
  setAttribute(key: string, value: string) { this.attributes.set(key, String(value)); }
  removeAttribute(key: string) { this.attributes.delete(key); }
  addEventListener(key: string, handler: typeof this.handlers[string]) { this.handlers[key] = handler; }
  removeEventListener(key: string) { delete this.handlers[key]; }
  insertBefore(child: Dom, before?: Dom) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
  }
  removeChild(child: Dom) { this.children.splice(this.children.indexOf(child), 1); }
  get text(): string { return this.data + this.children.map(c => c.text).join(''); }
  get all(): Dom[] { return [this, ...this.children.flatMap(c => c.all)]; }
  tags(tag: string) { return this.all.filter(c => c.localName === tag); }
  button(text: string) { return this.tags('button').find(c => c.text.includes(text))!; }
  field(text: string) {
    return this.tags('label').find(c => c.text.includes(text))!.all.find(c => c.localName === 'input' || c.localName === 'select')!;
  }
  async fire(type: string, value?: string | boolean) {
    if (typeof value === 'string') this.value = value;
    if (typeof value === 'boolean') this.checked = value;
    await act(async () => {
      await this.handlers[type].call(this, {type, target:this, preventDefault() {}, stopPropagation() {}});
      await new Promise(resolve => setImmediate(resolve));
    });
  }
}

const policy = { reserve5hPct:0, reserveWeeklyPct:0, onLow:'next', onUnknown:'use', autoReturn:true, retries:0, retryDelayMs:0 };
const apiModel = { engine:'native', providerId:'external', model:'m1', reasoningEffort:'high' };
const acp = {engine:'agy-acp', providerId:'', model:'gemini-high', reasoningEffort:'high'};
const providers = [{ id:'external', name:'External', preset:'custom', baseUrl:'http://localhost', enabled:true },
  { id:'disabled-api', name:'Off', preset:'custom', baseUrl:'http://localhost', enabled:false }];

function fixture(t: TestContext, catalogOk = true, models: { id: string; type?: string }[] = [{ id: 'm1' }]) {
  const root = new Dom();
  const host = root as unknown as HTMLElement;
  t.after(()=>act(()=>render(null,host)));
  const document = {
    createElementNS: (_ns:string, localName:string) => Object.assign(new Dom(), {localName}),
    createTextNode: (data:string) => Object.assign(new Dom(), {data}),
  };
  for (const [key,value] of Object.entries({ document, localStorage:{getItem:()=>null} })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(()=>{ if (previous) Object.defineProperty(globalThis,key,previous); else Reflect.deleteProperty(globalThis,key); });
  }
  const configured = {primary:apiModel, resolved:apiModel, policy, fallbacks:[]};
  const data = {
    channels:[
      ...providers.map(p=>({...p,kind:'api',engines:['native'],wireApi:'openai-responses'})),
      {kind:'agy',id:'agy',name:'agy',engines:['agy-acp','agy'],enabled:true,capabilities:[
        {engine:'agy-acp',model:acp.model,protocol:'ACP',values:{text:'supported',audio:'unknown'}}]},
      {kind:'grok',id:'grok',name:'Grok',engines:['grok'],enabled:true},
    ],
    agyCli:'agy',grokCli:'grok',
    scenes:{
      foreground:{...configured, last:{profile:acp,index:1,reason:'主渠道不可用',at:123456789,status:'ok'}},
      delegate:configured, solo:{...configured,primary:null,inherit:'delegate',fallbacks:[{profile:acp, policy:{...policy,reserveWeeklyPct:42}}]},
      memory:configured, gate:configured, evolution:configured, drawing:configured,
    },
  };
  const writes: {url:string; body:unknown}[] = [];
  const reads:string[] = [];
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    if(init.method==='POST') writes.push({url,body: JSON.parse(String(init.body))});
    else reads.push(url);
    if(url==='/api/brain/routing') return Response.json(data);
    if(url.startsWith('/api/brain/agy-catalog')) return Response.json({models:{ok:catalogOk,items:[{id:'gemini-high'}]}});
    return Response.json({ok:true,message:'已连通',models});
  });
  async function show(view:string, scene = 'foreground') {
    const runtime={...acp, availableModels:[{id:acp.model}],state:'ready'};
    const statusData={config:{providers,brain:{foreground:scene==='on-backup'?apiModel:acp},qq:{voiceMode:'auto'}},runtime,evolution:{paused:true},
      audioInput:{mode:'auto',provider:'agy-acp',protocol:'ACP',model:acp.model,decoder:true,state:'unsupported',hint:'仅限 Native'}};
    const props={view,scene,statusData,onRefresh:async()=>{},onError:assert.fail,runtime,turns:[],liveTurn:null,openEval:()=>{}};
    await act(async()=>{
      const node = view==='qq' ? h(QQSettingsPanel,props) : view==='providers' ? h(ProvidersPanel,props) : view==='chat' ? h(ChatPanel,props) : h(RoutingPanel,props);
      render(node,host);
      await new Promise(resolve=>setImmediate(resolve));
    });
    await act(async()=>{await new Promise(resolve=>setImmediate(resolve));});
    if (view === 'routing') {
      // Catalog loading begins after the scene editor mounts.
      for (let i = 0; i < 10 && root.text.includes('加载中…'); i++) {
        await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
      }
      assert.doesNotMatch(root.text, /加载中…/);
    }
  }
  return {root,show,writes,reads};
}

test('场景深链可达，继承只继承模型，独处额度和每级备用独立提交',async t=>{
  assert.equal(parseRoute('#/settings/routing/solo').scene,'solo');
  const {root,show,writes}=fixture(t);
  await show('routing','solo');
  assert.match(root.text,/跟随日常委派/);
  const levels = root.tags('fieldset');
  await levels[0].field('周预留').fire('input','8');
  await levels[1].field('额度未知').fire('change','pause');
  await levels[1].field('重试次数').fire('input','2');
  await root.tags('form')[0].fire('submit');
  assert.deepEqual(writes,[{url:'/api/brain/routing',body:{scenes:{solo:{
    primary:null,policy:{...policy,reserveWeeklyPct:8},
    fallbacks:[{profile:acp,policy:{...policy,reserveWeeklyPct:42,onUnknown:'pause',retries:2}}],
  }}}}]);
});

test('前台从 Native 切到 agy ACP 时重选模型，备用可增删排序且不会串用 API 渠道',async t=>{
  const {root,show,writes}=fixture(t);
  await show('routing');
  const primary=root.tags('fieldset')[0];
  const select=primary.field('渠道与接入方式');
  const acpOption=select.tags('option').find(c=>c.text.includes('agy ACP'))!;
  assert.ok(acpOption);
  await select.fire('change',acpOption.value);
  assert.equal(primary.field('模型 ID').value,'');
  await primary.field('模型 ID').fire('input','gemini-high');
  for (const name of ['a','b']) {
    await root.button('添加备用').fire('click');
    const level=root.tags('fieldset').at(-1)!;
    const channel=level.field('渠道与接入方式');
    await channel.fire('change',channel.tags('option').find(c=>c.text.includes('External'))!.value);
    await level.field('模型 ID').fire('input',name);
  }
  await root.tags('fieldset')[2].button('上移').fire('click');
  assert.equal(root.tags('fieldset')[1].field('模型 ID').value,'b');
  await root.tags('fieldset')[2].button('移除').fire('click');
  await root.tags('form')[0].fire('submit');
  const save=writes[0].body as {scenes:{foreground:{primary:typeof acp;fallbacks:{profile:typeof acp}[]}}};
  assert.deepEqual(save.scenes.foreground.primary,acp);
  assert.deepEqual(save.scenes.foreground.fallbacks.map(f=>f.profile.model),['b']);
});

test('运行状态区分主选、实际接入和失败切换原因，聊天快捷菜单不混入 API',async t=>{
  const {root,show}=fixture(t);
  await show('routes');
  assert.match(root.text,/主渠道不可用/);
  assert.match(root.text,/备用 1/);
  assert.match(root.text,/gemini-high/);
  await show('chat');
  assert.match(root.text,/agy ACP/);
  assert.doesNotMatch(root.text,/渠道：External/);
  assert.equal(root.tags('select')[0].value,'gemini-high');
});

test('渠道中心测试使用已保存的 CLI 身份，停用时不提交模型或其他渠道',async t=>{
  const {root,show,reads,writes}=fixture(t);
  await show('providers');
  const agy=root.tags('section').find(c=>c.text.includes('agy ACP'))!;
  await agy.button('测试连接').fire('click');
  assert.ok(reads.includes('/api/brain/channel-test?kind=agy&id=agy'));
  assert.match(agy.text,/已连通/);
  assert.match(agy.text,/音频.*未知/);
  await agy.field('启用').fire('change',false);
  await agy.button('保存渠道').fire('click');
  assert.deepEqual(writes,[{url:'/api/brain/routing',body:{agyCli:'agy',agyEnabled:false}}]);
});

test('agy ACP 直传说明由实际使用确认，保留自动转写且不显示 Native 合成测试',async t=>{
  const {root,show,writes}=fixture(t);
  await show('qq');
  assert.match(root.text,/agy ACP.*原声.*实际使用/s);
  assert.match(root.text,/按需.*转写/s);
  assert.doesNotMatch(root.text,/Native|测试原声|不支持|匿名合成音/);
  await root.field('仅当前模型听原声').fire('change',true);
  assert.match(root.text,/不自动转写/);
  assert.doesNotMatch(root.text,/需先通过原声测试|测试原声|Native/);
  assert.deepEqual(writes,[]);
});

test('备用会话清楚标出当前连接，避免用备用渠道的模型覆盖主选',async t=>{
  const {root,show,writes}=fixture(t);
  await show('chat','on-backup');
  assert.match(root.text,/agy ACP.*备用.*模型分配/s);
  assert.ok(root.tags('select').every(c=>c.disabled));
  assert.deepEqual(writes,[]);
});

test('agy 模型 ID 带有档位时不显示冲突的思考档，修改 ID 后同步提交',async t=>{
  const {root,show,writes}=fixture(t);
  await show('chat');
  assert.equal(root.tags('select').length,1);
  await root.tags('select')[0].fire('change','gemini-low');
  assert.deepEqual(writes[0].body,{foreground:{providerId:'',model:'gemini-low',reasoningEffort:'low'}});
  await show('routing','delegate');
  const primary=root.tags('fieldset')[0];
  const channel=primary.field('渠道与接入方式');
  await channel.fire('change',channel.tags('option').find(c=>c.text.includes('agy ACP'))!.value);
  await primary.field('模型 ID').fire('input','gemini-medium');
  await root.tags('form')[0].fire('submit');
  const data=writes[1].body as {scenes:{delegate:{primary:typeof acp}}};
  assert.deepEqual(data.scenes.delegate.primary,{...acp,model:'gemini-medium',reasoningEffort:'medium'});
});

test('门禁限定 API 渠道，绘图独立设置额度且不能添加聊天备用',async t=>{
  const {root,show}=fixture(t);
  await show('routing','gate');
  const channel=root.tags('fieldset')[0].field('渠道与接入方式');
  assert.doesNotMatch(channel.text,/agy ACP|Grok/);
  assert.match(channel.text,/External/);
  assert.equal(channel.tags('option').find(c=>c.text.includes('Off'))?.disabled,true);
  await show('routing','drawing');
  assert.match(root.text,/image-generator/);
  assert.equal(root.button('添加备用'),undefined);
  assert.ok(root.field('周预留'));
});

test('agy 目录失败明确显示可以手填，静态选项不能当成在线目录', async t => {
  const { root, show, writes } = fixture(t, false);
  await show('routing', 'solo');
  const backup = root.tags('fieldset')[1];
  assert.match(backup.text, /目录不可用，可手动输入/);
  assert.deepEqual(backup.tags('datalist')[0].tags('option').map(o => o.value), []);
  assert.equal(backup.field('模型 ID').value, acp.model);
  await backup.field('模型 ID').fire('input', 'manual-high');
  await root.tags('form')[0].fire('submit');
  assert.deepEqual(writes, [{ url: '/api/brain/routing', body: { scenes: { solo: {
    primary: null, policy, fallbacks: [{ profile: { ...acp, model: 'manual-high' }, policy: { ...policy, reserveWeeklyPct: 42 } }],
  } } } }]);
});

test('memory routine suggests conversational models and keeps manual model IDs editable', async t => {
  const { root, show, writes } = fixture(t, true, [
    { id: 'chat-x', type: 'chat' }, { id: 'judge', type: 'decision' }, { id: 'vec', type: 'embedding' },
    { id: 'gate', type: 'systemone' }, { id: 'local' },
  ]);
  await show('routing', 'memory');
  const primary = root.tags('fieldset')[0];
  const input = primary.field('模型 ID');
  const list = primary.tags('datalist')[0];
  assert.ok(list.attributes.get('id'));
  assert.equal(input.attributes.get('list'), list.attributes.get('id'));
  assert.deepEqual(list.tags('option').map(o => o.value), ['chat-x', 'local']);
  assert.equal(input.value, apiModel.model);
  await input.fire('input', 'manual-id');
  await root.tags('form')[0].fire('submit');
  assert.deepEqual(writes, [{ url: '/api/brain/routing', body: { scenes: { memory: {
    primary: { ...apiModel, model: 'manual-id' }, policy, fallbacks: [],
  } } } }]);
});
