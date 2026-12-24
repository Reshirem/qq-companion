import { randomUUID } from 'node:crypto';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { QQMediaService } from '../qq/media-service.ts';
import type { TrustTier } from './brain.ts';
import type { McpClientHandle } from './mcp-client.ts';

type Ref = { key:string; messageId:string };
type Clip = Awaited<ReturnType<QQMediaService['getMessageWav']>>;
type Source = { sourceScope:string; trustTier:TrustTier };
type Trust = () => Source & { actor:string };
type Call = { id:string; ref:Ref; signal?:AbortSignal; clip?:Clip };
export type Observation = { outcome:string; at:number; bytes?:number; durationMs?:number; latencyMs?:number };
type TurnOptions = Source & {
  account:string;
  verify:()=>void;
  unsupported:()=>void;
  observe:(value:Observation)=>void;
};

const TOOL = 'qq_get_message_audio';
const MAX_REQUEST_BYTES = 50_000_000;
const expired = '本次语音交接已失效';
const tooLarge = '本批语音和上下文超过请求上限，未上传';
const refKey = (ref:Ref) => ref.key + '/' + ref.messageId;

// Decoding digital silence in QQ SILK can introduce a few least-significant bits.
// Annotate only that noise floor. Never gate, normalize or trim quieter recordings.
function silenceNote(wav: Buffer): string {
  let peak = 0;
  for (let offset = 44; offset < wav.length; offset += 2) {
    peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
    if (peak > 3) return '';
  }
  return '。整段 PCM16 峰值 ' + peak + '/32768，接近数字静音。';
}

export function audioAttachment(wav: Buffer, source: string) {
  return [
    { type: 'text', text: source + silenceNote(wav) },
    { type: 'input_audio', input_audio: { format: 'wav', data: 'data:audio/wav;base64,' + wav.toString('base64') } },
  ];
}

function attach(payload:unknown, calls:Call[], clips:Clip[]) {
  type Row = {role:string; tool_call_id?:string; tool_calls?:Array<{id:string; function:{name:string}}>};
  const body = payload as { messages:Row[] };
  const rows = body.messages;
  const start = rows.findLastIndex(m=>m.role==='assistant' && !!m.tool_calls?.length);
  const batch = rows[start]?.tool_calls;
  const results = rows.slice(start+1).filter(m=>m.role==='tool');
  if (!batch || batch.length !== results.length || new Set(batch.map(c=>c.id)).size !== batch.length ||
      !batch.every(c=>results.filter(r=>r.tool_call_id===c.id).length===1) ||
      !calls.every(c=>batch.some(b=>b.id===c.id && b.function.name===TOOL))) throw Error(expired);
  const content = clips.flatMap(clip => audioAttachment(clip.wav, 'QQ 聊天原声，来自 ' + refKey(clip)));
  const request = {...body,messages:[...rows,{role:'user',content}]};
  if (Buffer.byteLength(JSON.stringify(request))>MAX_REQUEST_BYTES) throw Error(tooLarge);
  return request;
}

// Only the foreground turn owns bytes. The MCP process receives a single-use ID,
// and the agent's transcript contains only the media receipt.
export class AudioTurn {
  private readonly opts: TurnOptions;
  private readonly awaiting = new Map<string,Call>();
  private calls:Call[] = [];
  private clips = new Map<string,Clip>();
  private request?: { started:number; bytes:number; durationMs:number };
  private closed = false;
  private readonly cancel = new AbortController();
  readonly requestIds = new Set<string>();
  attempted = false;
  failure = '';

  constructor(opts:TurnOptions) { this.opts=opts; }

  private verify() {
    if (this.closed) throw Error(expired);
    this.opts.verify();
  }

  async call(client:McpClientHandle, id:string, args:Record<string,unknown>, signal?:AbortSignal) {
    const ref = {key:String(args.key),messageId:String(args.messageId)};
    const nonce = randomUUID();
    const call:Call = {id,ref,signal:signal ? AbortSignal.any([signal,this.cancel.signal]) : this.cancel.signal};
    try {
      this.verify();
      if (!id || this.calls.some(c=>c.id===id)) throw Error(expired);
      this.awaiting.set(nonce,call);
      const result = await client.callTool(TOOL,args,{signal:call.signal,meta:{qqAudio:nonce}});
      if (result.isError) {
        this.opts.observe({at:Date.now(),outcome:'未能取音'});
        return result;
      }
      this.verify();
      if (!call.clip || signal?.aborted) throw Error(expired);
      this.calls.push(call);
      this.requestIds.add(id);
      this.clips.set(refKey(call.clip),call.clip);
      return result;
    } catch (error) {
      this.opts.observe({at:Date.now(),outcome:'未能取音'});
      throw error;
    } finally { this.awaiting.delete(nonce); }
  }

