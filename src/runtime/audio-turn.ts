import { randomUUID } from 'node:crypto';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import type { QQMediaService } from '../qq/media-service.ts';
import type { TrustTier } from './brain.ts';
import type { McpClientHandle } from './mcp-client.ts';

type Ref = { key:string; messageId:string };
type Voice = Awaited<ReturnType<QQMediaService['prepareVoice']>>;
type Clip = Voice & { wav?:Buffer; transcript?:string; supplement?:'done'|'failed' };
type Source = { sourceScope:string; trustTier:TrustTier };
type Trust = () => Source & { actor:string; parentTaskId:number };
type Ticket = { id:string; ref:Ref; signal:AbortSignal; transcribe:boolean; ready?:Call };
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
  accepted?:()=>void;
  observe:(value:Observation)=>void;
};

const TOOL = 'qq_get_message_audio';
const MAX_REQUEST_BYTES = 50_000_000;
const expired = '本次语音交接已失效';
const tooLarge = '本批语音和上下文超过请求上限，未上传';
const refKey = (ref:Ref) => ref.key + '/' + ref.messageId;
const supplementHint = '。若没收到声音或听不清，可再调 qq_get_message_audio，沿用 key 和 messageId，加 transcribe=true 补查文字。';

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

function attach(payload:unknown, pending:Call[], clips:Recording[], responses:boolean, auto:boolean) {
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
      !pending.every(c=>batch.some(b=>b.id===(responses ? c.id.split('|')[0] : c.id) && b.name===TOOL))) throw Error(expired);
  const content = clips.flatMap(clip => audioAttachment(clip.wav, 'QQ 聊天原声，来自 ' + refKey(clip) +
    (auto && !clip.supplement ? supplementHint : ''), responses));
  const request = {...body,[field]:[...rows,{role:'user',content}]};
  if (Buffer.byteLength(JSON.stringify(request))>MAX_REQUEST_BYTES) throw Error(tooLarge);
  return request;
}

async function localReceipt(clip:Clip, supplement=false) {
  clip.transcript ??= await clip.transcribe();
  return { key:clip.key, messageId:clip.messageId, status:supplement ? '本机补充转写' : '本机转写，未提供原声', transcript:clip.transcript };
}

// Only the originating turn owns the recording. MCP receives a single-use ID.
export class AudioTurn {
  private readonly opts: TurnOptions;
  private readonly awaiting = new Map<string,Ticket>();
  private baseSchema?:Record<string,unknown>;
  // Only new calls must match the latest tool batch. Earlier calls have already
  // passed that check, but their source and permission must remain valid.
  private pending:Call[] = [];
  private listening:Call[] = [];
  private inFlight:Call[] = [];
  private readonly transcripts = new Map<string,string>();
  private request?: { started:number; bytes:number; durationMs:number; outcome:string };
  private closed = false;
  private readonly cancel = new AbortController();
  readonly requestIds = new Set<string>();
  attempted = false;
  failure = '';

  constructor(opts:TurnOptions) { this.opts=opts; }

  get description() {
    return '按需听取聊天语音，可按原消息号重听。';
  }

  parameters(schema:Record<string,unknown>) {
    if (!this.opts.auto) return schema;
    this.baseSchema = schema;
    return {...schema, properties:{...schema.properties as object, transcribe:{type:'boolean'}}};
  }

  // Pi needs a stable schema for validation. Expose the optional argument
  // only alongside recordings that have not yet been transcribed on demand.
  private modelContext(context:TranscriptContext, clips?:Recording[]):TranscriptContext {
    const parameters = this.baseSchema;
    if (!parameters || clips?.some(clip=>!clip.supplement)) return context;
    return {...context, messages:context.messages.map(row=>row.role==='system' && row.toolsAdded
      ? {...row,toolsAdded:row.toolsAdded.map(tool=>tool.name===TOOL ? {...tool,parameters} : tool)} : row)};
  }

  awaits(nonce:string) { return this.awaiting.has(nonce); }

