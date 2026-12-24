import type { LlmProviderConfig, ReasoningEffort } from '../config.ts';
import type { TurnUsage } from '../runtime/eval-store.ts';
import { callToolFreeText, type DecisionCallFailureKind } from '../runtime/llm-providers.ts';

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

/** Parse a completed gate response. Only DecisionGate decides how a failure affects wake-up. */
export async function callChatGate(opts: {
  provider: LlmProviderConfig;
  model: string;
  userPrompt: string;
  timeoutMs: number;
  reasoningEffort?: ReasoningEffort;
  fetchImpl?: typeof fetch;
}): Promise<ChatGateResult> {
  const { text, ...result } = await callToolFreeText({
    ...opts, systemPrompt: CHAT_GATE_SYSTEM_PROMPT, maxTokens: CHAT_GATE_MAX_TOKENS,
    reasoningEffort: opts.reasoningEffort ?? 'minimal',
  }, 'gate');
  if (!result.ok) return { ...result, reason: '', summary: '' };
  const parsed = parseDecisionJson(text) ?? parseDecisionLines(text);
  const action = typeof parsed?.action === 'string' ? parsed.action.trim().toLowerCase() : '';
  if (!parsed || (action !== 'wake' && action !== 'defer' && action !== 'ignore')) {
    return { ...result, ok: false, kind: 'error', reason: '', summary: '',
      message: parsed ? 'JSON 决策缺少有效 action 字段' : '决策响应不是有效 JSON' };
  }
  return { ...result, action, reason: sanitizeChatGateReason(parsed.reason),
    summary: sanitizeChatGateSummary(parsed.summary ?? parsed.topic) };
}
