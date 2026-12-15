import type { CompanionConfig } from '../config.ts';
import { checkKnownSecretLeak, checkQQOutboundText, redactText } from '../runtime/outbound-guard.ts';
import {
  extractRawCardFromSegment,
  formatQQCardText,
  parseQQCard,
  parseQQSegmentCard,
  renderCardTemplate,
  safeHttpUrl,
  truncateCodePoints,
  type ParsedQQCard,
} from './card.ts';
import type { CardTemplateStore } from './card-templates.ts';
import type { QQChannel } from './channel.ts';
import { parseQQKey } from './message-reference.ts';
import type { QQSegment, RawQQMessage } from './model-view.ts';

export type SendQQCardMode =
  | 'contact'
  | 'forward'
  | 'reuse'
  | 'music'
  | 'link'
  | 'miniapp'
  | 'location'
  | 'raw_ark'
  | 'xml';

export interface SendQQCardParams {
  key: string;
  mode: SendQQCardMode;
  replyToMessageId?: string | number;
  // contact
  targetKind?: 'user' | 'group';
  targetId?: string | number;
  phone?: string;
  // forward
  sourceKey?: string;
  messageIds?: Array<string | number>;
  comment?: string;
  single?: boolean;
  // reuse
  sourceMessageId?: string | number;
  cardIndex?: number;
  // music / link / miniapp
  platform?: 'qq' | 'netease' | 'kugou' | 'kuwo' | 'custom';
  musicId?: string | number;
  title?: string;
  desc?: string;
  singer?: string;
  url?: string;
  audioUrl?: string;
  previewUrl?: string;
  iconUrl?: string;
  tag?: string;
  prompt?: string;
  appId?: string;
  // location
  name?: string;
  address?: string;
  lat?: number;
  lng?: number;
  // raw_ark / xml / template rendering
  arkJson?: string | Record<string, unknown>;
  xml?: string;
  templateKey?: string;
  vars?: Record<string, unknown>;
  serviceType?: number;
  busiType?: number;
  busiId?: number;
}

const MAX_CARD_PAYLOAD_BYTES = 64 * 1024;
const MAX_RAW_DETAIL_CHARS = 16_384;
const VALID_SEND_MODES = new Set<SendQQCardMode>([
  'contact', 'forward', 'reuse', 'music', 'link', 'miniapp', 'location', 'raw_ark', 'xml',
]);
const VALID_MUSIC_PLATFORMS = new Set(['qq', 'netease', 'kugou', 'kuwo', 'custom']);

function assertCardPayloadSafe(payload: string, secrets: readonly string[], label = '卡片内容'): void {
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (!bytes) throw new Error(`${label}不能为空`);
  if (bytes > MAX_CARD_PAYLOAD_BYTES) {
    throw new Error(`${label}超过 64 KB 大小上限`);
  }
  if (payload.includes('\uFFFD')) {
    throw new Error(`${label}包含乱码替换字符 (U+FFFD)，已拦截`);
  }
  const secretCheck = checkKnownSecretLeak(payload, secrets);
  if (!secretCheck.ok) {
    throw new Error(secretCheck.reason);
  }
}

function cleanStr(val: unknown, max = 512): string {
  if (typeof val !== 'string' && typeof val !== 'number') return '';
  return truncateCodePoints(String(val).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim(), max);
}

function parseArkJsonString(raw: unknown): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw.trim();
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    text = JSON.stringify(raw);
  }
  if (!text) throw new Error('请提供有效的 Ark JSON 内容');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Ark JSON 语法无效，请检查引号与括号格式');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Ark JSON 根节点必须是 JSON 对象');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.app !== 'string' || !obj.app.trim()) {
    throw new Error('Ark JSON 缺少必填字段 app');
  }
  return JSON.stringify(parsed);
}

