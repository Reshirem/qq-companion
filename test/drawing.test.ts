import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleLifeRoutes, type LifeRouteContext } from '../src/web/life-routes.ts';
import { handleMediaRoutes, type MediaRouteContext } from '../src/web/media-routes.ts';
import type { QQChannel } from '../src/qq/channel.ts';
import type { RawQQMessage } from '../src/qq/model-view.ts';
import { QQMediaService } from '../src/qq/media-service.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { LifeStore, type Drawing } from '../src/life/store.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { BackgroundResources } from '../src/life/resources.ts';
import type { AgyImageOptions } from '../src/media/agy-image.ts';

const scope = 'group:12345';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
function request(id = 'id:123'): Drawing {
  return { account:'10001', requesterId:'22222', requestMessageId:id, requestText:'帮我画月亮',
    referencePaths:[], deliveryStatus:'pending' };
}
function fixture(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'art-contract-'));
  const db = path.join(rootDir, 'state', 'fixture.sqlite');
  const cfg = loadConfig(rootDir);
  const store = new LifeStore(db);
  const calls: AgyImageOptions[] = [];
  const completed: number[] = [];
  const resources = new BackgroundResources(()=>1);
  const runner = new LifeRunner({
    rootDir, getConfig:()=>cfg, lifeStore:store, resources,
    brainManager:{} as never, getMcpSnapshot:()=>({mcpServers:{},skills:[],trustedExtensionIds:[]}),
    fetchUsageImpl:async()=>{ throw Error('绘图不查成长额度'); },
    onDelegateFinished:task=>completed.push(task.id),
    generateImage: async opts=>{
      calls.push(opts);
      fs.mkdirSync(opts.outputDir, {recursive:true});
      const file = path.join(opts.outputDir,'result.png');
      fs.writeFileSync(file,png);
      return {path:file,width:1,height:1};
    },
  });
  t.after(()=>{runner.stop();store.close();fs.rmSync(rootDir,{recursive:true,force:true});});
  const start = (drawing:Drawing) => runner.startDelegate({title:'画月亮',prompt:'moon',sourceScope:scope,
      trustOrigin:'external',notifyTargetKey:scope,drawing});
  return {rootDir,store,runner,start,calls,completed,resources,cfg,db};
}

test('draw jobs keep requests separate, reuse the finished file, and recover an interrupted send without re-rendering',async t=>{
  const {runner,start,calls,completed,store,db} = fixture(t);
  const first = await start(request());
  assert.ok(first.started);
  const a = await runner.waitForTask(first.task.id);
  assert.equal(a?.status,'completed', a?.errorText);
  assert.ok(a?.drawing?.outputPath && fs.existsSync(a.drawing.outputPath));
  assert.equal(a.drawing.deliveryStatus,'pending');
  const duplicate = await start(request());
  assert.ok(duplicate.started && duplicate.reused);
  assert.equal(duplicate.task.id, a.id);
  const other = await start(request('id:124'));
  assert.ok(other.started);
  await runner.waitForTask(other.task.id);
  assert.equal(calls.length,2);
  assert.deepEqual(completed,[a.id,other.task.id]);
  store.setDelivery(a.id,'sending');
  store.setDelivery(other.task.id,'sending');
  store.setDelivery(other.task.id,'sent','55555');
  const restarted = new LifeStore(db);
  try {
    assert.deepEqual(restarted.drawingReports().map(r=>r.id),[a.id]);
    assert.equal(restarted.getDelegateTask(a.id)?.drawing?.deliveryStatus,'unknown');
    assert.equal(restarted.getDelegateTask(other.task.id)?.drawing?.sentMessageId,'55555');
  } finally { restarted.close(); }
});

