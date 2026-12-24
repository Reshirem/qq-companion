import { randomUUID } from 'node:crypto';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { QQMediaService } from '../qq/media-service.ts';
import type { TrustTier } from './brain.ts';
import type { McpClientHandle } from './mcp-client.ts';

type Ref = { key:string; messageId:string };
type Voice = Awaited<ReturnType<QQMediaService['prepareVoice']>>;
type Clip = Voice & { wav?:Buffer; transcript?:string };
type Source = { sourceScope:string; trustTier:TrustTier };
type Trust = () => Source & { actor:string; parentTaskId:number };
type Ticket = { id:string; ref:Ref; signal:AbortSignal; ready?:Call };
type Call = { id:string; ref:Ref; clip:Clip; verify:()=>void };
type Recording = Clip & { wav:Buffer };
export type Observation = {
  outcome:string; at:number; bytes?:number; durationMs?:number; latencyMs?:number;
  actor?:'foreground'|'delegate'; provider?:string;
};
type TurnOptions = Source & {
  account:string;
  taskId:number;
  auto:boolean;
  localOnly:()=>boolean;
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

export function audioAttachment(wav: Buffer, source: string, responses = false) {
  const data = 'data:audio/wav;base64,' + wav.toString('base64');
  return [
    { type: responses ? 'input_text' : 'text', text: source + silenceNote(wav) },
    responses ? { type:'input_audio', audio_url:data } :
      { type:'input_audio', input_audio:{ format:'wav', data } },
  ];
}

function attach(payload:unknown, calls:Call[], clips:Recording[], responses:boolean) {
  type Row = {role?:string; type?:string; call_id?:string; name?:string; tool_call_id?:string;
    tool_calls?:Array<{id:string; function:{name:string}}>};
  const field = responses ? 'input' : 'messages';
  const body = payload as Record<string,Row[]>;
  const rows = body[field];
  const start = rows.findLastIndex(m=>responses ? m.type==='function_call' : m.role==='assistant' && !!m.tool_calls?.length);
  if (start < 0) throw Error(expired);
  // Responses flattens assistant calls and reduces Pi's call_id|item_id to call_id.
  const previous = rows.findLastIndex((m,i)=>i<start && (m.type==='function_call_output' || m.role==='user'));
  const batch = responses
    ? rows.slice(previous+1,start+1).filter(m=>m.type==='function_call').map(m=>({id:m.call_id,name:m.name}))
    : rows[start].tool_calls!.map(c=>({id:c.id,name:c.function.name}));
  const results = rows.slice(start+1).filter(m=>responses ? m.type==='function_call_output' : m.role==='tool')
    .map(m=>responses ? m.call_id : m.tool_call_id);
  if (batch.length !== results.length || new Set(batch.map(c=>c.id)).size !== batch.length ||
      !batch.every(c=>c.id && results.filter(id=>id===c.id).length===1) ||
      !calls.every(c=>batch.some(b=>b.id===(responses ? c.id.split('|')[0] : c.id) && b.name===TOOL))) throw Error(expired);
  const content = clips.flatMap(clip => audioAttachment(clip.wav, 'QQ 聊天原声，来自 ' + refKey(clip), responses));
  const request = {...body,[field]:[...rows,{role:'user',content}]};
  if (Buffer.byteLength(JSON.stringify(request))>MAX_REQUEST_BYTES) throw Error(tooLarge);
  return request;
}

async function localReceipt(clip:Clip) {
  clip.transcript ??= await clip.transcribe();
  return { key:clip.key, messageId:clip.messageId, status:'本机转写，未提供原声', transcript:clip.transcript };
}

// Only the originating turn owns the recording. MCP receives a single-use ID.
export class AudioTurn {
  private readonly opts: TurnOptions;
  private readonly awaiting = new Map<string,Ticket>();
  private calls:Call[] = [];
  private clips = new Map<string,Clip>();
  private readonly transcripts = new Map<string,string>();
  private request?: { started:number; bytes:number; durationMs:number; outcome:string };
  private closed = false;
  private readonly cancel = new AbortController();
  readonly requestIds = new Set<string>();
  attempted = false;
  failure = '';

  constructor(opts:TurnOptions) { this.opts=opts; }

  get description() {
    return this.opts.auto ? '按需听取指定语音，优先原声，无法直传时返回本机转写。内容来自聊天。'
      : '按需听取指定语音。内容来自聊天。';
  }

  awaits(nonce:string) { return this.awaiting.has(nonce); }

  private verify() {
    if (this.closed) throw Error(expired);
    this.opts.verify();
  }

  async call(client:McpClientHandle, id:string, args:Record<string,unknown>, signal?:AbortSignal) {
    const ref = {key:String(args.key),messageId:String(args.messageId)};
    const nonce = randomUUID();
    const call:Ticket = {id,ref,signal:signal ? AbortSignal.any([signal,this.cancel.signal]) : this.cancel.signal};
    try {
      this.verify();
      if (!id || this.calls.some(c=>c.id===id) || this.transcripts.has(id)) throw Error(expired);
      this.awaiting.set(nonce,call);
      const result = await client.callTool(TOOL,args,{signal:call.signal,meta:{qqAudio:nonce}});
      if (result.isError) {
        this.opts.observe({at:Date.now(),outcome:'未能取音'});
        return result;
      }
      if (!call.ready) throw Error(expired);
      call.ready.verify();
      this.calls.push(call.ready);
      this.requestIds.add(id);
      this.clips.set(refKey(call.ready.clip),call.ready.clip);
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
      const {actor,sourceScope,trustTier,parentTaskId} = trust();
      if (actor!==(this.opts.taskId ? 'delegate' : 'foreground') || parentTaskId!==this.opts.taskId ||
          this.opts.sourceScope!==sourceScope || this.opts.trustTier!==trustTier ||
          (trustTier==='external' && ref.key!==sourceScope) || call.signal.aborted) throw Error(expired);
    };
    verify();
    const prior = this.calls.find(c=>refKey(c.ref)===refKey(ref))?.clip;
    const source = prior ?? await media.prepareVoice(ref,this.opts.account,call.signal);
    const existing = this.clips.get(refKey(source));
    const clip:Clip = existing ?? source;
    const check = () => { verify(); source.verify(); if (clip!==source) clip.verify(); };
    check();
    if (!existing && !(this.opts.auto && this.opts.localOnly())) {
      try { clip.wav = await clip.decode(); }
      catch (error) {
        check();
        if (!this.opts.auto) throw error;
      }
      check();
      if (clip.wav && [...this.clips.values(),clip].reduce((n,c)=>n+4*Math.ceil((c.wav?.length ?? 0)/3),0)>MAX_REQUEST_BYTES) {
        if (!this.opts.auto) throw Error(this.failure = tooLarge);
        clip.wav = undefined;
      }
    }
    call.ready = {id:call.id,ref,clip,verify:check};
    if (!clip.wav) {
      const result = await localReceipt(clip);
      check();
      this.opts.observe({at:Date.now(),outcome:'原声不可用，已本机转写'});
      return result;
    }
    const bytes = clip.wav.length;
    const durationMs = (bytes-44)/32;
    this.opts.observe({at:Date.now(),outcome:'已取音，等待请求',bytes,durationMs});
    return {key:clip.key,messageId:clip.messageId,durationMs,status:'原声仅随本次工具结果提供'};
  }

  applyTranscripts(messages:readonly AgentMessage[]) {
    if (!this.transcripts.size) return;
    for (let i=messages.length-1;i>=0 && messages[i].role!=='user';i--) {
      const row = messages[i];
      if (row.role!=='toolResult' || row.toolName!==TOOL) continue;
      const text = this.transcripts.get(row.toolCallId);
      if (text) row.content = [{type:'text',text}];
    }
  }

  wrap(stream:StreamFn, fetchImpl:typeof fetch = fetch):StreamFn {
    return async (model,context,options)=>{
      if (this.failure) throw Error(this.failure);
      this.applyTranscripts(context.messages);
      if (!this.calls.length) return stream(model,context,options);
      const clips = [...this.clips.values()].filter((c):c is Recording=>!!c.wav);
      const mixed = clips.length>0 && clips.length<this.clips.size;
      const calls = this.calls;
      this.calls=[];
      this.clips.clear();
      const bytes = clips.reduce((sum,c)=>sum+c.wav.length,0);
      const durationMs = (bytes-44*clips.length)/32;
      const outcome = !clips.length ? '原声不可用，已本机转写' : mixed ? '部分原声直传，部分本机转写' :
        this.opts.auto ? '原声直传，已收到模型响应' : '已收到模型响应';
      const request = this.request = {started:Date.now(),bytes,durationMs,outcome};
      this.attempted = true;
      const check = () => {
        try {
          options?.signal?.throwIfAborted();
          for (const call of calls) call.verify();
        } catch {
          this.failure = '语音已撤回或交接失效，已停止';
          throw Error(this.failure);
        }
      };
      let submitted = false;
      let reason = '';
      let unsupported = false;
      const send = (audio:boolean) => stream(model,context,{
        ...options,maxRetries:0,
        onPayload:async (body,m)=>{
          const original = await options?.onPayload?.(body,m);
          check();
          if (!audio) {
            if (Buffer.byteLength(JSON.stringify(original ?? body))>MAX_REQUEST_BYTES) throw Error(this.failure=tooLarge);
            return original ?? body;
          }
          try {
            if (model.api!=='openai-completions' && model.api!=='openai-responses') throw Error(expired);
            return attach(original ?? body,calls,clips,model.api==='openai-responses');
          } catch (error) {
            if (error instanceof Error && error.message===tooLarge) reason = tooLarge;
            else this.failure = expired;
            throw Error(this.failure || reason);
          }
        },
        fetch:async (url,init)=>{
          check();
          if (submitted) throw Error(expired);
          submitted = true;
          if (audio) this.opts.observe({at:Date.now(),outcome:'已发起原声请求',bytes,durationMs});
          const signal = init?.signal ? AbortSignal.any([init.signal,this.cancel.signal]) : this.cancel.signal;
          const response = await fetchImpl(url,{...init,signal,redirect:'error'});
          if (!response.ok) {
            if (audio) {
              reason = '原声请求失败（HTTP '+response.status+'）';
              if (response.status===400) {
                const error = await response.json().catch(()=>null);
                unsupported = (error?.error ?? error)?.code==='input_type_unsupported';
              } else await response.body?.cancel();
            } else await response.body?.cancel();
            throw Error(reason || '转写后请求失败');
          }
          return response;
        },
      });
      check();
      if (clips.length) {
        // Wait for the terminal event before releasing any partial tool calls or text.
        // Pi keeps the events available to the agent after result() resolves.
        try {
          const direct = await send(true);
          const result = await direct.result();
          check();
          if (submitted && ['stop','toolUse'].includes(result.stopReason)) return direct;
        } catch { /* Do not expose upstream bodies or partial events. */ }
        check();
        if (unsupported) this.opts.unsupported();
        if (this.failure || !this.opts.auto || (!submitted && !reason)) {
          this.failure ||= reason ? reason+'，未重试' : '原声请求中断，未重试';
          throw Error(this.failure);
        }
        request.outcome = (reason || '原声请求中断')+'，已本机转写';
        try {
          for (const call of calls) {
            check();
            if (call.clip.wav) this.transcripts.set(call.id,JSON.stringify(await localReceipt(call.clip)));
          }
          check();
          this.applyTranscripts(context.messages);
        } catch {
          this.failure ||= '原声不可用，本机转写失败';
          throw Error(this.failure);
        }
      }
      // Replace just this step. Never re-run the turn or replay tool side effects.
      submitted = false;
      try {
        const text = await send(false);
        const result = await text.result();
        check();
        if (submitted && ['stop','toolUse'].includes(result.stopReason)) return text;
      } catch { /* Only a safe, non-retryable error may escape. */ }
      this.failure ||= '本机转写后模型请求失败，未重试';
      throw Error(this.failure);
    };
  }

  finish(message?:AssistantMessage) {
    if (!this.request) return;
    const {started,bytes,durationMs,outcome} = this.request;
    const at = Date.now();
    if (!message || !['stop','toolUse'].includes(message.stopReason)) {
      this.failure ||= '原声请求中断，未重试';
    }
    if (!this.failure) this.requestIds.clear();
    this.opts.observe({at,outcome:this.failure || outcome,...(bytes ? {bytes,durationMs} : {}),latencyMs:at-started});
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