function extractSignedArkFromResponse(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const unwrap = (val: unknown, depth = 0): string | null => {
    if (depth > 3 || val == null) return null;
    if (typeof val === 'string') {
      const inner = val.trim();
      if (!inner.startsWith('{')) return null;
      try {
        return unwrap(JSON.parse(inner), depth + 1);
      } catch {
        return null;
      }
    }
    if (typeof val === 'object' && !Array.isArray(val)) {
      const o = val as Record<string, unknown>;
      if (typeof o.app === 'string' && o.app.trim() && (o.meta || o.prompt || o.view)) {
        return JSON.stringify(o);
      }
      for (const key of ['data', 'ark', 'arkJson', 'arkMsg', 'result', 'card']) {
        if (key in o) {
          const hit = unwrap(o[key], depth + 1);
          if (hit) return hit;
        }
      }
    }
    return null;
  };
  return unwrap(parsed, 0);
}

export class QQCardService {
  private readonly channel: QQChannel;
  private readonly templates: CardTemplateStore;
  private readonly getConfig: () => CompanionConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    channel: QQChannel;
    templates: CardTemplateStore;
    getConfig: () => CompanionConfig;
    fetchImpl?: typeof fetch;
  }) {
    this.channel = opts.channel;
    this.templates = opts.templates;
    this.getConfig = opts.getConfig;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async loadRawMessage(key: string, messageId: string | number): Promise<{ raw: RawQQMessage; realId: string }> {
    const host = this.channel.getMediaHost();
    const transport = host.getTransport();
    if (!transport) throw new Error('QQ 通道未启动');
    const { kind, peerId } = parseQQKey(key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const realId = host.resolveRef(key, messageId);
    if (!realId) throw new Error('请提供有效的消息定位（id: 或 seq:）');

    if (transport.getRawMessage) {
      try {
        const direct = await transport.getRawMessage({ kind, peerId, messageId: realId });
        if (direct) return { raw: direct, realId };
      } catch {}
    }

    const rows = await transport.getHistory({ kind, peerId, count: 1, anchorId: realId, reverseOrder: true });
    const matched = rows.find((r) => String(r.message_id) === realId) ?? rows[0];
    if (!matched) throw new Error(`找不到消息 ${messageId}`);
    return { raw: matched, realId };
  }

  private async requestExternalSign(
    signUrl: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: true; arkJson: string } | { ok: false; error: string }> {
    let u: URL;
    try {
      u = new URL(signUrl);
    } catch {
      return { ok: false, error: 'qq.cardSignUrl 不是有效的 URL' };
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
      return { ok: false, error: 'qq.cardSignUrl 仅支持无嵌密码的 http/https 地址' };
    }
    try {
      const res = await this.fetchImpl(u.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/plain',
          'user-agent': 'qq-companion/0.2',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, error: `外部卡片签名服务返回 HTTP ${res.status}` };
      }
      const arkJson = extractSignedArkFromResponse(text);
      if (!arkJson) {
        return { ok: false, error: '外部卡片签名服务未返回有效的 Ark JSON' };
      }
      return { ok: true, arkJson };
    } catch (err) {
      return { ok: false, error: `请求外部卡片签名服务失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async getCardDetail(params: {
    key: string;
    messageId: string | number;
    cardIndex?: number;
    includeRaw?: boolean;
  }): Promise<Record<string, unknown>> {
    const { key } = parseQQKey(params.key);
    const { raw, realId } = await this.loadRawMessage(key, params.messageId);
    const segments = Array.isArray(raw.message) ? raw.message : [];
    const secrets = this.channel.getMediaHost().getSecrets();
    const includeRaw = params.includeRaw !== false;

    this.templates.observeSegments(segments);

    const entries: Array<{
      index: number;
      segmentType: string;
      summary: string;
      card: ParsedQQCard;
      raw?: string;
      rawTruncated?: boolean;
    }> = [];

    for (const seg of segments) {
      const card = parseQQSegmentCard(seg);
      if (!card) continue;
      const rawCard = extractRawCardFromSegment(seg);
      let safeRaw: string | undefined;
      let rawTruncated = false;
      if (includeRaw && rawCard?.raw) {
        const redacted = redactText(rawCard.raw, secrets);
        if (redacted.length > MAX_RAW_DETAIL_CHARS) {
          safeRaw = truncateCodePoints(redacted, MAX_RAW_DETAIL_CHARS);
          rawTruncated = true;
        } else {
          safeRaw = redacted;
        }
      }
      entries.push({
        index: entries.length,
        segmentType: String(seg.type ?? ''),
        summary: formatQQCardText(card),
        card,
        ...(safeRaw !== undefined ? { raw: safeRaw } : {}),
        ...(rawTruncated ? { rawTruncated: true } : {}),
      });
    }

    if (!entries.length) {
      return {
        key,
        messageId: `id:${realId}`,
        total: 0,
        cards: [],
        note: '该消息不包含可解析的卡片或结构化富元素',
      };
    }

    const selected =
      params.cardIndex !== undefined && Number.isInteger(Number(params.cardIndex))
        ? entries.filter((e) => e.index === Number(params.cardIndex))
        : entries;

    return {
      key,
      messageId: `id:${realId}`,
      total: entries.length,
      cards: selected,
    };
  }

  async listCardTemplates(params: {
    category?: string;
    query?: string;
    templateKey?: string;
    includeSkeleton?: boolean;
    limit?: number;
    scanHistory?: boolean;
    scanDays?: number;
  } = {}): Promise<Record<string, unknown>> {
    let scanReport: { scannedCards: number; updatedTemplates: number } | undefined;
    if (params.scanHistory === true) {
      scanReport = await this.scanHistoryCards({ days: params.scanDays });
    }
    const listed = this.templates.listTemplates({
      category: params.category,
      query: params.query,
      templateKey: params.templateKey,
      includeSkeleton: params.includeSkeleton,
      limit: params.limit,
    });
    const cfg = this.getConfig();
    return {
      ...listed,
      cardSignConfigured: Boolean(cfg.qq.cardSignUrl.trim()),
      ...(scanReport ? { scanReport } : {}),
    };
  }

  async scanHistoryCards(opts: { days?: number; limit?: number } = {}): Promise<{
    scannedCards: number;
    updatedTemplates: number;
  }> {
    const transport = this.channel.getMediaHost().getTransport();
    if (!transport?.scanHistoryCards) {
      return { scannedCards: 0, updatedTemplates: 0 };
    }
    const qq = this.getConfig().qq;
    const rows = await transport.scanHistoryCards({
      days: opts.days ?? 30,
      limit: opts.limit ?? 400,
      allowedGroups: qq.allow.groups,
      allowedPrivate: qq.allow.private,
      denyGroups: qq.deny.groups,
      denyPrivate: qq.deny.private,
      allowAll: qq.allowAllWhenEmpty,
    });
    let updatedTemplates = 0;
    for (const row of rows) {
      if (this.templates.observeRawCard(row.data, { bypassThrottle: true })) {
        updatedTemplates += 1;
      }
    }
    return { scannedCards: rows.length, updatedTemplates };
  }

  async sendCard(params: SendQQCardParams): Promise<Record<string, unknown>> {
    const host = this.channel.getMediaHost();
    const transport = host.getTransport();
    if (!transport) throw new Error('QQ 通道未启动');
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);

    const mode = String(params.mode ?? '').trim() as SendQQCardMode;
    if (!VALID_SEND_MODES.has(mode)) {
      throw new Error(`不支持的卡片发送模式：${mode}（可选：${[...VALID_SEND_MODES].join(', ')}）`);
    }

    const cfg = this.getConfig();
    const secrets = host.getSecrets();
    const signUrl = cfg.qq.cardSignUrl.trim();
    const prefixSegs: QQSegment[] = [];
    if (mode !== 'forward' && params.replyToMessageId !== undefined) {
      const replyId = host.resolveRef(key, params.replyToMessageId);
      if (replyId) prefixSegs.push({ type: 'reply', data: { id: replyId } });
    }

    // 1. Native contact card (friend or group)
    if (mode === 'contact') {
      const targetKind = params.targetKind === 'group' ? 'group' : (params.targetKind === 'user' ? 'user' : null);
      const targetId = cleanStr(params.targetId, 24);
      if (!targetKind) throw new Error('contact 模式需要指定 targetKind（"user" 或 "group"）');
      if (!/^[1-9]\d{4,19}$/.test(targetId)) throw new Error(`无效的目标 QQ 号或群号：${targetId}`);
      if (!transport.getRecommendContactArk) {
        throw new Error('当前 QQ 通道不支持原生推荐名片接口');
      }
      const arkJson = await transport.getRecommendContactArk({
        targetKind,
        targetId,
        ...(params.phone ? { phone: cleanStr(params.phone, 32) } : {}),
      });
      assertCardPayloadSafe(arkJson, secrets, '名片卡片');
      const receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [...prefixSegs, { type: 'card', data: { data: arkJson } }],
      });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        targetKind,
        targetId,
        signedVia: 'native_ntqq',
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 2. Native merged forward / single forward
    if (mode === 'forward') {
      const srcParsed = parseQQKey(params.sourceKey || key);
      if (!host.isAllowed(srcParsed.kind, srcParsed.peerId)) {
        throw new Error(`转发源会话 ${srcParsed.key} 不在允许名单内`);
      }
      if (!Array.isArray(params.messageIds) || !params.messageIds.length) {
        throw new Error('forward 模式至少需要 1 条 messageIds');
      }
      if (params.messageIds.length > 30) {
        throw new Error('单次合并转发最多支持 30 条消息');
      }
      const resolvedIds: string[] = [];
      for (const rawRef of params.messageIds) {
        const rid = host.resolveRef(srcParsed.key, rawRef);
        if (!rid) throw new Error(`无效的转发消息定位：${String(rawRef)}`);
        resolvedIds.push(rid);
      }
      const comment = cleanStr(params.comment, 500);
      if (comment) {
        const check = checkQQOutboundText(comment, secrets);
        if (!check.ok) throw new Error(check.reason);
      }
      if (!transport.sendForwardMessages) {
        throw new Error('当前 QQ 通道不支持原生合并转发接口');
      }
      const receipt = await transport.sendForwardMessages({
        srcKind: srcParsed.kind,
        srcPeerId: srcParsed.peerId,
        dstKind: kind,
        dstPeerId: peerId,
        messageIds: resolvedIds,
        ...(comment ? { comment } : {}),
        ...(params.single === true ? { single: true } : {}),
      });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        sourceKey: srcParsed.key,
        forwarded: resolvedIds.length,
        single: Boolean(params.single && resolvedIds.length === 1),
        signedVia: 'native_ntqq',
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 3. Reuse an existing signed card from an allowed conversation
    if (mode === 'reuse') {
      const srcParsed = parseQQKey(params.sourceKey || key);
      if (!host.isAllowed(srcParsed.kind, srcParsed.peerId)) {
        throw new Error(`复用源会话 ${srcParsed.key} 不在允许名单内`);
      }
      if (params.sourceMessageId === undefined || String(params.sourceMessageId).trim() === '') {
        throw new Error('reuse 模式需要指定 sourceMessageId（id: 或 seq:）');
      }
      const { raw, realId } = await this.loadRawMessage(srcParsed.key, params.sourceMessageId);
      const rawCards = (raw.message ?? [])
        .map((seg) => extractRawCardFromSegment(seg))
        .filter((x): x is { format: 'ark_json' | 'xml'; raw: string } => Boolean(x));
      if (!rawCards.length) {
        throw new Error(`消息 id:${realId} 中没有可复用的 Ark/XML 卡片`);
      }
      const idx = params.cardIndex !== undefined ? Number(params.cardIndex) : 0;
      if (!Number.isInteger(idx) || idx < 0 || idx >= rawCards.length) {
        throw new Error(`cardIndex 超出范围（该消息共 ${rawCards.length} 张可复用卡片）`);
      }
      const picked = rawCards[idx];
      assertCardPayloadSafe(picked.raw, secrets, '复用卡片');
      const seg: QQSegment =
        picked.format === 'xml'
          ? { type: 'xml', data: { content: picked.raw } }
          : { type: 'card', data: { data: picked.raw } };
      const receipt = await transport.sendMessage({ kind, peerId, segments: [...prefixSegs, seg] });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        sourceKey: srcParsed.key,
        sourceMessageId: `id:${realId}`,
        format: picked.format,
        signedVia: 'reused_original',
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 4. Music share card
    if (mode === 'music') {
      const platformRaw = cleanStr(params.platform || 'custom', 24).toLowerCase();
      const platform = VALID_MUSIC_PLATFORMS.has(platformRaw) ? platformRaw : 'custom';
      const musicId = cleanStr(params.musicId, 64);
      const title = cleanStr(params.title, 160);
      const singer = cleanStr(params.singer ?? params.desc, 120);
      const url = safeHttpUrl(params.url, { max: 512 });
      const audioUrl = safeHttpUrl(params.audioUrl, { max: 512 });
      const previewUrl = safeHttpUrl(params.previewUrl, { max: 1024, allowBareHost: true });
      const tag = cleanStr(params.tag, 40) || (platform === 'netease' ? '网易云音乐' : platform === 'qq' ? 'QQ音乐' : '音乐分享');

      let arkJson = '';
      let signedVia = 'unsigned_direct';

      if (signUrl) {
        const signPayload: Record<string, unknown> =
          platform !== 'custom' && musicId
            ? { type: platform, id: musicId }
            : {
                type: 'custom',
                url: url || audioUrl,
                audio: audioUrl || url,
                title,
                ...(singer ? { singer, content: singer } : {}),
                ...(previewUrl ? { image: previewUrl } : {}),
              };
        const signed = await this.requestExternalSign(signUrl, signPayload);
        if (signed.ok) {
          arkJson = signed.arkJson;
          signedVia = 'card_sign_url';
        } else if (platform !== 'custom' && musicId && !title) {
          throw new Error(signed.error);
        }
      }

      if (!arkJson) {
        if (!title || (!url && !audioUrl)) {
          throw new Error(
            signUrl
              ? '外部音乐签名失败，且未提供足够的自定义歌曲字段（title 与 url/audioUrl）用于直发回退'
              : '未配置 qq.cardSignUrl 时无法按平台 ID 自动签名点歌；请配置 qq.cardSignUrl，或同时提供 title 与 url/audioUrl 尝试直发',
          );
        }
        arkJson = JSON.stringify({
          app: 'com.tencent.structmsg',
          view: 'music',
          ver: '0.0.0.1',
          desc: '音乐',
          prompt: cleanStr(params.prompt, 120) || `[分享] ${title}`,
          meta: {
            music: {
              action: '',
              android_pkg_name: '',
              app_type: 1,
              appid: 100495085,
              ctime: Math.floor(Date.now() / 1000),
              desc: singer || tag,
              jumpUrl: url || audioUrl,
              musicUrl: audioUrl || url,
              preview: previewUrl,
              sourceMsgId: '0',
              source_icon: '',
              source_url: '',
              tag,
              title,
            },
          },
          config: { autosize: true, ctime: Math.floor(Date.now() / 1000), forward: true, type: 'normal' },
        });
      }

      assertCardPayloadSafe(arkJson, secrets, '音乐卡片');
      const receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [...prefixSegs, { type: 'card', data: { data: arkJson } }],
      });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        platform,
        signedVia,
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 5. Link / News card
    if (mode === 'link') {
      const title = cleanStr(params.title, 160);
      const desc = cleanStr(params.desc, 240);
      const url = safeHttpUrl(params.url, { max: 512 });
      const previewUrl = safeHttpUrl(params.previewUrl, { max: 1024, allowBareHost: true });
      const tag = cleanStr(params.tag, 40) || '网页分享';
      if (!title || !url) throw new Error('link 模式需要提供 title 与合法的 http/https url');

      let arkJson = '';
      let signedVia = 'unsigned_direct';
      if (signUrl) {
        const signed = await this.requestExternalSign(signUrl, {
          type: 'link',
          title,
          desc,
          url,
          ...(previewUrl ? { image: previewUrl, preview: previewUrl } : {}),
          tag,
        });
        if (signed.ok) {
          arkJson = signed.arkJson;
          signedVia = 'card_sign_url';
        }
      }
      if (!arkJson) {
        const ctime = Math.floor(Date.now() / 1000);
        arkJson = JSON.stringify({
          app: 'com.tencent.structmsg',
          view: 'news',
          ver: '0.0.0.1',
          desc: '新闻',
          prompt: cleanStr(params.prompt, 120) || `[分享] ${title}`,
          meta: {
            news: {
              action: '',
              android_pkg_name: '',
              app_type: 1,
              appid: 100497308,
              desc: desc || title,
              jumpUrl: url,
              preview: previewUrl,
              source_icon: '',
              source_url: '',
              tag,
              title,
            },
          },
          config: { autosize: true, ctime, forward: true, type: 'normal' },
        });
      }

      assertCardPayloadSafe(arkJson, secrets, '链接卡片');
      const receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [...prefixSegs, { type: 'card', data: { data: arkJson } }],
      });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        signedVia,
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 6. Miniapp style card
    if (mode === 'miniapp') {
      const tag = cleanStr(params.tag ?? params.title, 40) || 'QQ小程序';
      const desc = cleanStr(params.desc ?? params.title, 200);
      const url = safeHttpUrl(params.url, { max: 512 });
      const previewUrl = safeHttpUrl(params.previewUrl, { max: 1024, allowBareHost: true });
      const iconUrl = safeHttpUrl(params.iconUrl, { max: 512, allowBareHost: true });
      const appId = cleanStr(params.appId, 40) || '1109937557';
      if (!desc || !url) throw new Error('miniapp 模式需要提供 desc（或 title）与合法的 http/https url');

      let arkJson = '';
      let signedVia = 'unsigned_direct';
      if (signUrl) {
        const signed = await this.requestExternalSign(signUrl, {
          type: 'miniapp',
          title: tag,
          desc,
          url,
          jumpUrl: url,
          ...(previewUrl ? { picUrl: previewUrl, preview: previewUrl } : {}),
          ...(iconUrl ? { iconUrl } : {}),
          appId,
        });
        if (signed.ok) {
          arkJson = signed.arkJson;
          signedVia = 'card_sign_url';
        }
      }
      if (!arkJson) {
        const ctime = Math.floor(Date.now() / 1000);
        arkJson = JSON.stringify({
          app: 'com.tencent.miniapp_01',
          view: 'view_8C8E89B49BE609866298ADDFF2DBABA4',
          ver: '1.0.0.19',
          desc: tag,
          prompt: cleanStr(params.prompt, 120) || `[QQ小程序] ${desc}`,
          meta: {
            detail_1: {
              appid: appId,
              appType: 0,
              title: tag,
              desc,
              icon: iconUrl,
              preview: previewUrl,
              qqdocurl: url,
              url,
              scene: 1036,
            },
          },
          config: { ctime, forward: 1, type: 'normal', autoSize: 0 },
        });
      }

      assertCardPayloadSafe(arkJson, secrets, '小程序卡片');
      const receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [...prefixSegs, { type: 'card', data: { data: arkJson } }],
      });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        signedVia,
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 7. Location card
    if (mode === 'location') {
      const name = cleanStr(params.name ?? params.title, 120);
      const address = cleanStr(params.address ?? params.desc, 200);
      const lat = Number(params.lat);
      const lng = Number(params.lng);
      if (!name) throw new Error('location 模式需要提供地点名称 name');
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        throw new Error('location 模式需要提供有效的经纬度 lat（-90～90）与 lng（-180～180）');
      }
      const arkJson = JSON.stringify({
        app: 'com.tencent.map',
        view: 'Location.Search',
        ver: '0.0.0.1',
        desc: '地图',
        prompt: cleanStr(params.prompt, 120) || `[位置] ${name}`,
        meta: {
          'Location.Search': {
            address: address || name,
            enum_relation_type: 1,
            from: 'plusPanel',
            id: '',
            lat: lat.toFixed(6),
            lng: lng.toFixed(6),
            name,
          },
        },
        config: { forward: 1, autosize: 1, type: 'card' },
      });
      assertCardPayloadSafe(arkJson, secrets, '位置卡片');
      const receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [...prefixSegs, { type: 'card', data: { data: arkJson } }],
      });
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        signedVia: 'unsigned_direct',
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 8. Raw Ark JSON (direct JSON or rendered from templateKey + vars)
    if (mode === 'raw_ark') {
      let rawInput: unknown = params.arkJson;
      let usedTemplateKey = '';
      if ((rawInput === undefined || rawInput === '') && params.templateKey) {
        const tpl = this.templates.getTemplate(params.templateKey);
        if (!tpl) throw new Error(`未找到卡片模板：${params.templateKey}`);
        if (tpl.format !== 'ark_json' || !tpl.skeletonText) {
          throw new Error(`模板 ${params.templateKey} 不是 Ark JSON 模板`);
        }
        rawInput = renderCardTemplate(tpl.skeletonText, params.vars ?? {}, 'ark_json');
        usedTemplateKey = tpl.templateKey;
      }
      const arkJson = parseArkJsonString(rawInput);
      assertCardPayloadSafe(arkJson, secrets, '原始 Ark 卡片');
      const receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [...prefixSegs, { type: 'card', data: { data: arkJson } }],
      });
      const parsed = parseQQCard(arkJson);
      host.recordAiReply(key);
      return {
        ok: true,
        key,
        mode,
        ...(usedTemplateKey ? { templateKey: usedTemplateKey } : {}),
        ...(parsed?.app ? { app: parsed.app } : {}),
        signedVia: parsed?.hasToken ? 'supplied_token' : 'unsigned_direct',
        ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
      };
    }

    // 9. XML card (direct XML or rendered from templateKey + vars)
    let xmlText = typeof params.xml === 'string' ? params.xml.trim() : '';
    let usedTemplateKey = '';
    if (!xmlText && params.templateKey) {
      const tpl = this.templates.getTemplate(params.templateKey);
      if (!tpl) throw new Error(`未找到卡片模板：${params.templateKey}`);
      if (tpl.format !== 'xml' || !tpl.skeletonText) {
        throw new Error(`模板 ${params.templateKey} 不是 XML 模板`);
      }
      xmlText = renderCardTemplate(tpl.skeletonText, params.vars ?? {}, 'xml');
      usedTemplateKey = tpl.templateKey;
    }
    if (!xmlText || (!xmlText.startsWith('<?xml') && !xmlText.startsWith('<msg'))) {
      throw new Error('xml 模式需要提供以 <?xml 或 <msg 开头的有效 XML 卡片内容');
    }
    assertCardPayloadSafe(xmlText, secrets, 'XML 卡片');
    const receipt = await transport.sendMessage({
      kind,
      peerId,
      segments: [
        ...prefixSegs,
        {
          type: 'xml',
          data: {
            content: xmlText,
            ...(params.serviceType !== undefined ? { serviceType: Number(params.serviceType) } : {}),
            ...(params.busiType !== undefined ? { busiType: Number(params.busiType) } : {}),
            ...(params.busiId !== undefined ? { busiId: Number(params.busiId) } : {}),
          },
        },
      ],
    });
    host.recordAiReply(key);
    return {
      ok: true,
      key,
      mode: 'xml',
      ...(usedTemplateKey ? { templateKey: usedTemplateKey } : {}),
      signedVia: 'xml_direct',
      ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}),
    };
  }
}
