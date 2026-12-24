import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { audioFixture } from '../scripts/lib/audio-fixture.ts';
import { pcmToWav } from '../src/media/voice-audio.ts';

const key = 'group:50001';
const model = 'mimo-v2.6-flash';
const wav = pcmToWav(Buffer.alloc(9600,17));
const second = pcmToWav(Buffer.alloc(3200,42));
const listen = (id:string, messageId='id:77', scope=key) => ({id,name:'qq_get_message_audio',args:{key:scope,messageId}});
type Call = {id:string; name:string; args:object};
function reply(...calls:Call[]) {
  const delta = calls.length ? {tool_calls:calls.map(({id,name,args},index)=>({
    id,index,type:'function',function:{name,arguments:JSON.stringify(args)},
  }))} : {content:'结束'};
  const event = {choices:[{index:0,delta,finish_reason:calls.length?'tool_calls':'stop'}]};
  return new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
}

async function setup(t:TestContext) {
  const requests:string[] = [];
  const responses: Array<Response | ((init?:RequestInit)=>Promise<Response>)> = [];
  const f = await audioFixture({
    provider:{id:'anon',name:'anon',apiKey:'test-value',apiKeyEnv:'',baseUrl:'',systemOneUrl:'',preset:'opencode-go'},
    model,runProbe:async()=>'passed',
    fetchImpl:async (_url,init) => {
      requests.push(String(init?.body));
      const next = responses.shift();
      if (!next) throw Error('unexpected request');
      return typeof next === 'function' ? next(init) : next;
    },
  });
  t.after(f.close);
  f.put('77',wav);
  f.put('78',second);
  return {...f, requests, responses};
}

test('MiMo Chat keeps one copy per recording after intervening tools and forgets audio on restart',async t=>{
  const f = await setup(t);
  await f.input.test();
  f.responses.push(reply(listen('call_a'),{id:'call_image',name:'qq_get_message_images',args:{key,messageId:'id:78'}},
    listen('call_dup'),listen('call_b','seq:78')),reply({id:'call_status',name:'qq_status',args:{}}),reply());
  const out = await f.send();
  assert.equal(out.stopReason,'end_turn');
  assert.equal(f.requests.length,3);
  const payload = JSON.parse(f.requests[1]);
  const audio = payload.messages.at(-1);
  assert.equal(audio.role,'user');
  const blocks = audio.content.filter((b:{type:string})=>b.type==='input_audio');
  assert.deepEqual(blocks.map((b:{input_audio:unknown})=>b.input_audio),
    [wav,second].map(bytes=>({format:'wav',data:'data:audio/wav;base64,'+bytes.toString('base64')})));
  assert.match(JSON.stringify(audio),/id:77.*id:78/);
  assert.match(f.requests[1],/image_url/);
  assert.deepEqual(payload.messages.filter((m:{role:string})=>m.role==='tool').map((m:{tool_call_id:string})=>m.tool_call_id),
    ['call_a','call_image','call_dup','call_b']);
  assert.equal(f.channel.reads,2);
  assert.equal(f.nonces.length,3);
  assert.equal(new Set(f.nonces).size,3);
  assert.match(f.requests[0],/按需听取/);
  assert.match(f.requests[2],/call_status/);
  assert.doesNotMatch(f.requests[0],/input_audio|UklGR/);
  const continued = JSON.parse(f.requests[2]).messages;
  assert.equal(continued.at(-2).tool_call_id,'call_status');
  assert.equal((f.requests[2].match(/"input_audio":/g) ?? []).length,2);
  assert.deepEqual(continued.at(-1),audio);
  assert.equal(f.sent.length,0);
  assert.equal(f.input.status().last?.outcome,'已收到模型响应');
  const state = path.join(f.rootDir,'state');
  const recorded = [JSON.stringify(f.events),JSON.stringify(out),JSON.stringify(f.input.status())];
  for (const file of fs.readdirSync(state,{recursive:true,encoding:'utf8'})) {
    const full = path.join(state,file);
    if (fs.statSync(full).isFile()) recorded.push(fs.readFileSync(full,'utf8'));
  }
  assert.doesNotMatch(recorded.join(''),/UklGR|data:audio|Ptt[\\/]|input_audio/);
  for (const nonce of f.nonces) assert.ok(![...recorded,...f.requests].join('').includes(nonce));
  f.brain.stop();
  await f.brain.start();
  f.responses.push(reply());
  await f.send('下一条文字');
  assert.doesNotMatch(f.requests.at(-1)!,/input_audio|UklGR/);
  assert.equal(f.channel.reads,2);
});

