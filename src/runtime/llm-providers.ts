import type { LlmProviderConfig, LlmProviderPreset, ReasoningEffort } from '../config.ts';
import type { TurnUsage } from './eval-store.ts';

export type DecisionCallFailureKind = 'config' | 'policy' | 'rate_limit' | 'quota' | 'timeout' | 'error';

export interface SystemOneQuestion {
  type: 'choice' | 'noul' | 'score';
  instructions: string;
  criteria?: Record<string, string> | string[];
}

export interface SystemOneChoiceAnswer {
  choice: string;
  confidence: number;
}

export interface DecisionProviderCallResult {
  ok: boolean;
  kind?: DecisionCallFailureKind;
  status: number;
  latencyMs: number;
  model: string;
  action?: 'wake' | 'defer' | 'ignore';
  confidence?: number;
  reason?: string;
  usage: TurnUsage;
  message: string;
}

interface PresetInfo {
  systemOneUrl: string;
  chatCompletionsUrl: string;
  isOpenCode: boolean;
  envAliases: readonly string[];
}

const PRESETS: Record<LlmProviderPreset, PresetInfo> = {
  'opencode-go': {
    systemOneUrl: 'https://opencode.ai/inference/go/systemone/v1/systemone',
    chatCompletionsUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
    isOpenCode: true,
    envAliases: ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'],
  },
  'opencode-console': {
    systemOneUrl: 'https://opencode.ai/inference/systemone/v1/systemone',
    chatCompletionsUrl: 'https://opencode.ai/inference/openai/v1/chat/completions',
    isOpenCode: true,
    envAliases: ['OPENCODE_API_KEY', 'OPENCODE_CONSOLE_API_KEY', 'OPENCODE_GO_API_KEY'],
  },
  custom: {
    systemOneUrl: '',
    chatCompletionsUrl: '',
    isOpenCode: false,
    envAliases: [],
  },
};

export function emptyUsage(): TurnUsage {
  return { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 0 };
}

export function resolveProviderUrls(provider: LlmProviderConfig): {
  systemOneUrl: string;
  chatCompletionsUrl: string;
  modelsUrl: string;
  isOpenCode: boolean;
} {
  const preset = PRESETS[provider.preset] ?? PRESETS.custom;
  if (provider.preset !== 'custom') {
    return {
      systemOneUrl: preset.systemOneUrl,
      chatCompletionsUrl: preset.chatCompletionsUrl,
      modelsUrl: preset.chatCompletionsUrl.replace(/\/chat\/completions$/i, '/models'),
      isOpenCode: true,
    };
  }
  const cleanSys = provider.systemOneUrl.trim().replace(/\/+$/, '');
  const cleanBase = provider.baseUrl.trim().replace(/\/+$/, '');
  const chatCompletionsUrl = cleanBase
    ? (/\/chat\/completions$/i.test(cleanBase) ? cleanBase : `${cleanBase}/chat/completions`)
    : '';
  return {
    systemOneUrl: cleanSys ? (/\/systemone$/i.test(cleanSys) ? cleanSys : `${cleanSys}/systemone/v1/systemone`) : '',
    chatCompletionsUrl,
    modelsUrl: chatCompletionsUrl ? chatCompletionsUrl.replace(/\/chat\/completions$/i, '/models') : '',
    isOpenCode: false,
  };
}

export function resolveProviderKeyInfo(provider: LlmProviderConfig): {
  key: string;
  source: 'config' | 'env' | 'none';
  matchedEnv: string;
} {
  if (provider.apiKey.trim()) return { key: provider.apiKey.trim(), source: 'config', matchedEnv: '' };
  const candidates: string[] = [];
  if (provider.apiKeyEnv.trim()) candidates.push(provider.apiKeyEnv.trim());
  for (const alias of PRESETS[provider.preset]?.envAliases ?? []) {
    if (!candidates.includes(alias)) candidates.push(alias);
  }
  for (const name of candidates) {
    const val = String(process.env[name] ?? '').trim();
    if (val) return { key: val, source: 'env', matchedEnv: name };
  }
  return { key: '', source: 'none', matchedEnv: '' };
}

