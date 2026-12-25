import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { audioFixture } from '../scripts/lib/audio-fixture.ts';
import { pcmToWav } from '../src/media/voice-audio.ts';
import { NonRetryableTurnError } from '../src/runtime/brain.ts';

const key = 'group:50001';
const wav = pcmToWav(Buffer.alloc(4000, 7));
const listen = (id='call_a',scope=key) => ({id,name:'qq_get_message_audio',args:{key:scope,messageId:'id:77'}});
type Call = {id:string;name:string;args:object};
function reply(chat:boolean, ...calls:Call[]) {
  const tools=calls.map(({name,args})=>({name,arguments:JSON.stringify(args)}));
  const delta=calls.length ? {tool_calls:calls.map(({id},index)=>({
    id,index,type:'function',function:tools[index],
  }))} : {content:'完成'};
  const items=calls.length ? calls.map(({id},i)=>({type:'function_call',id:'fc_'+id,call_id:id,...tools[i]})) :
    [{type:'message',id:'msg_test',role:'assistant',content:[{type:'output_text',text:'完成'}]}];
  const events=chat ? [{choices:[{index:0,delta,finish_reason:calls.length?'tool_calls':'stop'}]}] :
    [...items.map((item,output_index)=>({type:'response.output_item.done',output_index,item})),
      {type:'response.completed',response:{status:'completed',output:items}}];
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}

async function setup(t:TestContext,{chat=false,taskId=0,model=chat?'mimo-v2.6-flash':'gpt-6.3-astra',mode='auto',withSystem=false}:
  {chat?:boolean;taskId?:number;model?:string;mode?:'auto'|'direct'|'local';withSystem?:boolean}={}) {
  const requests:string[]=[];
  const responses: Array<Response | ((init?:RequestInit)=>Promise<Response>)> = [];
  const fixture=await audioFixture({mode,model,taskId,withSystem,provider:{
    id:'anon',name:'anon',apiKey:'sample',apiKeyEnv:'',baseUrl:'https://mock.invalid/v1',systemOneUrl:'',
    preset:'custom',wireApi:chat?'openai-completions':'openai-responses',
  }, runProbe:async()=>'passed', fetchImpl:async(_url,init)=>{
    requests.push(String(init?.body));
    const next=responses.shift();
    if (!next) throw Error('unexpected request');
    return typeof next==='function'?next(init):next;
  }});
  const before=process.env.QQ_VOICE_COMMAND;
  const marker=path.join(fixture.rootDir,'asr-count');
  process.env.QQ_VOICE_COMMAND=JSON.stringify([process.execPath,'-e',
    'const fs=require("node:fs"); fs.readFileSync(0); fs.appendFileSync(process.argv[1],"1"); console.log("匿名转写")',marker]);
  t.after(()=>{
    fixture.close();
    if (before===undefined) delete process.env.QQ_VOICE_COMMAND;
    else process.env.QQ_VOICE_COMMAND=before;
  });
  fixture.put('77',wav);
  return {...fixture,requests,responses,reply:(...calls:Call[])=>reply(chat,...calls),
    count:()=>fs.existsSync(marker)?fs.readFileSync(marker,'utf8').length:0};
}

const inspect = (taskId=0,id='call_check') => ({id,name:taskId?'sys_introspect':'qq_status',args:{}});
function attachments(body:string) {
  return JSON.parse(body).input.flatMap((row:{content?:{type:string;audio_url?:string}[]})=>
    Array.isArray(row.content) ? row.content.filter(p=>p.type==='input_audio').map(p=>p.audio_url) : []);
}
const audioUrl = (bytes:Buffer) => 'data:audio/wav;base64,'+bytes.toString('base64');
const transcribe = (id:string,messageId='id:77',scope=key) =>
  ({...listen(id),args:{key:scope,messageId,transcribe:true}});
function audioTool(body:string) {
  const parsed=JSON.parse(body);
  const tools=[...(parsed.tools ?? []),...(parsed.input ?? []).flatMap((row:{tools?:unknown[]})=>row.tools ?? [])];
  return tools.map(t=>t.function ?? t).findLast(t=>t.name==='qq_get_message_audio');
}