test('unverified, stale, cross-scope and forged audio calls never read or upload clips',async t=>{
  const f = await setup(t);
  f.responses.push(reply(listen('unverified')),reply());
  await f.send();
  assert.match(f.requests[1],/尚未验证/);
  await f.input.test();
  f.responses.push(reply(listen('cross','id:77','group:50002')),reply());
  await f.send();
  assert.match(f.requests[3],/来源会话/);
  f.cfg.llmProviders.providers[0].apiKey = 'changed';
  f.responses.push(reply(listen('changed')),reply());
  await f.send();
  assert.equal(f.channel.reads,0);
  assert.ok(!f.requests.some(body=>body.includes('input_audio')));
  const response = await fetch('http://127.0.0.1:'+f.port+'/api/qq/media/audio',{
    method:'POST',headers:{'x-mcp-actor':'foreground','x-qq-audio':'forged'},body:JSON.stringify(listen('fake').args),
  });
  assert.equal(response.ok,false);
  assert.equal(f.channel.reads,0);
});

test('explicit re-listening gets a fresh ticket and never duplicates the clip in a request',async t=>{
  const f = await setup(t);
  await f.input.test();
  f.responses.push(reply());
  await f.send('不需要听');
  assert.equal(f.channel.reads,0);
  f.responses.push(reply(listen('first')),reply(listen('repeat')),
    reply({id:'send',name:'qq_send_message',args:{key,messages:'听到了'}}));
  await f.send();
  assert.equal(f.requests.length,4);
  assert.equal(f.requests.filter(body=>body.includes('input_audio')).length,2);
  assert.equal((f.requests[3].match(/"input_audio":/g) ?? []).length,1);
  assert.equal(f.channel.reads,2);
  assert.deepEqual(f.sent,[{key,messages:'听到了'}]);
  const replay = await fetch('http://127.0.0.1:'+f.port+'/api/qq/media/audio',{
    method:'POST',headers:{'x-mcp-actor':'foreground','x-qq-audio':f.nonces[0]},body:JSON.stringify(listen('fake').args),
  });
  assert.equal(replay.ok,false);
  assert.equal(f.channel.reads,2);
});

for (const fault of ['400','413','429','timeout','stream','partial','after-relisten']) {
  test('no automatic retry, fallback, leaked errors or duplicate sends after '+fault,async t=>{
    const f = await setup(t);
    await f.input.test();
    const secret = 'mock-private-error '+wav.toString('base64');
    const prior = fault==='after-relisten' ? 1 : 0;
    f.responses.push(reply(listen('first')));
    if (prior) f.responses.push(reply(listen('repeat')));
    if (fault==='timeout') f.responses.push(async()=>{throw new DOMException(secret,'TimeoutError');});
    else if (fault==='stream'||fault==='partial') {
      const body = fault==='partial' ? 'data: {"choices":[{"index":0,"delta":{"content":"未完成"}}]}\n\n' : '';
      f.responses.push(new Response(body,{headers:{'Content-Type':'text/event-stream'}}));
    } else {
      f.responses.push(Response.json({error:{code:fault==='400'?'input_type_unsupported':'busy',message:secret}},
        {status:prior?502:Number(fault)}));
    }
    await assert.rejects(f.send(), (err:Error)=>{
      assert.match(err.message,/原声/);
      assert.doesNotMatch(err.message,/mock-private-error|UklGR/);
      return true;
    });
    assert.equal(f.channel.reads,1+prior);
    assert.equal(f.requests.length,2+prior);
    assert.equal(f.sent.length,0);
    assert.equal(f.brain.getStatus().state,'ready');
    assert.doesNotMatch(JSON.stringify(f.events),/mock-private-error|UklGR/);
    assert.equal(f.input.status().state, fault==='400'?'unsupported':'passed');
    const last = f.events.at(-1) as { record:{toolCalls:{status:string}[]} };
    assert.deepEqual(last.record.toolCalls.map(c=>c.status),prior?['done','failed']:['failed']);
    f.responses.push(reply());
    await f.send('下一次普通文字');
    assert.doesNotMatch(f.requests.at(-1)!,/input_audio|UklGR/);
    const lastAudioReceipt = JSON.parse(f.requests.at(-1)!).messages.findLast((m:{role:string})=>m.role==='tool');
    assert.match(lastAudioReceipt?.content ?? '',/原声请求失败|原声请求中断/);
    assert.equal(f.sent.length,0);
  });
}

for (const change of ['recall','mode','connection','account','scope','model']) {
  test(change+' after media receipt prevents the pending attachment', async t=>{
    const f = await setup(t);
    await f.input.test();
    f.responses.push(reply(listen('listen')));
    f.brain.on('tool_update',({tool})=>{
      if (tool.name!=='qq_get_message_audio' || tool.status!=='done') return;
      if (change==='recall') f.channel.recalled=true;
      if (change==='connection') f.channel.connected=false;
      if (change==='account') f.channel.account='10002';
      if (change==='scope') f.channel.scope='group:50002';
      if (change==='model') f.cfg.brain.foreground.model='mimo-v2.6-pro';
      if (change==='mode') f.cfg.qq.voiceMode='local';
      f.input.configChanged();
    });
    await assert.rejects(f.send(),/失效|变化|撤回|未上传/);
    assert.equal(f.requests.length,1);
    assert.equal(f.channel.reads,1);
    assert.equal(f.sent.length,0);
    assert.equal(f.brain.getStatus().state,'ready');
  });
}