test('private artwork has no QQ handoff and queued cancellation never calls agy',async t=>{
  const {runner,completed,calls,start,resources}=fixture(t);
  const release = await resources.acquire('solo');
  const queued = await start(request());
  assert.ok(queued.started);
  assert.equal(runner.taskPhase(queued.task.id),'queued');
  await runner.cancelDelegate(queued.task.id);
  release();
  assert.equal((await runner.waitForTask(queued.task.id))?.status,'canceled');
  assert.equal(calls.length,0);
  const solo = await runner.startDelegate({title:'画月亮',prompt:'moon',sourceScope:'free_solo',
    replyTarget:'free_solo',drawing:{account:'',requesterId:'',requestMessageId:'',requestText:'',referencePaths:[],deliveryStatus:'private'}});
  assert.ok(solo.started);
  const task = await runner.waitForTask(solo.task.id);
  assert.equal(task?.drawing?.deliveryStatus,'private');
  assert.equal(task?.status,'completed');
  assert.equal(calls.length,1);
  assert.deepEqual(completed,[]);
  assert.equal(resources.getStatus().active,0);
});

test('a QQ withdrawal while waiting for a worker prevents generation and further handoff', async t => {
  const { runner, completed, calls, start, resources, store } = fixture(t);
  const release = await resources.acquire('solo');
  const queued = await start(request());
  assert.ok(queued.started);
  store.withdrawDrawings('10001', scope, 'id:123');
  release();
  const task = await runner.waitForTask(queued.task.id);
  assert.equal(task?.drawing?.deliveryStatus, 'withdrawn');
  assert.equal(calls.length, 0);
  assert.equal(task?.status, 'canceled');
  assert.deepEqual(completed, []);
});

test('queued drawings observe network settings at admission even after configuration replacement', async t => {
  const {cfg,rootDir,store,resources}=fixture(t);
  let current = {...cfg, webSearch:{...cfg.webSearch,enabled:true}};
  const calls:boolean[]=[];
  const runner=new LifeRunner({rootDir,getConfig:()=>current,lifeStore:store,resources,brainManager:{} as never,
    getMcpSnapshot:()=>({mcpServers:{},skills:[],trustedExtensionIds:[]}),generateImage:async opts=>{
      calls.push(!!opts.webEnabled);
      return {path:'art.png',width:1,height:1};
    }});
  t.after(()=>runner.stop());
  const release=await resources.acquire('solo');
  const queued=await runner.startDelegate({title:'画',prompt:'moon',sourceScope:scope,
    trustOrigin:'external',notifyTargetKey:scope,drawing:request()});
  assert.ok(queued.started);
  current={...cfg,webSearch:{...cfg.webSearch,enabled:false}};
  release();
  await runner.waitForTask(queued.task.id);
  assert.deepEqual(calls,[false]);
});