for (const {chat,taskId} of [{chat:false,taskId:0},{chat:true,taskId:0},{chat:false,taskId:51}]) {
  test('收到原声后才显示同一工具的补查选项，按原消息取转写 · '+(taskId?'委派':chat?'Chat':'Responses'),async t=>{
    const f=await setup(t,{chat,taskId});
    f.responses.push(f.reply({...listen(),args:{key,messageId:'seq:77'}}),f.reply(inspect(taskId)),
      f.reply(transcribe('asr')),f.reply(),f.reply());
    const result=await f.send();
    assert.deepEqual(result.record?.toolCalls.map(c=>c.status),['done','done','done']);
    assert.equal(f.count(),1);
    assert.equal(f.channel.reads,1);
    assert.equal(new Set(f.nonces).size,2);
    assert.equal(audioTool(f.requests[0]).parameters.properties.transcribe,undefined);
    assert.doesNotMatch(audioTool(f.requests[0]).description,/转写|transcribe/);
    for (const request of f.requests.slice(1,3)) {
      assert.ok(audioTool(request).parameters.properties.transcribe);
      assert.match(request,/qq_get_message_audio.{0,48}transcribe=true/);
      assert.match(request,/input_audio/);
      assert.doesNotMatch(request,/匿名转写/);
    }
    assert.match(f.requests[3],/本机补充转写.*匿名转写/);
    assert.match(f.requests[3],/input_audio/);
    assert.equal(audioTool(f.requests[3]).parameters.properties.transcribe,undefined);
    assert.doesNotMatch(f.requests[3],/transcribe=true/);
    assert.match(f.input.status().last?.outcome??'',/原声.*补充转写/);
    await f.send('下一轮');
    assert.equal(audioTool(f.requests[4]).parameters.properties.transcribe,undefined);
    assert.doesNotMatch(f.requests[4]+JSON.stringify(f.events),/data:audio|UklGR|transcribe=true/);
  });
}

test('补查只使用本轮已听到的录音，不能跳过原声读取其他消息或场合',async t=>{
  const f=await setup(t);
  f.put('78',wav);
  f.responses.push(f.reply(listen()),f.reply(transcribe('new','id:78'),transcribe('other','id:77','group:59999')),f.reply());
  const out=await f.send();
  assert.deepEqual(out.record?.toolCalls.map(c=>c.status),['done','failed','failed']);
  assert.match(f.requests[2],/先.*qq_get_message_audio/);
  assert.match(f.requests[2],/来源会话/);
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),0);
  assert.deepEqual(attachments(f.requests[2]),[audioUrl(wav)]);
});

test('补查遇到临时直传故障，已取得的转写可复用，后续步骤不再自动上传',async t=>{
  const f=await setup(t);
  f.responses.push(f.reply(listen()),f.reply(transcribe('asr')),Response.json({error:{code:'busy'}},{status:503}),
    f.reply(inspect()),f.reply());
  assert.equal((await f.send()).stopReason,'end_turn');
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),1);
  assert.match(f.requests[2],/匿名转写/);
  for (const request of f.requests.slice(3)) {
    assert.match(request,/本机转写.*匿名转写/);
    assert.doesNotMatch(request,/input_audio|UklGR|持续附带原声|本机补充转写/);
    assert.equal(audioTool(request).parameters.properties.transcribe,undefined);
  }
});

test('补查失败时仍可听原声，不泄露本机错误，也不会自动重试转写',async t=>{
  const f=await setup(t);
  process.env.QQ_VOICE_COMMAND=JSON.stringify([process.execPath,'-e',
    'require("node:fs").appendFileSync(process.argv[1],"1"); console.error("mock-private"); process.exit(1)',
    path.join(f.rootDir,'asr-count')]);
  f.responses.push(f.reply(listen()),f.reply(transcribe('asr')),f.reply(inspect()),f.reply());
  const out=await f.send();
  assert.deepEqual(out.record?.toolCalls.map(c=>c.status),['done','failed','done']);
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),1);
  for (const request of f.requests.slice(2)) {
    assert.deepEqual(attachments(request),[audioUrl(wav)]);
    assert.match(request,/补充转写失败.*原声仍/);
    assert.doesNotMatch(request,/mock-private|transcribe=true/);
    assert.equal(audioTool(request).parameters.properties.transcribe,undefined);
  }
  assert.match(f.input.status().last?.outcome??'',/原声.*补充转写失败/);
});

