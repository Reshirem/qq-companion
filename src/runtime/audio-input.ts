import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { atomicWriteJson, type CompanionConfig, type LlmProviderConfig, type ReasoningEffort } from '../config.ts';
import { hasSilkDecoder } from '../media/voice-audio.ts';
import { resolvePiModelAndStream } from './drivers/native-brain.ts';
import { resolveProviderApiKey } from './llm-providers.ts';
import { probeAudio, speak } from './audio-probe.ts';
import { AudioTurn, type Observation } from './audio-turn.ts';
import type { TrustTier } from './brain.ts';

type TestTarget = { provider: LlmProviderConfig; model: string; effort: ReasoningEffort; route:'chat'|'responses-attachment' };
type AudioOptions = {
  rootDir: string;
  getConfig: () => CompanionConfig;
  getAccount: () => string;
  runProbe?: (target: TestTarget) => Promise<string>;
};
const results = {
  passed: '匿名听辨和后续工具调用通过。',
  unsupported: '当前模型或接口不支持听语音。',
  'baseline-failed': '普通对话或工具回执测试失败。',
  'hearing-failed': '录音听辨未通过。',
  'silence-failed': '模型未正确识别静音。',
  'count-failed': '独立提示音计数未通过。',
  'tool-failed': '听音后的工具调用未通过。',
  'receipt-failed': '工具已调用，模型没有原样返回随机回执。',
  'control-failed': '纯文字对照未通过，无法确认模型能区分听到的内容和猜测。',
  unavailable: '测试未完成，请检查连接、额度和本机中文语音合成。',
};
type Result = keyof typeof results;
type Verification = { fingerprint: string; result: Result; testedAt: number };

function fingerprint(provider: LlmProviderConfig, model: Model<Api>, key: string) {
  // Version the exact wire format. No URL or key is persisted or returned to the UI.
  return createHash('sha256').update(JSON.stringify([
    model.api==='openai-responses' ? 'qq-audio-responses-v1' : 'qq-audio-chat-v2',
    provider.id, provider.preset, provider.baseUrl, provider.wireApi,
    model.id, model.api, model.baseUrl, key,
  ])).digest('hex');
}

function audioRoute(provider:LlmProviderConfig, model:Model<Api>): TestTarget['route'] | undefined {
  if (model.api==='openai-responses' && provider.preset==='custom') return 'responses-attachment';
  if (model.api==='openai-completions' && /^mimo-v2\.6-(flash|pro)$/.test(model.id) &&
      ['opencode-go','custom'].includes(provider.preset)) return 'chat';
}

export class AudioInput {
  private readonly opts: AudioOptions;
  private readonly file: string;
  private verified?: Verification;
  private testing?: { id:string; controller:AbortController };
  private last?: Observation;
  private readonly active = new Map<string,{turn:AudioTurn; slot:string; valid:()=>boolean}>();
  private readonly rejected = new Set<string>();

  constructor(opts: AudioOptions) {
    this.opts = opts;
    this.file = path.join(opts.rootDir, 'state', 'audio-input.json');
    try {
      const record = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (typeof record.result === 'string' && Object.hasOwn(results, record.result) &&
          Number.isFinite(record.testedAt) && typeof record.fingerprint === 'string') this.verified = record;
    } catch { /* New installation or incomplete result. */ }
  }

  get mode() { return this.opts.getConfig().qq.voiceMode; }

  configChanged() {
    const current = this.target()?.fingerprint;
    if (this.testing && this.testing.id !== current) {
      this.testing.controller.abort();
      this.testing = undefined;
    }
    for (const [id, entry] of this.active) if (!entry.valid()) this.end(id);
    if (this.verified && this.verified.fingerprint !== current) {
      this.verified = undefined;
      this.last = undefined;
      this.persist();
    }
  }

  begin(id:string, origin:{sourceScope:string; trustTier:TrustTier}, provider:LlmProviderConfig, model:Model<Api>, key:string, slot='foreground') {
    const mode = this.mode;
    const taskId = Number(/^delegate-([1-9]\d*)$/.exec(slot)?.[1] || 0);
    if (mode === 'local' || (slot !== 'foreground' && (!taskId || mode !== 'auto'))) return;
    for (const [other, entry] of this.active) if (entry.slot === slot) this.end(other);
    const signature = fingerprint(provider,model,key);
    const account = this.opts.getAccount();
    // Delegates may resume with their original model or use a per-task override.
    // Bind audio to the actual driver, and invalidate it if the default changes mid-turn.
    const initial = this.profile(taskId)?.fingerprint;
    const valid = () => {
      if (this.mode !== mode) return false;
      if (!taskId) return this.profile()?.fingerprint === signature;
      if (this.profile(taskId)?.fingerprint !== initial) return false;
      const current = this.opts.getConfig().llmProviders.providers.find(p=>p.id===provider.id);
      return !!current && fingerprint(current,model,resolveProviderApiKey(current)) === signature;
    };
    const supported = !!audioRoute(provider,model);
    const turn = new AudioTurn({
      ...origin,account,taskId,
      auto:mode === 'auto',
      localOnly:()=>!supported || this.rejected.has(signature) ||
        (this.verified?.fingerprint === signature && this.verified.result === 'unsupported'),
      verify:()=>{
        if (!this.active.has(id) || !valid()) throw Error('语音模式、接口或回合已变化');
        if (!account || this.opts.getAccount() !== account) throw Error('语音读取期间 QQ 账号已变化');
        if (mode === 'direct') {
          if (!supported) throw Error(results.unsupported);
          if (this.verified?.fingerprint !== signature || this.testing) throw Error('当前接口尚未验证听音');
          if (this.verified.result !== 'passed') throw Error(results[this.verified.result]);
        }
      },
      observe:value=>{this.last={...value,actor:taskId?'delegate':'foreground',provider:provider.name || provider.id};},
      unsupported:()=>{
        if (!valid()) return;
        this.rejected.add(signature);
        if (this.verified?.fingerprint===signature || mode==='direct') this.record(signature,'unsupported');
      },
    });
    this.active.set(id,{turn,slot,valid});
    return turn;
  }

