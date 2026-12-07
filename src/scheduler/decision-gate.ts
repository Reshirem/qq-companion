import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRoleCard, type CompanionConfig, type LlmProviderConfig } from '../config.ts';
import { describeAge, type ModelMessageView } from '../qq/model-view.ts';
import type { EvalStore, TurnUsage } from '../runtime/eval-store.ts';
import {
  callChatDecisionJson,
  callRoleProfileDistill,
  callSystemOneDecision,
  emptyUsage,
  resolveProviderUrls,
  ROLE_PROFILE_TEMPLATE_VERSION,
  type DecisionProviderCallResult,
  type SystemOneQuestion,
} from '../runtime/llm-providers.ts';

export type GateMode = 'hot' | 'cold';

export interface DecisionGateImage {
  mimeType: string;
  base64: string;
}

export interface DecisionGateInput {
  scopeKey: string;
  mode: GateMode;
  unreadCount: number;
  messages: ModelMessageView[];
  images?: DecisionGateImage[];
  lastAiReplyAgo: string;
  roleName: string;
}

export interface DecisionGateResult {
  ok: boolean;
  skipped: boolean;
  failOpen: boolean;
  dryRun: boolean;
  action: 'wake' | 'defer' | 'ignore' | 'bypass' | 'fail_open';
  confidence: number;
  shouldWake: boolean;
  shouldSuppress: boolean;
  shouldDefer: boolean;
  usedModel: string;
  usedFallback: boolean;
  reason: string;
  latencyMs: number;
}

export interface DecisionGateStats {
  evaluated: number;
  suppressed: number;
  deferred: number;
  woke: number;
  shadowIgnored: number;
  failOpen: number;
  fastPathIgnored: number;
}

export type RoleProfileChangeSource = 'role' | 'core' | 'config';

export interface RoleProfileCacheRecord {
  version: number;
  roleName: string;
  contentHash: string;
  coreHash: string;
  providerId: string;
  model: string;
  profileText: string;
  distilledAt: string;
}

export interface RoleProfileStatusSnapshot {
  enabled: boolean;
  state: 'disabled' | 'empty' | 'fresh' | 'stale' | 'pending';
  changedSources: RoleProfileChangeSource[];
  roleName: string;
  providerId: string;
  model: string;
  chars: number;
  distilledAt: string;
  profileText: string;
  lastError: string;
}

