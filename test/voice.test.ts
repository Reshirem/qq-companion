import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { connectMcpServer } from '../src/runtime/mcp-client.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extractSegmentsSummary } from '../src/qq/model-view.ts';
import { QQMediaService } from '../src/qq/media-service.ts';
import { handleMediaRoutes } from '../src/web/media-routes.ts';

test('voice stays a placeholder until exact message is requested with local transcription configured', async t => {
  assert.equal(extractSegmentsSummary([{type:'record',data:{duration:7}}]).text,'[语音 7秒]');
  assert.deepEqual(extractSegmentsSummary([{type:'voice'}]).mediaKinds,['voice']);
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'voice-'));
  const env = process.env.QQ_VOICE_COMMAND;
  t.after(() => {
    if (env === undefined) delete process.env.QQ_VOICE_COMMAND;
    else process.env.QQ_VOICE_COMMAND = env;
    fs.rmSync(root,{recursive:true,force:true});
  });
  delete process.env.QQ_VOICE_COMMAND;
  const file = path.join(root,'Ptt','2026-01','a.amr');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const bytes = Buffer.from('#!AMR\nexample');
  fs.writeFileSync(file, bytes);
  const md5 = createHash('md5').update(bytes).digest('hex');
  let calls = 0;
  const bridge = {
    account:'12345', closed:false, resolvePeer:async () => ({peerUid:'12346',chatType:2}),
    call:async (action:string, params:unknown) => {
      calls++;
      assert.equal(action,'local_voice');
      assert.deepEqual(params,{peer:{peerUid:'12346',chatType:2},messageId:'77'});
      return {file,md5};
    },
  };
  const native = { mediaRoot:root, getMediaBridge:()=>bridge };
  const service = new QQMediaService({channel:{getMediaHost:()=>({
    getNativeQQ:()=>native,isAllowed:()=>true,resolveRef:()=> '77',
  })},marketStickers:{}} as never);
  const request = {key:'group:12346',messageId:'id:77'};
  await assert.rejects(service.getMessageAudio(request),/QQ_VOICE_COMMAND/);
  assert.equal(calls,0);
  process.env.QQ_VOICE_COMMAND = JSON.stringify([process.execPath,'-e',
    "if(require('fs').readFileSync(0).toString().endsWith('example'))console.log('匿名转写')"]);
  let status;
  await handleMediaRoutes({method:'POST',headers:{'x-mcp-actor':'foreground'}} as never,{} as never,
    new URL('http://localhost/api/qq/media/audio'),{
      mediaService:service,marketStickers:{},readJsonBody:async()=>request,
      scheduler:{getActiveTrustTier:()=> 'external',getActiveSourceScope:()=> 'private:12346'},
      sendJson:(_:unknown,s:number)=>{status=s;},
    } as never);
  assert.equal(status,403);
  assert.equal(calls,0);
  const server = http.createServer(async (req, res) => {
    try {
      const handled = await handleMediaRoutes(req, res, new URL(req.url!, 'http://localhost'), {
        mediaService: service, marketStickers: {} as never, getConfig: () => { throw Error('unexpected config'); },
        scheduler: { getActiveTrustTier: () => 'external', getActiveSourceScope: () => request.key } as never,
        readJsonBody: async input => {
          let text = '';
          for await (const chunk of input) text += chunk;
          return JSON.parse(text);
        },
        sendJson: (response, code, body) => { response.writeHead(code); response.end(JSON.stringify(body)); },
      });
      if (!handled) res.writeHead(404).end();
    } catch (error) { res.writeHead(400).end(JSON.stringify({error:String(error)})); }
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const client = await connectMcpServer('qq', {
    command:process.execPath, args:[path.resolve('src/qq/mcp-server.ts')],
    env:{QQ_COMPANION_ROOT:root, QQ_COMPANION_PORT:String(address.port)},
  });
  assert.ok(client);
  t.after(() => client.close());
  const listen = (key:string) => client.callTool('qq_get_message_audio',{...request,key});
  assert.ok((await listen('private:12346')).isError);
  assert.equal(calls,0);
  const heard = await listen(request.key);
  assert.ok(!heard.isError,JSON.stringify(heard.content));
  assert.match(JSON.stringify(heard.content),/匿名转写/);
  assert.doesNotMatch(JSON.stringify(heard.content),/a\.amr|example|Ptt/);
  assert.equal(calls,1);
  fs.writeFileSync(file,'#!AMR\nchanged');
  await assert.rejects(service.getMessageAudio(request),/校验/);
});

