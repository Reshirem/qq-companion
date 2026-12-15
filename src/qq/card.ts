export type QQCardKind =
  | 'link'
  | 'miniapp'
  | 'music'
  | 'location'
  | 'contact'
  | 'group_invite'
  | 'forward'
  | 'notice'
  | 'feed'
  | 'red_packet'
  | 'calendar'
  | 'markdown'
  | 'xml'
  | 'generic';

export type QQCardFormat = 'ark_json' | 'xml' | 'element';

export type QQCardSendMethodHint =
  | 'native_contact'
  | 'native_forward'
  | 'reuse_message'
  | 'sign_service'
  | 'sign_service_or_reuse'
  | 'raw_ark'
  | 'xml_raw'
  | 'not_directly_sendable';

export interface ParsedQQCard {
  kind: QQCardKind;
  format: QQCardFormat;
  app?: string;
  view?: string;
  ver?: string;
  bizsrc?: string;
  hasToken?: boolean;
  tag?: string;
  title?: string;
  desc?: string;
  author?: string;
  prompt?: string;
  url?: string;
  audioUrl?: string;
  previewUrl?: string;
  location?: { name?: string; address?: string; lat?: number; lng?: number };
  contact?: { kind: 'user' | 'group'; id: string; name?: string };
  invite?: { groupId: string; groupName?: string; seq?: string; senderId?: string };
  items?: string[];
  buttons?: string[];
  fields?: Record<string, string>;
  fieldMap?: Record<string, string>;
  sendMethodHint?: QQCardSendMethodHint;
}

export interface CompactQQCard {
  kind?: QQCardKind;
  tag?: string;
  title?: string;
  desc?: string;
  author?: string;
  prompt?: string;
  url?: string;
  audioUrl?: string;
  location?: string;
  contact?: { kind: 'user' | 'group'; id: string; name?: string };
  items?: string[];
  buttons?: string[];
  hasCover?: boolean;
  inviteGroupId?: string;
  hasDetail?: boolean;
}

export interface ExtractedCardTemplate {
  templateKey: string;
  format: 'ark_json' | 'xml';
  category: QQCardKind;
  app: string;
  view: string;
  tag: string;
  bizsrc: string;
  hasToken: boolean;
  sendMethod: QQCardSendMethodHint;
  fieldMap: Record<string, string>;
  skeletonText: string;
}

const MAX_RAW_CHARS = 131_072;
const MAX_CARDS_PER_MSG = 4;
const MAX_WALK_DEPTH = 6;
const MAX_WALK_NODES = 120;
const BARE_HOST_URL_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?\/\S+$/i;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]{12,}={0,2}$/;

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

const SENSITIVE_OR_NOISE_KEYS = new Set([
  'token', 'sign', 'sig', 'signature', 'ticket', 'authkey', 'skey', 'pskey', 'cookie',
  'appid', 'app_id', 'app_type', 'bizsrc', 'ver', 'version', 'ctime', 'timestamp', 'ts',
  'uin', 'uid', 'openid', 'unionid', 'msgid', 'uniseq', 'resid', 'fileid', 'md5', 'hash',
  'autosize', 'forward', 'round', 'width', 'height', 'type', 'style', 'flag', 'scene',
  'icon', 'source_icon', 'avatar', 'headimg', 'preview', 'picurl', 'cover', 'image', 'img',
  'jumpurl', 'qqdocurl', 'url', 'musicurl', 'targeturl', 'weburl', 'sourceurl', 'androidpkg',
  'iospkg', 'pkg', 'scheme', 'action', 'actiondata', 'templateid', 'serviceid',
]);

const STRUCTURAL_STRING_KEYS = new Set([
  'app', 'view', 'ver', 'bizsrc', 'type', 'templateid', 'serviceid', 'appid', 'app_type',
  'from', 'action', 'autosize', 'forward', 'round', 'width', 'height',
]);

const KIND_LABELS: Record<QQCardKind, string> = {
  link: '卡片',
  miniapp: '小程序卡片',
  music: '音乐卡片',
  location: '位置卡片',
  contact: '名片卡片',
  group_invite: '群邀请卡片',
  forward: '合并转发卡片',
  notice: '公告卡片',
  feed: '动态卡片',
  red_packet: '红包',
  calendar: '日程卡片',
  markdown: '富文本卡片',
  xml: 'XML卡片',
  generic: '卡片',
};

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

function decodeXmlEntities(text: string): string {
  return String(text ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d{1,7});/g, (_, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function tryDecodeBase64Utf8(raw: unknown, max = 240): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length % 4 !== 0 || !STRICT_BASE64_RE.test(s)) return '';
  try {
    const decoded = Buffer.from(s, 'base64').toString('utf8');
    if (!decoded || decoded.includes('\uFFFD')) return '';
    // Ensure it looks like readable text rather than arbitrary binary bytes.
    const controlCount = (decoded.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g) ?? []).length;
    if (controlCount > 0) return '';
    return cleanText(decoded, max);
  } catch {
    return '';
  }
}

export function safeHttpUrl(
  value: unknown,
  opts: { max?: number; stripTracking?: boolean; allowBareHost?: boolean } = {},
): string {
  let raw = cleanText(value, 2048);
  if (!raw) return '';
  if (raw.startsWith('//') && raw.length > 2 && !raw.startsWith('///')) {
    raw = `https:${raw}`;
  } else if (opts.allowBareHost && !/^[a-z][a-z0-9+.-]*:/i.test(raw) && BARE_HOST_URL_RE.test(raw)) {
    raw = `https://${raw}`;
  }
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

function parseContactUrl(value: unknown): ParsedQQCard['contact'] | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !raw.startsWith('mqqapi:')) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'mqqapi:') return null;
  if (u.hostname === 'card' && u.pathname.includes('show_pslcard')) {
    const uin = String(u.searchParams.get('uin') || u.searchParams.get('groupcode') || '').trim();
    if (!/^[1-9]\d{4,19}$/.test(uin)) return null;
    const cardType = String(u.searchParams.get('card_type') || '').toLowerCase();
    return { kind: cardType === 'group' ? 'group' : 'user', id: uin };
  }
  if (u.hostname === 'group' && (u.pathname.includes('info') || u.pathname.includes('profile'))) {
    const gid = String(u.searchParams.get('groupcode') || u.searchParams.get('uin') || '').trim();
    if (/^[1-9]\d{4,19}$/.test(gid)) return { kind: 'group', id: gid };
  }
  return null;
}

