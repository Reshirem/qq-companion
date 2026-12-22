import type { LlmProviderConfig } from '../config.ts';
import type { TurnUsage } from '../runtime/eval-store.ts';
import {
  classifyHttpError,
  emptyUsage,
  extractChoicePayload,
  extractUsage,
  resolveProviderApiKey,
  resolveProviderUrls,
  sanitizeSnippet,
  type DecisionCallFailureKind,
} from '../runtime/llm-providers.ts';

export type ChatGateAction = 'wake' | 'defer' | 'ignore';

/**
 * Enough headroom for minimal-effort reasoning tokens (~180-300) plus the short JSON payload (~80),
 * preventing `finish_reason=length` JSON truncation while keeping normal calls cheap (billed on actual output).
 */
export const CHAT_GATE_MAX_TOKENS = 1024;
export const CHAT_GATE_MAX_SUMMARY_CHARS = 100;

export interface ChatGatePromptSections {
  roleSection?: string;
  mode: 'hot' | 'cold';
  unreadCount: number;
  lastAiReplyAgo?: string;
  /** 上一轮留下的群聊滚动摘要。 */
  priorSummary?: string;
  /** 上一轮摘要的新鲜度标签（如 "2m" / "30s" / "刚刚"）。 */
  priorSummaryAge?: string;
  chatBlock: string;
}

export interface ChatGateResult {
  ok: boolean;
  kind?: DecisionCallFailureKind;
  status: number;
  latencyMs: number;
  model: string;
  action?: ChatGateAction;
  reason: string;
  /** 本群此刻在聊什么的滚动摘要（≤100字）；空串表示无实质延续话题。 */
  summary: string;
  thinkingText: string;
  finishReason?: string;
  usage: TurnUsage;
  message: string;
}

export const CHAT_GATE_SYSTEM_PROMPT = [
  '你是群聊消息守门员，每轮完成两件事：',
  '1) 更新 summary：结合【上轮群聊摘要】与【近期消息】，用1～2句客观短话（≤100字）概括该群此刻正在聊什么，供下一轮判断接续语境。不引用原话、不点名、不写判断理由。只要主话题还在延续（即便夹了几句玩笑、吐槽或表情图），就保留并微调摘要；换了新话题就整段替换；只有全程纯表情/水贴且无延续话题时才留空字符串。',
  '2) 判断 action：结合【角色设定】与【当前场景】，重点看「--- 以下为新增未读 ---」里是否需要唤醒角色（直接 @ / 引用 / 喊名字已由上游直通，到达这里的都是未显式点名的群消息）：',
  '- wake：有人在顺着角色刚说的话追问、求证或等他表态；或抛出了一个具体正事/求助/问题，明显落在角色擅长或在意的事上且缺他一句才能接上。',
  '- defer：对方话明显还没说完、正在补图或补条件，稍等几秒再看更合适。',
  '- ignore：玩梗、接梗、附和、复读、斗图、闲聊吐槽、明确对着别人或其他机器人聊、或话题已自然收住无需插嘴。热群是刚发过言后再看一会儿，不把刚落地的梗继续炒热。',
  '只输出单行 JSON（先写 summary 再判断 action）：{"summary":"本群此刻在聊什么的简短摘要，无实质话题才留空","action":"wake"|"defer"|"ignore","reason":"15字内简短理由"}',
].join('\n');

/** Build the exact user prompt sent to the primary chat-gate LLM (also stored verbatim in eval_turns). */
export function buildChatGateUserPrompt(input: ChatGatePromptSections): string {
  const sections: string[] = [];
  const role = String(input.roleSection ?? '').trim();
  if (role) sections.push(role);

  const modeLabel =
    input.mode === 'hot'
      ? '热群跟进（角色刚参与过对话）'
      : '冷群观察（角色近期未发言）';
  const lastReplyLabel = input.lastAiReplyAgo ? `${input.lastAiReplyAgo}前` : '近期未发言';
  sections.push(
    [
      '【当前场景】',
      `模式：${modeLabel}`,
      `上次发言：${lastReplyLabel}`,
      `新增未读：${Math.max(0, Math.round(input.unreadCount))}条`,
    ].join('\n'),
  );

  const prior = sanitizeChatGateSummary(input.priorSummary);
  if (prior) {
    const rawAge = String(input.priorSummaryAge ?? '').trim();
    const ageTag = rawAge
      ? (rawAge === '刚刚' || rawAge.endsWith('前') ? rawAge : `${rawAge}前`)
      : '';
    sections.push(`${ageTag ? `【上轮群聊摘要（${ageTag}）】` : '【上轮群聊摘要】'}\n${prior}`);
  }

  const chat = String(input.chatBlock ?? '').trim();
  if (chat) sections.push(`【近期消息】\n${chat}`);

  return sections.join('\n\n');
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

/** Lightweight fallback parser for custom models that emit `summary: / action: / reason:` lines instead of JSON. */
function parseDecisionLines(content: string): Record<string, unknown> | null {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*]\s*/, '');
    const m = /^(summary|topic|action|reason)\s*[:：]\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim().replace(/^["'「『]|["'」』]$/g, '').trim();
    out[key] = val;
  }
  return out.action ? out : null;
}

