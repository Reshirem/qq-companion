export interface ParsedQQCard {
  app?: string;
  tag?: string;
  title?: string;
  desc?: string;
  author?: string;
  prompt?: string;
  url?: string;
  previewUrl?: string;
  invite?: { groupId: string; groupName?: string; seq?: string; senderId?: string };
}

export interface CompactQQCard {
  tag?: string;
  title?: string;
  desc?: string;
  author?: string;
  prompt?: string;
  url?: string;
  hasCover?: boolean;
  inviteGroupId?: string;
}

const MAX_RAW_CHARS = 32_768;
const MAX_CARDS_PER_MSG = 4;

const PURE_TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'spm_id_from', 'from_spmid',
  'share_source', 'share_medium', 'share_plat', 'share_session_id',
  'share_tag', 'share_from', 'share_times', 'share_id', 'share_copy_from',
  'bbid', 'buvid', 'vd_source', 'unique_k', 'is_story_h5', 'plat_id',
  'xsec_source', 'seid',
]);
const SHARE_TRACKING_PARAMS = new Set([
  'share_source', 'share_medium', 'share_plat', 'share_session_id',
  'share_tag', 'share_from', 'share_times', 'share_id', 'share_copy_from',
  'bbid', 'buvid', 'vd_source', 'unique_k',
]);

export function truncateCodePoints(text: string, max: number): string {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  let cut = max;
  const code = s.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return cut > 0 ? s.slice(0, cut) : s.slice(0, 2);
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function cleanText(value: unknown, max = 240): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const t = String(value)
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t ? truncateCodePoints(t, max) : '';
}

function safeHttpUrl(value: unknown, opts: { max?: number; stripTracking?: boolean } = {}): string {
  let raw = cleanText(value, 2048);
  if (!raw) return '';
  if (raw.startsWith('//') && raw.length > 2 && !raw.startsWith('///')) raw = `https:${raw}`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
  if (opts.stripTracking && u.searchParams.size > 0) {
    let strippedShare = false;
    for (const k of [...u.searchParams.keys()]) {
      const low = k.toLowerCase();
      if (PURE_TRACKING_PARAMS.has(low)) {
        if (SHARE_TRACKING_PARAMS.has(low)) strippedShare = true;
        u.searchParams.delete(k);
      }
    }
    if (strippedShare) {
      for (const k of [...u.searchParams.keys()]) {
        if (k.toLowerCase() === 'ts') u.searchParams.delete(k);
      }
    }
  }
  const normalized = u.toString();
  return normalized.length <= (opts.max ?? 512) ? normalized : '';
}

function parseGroupInviteUrl(value: unknown): ParsedQQCard['invite'] | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'mqqapi:' || u.hostname !== 'group' || u.pathname !== '/invite_join') return null;
  const groupId = String(u.searchParams.get('groupcode') || '').trim();
  if (!/^[1-9]\d{0,18}$/.test(groupId)) return null;
  const groupName = cleanText(u.searchParams.get('groupname') || '', 100);
  const seq = String(u.searchParams.get('msgseq') || '').trim();
  const senderId = String(u.searchParams.get('senderuin') || '').trim();
  return {
    groupId,
    ...(groupName ? { groupName } : {}),
    ...(/^[1-9]\d{0,24}$/.test(seq) ? { seq } : {}),
    ...(/^[1-9]\d{0,18}$/.test(senderId) ? { senderId } : {}),
  };
}

function pickMetaEntry(meta: unknown): { key: string; obj: Record<string, unknown> | null } {
  if (!isPlainObj(meta)) return { key: '', obj: null };
  for (const preferred of ['news', 'detail_1', 'music', 'feed', 'activity', 'contact', 'detail']) {
    if (isPlainObj(meta[preferred])) return { key: preferred, obj: meta[preferred] as Record<string, unknown> };
  }
  for (const [k, v] of Object.entries(meta)) {
    if (isPlainObj(v)) return { key: k, obj: v };
  }
  return { key: '', obj: null };
}