function webFixture(t: TestContext) {
  const f = fixture(t);
  const state = { account:'10001', source:scope, recalled:false, failure:'', receipt:'55555', ack:'', recallOnAck:false,
    messageId:'id:123', requestText:'帮我画月亮', requesterId:'22222' };
  const sends: unknown[] = [];
  const history: RawQQMessage[] = [];
  const transport = { async getHistory() { return history; }, async sendMessage(params: unknown) {
    sends.push(params);
    if (state.failure) throw Error(state.failure);
    return { message_id: state.receipt };
  } };
  const channel = {
    getStatus: () => ({account:state.account,connected:true}),
    resolveDrawingRequest: () => ({...request(state.messageId), account:state.account,requestText:state.requestText,requesterId:state.requesterId}),
    isRecalled: () => state.recalled,
    getMediaHost: () => ({
      getAccount:()=>state.account, getTransport:()=>transport, isAllowed:()=>true, getSecrets:()=>[],
      recordAiReply:()=>{}, resolveRef: (_:string,id?:string) => id?.replace(/^id:/,''),
    }),
  } as unknown as QQChannel;
  const scheduler = {
    getActiveSourceScope:()=>state.source, getActiveTrustTier:()=> 'external',
    prepareDelegate: (_:string,ack:string) => async () => {
      if (!ack) throw Error('需要 ack');
      state.ack = ack;
      if (state.recallOnAck) state.recalled = true;
      return { review:{}, acknowledged:true, sentAck:true };
    },
    consumeDelegateReport:()=>false,
  } as unknown as LifeRouteContext['scheduler'];
  const mediaService = new QQMediaService({channel,marketStickers:{} as never});
  async function call(route:string, body?:Record<string,unknown>, actor = 'foreground') {
    const req = {method: body ? 'POST' : 'GET', headers:{'x-mcp-actor':actor}} as unknown as IncomingMessage;
    let code = 0;
    let result: { task?:{id:number;drawing?:Drawing}; messageId?:string; started?:boolean; reused?:boolean;
      error?:string; items?:unknown[]; images?:Array<{data:string}> } = {};
    const ctx: LifeRouteContext & MediaRouteContext = {
      rootDir:f.rootDir,getConfig:()=>f.cfg,setConfig:()=>{},scheduler,
      lifeStore:f.store,lifeRunner:f.runner,qqChannel:channel,mediaService,marketStickers:{} as never,
      getSecrets:()=>['sensitive-example'],readJsonBody:async()=>body || {},
      sendJson:(_,status,value)=>{code=status; result=value as typeof result;},
    };
    const handler = route.startsWith('/api/life/') ? handleLifeRoutes : handleMediaRoutes;
    try { await handler(req,{} as ServerResponse,new URL(route,'http://localhost'),ctx); }
    catch (e) { code = 500; result = {error:String(e)}; }
    return {code, ...result};
  }
  const draw = (args:Record<string,unknown>={})=> call('/api/life/drawings',{prompt:'moon',ack:'我画张月亮',...args});
  const send = (file:string,key=scope,replyToMessageId?:string) =>
    call('/api/qq/send-image',{key,path:file,replyToMessageId});
  return {...f,call,draw,send,sends,state,history};
}

test('draw accepts public image links and rejects credentials and local sources before acknowledgment', async t => {
  const { draw, calls, state, runner, cfg } = webFixture(t);
  for (const ref of ['http://[::1]/a.png','http://127.1/','https://user:pass@img.example/a.png',
    'https://img.example/sensitive-example','https://img.example/%73ensitive-example',
    'https://img.example/a?access_token=secret', 'https://localhost./a', 'file:///C:/a.jpg']) {
    const bad = await draw({ referencePaths: [ref] });
    assert.equal(bad.code, 400);
    assert.ok(!bad.error?.includes('sensitive-example'));
  }
  const link = 'https://images.example.org/a.png?w=400';
  cfg.webSearch.enabled = false;
  assert.equal((await draw({referencePaths:[link]})).code,400);
  assert.equal(state.ack,'');
  cfg.webSearch.enabled = true;
  const receipt = await draw({referencePaths:[link]});
  assert.ok(receipt.started && receipt.task, receipt.error);
  await runner.waitForTask(receipt.task.id);
  assert.deepEqual(calls[0].referencePaths,[link]);
});

