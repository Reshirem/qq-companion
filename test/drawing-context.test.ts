import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { LifeStore } from '../src/life/store.ts';
import type { BrainTurnOptions } from '../src/runtime/brain.ts';
import { AttentionScheduler } from '../src/scheduler/attention.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';
import { handleQQRoutes } from '../src/web/qq-routes.ts';
import { serializeModelData } from '../src/qq/model-view.ts';

test('a fresh QQ turn restores the same requester’s drawing chain across restart without other scopes, raw paths or private briefs',async t=>{
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'art-context-'));
  const cfg = loadConfig(rootDir);
  const db = path.join(rootDir,'state','test.sqlite');
  const scope = 'group:88888';
  let now = Date.now();
  let store = new LifeStore(db,{now:()=>now});
  function record(requestText:string,previousId?:number,account='10001',source=scope,requesterId='20002'){
    const row = store.createDelegateTask({title:'sketch',prompt:'private prompt',engine:'agy',model:'image-generator',
      cwd:'.',sourceScope:source,replyTarget:source,notifyTargetKey:source,trustOrigin:'external',
      drawing:{account,requesterId,requestMessageId:'id:'+now++,requestText,previousId,
        referencePaths:['https://images.example/secret.jpg'],outputPath:'C:/private/path/art.png',deliveryStatus:'sent'}});
    store.finishDelegateTask(row.id,{status:'completed'});
    return row.id;
  }
  const first = record('最早说按官方形象画');
  const second = record('换成少女版',first);
  let last=second;
  for (const change of ['换背景','画成水彩','保留配饰','耳朵旁边的头发短点']) last=record(change,last);
  const third = record('补上红围巾'+'啊'.repeat(3000),last);
  record('换号内容',undefined,'10002');
  record('其他群内容',undefined,'10001','group:99999');
  record('私聊细节',undefined,'10001','private:20002');
  record('别人约的图',undefined,'10001',scope,'30003');
  for(let i=0;i<16;i++) store.createDelegateTask({title:'other',prompt:'other',engine:'native',model:'example',cwd:'.'});
  store.close();
  store = new LifeStore(db,{now:()=>now});
  const snapshot = Promise.withResolvers<{prompt:string; text:string}>();
  const channel = Object.assign(new EventEmitter(),{
    markDelivered(){},getLastAiReplyAt:()=>0,getUnreadCount:()=>1,getStatus:()=>({account:'10001',connected:true}),
    async prepareHistory(){return {payload:{count:1,messages:[{userId:'20002',messageId:'id:701',text:'再改一下',new:true}]},confirm(){},close(){}};},
  });
  const runtime = Object.assign(new EventEmitter(),{
    getStatus:()=>({state:'ready' as const,roleName:'匿名'}),
    async sendPrompt(prompt:string,opts:BrainTurnOptions={}) {
      try {
        const page=await opts.prepareQQ!();
        snapshot.resolve({prompt,text:page.text});
        page.close?.();
      } catch (e) {snapshot.reject(e);}
      return {};
    },
  });
  const scheduler = new AttentionScheduler({getConfig:()=>cfg,channel:channel as never,runtime,lifeStore:store,
    decisionGate:new DecisionGate({getConfig:()=>cfg}),p1MergeMs:1,now:()=>now});
  t.after(()=>{scheduler.stop();store.close();fs.rmSync(rootDir,{recursive:true,force:true});});
  scheduler.start();
  channel.emit('incoming',{key:scope,kind:'group',peerId:'88888',seq:1,time:now,userId:'20002',messageId:'701',
    text:'再改一下',directWakeReason:'atMention',senderName:'匿名',mediaKinds:[],unreadCount:1});
  const {prompt,text} = await snapshot.promise;
  assert.doesNotMatch(prompt,/官方形象|少女版|红围巾/);
  assert.match(text,/官方形象/);
  assert.match(text,/耳朵旁边/);
  assert.match(text,/红围巾/);
  assert.doesNotMatch(text,/换号内容|其他群内容|私聊细节|别人约的图|private|secret/);
  const context = JSON.parse(text).recentDrawings;
  assert.equal(context.at(-1).id,third);
  assert.ok(Buffer.byteLength(JSON.stringify(context)) < 1800);
  now += 3*86400_000;
  assert.deepEqual(store.recentDrawings(scope,'10001','20002','external'),[]);
});

