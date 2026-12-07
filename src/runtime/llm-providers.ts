import type { LlmProviderConfig, LlmProviderPreset } from '../config.ts';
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
  isOpenCode: boolean;
} {
  const preset = PRESETS[provider.preset] ?? PRESETS.custom;
  if (provider.preset !== 'custom') {
    return { systemOneUrl: preset.systemOneUrl, chatCompletionsUrl: preset.chatCompletionsUrl, isOpenCode: true };
  }
  const cleanSys = provider.systemOneUrl.trim().replace(/\/+$/, '');
  const cleanBase = provider.baseUrl.trim().replace(/\/+$/, '');
  return {
    systemOneUrl: cleanSys ? (/\/systemone$/i.test(cleanSys) ? cleanSys : `${cleanSys}/systemone/v1/systemone`) : '',
    chatCompletionsUrl: cleanBase ? (/\/chat\/completions$/i.test(cleanBase) ? cleanBase : `${cleanBase}/chat/completions`) : '',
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

function sanitizeSnippet(text: string): string {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9_.-]+/gi, 'Bearer [REDACTED]')
    .replace(/\boc_sk_[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 240);
}

function classifyHttpError(status: number, text: string): { kind: DecisionCallFailureKind; message: string } {
  const snippet = sanitizeSnippet(text);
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

function extractUsage(rawUsage: unknown, latencyMs: number): TurnUsage {
  const u = (rawUsage && typeof rawUsage === 'object' ? rawUsage : {}) as Record<string, unknown>;
  const oc = (u.opencode && typeof u.opencode === 'object' ? u.opencode : {}) as Record<string, unknown>;
  const ocTok = (oc.tokens && typeof oc.tokens === 'object' ? oc.tokens : {}) as Record<string, unknown>;
  const details = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' ? u.prompt_tokens_details : {}) as Record<string, unknown>;
  const allowanceUsd = Number(oc.allowance ?? 0) || 0;
  return {
    inputTokens: Number(u.input_tokens ?? u.prompt_tokens ?? ocTok.input ?? 0) || 0,
    cachedReadTokens: Number(ocTok.cache_read ?? details.cached_tokens ?? 0) || 0,
    outputTokens: Number(u.output_tokens ?? u.completion_tokens ?? ocTok.output ?? 0) || 0,
    reasoningTokens: 0,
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

export const ROLE_PROFILE_TEMPLATE_VERSION = 2;

export const ROLE_DISTILL_SYSTEM_PROMPT = [
  '你是“群聊唤醒决策器”的后台角色画像提炼器。请从完整角色卡原文中，提炼出**只影响“什么时候该醒来/该忽略”**的纯判据摘要。',
  '格式硬性要求：只输出以下 4 行纯文本（禁止 Markdown 标题/加粗/项目符号，禁止任何前后解释），总字数控制在 350～550 汉字之间，严禁超过 650 字：',
  '【身份与指代】写明角色名称、简称/外号；明确哪些同字面普通词不算在叫自己（例如别人聊宠物狗或普通食物、或简称撞上家人）；明确哪些隐性试探/指代算有关（如被怀疑是AI/机器人、被认错物种、不认其他二创形象）；若同账号家人发言则绝不打断或拆台。',
  '【高兴趣/应唤醒】写明真正感兴趣的话题领域、专属圈子与专属梗词/黑话；用中性、非露骨的语言概括偏好的互动/玩梗信号（例如主动抛出的特定题材调戏或同好话题）；写明朋友明显情绪低落或认真求助时是否愿意接住回应。',
  '【低兴趣/应忽略】写明明确兴致较低、不来电的题材（中性概括，如女性/雌性向审美或擦边等）；坚决不参与的话题禁区（如现实政治与公共政策争议）；纯水群、他人引用第三方互怼时不抢话。',
  '【其他边界】写明影响“是否插话”的补充约束（如拒绝越权、不当免费答题工具人、话题自然结束即收尾等）。',
  '严禁出现任何身体部位/器官解剖词、露骨成人或性癖描写、说话口癖/语气词形容、故事或分气泡排版规范、工具调用指令。',
].join('\n');

export interface RoleProfileDistillResult {
  ok: boolean;
  kind?: DecisionCallFailureKind;
  status: number;
  latencyMs: number;
  model: string;
  profileText: string;
  usage: TurnUsage;
  message: string;
}

export function normalizeDistilledProfile(raw: unknown, maxChars = 800): string {
  const s = String(raw ?? '')
    .replace(/^\s*```[a-z]*\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .replace(/\r\n/g, '\n')
    .replace(/^[#>*\-\s]+/gm, (m) => (m.includes('#') || m.includes('*') || m.includes('-') ? '' : m))
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\n{2,}/g, '\n')
    .trim();
  if (!s) return '';
  const chars = [...s];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trim() : s;
}

export async function callRoleProfileDistill(opts: {
  provider: LlmProviderConfig;
  model: string;
  roleName: string;
  roleContent: string;
  maxChars?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RoleProfileDistillResult> {
  const urls = resolveProviderUrls(opts.provider);
  const key = resolveProviderApiKey(opts.provider);
  const cleanModel = opts.model.trim();
  const cleanContent = opts.roleContent.trim();
  const maxChars = Math.max(200, Math.min(1200, Math.round(opts.maxChars ?? 800)));
  const timeoutMs = Math.max(3_000, Math.min(45_000, Math.round(opts.timeoutMs ?? 15_000)));

  if (!urls.chatCompletionsUrl) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: cleanModel, profileText: '', usage: emptyUsage(), message: '未配置角色提炼的 OpenAI 兼容端点' };
  }
  if (!cleanModel) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: '', profileText: '', usage: emptyUsage(), message: '未配置角色提炼模型 ID' };
  }
  if (!cleanContent) {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: cleanModel, profileText: '', usage: emptyUsage(), message: '当前角色卡内容为空' };
  }
  if (!key && opts.provider.preset !== 'custom') {
    return { ok: false, kind: 'config', status: 0, latencyMs: 0, model: cleanModel, profileText: '', usage: emptyUsage(), message: '未配置角色提炼供应商 API Key' };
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
        ...(urls.isOpenCode ? { 'x-opencode-session': 'qq-companion-role-distill' } : {}),
      },
      body: JSON.stringify({
        model: cleanModel,
        temperature: 0.1,
        max_tokens: 1200,
        stream: false,
        messages: [
          { role: 'system', content: ROLE_DISTILL_SYSTEM_PROMPT },
          { role: 'user', content: `角色名：${opts.roleName || '未命名'}\n\n角色卡原文（${cleanContent.length}字）：\n${cleanContent}` },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, model: cleanModel, profileText: '', usage: emptyUsage(), ...classifyHttpError(res.status, text) };
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    const usage = extractUsage(data.usage, latencyMs);
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const content = (choices[0]?.message as Record<string, unknown> | undefined)?.content;
    const profileText = normalizeDistilledProfile(content, maxChars);
    if (!profileText) {
      return { ok: false, kind: 'error', status: res.status, latencyMs, model: cleanModel, profileText: '', usage, message: '角色提炼返回空内容' };
    }
    return { ok: true, status: res.status, latencyMs, model: cleanModel, profileText, usage, message: '' };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const name = err instanceof Error ? err.name : '';
    const kind: DecisionCallFailureKind = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error';
    return {
      ok: false,
      kind,
      status: 0,
      latencyMs,
      model: cleanModel,
      profileText: '',
      usage: emptyUsage(),
      message: sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}