test('retries inherit references and proportions, newer corrections can explicitly replace or discard them',async t=>{
  const { draw, runner, store, state, calls, call } = webFixture(t);
  const url = 'https://images.example.org/icon.jpg';
  const failed = store.createDelegateTask({title:'原形象',prompt:'original official portrait',engine:'agy',model:'image-generator',
    cwd:'.',sourceScope:scope,replyTarget:scope,notifyTargetKey:scope,trustOrigin:'external',
    drawing:{...request(),requestText:'按官方形象画',referencePaths:[url],aspectRatio:'3:4'}});
  store.finishDelegateTask(failed.id,{status:'failed',errorText:'服务繁忙'});
  state.requestText = '按官方形象画';
  const retry = await draw({prompt:'retry'});
  assert.ok(retry.task, retry.error);
  const image = (await runner.waitForTask(retry.task.id))!.drawing!;
  assert.deepEqual(calls[0].referencePaths,[url]);
  assert.equal(calls[0].aspectRatio,'3:4');
  assert.equal(image.previousId,failed.id);
  const duplicate = await draw({prompt:'retry'});
  assert.equal(duplicate.task?.id,retry.task.id);
  assert.equal(duplicate.reused,true);
  state.messageId = 'id:124';
  state.requestText = '少了红围巾';
  const revised = await draw({baseId:retry.task.id,prompt:'add the red scarf'});
  assert.ok(revised.task,revised.error);
  await runner.waitForTask(revised.task.id);
  assert.deepEqual(calls[1].referencePaths,[image.outputPath,url]);
  assert.equal(calls[1].prompt,'add the red scarf');
  assert.equal(calls[1].previousBrief,'retry');
  const item = (await call('/api/life/delegates?id='+revised.task.id)).items?.[0] as {drawing:Drawing};
  assert.equal(item.drawing.requestMessageId,'id:124');
  assert.equal(item.drawing.previousId,retry.task.id);
  assert.equal(item.drawing.requestText,'少了红围巾');
  const fresh = await draw({baseId:retry.task.id,prompt:'new sketch',referencePaths:[],aspectRatio:'1:1'});
  assert.ok(fresh.task);
  await runner.waitForTask(fresh.task.id);
  assert.deepEqual(calls[2].referencePaths,[]);
  assert.equal(calls[2].aspectRatio,'1:1');
  const byPath = await draw({prompt:'contrast',referencePaths:[image.outputPath]});
  assert.ok(byPath.task);
  assert.equal((await runner.waitForTask(byPath.task.id))?.drawing?.previousId,retry.task.id);
  for(const change of [{account:'20002'}, {account:'10001',source:'group:44444'}]) {
    Object.assign(state,change);
    assert.equal((await draw({baseId:retry.task.id})).code,400);
    assert.equal((await call('/api/life/delegates?id='+retry.task.id)).code,404);
  }
  assert.equal(calls.length,4);
});

test('an implicit retry cannot take its references from an unrelated request or a replaced account',async t=>{
  const { draw, runner, store, state, calls } = webFixture(t);
  const original = store.createDelegateTask({title:'初稿',prompt:'original',engine:'agy',model:'image-generator',
    cwd:'.',sourceScope:scope,replyTarget:scope,notifyTargetKey:scope,trustOrigin:'external',
    drawing:{...request(),referencePaths:['https://images.example/a.jpg']}});
  store.finishDelegateTask(original.id,{status:'failed',errorText:'服务繁忙'});
  state.account='20002';
  const own=await draw({prompt:'new'});
  assert.ok(own.task);
  await runner.waitForTask(own.task.id);
  assert.deepEqual(calls[0].referencePaths,[]);
  state.account='10001';
  state.messageId='id:124';
  const fresh=await draw({prompt:'new'});
  assert.ok(fresh.task);
  await runner.waitForTask(fresh.task.id);
  assert.deepEqual(calls[1].referencePaths,[]);
});

test('a continuation keeps independent prior artwork inputs but never accumulates the whole revision chain',async t=>{
  const {draw,state,runner,calls} = webFixture(t);
  const file = async (id:string,args:Record<string,unknown>) => {
    state.messageId = id;
    const job = await draw(args);
    assert.ok(job.task,job.error);
    return (await runner.waitForTask(job.task.id))!;
  };
  const original=await file('id:100',{prompt:'source for the composition'});
  const style=await file('id:101',{prompt:'source for the style'});
  const mix=await file('id:102',{prompt:'compose',referencePaths:[original.drawing!.outputPath,style.drawing!.outputPath]});
  const edit=await file('id:103',{prompt:'change light',baseId:mix.id});
  assert.deepEqual(calls[3].referencePaths,[mix.drawing!.outputPath,style.drawing!.outputPath]);
  await file('id:104',{prompt:'change color',baseId:edit.id});
  assert.deepEqual(calls[4].referencePaths,[edit.drawing!.outputPath,style.drawing!.outputPath]);
});

