import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { QQChannel, type QQTransportLike } from '../src/qq/channel.ts';
import type { RawQQMessage } from '../src/qq/model-view.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';
import { AttentionScheduler } from '../src/scheduler/attention.ts';

const key = 'group:10002';
async function setup(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-delivery-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.allow = {groups:['10002'],private:['20001']};
  cfg.qq.enabled = true;
  cfg.qq.sendDelayPerCharMs = 0;
  const rows: RawQQMessage[] = [];
  const sent:string[] = [];
  const transport:QQTransportLike = Object.assign(new EventEmitter(), {
    account:'10001', health:{mode:'native' as const,connected:true, readerReady:true,accountOnline:true,hint:'',readerError:'',eventError:'',lastPacketAt:0},
    connect:async()=>{}, close(){},getGroupList:async()=>[], getFriendList:async()=>[],
    getHistory:async()=>rows, catchup:async()=>({events:[],next:null}),
    sendMessage:async()=>({message_id:'901'}), sendPoke:async()=>({}),
  });
  const getConfig = () => cfg;
  const channel = new QQChannel({transport,rootDir,getConfig,getSecrets:()=>['fake-secret-fixture']});
  const prompts:string[]=[];
  const runtime = Object.assign(new EventEmitter(),{
    getStatus:()=>({state:'ready' as const,roleName:'test'}),
    sendPrompt:async(text:string)=>{prompts.push(text); return {}},
  });
  const decisionGate = new DecisionGate({getConfig,fetchImpl:async()=>{throw Error('offline')}});
  const scheduler = new AttentionScheduler({getConfig,channel,runtime,decisionGate,p1MergeMs:60_000});
  scheduler.start();
  await channel.start();
  transport.emit('open');
  t.after(()=>{scheduler.stop();channel.stop();fs.rmSync(rootDir,{recursive:true,force:true})});
  const event = (id:string,group:boolean,at=true):RawQQMessage=>({
    self_id:'10001',user_id:'20001',message_id:id,time:Math.floor(Date.now()/1000),
    message_type:group?'group':'private',...(group?{group_id:'10002'}:{}),
    message:[...(at?[{type:'at',data:{qq:'10001'}}]:[]),{type:'text',data:{text:'body-'+id}}],
  });
  function receive(id:string,group=true,at=true) {
    const msg=event(id,group,at);
    transport.emit(msg.message_type!,msg);
    rows.unshift(msg);
  }
  function recall(id:string,group=true) {
    const notice=group?'group_recall':'friend_recall';
    transport.emit('notice:'+notice,{...event(id,group),post_type:'notice',notice_type:notice,message:[]});
  }
  function failSecond(reason:string) {
    let i=0;
    transport.sendMessage=async({segments})=>{
      if (++i===2) throw Error(reason);
      sent.push(String(segments.at(-1)?.data?.text));
      return {message_id:String(i+900)};
    };
  }
  return {cfg,transport,channel,scheduler,decisionGate,prompts,rows,receive,recall,sent,failSecond};
}

for(const group of [true,false]) test('recall removes the sole '+(group?'group':'private')+' wake and survives restart', async t=>{
  const {channel,scheduler,transport,receive,recall,prompts}=await setup(t);
  const scope=group?key:'private:20001';
  receive('701',group);
  assert.equal(scheduler.getStatus().pendingCount,1);
  recall('701',group);
  recall('701',group);
  assert.equal(channel.getUnreadCount(scope),0);
  assert.equal(scheduler.getStatus().pendingCount,0);
  assert.equal((await channel.getRecentContext(scope)).messages.length,0);
  await scheduler.flush();
  assert.deepEqual(prompts,[]);
  channel.stop();
  await channel.start();
  transport.emit('open');
  assert.equal(channel.getUnreadCount(scope),0);
  assert.equal((await channel.getHistory({key:scope})).count,0);
  await assert.rejects(channel.sendMessage({key:scope,messages:'reply',replyToMessageId:'id:701'}),/撤回/);
});

for (const [title, removed, kept] of [
  ['recalling just the latest mention preserves earlier valid triggers and rejects stale history', '702', '701'],
  ['a recall of the original merged wake falls back to the other mention', '701', '702'],
]) test(title, async t => {
  const { channel, scheduler, receive, recall, prompts } = await setup(t);
  receive('701');
  receive('702');
  recall(removed);
  assert.equal(channel.getUnreadCount(key), 1);
  await scheduler.flush();
  assert.equal(prompts.length, 1);
  assert.equal(JSON.parse(prompts[0]).messageId, 'id:' + kept);
  assert.ok(!prompts[0].includes('id:' + removed));
  const page = await channel.getHistory({ key });
  assert.equal(page.count, 1);
  const messages = page.messages as { messageId: string; text: string }[];
  assert.deepEqual(messages.map(m => m.messageId), ['id:' + kept]);
  assert.ok(messages[0].text.includes('body-' + kept));
  assert.ok(!JSON.stringify(page).includes('body-' + removed));
  assert.equal(channel.getUnreadCount(key), 0);
});