export function resolveProviderApiKey(provider: LlmProviderConfig): string {
  return resolveProviderKeyInfo(provider).key;
}

export function sanitizeSnippet(text: string): string {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]')
    .replace(/\boc_sk_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 240);
}

export function classifyHttpError(status: number, text: string): { kind: DecisionCallFailureKind; message: string } {
  const snippet = sanitizeSnippet(text);
  if (status === 403 && /RegionError|not available in your country/i.test(snippet)) {
    return { kind: 'error', message: 'HTTP 403 RegionError：供应商不在当前地区提供此模型' };
  }
  if (status === 429) {
    const isQuota = /EntitlementError|quota|insufficient|exceeded.*allowance|weekly\s+limit|monthly\s+limit|credits/i.test(snippet);
    return { kind: isQuota ? 'quota' : 'rate_limit', message: `HTTP 429：${snippet}` };
  }
  if (status === 502 || status === 503 || status === 504) {
    return { kind: 'rate_limit', message: `HTTP ${status}：${snippet}` };
  }
  if (status === 400) {
    const nonPolicy = /invalid model|unknown model|missing required/i.test(snippet) && !/policy|safety|blocked|unsafe/i.test(snippet);
    return { kind: nonPolicy ? 'error' : 'policy', message: `HTTP 400：${snippet}` };
  }
  return { kind: 'error', message: `HTTP ${status}：${snippet}` };
}

export function extractUsage(rawUsage: unknown, latencyMs: number): TurnUsage {
  const u = (rawUsage && typeof rawUsage === 'object' ? rawUsage : {}) as Record<string, unknown>;
  const oc = (u.opencode && typeof u.opencode === 'object' ? u.opencode : {}) as Record<string, unknown>;
  const ocTok = (oc.tokens && typeof oc.tokens === 'object' ? oc.tokens : {}) as Record<string, unknown>;
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' ? u.prompt_tokens_details : {}) as Record<string, unknown>;
  const compDetails = (
    u.completion_tokens_details && typeof u.completion_tokens_details === 'object'
      ? u.completion_tokens_details
      : u.output_tokens_details && typeof u.output_tokens_details === 'object'
        ? u.output_tokens_details
        : {}
  ) as Record<string, unknown>;
  const allowanceUsd = Number(oc.allowance ?? 0) || 0;
  return {
    inputTokens: Number(u.input_tokens ?? u.prompt_tokens ?? ocTok.input ?? 0) || 0,
    cachedReadTokens: Number(ocTok.cache_read ?? details.cached_tokens ?? 0) || 0,
    outputTokens: Number(u.output_tokens ?? u.completion_tokens ?? ocTok.output ?? 0) || 0,
    reasoningTokens: Number(compDetails.reasoning_tokens ?? ocTok.reasoning ?? u.reasoning_tokens ?? 0) || 0,
    costUsdTicks: Math.round(allowanceUsd * 1e10),
    apiDurationMs: latencyMs,
  };
}

