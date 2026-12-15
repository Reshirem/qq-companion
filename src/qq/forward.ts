import { extractCardsFromSegments, formatQQCardText, parseQQSegmentCard, truncateCodePoints, type CompactQQCard } from './card.ts';

export interface MediaDescriptor {
  kind: 'image' | 'sticker' | 'face' | 'video' | 'cardCover';
  file?: string;
  url?: string;
  subType?: string;
  faceId?: string;
  emojiId?: string;
  emojiPackageId?: string;
  summary?: string;
  duration?: number;
  size?: number;
  width?: number;
  height?: number;
  nativeForwardId?: string;
  nativeMessageId?: string;
  imageRef?: string;
  videoRef?: string;
  index?: number;
}

export interface FormattedForwardNode {
  index: number;
  sender: string;
  userId: string | null;
  time: number | null;
  messageId: string | null;
  text: string;
  media: MediaDescriptor[];
  cards?: CompactQQCard[];
  nestedForwardIds: string[];
}

export function sanitizeForwardId(value: unknown): string {
  const s = String(value ?? '').trim();
  if (!s || s.length > 256 || !/^[\w:.\-/=+@]+$/.test(s)) return '';
  return s;
}

export function forwardIdFromData(data: unknown): string {
  const d = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return sanitizeForwardId(d.id ?? d.res_id ?? d.file_id ?? d.forward_id ?? '');
}

export function extractForwardIds(segments: readonly { type?: string; data?: Record<string, unknown> }[] | undefined): string[] {
  if (!Array.isArray(segments)) return [];
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg.type !== 'forward') continue;
    const id = forwardIdFromData(seg.data);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

export function segmentToMediaDescriptor(seg: { type?: string; data?: Record<string, unknown> }): MediaDescriptor | null {
  if (!seg || typeof seg !== 'object') return null;
  const d = seg.data ?? {};
  if (seg.type === 'image' || seg.type === 'mface') {
    const file = String(d.file ?? d.file_id ?? d.filename ?? '');
    const url = String(d.url ?? d.src ?? '');
    const emojiId = String(d.emoji_id ?? d.emojiId ?? '');
    const subType = String(d.sub_type ?? d.subType ?? (seg.type === 'mface' ? '1' : ''));
    if (file || url || emojiId) {
      return {
        kind: subType === '1' || Boolean(emojiId) ? 'sticker' : 'image',
        ...(file ? { file } : {}),
        ...(url ? { url } : {}),
        ...(subType ? { subType } : {}),
        ...(emojiId ? { emojiId, emojiPackageId: String(d.emoji_package_id ?? d.emojiPackageId ?? '') } : {}),
        ...(d.summary ? { summary: String(d.summary).slice(0, 60) } : {}),
        ...(d.nativeForwardId ? { nativeForwardId: String(d.nativeForwardId), nativeMessageId: String(d.nativeMessageId ?? '') } : {}),
      };
    }
  }
  if (seg.type === 'face') {
    const faceId = String(d.id ?? d.face_id ?? '');
    if (faceId) return { kind: 'face', faceId };
  }
  if (seg.type === 'video') {
    const file = String(d.file ?? d.file_id ?? d.md5 ?? '');
    if (file) {
      const duration = Number(d.duration);
      const size = Number(d.size);
      const width = Number(d.width);
      const height = Number(d.height);
      return {
        kind: 'video',
        file,
        ...(Number.isFinite(duration) && duration > 0 ? { duration: Math.round(duration) } : {}),
        ...(Number.isFinite(size) && size > 0 ? { size: Math.round(size) } : {}),
        ...(Number.isFinite(width) && width > 0 ? { width: Math.round(width) } : {}),
        ...(Number.isFinite(height) && height > 0 ? { height: Math.round(height) } : {}),
        ...(d.nativeForwardId ? { nativeForwardId: String(d.nativeForwardId), nativeMessageId: String(d.nativeMessageId ?? '') } : {}),
      };
    }
  }
  if (seg.type === 'card' || seg.type === 'json' || seg.type === 'ark' || seg.type === 'xml') {
    const card = parseQQSegmentCard(seg);
    if (card?.previewUrl && !card.invite) {
      return { kind: 'cardCover', url: card.previewUrl, summary: card.tag ? `${card.tag}卡片封面` : '卡片封面' };
    }
  }
  return null;
}

