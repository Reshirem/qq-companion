import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  extractCardTemplate,
  extractRawCardFromSegment,
  type ExtractedCardTemplate,
  type QQCardKind,
  type QQCardSendMethodHint,
} from './card.ts';

export interface CardTemplateRecord {
  templateKey: string;
  format: 'ark_json' | 'xml';
  category: QQCardKind;
  app: string;
  view: string;
  tag: string;
  bizsrc: string;
  hasToken: boolean;
  sendMethod: QQCardSendMethodHint;
  sendGuide: string;
  fieldMap: Record<string, string>;
  skeletonText?: string;
  seenCount: number;
  builtin: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface ListCardTemplatesOptions {
  category?: string;
  query?: string;
  templateKey?: string;
  includeSkeleton?: boolean;
  limit?: number;
}

export interface CardTemplateStats {
  total: number;
  observed: number;
  builtin: number;
  byCategory: Record<string, number>;
}

const OBSERVE_THROTTLE_MS = 10 * 60_000;
const MAX_THROTTLE_KEYS = 500;

export function describeCardSendGuide(method: QQCardSendMethodHint, category: QQCardKind): string {
  switch (method) {
    case 'native_contact':
      return '优先用 qq_send_card(mode="contact", targetKind="user"|"group", targetId=...) 走桌面 QQ 原生免签生成名片；也可用 mode="reuse" 复用已有消息卡片。';
    case 'native_forward':
      return '优先用 qq_send_card(mode="forward", messageIds=[...]) 走桌面 QQ 原生合并转发；单条原样转发可传 single=true。';
    case 'sign_service':
      return '音乐卡通常需要腾讯服务端签名：已配置 qq.cardSignUrl 时用 qq_send_card(mode="music") 自动签名，未配置时可用 mode="reuse" 复用或尝试直发。';
    case 'sign_service_or_reuse':
      return `该 ${category} 模板含服务端 token 校验：自定义内容建议配置 qq.cardSignUrl 后发送，或用 mode="reuse" 复用已签名卡片，也可用 mode="raw_ark" 传入已签名 JSON / 模板参数实测。`;
    case 'xml_raw':
      return 'XML 卡片可用 qq_send_card(mode="xml", xml=...) 或 templateKey + vars 透传发送（是否放行取决于当前 QQ 服务端策略）。';
    case 'not_directly_sendable':
      return '该类型属于系统/官方机器人专有富元素，不支持普通账号直接伪造发送。';
    case 'reuse_message':
      return '建议用 qq_send_card(mode="reuse", sourceMessageId=...) 原样复用已有合法签名卡片。';
    default:
      return '可用 qq_send_card(mode="raw_ark", templateKey=..., vars={...}) 或对应结构化 mode（如 location/link/miniapp）直接发送。';
  }
}

const BUILTIN_TEMPLATES: readonly ExtractedCardTemplate[] = [
  {
    templateKey: 'builtin:contact:user',
    format: 'ark_json',
    category: 'contact',
    app: 'com.tencent.contact.lua',
    view: 'contact',
    tag: '推荐好友',
    bizsrc: '',
    hasToken: true,
    sendMethod: 'native_contact',
    fieldMap: { name: 'meta.contact.nickname', tag: 'meta.contact.tag' },
    skeletonText: JSON.stringify(
      {
        app: 'com.tencent.contact.lua',
        view: 'contact',
        ver: '0.0.0.1',
        prompt: '[推荐好友] {{name}}',
        meta: {
          contact: {
            avatar: '<https_url>',
            contact: 'QQ号：<numeric_id>',
            jumpUrl: '<mqqapi_url>',
            nickname: '{{name}}',
            tag: '推荐好友',
          },
        },
        config: { ctime: 0, forward: 1, token: '<server_signed_token>', type: 'normal' },
      },
      null,
      2,
    ),
  },
  {
    templateKey: 'builtin:contact:group',
    format: 'ark_json',
    category: 'contact',
    app: 'com.tencent.troopsharecard',
    view: 'contact',
    tag: '推荐群聊',
    bizsrc: '',
    hasToken: true,
    sendMethod: 'native_contact',
    fieldMap: { name: 'meta.contact.nickname', tag: 'meta.contact.tag' },
    skeletonText: JSON.stringify(
      {
        app: 'com.tencent.troopsharecard',
        view: 'contact',
        ver: '0.0.0.1',
        prompt: '[推荐群聊] {{name}}',
        meta: {
          contact: {
            avatar: '<https_url>',
            contact: '群号：<numeric_id>',
            jumpUrl: '<mqqapi_url>',
            nickname: '{{name}}',
            tag: '推荐群聊',
          },
        },
        config: { ctime: 0, forward: 1, token: '<server_signed_token>', type: 'normal' },
      },
      null,
      2,
    ),
  },
  {
    templateKey: 'builtin:forward:multi',
    format: 'ark_json',
    category: 'forward',
    app: 'com.tencent.multimsg',
    view: 'contact',
    tag: '聊天记录',
    bizsrc: '',
    hasToken: false,
    sendMethod: 'native_forward',
    fieldMap: { tag: 'meta.detail.source', desc: 'meta.detail.summary' },
    skeletonText: JSON.stringify(
      {
        app: 'com.tencent.multimsg',
        view: 'contact',
        ver: '0.0.0.5',
        prompt: '[聊天记录]',
        meta: {
          detail: {
            news: [{ text: '<string>' }],
            resid: '<string>',
            source: '{{tag}}',
            summary: '{{desc}}',
            uniseq: '<numeric_id>',
          },
        },
        config: { autosize: 1, forward: 1, round: 1, type: 'normal' },
      },
      null,
      2,
    ),
  },
  {
    templateKey: 'builtin:music:share',
    format: 'ark_json',
    category: 'music',
    app: 'com.tencent.structmsg',
    view: 'music',
    tag: '音乐分享',
    bizsrc: 'qqconnect.sdkshare_music',
    hasToken: true,
    sendMethod: 'sign_service',
    fieldMap: {
      title: 'meta.music.title',
      desc: 'meta.music.desc',
      url: 'meta.music.jumpUrl',
      audioUrl: 'meta.music.musicUrl',
      previewUrl: 'meta.music.preview',
      tag: 'meta.music.tag',
    },
    skeletonText: JSON.stringify(
      {
        app: 'com.tencent.structmsg',
        view: 'music',
        ver: '0.0.0.1',
        desc: '音乐',
        prompt: '[分享] {{title}}',
        meta: {
          music: {
            action: '',
            android_pkg_name: '',
            app_type: 1,
            appid: 100495085,
            desc: '{{desc}}',
            jumpUrl: '{{url}}',
            musicUrl: '{{audioUrl}}',
            preview: '{{previewUrl}}',
            sourceMsgId: '0',
            source_icon: '',
            source_url: '',
            tag: '{{tag}}',
            title: '{{title}}',
          },
        },
        config: { autosize: true, ctime: 0, forward: true, token: '<server_signed_token>', type: 'normal' },
      },
      null,
      2,
    ),
  },
  {
    templateKey: 'builtin:link:news',
    format: 'ark_json',
    category: 'link',
    app: 'com.tencent.structmsg',
    view: 'news',
    tag: '网页分享',
    bizsrc: '',
    hasToken: true,
    sendMethod: 'sign_service_or_reuse',
    fieldMap: {
      title: 'meta.news.title',
      desc: 'meta.news.desc',
      url: 'meta.news.jumpUrl',
      previewUrl: 'meta.news.preview',
      tag: 'meta.news.tag',
    },
    skeletonText: JSON.stringify(
      {
        app: 'com.tencent.structmsg',
        view: 'news',
        ver: '0.0.0.1',
        desc: '新闻',
        prompt: '[分享] {{title}}',
        meta: {
          news: {
            action: '',
            android_pkg_name: '',
            app_type: 1,
            appid: 100497308,
            desc: '{{desc}}',
            jumpUrl: '{{url}}',
            preview: '{{previewUrl}}',
            source_icon: '',
            source_url: '',
            tag: '{{tag}}',
            title: '{{title}}',
          },
        },
        config: { autosize: true, ctime: 0, forward: true, token: '<server_signed_token>', type: 'normal' },
      },
      null,
      2,
    ),
  },
  {
    templateKey: 'builtin:location:map',
    format: 'ark_json',
    category: 'location',
    app: 'com.tencent.map',
    view: 'Location.Search',
    tag: '腾讯位置',
    bizsrc: '',
    hasToken: false,
    sendMethod: 'raw_ark',
    fieldMap: {
      name: 'meta.Location.Search.name',
      address: 'meta.Location.Search.address',
      lat: 'meta.Location.Search.lat',
      lng: 'meta.Location.Search.lng',
    },
    skeletonText: JSON.stringify(
      {
        app: 'com.tencent.map',
        view: 'Location.Search',
        ver: '0.0.0.1',
        desc: '地图',
        prompt: '[位置] {{name}}',
        meta: {
          'Location.Search': {
            address: '{{address}}',
            enum_relation_type: 1,
            from: 'plusPanel',
            id: '',
            lat: '{{lat}}',
            lng: '{{lng}}',
            name: '{{name}}',
          },
        },
        config: { forward: 1, autosize: 1, type: 'card' },
      },
      null,
      2,
    ),
  },
];

function safeParseMap(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export class CardTemplateStore {
  private readonly db: DatabaseSync;
  private readonly nowFn: () => number;
  private readonly recentObserved = new Map<string, { at: number; fieldHash: string }>();

  constructor(dbPath: string, options: { now?: () => number } = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS card_templates (
        template_key TEXT PRIMARY KEY,
        format TEXT NOT NULL,
        category TEXT NOT NULL,
        app TEXT NOT NULL DEFAULT '',
        view TEXT NOT NULL DEFAULT '',
        tag TEXT NOT NULL DEFAULT '',
        bizsrc TEXT NOT NULL DEFAULT '',
        has_token INTEGER NOT NULL DEFAULT 0,
        send_method TEXT NOT NULL,
        field_map_json TEXT NOT NULL,
        skeleton_text TEXT NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 1,
        builtin INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_card_templates_category
        ON card_templates(category, seen_count DESC, last_seen_at DESC);
    `);
    this.seedBuiltins();
  }

  private seedBuiltins(): void {
    const now = this.nowFn();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO card_templates (
        template_key, format, category, app, view, tag, bizsrc,
        has_token, send_method, field_map_json, skeleton_text,
        seen_count, builtin, first_seen_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
    `);
    for (const tpl of BUILTIN_TEMPLATES) {
      stmt.run(
        tpl.templateKey,
        tpl.format,
        tpl.category,
        tpl.app,
        tpl.view,
        tpl.tag,
        tpl.bizsrc,
        tpl.hasToken ? 1 : 0,
        tpl.sendMethod,
        JSON.stringify(tpl.fieldMap),
        tpl.skeletonText,
        now,
        now,
      );
    }
  }

  private rowToRecord(row: Record<string, unknown>, includeSkeleton: boolean): CardTemplateRecord {
    const category = String(row.category ?? 'generic') as QQCardKind;
    const sendMethod = String(row.send_method ?? 'raw_ark') as QQCardSendMethodHint;
    return {
      templateKey: String(row.template_key ?? ''),
      format: String(row.format) === 'xml' ? 'xml' : 'ark_json',
      category,
      app: String(row.app ?? ''),
      view: String(row.view ?? ''),
      tag: String(row.tag ?? ''),
      bizsrc: String(row.bizsrc ?? ''),
      hasToken: Number(row.has_token) === 1,
      sendMethod,
      sendGuide: describeCardSendGuide(sendMethod, category),
      fieldMap: safeParseMap(row.field_map_json),
      ...(includeSkeleton ? { skeletonText: String(row.skeleton_text ?? '') } : {}),
      seenCount: Number(row.seen_count) || 0,
      builtin: Number(row.builtin) === 1,
      firstSeenAt: Number(row.first_seen_at) || 0,
      lastSeenAt: Number(row.last_seen_at) || 0,
    };
  }

  private trimThrottle(): void {
    while (this.recentObserved.size > MAX_THROTTLE_KEYS) {
      const oldest = this.recentObserved.keys().next().value;
      if (!oldest) break;
      this.recentObserved.delete(oldest);
    }
  }

  /**
   * Extract and upsert a privacy-safe card template skeleton from raw card data.
   * Throttles redundant writes for identical template shapes within a 10-minute window.
   */
  observeRawCard(raw: unknown, opts: { bypassThrottle?: boolean } = {}): CardTemplateRecord | null {
    const extracted = extractCardTemplate(raw);
    if (!extracted) return null;

    const now = this.nowFn();
    const fieldHash = JSON.stringify(extracted.fieldMap);
    if (!opts.bypassThrottle) {
      const prev = this.recentObserved.get(extracted.templateKey);
      if (prev && prev.fieldHash === fieldHash && now - prev.at < OBSERVE_THROTTLE_MS) {
        return null;
      }
    }

    const existing = this.db
      .prepare('SELECT * FROM card_templates WHERE template_key = ?')
      .get(extracted.templateKey) as Record<string, unknown> | undefined;

    if (!existing) {
      this.db
        .prepare(`
          INSERT INTO card_templates (
            template_key, format, category, app, view, tag, bizsrc,
            has_token, send_method, field_map_json, skeleton_text,
            seen_count, builtin, first_seen_at, last_seen_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
        `)
        .run(
          extracted.templateKey,
          extracted.format,
          extracted.category,
          extracted.app,
          extracted.view,
          extracted.tag,
          extracted.bizsrc,
          extracted.hasToken ? 1 : 0,
          extracted.sendMethod,
          fieldHash,
          extracted.skeletonText,
          now,
          now,
        );
    } else {
      const mergedFields = { ...safeParseMap(existing.field_map_json), ...extracted.fieldMap };
      const prevSkeleton = String(existing.skeleton_text ?? '');
      const nextSkeleton =
        extracted.skeletonText.length > prevSkeleton.length ? extracted.skeletonText : prevSkeleton;
      const nextHasToken = Number(existing.has_token) === 1 || extracted.hasToken ? 1 : 0;
      const nextTag = String(existing.tag ?? '') || extracted.tag;
      const nextBizsrc = String(existing.bizsrc ?? '') || extracted.bizsrc;
      const nextSendMethod =
        nextHasToken && extracted.sendMethod === 'raw_ark'
          ? 'sign_service_or_reuse'
          : extracted.sendMethod;

      this.db
        .prepare(`
          UPDATE card_templates
          SET category = ?,
              tag = ?,
              bizsrc = ?,
              has_token = ?,
              send_method = ?,
              field_map_json = ?,
              skeleton_text = ?,
              seen_count = seen_count + 1,
              last_seen_at = ?
          WHERE template_key = ?
        `)
        .run(
          extracted.category,
          nextTag,
          nextBizsrc,
          nextHasToken,
          nextSendMethod,
          JSON.stringify(mergedFields),
          nextSkeleton,
          now,
          extracted.templateKey,
        );
    }

    this.recentObserved.delete(extracted.templateKey);
    this.recentObserved.set(extracted.templateKey, { at: now, fieldHash });
    this.trimThrottle();

    return this.getTemplate(extracted.templateKey);
  }

  /** Safe fire-and-forget segment observer for live chat, history reads, and night consolidation. */
  observeSegments(
    segments: readonly { type?: string; data?: Record<string, unknown> }[] | undefined,
    opts: { bypassThrottle?: boolean } = {},
  ): number {
    if (!Array.isArray(segments) || !segments.length) return 0;
    let recorded = 0;
    for (const seg of segments) {
      try {
        const extractedRaw = extractRawCardFromSegment(seg);
        if (!extractedRaw) continue;
        if (this.observeRawCard(extractedRaw.raw, opts)) recorded += 1;
      } catch {}
    }
    return recorded;
  }

  getTemplate(templateKey: string): CardTemplateRecord | null {
    const key = String(templateKey ?? '').trim();
    if (!key) return null;
    const row = this.db
      .prepare('SELECT * FROM card_templates WHERE template_key = ?')
      .get(key) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row, true) : null;
  }

  listTemplates(opts: ListCardTemplatesOptions = {}): {
    total: number;
    byCategory: Record<string, number>;
    templates: CardTemplateRecord[];
  } {
    const key = String(opts.templateKey ?? '').trim();
    const includeSkeleton = opts.includeSkeleton === true || Boolean(key);
    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 30));