function pickMetaEntry(meta: unknown): { key: string; obj: Record<string, unknown> | null } {
  if (!isPlainObj(meta)) return { key: '', obj: null };
  for (const preferred of [
    'Location.Search', 'music', 'contact', 'news', 'detail_1', 'mannounce',
    'feed', 'activity', 'detail', 'troopnotice', 'guild', 'miniapp', 'data',
  ]) {
    if (isPlainObj(meta[preferred])) return { key: preferred, obj: meta[preferred] as Record<string, unknown> };
  }
  for (const [k, v] of Object.entries(meta)) {
    if (isPlainObj(v)) return { key: k, obj: v };
  }
  return { key: '', obj: null };
}

function deriveSendMethodHint(info: {
  kind: QQCardKind;
  format: QQCardFormat;
  hasToken: boolean;
}): QQCardSendMethodHint {
  if (info.kind === 'contact') return 'native_contact';
  if (info.kind === 'forward') return 'native_forward';
  if (info.kind === 'music') return 'sign_service';
  if (info.kind === 'red_packet' || info.kind === 'calendar' || info.kind === 'markdown') {
    return 'not_directly_sendable';
  }
  if (info.format === 'xml') return 'xml_raw';
  if (info.hasToken) return 'sign_service_or_reuse';
  return 'raw_ark';
}

function parseFiniteCoord(v: unknown, min: number, max: number): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

function tryParseNestedJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t.length < 2 || t.length > 16_384 || !t.startsWith('{') || !t.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(t);
    return isPlainObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface WalkResult {
  titles: Array<{ path: string; val: string }>;
  descs: Array<{ path: string; val: string }>;
  tags: Array<{ path: string; val: string }>;
  authors: Array<{ path: string; val: string }>;
  urls: Array<{ path: string; val: string }>;
  audioUrls: Array<{ path: string; val: string }>;
  covers: Array<{ path: string; val: string; priority: number }>;
  items: string[];
  invite?: ParsedQQCard['invite'];
  contact?: ParsedQQCard['contact'];
  fields: Record<string, string>;
}

function walkCardTree(root: unknown, basePath = ''): WalkResult {
  const out: WalkResult = {
    titles: [],
    descs: [],
    tags: [],
    authors: [],
    urls: [],
    audioUrls: [],
    covers: [],
    items: [],
    fields: {},
  };
  let visited = 0;

  const visit = (node: unknown, curPath: string, depth: number): void => {
    if (visited >= MAX_WALK_NODES || depth > MAX_WALK_DEPTH || node == null) return;
    visited += 1;

    if (Array.isArray(node)) {
      for (let i = 0; i < Math.min(node.length, 10); i++) {
        const el = node[i];
        if (typeof el === 'string') {
          const t = cleanText(el, 160);
          if (t && !safeHttpUrl(t) && out.items.length < 6) out.items.push(t);
        } else if (isPlainObj(el)) {
          const itemText = cleanText(el.text ?? el.title ?? el.content ?? el.name ?? el.desc ?? '', 160);
          if (itemText && out.items.length < 6 && !out.items.includes(itemText)) {
            out.items.push(itemText);
          }
          visit(el, `${curPath}[${i}]`, depth + 1);
        }
      }
      return;
    }

    if (!isPlainObj(node)) return;

    for (const [k, rawVal] of Object.entries(node)) {
      if (visited >= MAX_WALK_NODES) break;
      const p = curPath ? `${curPath}.${k}` : k;
      const low = k.toLowerCase();

      if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim();
        if (!trimmed) continue;

        if (!out.invite && trimmed.startsWith('mqqapi://group/invite_join')) {
          const inv = parseGroupInviteUrl(trimmed);
          if (inv) out.invite = inv;
          continue;
        }
        if (!out.contact && trimmed.startsWith('mqqapi://')) {
          const ct = parseContactUrl(trimmed);
          if (ct) out.contact = ct;
          continue;
        }

        const nested = tryParseNestedJson(trimmed);
        if (nested) {
          visit(nested, p, depth + 1);
          continue;
        }

        if (low === 'musicurl' || low === 'audiourl' || low === 'audio_url' || low === 'playurl') {
          const u = safeHttpUrl(trimmed, { max: 512, stripTracking: false });
          if (u) out.audioUrls.push({ path: p, val: u });
          continue;
        }
        if (
          low === 'preview' || low === 'picurl' || low === 'pic_url' || low === 'cover' ||
          low === 'coverurl' || low === 'cover_url' || low === 'image' || low === 'img' ||
          low === 'imgurl' || low === 'thumb' || low === 'thumbnail' || low === 'icon' ||
          low === 'source_icon' || low === 'avatar'
        ) {
          const u = safeHttpUrl(trimmed, { max: 1024, stripTracking: false, allowBareHost: true });
          if (u) {
            const priority = low === 'icon' || low === 'source_icon' || low === 'avatar' ? 1 : 2;
            out.covers.push({ path: p, val: u, priority });
          }
          continue;
        }
        if (
          low.includes('url') || low.includes('link') || low.includes('href')
        ) {
          const u = safeHttpUrl(trimmed, { max: 512, stripTracking: true });
          if (u) out.urls.push({ path: p, val: u });
          continue;
        }
        if (low === 'title' || low === 'headline' || low === 'topic' || low === 'header' || low === 'name') {
          const t = cleanText(trimmed, 160);
          if (t) out.titles.push({ path: p, val: t });
          continue;
        }
        if (
          low === 'desc' || low === 'description' || low === 'subtitle' || low === 'sub_title' ||
          low === 'summary' || low === 'brief' || low === 'content' || low === 'text' ||
          low === 'msg' || low === 'body' || low === 'tips' || low === 'address'
        ) {
          const t = cleanText(trimmed, 240);
          if (t) out.descs.push({ path: p, val: t });
          continue;
        }
        if (low === 'tag' || low === 'source_name' || low === 'app_name' || low === 'appname' || low === 'source' || low === 'from') {
          const t = cleanText(trimmed, 40);
          if (t) out.tags.push({ path: p, val: t });
          continue;
        }
        if (
          low === 'author' || low === 'creator' || low === 'authorname' || low === 'author_name' ||
          low === 'singer' || low === 'artist' || low === 'ownername' || low === 'nickname' ||
          (low === 'nick' && curPath.toLowerCase().includes('host'))
        ) {
          const t = cleanText(trimmed, 60);
          if (t) out.authors.push({ path: p, val: t });
          continue;
        }

        // Collect extra human-readable values for generic/unknown templates
        if (
          !SENSITIVE_OR_NOISE_KEYS.has(low) &&
          !low.includes('token') &&
          !low.includes('sign') &&
          !low.includes('secret') &&
          Object.keys(out.fields).length < 8
        ) {
          const cleaned = cleanText(trimmed, 120);
          if (
            cleaned &&
            cleaned.length >= 2 &&
            !/^[0-9a-f]{16,}$/i.test(cleaned) &&
            !/^\d{6,}$/.test(cleaned) &&
            !safeHttpUrl(cleaned)
          ) {
            out.fields[k] = cleaned;
          }
        }
      } else if (isPlainObj(rawVal) || Array.isArray(rawVal)) {
        visit(rawVal, p, depth + 1);
      }
    }
  };

  visit(root, basePath, 0);
  return out;
}