function segmentText(seg: unknown): string {
  if (typeof seg === 'string') return seg;
  if (!seg || typeof seg !== 'object') return '';
  const s = seg as { type?: string; data?: Record<string, unknown> };
  const d = s.data ?? {};
  switch (s.type) {
    case 'text': return String(d.text ?? '');
    case 'at': return d.qq === 'all' ? '@全体成员' : `@${d.name || d.qq || ''}`;
    case 'face': return `[表情${d.id ?? ''}]`;
    case 'mface': {
      const sum = String(d.summary ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 30);
      return sum ? `[表情包:${sum}]` : '[表情包]';
    }
    case 'image': return String(d.sub_type ?? d.subType ?? '') === '1' ? '[动画表情]' : '[图片]';
    case 'video': return '[视频]';
    case 'file': return `[文件:${d.name ?? ''}]`;
    case 'reply': return '[引用]';
    case 'forward': return '[合并转发]';
    case 'card':
    case 'json':
    case 'ark':
    case 'xml':
    case 'redPacket':
    case 'calendar':
    case 'markdown':
    case 'button':
    case 'location': {
      const parsed = parseQQSegmentCard(s);
      return parsed ? formatQQCardText(parsed) : formatQQCardText(d.data ?? d.content ?? d);
    }
    default: return `[${s.type ?? '消息'}]`;
  }
}

function extractNodeSegments(node: Record<string, unknown>): Array<{ type?: string; data?: Record<string, unknown> }> {
  const data = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : {};
  const cand = node.message ?? node.content ?? data.message ?? data.content;
  if (Array.isArray(cand)) return cand as Array<{ type?: string; data?: Record<string, unknown> }>;
  if (cand && typeof cand === 'object' && 'type' in cand) return [cand as { type?: string; data?: Record<string, unknown> }];
  return [];
}

function extractNodeText(node: Record<string, unknown>): string {
  const segs = extractNodeSegments(node);
  if (segs.length) return segs.map(segmentText).join('').trim();
  const data = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : {};
  const raw = node.text ?? node.content ?? data.text ?? data.content;
  return typeof raw === 'string' ? raw.replace(/\[CQ:[^\]]*\]/gi, '[媒体]').trim() : '';
}

export function formatForwardResponse(
  data: unknown,
  opts: { maxMessages?: number; maxCharsPerMessage?: number } = {},
): { total: number; truncated: boolean; messages: FormattedForwardNode[] } {
  const maxMessages = Math.max(1, Math.min(100, opts.maxMessages ?? 50));
  const maxChars = Math.max(1, Math.min(2000, opts.maxCharsPerMessage ?? 500));
  const root = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const rawList = Array.isArray(data)
    ? data
    : (Array.isArray(root.messages) ? root.messages : []);
  const total = Number.isSafeInteger(root.total) && Number(root.total) >= rawList.length ? Number(root.total) : rawList.length;

  let textTruncated = false;
  const messages: FormattedForwardNode[] = rawList.slice(0, maxMessages).map((item, idx) => {
    const node = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const d = node.data && typeof node.data === 'object' ? (node.data as Record<string, unknown>) : {};
    const senderObj = node.sender && typeof node.sender === 'object' ? (node.sender as Record<string, unknown>) : {};
    const sender = truncateCodePoints(
      String(senderObj.nickname || senderObj.card || senderObj.user_id || d.name || d.nickname || d.uin || node.name || '未知'),
      80,
    );
    const uid = senderObj.user_id ?? d.uin ?? d.user_id ?? node.uin ?? node.user_id ?? null;
    const rawTime = node.time ?? d.time;
    const time = rawTime != null && Number.isFinite(Number(rawTime)) ? Number(rawTime) : null;
    const mid = node.message_id ?? node.messageId ?? d.message_id ?? d.id ?? null;

    const fullText = extractNodeText(node);
    const text = truncateCodePoints(fullText, maxChars);
    if (fullText.length > maxChars) textTruncated = true;

    const segs = extractNodeSegments(node);
    const media: MediaDescriptor[] = [];
    for (const seg of segs) {
      const m = segmentToMediaDescriptor(seg);
      if (m) media.push(m);
    }
    const { cards } = extractCardsFromSegments(segs);
    const nestedForwardIds = extractForwardIds(segs);
    return {
      index: idx + 1,
      sender,
      userId: uid != null ? String(uid) : null,
      time,
      messageId: mid != null ? String(mid) : null,
      text,
      media,
      ...(cards.length ? { cards } : {}),
      nestedForwardIds,
    };
  });

  return {
    total,
    truncated: total > maxMessages || root.truncated === true || textTruncated,
    messages,
  };
}
