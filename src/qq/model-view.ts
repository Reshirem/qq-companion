import type { QQRemindersConfig } from '../config.ts';
import { extractCardsFromSegments, formatQQCardText, parseQQSegmentCard, type CompactQQCard } from './card.ts';
import { extractForwardIds } from './forward.ts';

export const AUTO_HISTORY_MAX_BYTES = 14_000;

export interface QQSegment {
  type: string;
  data?: Record<string, unknown>;
}

export interface RawQQMessage {
  message_id?: string | number;
  user_id?: string | number;
  group_id?: string | number;
  peer_id?: string | number;
  self_id?: string | number;
  sender_id?: string | number;
  target_id?: string | number;
  time?: number;
  post_type?: string;
  message_type?: string;
  notice_type?: string;
  sub_type?: string;
  sender?: { user_id?: string | number; nickname?: string; card?: string };
  message?: QQSegment[];
  replay?: boolean;
}

export interface ModelMessageView {
  messageId: string;
  seq?: number;
  userId: string;
  sender: string;
  text: string;
  textTruncated?: boolean;
  textLength?: number;
  time: number;
  isSelf?: boolean;
  isOwner?: boolean;
  hasMedia?: boolean;
  hasForward?: boolean;
  mediaKinds?: string[];
  forwardIds?: string[];
  cards?: CompactQQCard[];
  replyTo?: {
    messageId?: string;
    sender?: string;
    userId?: string;
    text?: string;
    time?: number;
    hasMedia?: boolean;
    forwardIds?: string[];
  };
}

const DEFAULT_FALSE_FIELDS = new Set(['isOwner', 'isSelf', 'hasMedia', 'hasForward']);
const OPTIONAL_FIELDS = new Set(['seq', 'sender', 'text', 'mediaKinds', 'forwardIds', 'cards', 'replyTo']);
const pad2 = (n: number): string => (n < 10 ? `0${n}` : String(n));

function localStamp(ms: number, now: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const a = new Date(now);
  const sameDay = a.getFullYear() === d.getFullYear() && a.getMonth() === d.getMonth() && a.getDate() === d.getDate();
  return sameDay ? clock : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clock}`;
}

export function describeAge(ms: number, now = Date.now()): string {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  const sec = Math.max(0, Math.floor((now - t) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}h`;
  return `${Math.floor(hour / 24)}d`;
}