export interface DecisionGateOptions {
  rootDir?: string;
  getConfig: () => CompanionConfig;
  readActiveRole?: () => { roleName: string; roleContent: string };
  evalStore?: EvalStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const GROUP_WAKE_QUESTIONS: Record<string, SystemOneQuestion> = {
  addressed_or_relevant: {
    type: 'noul',
    instructions: '结合角色唤醒画像中的身份边界、高兴趣信号与禁区，重点看「新增未读」消息（含所附图片/表情），判断是否涉及角色、在接角色的话或值得角色自然搭话？',
  },
  action: {
    type: 'choice',
    instructions: '结合角色唤醒画像与当前场景（热群跟进或冷群观察），重点判断「新增未读」消息是否值得唤醒主模型看一眼',
    criteria: {
      ignore: '纯水群、日常寒暄、单发或互发表情包/斗图、命中【低兴趣/应忽略】题材或禁区、谈论模型/程序/额度等幕后话题但未叫角色、群友自顾自聊天、明确 @ 或回复其他群友/其他机器人的对话（不抢答），或话题已自然结束',
      defer: '群友话明显还没说完或正在找图补充，适合稍等几秒再看',
      wake: '新增未读中有人在接角色刚才的话（含表情接梗）、向角色追问/吐槽/求助、触发【身份与指代】试探，或在冷群/热群中明显命中【高兴趣/应唤醒】且自然适合搭话时选 wake',
    },
  },
  interest: {
    type: 'score',
    instructions: '综合角色唤醒画像中的高兴趣领域与回避禁区，评估新增未读对角色的参与价值',
    criteria: ['无关或应忽略', '一般', '明显值得参与'],
  },
};

const CHAT_GATE_SYSTEM_PROMPT = [
  '你是 QQ 群聊被动唤醒的轻量守门员，请结合角色唤醒画像与场景，重点根据「新增未读」判断是否值得唤醒主模型。',
  '只输出严格 JSON：{"action":"wake"|"defer"|"ignore","confidence":0.0到1.0,"reason":"15字内简述"}。',
  'ignore=纯水群/寒暄/纯表情斗图/命中低兴趣或禁区/幕后聊模型程序/明确@或回复别人/话题结束；defer=对方话还没说完适合稍等；wake=新增未读在接角色的话、向角色求助/试探，或明显命中高兴趣话题适合自然搭话。',
].join('\n');

function stripPlaceholders(text: string): string {
  return String(text ?? '')
    .replace(/\[(?:图片|动画表情|系统表情|表情(?::[^\]]*)?)\]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

function modelSupportsImages(modelId: string): boolean {
  const id = String(modelId ?? '').trim().toLowerCase();
  return Boolean(id) && !id.startsWith('jev-');
}

function buildAnonymizedContext(
  messages: readonly ModelMessageView[],
  maxMessages: number,
  unreadCount: number,
  nowMs: number,
): string {
  const ordered = [...messages].sort((a, b) => (a.time || 0) - (b.time || 0)).slice(-maxMessages);
  const aliases = new Map<string, string>();
  const msgAuthorAlias = new Map<string, string>();
  const selfUserIds = new Set<string>();
  let seq = 0;

  const labelForUser = (uidRaw: unknown, isSelf?: boolean, isOwner?: boolean): string => {
    const uid = String(uidRaw ?? '').trim();
    if (isSelf || (uid && selfUserIds.has(uid))) return '我方(角色)';
    if (!uid) return '某群友';
    if (!aliases.has(uid)) {
      seq += 1;
      aliases.set(uid, isOwner ? `群友${seq}(号主/主人)` : `群友${seq}`);
    }
    return aliases.get(uid)!;
  };

  for (const m of ordered) {
    if (m.isSelf && m.userId) selfUserIds.add(String(m.userId));
  }
  for (const m of ordered) {
    const who = labelForUser(m.userId || m.sender, m.isSelf, m.isOwner);
    if (m.messageId) msgAuthorAlias.set(m.messageId, who);
  }

  const entries: Array<{ line: string; isSelf: boolean }> = [];
  for (const m of ordered) {
    const who = labelForUser(m.userId || m.sender, m.isSelf, m.isOwner);
    const normalized = String(m.text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (!normalized) continue;
    const clean = normalized.length > 260 ? `${normalized.slice(0, 260)}…(长消息已截断)` : normalized;
    let replyTag = '';
    if (m.replyTo) {
      const targetAlias =
        (m.replyTo.messageId && msgAuthorAlias.get(m.replyTo.messageId)) ||
        (m.replyTo.userId ? labelForUser(m.replyTo.userId) : '');
      if (targetAlias) replyTag = ` [回复 ${targetAlias}]`;
    }
    const ageTag =
      m.time > 1_000_000_000_000 && nowMs >= m.time
        ? `[${describeAge(m.time, nowMs)}前] `
        : '';
    entries.push({ line: `${ageTag}${who}${replyTag}: ${clean}`, isSelf: Boolean(m.isSelf) });
  }

  const lines = entries.map((e) => e.line);
  if (unreadCount > 0 && entries.length > 0) {
    // Count backwards over non-self messages so the bot's own outgoing reply is never marked as unread.
    let remaining = unreadCount;
    let splitIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (!entries[i].isSelf) {
        remaining -= 1;
        splitIdx = i;
        if (remaining <= 0) break;
      }
    }
    if (splitIdx > 0) lines.splice(splitIdx, 0, '--- 以下为新增未读 ---');
  }

  let block = lines.join('\n');
  while (block.length > 2200 && lines.length > 1) {
    lines.shift();
    block = lines.join('\n');
  }
  return block.slice(-2200);
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readProfileCacheFile(filePath: string): RoleProfileCacheRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const profileText = typeof raw.profileText === 'string' ? raw.profileText.trim() : '';
    const roleName = typeof raw.roleName === 'string' ? raw.roleName.trim() : '';
    const contentHash = typeof raw.contentHash === 'string' ? raw.contentHash.trim() : '';
    if (!profileText || !roleName || !contentHash) return null;
    return {
      version: Number(raw.version) || 0,
      roleName,
      contentHash,
      coreHash: typeof raw.coreHash === 'string' ? raw.coreHash.trim() : '',
      providerId: typeof raw.providerId === 'string' ? raw.providerId.trim().toLowerCase() : '',
      model: typeof raw.model === 'string' ? raw.model.trim() : '',
      profileText,
      distilledAt: typeof raw.distilledAt === 'string' ? raw.distilledAt : '',
    };
  } catch {
    return null;
  }
}

function writeProfileCacheFile(filePath: string, data: RoleProfileCacheRecord): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

export class DecisionGate {
  private readonly rootDir: string;
  private readonly getConfig: () => CompanionConfig;
  private readonly readActiveRoleFn?: () => { roleName: string; roleContent: string };
  private readonly evalStore?: EvalStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly nowFn: () => number;
  private readonly profileCachePath: string;
  private roleProfileCache: RoleProfileCacheRecord | null;
  private roleProfileInFlight: Promise<{ ok: boolean; profileText: string; cached: boolean; stale: boolean; latencyMs: number; message: string }> | null = null;
  private lastProfileError = '';
  private stats: DecisionGateStats = {
    evaluated: 0,
    suppressed: 0,
    deferred: 0,
    woke: 0,
    shadowIgnored: 0,
    failOpen: 0,
    fastPathIgnored: 0,
  };

