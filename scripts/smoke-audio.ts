import { createRequire } from 'node:module';
import path from 'node:path';
import { loadConfig } from '../src/config.ts';
import { probeAudio, samples, speak } from '../src/runtime/audio-probe.ts';
import { audioFixture } from './lib/audio-fixture.ts';

async function main() {
  const [flag, group, model, ...extra] = process.argv.slice(2);
  if (flag !== '--live' || group !== 'opencode-go' || !/^mimo-v2\.6-(flash|pro)$/.test(model) || extra.length) {
    console.error('仅显式联网测试合成语音，使用已配额度。node scripts/smoke-audio.ts --live opencode-go mimo-v2.6-flash');
    return 2;
  }
  const decoderRoot = process.cwd();
  const config = loadConfig(decoderRoot);
  const provider = config.llmProviders.providers.find(p=>p.id===group && p.preset===group);
  const effort = config.brain.foreground.reasoningEffort;
  if (!provider) throw Error('provider');
  const { encode } = createRequire(import.meta.url)(path.join(decoderRoot,'state/voice/node_modules/silk-wasm/lib/index.cjs'));
  let requests = 0, uploads = 0, started = 0, firstOutput = 0;
  const fixture = await audioFixture({provider,model,decoderRoot,effort,runProbe:async()=>{
    const report = await probeAudio({provider, model, effort, route:'chat', synthesize:speak, fetchImpl:fetch, profile:'transport'});
    console.log({effort,requests:report.steps.length,checks:report.checks,last:report.steps.at(-1),result:report.result});
    return report.result;
  },fetchImpl:async(url, init)=>{
    requests++;
    const {messages} = JSON.parse(String(init?.body));
    const count = messages.reduce((total:number,row:{content?:{type:string}[]})=>
      total + (Array.isArray(row.content) ? row.content.filter(p=>p.type==='input_audio').length : 0),0);
    if (count !== (fixture.nonces.length ? 1 : 0)) throw Error('原声附件缺失或重复');
    uploads += count;
    return fetch(url,{...init,redirect:'error'});
  }});
  try {
    const begin = Date.now();
    console.log('开始隔离联调。先测一对匿名录音的传输，再走 9 条 SILK。未连接真实 QQ。');
    await fixture.input.test();
    const status = fixture.input.status();
    console.log({state:status.state,hint:status.hint,ms:Date.now()-begin});
    if (status.state!=='passed') return 1;
    const onOutput = ()=>{ if (!firstOutput) firstOutput=Date.now()-started; };
    fixture.brain.on('tool_call',onOutput);
    fixture.brain.on('text_delta',onOutput);
    fixture.brain.on('thought_delta',onOutput);
    let passed = 0;
    for await (const sample of samples(speak)) {
      if (sample.kind==='user' || sample.kind==='text-control') continue;
      await fixture.brain.start({resetSession:true});
      const pcm = Buffer.from(sample.data,'base64').subarray(44);
      const voice = await encode(pcm,16000);
      fixture.put('77',Buffer.from(voice.data));
      const task = sample.kind==='tones' ? '只写提示音的次数，静音写 0。'
        : '依次写四位校验码、空格、提示音位置。哔声在人声之前写 BEFORE，之后写 AFTER。';
      requests = uploads = firstOutput = 0;
      fixture.sent.length = 0;
      fixture.nonces.length = 0;
      started = Date.now();
      const out = await fixture.send('请用 qq_get_message_audio 听 group:50001 消息 id:77，然后调用 qq_send_message 将答案回到同一群。'+task);
      const sent = fixture.sent[0] as {key?:string;messages?:unknown};
      const bubble = Array.isArray(sent?.messages) ? sent.messages[0] : sent?.messages;
      const answer = typeof bubble==='string' ? bubble : bubble?.text;
      const ok = out.stopReason==='end_turn' && fixture.sent.length===1 && sent?.key===fixture.key &&
        answer?.trim()===sample.expected && uploads>0;
      console.log({sample:sample.kind,ok,requests,uploads,firstOutputMs:firstOutput,
        tones:sample.kind==='tones' ? {expected:sample.expected,got:/^\d{1,3}$/.test(answer)?answer:'other-format'} : undefined,
        digits:sample.kind==='tones'?undefined:answer?.slice(0,4)===sample.expected.slice(0,4),
        position:sample.kind==='tones'?undefined:answer?.endsWith(sample.expected.split(' ')[1]),
        audioMs:fixture.input.status().last?.latencyMs,turnMs:Date.now()-started,
        tools:out.record?.toolCalls.map(c=>[c.name,c.status])});
      if (!uploads || fixture.sent.length !== 1) return 1;
      if (ok) passed++;
    }
    console.log({matched:passed,total:9});
    return passed===9 ? 0 : 1;
  } finally { fixture.close(); }
}
if (import.meta.main) process.exitCode = await main().catch(()=>{console.error('匿名联调中断，不输出请求或供应商异常正文'); return 1;});