function sanitizeChatGateReason(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const truncated = [...cleaned].slice(0, 60).join('').trim();
  if (!truncated || /^[a-z0-9_.:-]+$/i.test(truncated)) return '';
  return truncated;
}

const EMPTY_SUMMARY_PLACEHOLDERS = new Set(['无', '暂无', '空', 'none', 'null', 'n/a', '-', '—']);

/** Normalize the rolling group summary; empty, placeholder, or <4-char fragments clear it. */
export function sanitizeChatGateSummary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || EMPTY_SUMMARY_PLACEHOLDERS.has(cleaned.toLowerCase())) return '';
  const truncated = [...cleaned].slice(0, CHAT_GATE_MAX_SUMMARY_CHARS).join('').trim();
  if ([...truncated].length < 4) return '';
  return truncated;
}

/** Single-shot OpenAI-compatible chat completion for passive group wake gating. Never fails open. */
export async function callChatGate(opts: {
  provider: LlmProviderConfig;
  model: string;
  userPrompt: string;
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
      summary: '',
      thinkingText: '',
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
      summary: '',
      thinkingText: '',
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
      summary: '',
      thinkingText: '',
      usage: emptyUsage(),
      message: '未配置决策模型 API Key',
    };
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.round(opts.timeoutMs));
  const signal = AbortSignal.timeout(timeoutMs);
  let sendEffort = true;
  let sendJsonFormat = true;

  try {
    let res!: Response;
    let text = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await doFetch(urls.chatCompletionsUrl, {
        // Keep local gate prompts on the configured endpoint, even on 307/308.
        redirect: ['localhost', '127.0.0.1', '[::1]'].includes(new URL(urls.chatCompletionsUrl).hostname)
          ? 'error' : 'follow',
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
          max_tokens: CHAT_GATE_MAX_TOKENS,
          ...(sendJsonFormat ? { response_format: { type: 'json_object' } } : {}),
          ...(sendEffort ? { reasoning_effort: 'minimal' } : {}),
          messages: [
            { role: 'system', content: CHAT_GATE_SYSTEM_PROMPT },
            { role: 'user', content: opts.userPrompt },
          ],
        }),
        signal,
      });
      text = await res.text();
      if (res.ok || res.status !== 400) break;
      let retried = false;
      if (sendEffort && /reasoning[_\s-]?effort|unknown.*field|unrecognized.*field|extra_forbidden|unsupported.*parameter/i.test(text)) {
        sendEffort = false;
        retried = true;
      }
      if (sendJsonFormat && /response[_\s-]?format|json_object/i.test(text)) {
        sendJsonFormat = false;
        retried = true;
      }
      if (!retried) break;
    }

    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        model,
        reason: '',
        summary: '',
        thinkingText: '',
        usage: emptyUsage(),
        ...classifyHttpError(res.status, text),
      };
    }

    const data = JSON.parse(text) as Record<string, unknown>;
    const usage = extractUsage(data.usage, latencyMs);
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const { text: content, thinkingText, finishReason } = extractChoicePayload(choices[0]);
    const parsed = parseDecisionJson(content) ?? parseDecisionLines(content);
    if (!parsed) {
      const truncated = finishReason === 'length' || finishReason === 'max_tokens';
      return {
        ok: false,
        kind: 'error',
        status: res.status,
        latencyMs,
        model,
        reason: '',
        summary: '',
        thinkingText,
        finishReason,
        usage,
        message: truncated
          ? `决策输出触及上限被截断（max_tokens=${CHAT_GATE_MAX_TOKENS}${usage.outputTokens ? `, output=${usage.outputTokens}` : ''}）`
          : '决策响应不是有效 JSON',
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
        summary: '',
        thinkingText,
        finishReason,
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
      summary: sanitizeChatGateSummary(parsed.summary ?? parsed.topic),
      thinkingText,
      finishReason,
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
      summary: '',
      thinkingText: '',
      usage: emptyUsage(),
      message: sanitizeSnippet(err instanceof Error ? err.message : String(err)),
    };
  }
}
