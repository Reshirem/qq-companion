import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type LlmProviderConfig, type ReasoningEffort } from '../../src/config.ts';
import { QQMediaService } from '../../src/qq/media-service.ts';
import { AudioInput } from '../../src/runtime/audio-input.ts';
import { NativeApiBrain } from '../../src/runtime/drivers/native-brain.ts';
import { EvalStore } from '../../src/runtime/eval-store.ts';
import { handleMediaRoutes } from '../../src/web/media-routes.ts';

// A loopback-only stand-in for QQ. No client, account DB, role or send transport.
export async function audioFixture(opts: {
  provider:LlmProviderConfig; model:string; fetchImpl:typeof fetch;
  runProbe?: () => Promise<string>; decoderRoot?:string; effort?:ReasoningEffort;
}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'qq-audio-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.voiceMode = 'direct';
  cfg.brain.foreground = {engine:'native',providerId:opts.provider.id,model:opts.model,reasoningEffort:opts.effort ?? 'low'};
  cfg.llmProviders.providers = [opts.provider];
  const key = 'group:50001';
  const channel = { scope:key, recalled:false, account:'10001', reads:0, connected:true };
  const refs = new Map<string,string>();
  function put(id:string, data:Buffer) {
    const md5 = createHash('md5').update(data).digest('hex');
    refs.set(id,md5);
    const dir = path.join(rootDir,'Ptt','2026-12','Ori');
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,md5+'.amr'),data);
  }
  const bridge = {
    call:async()=>{throw Error('未命中合成语音');},
    read:async (_:string,{anchor}:{anchor:string})=>{
      channel.reads++;
      return [{ self_id:channel.account, message_id:anchor, group_id:'50001',
        message:[{type:'record',data:{md5:refs.get(anchor)}}] }];
    },
  };
  const qq = { mediaRoot:rootDir, getMediaBridge:()=>({...bridge,account:channel.account,closed:!channel.connected}) };
  const getAccount = () => channel.account;
  const getConfig = () => cfg;
  const input = new AudioInput({rootDir, getConfig, getAccount, runProbe:opts.runProbe});
  const service = new QQMediaService({rootDir:opts.decoderRoot ?? rootDir, marketStickers:{}, channel:{
    isRecalled:()=>channel.recalled,
    getMediaHost:()=>({getNativeQQ:()=>qq, getAccount, isAllowed:()=>true,
      resolveRef:(_:string,id:string)=>id.replace(/^(id|seq):/,'')}),
  }} as never);
  const sent:unknown[] = [];
  const events:unknown[] = [];
  const nonces:string[] = [];
  const evalStore = new EvalStore(path.join(rootDir,'state','fixture.sqlite'));
  const server = http.createServer(async (req,res)=>{
    const respond = (out:http.ServerResponse,status:number,value:unknown) => {
      out.writeHead(status,{'content-type':'application/json'});
      out.end(JSON.stringify(value));
    };
    try {
      const url = new URL(req.url!, 'http://localhost');
      const readJsonBody = async () => {
        let body = '';
        for await (const chunk of req) body += chunk;
        return JSON.parse(body);
      };
      if (url.pathname === '/api/qq/send') {
        sent.push(await readJsonBody());
        return respond(res,200,{ok:true});
      }
      if (url.pathname === '/api/qq/status') return respond(res,200,{online:true});
      if (url.pathname === '/api/qq/media/images') return respond(res,200,{images:[
        {kind:'image', index:1, data:'aW1hZ2U=', mimeType:'image/png'},
      ]});
      if (url.pathname !== '/api/qq/media/audio') return respond(res,404,{error:'模拟端没有该接口'});
      if (req.headers['x-qq-audio']) nonces.push(String(req.headers['x-qq-audio']));
      const handled = await handleMediaRoutes(req,res,url,{
        audioInput:input, getConfig, readJsonBody, sendJson:respond, mediaService:service, marketStickers:{} as never,
        scheduler:{getActiveSourceScope:()=>channel.scope,getActiveTrustTier:()=>'external'} as never,
      });
      if (!handled) respond(res,404,{error:'模拟端没有该接口'});
    } catch (e) { respond(res,400,{error:(e as Error).message}); }
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('模拟端启动失败');
  const port = address.port;
  const brain = new NativeApiBrain({
    rootDir, slot:'foreground', systemPrompt:'匿名听音测试，只使用给出的合成场景。', roleName:'测试',
    coreBytes:0,roleBytes:0,coreOverBudget:false,evalStore,fetchImpl:opts.fetchImpl,
    model:opts.model,providerId:opts.provider.id,getProvider:()=>cfg.llmProviders.providers[0],
    reasoningEffort:cfg.brain.foreground.reasoningEffort,audioInput:input,maxSteps:6,
    mcpServers:{qq:{command:process.execPath,args:[path.resolve('src/qq/mcp-server.ts')],
      env:{QQ_COMPANION_ROOT:rootDir, QQ_COMPANION_PORT:String(port)}}},
  });
  for (const name of ['tool_call','tool_update','turn_start','turn_end','text_delta','thought_delta']) {
    brain.on(name, event => events.push(event));
  }
  function close() {
    brain.stop();
    server.close();
    server.closeAllConnections();
    evalStore.close();
    fs.rmSync(rootDir,{recursive:true,force:true,maxRetries:3});
  }
  try { await brain.start(); } catch (e) { close(); throw e; }
  return { rootDir, port, cfg, key, channel, sent, events, nonces, input, brain, put, close,
    send:(prompt = '按需听语音') => brain.sendPrompt(prompt,{trigger:'qq-p1',sourceScope:key,trustTier:'external'}) };
}
