import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { probeAudio, type AudioRoute } from '../src/runtime/audio-probe.ts';

const provider = {
  id: 'mock', name: 'mock', preset: 'custom' as const, wireApi: 'openai-completions' as const,
  baseUrl: 'https://mock.invalid/v1/chat/completions', systemOneUrl: '', apiKey: 'private-key', apiKeyEnv: '',
};

function stream(chat: boolean, reply: string, name = '', args = {}) {
  const tool = { name, arguments: JSON.stringify(args) };
  const id = 'call_' + name;
  const delta = name ? { tool_calls: [{ index: 0, type: 'function', id, function: tool }] } : { content: reply };
  const item = name ? { type: 'function_call', id: 'fc_123', call_id: id, ...tool }
    : { type: 'message', id: 'msg_123', role: 'assistant', content: [{ type: 'output_text', text: reply }] };
  const events = chat
    ? [{ choices: [{ index: 0, delta, finish_reason: name ? 'tool_calls' : 'stop' }] }]
    : [{ type: 'response.output_item.done', output_index: 0, item },
       { type: 'response.completed', response: { status: 'completed', output: [item] } }];
  const lines = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  return new Response(lines + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

function fake(route: AudioRoute, fault = '', goModel = '', profile:'full'|'transport'|'console'='full') {
  const chat = route === 'chat';
  const requests: { url: string; body: string; session: string | null }[] = [];
  let spoken = '';
  const run = () => probeAudio({
    provider: goModel ? { ...provider, preset: 'opencode-go', id: 'opencode-go', baseUrl: '' } : provider,
    model: goModel || 'mock', effort: 'low', route, profile,
    synthesize: digits => {
      spoken = digits;
      return Buffer.alloc(32000, 1);
    },
    fetchImpl: async (url, init) => {
      const body = String(init?.body);
      requests.push({ url: String(url), body, session: new Headers(init?.headers).get('x-opencode-session') });
      const payload = JSON.parse(body);
      const messages = chat ? payload.messages : payload.input;
      const last = messages.at(-1);
      const output = chat ? last.content : last.output;
      if (last.role === 'tool' || last.type === 'function_call_output') {
        if (fault === 'receipt' && (last.tool_call_id ?? last.call_id) === 'call_report') return stream(chat,'不是随机回执');
        if (typeof output === 'string') return stream(chat, output);
      }
      const parts = last.content ?? last.output;
      const audio = Array.isArray(parts) && parts.find(part => part.type === 'input_audio');
      if (audio) {
        if (fault === 'network') throw Error('error ' + provider.apiKey);
        if (fault === '429' || fault === '400') {
          return Response.json({ error: { code: fault === '400' ? 'input_type_unsupported' : 'rate_limit',
            message: provider.apiKey + body } }, { status: Number(fault) });
        }
        if (fault === 'no-audio') return stream(chat, 'NONE');
        if (!payload.tools?.length) return stream(chat, spoken);
        if (fault === 'tool') return stream(chat, spoken);
        const encoded = chat ? audio.input_audio.data.split(',').at(-1) : audio.audio_url.split(',')[1];
        const pcm = Buffer.from(encoded, 'base64').subarray(44);
        const speech = pcm.indexOf(Buffer.alloc(100, 1));
        let answer: string;
        if (speech >= 0) {
          const before = pcm.subarray(0, speech).some(x => x !== 0);
          answer = spoken + (before ? ' BEFORE' : ' AFTER');
          if (fault === 'transcript') answer = spoken;
        } else {
          let count = 0;
          let gap = 3200;
          for (const byte of pcm) {
            if (byte === 0) { gap++; continue; }
            if (gap > 1600) count++;
            gap = 0;
          }
          answer = String(count);
          if (fault === 'miscount' && count === 2) answer = '3';
          if (fault === 'silence' && count === 0) answer = '4';
        }
        return stream(chat, '', 'report', { answer });
      }
      const tool = payload.tools?.[0];
      if (tool) return stream(chat, '', chat ? tool.function.name : tool.name);
      return stream(chat, fault==='control'?'BEFORE':'UNKNOWN');
    },
  });
  return { requests, run };
}

test('neither audio script has an implicit live mode', () => {
  for (const script of ['scripts/probe-audio.ts','scripts/smoke-audio.ts']) {
    const proc = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
    assert.equal(proc.status, 2);
    assert.match(proc.stderr, /--live/);
  }
});

test('an incorrect final receipt is distinct from a failed acoustic test and does not confer support', async () => {
  const { run, requests } = fake('chat','receipt','mimo-v2.6-flash');
  const report = await run();
  assert.equal(report.result,'receipt-failed');
  assert.equal(requests.length,6);
  assert.deepEqual(report.checks,{ heard:1, reports:1, receipts:0, controls:0 });
  assert.doesNotMatch(JSON.stringify(report),/不是随机回执|UklGR/);
});

test('a wrong text control fails full validation separately from acoustic and receipt checks',async ()=>{
  const {run} = fake('chat','control','mimo-v2.6-flash');
  const result = await run();
  assert.equal(result.result,'control-failed');
  assert.deepEqual(result.checks,{heard:2,reports:2,receipts:2,controls:0});
});

test('the isolated transport check still requires a pair, two reports and two random receipts',async ()=>{
  const {run,requests} = fake('chat','','mimo-v2.6-flash','transport');
  const result = await run();
  assert.equal(result.result,'passed');
  assert.equal(requests.length,9);
  assert.deepEqual(result.checks,{heard:2,reports:2,receipts:2,controls:0});
  assert.equal((await fake('chat','no-audio','mimo-v2.6-flash','transport').run()).result,'hearing-failed');
  assert.equal((await fake('chat','receipt','mimo-v2.6-flash','transport').run()).result,'receipt-failed');
});

test('the console tests the actual attachment, retaining blind comparisons for all audible samples',async ()=>{
  const {run,requests} = fake('chat','','mimo-v2.6-flash','console');
  const report = await run();
  assert.equal(report.result,'passed');
  assert.equal(requests.length,33);
  const annotated = requests.filter(r=>r.body.includes('接近数字静音'));
  assert.equal(annotated.length,1);
  assert.match(annotated[0].body,/0\/32768/);
  assert.ok(!Buffer.from(JSON.parse(annotated[0].body).messages.at(-1).content[1].input_audio.data.split(',')[1],
    'base64').subarray(44).some(Boolean));
  const blind = fake('chat','','mimo-v2.6-flash');
  await blind.run();
  assert.ok(!blind.requests.some(r=>r.body.includes('接近数字静音')));
  assert.equal((await fake('chat','silence','mimo-v2.6-flash','console').run()).result,'silence-failed');
  assert.equal((await fake('chat','miscount','mimo-v2.6-flash','console').run()).result,'count-failed');
});

test('Responses 控制台用与 Native 一致的用户附件和近静音说明',async()=>{
  const {run,requests}=fake('responses-attachment','','','console');
  assert.equal((await run()).result,'passed');
  const annotated=requests.filter(r=>r.body.includes('接近数字静音'));
  assert.equal(annotated.length,1);
  const items=JSON.parse(annotated[0].body).input;
  assert.equal(items.at(-2).type,'function_call_output');
  assert.equal(items.at(-1).role,'user');
  assert.equal(items.at(-1).content[0].type,'input_text');
  assert.match(items.at(-1).content[1].audio_url,/^data:audio\/wav;base64,UklGR/);
});

for (const model of ['mimo-v2.6-flash', 'mimo-v2.6-pro']) {
  test('OpenCode Go ' + model + ' uses the configured catalog, independent sessions and WAV data URLs', async () => {
    const { run, requests } = fake('chat', '', model);
    const report = await run();
    assert.equal(report.result, 'passed', JSON.stringify(report));
    assert.deepEqual(report.checks,{ heard:9, reports:9, receipts:9, controls:3 });
    for (const req of requests) {
      assert.equal(req.url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
      assert.ok(req.session);
      const body = JSON.parse(req.body);
      assert.equal(body.model, model);
      if (req.body.includes('input_audio')) {
        const part = body.messages.at(-1).content.find((p: { type: string }) => p.type === 'input_audio');
        assert.match(part.input_audio.data, /^data:audio\/wav;base64,UklGR/);
      }
    }
    assert.equal(requests[0].session, requests[1].session);
    assert.notEqual(requests[1].session, requests[2].session);
  });
}

for (const route of ['chat', 'responses', 'responses-attachment'] as const) {
  test('audio probe ' + route + ' uses native streaming, real tool IDs and one-shot WAV attachments', async () => {
    const { run, requests } = fake(route);
    const report = await run();
    assert.equal(report.result, 'passed', JSON.stringify(report));
    const chat = route === 'chat';
    const target = 'https://mock.invalid/v1/' + (chat ? 'chat/completions' : 'responses');
    assert.ok(requests.every(r => r.url === target && JSON.parse(r.body).stream === true));
    assert.equal(provider.wireApi, 'openai-completions');
    assert.equal(provider.baseUrl, 'https://mock.invalid/v1/chat/completions');
    assert.doesNotMatch(JSON.stringify(report), /private-key|UklGR|mock\.invalid/);
    const clips = requests.filter(r => r.body.includes('"input_audio"'));
    assert.equal(clips.length, 10);
    for (const clip of clips) {
      const payload = JSON.parse(clip.body);
      const items = payload.input ?? payload.messages;
      const last = items.at(-1);
      const block = (last.content ?? last.output).find((x: { type: string }) => x.type === 'input_audio');
      const wav = Buffer.from(chat ? block.input_audio.data : block.audio_url.split(',')[1], 'base64');
      assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
      assert.equal(wav.readUInt32LE(24), 16000);
      assert.equal(wav.readUInt16LE(34), 16);
      assert.equal(wav.readUInt32LE(40), wav.length - 44);
      if (clip === clips[0]) continue;
      const result = route === 'responses' ? last : items.at(-2);
      assert.equal(result.call_id ?? result.tool_call_id, 'call_listen');
      assert.equal(last.role ?? last.type, route === 'responses' ? 'function_call_output' : 'user');
      const next = requests[requests.indexOf(clip) + 1].body;
      assert.doesNotMatch(next, /input_audio/);
      assert.match(next, /call_report/);
    }
  });
}

for (const [fault, expected] of [
  ['400', 'unsupported'], ['429', 'unavailable'], ['network', 'unavailable'],
  ['no-audio', 'hearing-failed'], ['transcript', 'hearing-failed'], ['tool', 'tool-failed'],
]) {
  test('audio probe stops at ' + fault + ' without retry, leaking payload or accepting text alone', async () => {
    const { run, requests } = fake('responses', fault);
    const report = await run();
    assert.equal(report.result, expected, JSON.stringify(report));
    assert.equal(requests.length, ['transcript', 'tool'].includes(fault) ? 5 : 3);
    assert.doesNotMatch(JSON.stringify(report), /private-key|UklGR|mock\.invalid/);
  });
}