    if (key) {
      const item = this.getTemplate(key);
      const stats = this.getStats();
      return {
        total: item ? 1 : 0,
        byCategory: stats.byCategory,
        templates: item ? [item] : [],
      };
    }

    const where: string[] = [];
    const params: Array<string | number> = [];

    const category = String(opts.category ?? '').trim().toLowerCase();
    if (category && category !== 'all') {
      where.push('category = ?');
      params.push(category);
    }

    const query = String(opts.query ?? '').trim();
    if (query) {
      const escaped = query.replace(/[\\%_]/g, (m) => `\\${m}`);
      const like = `%${escaped}%`;
      where.push(
        `(template_key LIKE ? ESCAPE '\\' OR app LIKE ? ESCAPE '\\' OR view LIKE ? ESCAPE '\\' OR tag LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\' OR send_method LIKE ? ESCAPE '\\' OR field_map_json LIKE ? ESCAPE '\\')`,
      );
      params.push(like, like, like, like, like, like, like);
    }

    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM card_templates ${clause}`)
      .get(...params) as { cnt?: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM card_templates ${clause} ORDER BY builtin ASC, seen_count DESC, last_seen_at DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    const stats = this.getStats();
    return {
      total: Number(countRow?.cnt) || 0,
      byCategory: stats.byCategory,
      templates: rows.map((r) => this.rowToRecord(r, includeSkeleton)),
    };
  }

  getStats(): CardTemplateStats {
    const rows = this.db
      .prepare('SELECT category, builtin, COUNT(*) AS cnt FROM card_templates GROUP BY category, builtin')
      .all() as Array<{ category: string; builtin: number; cnt: number }>;
    let total = 0;
    let observed = 0;
    let builtin = 0;
    const byCategory: Record<string, number> = {};
    for (const r of rows) {
      const cnt = Number(r.cnt) || 0;
      total += cnt;
      if (Number(r.builtin) === 1) builtin += cnt;
      else observed += cnt;
      byCategory[r.category] = (byCategory[r.category] ?? 0) + cnt;
    }
    return { total, observed, builtin, byCategory };
  }

  close(): void {
    this.db.close();
  }
}