export function normalizeEpochMs(rawTime: unknown): number {
  const n = Number(rawTime);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

export function extractSegmentsSummary(segments: readonly QQSegment[] | undefined): {
  text: string;
  mediaKinds: string[];
  replyId: string;
  replyTargetIsSelf: boolean;
  replySource?: RawQQMessage;
} {
  const parts: string[] = [];
  const mediaKinds: string[] = [];
  let replyId = '';
  let replyTargetIsSelf = false;
  let replySource: RawQQMessage | undefined;

  for (const seg of Array.isArray(segments) ? segments : []) {
    const type = String(seg?.type ?? '');
    const data = seg?.data ?? {};
    if (type === 'text') {
      const t = String(data.text ?? '');
      if (t) parts.push(t);
    } else if (type === 'at') {
      const qq = String(data.qq ?? '');
      const name = String(data.name ?? '').trim();
      parts.push(qq === 'all' ? '@全体成员' : `@${name || qq}`);
    } else if (type === 'reply') {
      if (data.id != null) replyId = String(data.id);
      if (data.nativeSelf === true) replyTargetIsSelf = true;
      if (data.source && typeof data.source === 'object') {
        replySource = data.source as RawQQMessage;
      }
    } else if (type === 'image') {
      const isSticker = Number(data.sub_type) === 1;
      mediaKinds.push(isSticker ? 'sticker' : 'image');
      parts.push(isSticker ? '[动画表情]' : '[图片]');
    } else if (type === 'mface') {
      mediaKinds.push('sticker');
      const label = String(data.summary ?? '').trim();
      parts.push(label ? `[表情:${label}]` : '[表情]');
    } else if (type === 'face') {
      mediaKinds.push('face');
      parts.push('[系统表情]');
    } else if (type === 'video') {
      mediaKinds.push('video');
      parts.push('[视频]');
    } else if (type === 'forward') {
      mediaKinds.push('forward');
      const fid = String(data.id ?? '').trim();
      const fwdCard = typeof data.xmlContent === 'string' && data.xmlContent.trim() ? parseQQSegmentCard(seg) : null;
      const fwdHint = fwdCard
        ? [fwdCard.title, fwdCard.desc].filter(Boolean).join(' / ').slice(0, 80)
        : '';
      parts.push(fid ? (fwdHint ? `[转发消息 id=${fid}｜${fwdHint}]` : `[转发消息 id=${fid}]`) : (fwdHint ? `[合并转发：${fwdHint}]` : '[合并转发]'));
    } else if (
      type === 'card' ||
      type === 'json' ||
      type === 'ark' ||
      type === 'xml' ||
      type === 'redPacket' ||
      type === 'calendar' ||
      type === 'markdown' ||
      type === 'button' ||
      type === 'location'
    ) {
      mediaKinds.push('card');
      const parsed = parseQQSegmentCard(seg);
      parts.push(parsed ? formatQQCardText(parsed) : formatQQCardText(data.data ?? data.content ?? data));
    } else if (type === 'liveGift') {
      const giftLabel = String(data.text || data.name || '').trim();
      parts.push(giftLabel ? `[礼物:${giftLabel}]` : '[礼物]');
    } else if (type === 'call') {
      const callLabel = String(data.text || '').trim();
      parts.push(callLabel ? `[通话:${callLabel}]` : '[通话]');
    } else if (type === 'file') {
      const name = String(data.name ?? '').trim();
      parts.push(name ? `[文件:${name}]` : '[文件]');
    } else if (type === 'voice' || type === 'record') {
      mediaKinds.push('voice');
      const seconds = Number(data.duration);
      parts.push(Number.isFinite(seconds) && seconds > 0 ? `[语音 ${seconds}秒]` : '[语音]');
    }
  }
  return { text: parts.join('').trim(), mediaKinds, replyId, replyTargetIsSelf, replySource };
}

export function formatRawMessageForModel(
  raw: RawQQMessage,
  opts: { selfId?: string; ownerQQ?: string; seq?: number; maxTextChars?: number } = {},
): ModelMessageView {
  const userId = String(raw.user_id ?? raw.sender?.user_id ?? '');
  const sender = String(raw.sender?.card || raw.sender?.nickname || userId || '未知');
  const extracted = extractSegmentsSummary(raw.message);
  const { cards } = extractCardsFromSegments(raw.message);
  const forwardIds = extractForwardIds(raw.message);
  const limit = opts.maxTextChars ?? 8_000;
  const chars = extracted.text.length > limit ? Array.from(extracted.text) : undefined;
  const clipped = chars && chars.length > limit;
  const time = normalizeEpochMs(raw.time);
  const view: ModelMessageView = {
    messageId: raw.message_id != null ? `id:${String(raw.message_id)}` : '',
    userId,
    sender,
    text: clipped ? chars.slice(0, limit).join('') + '…' : extracted.text,
    ...(clipped ? { textTruncated: true, textLength: chars.length } : {}),
    time,
    isSelf: Boolean(opts.selfId && userId === opts.selfId),
    isOwner: Boolean(opts.ownerQQ && userId === opts.ownerQQ),
    hasMedia: extracted.mediaKinds.some((k) => k !== 'forward' && k !== 'card') || cards.some((c) => c.hasCover),
    hasForward: forwardIds.length > 0,
    mediaKinds: extracted.mediaKinds.length ? extracted.mediaKinds : undefined,
    ...(forwardIds.length ? { forwardIds } : {}),
    ...(cards.length ? { cards } : {}),
  };
  if (opts.seq != null && Number.isSafeInteger(opts.seq) && opts.seq > 0) view.seq = opts.seq;
  if (extracted.replyId || extracted.replySource) {
    const src = extracted.replySource;
    const srcExt = src ? extractSegmentsSummary(src.message) : null;
    const srcFwd = src ? extractForwardIds(src.message) : [];
    view.replyTo = {
      ...(extracted.replyId ? { messageId: `id:${extracted.replyId}` } : {}),
      ...(src?.user_id != null ? { userId: String(src.user_id) } : {}),
      ...(src?.sender?.nickname ? { sender: String(src.sender.nickname) } : {}),
      ...(srcExt?.text ? { text: srcExt.text.slice(0, 200) } : {}),
      ...(src?.time ? { time: normalizeEpochMs(src.time) } : {}),
      ...(srcExt?.mediaKinds.length ? { hasMedia: true } : {}),
      ...(srcFwd.length ? { forwardIds: srcFwd } : {}),
    };
  }
  return view;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function compactModelMessage(message: unknown, now = Date.now()): unknown {
  if (!isPlainRecord(message)) return message;
  const out: Record<string, unknown> = { ...message };
  for (const key of OPTIONAL_FIELDS) {
    const v = out[key];
    if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) delete out[key];
  }
  for (const key of DEFAULT_FALSE_FIELDS) {
    if (out[key] === false) delete out[key];
  }
  if (out.messageId) delete out.seq;
  const stamp = Number(out.time);
  if (Number.isFinite(stamp) && stamp > 0) {
    delete out.time;
    out.at = localStamp(stamp, now);
    delete out.ago;
  }
  if (isPlainRecord(out.replyTo)) {
    out.replyTo = compactModelMessage(out.replyTo, now);
    if (isPlainRecord(out.replyTo) && Object.keys(out.replyTo).length === 0) delete out.replyTo;
  }
  return out;
}

export function compactModelData(data: unknown, now = Date.now()): unknown {
  if (Array.isArray(data)) return data.map((item) => compactModelData(item, now));
  if (!isPlainRecord(data)) return data;
  if (Array.isArray(data.messages) && data.messages.every(m => isPlainRecord(m) && 'messageId' in m)) {
    const { messages, pendingDirectReminders, ...rest } = data;
    const ordered = [...messages].reverse().sort((a, b) => Number(a.time) - Number(b.time));
    return {
      ...rest,
      ...(Array.isArray(pendingDirectReminders) && {
        pendingDirectReminders: pendingDirectReminders.map(m => compactModelMessage(m, now)),
      }),
      messages: ordered.map(m => compactModelMessage(m, now)),
    };
  }
  return Object.fromEntries(
    Object.entries(data).map(([k, v]) => [
      k,
      k === 'messages' && Array.isArray(v)
        ? v.map((item) => compactModelMessage(item, now))
        : compactModelData(v, now),
    ]),
  );
}

export function serializeModelData(data: unknown, now = Date.now()): string {
  return JSON.stringify(compactModelData(data, now));
}

export function isPokeToSelf(event: RawQQMessage | null | undefined): boolean {
  const self = String(event?.self_id ?? '');
  const sender = String(event?.sender_id ?? event?.user_id ?? '');
  return (
    event?.notice_type === 'notify' &&
    event?.sub_type === 'poke' &&
    /^[1-9]\d*$/.test(self) &&
    /^[1-9]\d*$/.test(sender) &&
    sender !== self &&
    String(event?.target_id ?? '') === self
  );
}

export function classifyIncomingWake(input: {
  kind: 'private' | 'group';
  message?: readonly QQSegment[];
  selfId: string;
  replyTargetIsSelf?: boolean;
  text?: string;
  attentionKeywords?: readonly string[];
  roleCardNames?: readonly string[];
  reminders?: Partial<QQRemindersConfig>;
}): string | null {
  const rem = input.reminders ?? {};
  if (input.kind === 'private') return rem.private !== false ? 'private' : null;
  const self = String(input.selfId ?? '').trim();
  const nativeAtSelf =
    Boolean(self) &&
    Array.isArray(input.message) &&
    input.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq ?? '') === self);
  if (nativeAtSelf && rem.atMention !== false) return 'atMention';
  if (input.replyTargetIsSelf === true && rem.reply !== false) return 'reply';

  const normalized = String(input.text ?? '').normalize('NFKC').toLocaleLowerCase();
  if (rem.roleCardName !== false) {
    for (const rawName of input.roleCardNames ?? []) {
      const name = String(rawName ?? '').trim();
      const target = name.normalize('NFKC').toLocaleLowerCase();
      if (target.length >= 2 && normalized.includes(target)) return `roleCardName:${name}`;
    }
  }
  if (rem.keyword !== false) {
    for (const rawKw of input.attentionKeywords ?? []) {
      const kw = String(rawKw ?? '').trim();
      const target = kw.normalize('NFKC').toLocaleLowerCase();
      if (target.length >= 2 && normalized.includes(target)) return `keyword:${kw}`;
    }
  }
  return null;
}

export function wakeReasonBase(reason: string): string {
  return String(reason ?? '').split('@seq')[0].split(':')[0];
}

export function isDirectWakeReason(reason: string): boolean {
  const base = wakeReasonBase(reason);
  return base !== 'groupFollowup' && base !== 'groupActivity';
}