test('补查多条原声只识别选中的那条，重查沿用已有文字',async t=>{
  const f=await setup(t);
  const other=pcmToWav(Buffer.alloc(6000,26));
  f.put('78',other);
  f.responses.push(f.reply(listen(),{...listen('second'),args:{key,messageId:'id:78'}}),
    f.reply(transcribe('check','id:78')),f.reply(transcribe('repeat','id:78')),f.reply());
  const out=await f.send();
  assert.deepEqual(out.record?.toolCalls.map(c=>c.status),['done','done','done','done']);
  assert.equal(f.channel.reads,2);
  assert.equal(f.count(),1);
  for (const request of f.requests.slice(2)) {
    assert.deepEqual(attachments(request),[audioUrl(wav),audioUrl(other)]);
    const [first,,second]=JSON.parse(request).input.at(-1).content;
    assert.ok(audioTool(request).parameters.properties.transcribe);
    assert.match(first.text,/id:77.*transcribe=true/);
    assert.doesNotMatch(second.text,/transcribe=true/);
  }
});

test('补查不能跨回合沿用，重新听取时能按提示恢复',async t=>{
  const f=await setup(t);
  f.responses.push(f.reply(listen()),f.reply(transcribe('asr')),f.reply());
  await f.send();
  f.responses.push(f.reply(transcribe('stale')),f.reply(listen('listen_again')),f.reply());
  const out=await f.send('再听同一条');
  assert.deepEqual(out.record?.toolCalls.map(c=>c.status),['failed','done']);
  assert.equal(f.channel.reads,2);
  assert.equal(f.count(),1);
  assert.match(f.requests[4],/先.*qq_get_message_audio/);
  assert.doesNotMatch(f.requests[3]+f.requests[4],/input_audio|transcribe=true/);
  assert.match(f.requests[5],/transcribe=true/);
  assert.deepEqual(attachments(f.requests[5]),[audioUrl(wav)]);
});

test('仅原声模式不会显示或执行补查，主动补查失败也不重跑工具',async t=>{
  const f=await setup(t,{mode:'direct'});
  await f.input.test();
  f.responses.push(f.reply(listen()),f.reply(transcribe('asr')),f.reply());
  const out=await f.send();
  assert.equal(audioTool(f.requests[1]).parameters.properties.transcribe,undefined);
  assert.doesNotMatch(f.requests[1],/transcribe=true/);
  assert.equal(out.record?.toolCalls.at(-1)?.status,'failed');
  assert.equal(f.count(),0);
  assert.equal(f.channel.reads,1);
});

test('补查时语音已撤回，拒绝转写和继续上传',async t=>{
  const f=await setup(t);
  f.responses.push(f.reply(listen()),f.reply(transcribe('asr')),f.reply());
  f.brain.on('tool_call',({tool})=>{
    if (tool.id.startsWith('asr')) f.channel.recalled=true;
  });
  await assert.rejects(f.send(),NonRetryableTurnError);
  assert.equal(f.count(),0);
  assert.equal(f.requests.length,2);
  assert.equal(f.channel.reads,1);
});