  async receive(nonce:string, ref:Ref, trust:Trust, media:QQMediaService) {
    const call = this.awaiting.get(nonce);
    this.awaiting.delete(nonce);
    if (!call || call.ref.key!==ref.key || call.ref.messageId!==ref.messageId) throw Error(expired);
    const verify = () => {
      this.verify();
      const {actor,sourceScope,trustTier} = trust();
      if (actor!=='foreground' || this.opts.sourceScope!==sourceScope || this.opts.trustTier!==trustTier ||
          (trustTier==='external' && ref.key!==sourceScope) || call.signal?.aborted) throw Error(expired);
    };
    verify();
    const prior = this.calls.find(c=>refKey(c.ref)===refKey(ref))?.clip;
    const clip = prior ?? await media.getMessageWav(ref,this.opts.account,call.signal);
    const check = () => { verify(); clip.verify(); };
    check();
    const existing = this.clips.get(refKey(clip));
    if (!existing && [...this.clips.values(),clip].reduce((n,c)=>n+4*Math.ceil(c.wav.length/3),0)>MAX_REQUEST_BYTES) {
      this.failure = tooLarge;
      throw Error(tooLarge);
    }
    call.clip = existing ?? {...clip,verify:check};
    const bytes = clip.wav.length;
    const durationMs = (bytes-44)/32;
    this.opts.observe({at:Date.now(),outcome:'已取音，等待请求',bytes,durationMs});
    return {key:clip.key,messageId:clip.messageId,durationMs,status:'原声仅随本次工具结果提供'};
  }

  wrap(stream:StreamFn, fetchImpl:typeof fetch = fetch):StreamFn {
    return (model,context,options)=>{
      if (this.failure) throw Error(this.failure);
      if (!this.calls.length) return stream(model,context,options);
      const clips = [...this.clips.values()];
      const calls = this.calls;
      this.calls=[];
      this.clips.clear();
      const bytes = clips.reduce((sum,c)=>sum+c.wav.length,0);
      const durationMs = (bytes-44*clips.length)/32;
      this.request = {started:Date.now(),bytes,durationMs};
      this.attempted = true;
      let submitted = false;
      const check = () => {
        if (submitted || options?.signal?.aborted || model.api!=='openai-completions') throw Error(expired);
        this.verify();
        for (const clip of clips) clip.verify();
      };
      return stream(model,context,{
        ...options,maxRetries:0,
        onPayload:async (body,m)=>{
          const original = await options?.onPayload?.(body,m);
          try {
            check();
            return attach(original ?? body,calls,clips);
          } catch (error) {
            this.failure = error instanceof Error && error.message===tooLarge ? tooLarge : '语音已撤回或交接失效，未上传';
            throw Error(this.failure);
          }
        },
        fetch:async (url,init)=>{
          check();
          submitted = true;
          this.opts.observe({at:Date.now(),outcome:'已发起原声请求',bytes,durationMs});
          const signal = init?.signal ? AbortSignal.any([init.signal,this.cancel.signal]) : this.cancel.signal;
          const response = await fetchImpl(url,{...init,signal,redirect:'error'});
          if (!response.ok) {
            this.failure = '原声请求失败（HTTP '+response.status+'），未重试';
            if (response.status===400) {
              const error = await response.json().catch(()=>null);
              if (error?.error?.code==='input_type_unsupported') this.opts.unsupported();
            } else await response.body?.cancel();
            throw Error(this.failure);
          }
          return response;
        },
      });
    };
  }

  finish(message?:AssistantMessage) {
    if (!this.request) return;
    const {started,bytes,durationMs} = this.request;
    const at = Date.now();
    if (!message || !['stop','toolUse'].includes(message.stopReason)) {
      this.failure ||= '原声请求中断，未重试';
    }
    if (!this.failure) this.requestIds.clear();
    this.opts.observe({at,outcome:this.failure || '已收到模型响应',bytes,durationMs,latencyMs:at-started});
    this.request=undefined;
  }

  // Save only the real call and a safe failure receipt. Discard partial assistant
  // output, provider diagnostics and any "ready" receipt for a failed upload.
  failureHistory(messages:readonly AgentMessage[]):AgentMessage[] {
    const event = messages.findLastIndex(m => m.role === 'user');
    if (event < 0 || !this.failure || !this.requestIds.size) return [];
    const current = messages.slice(event + 1);
    const assistant = current.findLast(m => m.role === 'assistant' && m.stopReason === 'toolUse');
    if (assistant?.role !== 'assistant') return [];
    const content = assistant.content.filter(b => b.type === 'toolCall' && b.name === TOOL && this.requestIds.has(b.id));
    const receipts:AgentMessage[] = [];
    for (const row of current) {
      if (row.role !== 'toolResult' || row.toolName !== TOOL || !this.requestIds.has(row.toolCallId)) continue;
      receipts.push({...row, isError:true, content:[{type:'text', text:this.failure}]});
    }
    if (!content.length || content.length !== receipts.length) return [];
    return [messages[event], {...assistant,content}, ...receipts];
  }

  close() {
    this.closed=true;
    this.cancel.abort();
    if (this.calls.length) {
      this.attempted = true;
      this.failure ||= '语音交接失效，未上传';
      this.opts.observe({at:Date.now(),outcome:this.failure});
    }
    this.finish();
    this.awaiting.clear();
    this.calls=[];
    this.clips.clear();
  }
}
