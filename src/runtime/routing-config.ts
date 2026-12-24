import type { CompanionConfig, ReasoningEffort } from '../config.ts';
import type { BrainEngineId, BrainProfileConfig as Profile } from './brain.ts';

export const scenes = ['foreground', 'delegate', 'solo', 'evolution', 'memory', 'gate', 'drawing'] as const;
export type Scene = typeof scenes[number];
type QuotaAction = 'use' | 'next' | 'pause';
export interface RoutePolicy {
  reserve5hPct: number;
  reserveWeeklyPct: number;
  onLow: QuotaAction;
  onUnknown: QuotaAction;
  autoReturn: boolean;
  retries: number;
  retryDelayMs: number;
}
export interface RouteStep { profile: Profile; policy: RoutePolicy }
interface RouteChain { policy: RoutePolicy; fallbacks: RouteStep[]; configError?: string }
export type RouteChains = Partial<Record<Scene, RouteChain>>;
export interface SceneConfig extends RouteChain {
  primary: Profile | null;
  resolved: Profile;
  inherit?: Scene;
}

export const defaultPolicy: Readonly<RoutePolicy> = {
  reserve5hPct: 0, reserveWeeklyPct: 0, onLow: 'next', onUnknown: 'use',
  autoReturn: true, retries: 0, retryDelayMs: 1000,
};
const drawing: Profile = {engine:'agy',providerId:'',model:'image-generator',reasoningEffort:'low'};
export const isAgy = (engine: BrainEngineId) => engine === 'agy' || engine === 'agy-acp';
export const sameProfile = (a: Profile, b: Profile) => a.engine === b.engine && a.providerId === b.providerId &&
  a.model === b.model && a.reasoningEffort === b.reasoningEffort;

export function protocolFor(cfg: CompanionConfig, profile: Profile) {
  if (profile.engine === 'agy') return 'print';
  if (profile.engine !== 'native') return 'acp';
  const provider = cfg.llmProviders.providers.find(p => p.id === profile.providerId);
  return provider?.wireApi ?? 'openai-completions';
}
export function profileKey(cfg: CompanionConfig, p: Profile) {
  return JSON.stringify([p.engine, p.providerId, protocolFor(cfg, p), p.model]);
}
export function channelCatalog(cfg: CompanionConfig) {
  return [
    ...cfg.llmProviders.providers.map(p => ({
      id:p.id, name:p.name, kind:'api' as const, enabled:p.enabled !== false, wireApi:p.wireApi,
      engines:['native','grok'],
    })),
    { id:'agy', name:'agy', kind:'agy' as const, enabled:cfg.brain.agyEnabled !== false, engines:['agy-acp','agy'] },
    { id:'grok', name:'Grok', kind:'grok' as const, enabled:cfg.brain.grokEnabled !== false, engines:['grok'] },
  ];
}

export function channelError(cfg: CompanionConfig, profile: Profile): string {
  if (isAgy(profile.engine)) return cfg.brain.agyEnabled === false ? 'agy 渠道已停用' : '';
  if (profile.engine === 'grok') {
    if (cfg.brain.grokEnabled === false) return 'Grok 渠道已停用';
    if (!profile.providerId) return '';
  }
  const p = cfg.llmProviders.providers.find(p => p.id === profile.providerId);
  return !p ? '未找到供应商「' + profile.providerId + '」' : p.enabled === false ? '供应商已停用「' + p.id + '」' : '';
}