for (const taskId of [0,42]) test('Responses 听音后查状态仍有原声，下一轮可按原消息重听 · '+(taskId?'委派':'前台'),async t=>{
  const f=await setup(t,{taskId,withSystem:true});
  f.responses.push(f.reply(listen()),f.reply({id:'call_check',name:'sys_introspect',args:{}}),
    f.reply(),f.reply(listen('again')),f.reply());
  const out=await f.send();
  assert.equal(out.stopReason,'end_turn');
  assert.deepEqual(out.record?.toolCalls.map(c=>c.status),['done','done']);
  assert.equal(f.count(),0);
  assert.equal(f.channel.reads,1);
  assert.equal(f.nonces.length,1);
  const request=JSON.parse(f.requests[1]);
  assert.equal(request.input.at(-2).type,'function_call_output');
  assert.equal(request.input.at(-2).call_id,'call_a');
  assert.equal(request.input.at(-1).role,'user');
  assert.deepEqual(request.input.at(-1).content[1],{type:'input_audio',audio_url:audioUrl(wav)});
  assert.equal(JSON.parse(f.requests[2]).input.at(-2).call_id,'call_check');
  assert.match(JSON.parse(f.requests[2]).input.at(-2).output,/native.*ready/);
  assert.deepEqual(attachments(f.requests[2]),[audioUrl(wav)]);
  await f.send('再听一下刚才的 id:77');
  assert.equal(f.channel.reads,2);
  assert.equal(new Set(f.nonces).size,2);
  assert.deepEqual(attachments(f.requests[4]),[audioUrl(wav)]);
  assert.doesNotMatch(f.requests[0]+f.requests[3]+JSON.stringify(f.events),/data:audio|UklGR|匿名转写/);
  assert.equal(f.input.status().state,'unverified');
  if (taskId) assert.doesNotMatch(f.requests[0],/qq_send_message/);
});

test('多步取音合并新旧语音，同一消息的 seq 和 id 在单次请求中只附一份',async t=>{
  const f=await setup(t);
  const other=pcmToWav(Buffer.alloc(6000,26));
  f.put('78',other);
  f.responses.push(f.reply(listen()),f.reply({...listen('next'),args:{key,messageId:'id:78'}}),
    f.reply({...listen('alias'),args:{key,messageId:'seq:77'}}),f.reply(inspect()),f.reply());
  assert.equal((await f.send()).stopReason,'end_turn');
  assert.equal(f.requests.length,5);
  assert.deepEqual(attachments(f.requests[1]),[audioUrl(wav)]);
  for (const request of f.requests.slice(2)) assert.deepEqual(attachments(request),[audioUrl(wav),audioUrl(other)]);
  assert.equal(f.count(),0);
  assert.equal(f.sent.length,0);
});

for (const status of [400,503]) test('续听失败只回退一次，替换旧回执，后续工具不再上传 · '+status,async t=>{
  const f=await setup(t);
  f.responses.push(f.reply(listen(),listen('duplicate')),f.reply(inspect()),
    Response.json({error:{code:status===400?'input_type_unsupported':'busy'}},{status}),
    f.reply(inspect(0,'after_asr')),f.reply());
  assert.equal((await f.send()).stopReason,'end_turn');
  assert.equal(f.requests.length,5);
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),1);
  for (const request of f.requests.slice(1,3)) assert.deepEqual(attachments(request),[audioUrl(wav)]);
  for (const request of f.requests.slice(3)) {
    assert.equal((request.match(/匿名转写/g)??[]).length,2);
    assert.doesNotMatch(request,/durationMs|input_audio|UklGR/);
  }
  assert.equal(f.input.status().state,status===400?'unsupported':'unverified');
  assert.equal(f.sent.length,0);
});

for (const reason of ['撤回','账号变化','场合变化','委派结束','模型变化']) test('第一次听取成功后'+reason+'不再附原声',async t=>{
  const taskId=reason==='委派结束'?89:0;
  const f=await setup(t,{taskId});
  f.responses.push(f.reply(listen()),f.reply(inspect(taskId)),f.reply());
  f.brain.on('tool_update',({tool})=>{
    if (tool.name!==inspect(taskId).name || tool.status!=='done') return;
    if (reason==='撤回') f.channel.recalled=true;
    if (reason==='账号变化') f.channel.account='10002';
    if (reason==='场合变化') f.channel.scope='group:59999';
    if (reason==='委派结束') f.task.status='canceled';
    if (reason==='模型变化') { f.cfg.brain.foreground.model='different'; f.input.configChanged(); }
  });
  await assert.rejects(f.send(),NonRetryableTurnError);
  assert.equal(f.requests.length,2);
  assert.equal(f.count(),0);
  assert.equal(f.sent.length,0);
});