test('voice segments favor pauses and preserve continuous speech across boundaries', async () => {
  const { speechRanges, joinTranscript } = await import('../src/qq/speech.ts');
  const samples = new Float32Array(16000*25).fill(.25);
  samples.fill(0, 16000*8, 16000*9);
  const ranges = speechRanges(samples);
  assert.ok(ranges[0].end >= 8*16000 && ranges[0].end <= 9*16000);
  assert.equal(ranges[0].start,0);
  assert.equal(ranges.at(-1)?.end,samples.length);
  assert.ok(ranges.every(r => r.end-r.start <= 160000));
  assert.equal(joinTranscript('明天去图书馆','去图书馆看书',true),'明天去图书馆看书');
  assert.equal(joinTranscript('我知道','我知道',false),'我知道 我知道');
});

test('database voice cache resolves only matching names and bytes', async t => {
  const { cachedVoice } = await import('../src/qq/voice.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'qq-ptt-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const bytes = Buffer.from('\x02#!SILK_V3sample');
  const digest = createHash('md5').update(bytes).digest('hex');
  const folder = path.join(root,'Ptt','2026-12','Ori');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,digest+'.amr'),bytes);
  assert.deepEqual(await cachedVoice(root,{md5:digest,name:digest+'.amr'}),bytes);
  assert.equal(await cachedVoice(root,{md5:'0'.repeat(32),name:digest+'.amr'}),null);
});

test('exact history lookup uses verified voice cache before live message lookup',async t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'voice-db-'));
  const prior = process.env.QQ_VOICE_COMMAND;
  t.after(()=>{
    if (prior == null) delete process.env.QQ_VOICE_COMMAND;
    else process.env.QQ_VOICE_COMMAND = prior;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const payload=Buffer.from('\x02#!SILK_V3sample');
  const md5=createHash('md5').update(payload).digest('hex');
  const folder=path.join(root,'Ptt','2026-12','Ori');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,md5+'.amr'),payload);
  let rowId='234';
  const bridge={
    read:async (method:string,args:unknown)=>{
      assert.equal(method,'history');
      assert.deepEqual(args,{kind:'group',peer:'50001',anchor:'234',count:1,older:true});
      return [{message_id:rowId,message:[{type:'voice',data:{md5}}]}];
    },
    resolvePeer:async()=>{throw Error('no exact match');},
    call:async()=>{throw Error('unexpected live call');},
  };
  const native={mediaRoot:root,getMediaBridge:()=>bridge};
  const service=new QQMediaService({rootDir:root,marketStickers:{},channel:{
    getMediaHost:()=>({resolveRef:()=> '234',isAllowed:()=>true,getNativeQQ:()=>native}),
  }} as never);
  delete process.env.QQ_VOICE_COMMAND;
  assert.equal(service.voiceStatus().ready,false);
  process.env.QQ_VOICE_COMMAND=JSON.stringify([process.execPath,'-e',"console.log(require('fs').readFileSync(0).length)"]);
  assert.equal(service.voiceStatus().ready,true);
  const args={key:'group:50001',messageId:'id:234'};
  assert.equal((await service.getMessageAudio(args)).transcript,String(payload.length));
  rowId='235';
  await assert.rejects(service.getMessageAudio(args),/no exact match/);
  bridge.read=async()=>{throw Error('history unavailable');};
  await assert.rejects(service.getMessageAudio(args),/no exact match/);
});