function parseXmlAttributes(tagOpen: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagOpen)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function extractXmlTagTexts(xml: string, tagName: string, max = 6): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null && out.length < max) {
    const inner = cleanText(decodeXmlEntities(m[1].replace(/<[^>]+>/g, ' ')), 240);
    if (inner) out.push(inner);
  }
  return out;
}

export function parseQQXmlCard(rawXml: string): ParsedQQCard | null {
  const trimmed = rawXml.trim();
  if (!trimmed || trimmed.length > MAX_RAW_CHARS) return null;
  if (!trimmed.startsWith('<?xml') && !trimmed.startsWith('<msg')) return null;

  const msgOpen = trimmed.match(/<msg\b[^>]*>/i)?.[0] ?? '';
  const msgAttrs = msgOpen ? parseXmlAttributes(msgOpen) : {};
  const serviceId = cleanText(msgAttrs.serviceID ?? msgAttrs.serviceId ?? '', 24);
  const prompt = cleanText(msgAttrs.brief ?? '', 160);
  const titles = extractXmlTagTexts(trimmed, 'title', 8);
  const summaries = extractXmlTagTexts(trimmed, 'summary', 4);

  const sourceOpen = trimmed.match(/<source\b[^>]*>/i)?.[0] ?? '';
  const sourceAttrs = sourceOpen ? parseXmlAttributes(sourceOpen) : {};
  const picOpen = trimmed.match(/<picture\b[^>]*>/i)?.[0] ?? '';
  const picAttrs = picOpen ? parseXmlAttributes(picOpen) : {};
  const audioOpen = trimmed.match(/<audio\b[^>]*>/i)?.[0] ?? '';
  const audioAttrs = audioOpen ? parseXmlAttributes(audioOpen) : {};

  const tag = cleanText(sourceAttrs.name ?? '', 40);
  const url = safeHttpUrl(msgAttrs.url ?? sourceAttrs.url ?? '', { max: 512, stripTracking: true });
  const audioUrl = safeHttpUrl(audioAttrs.src ?? '', { max: 512, stripTracking: false });
  const previewUrl = safeHttpUrl(picAttrs.cover ?? audioAttrs.cover ?? '', {
    max: 1024,
    stripTracking: false,
    allowBareHost: true,
  });

  const invite = parseGroupInviteUrl(msgAttrs.url) || parseGroupInviteUrl(msgAttrs.actionData) || undefined;
  const contact = parseContactUrl(msgAttrs.url) || parseContactUrl(msgAttrs.actionData) || undefined;

  const isForward =
    serviceId === '35' ||
    Boolean(msgAttrs.m_resid) ||
    /聊天记录/.test(prompt) ||
    (titles.length >= 2 && /查看\d+条转发消息/.test(summaries[0] ?? ''));
  const isMusic = Boolean(audioUrl) || serviceId === '2';
  const kind: QQCardKind = invite
    ? 'group_invite'
    : contact
      ? 'contact'
      : isForward
        ? 'forward'
        : isMusic
          ? 'music'
          : url
            ? 'link'
            : 'xml';

  const title = isForward ? (titles[0] || '聊天记录') : (titles[0] || '');
  const items = isForward ? titles.slice(1, 5) : undefined;
  const desc = summaries[0] || (!isForward && titles.length > 1 ? titles[1] : '');

  if (!tag && !title && !desc && !prompt && !url && !audioUrl && !previewUrl && !invite && !contact && !items?.length) {
    return null;
  }

  return {
    kind,
    format: 'xml',
    ...(serviceId ? { app: `xml:service:${serviceId}` } : {}),
    ...(tag ? { tag } : {}),
    ...(title ? { title } : {}),
    ...(desc ? { desc } : {}),
    ...(prompt ? { prompt } : {}),
    ...(url ? { url } : {}),
    ...(audioUrl ? { audioUrl } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(invite ? { invite } : {}),
    ...(contact ? { contact } : {}),
    ...(items?.length ? { items } : {}),
    sendMethodHint: deriveSendMethodHint({ kind, format: 'xml', hasToken: false }),
  };
}

function detectArkKind(input: {
  app: string;
  view: string;
  metaKey: string;
  invite?: ParsedQQCard['invite'];
  contact?: ParsedQQCard['contact'];
  hasLocation: boolean;
  hasAudio: boolean;
  hasUrl: boolean;
}): QQCardKind {
  const appLow = input.app.toLowerCase();
  const viewLow = input.view.toLowerCase();
  const keyLow = input.metaKey.toLowerCase();

  if (input.invite || appLow.includes('qun.invite') || appLow.includes('invite')) return 'group_invite';
  if (input.contact || appLow.includes('contact') || appLow.includes('troopsharecard') || keyLow === 'contact') return 'contact';
  if (input.hasLocation || appLow === 'com.tencent.map' || keyLow === 'location.search') return 'location';
  if (appLow.includes('multimsg')) return 'forward';
  if (
    viewLow === 'music' ||
    keyLow === 'music' ||
    appLow.includes('music') ||
    input.hasAudio
  ) {
    return 'music';
  }
  if (
    appLow.includes('mannounce') ||
    appLow.includes('troopnotice') ||
    keyLow === 'mannounce' ||
    keyLow === 'troopnotice'
  ) {
    return 'notice';
  }
  if (appLow.includes('miniapp') || keyLow === 'detail_1') return 'miniapp';
  if (
    appLow.includes('qzone') ||
    appLow.includes('channel') ||
    appLow.includes('guild') ||
    appLow.includes('gamecenter') ||
    appLow.includes('qcircle') ||
    keyLow === 'feed'
  ) {
    return 'feed';
  }
  if (appLow === 'com.tencent.structmsg' || appLow.includes('tuwen') || appLow.includes('tdoc') || keyLow === 'news' || input.hasUrl) {
    return 'link';
  }
  return 'generic';
}

export function parseQQCard(raw: unknown): ParsedQQCard | null {
  if (raw == null) return null;

  let obj: unknown = raw;
  let linkInfoFallback: Record<string, unknown> | null = null;
  if (isPlainObj(raw) && (raw.data != null || raw.content != null || raw.linkInfo != null)) {
    if (isPlainObj(raw.linkInfo)) linkInfoFallback = raw.linkInfo as Record<string, unknown>;
    const candidate = raw.data ?? raw.content;
    if (typeof candidate === 'string' && candidate.trim()) {
      obj = candidate;
    } else if (isPlainObj(candidate)) {
      obj = candidate;
    } else if (linkInfoFallback) {
      const title = cleanText(linkInfoFallback.title ?? linkInfoFallback.showText ?? '', 160);
      const desc = cleanText(linkInfoFallback.desc ?? '', 240);
      const url = safeHttpUrl(linkInfoFallback.url, { max: 512, stripTracking: true });
      const previewUrl = safeHttpUrl(linkInfoFallback.icon, { max: 1024, stripTracking: false, allowBareHost: true });
      if (!title && !desc && !url) return null;
      return {
        kind: 'link',
        format: 'element',
        tag: '链接预览',
        ...(title ? { title } : {}),
        ...(desc ? { desc } : {}),
        ...(url ? { url } : {}),
        ...(previewUrl ? { previewUrl } : {}),
        sendMethodHint: 'raw_ark',
      };
    }
  }

  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (!trimmed || trimmed.length > MAX_RAW_CHARS) return null;
    if (trimmed.startsWith('<?xml') || trimmed.startsWith('<msg')) {
      return parseQQXmlCard(trimmed);
    }
    try { obj = JSON.parse(trimmed); } catch { return null; }
  }
  if (!isPlainObj(obj)) return null;

  const app = cleanText(obj.app, 80);
  const view = cleanText(obj.view, 80);
  const ver = cleanText(obj.ver, 32);
  const bizsrc = cleanText(obj.bizsrc, 80);
  const prompt = cleanText(obj.prompt, 160);
  const configObj = isPlainObj(obj.config) ? (obj.config as Record<string, unknown>) : null;
  const hasToken = Boolean(
    configObj &&
    ((typeof configObj.token === 'string' && configObj.token.trim().length > 0) ||
      (typeof configObj.sign === 'string' && configObj.sign.trim().length > 0)),
  );

  const { key: metaKey, obj: metaObj } = pickMetaEntry(obj.meta);
  const walk = walkCardTree(isPlainObj(obj.meta) ? obj.meta : obj, isPlainObj(obj.meta) ? 'meta' : '');
  const fieldMap: Record<string, string> = {};

  // Location extraction (com.tencent.map / Location.Search)
  const locObj =
    (isPlainObj(obj.meta) && isPlainObj(obj.meta['Location.Search'])
      ? (obj.meta['Location.Search'] as Record<string, unknown>)
      : null) ||
    (metaKey === 'Location.Search' ? metaObj : null);
  let location: ParsedQQCard['location'];
  if (locObj) {
    const locName = cleanText(locObj.name ?? locObj.title ?? '', 120);
    const locAddr = cleanText(locObj.address ?? '', 200);
    const lat = parseFiniteCoord(locObj.lat, -90, 90);
    const lng = parseFiniteCoord(locObj.lng ?? locObj.lon, -180, 180);
    if (locName || locAddr || (lat != null && lng != null)) {
      location = {
        ...(locName ? { name: locName } : {}),
        ...(locAddr ? { address: locAddr } : {}),
        ...(lat != null ? { lat } : {}),
        ...(lng != null ? { lng } : {}),
      };
      if (locName) fieldMap.name = 'meta.Location.Search.name';
      if (locAddr) fieldMap.address = 'meta.Location.Search.address';
      if (lat != null) fieldMap.lat = 'meta.Location.Search.lat';
      if (lng != null) fieldMap.lng = 'meta.Location.Search.lng';
    }
  }

  // Group invite & contact extraction
  const newsObj = isPlainObj(obj.meta) && isPlainObj(obj.meta.news) ? (obj.meta.news as Record<string, unknown>) : null;
  const contactObj =
    (isPlainObj(obj.meta) && isPlainObj(obj.meta.contact) ? (obj.meta.contact as Record<string, unknown>) : null) ||
    (metaKey === 'contact' ? metaObj : null);

  const invite =
    parseGroupInviteUrl(metaObj?.jumpUrl) ||
    parseGroupInviteUrl(newsObj?.jumpUrl) ||
    walk.invite ||
    undefined;

  let contact =
    parseContactUrl(contactObj?.jumpUrl) ||
    parseContactUrl(metaObj?.jumpUrl) ||
    walk.contact ||
    undefined;
  if (contactObj) {
    const cname = cleanText(contactObj.nickname ?? contactObj.title ?? contactObj.name ?? '', 80);
    if (!contact) {
      const contactLine = cleanText(contactObj.contact ?? '', 80);
      const idMatch = /([1-9]\d{4,19})/.exec(contactLine);
      if (idMatch) {
        const isGroup = /群/.test(contactLine) || /群/.test(cleanText(contactObj.tag ?? '', 40));
        contact = { kind: isGroup ? 'group' : 'user', id: idMatch[1], ...(cname ? { name: cname } : {}) };
      }
    } else if (cname && !contact.name) {
      contact = { ...contact, name: cname };
    }
    if (contactObj.nickname) fieldMap.name = 'meta.contact.nickname';
  }

  // Tag / Title / Desc / Author with specialized handling + recursive fallback
  const metaPrefix = metaKey ? `meta.${metaKey}` : 'meta';
  let tag = cleanText(metaObj?.tag ?? metaObj?.source_name ?? metaObj?.app_name ?? metaObj?.from ?? '', 40);
  if (tag) fieldMap.tag = `${metaPrefix}.${metaObj?.tag != null ? 'tag' : metaObj?.source_name != null ? 'source_name' : metaObj?.app_name != null ? 'app_name' : 'from'}`;
  let title = cleanText(metaObj?.title ?? metaObj?.name ?? '', 160);
  if (title) fieldMap.title = `${metaPrefix}.${metaObj?.title != null ? 'title' : 'name'}`;

  if (metaKey === 'detail_1' && !tag && title) {
    tag = cleanText(title, 40);
    fieldMap.tag = `${metaPrefix}.title`;
    title = '';
    delete fieldMap.title;
  }

  let desc = cleanText(metaObj?.desc ?? metaObj?.summary ?? metaObj?.brief ?? metaObj?.address ?? '', 240);
  if (desc) {
    const descKey = metaObj?.desc != null ? 'desc' : metaObj?.summary != null ? 'summary' : metaObj?.brief != null ? 'brief' : 'address';
    fieldMap.desc = `${metaPrefix}.${descKey}`;
  }
  if (!desc && app.toLowerCase().includes('mannounce') && metaObj?.text) {
    desc = tryDecodeBase64Utf8(metaObj.text, 240) || cleanText(metaObj.text, 240);
    if (desc) fieldMap.desc = `${metaPrefix}.text`;
  }
  if (!desc && metaObj?.text) {
    desc = cleanText(metaObj.text, 240);
    if (desc) fieldMap.desc = `${metaPrefix}.text`;
  }
  if (!desc && obj.desc) {
    desc = cleanText(obj.desc, 240);
  }

  const hostObj = isPlainObj(metaObj?.host) ? (metaObj.host as Record<string, unknown>) : null;
  let author = cleanText(
    metaObj?.author ?? metaObj?.creator ?? metaObj?.authorName ?? metaObj?.singer ?? hostObj?.nick ?? '',
    60,
  );
  if (author) {
    fieldMap.author = hostObj?.nick && !metaObj?.author && !metaObj?.creator && !metaObj?.authorName && !metaObj?.singer
      ? `${metaPrefix}.host.nick`
      : `${metaPrefix}.${metaObj?.author != null ? 'author' : metaObj?.creator != null ? 'creator' : metaObj?.authorName != null ? 'authorName' : 'singer'}`;
  }

  // Fallback to recursive walker if primary flat fields are missing
  if (!tag && walk.tags[0]) {
    tag = walk.tags[0].val;
    fieldMap.tag = walk.tags[0].path;
  }
  if (!title && metaKey !== 'detail_1' && walk.titles[0]) {
    title = walk.titles[0].val;
    fieldMap.title = walk.titles[0].path;
  }
  if (!desc && walk.descs[0]) {
    desc = walk.descs[0].val;
    fieldMap.desc = walk.descs[0].path;
  }
  if (!author && walk.authors[0] && walk.authors[0].val !== title && walk.authors[0].val !== tag) {
    author = walk.authors[0].val;
    fieldMap.author = walk.authors[0].path;
  }

  // Audio URL (music cards)
  let audioUrl = '';
  for (const [k, c] of [
    ['musicUrl', metaObj?.musicUrl],
    ['audioUrl', metaObj?.audioUrl],
    ['audio_url', metaObj?.audio_url],
  ] as const) {
    const valid = safeHttpUrl(c, { max: 512, stripTracking: false });
    if (valid) {
      audioUrl = valid;
      fieldMap.audioUrl = `${metaPrefix}.${k}`;
      break;
    }
  }
  if (!audioUrl && walk.audioUrls[0]) {
    audioUrl = walk.audioUrls[0].val;
    fieldMap.audioUrl = walk.audioUrls[0].path;
  }

  // Primary jump URL
  let url = '';
  for (const [k, c] of [
    ['jumpUrl', metaObj?.jumpUrl],
    ['qqdocurl', metaObj?.qqdocurl],
    ['url', metaObj?.url],
    ['targetUrl', metaObj?.targetUrl],
    ['webUrl', metaObj?.webUrl],
    ['musicUrl', metaObj?.musicUrl],
    ['sourceUrl', obj.sourceUrl],
  ] as const) {
    const valid = safeHttpUrl(c, { max: 512, stripTracking: true });
    if (valid) {
      url = valid;
      fieldMap.url = k === 'sourceUrl' ? 'sourceUrl' : `${metaPrefix}.${k}`;
      break;
    }
  }
  if (!url && walk.urls[0]) {
    url = walk.urls[0].val;
    fieldMap.url = walk.urls[0].path;
  }
  if (!url && audioUrl) {
    url = audioUrl;
  }

  // Preview / cover image URL (allow bare hosts like qq.ugcimg.cn/... or gchat.qpic.cn/...)
  let previewUrl = '';
  if (!invite) {
    for (const [k, c] of [
      ['preview', metaObj?.preview],
      ['picUrl', metaObj?.picUrl],
      ['cover', metaObj?.cover],
      ['image', metaObj?.image],
      ['img', metaObj?.img],
      ['thumb', metaObj?.thumb],
    ] as const) {
      const valid = safeHttpUrl(c, { max: 1024, stripTracking: false, allowBareHost: true });
      if (valid) {
        previewUrl = valid;
        fieldMap.previewUrl = `${metaPrefix}.${k}`;
        break;
      }
    }
    if (!previewUrl && walk.covers.length > 0) {
      const best = [...walk.covers].sort((a, b) => b.priority - a.priority)[0];
      if (best) {
        previewUrl = best.val;
        fieldMap.previewUrl = best.path;
      }
    }
  }

  // Forward / list items
  const items = walk.items.length > 0 ? walk.items.slice(0, 4) : undefined;
  const fields = Object.keys(walk.fields).length > 0 ? walk.fields : undefined;

  const kind = detectArkKind({
    app,
    view,
    metaKey,
    invite,
    contact,
    hasLocation: Boolean(location),
    hasAudio: Boolean(audioUrl),
    hasUrl: Boolean(url),
  });

  if (kind === 'contact' && contact && !title && contact.name) {
    title = contact.name;
  }
  if (kind === 'location') {
    if (!tag || /^pluspanel$/i.test(tag)) tag = '腾讯位置';
    if (location && !title && location.name) title = location.name;
    if (location && !desc && location.address) desc = location.address;
  }
  if (kind === 'notice' && !tag) {
    tag = '群公告';
  }
  if (kind === 'forward' && !tag) {
    tag = cleanText(metaObj?.source ?? '聊天记录', 40);
  }

  if (
    !tag && !title && !desc && !author && !prompt && !url && !audioUrl &&
    !previewUrl && !invite && !contact && !location && !items?.length && !fields
  ) {
    return null;
  }

  return {
    kind,
    format: 'ark_json',
    ...(app ? { app } : {}),
    ...(view ? { view } : {}),
    ...(ver ? { ver } : {}),
    ...(bizsrc ? { bizsrc } : {}),
    ...(hasToken ? { hasToken: true } : {}),
    ...(tag ? { tag } : {}),
    ...(title ? { title } : {}),
    ...(desc ? { desc } : {}),
    ...(author ? { author } : {}),
    ...(prompt ? { prompt } : {}),
    ...(url ? { url } : {}),
    ...(audioUrl && audioUrl !== url ? { audioUrl } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(location ? { location } : {}),
    ...(contact ? { contact } : {}),
    ...(invite ? { invite } : {}),
    ...(items ? { items } : {}),
    ...(fields ? { fields } : {}),
    ...(Object.keys(fieldMap).length ? { fieldMap } : {}),
    sendMethodHint: deriveSendMethodHint({ kind, format: 'ark_json', hasToken }),
  };
}

export function parseQQSegmentCard(
  seg: { type?: string; data?: Record<string, unknown> } | null | undefined,
): ParsedQQCard | null {
  if (!seg || typeof seg !== 'object') return null;
  const type = String(seg.type ?? '');
  const d = seg.data ?? {};

  if (type === 'card' || type === 'json' || type === 'ark') {
    return parseQQCard(d);
  }
  if (type === 'xml') {
    const raw = typeof d.content === 'string' ? d.content : (typeof d.data === 'string' ? d.data : '');
    return parseQQXmlCard(raw);
  }
  if (type === 'redPacket') {
    const title = cleanText(d.title ?? '', 120);
    const desc = cleanText(d.subTitle ?? d.notice ?? '', 160);
    if (!title && !desc) return { kind: 'red_packet', format: 'element', tag: '红包', sendMethodHint: 'not_directly_sendable' };
    return {
      kind: 'red_packet',
      format: 'element',
      tag: '红包',
      ...(title ? { title } : {}),
      ...(desc && desc !== title ? { desc } : {}),
      sendMethodHint: 'not_directly_sendable',
    };
  }
  if (type === 'calendar') {
    const title = cleanText(d.summary ?? d.title ?? '', 120);
    const desc = cleanText(d.msg ?? '', 200);
    const expire = Number(d.expireTimeMs);
    const fields: Record<string, string> = {};
    if (Number.isFinite(expire) && expire > 0) {
      fields.time = new Date(expire).toISOString();
    }
    return {
      kind: 'calendar',
      format: 'element',
      tag: '日程',
      ...(title ? { title } : {}),
      ...(desc ? { desc } : {}),
      ...(Object.keys(fields).length ? { fields } : {}),
      sendMethodHint: 'not_directly_sendable',
    };
  }
  if (type === 'location') {
    const name = cleanText(d.name ?? d.text ?? '', 120);
    const address = cleanText(d.address ?? '', 200);
    const lat = parseFiniteCoord(d.lat, -90, 90);
    const lng = parseFiniteCoord(d.lng ?? d.lon, -180, 180);
    if (!name && !address && (lat == null || lng == null)) return null;
    return {
      kind: 'location',
      format: 'element',
      tag: '位置',
      ...(name ? { title: name } : {}),
      ...(address ? { desc: address } : {}),
      location: {
        ...(name ? { name } : {}),
        ...(address ? { address } : {}),
        ...(lat != null ? { lat } : {}),
        ...(lng != null ? { lng } : {}),
      },
      sendMethodHint: 'raw_ark',
    };
  }
  if (type === 'markdown') {
    const raw = cleanText(d.content ?? '', 360);
    if (!raw) return null;
    return {
      kind: 'markdown',
      format: 'element',
      tag: '富文本',
      desc: raw,
      sendMethodHint: 'not_directly_sendable',
    };
  }
  if (type === 'button') {
    const rows = Array.isArray(d.rows) ? (d.rows as Array<Array<{ label?: string }>>) : [];
    const buttons: string[] = [];
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      for (const btn of row) {
        const label = cleanText(btn?.label ?? '', 40);
        if (label && buttons.length < 12) buttons.push(label);
      }
    }
    if (!buttons.length) return null;
    return {
      kind: 'markdown',
      format: 'element',
      tag: '交互按钮',
      buttons,
      sendMethodHint: 'not_directly_sendable',
    };
  }
  if (type === 'forward' && typeof d.xmlContent === 'string' && d.xmlContent.trim()) {
    const parsed = parseQQXmlCard(d.xmlContent);
    if (parsed) return { ...parsed, kind: 'forward', sendMethodHint: 'native_forward' };
  }
  return null;
}