  constructor(options: DecisionGateOptions) {
    this.rootDir = options.rootDir ?? '';
    this.getConfig = options.getConfig;
    this.readActiveRoleFn = options.readActiveRole;
    this.evalStore = options.evalStore;
    this.fetchImpl = options.fetchImpl;
    this.nowFn = options.now ?? (() => Date.now());
    this.profileCachePath = this.rootDir ? path.join(this.rootDir, 'state', 'decision-role-profile.json') : '';
    this.roleProfileCache = this.profileCachePath ? readProfileCacheFile(this.profileCachePath) : null;
  }

  getStats(): DecisionGateStats {
    return { ...this.stats };
  }

  private readCurrentRole(): { roleName: string; roleContent: string } {
    if (this.readActiveRoleFn) {
      const res = this.readActiveRoleFn();
      return { roleName: String(res?.roleName ?? '').trim(), roleContent: String(res?.roleContent ?? '').trim() };
    }
    if (!this.rootDir) return { roleName: '', roleContent: '' };
    const cfg = this.getConfig();
    const roleName = cfg.activeRole.trim();
    if (!roleName) return { roleName: '', roleContent: '' };
    return { roleName, roleContent: readRoleCard(this.rootDir, cfg, roleName) };
  }

  private readCurrentCoreHash(): string {
    if (!this.rootDir) return '';
    try {
      let raw = fs.readFileSync(path.join(this.rootDir, 'prompts', 'core.md'), 'utf8');
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const trimmed = raw.trim();
      return trimmed ? sha256Hex(trimmed) : '';
    } catch {
      return '';
    }
  }

  private resolveProfileTarget(override?: { providerId?: string; model?: string }): { providerId: string; model: string } {
    const gate = this.getConfig().decisionGate;
    const providerId = (override?.providerId || gate.roleProfileProviderId || gate.providerId).trim().toLowerCase();
    const model = (override?.model || gate.roleProfileModel || 'gemini-4-argon').trim();
    return { providerId, model };
  }

  private computeChangedSources(
    cache: RoleProfileCacheRecord,
    contentHash: string,
    coreHash: string,
    providerId: string,
    model: string,
  ): RoleProfileChangeSource[] {
    const changed: RoleProfileChangeSource[] = [];
    if (cache.contentHash !== contentHash) changed.push('role');
    if (coreHash && cache.coreHash !== coreHash) changed.push('core');
    if (
      cache.version !== ROLE_PROFILE_TEMPLATE_VERSION ||
      cache.providerId !== providerId ||
      cache.model !== model
    ) {
      changed.push('config');
    }
    return changed;
  }

