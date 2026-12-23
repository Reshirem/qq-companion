import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { BackgroundResources } from '../src/life/resources.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { LifeStore } from '../src/life/store.ts';
import { generateAgyImage } from '../src/media/agy-image.ts';
import { QQChannel, type QQTransportLike } from '../src/qq/channel.ts';
import { QQMediaService } from '../src/qq/media-service.ts';
import type { QQSegment } from '../src/qq/model-view.ts';
import type { BrainTurnOptions } from '../src/runtime/brain.ts';
import { connectMcpServer, type McpClientHandle } from '../src/runtime/mcp-client.ts';
import { AttentionScheduler } from '../src/scheduler/attention.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';
import { createWebServer, type WebServerDeps } from '../src/web/server.ts';

const key = 'group:12345';
const request = {message_id:'923456789012345678', group_id:'12345', user_id:'23456', self_id:'10001',
  message:[{type:'at',data:{qq:'10001'}},{type:'text',data:{text:'请画一只水獭'}}]};

test('a slow QQ drawing allows progress checks and other chats before one delivery to its original group', {timeout:20_000}, async t=>{
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'qqc-drawing-flow-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.enabled = true;
  cfg.qq.allow.groups = ['12345','34567'];
  cfg.qq.sendDelayPerCharMs = 0;
  const token = randomUUID();
  const store = new LifeStore(path.join(rootDir,'state','test.sqlite'));
  fs.writeFileSync(path.join(rootDir,'state','console-token'),token);
  const log:string[]=[];
  const sends: {peerId:string;segments:QQSegment[]}[] = [];
  const transport = Object.assign(new EventEmitter(), {
    account:'10001', health:{connected:true,readerReady:true},
    async connect(){}, close(){}, async getGroupList(){return [];},async getFriendList(){return [];},
    async getHistory(){return [
      {...request, user_id:'34567', message_id:'887766', message:[{type:'text', data:{text:'路过'}}]},
      request,
    ];},
    async sendMessage(item:typeof sends[number]) {
      sends.push(item);
      log.push(item.segments.at(-1)?.type === 'image' ? 'send' : item.peerId === '34567' ? 'other chat' : 'ack');
      return {message_id:String(9000+sends.length)};
    },
  });
  const channel = new QQChannel({rootDir,getConfig:()=>cfg,getSecrets:()=>[token],transport:transport as unknown as QQTransportLike});
  const mediaService = new QQMediaService({channel,marketStickers:{} as never,rootDir});
  const done = Promise.withResolvers<void>();
  const finishDrawing = Promise.withResolvers<void>();
  let drawingId: number | undefined;
  const clients:McpClientHandle[] = [];
  async function invoke(name:string,args:Record<string,unknown>) {
    const client = clients.find(c=>c.tools.some(tool=>tool.name===name));
    assert.ok(client,name);
    const result = await client.callTool(name,args);
    const block = result.content[0];
    assert.ok(!result.isError && block.type==='text', JSON.stringify(result).slice(0,500));
    return JSON.parse(block.text);
  }
  const sample = path.join(rootDir,'sample');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(sample,bytes);
  const runtime = Object.assign(new EventEmitter(),{
    getStatus:()=>({state:'ready' as const,roleName:'测试'}),
    async sendPrompt(text:string,opts:BrainTurnOptions={}) {
      try {
        assert.equal(opts.trustTier,'external');
        if (opts.sourceScope === 'group:34567') {
          assert.equal(opts.trigger,'qq-p1');
          assert.equal(store.getDelegateTask(drawingId!)?.status,'running');
          const recalled = await invoke('qq_get_conversation_history',{key,includeSeen:true});
          assert.equal(recalled.recentDrawings,undefined);
          await invoke('qq_send_message',{key:opts.sourceScope,messages:'在呀'});
          finishDrawing.resolve();
          return {};
        }
        assert.equal(opts.sourceScope,key);
        if (opts.trigger !== 'delegate') {
          if (drawingId) {
            const current = await invoke('qq_get_conversation_history',{key,includeSeen:true});
            assert.equal(current.recentDrawings?.[0]?.id,drawingId);
            const repeated = await invoke('qq_get_conversation_history',{key,includeSeen:true});
            assert.equal(repeated.recentDrawings,undefined);
            const progress = await invoke('self_delegate_list',{id:drawingId,waitSec:60});
            assert.equal(progress.items[0].status,'running');
            log.push('progress');
            transport.emit('group',{...request,group_id:'34567',message_id:'131313',
              message:[request.message[0],{type:'text',data:{text:'在吗'}}]});
            return {};
          }
          const history = await opts.prepareQQ!();
          assert.match(history.text,/水獭/);
          history.confirm();
          history.close?.();
          const receipt = await invoke('self_draw',{prompt:'otter',ack:'让我画一张'});
          assert.equal(receipt.sentAck,true);
          assert.equal(receipt.replyTarget,key);
          assert.equal(receipt.status,'running');
          assert.equal(sends.length,1);
          drawingId = receipt.id;
          log.push('chat returned');
          transport.emit('group',{...request,message_id:'121212',
            message:[request.message[0],{type:'text',data:{text:'画好了吗'}}]});
        } else {
          const event = JSON.parse(text);
          assert.equal(event.event,'delegate.result');
          assert.equal(event.status,'completed',event.result);
          assert.equal(event.drawing.requestMessageId,'id:'+request.message_id);
          assert.equal(event.drawing.requesterId,request.user_id);
          assert.match(event.drawing.requestText,/水獭/);
          assert.equal(event.drawing.referenceCount,0);
          const file = event.drawing.outputPath;
          const task = (await invoke('self_delegate_list',{id:event.id})).items[0];
          assert.equal(task.drawing.outputPath,file);
          assert.equal(task.drawing.prompt,'otter');
          assert.match(task.drawing.requestText,/水獭/);
          assert.deepEqual(task.drawing.referencePaths,[]);
          assert.equal(sends.length,2);
          const preview = await clients[1].callTool('qq_view_local_image',{path:file});
          assert.ok(preview.content.some(b=>b.type==='image'));
          log.push('view');
          assert.equal(sends.length,2);
          const receipt = await invoke('qq_send_image',{key,path:file});
          assert.equal(receipt.messageId,'9003');
          const again = await invoke('qq_send_image',{key,path:file});
          assert.equal(again.reused,true);
          done.resolve();
        }
      } catch (err) {done.reject(err);}
      return {};
    },
  });
  const scheduler = new AttentionScheduler({getConfig:()=>cfg,channel,runtime,lifeStore:store,
    onDrawingChange:()=>runner.drawingChanged(),
    decisionGate:new DecisionGate({getConfig:()=>cfg}),p1MergeMs:1});
  const runner = new LifeRunner({rootDir,getConfig:()=>cfg,lifeStore:store,resources:new BackgroundResources(()=>1),
    brainManager:{} as never,getMcpSnapshot:()=>({mcpServers:{},skills:[],trustedExtensionIds:[]}),
    onDelegateFinished: task=>scheduler.enqueueDelegateCompletion(task),
    generateImage: async opts=>{
      log.push('generate');
      await finishDrawing.promise;
      const artifactsRoot=path.join(rootDir,'mock-brain');
      const session=randomUUID(), sub=randomUUID();
      return generateAgyImage(opts,{artifactsRoot,spawnCli:(_cli,args,cwd)=>{
        assert.match(args.join(' '),/otter/);
        const target=path.join(artifactsRoot,sub,'art.png');
        return spawn(process.execPath,['-e',[
          'const fs=require("node:fs");const log=x=>console.log(JSON.stringify(x));',
          'const {session,sub,target,sample}='+JSON.stringify({session,sub,target,sample})+';',
          'log({event:"init",conversation_id:session});',
          'log({event:"step_update",step_update:{conversation_id:session,step_type:"subagent",state:"DONE",subagent_info:{subagents:[{type_name:"image-generator",conversation_id:sub}]}}});',
          'fs.mkdirSync(require("node:path").dirname(target),{recursive:true});fs.writeFileSync(target,fs.readFileSync(sample));',
          'log({event:"result",result:{conversation_id:session,status:"SUCCESS",response:target}});',
        ].join('\n')],{cwd,windowsHide:true,detached:process.platform!=='win32'});
      }});
    },
  });
  const server = createWebServer({rootDir,consoleToken:token,getConfig:()=>cfg,lifeStore:store,lifeRunner:runner,
    scheduler,runtime,qqChannel:channel,marketStickers:{},mediaService,evolutionRunner:new EventEmitter()} as unknown as WebServerDeps);
  t.after(async()=>{
    scheduler.stop();
    runner.stop();
    for(const c of clients)c.close();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    channel.stop();
    store.close();
    fs.rmSync(rootDir,{recursive:true,force:true});
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  assert.ok(address && typeof address==='object');
  for(const kind of ['life','qq']){
    const client=await connectMcpServer(kind,{command:process.execPath,
      args:[path.resolve(import.meta.dirname,'..','src',kind,'mcp-server.ts')],
      env:{QQ_COMPANION_ROOT:rootDir,QQ_COMPANION_PORT:String(address.port),QQ_COMPANION_TOKEN:token,
        LIFE_MCP_ACTOR:'foreground',LIFE_ORIGIN:'foreground',LIFE_TASK_ID:''}});
    assert.ok(client);
    clients.push(client);
  }
  scheduler.start();
  await channel.start();
  transport.emit('open');
  transport.emit('group',request);
  await done.promise;
  assert.deepEqual(sends.map(s=>s.peerId),['12345','34567','12345']);
  assert.deepEqual(sends[2].segments[0],{type:'reply',data:{id:request.message_id}});
  assert.equal(sends[2].segments[1].data?.file,'base64://'+bytes.toString('base64'));
  assert.deepEqual(log,['ack','generate','chat returned','progress','other chat','view','send']);
  assert.equal(store.getDelegateTask(1)?.drawing?.deliveryStatus,'sent');
  assert.deepEqual(store.drawingReports(),[]);
  const revision=runner.getStatus().drawingRevision;
  transport.emit('notice:group_recall',{group_id:request.group_id,message_id:request.message_id,
    post_type:'notice',notice_type:'group_recall'});
  assert.equal(store.getDelegateTask(1)?.drawing?.requestRecalled,true);
  assert.ok(runner.getStatus().drawingRevision>revision);
  assert.equal(sends.length,3);
});
