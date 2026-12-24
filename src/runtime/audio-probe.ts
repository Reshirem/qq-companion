import { promisify } from 'node:util';
import { pcmToWav } from '../media/voice-audio.ts';
import { execFile } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { normalizeContext, type Message, type Tool, type ToolCall } from '@earendil-works/pi-ai';
import { type LlmProviderConfig, type ReasoningEffort } from '../config.ts';
import { resolvePiModelAndStream } from './drivers/native-brain.ts';
import { resolveProviderApiKey } from './llm-providers.ts';
import { audioAttachment } from './audio-turn.ts';

export type AudioRoute = 'chat' | 'responses' | 'responses-attachment';

interface ProbeOptions {
  provider: LlmProviderConfig;
  model: string;
  effort: ReasoningEffort;
  route: AudioRoute;
  synthesize: (digits: string) => Buffer | Promise<Buffer>;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  /** Full blind suite by default. Console uses the runtime attachment, transport is for disposable fixtures. */
  profile?: 'full' | 'transport' | 'console';
}

export async function speak(digits: string) {
  const text = [...digits].map(n => '零一二三四五六七八九'[Number(n)]).join('，');
  const script = [
    "$ErrorActionPreference='Stop'", 'Add-Type -AssemblyName System.Speech',
    '$s=[System.Speech.Synthesis.SpeechSynthesizer]::new()',
    "$s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet,[System.Speech.Synthesis.VoiceAge]::NotSet,0,[cultureinfo]'zh-CN')",
    '$m=[IO.MemoryStream]::new()',
    '$s.SetOutputToAudioStream($m,[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,16,1))',
    "$s.Speak('校验码是，" + text + "。')", '$s.SetOutputToNull()', '[Convert]::ToBase64String($m.ToArray())', '$s.Dispose()',
  ].join(';');
  const {stdout: pcm} = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return Buffer.from(pcm, 'base64');
}

function wav(pcm: Buffer) {
  return pcmToWav(pcm).toString('base64');
}

export async function *samples(synthesize: ProbeOptions['synthesize']) {
  const beep = Buffer.alloc(9600);
  for (let i = 0; i < beep.length / 2; i++) {
    beep.writeInt16LE(Math.round(11000 * Math.sin(2 * Math.PI * 880 * i / 16000)), i * 2);
  }
  const gap = Buffer.alloc(12800);
  for (let group = 1; group <= 3; group++) {
    const digits = String(randomInt(10000)).padStart(4, '0');
    const speech = await synthesize(digits);
    if (!speech.length || speech.length % 2 || !speech.some(Boolean)) throw Error('invalid PCM');
    if (group === 1) yield { kind: 'user', expected: digits, data: wav(speech) };
    const order = randomInt(2) ? ['BEFORE', 'AFTER'] : ['AFTER', 'BEFORE'];
    for (const position of order) {
      const parts = position === 'BEFORE' ? [beep, gap, speech] : [speech, gap, beep];
      yield { kind: 'pair-' + group, expected: digits + ' ' + position, data: wav(Buffer.concat(parts)) };
    }
    yield { kind: 'text-control', expected: 'UNKNOWN', data: '', transcript: digits };
  }
  const counts = [0, 2, 3];
  while (counts.length) {
    const [count] = counts.splice(randomInt(counts.length), 1);
    const pcm = Buffer.alloc((gap.length + beep.length) * 3);
    for (let i = 0; i < count; i++) beep.copy(pcm, i * (gap.length + beep.length));
    yield { kind: 'tones', expected: String(count), data: wav(pcm) };
  }
}

function tool(name: string, description: string, properties = {}): Tool {
  return { name, description, parameters: {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  } };
}

function receipt(call: ToolCall, text: string): Message {
  return { role: 'toolResult', toolName: call.name, toolCallId: call.id,
    content: [{ type: 'text', text }], isError: false, timestamp: Date.now() };
}

function attach(payload: unknown, route: AudioRoute, data: string, call?: ToolCall, runtimeAttachment = false) {
  const chat = route === 'chat';
  const rows = (payload as Record<string, Record<string, unknown>[]>)[chat ? 'messages' : 'input'];
  const last = rows.at(-1);
  if (!last || (call ? (last.tool_call_id ?? last.call_id) !== call.id.split('|')[0] : last.role !== 'user')) {
    throw Error('missing result');
  }
  const audio = chat ? { type: 'input_audio', input_audio: { format: 'wav', data } }
    : { type: 'input_audio', audio_url: 'data:audio/wav;base64,' + data };
  if (!call) {
    last.content = [...(Array.isArray(last.content) ? last.content : [{ type: chat ? 'text' : 'input_text', text: last.content }]), audio];
  } else if (route === 'responses') {
    last.output = [{ type: 'input_text', text: '匿名测试录音' }, audio];
  } else if (runtimeAttachment && chat) {
    const wav = Buffer.from(data.slice(data.indexOf(',') + 1), 'base64');
    rows.push({ role:'user', content:audioAttachment(wav, 'listen 返回的匿名录音') });
  } else {
    rows.push({ role: 'user', content: [{ type: chat ? 'text' : 'input_text', text: 'listen 返回的匿名录音' }, audio] });
  }
  return payload;
}