test('a retry in the middle of an edit keeps original requirements and replaces the last usable version only',async t=>{
  const {draw,state,runner,calls,store} = webFixture(t);
  const url = 'https://images.example.org/original.jpg';
  state.requestText = '按官方形象画，其他聊天内容不应转交';
  const initial = await draw({prompt:'official portrait, side part',referencePaths:[url]});
  const root = (await runner.waitForTask(initial.task!.id))!;
  const failed = store.createDelegateTask({title:'修改',prompt:'change light',engine:'agy',model:'image-generator',
    cwd:'.',sourceScope:scope,replyTarget:scope,notifyTargetKey:scope,trustOrigin:'external',
    drawing:{...request('id:125'),previousId:root.id,referencePaths:[root.drawing!.outputPath!,url]}});
  store.finishDelegateTask(failed.id,{status:'failed',errorText:'服务繁忙'});
  state.messageId='id:126';
  const retry = await draw({prompt:'softer light',baseId:failed.id});
  const edited = (await runner.waitForTask(retry.task!.id))!;
  assert.deepEqual(calls[1].referencePaths,[root.drawing!.outputPath,url]);
  state.messageId='id:127';
  const next = await draw({prompt:'add scarf',baseId:edited.id});
  await runner.waitForTask(next.task!.id);
  assert.deepEqual(calls[2].referencePaths,[edited.drawing!.outputPath,url]);
  assert.equal(calls[2].originalBrief,'official portrait, side part');
  assert.equal(calls[2].previousBrief,'softer light');
  assert.doesNotMatch(JSON.stringify(calls[2]),/其他聊天内容/);
  store.withdrawDrawings('10001',scope,'id:123');
  state.messageId='id:128';
  const again = await draw({prompt:'navy coat',baseId:next.task!.id});
  await runner.waitForTask(again.task!.id);
  assert.equal(calls[3].originalBrief,undefined);
});

test('a recalled request stays out of automatic context and edits without losing a confirmed receipt',async t=>{
  const {draw,state,runner,send,store,db} = webFixture(t);
  const first = await draw();
  const task = (await runner.waitForTask(first.task!.id))!;
  assert.equal((await send(task.drawing!.outputPath!)).messageId,state.receipt);
  assert.equal(store.recentDrawings(scope,state.account,state.requesterId,'external').length,1);
  store.withdrawDrawings(state.account,scope,state.messageId);
  state.messageId='id:124';
  assert.equal((await draw({baseId:task.id})).code,400);
  const reopened = new LifeStore(db);
  try {
    assert.deepEqual(reopened.recentDrawings(scope,state.account,state.requesterId,'external'),[]);
    assert.equal(reopened.getDelegateTask(task.id)?.drawing?.sentMessageId,state.receipt);
    assert.equal(reopened.getDelegateTask(task.id)?.drawing?.deliveryStatus,'sent');
    assert.deepEqual(reopened.drawingReports(),[]);
  } finally { reopened.close(); }
});

test('foreground progress reads return a queued drawing without waiting for a worker', async t => {
  const { resources, draw, call, runner } = webFixture(t);
  const release = await resources.acquire('solo');
  const { task } = await draw();
  assert.ok(task);
  const progress = call('/api/life/delegates?id=' + task.id + '&waitSec=60');
  release();
  const snapshot = await progress;
  assert.equal(snapshot.code, 200);
  assert.equal((snapshot.items?.[0] as { status: string }).status, 'running');
  assert.equal((await runner.waitForTask(task.id))?.status, 'completed');
});

test('a withdrawal during acknowledgement cannot start a drawing', async t => {
  const { draw, state, calls } = webFixture(t);
  state.recallOnAck = true;
  const result = await draw();
  assert.match(result.error || '', /撤回/);
  assert.equal(calls.length, 0);
});