export async function callSystemOneDecision(opts: {
  provider: LlmProviderConfig;
  model: string;
  state: string | Array<Record<string, unknown>>;
  questions: Record<string, SystemOneQuestion>;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<DecisionProviderCallResult> {
  const urls = resolveProviderUrls(opts.provider);
  const key = resolveProviderApiKey(opts.provider);
  if (!urls.systemOneUrl) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: opts.model, usage: emptyUsage(), message: '未配置 System One 端点' };
  }
  if (!key && opts.provider.preset !== 'custom') {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: opts.model, usage: emptyUsage(), message: '未配置决策模型 API Key' };
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  try {
    const res = await doFetch(urls.systemOneUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'qq-companion/0.1',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({ model: opts.model, state: opts.state, questions: opts.questions }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, model: opts.model, usage: emptyUsage(), ...classifyHttpError(res.status, text) };
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    const usage = extractUsage(data.usage, latencyMs);
    const answers = (data.answers ?? data.results ?? {}) as Record<string, Record<string, unknown>>;
    const act = answers.action;
    const choice = typeof act?.choice === 'string' ? act.choice.trim() : '';
    const conf = Number(act?.confidence);
    if (choice !== 'wake' && choice !== 'defer' && choice !== 'ignore') {
      return { ok: false, kind: 'policy', status: res.status, latencyMs, model: opts.model, usage, message: '决策响应缺少有效 action 枚举' };
    }
    return {
      ok: true,
      status: res.status,
      latencyMs,
      model: opts.model,
      action: choice,
      confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
      reason: `systemone:${choice}`,
      usage,
      message: '',
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const name = err instanceof Error ? err.name : '';
    const kind: DecisionCallFailureKind = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error';
    return {
      ok: false,
      kind,
      status: 0,
      latencyMs,
      model: opts.model,
      usage: emptyUsage(),
      message: sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}

export async function callChatDecisionJson(opts: {
  provider: LlmProviderConfig;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<DecisionProviderCallResult> {
  const urls = resolveProviderUrls(opts.provider);
  const key = resolveProviderApiKey(opts.provider);
  if (!urls.chatCompletionsUrl) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: opts.model, usage: emptyUsage(), message: '未配置 OpenAI 兼容聊天端点' };
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  try {
    const res = await doFetch(urls.chatCompletionsUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'qq-companion/0.1',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(urls.isOpenCode ? { 'x-opencode-session': 'qq-companion-decision-gate' } : {}),
      },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0,
        max_tokens: 120,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: opts.systemPrompt },
          { role: 'user', content: opts.userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, model: opts.model, usage: emptyUsage(), ...classifyHttpError(res.status, text) };
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    const usage = extractUsage(data.usage, latencyMs);
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const content = String((choices[0]?.message as Record<string, unknown> | undefined)?.content ?? '').trim();
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : content) as Record<string, unknown>;
    const action = String(parsed.action ?? '').trim().toLowerCase();
    const conf = Number(parsed.confidence);
    if (action !== 'wake' && action !== 'defer' && action !== 'ignore') {
      return { ok: false, kind: 'policy', status: res.status, latencyMs, model: opts.model, usage, message: 'JSON 决策缺少有效 action 字段' };
    }
    return {
      ok: true,
      status: res.status,
      latencyMs,
      model: opts.model,
      action,
      confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
      reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 120) : `chat:${action}`,
      usage,
      message: '',
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const name = err instanceof Error ? err.name : '';
    const kind: DecisionCallFailureKind = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error';
    return {
      ok: false,
      kind,
      status: 0,
      latencyMs,
      model: opts.model,
      usage: emptyUsage(),
      message: sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}

export const DEFAULT_ROUTINE_MAX_TOKENS = 32_768;
const ROUTINE_MAX_TOKENS_FALLBACKS = [16_384, 8_192, 4_096] as const;

export interface RoutineChatCompletionResult {
  ok: boolean;
  kind?: DecisionCallFailureKind;
  status: number;
  latencyMs: number;
  model: string;
  text: string;
  thinkingText: string;
  finishReason?: string;
  usage: TurnUsage;
  message: string;
}

export function extractChoicePayload(choice: Record<string, unknown> | undefined): {
  text: string;
  thinkingText: string;
  finishReason: string;
} {
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason.trim().toLowerCase() : '';
  const msg = (choice?.message && typeof choice.message === 'object' ? choice.message : {}) as Record<string, unknown>;
  const thinkingParts: string[] = [];
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
    thinkingParts.push(msg.reasoning_content.trim());
  } else if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
    thinkingParts.push(msg.reasoning.trim());
  }

  let rawContent = '';
  if (typeof msg.content === 'string') {
    rawContent = msg.content;
  } else if (Array.isArray(msg.content)) {
    const textParts: string[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      const pType = String(p.type ?? '').toLowerCase();
      const pText = typeof p.text === 'string' ? p.text : typeof p.thinking === 'string' ? p.thinking : '';
      if (!pText) continue;
      if (pType === 'reasoning' || pType === 'thinking') thinkingParts.push(pText.trim());
      else textParts.push(pText);
    }
    rawContent = textParts.join('');
  }

  let text = rawContent.trim();
  if (!thinkingParts.length) {
    const thinkTag = /^<think>([\s\S]*?)<\/think>\s*/i.exec(text);
    if (thinkTag) {
      if (thinkTag[1].trim()) thinkingParts.push(thinkTag[1].trim());
      text = text.slice(thinkTag[0].length).trim();
    }
  }
  return { text, thinkingText: thinkingParts.filter(Boolean).join('\n').trim(), finishReason };
}

/** Single-shot, tool-free OpenAI Chat Completions helper for background fixed routines. */
export async function callRoutineChatCompletion(opts: {
  provider: LlmProviderConfig;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  timeoutMs: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort | '';
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<RoutineChatCompletionResult> {
  const urls = resolveProviderUrls(opts.provider);
  const key = resolveProviderApiKey(opts.provider);
  const cleanModel = opts.model.trim();
  const timeoutMs = Math.max(5_000, Math.min(900_000, Math.round(opts.timeoutMs || 180_000)));

  if (!urls.chatCompletionsUrl) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: cleanModel, text: '', thinkingText: '', usage: emptyUsage(), message: '该供应商未配置 OpenAI 兼容端点' };
  }
  if (!cleanModel) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: '', text: '', thinkingText: '', usage: emptyUsage(), message: '未填写定时任务模型 ID' };
  }
  if (!key && opts.provider.preset !== 'custom') {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: cleanModel, text: '', thinkingText: '', usage: emptyUsage(), message: '该供应商尚未配置 API Key' };
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const combinedSignal = opts.signal ? AbortSignal.any([timeoutSig, opts.signal]) : timeoutSig;
  let effectiveMaxTokens = opts.maxTokens ?? DEFAULT_ROUTINE_MAX_TOKENS;
  let sentEffort = SUPPORTED_REASONING_EFFORTS.has(opts.reasoningEffort as ReasoningEffort)
    ? (opts.reasoningEffort as ReasoningEffort)
    : '';

  try {
    let res!: Response;
    let rawText = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      res = await doFetch(urls.chatCompletionsUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'qq-companion/0.1',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(urls.isOpenCode ? { 'x-opencode-session': 'qq-companion-routine' } : {}),
        },
        body: JSON.stringify({
          model: cleanModel,
          temperature: 0.2,
          max_tokens: effectiveMaxTokens,
          ...(sentEffort ? { reasoning_effort: sentEffort } : {}),
          stream: false,
          messages: [
            { role: 'system', content: opts.systemPrompt },
            { role: 'user', content: opts.userPrompt },
          ],
        }),
        signal: combinedSignal,
      });
      rawText = await res.text();
      if (res.ok || res.status !== 400) break;
      if (sentEffort && /reasoning[_\s-]?effort|unknown.*field|unrecognized.*field|extra_forbidden|unsupported.*parameter/i.test(rawText)) {
        sentEffort = '';
        continue;
      }
      if (
        opts.maxTokens === undefined &&
        /max_tokens|max_completion_tokens|completion\s+tokens|output\s+tokens|context[\s_]+length|maximum\s+context/i.test(rawText)
      ) {
        const nextCap = ROUTINE_MAX_TOKENS_FALLBACKS.find((cap) => cap < effectiveMaxTokens);
        if (nextCap) {
          effectiveMaxTokens = nextCap;
          continue;
        }
      }
      break;
    }

    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, model: cleanModel, text: '', thinkingText: '', usage: emptyUsage(), ...classifyHttpError(res.status, rawText) };
    }
    const data = JSON.parse(rawText) as Record<string, unknown>;
    const usage = extractUsage(data.usage, latencyMs);
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const { text, thinkingText, finishReason } = extractChoicePayload(choices[0]);
    if (finishReason === 'length' || finishReason === 'max_tokens') {
      return {
        ok: false,
        kind: 'error',
        status: res.status,
        latencyMs,
        model: cleanModel,
        text,
        thinkingText,
        finishReason,
        usage,
        message: `模型输出触及 token 上限被截断（max_tokens=${effectiveMaxTokens}${usage.outputTokens ? `, output=${usage.outputTokens}` : ''}）`,
      };
    }
    if (!text) {
      return { ok: false, kind: 'error', status: res.status, latencyMs, model: cleanModel, text: '', thinkingText, finishReason, usage, message: '模型返回空内容' };
    }
    return { ok: true, status: res.status, latencyMs, model: cleanModel, text, thinkingText, finishReason, usage, message: '' };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const abortedByCaller = Boolean(opts.signal?.aborted);
    const name = err instanceof Error ? err.name : '';
    const kind: DecisionCallFailureKind = abortedByCaller
      ? 'error'
      : name === 'TimeoutError' || name === 'AbortError'
        ? 'timeout'
        : 'error';
    return {
      ok: false,
      kind,
      status: 0,
      latencyMs,
      model: cleanModel,
      text: '',
      thinkingText: '',
      usage: emptyUsage(),
      message: abortedByCaller ? 'canceled' : sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}