// The historical primary fields remain the only stored copy. Inheritance never
// pulls another scene's fallback chain, retry counters or quota policy.
export function sceneConfig(cfg: CompanionConfig, scene: Scene): SceneConfig {
  const brain = cfg.brain;
  const gate = cfg.decisionGate;
  const policy = {...defaultPolicy};
  let primary: Profile | null;
  let inherit: Scene | undefined;
  let legacy: Profile | null = null;
  switch (scene) {
    case 'foreground': primary = brain.foreground; break;
    case 'delegate': primary = brain.delegate; inherit = 'foreground'; break;
    case 'solo': primary = cfg.autonomy.freeSolo.brain; inherit = 'delegate'; break;
    case 'evolution':
      primary = brain.evolution;
      policy.reserve5hPct = cfg.evolution.reserve5hPct;
      policy.reserveWeeklyPct = cfg.evolution.reserveWeeklyPct;
      if (isAgy(primary.engine) && brain.fallback && !isAgy(brain.fallback.engine)) legacy = brain.fallback;
      break;
    case 'memory': {
      const mem = cfg.autonomy.routines.memory_consolidate;
      inherit = 'delegate';
      const base = brain.delegate ?? brain.foreground;
      primary = mem.providerId || mem.model || mem.engine ? {
        engine:mem.engine ?? (mem.providerId ? 'native' : base.engine),
        providerId:mem.engine ? mem.providerId : mem.providerId || base.providerId,
        model:mem.model || base.model,
        reasoningEffort:mem.reasoningEffort || (mem.providerId ? 'none' : base.reasoningEffort),
      } : null;
      break;
    }
    case 'gate':
      primary = {engine:'native',providerId:gate.providerId,model:gate.model,reasoningEffort:gate.reasoningEffort ?? 'minimal'};
      if (gate.fallbackModel && gate.fallbackModel !== gate.model) legacy = {...primary,model:gate.fallbackModel};
      break;
    case 'drawing': primary = drawing; break;
  }
  const resolved = primary ?? (inherit === 'delegate' ? brain.delegate : null) ?? brain.foreground;
  const chain = brain?.routes?.[scene] ?? {policy, fallbacks:legacy ? [{profile:legacy,policy:{...defaultPolicy}}] : []};
  return {primary,resolved,inherit,...chain};
}

function object(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('路由配置需要对象');
  return value as Record<string,unknown>;
}
function readPolicy(value: unknown, base: RoutePolicy = defaultPolicy): RoutePolicy {
  const input = object(value ?? {});
  const out = {...base};
  for (const name of ['reserve5hPct','reserveWeeklyPct','retries','retryDelayMs'] as const) {
    if (!Object.hasOwn(input,name)) continue;
    const max = name === 'retries' ? 5 : name === 'retryDelayMs' ? 60000 : 100;
    const n = input[name];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > max) throw Error(name + ' 超出范围');
    out[name] = n;
  }
  for (const name of ['onLow','onUnknown'] as const) {
    const action = input[name];
    if (action === undefined) continue;
    if (action !== 'next' && action !== 'use' && action !== 'pause') throw Error('无效的额度策略');
    out[name] = action;
  }
  if (input.autoReturn !== undefined) {
    if (typeof input.autoReturn !== 'boolean') throw Error('无效的恢复策略');
    out.autoReturn = input.autoReturn;
  }
  return out;
}
function readProfile(value: unknown, scene: Scene): Profile {
  const {engine,providerId='',model,reasoningEffort} = object(value);
  if (engine !== 'native' && engine !== 'grok' && engine !== 'agy' && engine !== 'agy-acp') throw Error('未知引擎');
  if (typeof providerId !== 'string' || (providerId && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(providerId)) ||
      (isAgy(engine) && providerId) || (engine === 'native' && !providerId)) throw Error('渠道和引擎不匹配');
  if (typeof model !== 'string' || !model.trim() || model.length > 120 || /[\r\n\0]/.test(model)) throw Error('无效的模型 ID');
  if (typeof reasoningEffort !== 'string' || !/^(none|minimal|low|medium|high|xhigh|max)$/.test(reasoningEffort)) {
    throw Error('无效的思考档位');
  }
  if (scene === 'gate' && engine !== 'native') throw Error('门禁需要兼容决策协议的 API 渠道');
  if (scene === 'drawing' && (engine !== 'agy' || model !== drawing.model)) throw Error('当前绘图只支持 agy image-generator');
  return {engine,providerId,model:model.trim(),reasoningEffort:reasoningEffort as ReasoningEffort};
}
function readChain(scene: Scene, input: Record<string,unknown>, base?: RouteChain): RouteChain {
  const policy = readPolicy(input.policy,base?.policy);
  if (input.fallbacks === undefined) return {policy,fallbacks:base?.fallbacks ?? []};
  if (!Array.isArray(input.fallbacks)) throw Error('备用链需要数组');
  const fallbacks = input.fallbacks.map(item => {
    const entry = object(item);
    return {profile:readProfile(entry.profile,scene),policy:readPolicy(entry.policy)};
  });
  return {policy,fallbacks};
}