test('a recalled direct mention among ordinary messages cannot wake the conversation',async t=>{
  const {channel,scheduler,receive,recall}=await setup(t);
  receive('701',true,false);receive('702');
  recall('702');
  assert.equal(channel.getUnreadCount(key),1);
  assert.equal(scheduler.getStatus().pendingCount,0);
});

test('same-turn retry resumes confirmed bubbles, preserves intentional repeats and prechecks the whole batch',async t=>{
  const {channel,sent,failSecond}=await setup(t);
  failSecond('QQ 报告发送失败');
  const batch={key,messages:['A','B','C'],sendTurn:{}};
  await assert.rejects(channel.sendMessage({...batch,messages:['A','fake-secret-fixture']}),/敏感凭据/);
  assert.deepEqual(sent,[]);
  await assert.rejects(channel.sendMessage(batch),/已发出前 1 条/);
  assert.ok(channel.getLastAiReplyAt(key)>0);
  const result=await channel.sendMessage(batch);
  assert.deepEqual(sent,['A','B','C']);
  assert.deepEqual(result.messageIds,['901','903','904']);
  await channel.sendMessage(batch);
  assert.deepEqual(sent,['A','B','C','A','B','C']);
});

test('an unknown delivery result is not retried blindly',async t=>{
  const {channel,sent,failSecond}=await setup(t);
  failSecond('QQ 发送回执超时，投递结果未知');
  const batch={key,messages:['A','B','C'],sendTurn:{}};
  await assert.rejects(channel.sendMessage(batch),/未知/);
  await assert.rejects(channel.sendMessage(batch),/核实|核对/);
  assert.deepEqual(sent,['A']);
});

test('native listener recognizes revoke metadata from both callbacks and emits voice duration only',async ()=>{
  const events:RawQQMessage[]=[];
  const socket=Object.assign(new EventEmitter(), {
    destroy(){ socket.emit('close'); },
    write(data:string){ const {event}=JSON.parse(data); if(event) events.push(event); },
  });
  const module={exports: (receiver:object, endpoint:object)=>{}};
  const source=fs.readFileSync(new URL('../scripts/ntqq-probe/runtime.cjs',import.meta.url),'utf8');
  vm.runInNewContext(source,{module,authData:{uid:'self',uin:'10001'},setInterval,clearInterval,
    process:{getBuiltinModule:(name:string)=>name==='net'?{createConnection:()=>socket}:
      name==='readline'?{createInterface:()=>new EventEmitter()}:process.getBuiltinModule(name)}});
  type Listener={onRecvMsg(rows:object[]):Promise<void>;onMsgInfoListUpdate(rows:object[]):void};
  let listener!: Listener;
  module.exports({addKernelMsgListener(value:Listener){listener=value}}, {});
  socket.emit('connect');
  const row={chatType:2,peerUin:'10002',senderUin:'20001',msgId:'-703',elements:[{grayTipElement:{subElementType:1,revokeElement:{}}}]};
  try {
    await listener.onRecvMsg([row]);
    listener.onMsgInfoListUpdate([{...row,chatType:1,peerUin:'20001',msgId:'704',elements:[],recallTime:'1770000000'},
      {...row,msgId:'705',elements:[{textElement:{content:'撤回了一条消息'}}]}]);
    await listener.onRecvMsg([{...row,msgId:'706',elements:[{pttElement:{duration:7,filePath:'private'}}]}]);
    assert.deepEqual(events.map(e=>e.notice_type),['group_recall','friend_recall',undefined]);
    assert.deepEqual(events.map(e=>e.message_id),['-703','704','706']);
    assert.deepEqual(events[2].message,[{type:'record',data:{duration:7}}]);
  } finally { socket.destroy(); }
});

test('ordinary recalls survive restart and never cross scopes',async t=>{
  const {channel,transport,receive,recall}=await setup(t);
  receive('701',true,false); receive('702',true,false); receive('701',false);
  channel.stop(); await channel.start(); transport.emit('open');
  recall('701');
  assert.equal(channel.getUnreadCount(key),1);
  assert.equal(channel.getUnreadCount('private:20001'),1);
  assert.ok(!JSON.stringify(await channel.inspectHistoryReadonly({key})).includes('body-701'));
  receive('701',true,false);
  assert.equal(channel.getUnreadCount(key),1);
});

test('retry IDs cannot move across targets, turns or original parameters',async t=>{
  const {channel,sent,failSecond}=await setup(t);
  failSecond('QQ 报告发送失败');
  let receipts = 0;
  const batch = {key,messages:['A','B'],sendTurn:{},onFirstReceipt(){receipts++;}};
  const error = await channel.sendMessage(batch).catch(e=>String(e));
  const retryId = /retryId=([0-9a-f-]+)/.exec(String(error))?.[1];
  assert.ok(retryId);
  for(const change of [{sendTurn:{}},{key:'private:20001'},{replyToMessageId:'id:703'},{messages:['A','C']}]) {
    await assert.rejects(channel.sendMessage({...batch,retryId,...change}),/重试编号/);
  }
  assert.deepEqual(sent,['A']);
  assert.equal(receipts,1);
  await channel.sendMessage({...batch,retryId});
  assert.deepEqual(sent,['A','B']);
  assert.equal(receipts,1);
  await assert.rejects(channel.sendMessage({...batch,retryId}),/重试编号/);
});