export function extractRawCardFromSegment(
  seg: { type?: string; data?: Record<string, unknown> } | null | undefined,
): { format: 'ark_json' | 'xml'; raw: string } | null {
  if (!seg || typeof seg !== 'object') return null;
  const type = String(seg.type ?? '');
  const d = seg.data ?? {};
  if (type === 'card' || type === 'json' || type === 'ark') {
    const cand = d.data ?? d.content;
    if (typeof cand === 'string' && cand.trim()) {
      const trimmed = cand.trim();
      return { format: trimmed.startsWith('<') ? 'xml' : 'ark_json', raw: trimmed };
    }
    if (isPlainObj(cand)) {
      return { format: 'ark_json', raw: JSON.stringify(cand) };
    }
  }
  if (type === 'xml') {
    const raw = String(d.content ?? d.data ?? '').trim();
    if (raw) return { format: 'xml', raw };
  }
  return null;
}

function normDedup(text: string | undefined): string {
  return String(text ?? '')
    .replace(/^\[(?:QQ小程序|链接|分享帖子|位置|音乐|推荐好友|推荐群聊|聊天记录|红包|群公告)\]\s*/u, '')
    .replace(/\s+/g, '')
    .toLocaleLowerCase();
}

function formatLocationCompact(loc: ParsedQQCard['location']): string {
  if (!loc) return '';
  const parts: string[] = [];
  if (loc.name) parts.push(loc.name);
  if (loc.address && normDedup(loc.address) !== normDedup(loc.name)) parts.push(loc.address);
  if (loc.lat != null && loc.lng != null) {
    parts.push(`(${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)})`);
  }
  return parts.join(' ').trim();
}

