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