for (const chat of [false,true]) test('不支持原声时同一步回退一次，后续按当前接口记忆拒收结果 '+(chat?'Chat':'Responses'),async t=>{
  const f=await setup(t,{chat});
  f.responses.push(f.reply(listen(),listen('call_b')),
    Response.json({error:{code:'input_type_unsupported',message:'mock-private-'+wav.toString('base64')}},{status:400}),
    f.reply({id:'call_send',name:'qq_send_message',args:{key,messages:'收到'}}));
  assert.equal((await f.send()).stopReason,'end_turn');
  assert.equal(f.sent.length,1);
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),1);
  assert.equal(f.requests.length,3);
  assert.match(f.requests[1],/input_audio/);
  assert.match(f.requests[2],/匿名转写/);
  assert.equal(audioTool(f.requests[2]).parameters.properties.transcribe,undefined);
  assert.doesNotMatch(f.requests[2]+JSON.stringify(f.events),/mock-private|UklGR|data:audio|持续附带原声/);
  assert.match(f.input.status().last?.outcome??'',/转写/);
  f.responses.push(f.reply(listen('call_again')),f.reply());
  await f.send();
  assert.equal(f.requests.length,5);
  assert.equal(f.count(),2);
  assert.equal(f.requests.filter(r=>r.includes('input_audio')).length,1);
});

test('不支持的 Chat 型号或本机解码失败仅转写，模型知道收到的是文字',async t=>{
  for (const model of ['text-model','mimo-v2.6-flash']) {
    const f=await setup(t,{chat:true,model});
    if (model.startsWith('mimo')) f.put('77',Buffer.from('#!SILK_V3\x03\x00abc'));
    f.responses.push(f.reply(listen()),f.reply());
    await f.send();
    assert.equal(f.count(),1);
    assert.equal(f.channel.reads,1);
    assert.match(f.requests[1],/匿名转写/);
    assert.doesNotMatch(f.requests[1],/input_audio/);
    assert.match(f.input.status().last?.outcome??'',/转写/);
  }
});

for (const reason of ['撤回','切换账号','切换场合','切换模式','取消']) test('已发起原声后'+reason+'不能触发转写或重发',async t=>{
  const f=await setup(t);
  f.responses.push(f.reply(listen()),async ()=>{
    if(reason==='撤回') f.channel.recalled=true;
    if(reason==='切换账号') f.channel.account='20001';
    if(reason==='切换场合') f.channel.scope='group:50002';
    if(reason==='切换模式') { f.cfg.qq.voiceMode='local'; f.input.configChanged(); }
    if(reason==='取消') await f.brain.cancelTurn();
    return Response.json({error:{code:'input_type_unsupported'}},{status:400});
  });
  if(reason==='取消') assert.equal((await f.send()).stopReason,'canceled');
  else await assert.rejects(f.send(), NonRetryableTurnError);
  assert.equal(f.requests.length,2);
  assert.deepEqual(attachments(f.requests[1]), [audioUrl(wav)]);
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),0);
  assert.equal(f.sent.length,0);
});

test('外部委派仅能读任务来源，不能回退读取别的会话',async t=>{
  const f=await setup(t,{taskId:83});
  f.responses.push(f.reply(listen('cross','group:59999')),f.reply());
  await f.send();
  assert.match(f.requests[1],/来源会话/);
  assert.equal(f.count(),0);
  assert.equal(f.channel.reads,0);
});

for (const fault of ['断网','响应中断','上游繁忙']) test('临时故障只补一次文字请求，下一次仍先尝试原声 · '+fault,async t=>{
  const f=await setup(t,{chat:true});
  const failure=fault==='断网' ? async()=>{throw Error('mock-private')}:fault==='响应中断'
    ? new Response('data: {"choices":[{"index":0,"delta":{"content":"未完成的回答"}}]}\n\n',
      {headers:{'Content-Type':'text/event-stream'}})
    : Response.json({error:{code:'busy',message:'mock-private'}},{status:503});
  f.responses.push(f.reply(listen()),failure,f.reply({id:'status',name:'qq_status',args:{}}),f.reply());
  const out=await f.send();
  assert.equal(out.stopReason,'end_turn');
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),1);
  assert.equal(f.requests.length,4);
  for (const request of f.requests.slice(2)) {
    assert.match(request,/本机转写.*匿名转写/);
    assert.doesNotMatch(request,/持续附带原声|data:audio|UklGR/);
  }
  assert.doesNotMatch(JSON.stringify([f.events,out]),/未完成的回答|mock-private|UklGR|data:audio/);
  f.responses.push(f.reply(listen('next')),f.reply());
  await f.send('再听一次');
  assert.match(f.requests[4],/匿名转写/);
  assert.match(f.requests[5],/input_audio/);
  assert.equal(f.count(),1);
});