  getRoleProfileStatus(): RoleProfileStatusSnapshot {
    const gate = this.getConfig().decisionGate;
    const { roleName, roleContent } = this.readCurrentRole();
    const { providerId, model } = this.resolveProfileTarget();
    const cache = this.roleProfileCache;

    if (!gate.roleProfileEnabled) {
      return {
        enabled: false,
        state: 'disabled',
        changedSources: [],
        roleName,
        providerId,
        model,
        chars: 0,
        distilledAt: cache?.distilledAt || '',
        profileText: '',
        lastError: '',
      };
    }
    if (!roleName || !roleContent) {
      return {
        enabled: true,
        state: 'empty',
        changedSources: [],
        roleName,
        providerId,
        model,
        chars: 0,
        distilledAt: '',
        profileText: '',
        lastError: this.lastProfileError,
      };
    }
    const contentHash = sha256Hex(roleContent);
    const coreHash = this.readCurrentCoreHash();
    const sameRoleCache = cache && cache.roleName === roleName && cache.profileText ? cache : null;
    const changedSources = sameRoleCache
      ? this.computeChangedSources(sameRoleCache, contentHash, coreHash, providerId, model)
      : [];
    const isFresh = Boolean(sameRoleCache && changedSources.length === 0);
    return {
      enabled: true,
      state: isFresh ? 'fresh' : sameRoleCache ? 'stale' : 'pending',
      changedSources,
      roleName,
      providerId,
      model,
      chars: sameRoleCache ? [...sameRoleCache.profileText].length : 0,
      distilledAt: sameRoleCache?.distilledAt || '',
      profileText: sameRoleCache?.profileText || '',
      lastError: this.lastProfileError,
    };
  }

  /**
   * Read the cached role profile, or distill manually when `forceRefresh: true`.
   * Never auto-distills on role card / core.md edits (surfaces `stale` status for UI reminder instead),
   * and never falls back to raw role card body (keeps decision model safe from policy 400).
   */
  async getRoleProfile(options: {
    forceRefresh?: boolean;
    providerId?: string;
    model?: string;
  } = {}): Promise<{ ok: boolean; profileText: string; cached: boolean; stale: boolean; latencyMs: number; message: string }> {
    const cfg = this.getConfig();
    const gate = cfg.decisionGate;
    const forceRefresh = options.forceRefresh === true;
    if (!gate.roleProfileEnabled && !forceRefresh) {
      return { ok: true, profileText: '', cached: true, stale: false, latencyMs: 0, message: 'disabled' };
    }
    const { roleName, roleContent } = this.readCurrentRole();
    if (!roleName || !roleContent) {
      return { ok: false, profileText: '', cached: true, stale: false, latencyMs: 0, message: '未加载到活跃角色卡内容' };
    }

    const { providerId, model } = this.resolveProfileTarget(options);
    const contentHash = sha256Hex(roleContent);
    const coreHash = this.readCurrentCoreHash();
    const cache = this.roleProfileCache;
    const sameRoleCache = cache && cache.roleName === roleName && cache.profileText ? cache : null;
    if (!forceRefresh) {
      if (!sameRoleCache) {
        return { ok: true, profileText: '', cached: true, stale: false, latencyMs: 0, message: 'pending_manual' };
      }
      const changed = this.computeChangedSources(sameRoleCache, contentHash, coreHash, providerId, model);
      return {
        ok: true,
        profileText: sameRoleCache.profileText,
        cached: true,
        stale: changed.length > 0,
        latencyMs: 0,
        message: changed.length > 0 ? 'stale_cached' : 'cached',
      };
    }

    if (this.roleProfileInFlight) {
      return this.roleProfileInFlight;
    }

    const run = async () => {
      const staleFallback = sameRoleCache ? sameRoleCache.profileText : '';
      const provider = cfg.llmProviders.providers.find((p) => p.id === providerId);
      if (!provider) {
        this.lastProfileError = `找不到角色提炼供应商：${providerId}`;
        return { ok: false, profileText: staleFallback, cached: false, stale: Boolean(staleFallback), latencyMs: 0, message: this.lastProfileError };
      }

      const res = await callRoleProfileDistill({
        provider,
        model,
        roleName,
        roleContent,
        maxChars: 800,
        timeoutMs: 20_000,
        fetchImpl: this.fetchImpl,
      });
      if (res.ok && res.profileText) {
        const nextRecord: RoleProfileCacheRecord = {
          version: ROLE_PROFILE_TEMPLATE_VERSION,
          roleName,
          contentHash,
          coreHash,
          providerId,
          model: res.model,
          profileText: res.profileText,
          distilledAt: new Date(this.nowFn()).toISOString(),
        };
        this.roleProfileCache = nextRecord;
        this.lastProfileError = '';
        if (this.profileCachePath) {
          try {
            writeProfileCacheFile(this.profileCachePath, nextRecord);
          } catch {}
        }
        return {
          ok: true,
          profileText: res.profileText,
          cached: false,
          stale: false,
          latencyMs: res.latencyMs,
          message: `已提炼「${roleName}」唤醒画像（${[...res.profileText].length} 字）`,
        };
      }

      this.lastProfileError = res.message || '角色画像提炼失败';
      return {
        ok: false,
        profileText: staleFallback,
        cached: false,
        stale: Boolean(staleFallback),
        latencyMs: res.latencyMs,
        message: this.lastProfileError,
      };
    };

    const p = run();
    this.roleProfileInFlight = p;
    try {
      return await p;
    } finally {
      if (this.roleProfileInFlight === p) this.roleProfileInFlight = null;
    }
  }

