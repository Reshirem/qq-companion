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

async function setup(t:TestContext,{chat=false,taskId=0,model=chat?'mimo-v2.6-flash':'gpt-6.3-astra',mode='auto'}:
  {chat?:boolean;taskId?:number;model?:string;mode?:'auto'|'direct'|'local'}={}) {
  const requests:string[]=[];
  const responses: Array<Response | ((init?:RequestInit)=>Promise<Response>)> = [];
  const fixture=await audioFixture({mode,model,taskId,provider:{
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

for (const taskId of [0,42]) test('优先直传 Responses 单独附原声，保留工具回执，后续不重发 '+(taskId?'委派':'前台'),async t=>{
  const f=await setup(t,{taskId});
  f.responses.push(f.reply(listen()),f.reply(),f.reply());
  assert.equal((await f.send()).stopReason,'end_turn');
  assert.equal(f.count(),0);
  assert.equal(f.channel.reads,1);
  assert.equal(f.nonces.length,1);
  const request=JSON.parse(f.requests[1]);
  assert.equal(request.input.at(-2).type,'function_call_output');
  assert.equal(request.input.at(-2).call_id,'call_a');
  assert.equal(request.input.at(-1).role,'user');
  assert.deepEqual(request.input.at(-1).content[1],{type:'input_audio',audio_url:'data:audio/wav;base64,'+wav.toString('base64')});
  await f.send('下一轮');
  assert.doesNotMatch(f.requests[0]+f.requests[2]+JSON.stringify(f.events),/data:audio|UklGR|匿名转写/);
  assert.equal(f.input.status().state,'unverified');
  if (taskId) assert.doesNotMatch(f.requests[0],/qq_send_message/);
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
  assert.doesNotMatch(f.requests[2]+JSON.stringify(f.events),/mock-private|UklGR|data:audio|原声仅随/);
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
  else await assert.rejects(f.send());
  assert.equal(f.count(),0);
  assert.equal(f.requests.length,2);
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
    assert.doesNotMatch(request,/原声仅随|data:audio|UklGR/);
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
  assert.doesNotMatch(f.requests.at(-1)!,/匿名转写|原声仅随|input_audio|mock-private/);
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

test('上游拒收期间委派被取消，不能回退或发送转写结果',async t=>{
  const f=await setup(t,{taskId:82});
  f.responses.push(f.reply(listen()),async()=>{
    f.task.status='canceled';
    return Response.json({code:'input_type_unsupported'},{status:400});
  });
  await assert.rejects(f.send(),NonRetryableTurnError);
  assert.equal(f.count(),0);
  assert.equal(f.requests.length,2);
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

test('直传处理中切换委派模型，拒绝继续请求',async t=>{
  const f=await setup(t,{taskId:55});
  f.responses.push(f.reply(listen()),async()=>{
    f.cfg.brain.delegate!.model='another';
    f.input.configChanged();
    return Response.json({code:'input_type_unsupported'},{status:400});
  });
  await assert.rejects(f.send(),NonRetryableTurnError);
  assert.equal(f.count(),0);
  assert.equal(f.requests.length,2);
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
