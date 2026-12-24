import { setTimeout as delay } from 'node:timers/promises';
import type { CompanionConfig } from '../config.ts';
import { NonRetryableTurnError, type BrainProfileConfig as Profile, type BrainRuntime, type BrainTurnResult } from './brain.ts';
import { fetchAgyUsage, type AgyUsageSnapshot } from './drivers/agy-brain.ts';
import { channelError, isAgy, profileKey, protocolFor, sceneConfig, type RouteStep, type Scene } from './routing-config.ts';

type State = 'selected' | 'running' | 'ok' | 'failed' | 'paused' | 'canceled';
type Observation = {profile:Profile; index:number; status:State; reason:string; at:number};
type Options = {
  override?:Partial<Profile>;
  ignoreQuota?:boolean;
  initialize?:boolean;
  pinned?:boolean;
  onQuota?:(value:AgyUsageSnapshot)=>void;
};
interface Chain {
  scene:Scene;
  steps:RouteStep[];
  key:string;
  order:number[];
  options:Options;
}
type Selection = {profile:Profile; index:number; reason:string};
export type RoutePlan = Selection & ({ok:true; chain:Chain} | {ok:false; wakeAt:number});
type Capability = 'tools' | 'text' | 'image' | 'audio' | 'resume';
type Evidence = Partial<Record<Capability,'supported'|'unsupported'|'unknown'>>;

function failure(error:unknown) {
  const text = String(error);
  if (/\b(?:401|403)\b|logged out|unauthenticated|login required|登录失效/i.test(text)) return '身份验证失败';
  if (/model_not_found|\b404\b|unknown model|未找到模型/i.test(text)) return '模型不可用';
  if (/\b429\b|quota|额度耗尽|rate.limit/i.test(text)) return '额度或频率限制';
  if (/\b(?:5\d\d|408)\b|timeout|timed out|ECONN|EAI_AGAIN|fetch failed|network|超时|网络/i.test(text)) return '临时连接故障';
  return '调用失败';
}