  async testConnectivity(override: {
    providerId?: string;
    model?: string;
    timeoutMs?: number;
  } = {}): Promise<{
    ok: boolean;
    protocol: 'systemone' | 'chat_completions' | 'none';
    model: string;
    action: string;
    confidence: number;
    latencyMs: number;
    reason: string;
    message: string;
  }> {
    const cfg = this.getConfig();
    const providerId = (override.providerId || cfg.decisionGate.providerId).trim().toLowerCase();
    const model = (override.model || cfg.decisionGate.model).trim();
    const timeoutMs = Math.max(1000, Math.min(30_000, Number(override.timeoutMs) || cfg.decisionGate.timeoutMs));
    const provider = cfg.llmProviders.providers.find((p) => p.id === providerId);
    if (!provider) {
      return {
        ok: false,
        protocol: 'none',
        model,
        action: '',
        confidence: 0,
        latencyMs: 0,
        reason: 'missing_provider',
        message: `找不到供应商：${providerId}`,
      };
    }
    const urls = resolveProviderUrls(provider);
    const protocol = urls.systemOneUrl ? 'systemone' : (urls.chatCompletionsUrl ? 'chat_completions' : 'none');
    const roleLine = cfg.activeRole ? `【当前角色】${cfg.activeRole}\n\n` : '';
    const sample = `${roleLine}[冷群观察（角色近期未发言，仅在话题高度契合时才冒泡）｜新增未读2条｜角色近期未发言]\n\n群友1: 哈哈哈哈今天午饭吃啥\n群友2: 随便点个外卖吧`;
    const res = await this.invokeProvider(provider, model, sample, timeoutMs);
    return {
      ok: res.ok,
      protocol,
      model: res.model || model,
      action: res.action ?? '',
      confidence: res.confidence ?? 0,
      latencyMs: res.latencyMs,
      reason: res.reason ?? res.kind ?? '',
      message: res.ok ? '连通正常' : res.message || '调用失败',
    };
  }

  private recordEval(entry: {
    mode: GateMode;
    scopeKey: string;
    roleName: string;
    model: string;
    promptPreview: string;
    summary: string;
    stopReason: 'gate_suppressed' | 'gate_deferred' | 'gate_wake' | 'gate_shadow_ignore' | 'gate_fail_open';
    errorText?: string;
    durationMs: number;
    usage?: TurnUsage;
  }): void {
    if (!this.evalStore) return;
    const cfg = this.getConfig();
    if (!cfg.eval.enabled) return;
    this.evalStore.recordTurn({
      turnId: `gate-${this.nowFn()}-${crypto.randomBytes(3).toString('hex')}`,
      sessionId: `gate:${entry.scopeKey}`,
      trigger: 'decision-gate',
      model: entry.model,
      reasoningEffort: entry.mode,
      roleName: entry.roleName,
      promptPreview: entry.promptPreview,
      assistantText: entry.summary,
      thinkingText: '',
      toolCalls: [],
      stopReason: entry.stopReason,
      errorText: entry.errorText ?? '',
      durationMs: entry.durationMs,
      usage: entry.usage ?? emptyUsage(),
    });
  }