export function formatQQCardText(rawOrCard: unknown): string {
  const card =
    isPlainObj(rawOrCard) &&
    ('kind' in rawOrCard || 'tag' in rawOrCard || 'title' in rawOrCard || 'url' in rawOrCard || 'desc' in rawOrCard)
      ? (rawOrCard as unknown as ParsedQQCard)
      : parseQQCard(rawOrCard);
  if (!card) return '[卡片消息]';

  const label = KIND_LABELS[card.kind ?? 'link'] || '卡片';

  if (card.kind === 'location' && card.location) {
    const locText = formatLocationCompact(card.location);
    if (locText) return truncateCodePoints(`[${label}：${locText}]`, 320);
  }
  if (card.kind === 'contact' && card.contact) {
    const role = card.contact.kind === 'group' ? '推荐群聊' : '推荐好友';
    const who = card.contact.name ? `${card.contact.name} (${card.contact.id})` : card.contact.id;
    return truncateCodePoints(`[${label}：${role} ${who}]`, 240);
  }
  if (card.kind === 'red_packet') {
    const body = [card.title, card.desc].filter(Boolean).join(' / ');
    return body ? truncateCodePoints(`[红包：${body}]`, 200) : '[红包]';
  }
  if (card.kind === 'markdown' && card.buttons?.length && !card.desc && !card.title) {
    return truncateCodePoints(`[交互按钮：${card.buttons.slice(0, 6).join(' / ')}]`, 220);
  }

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
    parts.push(`${card.kind === 'music' ? '歌手' : '作者'}：${card.author}`);
  }
  if (card.items?.length) {
    const preview = card.items.slice(0, 3).join('；');
    if (preview && !parts.some((p) => normDedup(p).includes(normDedup(preview)))) {
      parts.push(preview);
    }
  }
  if (card.buttons?.length) {
    parts.push(`按钮：${card.buttons.slice(0, 6).join(' / ')}`);
  }
  if (card.prompt) {
    const pn = normDedup(card.prompt);
    if (!parts.some((p) => { const x = normDedup(p); return x && (x === pn || x.includes(pn) || pn.includes(x)); })) {
      parts.push(card.prompt);
    }
  }
  if (!parts.length && card.fields) {
    const kv = Object.entries(card.fields)
      .slice(0, 4)
      .map(([k, v]) => `${k}: ${v}`)
      .join(' / ');
    if (kv) parts.push(kv);
  }

  let body = parts.length >= 2 && header ? `${parts[0]} — ${parts.slice(1).join(' / ')}` : parts.join(' — ');
  if (card.invite?.groupId) {
    body = body ? `${body}（群号 ${card.invite.groupId}）` : `群邀请（群号 ${card.invite.groupId}）`;
  }
  if (!body && !card.url) return `[${label}消息]`;
  if (!card.url) return truncateCodePoints(`[${label}：${body}]`, 420);
  const totalBudget = Math.max(420, card.url.length + 60);
  const bodyBudget = Math.max(40, totalBudget - label.length - 4 - card.url.length);
  const fitted = body ? truncateCodePoints(body, bodyBudget) : '';
  return `[${label}：${fitted ? `${fitted} ${card.url}` : card.url}]`;
}