// Once a tool was dispatched its effect may be irreversible even without a receipt.
// Never ask another model to replay such a turn, including on scheduler retries.
export async function runBrainAttempt(brain:BrainRuntime, run:()=>Promise<BrainTurnResult>) {
  let dispatched=false;
  const mark=(event?:{tool?:{prefetched?:boolean}})=>{ if (!event?.tool?.prefetched) dispatched=true; };
  brain.on?.('tool_call',mark);
  try {
    const result=await run();
    if (/^(error|failed|timeout)/.test(result.stopReason)) {
      if (result.record?.toolCalls?.some(t=>!t.prefetched)) dispatched=true;
      throw Error(result.record?.errorText || result.text || result.stopReason);
    }
    return result;
  } catch (error) {
    if (dispatched && !(error instanceof NonRetryableTurnError)) {
      throw new NonRetryableTurnError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  } finally { brain.off?.('tool_call',mark); }
}

export class ChannelRouter {
  private readonly config:()=>CompanionConfig;
  private readonly usage:typeof fetchAgyUsage;
  private readonly now:()=>number;
  private readonly lastUse = new Map<Scene,Observation>();
  private readonly sticky = new Map<Scene,{key:string;index:number}>();
  private readonly evidence = new Map<string,Evidence>();

  constructor(config:()=>CompanionConfig, usage=fetchAgyUsage, now=Date.now) {
    this.config=config;
    this.usage=usage;
    this.now=now;
  }

  last(scene:Scene) { return this.lastUse.get(scene); }
  acceptSelection(scene:Scene, staged:ChannelRouter) {
    const selected = staged.last(scene);
    if (selected) this.lastUse.set(scene, selected);
    this.reset(scene);
  }
  reset(scene:Scene) { this.sticky.delete(scene); }
  observe(profile:Profile, values:Evidence) {
    const key=profileKey(this.config(),profile);
    this.evidence.set(key,{...this.evidence.get(key),...values});
  }
  capabilities(p:Profile) {
    const cfg=this.config();
    return {model:p.model,engine:p.engine,protocol:protocolFor(cfg,p),
      values:{text:'unknown',tools:'unknown',image:'unknown',audio:'unknown',resume:'unknown',
        ...this.evidence.get(profileKey(cfg,p))}};
  }

  private record(scene:Scene, item:Selection, status:State, reason=item.reason) {
    this.lastUse.set(scene,{profile:item.profile,index:item.index,status,reason,at:this.now()});
  }

  async plan(scene:Scene, options:Options={}):Promise<RoutePlan> {
    const cfg=this.config();
    const {resolved,policy,fallbacks,configError}=sceneConfig(cfg,scene);
    if (configError) {
      const paused={ok:false as const,profile:resolved,index:0,reason:configError,wakeAt:this.now()+30*60_000};
      this.record(scene,paused,'paused');
      return paused;
    }
    const o=options.override;
    const engine=o?.engine ?? resolved.engine;
    const profile:Profile = {
      engine, model:o?.model || resolved.model, reasoningEffort:o?.reasoningEffort ?? resolved.reasoningEffort,
      providerId:isAgy(engine) ? '' : o?.providerId ?? (engine==='grok' && engine!==resolved.engine ? '' : resolved.providerId),
    };
    if (engine === 'native' && !profile.providerId) profile.providerId = cfg.llmProviders.providers[0]?.id || '';
    const pinnedStep = options.pinned && fallbacks.find(step => profileKey(cfg, step.profile) === profileKey(cfg, profile));
    const steps = [{profile,policy:pinnedStep ? pinnedStep.policy : policy}, ...options.pinned ? [] : fallbacks];
    const temporary = options.ignoreQuota || options.pinned || (o && Object.values(o).some(v=>v!==undefined));
    const key=temporary ? '' : JSON.stringify(steps);
    const saved=this.sticky.get(scene);
    const first=saved?.key===key ? saved.index : 0;
    const indices=steps.map((_,i)=>i);
    const order=[...indices.slice(first),...indices.slice(0,first)];
    return this.select({scene,steps,key,options,order},0,first ? '保持上次备用' : '');
  }

  private async select(chain:Chain, start:number, reason:string):Promise<RoutePlan> {
    const {scene,steps,options,order}=chain;
    const cfg=this.config();
    for (let cursor=start;cursor<order.length;cursor++) {
      const i=order[cursor];
      const {profile,policy}=steps[i];
      let problem=channelError(cfg,profile);
      let pause=false;
      let wakeAt=this.now()+30*60_000;
      if (!problem && !options.ignoreQuota &&
        (policy.reserve5hPct || policy.reserveWeeklyPct || policy.onUnknown!=='use')) {
        let snap:AgyUsageSnapshot|undefined;
        if (isAgy(profile.engine) && scene!=='drawing') {
          snap=await this.usage({cli:cfg.brain.agyCli,model:profile.model,
            min5hPct:policy.reserve5hPct,minWeeklyPct:policy.reserveWeeklyPct,cacheSec:60}).catch(()=>undefined);
          if (snap) options.onQuota?.(snap);
        }
        const group=snap?.ok ? snap.targetGroup : null;
        const low=group?.belowThreshold;
        const unknown=!group || (policy.reserve5hPct>0 && group.pct5h==null) ||
          (policy.reserveWeeklyPct>0 && group.pctWeekly==null) || (group.pct5h==null && group.pctWeekly==null);
        const action=low ? policy.onLow : unknown ? policy.onUnknown : 'use';
        if (action!=='use') {
          problem=low ? group?.warningText || '额度低于预留线' : '此渠道额度未知';
          pause=action==='pause';
          const times=[group?.reset5h,group?.resetWeekly].map(v=>Date.parse(v || '')).filter(t=>t>this.now());
          if (times.length) wakeAt=Math.min(...times)+60_000;
        }
      }
      if (!problem) {
        const plan={ok:true as const,chain,profile,index:i,reason};
        this.record(scene,plan,'selected');
        return plan;
      }
      reason=problem;
      if (pause || cursor===order.length-1) {
        const stopped={ok:false as const,profile,index:i,reason,wakeAt};
        this.record(scene,stopped,'paused');
        return stopped;
      }
    }
    throw Error('没有可用的渠道');
  }

  async run<T>(plan:RoutePlan, invoke:(profile:Profile,index:number)=>Promise<T>, signal?:AbortSignal):Promise<T> {
    if (!plan.ok) throw Error(plan.reason);
    const {chain}=plan;
    const {scene,steps,order}=chain;
    let selected=plan;
    for (;;) {
      const {profile,index}=selected;
      const {policy}=steps[index];
      const nextCursor=order.indexOf(index)+1;
      let cause='';
      for (let attempt=0;;attempt++) {
        try {
          signal?.throwIfAborted();
          if (attempt) await delay(policy.retryDelayMs,undefined,{signal});
          this.record(scene,selected,'running',attempt ? '重试 ' + attempt : selected.reason);
          const err=channelError(this.config(),profile);
          if (err) throw Error(err);
          const result=await invoke(profile,index);
          const turn=result as BrainTurnResult | undefined;
          if (/^cancel/.test(turn?.stopReason ?? '') || signal?.aborted) {
            this.record(scene,selected,'canceled');
            return result;
          }
          if (chain.options.initialize) {
            this.record(scene,selected,'selected');
            return result;
          }
          if (chain.key && index && steps.slice(0,index).some(step=>!step.policy.autoReturn)) {
            this.sticky.set(scene,{key:chain.key,index});
          } else if (chain.key) this.reset(scene);
          if (turn?.text) this.observe(profile,{text:'supported'});
          if (turn?.record?.toolCalls?.some(t=>!t.prefetched)) this.observe(profile,{tools:'supported'});
          this.record(scene,selected,'ok',attempt ? '重试成功' : selected.reason);
          return result;
        } catch (error) {
          const canceled=signal?.aborted || (error instanceof Error && error.name==='AbortError');
          cause=canceled ? '已取消' : failure(error);
          this.record(scene,selected,canceled?'canceled':'failed',cause);
          if (canceled || error instanceof NonRetryableTurnError) throw error;
          if (cause==='临时连接故障' && attempt<policy.retries) continue;
          if (nextCursor===order.length) throw error;
          break;
        }
      }
      const next=await this.select(chain,nextCursor,cause);
      if (!next.ok) throw Error(next.reason);
      selected=next;
    }
  }
}