export function loadRouteChains(value: unknown): RouteChains {
  const out: RouteChains = {};
  if (!value || typeof value !== 'object') return out;
  for (const scene of scenes) {
    const chain = (value as Record<string,unknown>)[scene];
    if (chain == null) continue;
    try {
      const entry = object(chain);
      if (entry.configError) throw Error('请重新保存该场景的配置');
      out[scene] = readChain(scene,entry);
    } catch (error) {
      // Keep management and unrelated scenes available without silently dropping a quota guard.
      out[scene] = { policy:{...defaultPolicy}, fallbacks:[], configError: scene + ' 配置错误，' + (error as Error).message };
    }
  }
  return out;
}

function setPrimary(cfg: CompanionConfig, scene: Scene, p: Profile | null) {
  if (!p && !['delegate','memory','solo'].includes(scene)) throw Error('该场景需要主模型');
  switch (scene) {
    case 'foreground':
      cfg.brain.foreground = p!;
      if (p!.engine === 'grok') Object.assign(cfg.grok,{providerId:p!.providerId,model:p!.model,reasoningEffort:p!.reasoningEffort});
      break;
    case 'delegate': cfg.brain.delegate = p; break;
    case 'solo': cfg.autonomy.freeSolo.brain = p; break;
    case 'evolution': cfg.brain.evolution = p!; break;
    case 'memory':
      Object.assign(cfg.autonomy.routines.memory_consolidate,p ?? {engine:undefined,providerId:'',model:'',reasoningEffort:''});
      break;
    case 'gate':
      Object.assign(cfg.decisionGate,{providerId:p!.providerId,model:p!.model,reasoningEffort:p!.reasoningEffort});
      break;
    case 'drawing': break;
  }
}

export function withRouting(cfg: CompanionConfig, value: unknown) {
  const input = object(value);
  const patches = object(input.scenes ?? {});
  const next = structuredClone(cfg);
  const routes = next.brain.routes ??= {};
  for (const key of ['agyEnabled','grokEnabled'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw Error('渠道启用状态无效');
    next.brain[key] = input[key];
  }
  for (const key of ['agyCli','grokCli'] as const) {
    const path = input[key];
    if (path === undefined) continue;
    if (typeof path !== 'string' || !path.trim() || /[\r\n\0]/.test(path)) throw Error('CLI 路径无效');
    next.brain[key] = path.trim();
    if (key === 'grokCli') next.grok.cli = path.trim();
  }
  if (Object.keys(patches).some(key => !scenes.includes(key as Scene))) throw Error('未知的使用场景');
  for (const scene of scenes) {
    if (!Object.hasOwn(patches,scene)) continue;
    const patch = object(patches[scene]);
    const chain = readChain(scene,patch,sceneConfig(next,scene));
    if (patch.primary !== undefined) setPrimary(next,scene,patch.primary === null ? null : readProfile(patch.primary,scene));
    routes[scene] = chain;
    const seen = new Set<string>();
    for (const p of [sceneConfig(next,scene).resolved,...chain.fallbacks.map(x=>x.profile)]) {
      const key = profileKey(next,p);
      if (seen.has(key)) throw Error('同一场景不可重复选择相同渠道和模型');
      seen.add(key);
      if (p.providerId && !next.llmProviders.providers.some(c => c.id === p.providerId)) throw Error('找不到供应商 ' + p.providerId);
    }
    if (scene === 'evolution') {
      next.brain.fallback = chain.fallbacks[0]?.profile ?? null;
      next.evolution.reserve5hPct = chain.policy.reserve5hPct;
      next.evolution.reserveWeeklyPct = chain.policy.reserveWeeklyPct;
    }
    if (scene === 'gate') {
      const first = chain.fallbacks[0]?.profile;
      next.decisionGate.fallbackModel = first?.providerId === next.decisionGate.providerId ? first.model : '';
    }
  }
  return next;
}
