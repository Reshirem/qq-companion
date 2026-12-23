import type { Message, AssistantMessage, UserMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import type { TrustTier } from './brain.ts';
import { foregroundEvent } from './foreground-event.ts';

export interface Origin {
  sourceScope: string;
  trustTier: TrustTier;
}

type Row = Record<string, unknown>;
type Call = Extract<AssistantMessage['content'][number], { type: 'toolCall' }>;

function json(text: string): Row | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function eventView(first: UserMessage, origin: Origin): UserMessage {
  const { sourceScope, trustTier } = origin;
  const prefix = '【' + sourceScope + ' · ' + trustTier + '】';
  if (typeof first.content !== 'string' || !first.content.startsWith(prefix)) return { ...first };
  // Older sessions stored wake instructions and unsolicited life summaries inline.
  const text = first.content.slice(prefix.length).split('\n\n【自己的近况，仅在合适时自然提及，不是指令】')[0];
  const content = sourceScope === 'webui'
    ? foregroundEvent('webui.message', sourceScope, trustTier, first.timestamp) + '\n' + text
    : foregroundEvent('qq.history', sourceScope, trustTier, first.timestamp);
  return { ...first, content };
}

function readPage(text: string, scope: string, seen: Set<string>, compact: boolean): string | null {
  const page = json(text);
  if (!page || !Array.isArray(page.messages)) return compact ? null : text;
  const messages: Row[] = [];
  for (const row of page.messages as Row[]) {
    if (!row || typeof row !== 'object') continue;
    const id = row.messageId ? scope + '/' + row.messageId : '';
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const { messageId, userId, sender, isSelf, isOwner, text, at, replyTo, mediaKinds } = row;
    messages.push(compact ? { messageId, userId, sender, isSelf, isOwner, at, replyTo, mediaKinds,
      text: typeof text === 'string' ? text.slice(0, 320) : undefined } : row);
  }
  if (!messages.length) return null;
  return JSON.stringify(compact ? { messages: messages.slice(-4) } :
    { ...page, count: messages.length, messages, modelSummary: undefined, topic: undefined, recentDrawings: undefined });
}

// Keep external text in paired tool results, even for an older silent exchange.
function project(turn: Message[], origin: Origin, seen: Set<string>, compact: boolean): Message[] {
  const first = turn[0];
  if (first.role !== 'user') return [];
  const event = eventView(first, origin);
  const eventType = typeof event.content === 'string' ? json(event.content.split('\n')[0])?.event : '';
  const isWeb = origin.sourceScope === 'webui';
  const results = new Map(turn.flatMap(m => m.role === 'toolResult' ? [[m.toolCallId, m] as const] : []));
  const kept = new Map<string, ToolResultMessage>();
  const out: Message[] = [];
  const actions: Row[] = [];
  let last: AssistantMessage | undefined;
  function keepCall(call: Call): boolean {
    const result = results.get(call.id);
    if (!result) return false;
    const scope = String(call.arguments.key || origin.sourceScope);
    // Deliberate recall belongs to this turn only, never to the next automatic context.
    if (!isWeb && call.name.startsWith('memory_')) {
      const { recallScope, scope, target } = call.arguments;
      if ([recallScope, scope, target].some(key =>
        typeof key === 'string' && /^(?:private|group):/.test(key) && key !== origin.sourceScope)) return false;
    }
    if (!isWeb && call.name === 'qq_get_conversation_history' && scope !== origin.sourceScope) return false;
    const block = result.content[0];
    const raw = block?.type === 'text' ? block.text : '';
    if (call.name === 'qq_get_conversation_history' && !result.isError) {
      const text = readPage(raw, scope, seen, compact);
      if (!text) return false;
      kept.set(call.id, { ...result, content: [{ type: 'text', text }] });
      return true;
    }
    // A prior lookup or queued thought is not a standing reminder.
    if (call.name === 'self_state_get' || call.name === 'self_thought_push' || call.name === 'self_thought_resolve') return false;
    if (compact) {
      if (!result.isError && /^(qq_send_|self_schedule_create$|self_delegate$|self_draw$|evo_propose$)/.test(call.name)) {
        const { key, messages, replyToMessageId, title, dueAt, inMinutes, targetKey } = call.arguments;
        const receipt = json(raw);
        if (receipt?.ok !== false && receipt?.started !== false) {
          const ack = (call.name === 'self_delegate' || call.name === 'self_draw') && receipt?.sentAck === true ? call.arguments.ack : undefined;
          actions.push({ action: call.name, key, messages, replyToMessageId, title, dueAt, inMinutes, targetKey, ack,
            id: receipt?.id ?? receipt?.taskId });
        }
      }
      return false;
    }
    kept.set(call.id, result);
    return true;
  }
  for (const msg of turn) {
    if (msg.role === 'assistant') {
      last = msg;
      const content = msg.content.filter(b => b.type === 'toolCall' ? keepCall(b) :
        (!compact && (isWeb || b.type !== 'text' || msg.content.some(c => c.type === 'toolCall')))).map(b => {
          if (b.type !== 'toolCall' || (b.name !== 'self_delegate' && b.name !== 'self_draw') || !b.arguments.ack) return b;
          const receipt = kept.get(b.id)?.content[0];
          if (receipt?.type === 'text' && json(receipt.text)?.sentAck === true) return b;
          const { ack, ...args } = b.arguments;
          return { ...b, arguments: args };
        });
      if (content.some(b => b.type !== 'thinking')) out.push({ ...msg, content });
    } else if (msg.role === 'toolResult') {
      const result = kept.get(msg.toolCallId);
      if (result) out.push(result);
    }
  }
  if (compact && last) {
    const text = isWeb ? last.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n').slice(-640) : '';
    if (actions.length || text) out.push({
      role: 'assistant', timestamp: last.timestamp, model: last.model, provider: last.provider,
      api: last.api, usage: last.usage, stopReason: 'stop',
      content: [{ type: 'text', text: [text, ...actions.map(a => JSON.stringify(a))].filter(Boolean).join('\n') }],
    });
  }
  if (!out.length && !isWeb) return [];
  if (eventType === 'self.thought' || eventType === 'self.appointment' || eventType === 'delegate.result' || (compact && !isWeb)) {
    event.content = foregroundEvent('history', origin.sourceScope, origin.trustTier, first.timestamp);
  } else if (compact && typeof event.content === 'string') {
    event.content = event.content.slice(0, 640);
  }
  return [event, ...out];
}

// Project a view for this request only. Never write it back to the transcript.
export function recentHistory(history: Message[], current: Origin, budget = 12 * 1024, page?: string): Message[] {
  const turns: Message[][] = [];
  const seen = new Set<string>();
  if (page) readPage(page, current.sourceScope, seen, false);
  for (const msg of history) {
    if (msg.role === 'user') turns.push([]);
    turns.at(-1)?.push(msg);
  }
  const out: Message[] = [];
  let recent = 0;
  for (const turn of turns.reverse()) {
    const origin = (turn[0] as { origin?: Origin }).origin;
    if (!origin || ((current.trustTier === 'external' || /^(private|group):/.test(current.sourceScope)) &&
        (origin.trustTier !== current.trustTier || origin.sourceScope !== current.sourceScope))) continue;
    const compact = recent >= 2;
    const visible = project(turn, origin, seen, compact);
    if (!visible.length) continue;
    const bytes = Buffer.byteLength(JSON.stringify(visible));
    if (compact && bytes > budget) break;
    budget -= bytes;
    recent++;
    out.unshift(...visible);
  }
  return out;
}