  receive(...args:Parameters<AudioTurn['receive']>) {
    for (const {turn} of this.active.values()) if (turn.awaits(args[0])) return turn.receive(...args);
    throw Error('没有对应的语音请求');
  }

  end(id:string) {
    this.active.get(id)?.turn.close();
    this.active.delete(id);
  }

  private profile(taskId=0) {
    const cfg = this.opts.getConfig();
    const fg = taskId && cfg.brain.delegate?.model ? cfg.brain.delegate : cfg.brain.foreground;
    const provider = cfg.llmProviders.providers.find(p => p.id === (fg.providerId || cfg.llmProviders.providers[0]?.id));
    if (fg.engine !== 'native' || !provider) return;
    const key = resolveProviderApiKey(provider);
    if (!key) return;
    try {
      const { model } = resolvePiModelAndStream(provider, fg.model, fg.reasoningEffort);
      const route = audioRoute(provider,model);
      return { provider, model:model.id, effort:fg.reasoningEffort, route, fingerprint:fingerprint(provider, model, key) };
    } catch { return; }
  }

  private target() {
    const current = this.profile();
    if (current?.route) return {...current,route:current.route};
  }

  status() {
    const cfg = this.opts.getConfig();
    const fg = cfg.brain.foreground;
    const provider = cfg.llmProviders.providers.find(p => p.id === (fg.providerId || cfg.llmProviders.providers[0]?.id));
    const target = this.target();
    const record = target && target.fingerprint === this.verified?.fingerprint ? this.verified : undefined;
    const busy = this.testing && this.testing.id === target?.fingerprint;
    const state = busy ? 'testing' : !target || this.rejected.has(target.fingerprint) ? 'unsupported' : !record ? 'unverified'
      : record.result === 'passed' || record.result === 'unsupported' ? record.result : 'failed';
    return {
      mode:this.mode, provider:fg.engine === 'native' ? provider?.name ?? fg.providerId : fg.engine,
      model:fg.model, protocol:target ? target.route==='chat' ? 'Chat Completions' : 'Responses'
        : fg.engine === 'native' ? provider?.wireApi ?? '—' : 'ACP',
      decoder:hasSilkDecoder(this.opts.rootDir), state, testedAt:record?.testedAt, last:this.last,
      canTest:!!target && !this.testing,
      hint:busy ? '正在使用合成录音测试。' : state==='unsupported'
        ? (target ? '当前接口已拒收音频。' : '原声支持 Native 自定义 Responses、MiMo V2.6 Flash 或 Pro Chat。') +
          (this.mode==='auto' ? '将使用本机转写。' : '')
        : record ? results[record.result] : this.mode==='auto'
          ? '尚未测试，首次听取会优先尝试原声。' : '当前接口尚未验证听音，请先测试原声。',
    };
  }

  private record(id: string, result: Result) {
    if (result==='passed') this.rejected.delete(id);
    this.verified = { fingerprint:id, result, testedAt:Date.now() };
    this.persist();
  }

  private persist() {
    try {
      atomicWriteJson(this.file, this.verified ?? {});
    } catch { console.warn('[qq] 原声测试结果仅保留在本次运行中'); }
  }

  async test() {
    const target = this.target();
    if (!target || this.testing) return;
    const { fingerprint:id, ...params } = target;
    const controller = new AbortController();
    this.testing = {id,controller};
    let result = 'unavailable';
    try {
      result = this.opts.runProbe ? await this.opts.runProbe(params)
        : (await probeAudio({ ...params, profile:'console', synthesize:speak, fetchImpl:fetch, signal:controller.signal })).result;
    } catch { /* Never log provider exceptions, which can include the entire request. */ }
    finally { if (this.testing?.controller === controller) this.testing = undefined; }
    if (!controller.signal.aborted && this.target()?.fingerprint === id) {
      this.record(id, Object.hasOwn(results, result) ? result as Result : 'unavailable');
    }
  }
}
