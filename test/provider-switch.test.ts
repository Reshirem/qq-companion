import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig, saveConfig, type CompanionConfig } from '../src/config.ts';
import { BrainManager, type BrainMcpSnapshot } from '../src/runtime/brain-manager.ts';
import { syncManagedGrokModelConfig } from '../src/runtime/grok-acp.ts';
import { createWebServer, type WebServerDeps } from '../src/web/server.ts';

const model = 'gpt-6.3-astra';
const from = 'wegoo-us-codex';
const to = 'dogeapi-codex';

async function listen(server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('missing test port');
  return 'http://127.0.0.1:' + address.port;
}

async function setup(t: TestContext, withHistory = false) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-switch-'));
  t.mock.method(os, 'homedir', () => rootDir);
  const toml = path.join(rootDir, '.grok', 'config.toml');
  fs.mkdirSync(path.dirname(toml));
  fs.writeFileSync(toml, '# existing\n');
  const requests: Array<{ url?: string; auth?: string; model: string }> = [];
  const gateway = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: model }, { id: 'version--two' }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, model: JSON.parse(body).model });
    if (JSON.parse(body).model === 'down-model') {
      res.writeHead(503, { 'content-type':'application/json' });
      res.end(JSON.stringify({ error:{ message:'temporarily unavailable' } }));
      return;
    }
    if (JSON.parse(body).model === 'missing-model') {
      res.writeHead(404, {'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:'model_not_found'}}));
      return;
    }
    res.setHeader('content-type', 'text/event-stream');
    const event = { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
    res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  const base = await listen(gateway);
  let cfg = loadConfig(rootDir);
  cfg.brain.foreground = { engine: 'native', providerId: from, model, reasoningEffort: 'xhigh' };
  cfg.llmProviders.providers = [from, to].map(id => ({
    id, name: id, preset: 'custom', wireApi: 'openai-completions',
    baseUrl: base + '/' + id, apiKey: 'fixture-' + id, apiKeyEnv: '', systemOneUrl: '',
  }));
  saveConfig(rootDir, cfg);
  const getConfig = () => cfg;
  const publishedSessions: string[] = [];
  const runtime = new BrainManager({
    rootDir, getConfig, gitCommit: 'test',
    onSessionChange: (_engine, id) => publishedSessions.push(id),
    initialPrompt: { systemPrompt: 'test', roleName: 'test', coreBytes: 4, roleBytes: 0, coreOverBudget: false },
    getMcpSnapshot: (): BrainMcpSnapshot => ({ mcpServers: withHistory ? {qq:{command:process.execPath,
      args:[path.resolve('src/qq/mcp-server.ts')],env:{QQ_COMPANION_ROOT:rootDir,QQ_COMPANION_PORT:new URL(base).port}}} : {},
      skills: [], trustedExtensionIds: [] }),
  });
  const consoleToken = 'test-loopback';
  const server = createWebServer({
    rootDir, getConfig, setConfig: (next: CompanionConfig) => { cfg = next; }, runtime, consoleToken,
    scheduler: Object.assign(new EventEmitter(), { getStatus: () => ({}), clearBackoff() {} }),
    evolutionRunner: Object.assign(new EventEmitter(), { getStatus: () => ({}), notifyNewActivity() {} }),
  } as unknown as WebServerDeps);
  t.after(() => {
    runtime.stop();
    server.close();
    gateway.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await runtime.start();
  const url = await listen(server);
  const post = async (route: string, body: object) => {
    const res = await fetch(url + route, {
      method: 'POST', headers: { 'x-console-token': consoleToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const get = async (route:string) => (await fetch(url+route,{headers:{'x-console-token':consoleToken}})).json();
  return { post, get, runtime, requests, getConfig, rootDir, publishedSessions, grokFile: () => fs.readFileSync(toml, 'utf8') };
}

test('聊天页切换同名模型后 Native 首次请求使用新供应商、对应密钥和原始型号', async t => {
  const f = await setup(t);
  const sessionId = f.runtime.getStatus().sessionId;
  const legacy = { ...f.getConfig().grok };
  const switched = await f.post('/api/runtime/model', { providerId: to, model, reasoningEffort: 'high' });
  assert.equal(switched.status, 200);
  const chat = await f.post('/api/chat', { text: 'test' });
  assert.deepEqual(f.requests, [{ url: '/' + to + '/chat/completions', auth: 'Bearer fixture-' + to, model }]);
  assert.equal(chat.data.text, 'ok');
  assert.equal(switched.data.runtime.providerId, to);
  assert.equal(switched.data.runtime.model, model);
  assert.equal(switched.data.runtime.sessionId, sessionId);
  assert.equal(switched.data.managedProfileKey, '');
  assert.equal(switched.data.configUpdated, false);
  assert.deepEqual(loadConfig(f.rootDir).brain.foreground, { engine: 'native', providerId: to, model, reasoningEffort: 'high' });
  assert.deepEqual(f.getConfig().grok, legacy);
  assert.equal(f.grokFile(), '# existing\n');
});

test('前台配置切换后只改思考档沿用 Native 当前渠道，原样保留型号中的双横线', async t => {
  const f = await setup(t);
  const foreground = { providerId: to, model: 'version--two' };
  assert.equal((await f.post('/api/brain/config', { foreground })).status, 200);
  const switched = await f.post('/api/runtime/model', { reasoningEffort: 'low' });
  assert.equal(switched.status, 200);
  await f.post('/api/chat', { text: 'test' });
  assert.deepEqual(f.requests, [{ url: '/' + to + '/chat/completions', auth: 'Bearer fixture-' + to, model: 'version--two' }]);
  assert.equal(f.runtime.getStatus().reasoningEffort, 'low');
  assert.equal(f.grokFile(), '# existing\n');
});

test('两个切换入口都拒绝未知供应商，切换失败后配置、会话与 Grok 文件保持原样', async t => {
  const f = await setup(t);
  const initial = f.runtime.getStatus();
  const previous = loadConfig(f.rootDir).brain.foreground;
  for (const [route, body] of [
    ['/api/runtime/model', { providerId: 'missing', model }],
    ['/api/brain/config', { foreground: { providerId: 'missing', model } }],
  ] as const) {
    assert.equal((await f.post(route, body)).status, 400);
    assert.deepEqual(f.getConfig().brain.foreground, previous);
    assert.deepEqual(loadConfig(f.rootDir).brain.foreground, previous);
    assert.deepEqual(f.runtime.getStatus(), initial);
  }
  t.mock.method(f.runtime, 'switchForegroundBrain', async () => { throw Error('switch failed'); });
  assert.equal((await f.post('/api/brain/config', { foreground: { providerId: to, model } })).status, 500);
  assert.deepEqual(loadConfig(f.rootDir).brain.foreground, previous);
  assert.deepEqual(f.getConfig().brain.foreground, previous);
  assert.equal(f.grokFile(), '# existing\n');
});

test('保存 Native 供应商时即使旧 Grok 配置指向同一供应商也不写入 Grok 文件', async t => {
  const f = await setup(t);
  const cfg = f.getConfig();
  cfg.grok.providerId = from;
  cfg.grok.model = model;
  const res = await f.post('/api/providers', { ...cfg.llmProviders.providers[0], name: 'updated' });
  assert.equal(res.status, 200);
  assert.equal(f.grokFile(), '# existing\n');
});

test('已有错误热切状态时重新应用同份 Native 配置即可修复，不更换会话', async t => {
  const f = await setup(t);
  const sessionId = f.runtime.getStatus().sessionId;
  await f.runtime.setModel(from + '--' + model, 'high', { providerId: to });
  const response = await f.post('/api/brain/config', { foreground: f.getConfig().brain.foreground });
  assert.equal(response.status, 200);
  assert.equal(response.data.runtime.providerId, from);
  assert.equal(response.data.runtime.model, model);
  assert.equal(response.data.runtime.sessionId, sessionId);
});

test('只创建主脑或临时 Grok 驱动不会删除或改写用户正在使用的托管配置', async t => {
  const f = await setup(t);
  syncManagedGrokModelConfig({ provider: f.getConfig().llmProviders.providers[0], modelId: model });
  const previous = f.grokFile();
  const cfg = f.getConfig();
  cfg.brain.foreground = { engine: 'grok', providerId: '', model: 'grok-4.7', reasoningEffort: 'low' };
  const manager = new BrainManager({
    rootDir: f.rootDir, getConfig: () => cfg, gitCommit: 'test',
    initialPrompt: { systemPrompt: 'test', roleName: 'test', coreBytes: 4, roleBytes: 0, coreOverBudget: false },
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
  });
  t.after(() => manager.stop());
  assert.equal(f.grokFile(), previous);
  const background = manager.createEphemeralBrain({
    profile: { ...cfg.brain.foreground, providerId: to, model },
    slot: 'delegate', systemPrompt: 'test', roleName: 'test',
  });
  t.after(() => background.stop());
  assert.equal(background.getStatus().model, to + '--' + model);
  assert.equal(f.grokFile(), previous);
});

function failConfigWrite(t: TestContext, rootDir: string) {
  const rename = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (source: fs.PathLike, dest: fs.PathLike) => {
    if (dest === path.join(rootDir, 'config.json')) throw Error('模拟配置保存失败');
    return rename(source, dest);
  });
}

test('切换失败或忙碌时三个入口均保留已应用的 Native 渠道', async t => {
  const f = await setup(t);
  const initial = f.runtime.getStatus();
  const original = f.getConfig().brain.foreground;
  const endpoints = [
    ['/api/runtime/model', { providerId: to, model }],
    ['/api/brain/config', { foreground: { providerId: to, model } }],
    ['/api/brain/routing', { scenes:{foreground:{primary:{...original,providerId:to}}} }],
  ] as const;
  const busy = t.mock.method(f.runtime, 'getStatus', () => ({ ...initial, state: 'busy' }));
  for (const [route, body] of endpoints) {
    assert.equal((await f.post(route, body)).status, 409);
    assert.deepEqual(f.getConfig().brain.foreground, original);
    assert.deepEqual(loadConfig(f.rootDir).brain.foreground, original);
  }
  busy.mock.restore();
  assert.deepEqual(f.runtime.getStatus(), initial);
  failConfigWrite(t, f.rootDir);
  for (const [route, body] of endpoints) {
    assert.equal((await f.post(route, body)).status, 500);
    assert.deepEqual(f.runtime.getStatus(), initial);
    assert.deepEqual(f.getConfig().brain.foreground, original);
    assert.deepEqual(loadConfig(f.rootDir).brain.foreground, original);
    assert.equal(f.grokFile(), '# existing\n');
  }
});

test('统一场景配置通过真实前台请求验证切换、模型归属、备用链及重启持久化',async t=>{
  const f=await setup(t);
  const route='/api/brain/routing';
  const prev=f.getConfig().brain.foreground;
  const target={...prev,providerId:to};
  const primary={...prev,model:'missing-model'};
  const {status,data}=await f.post(route,{scenes:{
    foreground:{primary,policy:{autoReturn:false},fallbacks:[{profile:target}]},
    delegate:{primary:null,policy:{reserve5hPct:27}},solo:{primary:{engine:'agy-acp',providerId:'',model:'gemini-4-neon-high',reasoningEffort:'high'}},
  }});
  assert.equal(status,200);
  assert.equal(data.scenes.delegate.resolved.model,'missing-model');
  assert.equal(data.scenes.solo.primary.engine,'agy-acp');
  assert.doesNotMatch(JSON.stringify(data),/fixture-/);
  assert.equal((await f.post('/api/chat',{text:'one'})).data.text,'ok');
  assert.equal((await f.post('/api/chat',{text:'two'})).data.text,'ok');
  assert.deepEqual(f.requests.map(x=>[x.model,x.auth]),[
    ['missing-model','fixture-'+from],[model,'fixture-'+to],[model,'fixture-'+to],
  ].map(([model,key])=>[model,'Bearer '+key]));
  const snapshot=await f.get(route);
  assert.equal(snapshot.scenes.foreground.last.profile.providerId,to);
  assert.equal(snapshot.scenes.foreground.last.status,'ok');
  assert.equal(f.runtime.getStatus().providerId,to);
  const restored=loadConfig(f.rootDir);
  assert.equal(restored.brain.foreground.providerId,from);
  assert.equal(restored.brain.routes?.delegate?.policy.reserve5hPct,27);
  assert.equal((await f.post('/api/providers/delete',{id:to})).status,400);
});
test('路由配置失败不污染原配置，停用渠道后不再请求',async t=>{
  const f=await setup(t);
  const prev=f.getConfig();
  const p=prev.brain.foreground;
  assert.equal((await f.post('/api/brain/routing',{scenes:{solo:{primary:{...p,providerId:'no'}}}})).status,400);
  assert.equal(f.getConfig(),prev);
  assert.equal((await f.post('/api/brain/routing',{scenes:{foreground:{
    primary:p,fallbacks:[{profile:{...p,providerId:to}}]}}})).status,200);
  const result=await f.post('/api/providers',{...prev.llmProviders.providers[0],enabled:false});
  assert.equal(result.data.providers[0].enabled,false);
  assert.equal((await f.post('/api/chat',{text:'one'})).data.text,'ok');
  assert.deepEqual(f.requests.map(r=>r.auth),['Bearer fixture-'+to]);
});

test('只启动前台不伪造成功调用或能力，停用主渠道后禁止快捷切换先访问其目录',async t=>{
  const f=await setup(t);
  assert.notEqual(f.runtime.router.last('foreground')?.status,'ok');
  const prev=f.getConfig();
  await f.post('/api/providers',{...prev.llmProviders.providers[0],enabled:false});
  assert.equal((await f.post('/api/runtime/model',{providerId:from,model})).status,400);
  assert.equal(f.requests.length,0);
});


test('真实前台 QQ 历史预取后 404 可换备用，整轮读取一致，只确认和关闭一次', async t=>{
  const f=await setup(t,true);
  const p=f.getConfig().brain.foreground;
  await f.post('/api/brain/routing',{scenes:{foreground:{
    primary:{...p,model:'missing-model'},fallbacks:[{profile:{...p,providerId:to}}]}}});
  let prepared=0,confirmed=0,closed=0;
  const result=await f.runtime.sendPrompt('匿名唤醒',{trigger:'qq-p1',trustTier:'external',sourceScope:'group:111',
    prepareQQ:async()=>{
      prepared++;
      return {prompt:'匿名消息',text:'匿名预取历史',confirm:()=>{confirmed++},close:()=>{closed++}};
    }});
  assert.equal(result.text,'ok');
  assert.deepEqual(f.requests.map(x=>x.model),['missing-model',model]);
  assert.deepEqual({prepared,confirmed,closed},{prepared:1,confirmed:1,closed:1});
  assert.equal(f.runtime.router.capabilities({...p,providerId:to}).values.tools,'unknown');
});
test('旧成长备用入口与新场景配置双向兼容，更新首个备用保留后续备用和独立阈值',async t=>{
  const f=await setup(t);
  const p=f.getConfig().brain.foreground;
  const other={...p,providerId:to};
  const response=await f.post('/api/brain/routing',{scenes:{evolution:{policy:{reserve5hPct:61},
    fallbacks:[{profile:p},{profile:other}]}}});
  assert.equal(response.status,200);
  assert.deepEqual(f.getConfig().brain.fallback,p);
  const next={...p,model:'other'};
  assert.equal((await f.post('/api/brain/config',{fallback:next})).status,200);
  const restored=(await f.get('/api/brain/routing')).scenes.evolution;
  assert.deepEqual(restored.fallbacks.map((s:{profile:unknown})=>s.profile),[next,other]);
  assert.equal(restored.policy.reserve5hPct,61);
});


test('前台策略保存后立即显示暂停，压缩和热重载不得绕过暂停，恢复时沿用原会话', async t => {
  const f = await setup(t);
  const route = '/api/brain/routing';
  const session = f.runtime.getStatus().sessionId;
  const change = (onUnknown: string) => f.post(route, { scenes: { foreground: { policy: { onUnknown } } } });
  const paused = await change('pause');
  assert.equal(paused.data.scenes.foreground.last.status, 'paused');
  await assert.rejects(f.runtime.compact('summary'), /额度未知/);
  await assert.rejects(f.runtime.reloadTools(), /额度未知/);
  assert.equal(f.requests.length, 0);
  const selected = await change('use');
  assert.equal(selected.data.scenes.foreground.last.status, 'selected');
  assert.equal(f.runtime.getStatus().sessionId, session);
});

test('写盘失败保留实际备用和保持策略，供应商启停也不可提前生效', async t => {
  const f = await setup(t);
  const p = f.getConfig().brain.foreground;
  const backup = { ...p, providerId: to };
  const route = '/api/brain/routing';
  await f.post(route, { scenes: { foreground: {
    primary: { ...p, model: 'missing-model' }, policy: { autoReturn: false }, fallbacks: [{ profile: backup }],
  } } });
  assert.equal((await f.post('/api/chat', { text: 'first' })).data.text, 'ok');
  assert.deepEqual(f.runtime.activeProfile(), backup);
  const cfg = f.getConfig();
  const session = f.runtime.getStatus().sessionId;
  let resets = 0;
  f.runtime.on('context_reset', () => { resets++; });
  const writeFailure = failConfigWrite(t, f.rootDir);
  for (const [url, body] of [
    ['/api/brain/config', { foreground: p }],
    ['/api/runtime/model', { model }],
    [route, { scenes: { foreground: { primary: p } } }],
    [route, { resetSession: true, scenes: { foreground: { primary: p } } }],
    ['/api/providers', { ...cfg.llmProviders.providers[1], enabled: false }],
  ] as const) {
    assert.equal((await f.post(url, body)).status, 500);
    assert.deepEqual(f.runtime.activeProfile(), backup);
    assert.equal(f.getConfig(), cfg);
    assert.equal(f.runtime.getStatus().sessionId, session);
    assert.equal(resets, 0);
    assert.deepEqual(f.publishedSessions, [session]);
    assert.equal((await f.runtime.router.plan('foreground')).index, 1);
  }
  writeFailure.mock.restore();
  const replaced = await f.post(route, {resetSession:true, scenes:{foreground:{primary:p}}});
  assert.equal(replaced.status, 200);
  assert.equal(resets, 1);
  assert.notEqual(f.runtime.getStatus().sessionId, session);
  assert.deepEqual(f.publishedSessions,[session,f.runtime.getStatus().sessionId]);
});

test('前台正在切换时拒绝并发切换和抢跑的聊天', async t => {
  const f = await setup(t);
  const profile = f.getConfig().brain.foreground;
  const first = f.runtime.switchForegroundBrain({ ...profile, providerId: to });
  const second = f.runtime.switchForegroundBrain(profile);
  const chat = f.runtime.sendPrompt('late');
  const results = await Promise.allSettled([first, second, chat]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.equal(f.runtime.activeProfile().providerId, to);
  assert.equal(f.requests.length, 0);
});

test('实际前台遇到 503 时精确执行配置的重试次数，再按顺序切换备用', async t => {
  const f = await setup(t);
  const p = f.getConfig().brain.foreground;
  for (const retries of [0, 2]) {
    f.requests.length = 0;
    const res = await f.post('/api/brain/routing', { scenes:{foreground:{
      primary:{...p,model:'down-model'}, policy:{retries, retryDelayMs:0}, fallbacks:[{profile:{...p,providerId:to}}],
    }} });
    assert.equal(res.status, 200);
    assert.equal((await f.post('/api/chat', {text:'test'})).data.text, 'ok');
    assert.deepEqual(f.requests.map(r=>r.model), [...Array(retries+1).fill('down-model'), model]);
  }
});

test('旧门禁页面只改开关时保留备用链，手动指定兜底时更新同供应商的第一级', async t => {
  const f = await setup(t);
  const primary = f.getConfig().brain.foreground;
  const chain = [{profile:{...primary, model:'first'}, policy:{retries:2}}, {profile:{...primary,providerId:to}}];
  const res = await f.post('/api/brain/routing', { scenes:{gate:{primary, fallbacks:chain}} });
  assert.equal(res.status, 200);
  assert.equal((await f.post('/api/scheduler/gate', {dryRun:true})).status, 200);
  assert.deepEqual(f.getConfig().brain.routes?.gate?.fallbacks, res.data.scenes.gate.fallbacks);
  assert.equal((await f.post('/api/scheduler/gate', {fallbackModel:'updated'})).status, 200);
  const saved = loadConfig(f.rootDir);
  assert.equal(saved.decisionGate.fallbackModel, 'updated');
  assert.deepEqual(saved.brain.routes?.gate?.fallbacks.map(c=>c.profile.model), ['updated',model]);
  assert.equal(saved.brain.routes?.gate?.fallbacks[0].policy.retries, 2);
  assert.equal((await f.post('/api/scheduler/gate', {providerId:to, model:'different'})).status, 200);
  assert.equal(f.getConfig().decisionGate.fallbackModel, '');
  assert.equal(f.getConfig().brain.routes?.gate?.fallbacks[0].profile.providerId, from);
});

test('旧门禁第一次新增同供应商备用时使用独立策略', async t => {
  const f = await setup(t);
  const primary = f.getConfig().brain.foreground;
  const saved = await f.post('/api/brain/routing', {scenes:{gate:{primary, fallbacks:[], policy:{onUnknown:'next',retries:3}}}});
  assert.equal(saved.status,200);
  assert.equal((await f.post('/api/scheduler/gate', {fallbackModel:'reserve'})).status,200);
  const chain = f.getConfig().brain.routes?.gate;
  assert.equal(chain?.fallbacks[0].policy.onUnknown, 'use');
  assert.equal(chain?.fallbacks[0].policy.retries, 0);
});