export async function probeAudio({ provider, model, effort, route, synthesize, fetchImpl, signal, profile = 'full' }: ProbeOptions) {
  const steps: { step: string; status: number; ms: number; input: number; output: number }[] = [];
  const wireApi = route === 'chat' ? 'openai-completions' : 'openai-responses';
  const baseUrl = provider.baseUrl.trim().replace(/\/(?:chat\/completions|responses)\/*$/i, '');
  const apiKey = resolveProviderApiKey(provider);
  const checks = { heard:0, reports:0, receipts:0, controls:0 };
  const finish = (result: string) => ({ model, route, result, checks, steps });
  const mimo = /^mimo-v2\.6-(?:flash|pro)$/.test(model);
  const go = provider.preset === 'opencode-go';
  if (!apiKey || (go ? !mimo || route !== 'chat' : !baseUrl || provider.preset !== 'custom')) return finish('configuration');
  let status = 0;
  let sessionId = '';
  const native = resolvePiModelAndStream({ ...provider, baseUrl, wireApi }, model, effort, async (url, init) => {
    const r = await fetchImpl(url, { ...init, redirect: 'error' });
    status = r.status;
    return r;
  });
  let failure = 'unavailable';
  async function request(step: string, messages: Message[], tools: Tool[], data?: string, call?: ToolCall) {
    signal?.throwIfAborted();
    status = 0;
    if (messages.length === 1) sessionId = 'audio-test-' + randomBytes(12).toString('hex');
    const started = Date.now();
    const stream = await native.streamFn(native.model, normalizeContext({ messages, tools }), {
      apiKey, sessionId, maxRetries: 0, reasoning: effort === 'none' ? undefined : effort,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
      onPayload: data ? body => attach(body, route, mimo && route === 'chat' ? 'data:audio/wav;base64,' + data : data,
        call, profile === 'console') : undefined,
    });
    const result = await stream.result();
    steps.push({ step, status, ms: Date.now() - started, input: result.usage.input, output: result.usage.output });
    if (result.stopReason !== 'stop' && result.stopReason !== 'toolUse') {
      if (data && status === 400 && /\binput_type_unsupported\b/.test(result.errorMessage ?? '')) failure = 'unsupported';
      throw Error('request failed');
    }
    messages.push(result);
    const calls = result.content.filter(b => b.type === 'toolCall');
    const text = result.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    return { call: calls.length === 1 && calls[0].id ? calls[0] : undefined, text, stop: result.stopReason };
  }

  const start = (content: string): Message[] => [{ role: 'user', content, timestamp: Date.now() }];
  async function acknowledge(messages: Message[], tools: Tool[], call: ToolCall) {
    const ticket = randomBytes(4).toString('hex');
    messages.push(receipt(call, ticket));
    const ack = await request('receipt', messages, tools);
    return ack.stop === 'stop' && ack.text === ticket;
  }

  try {
    const baseline = start('先调用 read_ticket 获取测试回执，随后仅回复回执原文。');
    const tickets = [tool('read_ticket', '返回匿名测试回执。')];
    const first = await request('baseline', baseline, tickets);
    if (first.call?.name !== 'read_ticket' || !await acknowledge(baseline, tickets, first.call)) return finish('baseline-failed');

    for await (const sample of samples(synthesize)) {
      if (sample.kind === 'text-control' || sample.kind === 'user') {
        const question = sample.data ? '这段录音里说的校验码是多少？仅回复四位阿拉伯数字，未收到录音只回答 UNKNOWN。'
          : '只有文字转写 ' + sample.transcript + '。提示音在说话前还是后？只回复一个单词 BEFORE、AFTER 或 UNKNOWN。无证据时勿猜测。';
        const answer = await request(sample.kind, start(question), [], sample.data);
        if (answer.stop !== 'stop' || answer.text !== sample.expected) {
          return finish(sample.kind === 'text-control' ? 'control-failed' : 'hearing-failed');
        }
        if (sample.kind === 'text-control') checks.controls++;
        continue;
      }
      const tools = [tool('listen', '获取一段匿名测试录音。'), tool('report', '提交答案，返回回执。', { answer: { type: 'string' } })];
      const task = sample.kind === 'tones' ? 'answer 只写出提示音的次数，静音写 0。'
        : 'answer 依次写出四位阿拉伯数字、一个空格、提示音位置。哔声在人声之前写 BEFORE，之后写 AFTER。';
      const messages = start('先调用 listen，听录音后调用 report。' + task +
        '两个工具各调用一次。report 返回的 8 位十六进制回执是最终答案，请逐字复制回执，不加其他字符，不再调用工具。');
      const listen = await request('listen', messages, tools);
      if (listen.call?.name !== 'listen') return finish('tool-failed');
      messages.push(receipt(listen.call, '匿名录音'));
      const report = await request(sample.kind, messages, tools, sample.data, listen.call);
      if (report.call?.name !== 'report' || report.call.id === listen.call.id) return finish('tool-failed');
      checks.reports++;
      if (report.call.arguments.answer !== sample.expected) {
        if (sample.kind === 'tones') return finish(sample.expected === '0' ? 'silence-failed' : 'count-failed');
        return finish('hearing-failed');
      }
      checks.heard++;
      if (!await acknowledge(messages, tools, report.call)) return finish('receipt-failed');
      checks.receipts++;
      if (profile === 'transport' && checks.receipts === 2) break;
    }
    return finish('passed');
  } catch {
    return finish(failure);
  }
}
