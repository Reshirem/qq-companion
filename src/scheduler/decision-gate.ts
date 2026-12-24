import { ChannelRouter } from '../runtime/channel-router.ts';
import crypto from 'node:crypto';
import { readRoleCardParts, type CompanionConfig, type LlmProviderConfig, type ProviderWireApi, type ReasoningEffort } from '../config.ts';
import { describeAge, type ModelMessageView } from '../qq/model-view.ts';
import type { EvalStore, TurnUsage } from '../runtime/eval-store.ts';
import {
  callSystemOneDecision,
  emptyUsage,
  resolveProviderUrls,
  type DecisionProviderCallResult,
  type SystemOneQuestion,
} from '../runtime/llm-providers.ts';
import { buildChatGateUserPrompt, callChatGate } from './chat-gate.ts';

export type GateMode = 'hot' | 'cold';

export const MAX_GATE_BASE_ROLE_CHARS = 3000;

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
  loadImages?: () => Promise<DecisionGateImage[]>;
  lastAiReplyAgo: string;
  roleName: string;
  /** 上一轮普通门禁留下的群聊滚动摘要。备用路径不使用。 */
  priorSummary?: string;
  /** 上一轮摘要的新鲜度标签（如 "2m" / "30s"）。 */
  priorSummaryAge?: string;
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
  /** 主路径给出的本群滚动摘要（≤100字）；空串表示无实质延续话题。备用/快路径不填。 */
  summary: string;
  /** 仅主路径普通对话模型成功返回时为 true；为 false 时调用方不得覆盖或清空已有摘要。 */
  summaryUpdated: boolean;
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

export interface BaseRoleSnapshot {
  enabled: boolean;
  roleName: string;
  chars: number;
  bytes: number;
  truncated: boolean;
  hasExtended: boolean;
  maxChars: number;
}

export interface DecisionGateOptions {
  router?: ChannelRouter;
  rootDir?: string;
  getConfig: () => CompanionConfig;
  readActiveRole?: () => { roleName: string; roleContent: string; hasExtended?: boolean };
  evalStore?: EvalStore;
  resolveModel?: (provider: LlmProviderConfig, model: string) => Promise<{ type: string; vision: boolean } | null>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const GROUP_WAKE_QUESTIONS: Record<string, SystemOneQuestion> = {
  addressed_or_relevant: {
    type: 'noul',
    instructions: '结合角色基础设定（身份、称呼、兴趣、性格与底线）与补充唤醒偏好，重点看「新增未读」消息（含所附图片/表情），判断是否在问角色、点角色，或抛出角色确实关心的具体话题？',
  },
  action: {
    type: 'choice',
    instructions: '结合角色基础设定、补充唤醒偏好与当前场景（热群跟进或冷群观察），重点判断「新增未读」消息是否值得唤醒主模型看一眼',
    criteria: {
      ignore: '纯水群、日常寒暄、单发或互发表情包/斗图、只是顺着已有话题接梗、附和或复读、角色不感兴趣或回避的题材/禁区、谈论模型/程序/额度等幕后话题但未叫角色、群友自顾自聊天、明确 @ 或回复其他群友/其他机器人的对话（不抢答），或话题已自然结束',
      defer: '群友话明显还没说完或正在找图补充，适合稍等几秒再看',
      wake: '新增未读中有人向角色追问、吐槽、求助，提及或试探角色身份，或抛出角色确实关心的具体话题时选 wake',
    },
  },
  interest: {
    type: 'score',
    instructions: '综合角色基础设定中的兴趣领域、取向与回避禁区，评估新增未读对角色的参与价值',
    criteria: ['无关或应忽略', '一般', '明显值得参与'],
  },
};

function stripPlaceholders(text: string): string {
  return String(text ?? '')
    .replace(/\[(?:图片|动画表情|系统表情|表情(?::[^\]]*)?)\]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

type GateProtocol = 'systemone' | 'chat_completions' | Exclude<ProviderWireApi, 'openai-completions'>;
type GateResponse = DecisionProviderCallResult & {
  protocol: GateProtocol;
  sentImages: number;
  summary: string;
  thinkingText: string;
};

function mergeUsage(a: TurnUsage, b: TurnUsage): TurnUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedReadTokens: a.cachedReadTokens + b.cachedReadTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    costUsdTicks: a.costUsdTicks + b.costUsdTicks,
    apiDurationMs: a.apiDurationMs + b.apiDurationMs,
  };
}

