export interface ParsedQQMessageReference {
  kind: 'auto' | 'id' | 'seq';
  value: string;
  bufferId: string | null;
}

export interface StoredMessageReference {
  messageId?: string | number | null;
  seq?: number | null;
}

export interface ReferenceLookupState {
  bufferId?: string;
  unread?: readonly StoredMessageReference[];
  readReferences?: readonly StoredMessageReference[];
}

export interface ResolvedQQMessageReference<T extends StoredMessageReference = StoredMessageReference> {
  kind: 'id' | 'seq';
  value: string;
  message: T | null;
}

function invalidReference(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

const REF_RE = /^(?:(id|seq):)?(-?[1-9]\d*)(?:@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?$/i;

export function parseQQMessageReference(reference: unknown): ParsedQQMessageReference {
  const text = String(reference ?? '').trim();
  const match = REF_RE.exec(text);
  if (!match) {
    throw invalidReference('消息定位格式应为 id:<QQ消息ID> 或 seq:<本地序号>；QQ 消息 ID 可为负数');
  }
  const kind = (match[1]?.toLowerCase() ?? 'auto') as 'auto' | 'id' | 'seq';
  const value = match[2];
  const bufferId = match[3]?.toLowerCase() ?? null;
  if (bufferId && kind !== 'seq') {
    throw invalidReference('只有本地 seq 可以带缓存标识');
  }
  if (kind === 'seq' && (!Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
    throw invalidReference('本地 seq 必须是正的安全整数');
  }
  return { kind, value, bufferId };
}

/** Resolve within one QQ source's own buffers; never conflate QQ message ID and local seq. */
export function findQQMessageReference<T extends StoredMessageReference>(
  state: (ReferenceLookupState & { unread?: readonly T[]; readReferences?: readonly T[] }) | null | undefined,
  reference: unknown,
): ResolvedQQMessageReference<T> {
  const parsed = parseQQMessageReference(reference);
  if (parsed.bufferId && parsed.bufferId !== String(state?.bufferId ?? '').toLowerCase()) {
    throw invalidReference('本地消息缓存已清空或更换，请重新读取消息');
  }
  const messages: T[] = [...(state?.unread ?? []), ...(state?.readReferences ?? [])];
  const byId = parsed.kind === 'seq'
    ? null
    : messages.find((m) => m?.messageId != null && String(m.messageId) === parsed.value) ?? null;
  const bySeq = parsed.kind === 'id'
    ? null
    : messages.find((m) => Number.isSafeInteger(m?.seq) && String(m.seq) === parsed.value) ?? null;

  if (parsed.kind === 'auto' && bySeq && (!byId || byId.seq !== bySeq.seq)) {
    throw invalidReference(
      `数字 ${parsed.value} 可能是 QQ 消息 ID 或本地序号，请明确使用 id:${parsed.value} 或 seq:${parsed.value}`,
    );
  }
  if (parsed.kind === 'seq') return { kind: 'seq', value: parsed.value, message: bySeq };
  return { kind: 'id', value: parsed.value, message: byId };
}

const KEY_RE = /^(group|private):([1-9]\d{4,19})$/;

export function parseQQKey(rawKey: unknown): { key: string; kind: 'group' | 'private'; peerId: string } {
  const m = KEY_RE.exec(String(rawKey ?? '').trim());
  if (!m) throw invalidReference('QQ 会话 key 格式应为 group:群号 或 private:QQ号');
  return { key: `${m[1]}:${m[2]}`, kind: m[1] as 'group' | 'private', peerId: m[2] };
}

export function resolveReferenceMessageId(
  state: ReferenceLookupState,
  reference: string | number | undefined,
  notFoundLabel = '消息',
): string | undefined {
  if (reference === undefined || String(reference).trim() === '') return undefined;
  const resolved = findQQMessageReference(state, reference);
  if (resolved.kind === 'seq') {
    if (!resolved.message?.messageId) throw invalidReference(`找不到${notFoundLabel} ${reference}`);
    return String(resolved.message.messageId);
  }
  return resolved.value;
}

export interface SendBubble {
  text: string;
  replyTo?: string | number;
  atUserIds?: string[];
  autoAtReply?: boolean;
}

const QQ_UIN_RE = /^[1-9]\d{4,19}$/;
const MAX_AT_PER_BUBBLE = 3;

export function normalizeAtUserIds(rawIds: unknown, rawSingle?: unknown, selfId?: string): string[] {
  const inputs: unknown[] = [];
  if (rawIds !== undefined && rawIds !== null) {
    if (Array.isArray(rawIds)) inputs.push(...rawIds);
    else inputs.push(rawIds);
  }
  if (rawSingle !== undefined && rawSingle !== null && String(rawSingle).trim() !== '') {
    inputs.push(rawSingle);
  }
  const out: string[] = [];
  const cleanSelf = String(selfId ?? '').trim();
  for (const item of inputs) {
    if (item === undefined || item === null) continue;
    const raw = String(item).trim();
    if (!raw) continue;
    if (raw.toLowerCase() === 'all' || raw.toLowerCase() === '@all') {
      throw invalidReference('不支持 @全体成员，请指定具体群成员 QQ 号');
    }
    if (!QQ_UIN_RE.test(raw)) {
      throw invalidReference(`atUserIds 必须是群成员 QQ 号数字（收到：${raw}），请从历史消息 userId 或 qq_get_group_members 获取`);
    }
    if (cleanSelf && raw === cleanSelf) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  if (out.length > MAX_AT_PER_BUBBLE) {
    throw invalidReference(`单条消息最多同时 @ ${MAX_AT_PER_BUBBLE} 位群成员`);
  }
  return out;
}

export function normalizeSendBubbles(
  messages: unknown,
  opts: { allowEmpty?: boolean; selfId?: string } = {},
): SendBubble[] {
  if (messages === undefined || messages === null || (typeof messages === 'string' && !messages.trim())) {
    if (opts.allowEmpty) return [{ text: '' }];
    throw invalidReference('消息内容不能为空');
  }
  let raw = messages;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t.startsWith('[') || t.startsWith('"')) {
      try { raw = JSON.parse(t); } catch {}
    }
  }
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) {
    if (opts.allowEmpty) return [{ text: '' }];
    throw invalidReference('消息内容不能为空');
  }
  const bubbles: SendBubble[] = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const text = item.trim();
      if (!text && !opts.allowEmpty) throw invalidReference('消息文本不能为空');
      bubbles.push({ text });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const text = String(obj.text ?? '').trim();
      const atUserIds = normalizeAtUserIds(obj.atUserIds, obj.atUserId, opts.selfId);
      const replyTo = obj.replyToMessageId as string | number | undefined;
      const autoAtReply = typeof obj.autoAtReply === 'boolean' ? obj.autoAtReply : undefined;
      if (!text && atUserIds.length === 0 && replyTo === undefined && !opts.allowEmpty) {
        throw invalidReference('消息文本不能为空');
      }
      bubbles.push({
        text,
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(atUserIds.length ? { atUserIds } : {}),
        ...(autoAtReply !== undefined ? { autoAtReply } : {}),
      });
    } else {
      throw invalidReference('无效的消息项格式');
    }
  }
  return bubbles;
}