for (const fault of ['本机转写失败','回退请求失败']) test(fault+'时不重跑整轮，不重复已执行的工具',async t=>{
  const f=await setup(t);
  if (fault==='本机转写失败') process.env.QQ_VOICE_COMMAND=JSON.stringify([process.execPath,'-e','process.exit(1)']);
  f.responses.push(f.reply({id:'ack',name:'qq_send_message',args:{key,messages:'听一下'}},listen()),
    Response.json({code:'input_type_unsupported'},{status:400}),
    Response.json({error:{message:'mock-private'}},{status:502}));
  await assert.rejects(f.send(),(err:Error)=>{
    assert.ok(err instanceof NonRetryableTurnError);
    assert.match(err.message,/转写/);
    return true;
  });
  assert.equal(f.sent.length,1);
  assert.equal(f.requests.length,fault==='本机转写失败'?2:3);
  assert.equal(f.requests.filter(r=>r.includes('input_audio')).length,1);
  assert.doesNotMatch(JSON.stringify(f.events),/mock-private|UklGR|data:audio|Ptt/);
  f.responses.length=0;
  f.responses.push(f.reply());
  await f.send('下次');
  assert.doesNotMatch(f.requests.at(-1)!,/匿名转写|持续附带原声|input_audio|mock-private/);
});

test('明确拒收只记到当前凭据，不影响更换后的接口',async t=>{
  const f=await setup(t);
  f.responses.push(f.reply(listen()),Response.json({code:'input_type_unsupported'},{status:400}),f.reply());
  await f.send();
  assert.equal(f.input.status().state,'unsupported');
  f.cfg.llmProviders.providers[0].apiKey='another-sample';
  f.input.configChanged();
  assert.equal(f.input.status().state,'unverified');
  f.responses.push(f.reply(listen('new')),f.reply());
  await f.send();
  assert.match(f.requests.at(-1)!,/input_audio/);
  assert.equal(f.count(),1);
});

for(const mode of ['local','auto'] as const) test('任务已停止或来源不符时委派不能取音 · '+mode,async t=>{
  const f=await setup(t,{taskId:54,mode});
  f.task.status='canceled';
  f.responses.push(f.reply(listen('expired')),f.reply());
  await f.send();
  assert.equal(f.channel.reads,0);
  f.task.status='running';
  f.task.sourceScope='group:58888';
  f.responses.push(f.reply(listen('wrong')),f.reply());
  await f.send();
  assert.equal(f.channel.reads,0);
  assert.equal(f.count(),0);
});

for (const [title, change] of [
  ['上游拒收期间委派被取消，不能回退或发送转写结果', 'cancel'],
  ['直传处理中切换委派模型，拒绝继续请求', 'switch'],
] as const) test(title, async t => {
  const f = await setup(t, { taskId: 82 });
  f.responses.push(f.reply(listen()), async () => {
    if (change === 'cancel') f.task.status = 'canceled';
    else {
      f.cfg.brain.delegate!.model = 'another';
      f.input.configChanged();
    }
    return Response.json({ code: 'input_type_unsupported' }, { status: 400 });
  });
  await assert.rejects(f.send(), NonRetryableTurnError);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(attachments(f.requests[1]), [audioUrl(wav)]);
  assert.equal(f.count(), 0);
  assert.deepEqual(f.sent, []);
});