  private clips() {
    return new Map([...this.listening,...this.inFlight,...this.pending].map(({clip})=>[refKey(clip),clip]));
  }

  private verify() {
    if (this.closed) throw Error(expired);
    this.opts.verify();
  }

  async call(client:McpClientHandle, id:string, args:Record<string,unknown>, signal?:AbortSignal) {
    const ref = {key:String(args.key),messageId:String(args.messageId)};
    const nonce = randomUUID();
    const call:Ticket = {id,ref,transcribe:args.transcribe===true,
      signal:signal ? AbortSignal.any([signal,this.cancel.signal]) : this.cancel.signal};
    try {
      this.verify();
      if (!id || this.requestIds.has(id) || this.listening.some(c=>c.id===id) || this.transcripts.has(id)) throw Error(expired);
      this.awaiting.set(nonce,call);
      const result = await client.callTool(TOOL,ref,{signal:call.signal,meta:{qqAudio:nonce}});
      if (result.isError) {
        this.opts.observe({at:Date.now(),outcome:'未能取音'});
        return result;
      }
      if (!call.ready) throw Error(expired);
      call.ready.verify();
      this.pending.push(call.ready);
      this.requestIds.add(id);
      return result;
    } catch (error) {
      this.opts.observe({at:Date.now(),outcome:'未能取音'});
      throw error;
    } finally { this.awaiting.delete(nonce); }
  }

  // ACP does not forward an MCP audio block. The proxy returns only a receipt
  // and the next session/prompt consumes the audio in the same agent turn.
  async receiveAcp(ref: Ref, trust: Trust, media: QQMediaService, transcribe: boolean, signal: AbortSignal) {
    const id = randomUUID();
    const call: Ticket = { id, ref, transcribe, signal: AbortSignal.any([signal, this.cancel.signal]) };
    this.awaiting.set(id, call);
    const receipt = await this.receive(id, ref, trust, media);
    if (!call.ready) throw Error(expired);
    call.ready.verify();
    if (!call.ready.clip.wav || transcribe) {
      if (transcribe) this.opts.observe({at:Date.now(),outcome:'原声直传，已补充转写'});
      return receipt;
    }
    this.pending.push(call.ready);
    return { ...receipt, status:'原声取回，先结束本次回答，等待同轮音频后再决定回复。' };
  }

  async takeAcp() {
    if (this.pending.length || this.inFlight.length) this.verify();
    if (this.inFlight.length) {
      this.opts.accepted?.();
      this.listening.push(...this.inFlight);
      this.inFlight = [];
      this.opts.observe({at:Date.now(),outcome:'ACP 原声请求已完成'});
    }
    const blocks: Array<{type:'text';text:string} | {type:'audio';mimeType:string;data:string}> = [];
    const seen = new Set<string>();
    for (const call of this.pending) {
      call.verify();
      const clip = call.clip;
      const key = refKey(clip);
      if (!clip.wav || seen.has(key)) continue;
      seen.add(key);
      blocks.push({type:'text',text:'QQ 聊天原声，来自 ' + key + silenceNote(clip.wav) +
        (this.opts.auto ? supplementHint : '')}, {type:'audio',mimeType:'audio/wav',data:clip.wav.toString('base64')});
    }
    this.inFlight = this.pending;
    this.pending = [];
    if (blocks.length) this.opts.observe({at:Date.now(),outcome:'已发起 ACP 原声请求'});
    return blocks;
  }