test('the draw route binds QQ origin, validates before ack, and previews only registered results in the console',async t=>{
  const {draw,runner,store,state,calls,call} = webFixture(t);
  for (const invalid of [{ack:''},{prompt:'sensitive-example'},{prompt:''},{referencePaths:['C:/unrelated.png']},
    {aspectRatio:'1:1 run command'}, {referencePaths:'qqimg:no'}]) {
    const res = await draw(invalid);
    assert.ok(res.error && !res.started, JSON.stringify(res));
  }
  assert.equal(state.ack,'');
  assert.equal(calls.length,0);
  const first = await draw({notifyTargetKey:'group:54321',requesterId:'00000',account:'1',aspectRatio:'4:3'});
  assert.ok(first.started && first.task,JSON.stringify(first));
  const task = await runner.waitForTask(first.task.id);
  assert.equal(task?.notifyTargetKey,scope);
  assert.equal(task?.drawing?.requesterId,'22222');
  assert.equal(task?.drawing?.account,'10001');
  assert.equal(calls[0].aspectRatio,'4:3');
  assert.equal(state.ack,'我画张月亮');
  const preview = '/api/life/drawings/preview?id=' + task!.id;
  assert.equal((await call(preview)).code,403);
  assert.equal((await call(preview,undefined,'webui')).images?.[0]?.data,png.toString('base64'));
  assert.equal((await call('/api/life/drawings/preview?path='+task?.drawing?.outputPath,undefined,'webui')).code,404);
  assert.equal((await draw({aspectRatio:'4:3'})).reused,true);
  assert.equal(calls.length,1);
  const revision = await draw({prompt:'moon and trees',referencePaths:[task!.drawing!.outputPath!]});
  assert.ok(revision.started && revision.task);
  await runner.waitForTask(revision.task.id);
  assert.deepEqual(calls[1].referencePaths,[task!.drawing!.outputPath]);
  state.account='20002';
  assert.equal((await call('/api/life/delegates?id='+task!.id)).code,404);
  assert.deepEqual((await call('/api/life/delegates')).items,[]);
  assert.equal(store.getDelegateTask(task!.id)?.status,'completed');
});

test('drawing delivery follows the original QQ receipt, rejects drift and retries the file once after a definite failure',async t=>{
  const {draw,runner,store,state,sends,send,calls,rootDir} = webFixture(t);
  const start = await draw();
  assert.ok(start.task);
  const task = (await runner.waitForTask(start.task.id))!;
  const file = task.drawing!.outputPath!;
  const status = () => store.getDelegateTask(task.id)?.drawing;
  assert.ok((await send(file,'group:54321')).error);
  assert.ok((await send(file,scope,'id:456')).error);
  state.source = 'group:54321';
  assert.ok((await send(file)).error);
  state.source = scope;
  state.account = '20002';
  assert.ok((await send(file)).error);
  state.account = '10001';
  state.recalled = true;
  assert.ok((await send(file)).error);
  state.recalled = false;
  assert.equal(sends.length,0);
  state.failure = '发送被拒';
  assert.ok((await send(file)).error);
  assert.equal(status()?.deliveryStatus,'failed');
  state.failure = '';
  const pair = await Promise.all([send(file),send(file)]);
  assert.ok(pair.some(r=>r.messageId===state.receipt));
  assert.equal(status()?.deliveryStatus,'sent');
  assert.equal(status()?.sentMessageId,state.receipt);
  assert.equal((await send(file)).messageId,state.receipt);
  assert.equal((await send(file,scope,'123')).reused,true);
  assert.equal(sends.length,2);
  assert.equal(calls.length,1);
  assert.deepEqual((sends[1] as {segments:unknown[]}).segments[0],{type:'reply',data:{id:'123'}});
  const other = path.join(rootDir,'ordinary.png');
  fs.copyFileSync(file,other);
  assert.equal((await send(other,'group:54321')).messageId,state.receipt);
  assert.equal(sends.length,3);
});