test('drawing hints fit the remaining history budget without cutting a message or its pagination anchor',async t=>{
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'art-page-'));
  const cfg=loadConfig(rootDir);
  const scope='group:88888';
  const store=new LifeStore(':memory:');
  for(let i=1;i<=4;i++)store.createDelegateTask({title:'sketch',prompt:'portrait',engine:'agy',model:'image-generator',
    cwd:'.',sourceScope:scope,replyTarget:scope,notifyTargetKey:scope,trustOrigin:'external',
    drawing:{account:'10001',requesterId:'20002',requestMessageId:'id:'+i,requestText:'水彩'.repeat(46),
      referencePaths:[],deliveryStatus:'pending'}});
  const page=(length:number)=>({count:4,nextAnchorMessageId:'id:219',messages:Array.from({length:4},(_,i)=>({
    userId:'20002',messageId:'id:'+(220+i),text:'a'.repeat(length)+'尾',new:true,
  }))});
  const channel=Object.assign(new EventEmitter(),{
    markDelivered(){},getLastAiReplyAt:()=>0,getUnreadCount:()=>1,getStatus:()=>({account:'10001',connected:true}),
    async prepareHistory(){return {payload:page(3300),confirm(){},close(){}};},
    async getHistory(){return page(6860);},
  });
  const pages:string[]=[];
  const runtime=Object.assign(new EventEmitter(),{
    getStatus:()=>({state:'ready' as const,roleName:'匿名'}),
    async sendPrompt(_:string,opts:BrainTurnOptions={}) {
      if(!pages.length) {
        const current=await opts.prepareQQ!();
        pages.push(current.text);
        current.close?.();
      } else {
        await handleQQRoutes({method:'GET',headers:{'x-mcp-actor':'foreground'}} as never,{} as never,
          new URL('http://localhost/api/qq/history?key='+scope+'&count=4'),{
            rootDir,getConfig:()=>cfg,setConfig(){},scheduler,qqChannel:channel as never,readJsonBody:async()=>({}),
            sendJson:(_,status,body)=>{assert.equal(status,200);pages.push(serializeModelData(body));},
          });
      }
      return { stopReason:'end_turn' };
    },
  });
  const scheduler=new AttentionScheduler({getConfig:()=>cfg,channel:channel as never,runtime,lifeStore:store,
    decisionGate:new DecisionGate({getConfig:()=>cfg}),p1MergeMs:5000});
  t.after(()=>{scheduler.stop();store.close();fs.rmSync(rootDir,{recursive:true,force:true});});
  scheduler.start();
  for(const seq of [1,2]){
    channel.emit('incoming',{key:scope,kind:'group',peerId:'88888',seq,time:Date.now(),userId:'20002',messageId:String(222+seq),
      text:'再改',directWakeReason:'atMention',senderName:'匿名',mediaKinds:[],unreadCount:1});
    assert.equal(await scheduler.flush(),true);
  }
  assert.equal(pages.length,2);
  for (const [i,text] of pages.entries()) {
    const data=JSON.parse(text);
    assert.equal(data.nextAnchorMessageId,'id:219');
    assert.equal(data.messages.length,4);
    assert.ok(data.messages.every((m:{text:string})=>m.text.length===(i?6861:3301)&&m.text.endsWith('尾')));
    assert.equal(data.recentDrawings.at(-1).id,4);
    assert.ok(i ? text.length<=28_000 : Buffer.byteLength(text)<=14_000, String([text.length,Buffer.byteLength(text)]));
  }
});