export function toCompactQQCard(card: ParsedQQCard): CompactQQCard {
  const locText = formatLocationCompact(card.location);
  const entry: CompactQQCard = {
    ...(card.kind && card.kind !== 'link' ? { kind: card.kind } : {}),
    ...(card.tag ? { tag: card.tag } : {}),
    ...(card.title && normDedup(card.title) !== normDedup(card.tag) ? { title: card.title } : {}),
    ...(card.desc && normDedup(card.desc) !== normDedup(card.title) ? { desc: card.desc } : {}),
    ...(card.author ? { author: card.author } : {}),
    ...(!card.title && !card.desc && card.prompt ? { prompt: card.prompt } : {}),
    ...(card.url ? { url: card.url } : {}),
    ...(card.audioUrl ? { audioUrl: card.audioUrl } : {}),
    ...(locText ? { location: locText } : {}),
    ...(card.contact ? { contact: card.contact } : {}),
    ...(card.items?.length ? { items: card.items.slice(0, 3) } : {}),
    ...(card.buttons?.length ? { buttons: card.buttons.slice(0, 6) } : {}),
    ...(card.previewUrl ? { hasCover: true } : {}),
    ...(card.invite?.groupId ? { inviteGroupId: card.invite.groupId } : {}),
    ...(card.format === 'ark_json' || card.format === 'xml' || Boolean(card.fields) ? { hasDetail: true } : {}),
  };
  return entry;
}