export interface ProviderModelItem {
  id: string;
  name: string;
  type: string;
  ownedBy: string;
  contextWindow: number;
  vision: boolean;
  efforts: ReasoningEffort[];
}

const SUPPORTED_REASONING_EFFORTS = new Set<ReasoningEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export interface ProviderModelsResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  models: ProviderModelItem[];
  message: string;
}

const MODEL_TYPE_ORDER: Record<string, number> = {
  chat: 0,
  decision: 1,
  embedding: 2,
};

/** Fetch available models from an OpenAI-compatible GET /models endpoint (incl. opencode-go / opencode-console). */
export async function fetchProviderModels(opts: {
  provider: LlmProviderConfig;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<ProviderModelsResult> {
  const urls = resolveProviderUrls(opts.provider);
  if (!urls.modelsUrl) {
    return { ok: false, status: 0, latencyMs: 0, models: [], message: '该供应商未配置 OpenAI 兼容端点，无法拉取模型列表' };
  }
  const key = resolveProviderApiKey(opts.provider);
  const timeoutMs = Math.max(2_000, Math.min(30_000, Math.round(opts.timeoutMs ?? 10_000)));
  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  try {
    const res = await doFetch(urls.modelsUrl, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'qq-companion/0.1',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    const rawText = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, models: [], message: classifyHttpError(res.status, rawText).message };
    }
    const parsed: unknown = JSON.parse(rawText);
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data))
        ? (parsed as { data: unknown[] }).data
        : null;
    if (!list) {
      return { ok: false, status: res.status, latencyMs, models: [], message: '模型列表响应缺少 data 数组' };
    }
    const seen = new Set<string>();
    const models: ProviderModelItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const id = String(item.id ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const limitObj = item.limit && typeof item.limit === 'object' ? (item.limit as Record<string, unknown>) : null;
      const ctxNum = Number(limitObj?.context ?? item.context_window ?? item.context_length ?? 0);
      const modalitiesObj = item.modalities && typeof item.modalities === 'object' ? (item.modalities as Record<string, unknown>) : null;
      const inputModalities = Array.isArray(modalitiesObj?.input) ? modalitiesObj.input : null;
      const vision = inputModalities ? inputModalities.some((m) => /^image(?:\/|$)/i.test(String(m))) : true;
      const type = String(item.type ?? '').trim().toLowerCase();
      const capsObj = item.capabilities && typeof item.capabilities === 'object' ? (item.capabilities as Record<string, unknown>) : null;
      const reasoningObj = capsObj?.reasoning && typeof capsObj.reasoning === 'object' ? (capsObj.reasoning as Record<string, unknown>) : null;
      const rawEfforts = Array.isArray(reasoningObj?.effort) ? reasoningObj.effort : [];
      const efforts: ReasoningEffort[] = [];
      for (const ef of rawEfforts) {
        const cleanEf = String(ef ?? '').trim().toLowerCase() as ReasoningEffort;
        if (SUPPORTED_REASONING_EFFORTS.has(cleanEf) && !efforts.includes(cleanEf)) efforts.push(cleanEf);
      }
      models.push({
        id,
        name: String(item.name ?? '').trim() || id,
        type: /^system[ _-]?one$/.test(type) ? 'decision' : type,
        ownedBy: String(item.owned_by ?? '').trim(),
        contextWindow: Number.isFinite(ctxNum) && ctxNum > 0 ? Math.round(ctxNum) : 0,
        vision,
        efforts,
      });
    }
    models.sort((a, b) => {
      const oa = MODEL_TYPE_ORDER[a.type] ?? 0;
      const ob = MODEL_TYPE_ORDER[b.type] ?? 0;
      return oa !== ob ? oa - ob : a.id.localeCompare(b.id);
    });
    return { ok: true, status: res.status, latencyMs, models, message: '' };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - startedAt,
      models: [],
      message: sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}