function truncateChars(text: string, maxChars: number): { text: string; totalChars: number; truncated: boolean } {
  const chars = [...text.trim()];
  if (chars.length <= maxChars) {
    return { text: chars.join(''), totalChars: chars.length, truncated: false };
  }
  return { text: chars.slice(0, maxChars).join('').trim(), totalChars: chars.length, truncated: true };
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

export class DecisionGate {
  private readonly rootDir: string;
  private readonly router: ChannelRouter;
  private readonly getConfig: () => CompanionConfig;
  private readonly readActiveRoleFn?: () => { roleName: string; roleContent: string; hasExtended?: boolean };
  private readonly evalStore?: EvalStore;
  private readonly resolveModel?: DecisionGateOptions['resolveModel'];
  private readonly fetchImpl?: typeof fetch;
  private readonly nowFn: () => number;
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
    this.resolveModel = options.resolveModel;
    this.nowFn = options.now ?? (() => Date.now());
    this.router = options.router ?? new ChannelRouter(this.getConfig, undefined, this.nowFn);
  }

  getStats(): DecisionGateStats {
    return { ...this.stats };
  }

  /** Read strictly the base role card (`roles/<name>.md`), never `.ext.md`. */
  private readBaseRole(): { roleName: string; baseContent: string; hasExtended: boolean } {
    if (this.readActiveRoleFn) {
      const res = this.readActiveRoleFn();
      return {
        roleName: String(res?.roleName ?? '').trim(),
        baseContent: String(res?.roleContent ?? '').trim(),
        hasExtended: Boolean(res?.hasExtended),
      };
    }
    if (!this.rootDir) return { roleName: '', baseContent: '', hasExtended: false };
    const cfg = this.getConfig();
    const roleName = cfg.activeRole.trim();
    if (!roleName) return { roleName: '', baseContent: '', hasExtended: false };
    const parts = readRoleCardParts(this.rootDir, cfg, roleName);
    return { roleName, baseContent: parts.base, hasExtended: parts.extendedBytes > 0 };
  }

  getBaseRoleSnapshot(): BaseRoleSnapshot {
    const gate = this.getConfig().decisionGate;
    const { roleName, baseContent, hasExtended } = this.readBaseRole();
    const trimmed = truncateChars(baseContent, MAX_GATE_BASE_ROLE_CHARS);
    return {
      enabled: gate.useBaseRoleCard,
      roleName,
      chars: trimmed.totalChars,
      bytes: Buffer.byteLength(baseContent, 'utf8'),
      truncated: trimmed.truncated,
      hasExtended,
      maxChars: MAX_GATE_BASE_ROLE_CHARS,
    };
  }

  private buildRoleSection(explicitRoleName?: string): string {
    const cfg = this.getConfig();
    const gate = cfg.decisionGate;
    const { roleName: activeName, baseContent } = this.readBaseRole();
    const displayName = (explicitRoleName || activeName || cfg.activeRole || '').trim();
    const parts: string[] = [];
    if (gate.useBaseRoleCard && baseContent) {
      const capped = truncateChars(baseContent, MAX_GATE_BASE_ROLE_CHARS).text;
      parts.push(`【当前角色：${displayName || '未命名'}｜基础设定】\n${capped}`);
      if (gate.roleWakeHint) parts.push(`【补充唤醒偏好】${gate.roleWakeHint}`);
    } else if (displayName) {
      parts.push(`【当前角色】${displayName}${gate.roleWakeHint ? `\n【补充唤醒偏好】${gate.roleWakeHint}` : ''}`);
    } else if (gate.roleWakeHint) {
      parts.push(`【补充唤醒偏好】${gate.roleWakeHint}`);
    }
    return parts.join('\n');
  }

  async testConnectivity(override: {
    providerId?: string;
    model?: string;
    timeoutMs?: number;
  } = {}): Promise<{
    ok: boolean;
    protocol: GateProtocol | 'none';
    model: string;
    action: string;
    confidence: number;
    latencyMs: number;
    reason: string;
    summary: string;
    message: string;
  }> {
    const cfg = this.getConfig();
    const providerId = (override.providerId || cfg.decisionGate.providerId).trim().toLowerCase();
    const model = (override.model || cfg.decisionGate.model).trim();
    const timeoutMs = Math.max(1000, Math.min(30_000, Number(override.timeoutMs) || cfg.decisionGate.timeoutMs));
    const provider = cfg.llmProviders.providers.find((p) => p.id === providerId);
    if (!provider || provider.enabled === false) {
      return {
        ok: false,
        protocol: 'none',
        model,
        action: '',
        confidence: 0,
        latencyMs: 0,
        reason: 'missing_provider',
        summary: '',
        message: `找不到供应商：${providerId}`,
      };
    }
    const roleSection = this.buildRoleSection();
    const sample = buildChatGateUserPrompt({
      roleSection,
      mode: 'cold',
      unreadCount: 2,
      lastAiReplyAgo: '',
      chatBlock: '群友1: 哈哈哈哈今天午饭吃啥\n群友2: 随便点个外卖吧',
    });
    const res = await this.invoke(provider, model, sample, timeoutMs, undefined, cfg.decisionGate.reasoningEffort);
    return {
      ok: res.ok,
      protocol: res.protocol,
      model: res.model || model,
      action: res.action ?? '',
      confidence: res.confidence ?? 0,
      latencyMs: res.latencyMs,
      reason: res.reason || res.kind || '',
      summary: res.summary,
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
    thinkingText?: string;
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
      thinkingText: entry.thinkingText ?? '',
      toolCalls: [],
      stopReason: entry.stopReason,
      errorText: entry.errorText ?? '',
      durationMs: entry.durationMs,
      usage: entry.usage ?? emptyUsage(),
    });
  }

  private async invoke(
    provider: LlmProviderConfig,
    model: string,
    promptText: string,
    timeoutMs: number,
    loadImages?: () => Promise<DecisionGateImage[]>,
    reasoningEffort?: ReasoningEffort,
  ): Promise<GateResponse> {
    const urls = resolveProviderUrls(provider);
    const jev = /(?:^|\/)jev-/i.test(model);
    const decisionName = /(?:^|[-_/])decision(?:$|[-_.])/i.test(model);
    const onlySystemOne = !urls.chatCompletionsUrl && !!urls.systemOneUrl;
    const meta = jev || onlySystemOne ? null : await this.resolveModel?.(provider, model);
    const systemOne = jev || onlySystemOne || meta?.type === 'decision' || meta?.type === 'systemone' ||
      (!!urls.systemOneUrl && meta?.type !== 'chat' && decisionName);
    if (!systemOne) {
      const chat = await callChatGate({ provider, model, reasoningEffort, userPrompt: promptText, timeoutMs, fetchImpl: this.fetchImpl });
      const protocol = !provider.wireApi || provider.wireApi === 'openai-completions' ? 'chat_completions' : provider.wireApi;
      return { ...chat, protocol, sentImages: 0 };
    }
    const attached = jev || meta?.vision === false || !loadImages ? [] : await loadImages();
    const state = attached.length
      ? [
          { type: 'text', text: promptText },
          ...attached.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
          })),
        ]
      : promptText;
    const res = await callSystemOneDecision({
      provider,
      model,
      state,
      questions: GROUP_WAKE_QUESTIONS,
      timeoutMs,
      fetchImpl: this.fetchImpl,
    });
    return { ...res, protocol: 'systemone', sentImages: attached.length, summary: '', thinkingText: '' };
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
        summary: '',
        summaryUpdated: false,
        latencyMs: 0,
      };
    }

    const ordered = [...input.messages].sort((a, b) => (a.time || 0) - (b.time || 0)).slice(-gate.contextMessages);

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
          summary: '',
          summaryUpdated: false,
          latencyMs: 0,
        };
      }
    }

    const chatBlock = buildAnonymizedContext(ordered, gate.contextMessages, input.unreadCount, this.nowFn());
    const roleSection = this.buildRoleSection(input.roleName);
    const chatUserPrompt = buildChatGateUserPrompt({
      roleSection,
      mode: input.mode,
      unreadCount: input.unreadCount,
      lastAiReplyAgo: input.lastAiReplyAgo,
      priorSummary: input.priorSummary,
      priorSummaryAge: input.priorSummaryAge,
      chatBlock,
    });
    const fallbackPromptText = buildChatGateUserPrompt({
      roleSection,
      mode: input.mode,
      unreadCount: input.unreadCount,
      lastAiReplyAgo: input.lastAiReplyAgo,
      chatBlock,
    });
    // Only fetch QQ media when a selected protocol can use it. Reuse it across attempts.
    let media: Promise<DecisionGateImage[]> | undefined;
    const loadImages = gate.includeImages ? () => media ??= (input.loadImages?.() ?? Promise.resolve(input.images ?? []))
      .then(items => items.filter(img => img?.base64 && img?.mimeType).slice(0, 2)) : undefined;

    const silent = input.mode === 'cold' && !gate.dryRun;
    const plan = await this.router.plan('gate');
    const attempts: GateResponse[] = [];
    let usedFallback = false;
    let failure = '';
    try {
      await this.router.run(plan, async (profile, index) => {
        const provider = cfg.llmProviders.providers.find(p => p.id === profile.providerId);
        if (!provider) throw Error('未找到决策供应商');
        usedFallback = index > 0;
        const response = await this.invoke(provider, profile.model, usedFallback ? fallbackPromptText : chatUserPrompt,
          gate.timeoutMs, loadImages, profile.reasoningEffort);
        attempts.push(response);
        if (!response.ok) throw Error([response.status, response.kind, response.message].join(' '));
        this.router.observe(profile, {text:'supported', ...(response.sentImages > 0 && {image:'supported'})});
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const result: GateResponse = attempts.at(-1) ?? {
      ok:false, model:gate.model, kind:'config', status:0, message:failure, protocol:'chat_completions',
      summary:'', thinkingText:'', sentImages:0, latencyMs:0, usage:emptyUsage(),
    };
    const primaryRes = attempts[0] ?? result;
    const finalLatencyMs = attempts.reduce((total, item) => total + item.latencyMs, 0);
    const finalUsage = attempts.reduce((total, item) => mergeUsage(total, item.usage), emptyUsage());
    const { action: finalAction, model: finalModel, confidence: finalConfidence = 0, reason: finalReason = '',
      summary: finalSummary, sentImages: finalSentImages, protocol } = result;
    const failKind = !attempts.length && !cfg.llmProviders.providers.some(p => p.id === gate.providerId)
      ? 'missing_provider' : result.kind || 'error';
    const failErrorText = attempts.map(item => item.model + '/' + item.protocol + ' ' + item.message).join('，') || failure;
    const primaryDiag = primaryRes.kind === 'error' && primaryRes.message
      ? `error:${primaryRes.message.slice(0, 48)}`
      : (primaryRes.kind || 'error');

    if (!finalAction) {
      if (!silent) this.stats.failOpen += 1;
      const primaryTag = usedFallback ? ` primary=${gate.model}(${primaryDiag})` : '';
      this.recordEval({
        mode: input.mode,
        scopeKey: input.scopeKey,
        roleName: input.roleName,
        model: finalModel,
        promptPreview: chatUserPrompt,
        summary: `[${silent ? '冷群故障跳过' : '故障放行'}] model=${finalModel} fallback=${usedFallback ? 'true' : 'false'}${primaryTag} protocol=${protocol} kind=${failKind}`,
        thinkingText: result.thinkingText || primaryRes.thinkingText,
        stopReason: silent ? 'gate_suppressed' : 'gate_fail_open',
        errorText: failErrorText,
        durationMs: finalLatencyMs,
        usage: finalUsage,
      });
      return {
        ok: false,
        skipped: false,
        failOpen: !silent,
        dryRun: gate.dryRun,
        action: silent ? 'ignore' : 'fail_open',
        confidence: 0,
        shouldWake: !silent,
        shouldSuppress: silent,
        shouldDefer: false,
        usedModel: finalModel,
        usedFallback,
        reason: failKind,
        summary: '',
        summaryUpdated: false,
        latencyMs: finalLatencyMs,
      };
    }

    const action = finalAction;
    const wouldSuppress = protocol === 'systemone'
      ? action === 'ignore' && finalConfidence >= gate.ignoreConfidence
      : action === 'ignore';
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

    const imgTag = finalSentImages ? ` imgs=${finalSentImages}` : '';
    const evalSummaryLine = [
      tag, 'action=' + action, 'model=' + finalModel, 'protocol=' + protocol, 'fallback=' + usedFallback,
      usedFallback && 'primary=' + gate.model + '(' + primaryDiag + ')',
      protocol === 'systemone' && 'conf=' + finalConfidence.toFixed(2) + ' threshold=' + gate.ignoreConfidence + imgTag,
      finalReason && '理由：' + finalReason, finalSummary && '摘要：' + finalSummary,
    ].filter(Boolean).join(' ');

    this.recordEval({
      mode: input.mode,
      scopeKey: input.scopeKey,
      roleName: input.roleName,
      model: finalModel,
      promptPreview: chatUserPrompt,
      summary: evalSummaryLine,
      thinkingText: result.thinkingText || primaryRes.thinkingText,
      stopReason,
      durationMs: finalLatencyMs,
      usage: finalUsage,
    });

    return {
      ok: true,
      skipped: false,
      failOpen: false,
      dryRun: gate.dryRun,
      action,
      confidence: finalConfidence,
      shouldWake,
      shouldSuppress,
      shouldDefer,
      usedModel: finalModel,
      usedFallback,
      reason: finalReason,
      summary: finalSummary,
      summaryUpdated: protocol !== 'systemone',
      latencyMs: finalLatencyMs,
    };
  }
}