  async rejectAcp(error: unknown) {
    this.verify();
    const rejected = /input_type_unsupported|(?:unsupported|not supported|not accept|invalid).{0,50}audio|audio.{0,60}(?:unsupported|not supported|not allowed|invalid|does not support)|不支持.{0,10}音频/i;
    const blocks: Array<{type:'text';text:string}> = [];
    if (!this.inFlight.length || !rejected.test(String(error))) return blocks;
    this.opts.unsupported();
    this.opts.observe({at:Date.now(),outcome:'ACP 拒收原声'});
    if (!this.opts.auto) return blocks;
    for (const call of this.inFlight) {
      call.verify();
      const reply = await localReceipt(call.clip);
      call.verify();
      blocks.push({type:'text',text:JSON.stringify(reply)});
    }
    this.inFlight = [];
    this.opts.observe({at:Date.now(),outcome:'ACP 拒收原声，已本机转写'});
    return blocks;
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
    if (call.transcribe) {
      const heard = [...this.listening, ...this.inFlight].find(c=>refKey(c.ref)===refKey(ref) || refKey(c.clip)===refKey(ref));
      if (!this.opts.auto || !heard) throw Error('请先用 qq_get_message_audio 听取这条语音');
      const check = () => { verify(); heard.verify(); };
      check();
      const result = await localReceipt(heard.clip,true).catch(()=>{
        check();
        heard.clip.supplement = 'failed';
        throw Error('本机补充转写失败，原声仍随本轮提供');
      });
      check();
      heard.clip.supplement = 'done';
      call.ready = {id:call.id,ref,clip:heard.clip,verify:check};
      return result;
    }
    const prior = this.pending.find(c=>refKey(c.ref)===refKey(ref))?.clip;
    const source = prior ?? await media.prepareVoice(ref,this.opts.account,call.signal);
    const clips = this.clips();
    const existing = clips.get(refKey(source));
    const clip:Clip = existing ?? source;
    const verifySource = source.verify;
    const check = () => { verify(); verifySource(); if (verifySource!==clip.verify) clip.verify(); };
    check();
    if (!existing && !(this.opts.auto && this.opts.localOnly())) {
      try { clip.wav = await clip.decode(); }
      catch (error) {
        check();
        if (!this.opts.auto) throw error;
      }
      check();
      if (clip.wav && [...clips.values(),clip].reduce((n,c)=>n+4*Math.ceil((c.wav?.length ?? 0)/3),0)>MAX_REQUEST_BYTES) {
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
    return {key:clip.key,messageId:clip.messageId,durationMs,status:'取音当轮持续附带原声，后续回合可按消息号重听'};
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
      if (this.closed && this.attempted) throw Error(this.failure=expired);
      this.applyTranscripts(context.messages);
      if (!this.pending.length && !this.listening.length) return stream(model,this.modelContext(context),options);
      const pending = this.pending;
      const calls = [...this.listening,...pending];
      const clips = [...this.clips().values()].filter((c):c is Recording=>!!c.wav);
      const mixed = clips.length>0 && calls.some(c=>!c.clip.wav);
      this.pending=[];
      this.listening=[];
      const bytes = clips.reduce((sum,c)=>sum+c.wav.length,0);
      const durationMs = (bytes-44*clips.length)/32;
      let outcome = this.opts.auto ? '原声直传，已收到模型响应' : '已收到模型响应';
      if (!clips.length) outcome = '原声不可用，已本机转写';
      else if (clips.some(c=>c.supplement==='failed')) outcome = '原声直传，补充转写失败';
      else if (mixed) outcome = '部分原声直传，部分本机转写';
      else if (clips.some(c=>c.supplement==='done')) outcome = '原声直传，已补充转写';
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
      const send = (audio:boolean) => stream(model,this.modelContext(context,audio ? clips : undefined),{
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
            return attach(original ?? body,pending,clips,model.api==='openai-responses',this.opts.auto);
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
          if (submitted && ['stop','toolUse'].includes(result.stopReason)) {
            // Only a successful upload may carry forward. Fallback consumes
            // all audio receipts as text without retrying any recording.
            this.opts.accepted?.();
            this.listening = calls.filter(c=>c.clip.wav);
            return direct;
          }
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
    if (this.pending.length) {
      this.attempted = true;
      this.failure ||= '语音交接失效，未上传';
      this.opts.observe({at:Date.now(),outcome:this.failure});
    }
    this.finish();
    this.awaiting.clear();
    this.pending=[];
    this.listening=[];
    this.inFlight=[];
    this.transcripts.clear();
  }
}