  private async invokeProvider(
    provider: LlmProviderConfig,
    model: string,
    promptText: string,
    timeoutMs: number,
    images: readonly DecisionGateImage[] = [],
  ): Promise<DecisionProviderCallResult> {
    const urls = resolveProviderUrls(provider);
    if (urls.systemOneUrl) {
      const useImages = images.length > 0 && modelSupportsImages(model);
      const state = useImages
        ? [
            { type: 'text', text: promptText },
            ...images.slice(0, 2).map((img) => ({
              type: 'image_url',
              image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
            })),
          ]
        : promptText;
      return callSystemOneDecision({
        provider,
        model,
        state,
        questions: GROUP_WAKE_QUESTIONS,
        timeoutMs,
        fetchImpl: this.fetchImpl,
      });
    }
    return callChatDecisionJson({
      provider,
      model,
      systemPrompt: CHAT_GATE_SYSTEM_PROMPT,
      userPrompt: promptText,
      timeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }

  async evaluateGroupWake(input: DecisionGateInput): Promise<DecisionGateResult> {
    const cfg = this.getConfig();
    const gate = cfg.decisionGate;
    if (!gate.enabled) {
      return {
        ok: true,
        skipped: true,
        failOpen: false,
        dryRun: gate.dryRun,
        action: 'bypass',
        confidence: 1,
        shouldWake: true,
        shouldSuppress: false,
        shouldDefer: false,
        usedModel: '',
        usedFallback: false,
        reason: 'gate_disabled',
        latencyMs: 0,
      };
    }

    const ordered = [...input.messages].sort((a, b) => (a.time || 0) - (b.time || 0)).slice(-gate.contextMessages);

    // Zero-cost fast-path for cold lone sticker/image with no text
    if (input.mode === 'cold' && gate.ignoreIdleLoneSticker && input.unreadCount <= 1) {
      const latest = [...ordered].reverse().find((m) => !m.isSelf);
      const kinds = latest?.mediaKinds ?? [];
      const hasStickerOrImg = kinds.some((k) => k === 'sticker' || k === 'image' || k === 'face');
      const hasComplex = kinds.some((k) => k === 'forward' || k === 'card');
      if (latest && hasStickerOrImg && !hasComplex && !stripPlaceholders(latest.text)) {
        const shouldSuppress = !gate.dryRun;
        this.stats.evaluated += 1;
        this.stats.fastPathIgnored += 1;
        if (shouldSuppress) this.stats.suppressed += 1;
        else {
          this.stats.shadowIgnored += 1;
          this.stats.woke += 1;
        }
        const stopReason = shouldSuppress ? 'gate_suppressed' : 'gate_shadow_ignore';
        this.recordEval({
          mode: input.mode,
          scopeKey: input.scopeKey,
          roleName: input.roleName,
          model: 'fastpath:idle-lone-sticker',
          promptPreview: `[${input.scopeKey} | cold | 未读${input.unreadCount}条] ${latest.text || '[表情/图片]'}`,
          summary: `${shouldSuppress ? '[拦截]' : '[影子拦截→放行]'} fastpath=idle-lone-sticker conf=1.00`,
          stopReason,
          durationMs: 0,
        });
        return {
          ok: true,
          skipped: false,
          failOpen: false,
          dryRun: gate.dryRun,
          action: 'ignore',
          confidence: 1,
          shouldWake: !shouldSuppress,
          shouldSuppress,
          shouldDefer: false,
          usedModel: 'fastpath:idle-lone-sticker',
          usedFallback: false,
          reason: 'idle_lone_sticker',
          latencyMs: 0,
        };
      }
    }

    const chatBlock = buildAnonymizedContext(ordered, gate.contextMessages, input.unreadCount, this.nowFn());
    const distilled = await this.getRoleProfile().catch(() => null);
    const profileText = distilled?.profileText?.trim() || '';
    const roleSectionParts: string[] = [];
    if (profileText) {
      roleSectionParts.push(`【当前角色：${input.roleName || cfg.activeRole || '未命名'}｜唤醒画像】\n${profileText}`);
      if (gate.roleWakeHint) roleSectionParts.push(`【补充唤醒偏好】${gate.roleWakeHint}`);
    } else if (input.roleName) {
      roleSectionParts.push(`【当前角色】${input.roleName}${gate.roleWakeHint ? `\n【唤醒偏好】${gate.roleWakeHint}` : ''}`);
    } else if (gate.roleWakeHint) {
      roleSectionParts.push(`【唤醒偏好】${gate.roleWakeHint}`);
    }
    const roleSection = roleSectionParts.join('\n');
    const sceneText =
      input.mode === 'hot'
        ? '热群跟进（角色刚参与过对话）'
        : '冷群观察（角色近期未发言，仅在话题高度契合时才冒泡）';
    const lastReplyText = input.lastAiReplyAgo ? `角色上次发言于${input.lastAiReplyAgo}前` : '角色近期未发言';
    const header = `[${sceneText}｜新增未读${input.unreadCount}条｜${lastReplyText}]`;
    const promptText = [roleSection, header, chatBlock].filter(Boolean).join('\n\n');
    const validImages = gate.includeImages
      ? (input.images ?? []).filter((img) => Boolean(img?.base64 && img?.mimeType)).slice(0, 2)
      : [];

    const provider = cfg.llmProviders.providers.find((p) => p.id === gate.providerId);
    if (!provider) {
      this.stats.failOpen += 1;
      this.recordEval({
        mode: input.mode,
        scopeKey: input.scopeKey,
        roleName: input.roleName,
        model: gate.model,
        promptPreview: promptText,
        summary: `[故障放行] 未找到供应商 ${gate.providerId}`,
        stopReason: 'gate_fail_open',
        errorText: `未找到决策供应商：${gate.providerId}`,
        durationMs: 0,
      });
      return {
        ok: false,
        skipped: false,
        failOpen: true,
        dryRun: gate.dryRun,
        action: 'fail_open',
        confidence: 0,
        shouldWake: true,
        shouldSuppress: false,
        shouldDefer: false,
        usedModel: gate.model,
        usedFallback: false,
        reason: 'missing_provider',
        latencyMs: 0,
      };
    }

    let usedFallback = false;
    let res = await this.invokeProvider(provider, gate.model, promptText, gate.timeoutMs, validImages);
    if (
      !res.ok &&
      (res.kind === 'policy' || res.kind === 'rate_limit') &&
      gate.fallbackModel &&
      gate.fallbackModel !== gate.model
    ) {
      usedFallback = true;
      res = await this.invokeProvider(provider, gate.fallbackModel, promptText, gate.timeoutMs, validImages);
    }

    if (!res.ok || !res.action) {
      this.stats.failOpen += 1;
      this.recordEval({
        mode: input.mode,
        scopeKey: input.scopeKey,
        roleName: input.roleName,
        model: res.model || gate.model,
        promptPreview: promptText,
        summary: `[故障放行] kind=${res.kind || 'error'} model=${res.model || gate.model}`,
        stopReason: 'gate_fail_open',
        errorText: res.message || 'decision gate failed',
        durationMs: res.latencyMs,
        usage: res.usage,
      });
      return {
        ok: false,
        skipped: false,
        failOpen: true,
        dryRun: gate.dryRun,
        action: 'fail_open',
        confidence: 0,
        shouldWake: true,
        shouldSuppress: false,
        shouldDefer: false,
        usedModel: res.model || gate.model,
        usedFallback,
        reason: res.kind || 'error',
        latencyMs: res.latencyMs,
      };
    }

    const action = res.action;
    const confidence = res.confidence ?? 0;
    const wouldSuppress = action === 'ignore' && confidence >= gate.ignoreConfidence;
    const wouldDefer = action === 'defer';
    const shouldSuppress = !gate.dryRun && wouldSuppress;
    const shouldDefer = !gate.dryRun && wouldDefer;
    const shouldWake = !shouldSuppress && !shouldDefer;

    this.stats.evaluated += 1;
    if (shouldSuppress) this.stats.suppressed += 1;
    else if (shouldDefer) this.stats.deferred += 1;
    else {
      if (gate.dryRun && wouldSuppress) this.stats.shadowIgnored += 1;
      this.stats.woke += 1;
    }

    const stopReason = shouldSuppress
      ? 'gate_suppressed'
      : shouldDefer
        ? 'gate_deferred'
        : gate.dryRun && wouldSuppress
          ? 'gate_shadow_ignore'
          : 'gate_wake';
    const tag = shouldSuppress
      ? '[拦截]'
      : shouldDefer
        ? '[延后]'
        : gate.dryRun && wouldSuppress
          ? '[影子拦截→放行]'
          : '[放行]';

    const imgTag = validImages.length ? `imgs=${validImages.length} ` : '';
    this.recordEval({
      mode: input.mode,
      scopeKey: input.scopeKey,
      roleName: input.roleName,
      model: res.model,
      promptPreview: promptText,
      summary: `${tag} action=${action} conf=${confidence.toFixed(2)} threshold=${gate.ignoreConfidence} ${imgTag}${res.reason ?? ''}`.trim(),
      stopReason,
      durationMs: res.latencyMs,
      usage: res.usage,
    });

    return {
      ok: true,
      skipped: false,
      failOpen: false,
      dryRun: gate.dryRun,
      action,
      confidence,
      shouldWake,
      shouldSuppress,
      shouldDefer,
      usedModel: res.model,
      usedFallback,
      reason: res.reason || action,
      latencyMs: res.latencyMs,
    };
  }
}
