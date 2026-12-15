import type { LlmProviderConfig } from '../config.ts';
import type { TurnUsage } from '../runtime/eval-store.ts';
import {
  classifyHttpError,
  emptyUsage,
  extractUsage,
  resolveProviderApiKey,
  resolveProviderUrls,
  sanitizeSnippet,
  type DecisionCallFailureKind,
} from '../runtime/llm-providers.ts';

export type ChatGateAction = 'wake' | 'defer' | 'ignore';

export interface ChatGateResult {
  ok: boolean;
  kind?: DecisionCallFailureKind;
  status: number;
  latencyMs: number;
  model: string;
  action?: ChatGateAction;
  reason: string;
  /** 该群此刻还在聊的一段话。翻篇或闲聊时为空，由调用方整段替换，不累积。 */
  topic: string;
  usage: TurnUsage;
  message: string;
}

export const CHAT_GATE_SYSTEM_PROMPT =
  '你在看一个 QQ 群这会儿还在聊什么，并决定角色要不要被叫醒。只看「新增未读」里，话有没有递到角色身上。有人追问、求助、要他表态，或一件还没落地的事缺他一句才能接上，action 用 wake。玩梗、补刀、表情、复读，以及兴趣撞上但没人点他，用 ignore。热群是他刚说过话后再看一会儿，不是把刚才的梗再炒热。话明显没说完，用 defer。topic 只写这一群此刻还没翻篇的那一件事，一两句、80字内，不引用原话、不点名、不写叫醒理由。已经换了话题，或只是闲聊没有一件事，topic 留空字符串，不要把旧话题续上。只输出 JSON：{"action":"wake"|"defer"|"ignore","reason":"15字内","topic":""}。';

function extractMessageContent(choice: Record<string, unknown> | undefined): string {
  const msg = choice?.message && typeof choice.message === 'object'
    ? (choice.message as Record<string, unknown>)
    : null;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (Array.isArray(msg.content)) {
    const parts: string[] = [];
    for (const item of msg.content) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Record<string, unknown>;
      const pType = String(p.type ?? '').toLowerCase();
      if (pType === 'reasoning' || pType === 'thinking') continue;
      if (typeof p.text === 'string') parts.push(p.text);
    }
    return parts.join('').trim();
  }
  return '';
}

function parseDecisionJson(content: string): Record<string, unknown> | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence?.[1]) candidates.push(fence[1].trim());
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    candidates.push(trimmed.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

function sanitizeChatGateReason(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const truncated = [...cleaned].slice(0, 60).join('').trim();
  if (!truncated || /^[a-z0-9_.:-]+$/i.test(truncated)) return '';
  return truncated;
}

/** 空、纯空白或超短残片都当成「这会儿没有一件还在聊的事」。 */
export function sanitizeChatGateTopic(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const truncated = [...cleaned].slice(0, 80).join('').trim();
  if ([...truncated].length < 4) return '';
  return truncated;
}

/** Single-shot OpenAI-compatible chat completion for passive group wake gating. Never fails open. */
export async function callChatGate(opts: {
  provider: LlmProviderConfig;
  model: string;
  userPrompt: string;
  /** 上一轮留下的当前话题。空表示这会儿没有一件还在聊的事。 */
  priorTopic?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<ChatGateResult> {
  const urls = resolveProviderUrls(opts.provider);
  const key = resolveProviderApiKey(opts.provider);
  const model = String(opts.model ?? '').trim();

  if (!urls.chatCompletionsUrl) {
    return {
      ok: false,
      kind: 'config',
      status: 0,
      latencyMs: 0,
      model,
      reason: '',
      topic: '',
      usage: emptyUsage(),
      message: '未配置 OpenAI 兼容聊天端点',
    };
  }
  if (!model) {
    return {
      ok: false,
      kind: 'config',
      status: 0,
      latencyMs: 0,
      model: '',
      reason: '',
      topic: '',
      usage: emptyUsage(),
      message: '未配置聊天门禁模型',
    };
  }
  if (!key && opts.provider.preset !== 'custom') {
    return {
      ok: false,
      kind: 'config',
      status: 0,
      latencyMs: 0,
      model,
      reason: '',
      topic: '',
      usage: emptyUsage(),
      message: '未配置决策模型 API Key',
    };
  }

  const prior = sanitizeChatGateTopic(opts.priorTopic);
  const userContent = prior
    ? `【上一轮留下的话题】${prior}\n若新增未读还在聊这件事，就重写一版替换它；已经换了话题或只是闲聊，topic 留空。\n\n${opts.userPrompt}`
    : opts.userPrompt;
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
        model,
        temperature: 0,
        max_tokens: 256,
        response_format: { type: 'json_object' },
        reasoning_effort: 'minimal',
        messages: [
          { role: 'system', content: CHAT_GATE_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(Math.max(1, Math.round(opts.timeoutMs))),
    });
    const latencyMs = Date.now() - startedAt;
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        model,
        reason: '',
        topic: '',
        usage: emptyUsage(),
        ...classifyHttpError(res.status, text),
      };
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    const usage = extractUsage(data.usage, latencyMs);
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const content = extractMessageContent(choices[0]);
    const parsed = parseDecisionJson(content);
    if (!parsed) {
      return {
        ok: false,
        kind: 'error',
        status: res.status,
        latencyMs,
        model,
        reason: '',
        topic: '',
        usage,
        message: '决策响应不是有效 JSON',
      };
    }
    const action = typeof parsed.action === 'string' ? parsed.action.trim().toLowerCase() : '';
    if (action !== 'wake' && action !== 'defer' && action !== 'ignore') {
      return {
        ok: false,
        kind: 'error',
        status: res.status,
        latencyMs,
        model,
        reason: '',
        topic: '',
        usage,
        message: 'JSON 决策缺少有效 action 字段',
      };
    }
    return {
      ok: true,
      status: res.status,
      latencyMs,
      model,
      action,
      reason: sanitizeChatGateReason(parsed.reason),
      topic: sanitizeChatGateTopic(parsed.topic),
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
      model,
      reason: '',
      topic: '',
      usage: emptyUsage(),
      message: sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}