const CARD_SEGMENT_TYPES = new Set([
  'card', 'json', 'ark', 'xml', 'redPacket', 'calendar', 'markdown', 'button', 'location',
]);

export function extractCardsFromSegments(
  segments: readonly { type?: string; data?: Record<string, unknown> }[] | undefined,
): {
  cards: CompactQQCard[];
  coverUrls: Array<{ url: string; summary: string }>;
} {
  const cards: CompactQQCard[] = [];
  const coverUrls: Array<{ url: string; summary: string }> = [];
  if (!Array.isArray(segments)) return { cards, coverUrls };

  for (const seg of segments) {
    if (!seg || !CARD_SEGMENT_TYPES.has(String(seg.type ?? ''))) continue;
    const card = parseQQSegmentCard(seg);
    if (!card) continue;

    // Merge consecutive inlineKeyboard button segment into a preceding markdown card
    if (seg.type === 'button' && card.buttons?.length && cards.length > 0 && cards[cards.length - 1].kind === 'markdown') {
      const prev = cards[cards.length - 1];
      prev.buttons = [...(prev.buttons ?? []), ...card.buttons].slice(0, 8);
      continue;
    }

    const entry = toCompactQQCard(card);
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

function sanitizeJsonSkeleton(
  node: unknown,
  pathStr: string,
  pathToPlaceholder: ReadonlyMap<string, string>,
  depth = 0,
): unknown {
  if (depth > MAX_WALK_DEPTH) return '<nested>';
  if (node === null || typeof node === 'boolean') return node;

  const keyName = pathStr.split('.').pop()?.toLowerCase() ?? '';

  if (typeof node === 'number') {
    const mapped = pathToPlaceholder.get(pathStr);
    if (mapped) return `{{${mapped}}}`;
    if (keyName === 'lat' || keyName === 'lng' || keyName === 'lon') return `{{${keyName === 'lon' ? 'lng' : keyName}}}`;
    if (keyName === 'ctime' || keyName === 'timestamp' || keyName === 'ts' || keyName.endsWith('time')) return 0;
    if (keyName === 'uin' || keyName === 'groupcode') return '<numeric_id>';
    if (STRUCTURAL_STRING_KEYS.has(keyName) || Math.abs(node) <= 1000) return node;
    return 0;
  }

  if (typeof node === 'string') {
    const mapped = pathToPlaceholder.get(pathStr);
    if (mapped) return `{{${mapped}}}`;
    if (keyName === 'token' || keyName.includes('token') || keyName === 'sign' || keyName === 'sig' || keyName.includes('ticket')) {
      return '<server_signed_token>';
    }
    if (keyName === 'prompt') {
      const prefix = /^(\[[^\]\r\n]{1,20}\])/.exec(node.trim());
      return prefix ? `${prefix[1]} {{title}}` : '{{prompt}}';
    }
    if (STRUCTURAL_STRING_KEYS.has(keyName) && node.length <= 80 && !/^https?:\/\//i.test(node)) {
      return node;
    }
    const nested = tryParseNestedJson(node);
    if (nested) {
      return JSON.stringify(sanitizeJsonSkeleton(nested, pathStr, pathToPlaceholder, depth + 1));
    }
    const trimmed = node.trim();
    if (/^mqqapi:/i.test(trimmed)) return '<mqqapi_url>';
    if (/^https?:\/\//i.test(trimmed) || /^\/\//.test(trimmed) || BARE_HOST_URL_RE.test(trimmed)) {
      return '<https_url>';
    }
    if (/^[1-9]\d{4,19}$/.test(trimmed)) return '<numeric_id>';
    return trimmed ? '<string>' : '';
  }

  if (Array.isArray(node)) {
    if (!node.length) return [];
    return [sanitizeJsonSkeleton(node[0], `${pathStr}[0]`, pathToPlaceholder, depth + 1)];
  }

  if (isPlainObj(node)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      const childPath = pathStr ? `${pathStr}.${k}` : k;
      out[k] = sanitizeJsonSkeleton(v, childPath, pathToPlaceholder, depth + 1);
    }
    return out;
  }

  return '<value>';
}