test('委派临时指定的实际模型与默认配置不同，仍可按所用接口听原声',async t=>{
  const f=await setup(t,{taskId:24});
  f.cfg.brain.delegate!.model='default-model';
  f.responses.push(f.reply(listen()),f.reply());
  await f.send();
  assert.equal(f.channel.reads,1);
  assert.match(f.requests[1],/input_audio/);
  assert.equal(f.count(),0);
  assert.equal(f.input.status().last?.actor,'delegate');
});

test('工具返回后撤回或切换场合，已在本机转写的内容也不能交给模型',async t=>{
  for (const reason of ['撤回','切换场合']) {
    const f=await setup(t,{chat:true,model:'text-only'});
    f.responses.push(f.reply(listen()));
    f.brain.on('tool_update',({tool})=>{
      if (tool.name!=='qq_get_message_audio'||tool.status!=='done') return;
      if (reason==='撤回') f.channel.recalled=true;
      else f.channel.scope='private:12345';
    });
    await assert.rejects(f.send(),NonRetryableTurnError);
    assert.equal(f.count(),1);
    assert.equal(f.requests.length,1);
    assert.doesNotMatch(JSON.stringify(f.events),/匿名转写|UklGR/);
  }
});

test('前台原声等待期间后台拒收并完成回退，互不影响也不串录音',async t=>{
  const f=await setup(t);
  const provider={...f.cfg.llmProviders.providers[0],id:'second',name:'second'};
  const requests:string[]=[];
  const responses=[f.reply(listen('call_a','group:54321')),Response.json({code:'input_type_unsupported'},{status:400}),f.reply()];
  const delegate=await audioFixture({shared:f,taskId:31,groupId:'54321',provider,model:f.cfg.brain.foreground.model,
    fetchImpl:async(_url,init)=>{requests.push(String(init?.body));return responses.shift()!;},
  });
  t.after(delegate.close);
  delegate.put('77',pcmToWav(Buffer.alloc(2200,23)));
  const pending=Promise.withResolvers<void>();
  const release=Promise.withResolvers<void>();
  f.responses.push(f.reply(listen()),async()=>{pending.resolve();await release.promise;return f.reply();});
  const foreground=f.send();
  await pending.promise;
  try {
    await delegate.send('核对');
    assert.equal(f.input.status().last?.actor,'delegate');
    assert.equal(f.input.status().last?.provider,'second');
    assert.equal(delegate.channel.reads,1);
    assert.equal(f.count(),1);
    assert.match(requests[1],/input_audio/);
    assert.match(requests[2],/匿名转写/);
    assert.doesNotMatch(requests.join(''),/group:50001/);
  } finally { release.resolve(); }
  assert.equal((await foreground).stopReason,'end_turn');
  assert.equal(f.count(),1);
  assert.equal(f.channel.reads,1);
  assert.equal(f.input.status().last?.actor,'foreground');
  assert.equal(f.input.status().state,'unverified');
  assert.doesNotMatch(f.requests.join(''),/匿名转写|group:54321/);
});

test('多条语音只有一条解码失败时，附上另一条原声和本机文字并如实标记两条路径',async t=>{
  const f=await setup(t);
  f.put('78',Buffer.from('#!SILK_V3\x03\x00abc'));
  f.responses.push(f.reply(listen(),{...listen('other'),args:{key,messageId:'id:78'}}),f.reply());
  await f.send();
  const body=JSON.parse(f.requests[1]);
  assert.equal(body.input.at(-1).content.filter((p:{type:string})=>p.type==='input_audio').length,1);
  assert.match(body.input.at(-1).content[0].text,/id:77/);
  assert.match(body.input.at(-2).output,/id:78.*本机转写.*匿名转写/);
  assert.equal(f.count(),1);
  assert.match(f.input.status().last?.outcome??'',/原声.*转写/);
});

test('仅原声模式也能在验证通过后通过 Responses 听音',async t=>{
  const f=await setup(t,{mode:'direct'});
  f.responses.push(f.reply(listen()),f.reply());
  await f.send();
  assert.equal(f.channel.reads,0);
  await f.input.test();
  f.responses.push(f.reply(listen('after')),f.reply());
  await f.send();
  assert.equal(f.channel.reads,1);
  assert.equal(f.count(),0);
  assert.match(f.requests.at(-1)!,/input_audio/);
});