test('timeout and missing QQ receipt cannot turn into a second send or a successful drawing delivery',async t=>{
  const {draw,runner,store,sends,state,send} = webFixture(t);
  for (const failure of ['QQ 请求超时，操作结果未知','']) {
    const first = await draw({prompt:'moon '+failure});
    assert.ok(first.task);
    const task = (await runner.waitForTask(first.task.id))!;
    state.failure = failure;
    state.receipt = '';
    const file = task.drawing!.outputPath!;
    assert.ok((await send(file)).error);
    assert.equal(store.getDelegateTask(task.id)?.drawing?.deliveryStatus,'unknown');
    assert.match((await send(file)).error || '', /核对/);
  }
  assert.equal(sends.length,2);
});

test('an unknown receipt can be confirmed only by a unique self reply containing the exact sent image', async t => {
  const { draw, runner, store, sends, state, send, history } = webFixture(t);
  const first = await draw();
  const task = (await runner.waitForTask(first.task!.id))!;
  const file = task.drawing!.outputPath!;
  state.failure = '连接已关闭';
  assert.ok((await send(file)).error);
  const md5 = createHash('md5').update(png).digest('hex');
  const posted = (id: string, reply = '123', digest = md5): RawQQMessage => ({
    message_id: id, user_id: '10001', group_id: '12345',
    message: [{ type: 'reply', data: { id: reply } }, { type: 'image', data: { file: digest } }],
  });
  history.push({ ...posted('111'), user_id: '20002' }, posted('112', '124'), posted('113', '123', 'a'.repeat(32)),
    { ...posted('114'), group_id: '34567' });
  assert.match((await send(file)).error || '', /核对/);
  history.push(posted('115'), posted('116'));
  assert.match((await send(file)).error || '', /核对/);
  history.pop();
  fs.writeFileSync(file, 'a later edit must not change the recorded digest');
  const receipt = await send(file);
  assert.equal(receipt.messageId, '115');
  assert.equal(receipt.reused, true);
  assert.equal(store.getDelegateTask(task.id)?.drawing?.deliveryStatus, 'sent');
  assert.equal(sends.length, 1);
});

test('recovery validates an already published drawing after restart and never invokes agy',async t=>{
  const {db,rootDir,cfg,store} = fixture(t);
  const interrupted = (id:string) => store.createDelegateTask({title:'月',prompt:'moon',engine:'agy',model:'image-generator',
    cwd:rootDir,notifyTargetKey:scope,sourceScope:scope,replyTarget:scope,trustOrigin:'external',drawing:request(id)});
  for (const [id, bytes] of [['id:1',png],['id:2',Buffer.from('corrupt')],['id:3',null]] as const) {
    const task = interrupted(id);
    const dir = path.join(rootDir,'state','workspace','art',String(task.id));
    fs.mkdirSync(dir,{recursive:true});
    if (bytes) fs.writeFileSync(path.join(dir,'result.png'),bytes);
  }
  const restarted = new LifeStore(db);
  const runner = new LifeRunner({rootDir,getConfig:()=>cfg,lifeStore:restarted,brainManager:{} as never,
    getMcpSnapshot:()=>({mcpServers:{},skills:[],trustedExtensionIds:[]}),generateImage:async()=>assert.fail('重启不重画')});
  try {
    await runner.recoverDrawings();
    const tasks = restarted.drawingReports();
    assert.deepEqual(tasks.map(item=>item.status),['completed','failed','failed']);
    assert.equal(tasks[0].drawing?.width,1);
    assert.ok(tasks[0].drawing?.outputPath);
    assert.equal(tasks[1].drawing?.outputPath,undefined);
  } finally {runner.stop();restarted.close();}
});