const PROVIDER_MODELS_CACHE_TTL_MS = 10 * 60_000;
const providerModelsCache = new Map<string, { fetchedAt: number; models: ProviderModelItem[] }>();

export function clearProviderModelsCache(providerId: string): void {
  const prefix = `${providerId}|`;
  for (const key of retryAfter.keys()) if (key.startsWith(prefix)) retryAfter.delete(key);
  for (const key of providerModelsCache.keys()) {
    if (key.startsWith(prefix)) providerModelsCache.delete(key);
  }
}

function getProviderModelsCacheKey(provider: LlmProviderConfig): string {
  const urls = resolveProviderUrls(provider);
  const hasKey = Boolean(resolveProviderKeyInfo(provider).key);
  return `${provider.id}|${urls.modelsUrl}|${hasKey ? '1' : '0'}`;
}

const retryAfter = new Map<string, number>();
const pendingCatalogs = new Map<string, Promise<ProviderModelsResult>>();

export async function listProviderModels(provider: LlmProviderConfig, refresh = false, timeoutMs = 10_000) {
  const key = getProviderModelsCacheKey(provider);
  const cached = providerModelsCache.get(key);
  if (!refresh && cached && Date.now() - cached.fetchedAt < PROVIDER_MODELS_CACHE_TTL_MS) {
    return { ok: true, cached: true, models: cached.models, latencyMs: 0, message: '' };
  }
  let pending = pendingCatalogs.get(key);
  if (!pending) {
    pending = fetchProviderModels({ provider, timeoutMs }).finally(() => pendingCatalogs.delete(key));
    pendingCatalogs.set(key, pending);
  }
  const result = await pending;
  if (result.ok) {
    providerModelsCache.set(key, { fetchedAt: Date.now(), models: result.models });
    retryAfter.delete(key);
  } else {
    retryAfter.set(key, Date.now() + 60_000);
  }
  return { ...result, cached: false };
}

export async function resolveProviderModelMeta(provider: LlmProviderConfig, modelId: string): Promise<ProviderModelItem | null> {
  const id = modelId.trim();
  if (!id || !resolveProviderUrls(provider).modelsUrl) return null;
  const key = getProviderModelsCacheKey(provider);
  if (Date.now() >= (retryAfter.get(key) ?? 0)) await listProviderModels(provider, false, 2_000);
  return providerModelsCache.get(key)?.models.find(m => m.id === id) ?? null;
}