for (const taskId of [0, 37]) test('agy ACP 同轮交接语音与补查，拒绝跨场合、撤回和过期引用，task=' + taskId,async t=>{
  const f = await setup(t,{taskId});
  const slot = taskId ? 'delegate-' + taskId : 'foreground';
  const turn = {turnId:'t-1',slot,model:'anon-high',trustTier:'external' as const,sourceScope:key,
    supported:true,signal:new AbortController().signal};
  const p = { engine:'agy-acp', providerId:'', model:turn.model, reasoningEffort:'high' } as const;
  const a = f.input.openAcpTurn(turn)!;
  const receive = (transcribe=false, scope=key) => fetch('http://127.0.0.1:'+f.port+'/api/qq/media/audio',{
    method:'POST',headers:{'x-qq-audio':'acp:t-1','x-mcp-actor':taskId?'external':'foreground',
      'x-life-task':String(taskId),'x-life-target':key,'content-type':'application/json'},
    body:JSON.stringify({key:scope,messageId:'id:77',transcribe}),
  });
  assert.equal((await receive(true)).ok,false);
  assert.equal((await receive(false,'group:99999')).ok,false);
  const receipt=await (await receive()).text();
  assert.match(receipt,/同轮/);
  assert.doesNotMatch(receipt,/UklGR|匿名转写/);
  const data=await a.take();
  assert.equal(f.input.capability(p), 'unknown');
  assert.ok(data.some(b=>b.type==='audio' && b.mimeType==='audio/wav' && b.data===wav.toString('base64')));
  assert.equal(f.count(),0);
  assert.match(await (await receive(true)).text(),/匿名转写/);
  assert.equal(f.count(),1);
  assert.deepEqual(await a.take(),[]);
  assert.equal(f.input.capability(p), 'accepted');
  assert.equal(f.input.capability({...p, model:'different'}), 'unknown');
  assert.doesNotMatch(JSON.stringify(f.input.status()),/UklGR|匿名转写/);
  assert.ok((await receive()).ok);
  f.channel.recalled=true;
  await assert.rejects(a.take());
  a.close();
  assert.equal((await receive()).ok,false);
  assert.deepEqual(f.sent,[]);
});

test('agy ACP 只有明确拒收原声才自动转写，直传模式、额度错误与取消均不额外转写', async t=>{
  const f = await setup(t);
  const start = async (turnId:string, supported=true) => {
    const controller = new AbortController();
    const a = f.input.openAcpTurn({turnId,slot:'foreground',model:'anon-'+turnId,trustTier:'external',sourceScope:key,
      supported,signal:controller.signal})!;
    const response=await fetch('http://127.0.0.1:'+f.port+'/api/qq/media/audio',{
      method:'POST',headers:{'x-qq-audio':'acp:'+turnId,'x-mcp-actor':'foreground','content-type':'application/json'},
      body:JSON.stringify({key,messageId:'id:77'}),
    });
    return {a,response,controller};
  };
  const {a}=await start('1');
  await a.take();
  assert.deepEqual(await a.reject(Error('429 quota')),[]);
  assert.equal(f.count(),0);
  a.close();
  const retry=await start('2');
  await retry.a.take();
  assert.match(JSON.stringify(await retry.a.reject(Error('input_type_unsupported: audio'))),/匿名转写/);
  assert.equal(f.count(),1);
  assert.equal(f.input.capability({engine:'agy-acp', providerId:'', model:'anon-2', reasoningEffort:'high'}), 'unsupported');
  retry.a.close();
  const skip=await start('3',false);
  assert.match(await skip.response.text(),/匿名转写/);
  assert.equal(f.count(),2);
  skip.a.close();
  f.cfg.qq.voiceMode='direct';
  const direct=await start('4');
  assert.ok((await direct.a.take()).some(b=>b.type==='audio'));
  assert.deepEqual(await direct.a.reject(Error('unsupported audio')),[]);
  direct.a.close();
  const abort=await start('5');
  abort.controller.abort();
  await assert.rejects(abort.a.take());
  abort.a.close();
  assert.equal(f.count(),2);
});