test('cancel in flight releases the turn without replay or a second request',async t=>{
  const f = await setup(t);
  await f.input.test();
  const started = Promise.withResolvers<void>();
  f.responses.push(reply(listen('listen')),async init=>{
    started.resolve();
    return new Promise((_resolve,reject)=>{
      init!.signal!.addEventListener('abort',()=>reject(new DOMException('cancel','AbortError')),{once:true});
    });
  });
  const out = f.send();
  await started.promise;
  assert.equal(await f.brain.cancelTurn(),true);
  assert.equal((await out).stopReason,'canceled');
  assert.equal(f.brain.getStatus().state,'ready');
  f.responses.push(reply());
  await f.send('文字');
  assert.equal(f.requests.length,3);
  assert.doesNotMatch(f.requests[2],/input_audio|UklGR/);
  assert.equal(f.sent.length,0);
});

test('direct mode never invokes a configured ASR, including old clients and decoder failure',async t=>{
  const f = await setup(t);
  const old = process.env.QQ_VOICE_COMMAND;
  t.after(()=>{
    if (old===undefined) delete process.env.QQ_VOICE_COMMAND;
    else process.env.QQ_VOICE_COMMAND=old;
  });
  const marker = path.join(f.rootDir,'asr-ran');
  process.env.QQ_VOICE_COMMAND = JSON.stringify([process.execPath,'-e',
    'require("fs").writeFileSync(process.argv[1],"called");console.log("asr")',marker]);
  await f.input.test();
  const legacy = await fetch('http://127.0.0.1:'+f.port+'/api/qq/media/audio',{
    method:'POST',headers:{'x-mcp-actor':'foreground'},body:JSON.stringify({...listen('x').args,qqAudio:'fake'}),
  });
  assert.equal(legacy.status,403);
  assert.equal(f.channel.reads,0);
  f.put('77',Buffer.from('#!SILK_V3\x03\x00abc'));
  f.responses.push(reply(listen('missing')),reply());
  await f.send();
  assert.match(f.requests[1],/缺少 SILK 解码器/);
  assert.equal(f.channel.reads,1);
  assert.ok(!fs.existsSync(marker));
  assert.ok(!f.requests.some(r=>r.includes('input_audio')));
});

test('the Chat parser rejects ambiguous arguments for duplicate IDs without loading audio',async t=>{
  const f = await setup(t);
  await f.input.test();
  f.responses.push(reply(listen('dup'),listen('dup','id:78')),reply());
  const out = await f.send();
  assert.equal(out.record?.toolCalls[0].status,'failed');
  assert.equal(f.channel.reads,0);
  assert.doesNotMatch(f.requests[1],/input_audio/);
});

test('near-digital silence keeps the measured peak and exact waveform through subsequent tools',async t=>{
  const f = await setup(t);
  await f.input.test();
  const silence = pcmToWav(Buffer.alloc(67200));
  silence.writeInt16LE(-3, silence.length-2);
  const quiet = Buffer.from(silence);
  quiet.writeInt16LE(4,quiet.length-2);
  f.put('77',silence);
  f.put('78',quiet);
  f.responses.push(reply(listen('silent'),listen('quiet','id:78')),reply({id:'verify',name:'qq_status',args:{}}),reply());
  await f.send();
  const data = JSON.parse(f.requests[1]).messages.at(-1).content;
  assert.match(data[0].text,/3\/32768.*接近数字静音/);
  assert.doesNotMatch(data[2].text,/静音/);
  assert.ok(data[1].input_audio.data.endsWith(silence.toString('base64')));
  assert.ok(data[3].input_audio.data.endsWith(quiet.toString('base64')));
  assert.deepEqual(JSON.parse(f.requests[2]).messages.at(-1).content,data);
  assert.doesNotMatch(JSON.stringify(f.events),/数字静音/);
});

test('a later direct upload failure does not rewrite a successful listen or replay the turn',async t=>{
  const f = await setup(t);
  await f.input.test();
  f.responses.push(reply(listen('heard')),reply({id:'check',name:'qq_status',args:{}}),
    Response.json({error:{message:'mock-private'}},{status:503}));
  await assert.rejects(f.send(),/原声请求失败/);
  assert.equal(f.requests.length,3);
  assert.equal(f.channel.reads,1);
  const last = f.events.at(-1) as {record:{toolCalls:{status:string}[]}};
  assert.deepEqual(last.record.toolCalls.map(c=>c.status),['done','done']);
  assert.doesNotMatch(JSON.stringify(f.events),/mock-private|data:audio|UklGR/);
  f.responses.push(reply());
  await f.send('文字');
  assert.doesNotMatch(f.requests[3],/input_audio|UklGR|mock-private/);
});