export function parseQQCard(raw: unknown): ParsedQQCard | null {
  if (raw == null) return null;
  let obj: unknown = raw;
  if (isPlainObj(raw) && (raw.data != null || raw.content != null)) {
    const candidate = raw.data ?? raw.content;
    if (typeof candidate === 'string' || isPlainObj(candidate)) obj = candidate;
  }
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed || trimmed.length > MAX_RAW_CHARS) return null;
    try { obj = JSON.parse(trimmed); } catch { return null; }
  }
  if (!isPlainObj(obj)) return null;

  const app = cleanText(obj.app, 80);
  const prompt = cleanText(obj.prompt, 160);
  const { key: metaKey, obj: metaObj } = pickMetaEntry(obj.meta);

  let tag = cleanText(metaObj?.tag ?? metaObj?.source_name ?? metaObj?.app_name ?? '', 40);
  let title = cleanText(metaObj?.title ?? '', 160);
  if (metaKey === 'detail_1' && !tag && title) {
    tag = cleanText(title, 40);
    title = '';
  }
  const desc = cleanText(metaObj?.desc ?? metaObj?.summary ?? metaObj?.brief ?? obj.desc ?? '', 240);
  const author = cleanText(metaObj?.author ?? metaObj?.creator ?? metaObj?.authorName ?? '', 60);

  let url = '';
  for (const c of [metaObj?.jumpUrl, metaObj?.qqdocurl, metaObj?.url, metaObj?.musicUrl, metaObj?.targetUrl, metaObj?.webUrl, obj.sourceUrl]) {
    const valid = safeHttpUrl(c, { max: 512, stripTracking: true });
    if (valid) { url = valid; break; }
  }

  const newsObj = isPlainObj(obj.meta) && isPlainObj(obj.meta.news) ? (obj.meta.news as Record<string, unknown>) : null;
  const invite = parseGroupInviteUrl(metaObj?.jumpUrl) || parseGroupInviteUrl(newsObj?.jumpUrl) || undefined;

  let previewUrl = '';
  if (!invite) {
    for (const c of [metaObj?.preview, metaObj?.picUrl, metaObj?.cover, metaObj?.image, metaObj?.img]) {
      const valid = safeHttpUrl(c, { max: 1024, stripTracking: false });
      if (valid) { previewUrl = valid; break; }
    }
  }
  if (!tag && !title && !desc && !author && !prompt && !url && !previewUrl && !invite) return null;

  return {
    ...(app ? { app } : {}),
    ...(tag ? { tag } : {}),
    ...(title ? { title } : {}),
    ...(desc ? { desc } : {}),
    ...(author ? { author } : {}),
    ...(prompt ? { prompt } : {}),
    ...(url ? { url } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(invite ? { invite } : {}),
  };
}

function normDedup(text: string | undefined): string {
  return String(text ?? '').replace(/^\[(?:QQ小程序|链接|分享帖子)\]\s*/u, '').replace(/\s+/g, '').toLocaleLowerCase();
}

export function formatQQCardText(rawOrCard: unknown): string {
  const card = isPlainObj(rawOrCard) && ('tag' in rawOrCard || 'title' in rawOrCard || 'url' in rawOrCard || 'desc' in rawOrCard)
    ? (rawOrCard as ParsedQQCard)
    : parseQQCard(rawOrCard);
  if (!card) return '[卡片消息]';

  const parts: string[] = [];
  const head: string[] = [];
  if (card.tag) head.push(card.tag);
  if (card.title && normDedup(card.title) !== normDedup(card.tag)) head.push(card.title);
  const header = head.join('｜');
  if (header) parts.push(header);
  if (card.desc && normDedup(card.desc) !== normDedup(card.title) && normDedup(card.desc) !== normDedup(header)) {
    parts.push(card.desc);
  }
  if (card.author && !parts.some((p) => normDedup(p).includes(normDedup(card.author)))) {
    parts.push(`作者：${card.author}`);
  }
  if (card.prompt) {
    const pn = normDedup(card.prompt);
    if (!parts.some((p) => { const x = normDedup(p); return x && (x === pn || x.includes(pn) || pn.includes(x)); })) {
      parts.push(card.prompt);
    }
  }
  let body = parts.length >= 2 && header ? `${parts[0]} — ${parts.slice(1).join(' / ')}` : parts.join(' — ');
  if (card.invite?.groupId) {
    body = body ? `${body}（群号 ${card.invite.groupId}）` : `群邀请（群号 ${card.invite.groupId}）`;
  }
  if (!body && !card.url) return '[卡片消息]';
  if (!card.url) return truncateCodePoints(`[卡片：${body}]`, 420);
  const totalBudget = Math.max(420, card.url.length + 60);
  const bodyBudget = Math.max(40, totalBudget - 6 - card.url.length);
  const fitted = body ? truncateCodePoints(body, bodyBudget) : '';
  return `[卡片：${fitted ? `${fitted} ${card.url}` : card.url}]`;
}

export function extractCardsFromSegments(segments: readonly { type?: string; data?: Record<string, unknown> }[] | undefined): {
  cards: CompactQQCard[];
  coverUrls: Array<{ url: string; summary: string }>;
} {
  const cards: CompactQQCard[] = [];
  const coverUrls: Array<{ url: string; summary: string }> = [];
  if (!Array.isArray(segments)) return { cards, coverUrls };
  for (const seg of segments) {
    if (!seg || (seg.type !== 'card' && seg.type !== 'json')) continue;
    const d = seg.data ?? {};
    const card = parseQQCard(d.data ?? d.content ?? d);
    if (!card) continue;
    const entry: CompactQQCard = {
      ...(card.tag ? { tag: card.tag } : {}),
      ...(card.title && normDedup(card.title) !== normDedup(card.tag) ? { title: card.title } : {}),
      ...(card.desc && normDedup(card.desc) !== normDedup(card.title) ? { desc: card.desc } : {}),
      ...(card.author ? { author: card.author } : {}),
      ...(!card.title && !card.desc && card.prompt ? { prompt: card.prompt } : {}),
      ...(card.url ? { url: card.url } : {}),
      ...(card.previewUrl ? { hasCover: true } : {}),
      ...(card.invite?.groupId ? { inviteGroupId: card.invite.groupId } : {}),
    };
    if (card.previewUrl && !card.invite) {
      coverUrls.push({ url: card.previewUrl, summary: card.tag ? `${card.tag}卡片封面` : '卡片封面' });
    }
    if (Object.keys(entry).length > 0) {
      cards.push(entry);
      if (cards.length >= MAX_CARDS_PER_MSG) break;
    }
  }
  return { cards, coverUrls };
}