function sanitizeXmlSkeleton(rawXml: string): string {
  const msgOpen = rawXml.match(/<msg\b[^>]*>/i)?.[0] ?? '';
  const attrs = msgOpen ? parseXmlAttributes(msgOpen) : {};
  const serviceId = cleanText(attrs.serviceID ?? attrs.serviceId ?? '1', 24) || '1';
  const templateId = cleanText(attrs.templateID ?? '1', 24) || '1';
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<msg serviceID="${serviceId}" templateID="${templateId}" action="web" brief="{{prompt}}" url="{{url}}">`,
    `  <item layout="2">`,
    `    <picture cover="{{previewUrl}}" />`,
    `    <title>{{title}}</title>`,
    `    <summary>{{desc}}</summary>`,
    `  </item>`,
    `  <source name="{{tag}}" url="{{url}}" />`,
    `</msg>`,
  ].join('\n');
}

/**
 * Deterministically extract a privacy-safe card template skeleton from a raw Ark JSON or XML card.
 * Strips all real chat text, QQ/group numbers, URLs with query strings, and server tokens.
 */
export function extractCardTemplate(raw: unknown): ExtractedCardTemplate | null {
  if (raw == null) return null;
  let text = '';
  if (typeof raw === 'string') {
    text = raw.trim();
  } else if (isPlainObj(raw)) {
    const cand = raw.data ?? raw.content;
    if (typeof cand === 'string') text = cand.trim();
    else if (isPlainObj(cand)) text = JSON.stringify(cand);
    else text = JSON.stringify(raw);
  }
  if (!text || text.length > MAX_RAW_CHARS) return null;

  const parsed = parseQQCard(text);
  if (!parsed) return null;

  if (parsed.format === 'xml') {
    const serviceId = parsed.app?.replace(/^xml:service:/, '') || 'generic';
    const templateKey = `xml:service:${serviceId}`.toLowerCase().slice(0, 120);
    return {
      templateKey,
      format: 'xml',
      category: parsed.kind,
      app: parsed.app || 'xml',
      view: serviceId,
      tag: parsed.tag || '',
      bizsrc: '',
      hasToken: false,
      sendMethod: parsed.sendMethodHint || 'xml_raw',
      fieldMap: {
        title: 'msg.item.title',
        desc: 'msg.item.summary',
        url: 'msg.@url',
        previewUrl: 'msg.item.picture.@cover',
        tag: 'msg.source.@name',
        prompt: 'msg.@brief',
      },
      skeletonText: sanitizeXmlSkeleton(text),
    };
  }

  let jsonObj: unknown;
  try { jsonObj = JSON.parse(text); } catch { return null; }
  if (!isPlainObj(jsonObj)) return null;

  const { key: metaKey } = pickMetaEntry(jsonObj.meta);
  const app = parsed.app || cleanText(jsonObj.app, 80) || 'unknown';
  const view = parsed.view || cleanText(jsonObj.view, 80) || metaKey || parsed.kind;
  const templateKey = `ark:${app}::${view}`.toLowerCase().replace(/\s+/g, '_').slice(0, 120);

  const pathToPlaceholder = new Map<string, string>();
  for (const [semantic, fieldPath] of Object.entries(parsed.fieldMap ?? {})) {
    if (fieldPath && !pathToPlaceholder.has(fieldPath)) {
      pathToPlaceholder.set(fieldPath, semantic);
    }
  }
  const skeletonObj = sanitizeJsonSkeleton(jsonObj, '', pathToPlaceholder, 0);
  const skeletonText = JSON.stringify(skeletonObj, null, 2);

  return {
    templateKey,
    format: 'ark_json',
    category: parsed.kind,
    app,
    view,
    tag: parsed.tag || '',
    bizsrc: parsed.bizsrc || '',
    hasToken: Boolean(parsed.hasToken),
    sendMethod: parsed.sendMethodHint || 'raw_ark',
    fieldMap: parsed.fieldMap ?? {},
    skeletonText: skeletonText.length <= 16_384 ? skeletonText : skeletonText.slice(0, 16_384),
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function setByDotPath(root: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.').filter(Boolean);
  if (!parts.length) return;
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!isPlainObj(cur[p])) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * Safely render a sanitized JSON or XML card template skeleton with user-supplied variables.
 * Uses AST replacement for JSON skeletons so strings are always validly escaped.
 */
export function renderCardTemplate(
  skeletonText: string,
  vars: Record<string, unknown>,
  format: 'ark_json' | 'xml' = 'ark_json',
): string {
  const trimmed = String(skeletonText ?? '').trim();
  if (!trimmed) throw new Error('卡片模板骨架为空');

  if (format === 'xml' || trimmed.startsWith('<')) {
    return trimmed.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (_, key: string) => {
      const val = vars[key];
      return val == null ? '' : escapeXmlAttr(String(val));
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('卡片模板骨架不是合法 JSON');
  }
  if (!isPlainObj(parsed)) throw new Error('卡片模板骨架根节点必须是 JSON 对象');

  const replaceNode = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const exact = /^\{\{([A-Za-z0-9_.-]+)\}\}$/.exec(node);
      if (exact) {
        const key = exact[1];
        if (key in vars && vars[key] !== undefined) return vars[key];
        return '';
      }
      return node.replace(/\{\{([A-Za-z0-9_.-]+)\}\}/g, (_, key: string) => {
        const val = vars[key];
        return val == null ? '' : String(val);
      });
    }
    if (Array.isArray(node)) return node.map(replaceNode);
    if (isPlainObj(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = replaceNode(v);
      }
      return out;
    }
    return node;
  };

  const rendered = replaceNode(parsed) as Record<string, unknown>;
  // Also allow explicit dot-path overrides like { "meta.news.title": "..." }
  for (const [k, v] of Object.entries(vars)) {
    if (k.includes('.') && v !== undefined) {
      setByDotPath(rendered, k, v);
    }
  }
  return JSON.stringify(rendered);
}
