import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { loadConfig } from '../src/config.ts';
import { prepareImageDetail } from '../src/media/detail.ts';
import { resolveFfmpeg } from '../src/media/ffmpeg.ts';
import { normalizeImageForModel, planAnimation, sniffImage } from '../src/media/normalize.ts';
import { formatVideoTimestamp, planVideoStoryboard } from '../src/media/video.ts';
import {
  extractCardsFromSegments,
  extractCardTemplate,
  formatQQCardText,
  parseQQCard,
  parseQQSegmentCard,
  renderCardTemplate,
} from '../src/qq/card.ts';
import { QQMediaService } from '../src/qq/media-service.ts';
import { QQCardService } from '../src/qq/card-service.ts';
import { CardTemplateStore } from '../src/qq/card-templates.ts';
import { QQChannel, type QQTransportLike } from '../src/qq/channel.ts';
import { extractForwardIds, formatForwardResponse, segmentToMediaDescriptor } from '../src/qq/forward.ts';
import { MarketStickerStore, parseMarketPackReference } from '../src/qq/market-stickers.ts';
import { createMediaReferences } from '../src/qq/media-refs.ts';
import type { QQSegment, RawQQMessage } from '../src/qq/model-view.ts';
import { openNativeReminders } from '../src/qq/native-reminders.ts';
import { handleMediaRoutes } from '../src/web/media-routes.ts';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function makeValidPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3), 120);
  for (let y = 0; y < height; y++) raw[y * (1 + width * 3)] = 0; // filter=None
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const TINY_PNG = makeValidPng(4, 4);

test('local viewing, direct image upload and scoped QQ preview reuse are independent', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-image-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, '图 片.png');
  fs.writeFileSync(file, TINY_PNG);
  const sent: QQSegment[][] = [];
  let replies = 0;
  let account = '12345';
  const key = 'group:34567';
  const transport = {
    getHistory: async () => [{ message_id: '42', message: [{ type: 'image', data: { file: 'a'.repeat(32) } }] }],
    sendMessage: async ({segments}: {segments: QQSegment[]}) => { sent.push(segments); return {message_id:'99'}; },
  };
  const bridge = { account, closed:false, call: async () => ({}),
    read: async () => ({ file, representation: 'preview', originalAvailable: false }) };
  const host = {
    getTransport: () => transport, getAccount: () => account, isAllowed: () => true,
    getNativeQQ: () => ({getMediaBridge: () => bridge}), getSecrets: () => ['local-test-secret'],
    recordAiReply: () => replies++, resolveRef: (_key: string, id?: string) => id?.slice(3),
  };
  const service = new QQMediaService({channel: {getMediaHost: () => host} as unknown as QQChannel,
    marketStickers: {} as MarketStickerStore});
  const result = await service.sendImage({ key, path: file });
  assert.equal(result.messageId, '99');
  assert.equal(sent[0][0].data?.file, 'base64://' + TINY_PNG.toString('base64'));
  assert.equal(sent[0][0].data?.picSubType, 0);
  assert.ok((await service.viewLocalImage(file)).images[0].data);
  const imageRef = (await service.getMessageImages({key, messageId:'id:42'})).images[0].imageRef!;
  assert.ok(imageRef);
  assert.equal(sent.length, 1);
  await assert.rejects(service.sendImage({key, imageRef}), /原图/);
  await assert.rejects(service.sendImage({key:'private:54321', imageRef, quality:'preview'}), /引用/);
  const receipt = await service.sendImage({key, imageRef, quality:'preview', replyToMessageId:'id:42'});
  assert.equal(receipt.representation, 'preview');
  assert.equal(sent[1][0].data?.id, '42');
  assert.equal(sent[1][1].data?.file, sent[0][0].data?.file);
  account = '99999';
  await assert.rejects(service.sendImage({key, imageRef, quality:'preview'}), /引用/);
  fs.writeFileSync(file, 'not an image');
  await assert.rejects(service.sendImage({key, path:file}), /PNG/);
  fs.writeFileSync(file, Buffer.concat([TINY_PNG,Buffer.from('local-test-secret')]));
  await assert.rejects(service.sendImage({key, path:file}), /凭据/);
  assert.equal(replies, 2);
  assert.equal(sent.length, 2);
});

test('card.ts parses Ark JSON cards, strips tracking query params, and flags cover presence', () => {
  const raw = JSON.stringify({
    app: 'com.tencent.structmsg',
    meta: {
      news: {
        tag: '哔哩哔哩',
        title: '测试视频标题',
        desc: '简介文本',
        jumpUrl: 'https://www.bilibili.com/video/BV1xx?utm_source=copy&spm_id_from=333&p=2',
        preview: 'https://i0.hdslb.com/cover.jpg?sign=abc',
      },
    },
  });
  const card = parseQQCard(raw);
  assert.ok(card);
  assert.equal(card.tag, '哔哩哔哩');
  assert.equal(card.url, 'https://www.bilibili.com/video/BV1xx?p=2');
  assert.equal(card.previewUrl, 'https://i0.hdslb.com/cover.jpg?sign=abc');
  assert.ok(formatQQCardText(card).includes('https://www.bilibili.com/video/BV1xx?p=2'));

  const extracted = extractCardsFromSegments([{ type: 'card', data: { data: raw } }]);
  assert.equal(extracted.cards.length, 1);
  assert.equal(extracted.cards[0].hasCover, true);
  assert.equal(extracted.coverUrls.length, 1);

  // Miniapp with bare-host preview URL & nested host.nick author
  const miniappRaw = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    view: 'view_8C8E89B49BE609866298ADDFF2DBABA4',
    prompt: '[QQ小程序]小红书',
    config: { token: 'secret_ark_token_abcdef123456' },
    meta: {
      detail_1: {
        title: '小红书',
        desc: '周末露营装备分享',
        qqdocurl: 'https://www.xiaohongshu.com/explore/123?xsec_source=pc&note=1',
        preview: 'qq.ugcimg.cn/v1/abc/cover.jpg',
        host: { nick: '露营达人' },
      },
    },
  });
  const mini = parseQQCard(miniappRaw);
  assert.equal(mini?.kind, 'miniapp');
  assert.equal(mini?.tag, '小红书');
  assert.equal(mini?.desc, '周末露营装备分享');
  assert.equal(mini?.author, '露营达人');
  assert.equal(mini?.hasToken, true);
  assert.equal(mini?.previewUrl, 'https://qq.ugcimg.cn/v1/abc/cover.jpg');
  assert.equal(mini?.url, 'https://www.xiaohongshu.com/explore/123?note=1');
  assert.equal(segmentToMediaDescriptor({ type: 'card', data: { data: miniappRaw } })?.url, 'https://qq.ugcimg.cn/v1/abc/cover.jpg');

  // Music card with distinct jumpUrl and audioUrl
  const musicRaw = JSON.stringify({
    app: 'com.tencent.music.lua',
    view: 'music',
    meta: {
      music: {
        tag: '网易云音乐',
        title: '稻香',
        desc: '周杰伦',
        jumpUrl: 'https://music.163.com/#/song?id=186016',
        musicUrl: 'https://cdn.example.com/daoxiang.mp3',
        preview: 'p1.music.126.net/cover.jpg',
      },
    },
  });
  const music = parseQQCard(musicRaw);
  assert.equal(music?.kind, 'music');
  assert.equal(music?.audioUrl, 'https://cdn.example.com/daoxiang.mp3');
  assert.equal(music?.previewUrl, 'https://p1.music.126.net/cover.jpg');
  assert.ok(formatQQCardText(music).includes('[音乐卡片：'));

  // Location card (com.tencent.map / Location.Search)
  const locRaw = JSON.stringify({
    app: 'com.tencent.map',
    view: 'Location.Search',
    prompt: '[位置] 人民广场',
    meta: {
      'Location.Search': {
        name: '人民广场',
        address: '上海市黄浦区人民大道',
        lat: '31.230416',
        lng: '121.473701',
        from: 'plusPanel',
      },
    },
  });
  const loc = parseQQCard(locRaw);
  assert.equal(loc?.kind, 'location');
  assert.equal(loc?.location?.name, '人民广场');
  assert.equal(loc?.location?.address, '上海市黄浦区人民大道');
  assert.equal(loc?.location?.lat, 31.230416);
  assert.ok(formatQQCardText(loc).includes('31.2304'));

  // Group contact card (mqqapi://card/show_pslcard)
  const contactRaw = JSON.stringify({
    app: 'com.tencent.troopsharecard',
    view: 'contact',
    meta: {
      contact: {
        nickname: '周末桌游群',
        tag: '推荐群聊',
        jumpUrl: 'mqqapi://card/show_pslcard?src_type=internal&card_type=group&uin=88888',
      },
    },
  });
  const contact = parseQQCard(contactRaw);
  assert.equal(contact?.kind, 'contact');
  assert.deepEqual(contact?.contact, { kind: 'group', id: '88888', name: '周末桌游群' });
  assert.equal(contact?.sendMethodHint, 'native_contact');
  assert.ok(formatQQCardText(contact).includes('推荐群聊 周末桌游群 (88888)'));

  // Forward Ark card with news[] preview lines & group announcement with base64 text
  const fwdArk = parseQQCard(JSON.stringify({
    app: 'com.tencent.multimsg',
    meta: { detail: { source: '群聊的聊天记录', summary: '查看3条转发消息', news: [{ text: '甲: 晚上吃啥' }, { text: '乙: 火锅' }] } },
  }));
  assert.equal(fwdArk?.kind, 'forward');
  assert.deepEqual(fwdArk?.items, ['甲: 晚上吃啥', '乙: 火锅']);

  const noticeArk = parseQQCard(JSON.stringify({
    app: 'com.tencent.mannounce',
    meta: { mannounce: { title: '群公告', text: Buffer.from('本周五聚餐报名', 'utf8').toString('base64') } },
  }));
  assert.equal(noticeArk?.kind, 'notice');
  assert.equal(noticeArk?.desc, '本周五聚餐报名');

  // XML card parsing (standard link XML & forward XML)
  const xmlRaw = '<?xml version="1.0" encoding="UTF-8"?><msg serviceID="1" brief="[分享] 老卡片" url="https://example.com/a?utm_source=qq"><item><picture cover="img.example.com/p.png"/><title>旧版标题 &amp; 副标</title><summary>旧版简介</summary></item><source name="老应用"/></msg>';
  const xmlCard = parseQQCard(xmlRaw);
  assert.equal(xmlCard?.format, 'xml');
  assert.equal(xmlCard?.title, '旧版标题 & 副标');
  assert.equal(xmlCard?.url, 'https://example.com/a');
  assert.equal(xmlCard?.previewUrl, 'https://img.example.com/p.png');
  assert.equal(segmentToMediaDescriptor({ type: 'xml', data: { content: xmlRaw } })?.url, 'https://img.example.com/p.png');

  // Non-Ark rich elements & markdown + button merge
  const richExtracted = extractCardsFromSegments([
    { type: 'redPacket', data: { title: '恭喜发财', subTitle: '拼手气红包' } },
    { type: 'calendar', data: { summary: '周五开黑', msg: '语音房集合', expireTimeMs: 1750000000000 } },
    { type: 'markdown', data: { content: '今日天气晴 24℃' } },
    { type: 'button', data: { rows: [[{ label: '刷新' }, { label: '详情' }]] } },
  ]);
  assert.equal(richExtracted.cards.length, 3);
  assert.equal(richExtracted.cards[0].kind, 'red_packet');
  assert.equal(richExtracted.cards[1].kind, 'calendar');
  assert.equal(richExtracted.cards[2].kind, 'markdown');
  assert.deepEqual(richExtracted.cards[2].buttons, ['刷新', '详情']);

  // Unknown deeply nested template + double-encoded JSON extra fallback
  const unknownNested = parseQQCard(JSON.stringify({
    app: 'com.tencent.future.experimental',
    view: 'v2',
    meta: {
      payload: {
        nested: {
          extra: JSON.stringify({ headline: '实验卡片标题', tips: '自动递归抽出的说明', webLink: 'https://example.org/exp', badge: '限定活动' }),
        },
      },
    },
  }));
  assert.equal(unknownNested?.kind, 'link');
  assert.equal(unknownNested?.title, '实验卡片标题');
  assert.equal(unknownNested?.desc, '自动递归抽出的说明');
  assert.equal(unknownNested?.url, 'https://example.org/exp');
  assert.equal(unknownNested?.fields?.badge, '限定活动');
  assert.equal(parseQQSegmentCard({ type: 'location', data: { name: '西湖', address: '杭州', lat: 30.25, lng: 120.15 } })?.kind, 'location');
});

test('CardTemplateStore extracts privacy-safe skeletons, stores templates, and renders variables cleanly', () => {
  const raw = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    view: 'view_test',
    prompt: '[QQ小程序] 私密聊天标题绝对不能落库',
    config: { ctime: 1750000000, token: 'real_server_token_999999', forward: 1, type: 'normal' },
    extra: JSON.stringify({ app_type: 1, appid: 1109937557, uin: 200029999 }),
    meta: {
      detail_1: {
        title: '哔哩哔哩',
        desc: '私密视频标题',
        qqdocurl: 'https://www.bilibili.com/video/BV1secret?spm_id_from=123',
        preview: 'i0.hdslb.com/secret.jpg',
        host: { nick: '某群友真名' },
      },
    },
  });
  const extracted = extractCardTemplate(raw);
  assert.ok(extracted);
  assert.equal(extracted.templateKey, 'ark:com.tencent.miniapp_01::view_test');
  assert.equal(extracted.hasToken, true);
  assert.equal(extracted.sendMethod, 'sign_service_or_reuse');
  assert.ok(!extracted.skeletonText.includes('私密聊天标题'));
  assert.ok(!extracted.skeletonText.includes('私密视频标题'));
  assert.ok(!extracted.skeletonText.includes('real_server_token_999999'));
  assert.ok(!extracted.skeletonText.includes('200029999'));
  assert.ok(!extracted.skeletonText.includes('某群友真名'));
  assert.ok(extracted.skeletonText.includes('{{desc}}'));
  assert.ok(extracted.skeletonText.includes('{{url}}'));
  assert.ok(extracted.skeletonText.includes('<server_signed_token>'));

  const rendered = renderCardTemplate(extracted.skeletonText, {
    tag: '哔哩哔哩',
    desc: '带"引号"和\n换行的安全标题',
    url: 'https://www.bilibili.com/video/BV1ok',
    previewUrl: 'https://i0.hdslb.com/ok.jpg',
    author: 'UP主',
  });
  const parsedRendered = JSON.parse(rendered) as Record<string, unknown>;
  assert.equal(parsedRendered.app, 'com.tencent.miniapp_01');
  assert.equal(((parsedRendered.meta as Record<string, unknown>).detail_1 as Record<string, unknown>).desc, '带"引号"和\n换行的安全标题');

  let clock = 1_750_000_000_000;
  const store = new CardTemplateStore(':memory:', { now: () => clock });
  try {
    const initial = store.listTemplates();
    assert.ok(initial.total >= 6);
    assert.equal(initial.templates[0].skeletonText, undefined);

    const rec1 = store.observeRawCard(raw);
    assert.equal(rec1?.seenCount, 1);
    // Throttled within 10 minutes for identical shape
    clock += 60_000;
    assert.equal(store.observeRawCard(raw), null);
    // After 11 minutes, increments seenCount
    clock += 11 * 60_000;
    const rec2 = store.observeRawCard(raw);
    assert.equal(rec2?.seenCount, 2);

    const exact = store.listTemplates({ templateKey: extracted.templateKey });
    assert.equal(exact.total, 1);
    assert.ok(exact.templates[0].skeletonText?.includes('{{url}}'));

    const byCat = store.listTemplates({ category: 'miniapp', query: 'view_test' });
    assert.equal(byCat.total, 1);
  } finally {
    store.close();
  }
});

test('QQCardService enforces scope/secret guards and handles detail, history scan, and all 9 send modes', async () => {
  class CardFakeTransport extends EventEmitter implements QQTransportLike {
    account = '10001';
    health = {
      mode: 'native' as const,
      connected: true,
      readerReady: true,
      accountOnline: true,
      hint: '',
      readerError: '',
      eventError: '',
      lastPacketAt: 0,
    };
    sent: Array<{ kind: string; peerId: string; segments: QQSegment[] }> = [];
    forwards: Array<Record<string, unknown>> = [];
    rawMessages = new Map<string, RawQQMessage>();
    scannedCards: Array<{ key: string; messageId: string; time: number; data: string }> = [];

    async connect(): Promise<void> {}
    close(): void {}
    async getGroupList() { return [{ group_id: '88888', group_name: '测试群' }]; }
    async getFriendList() { return [{ user_id: '20002', nickname: '号主' }]; }
    async getHistory() { return [...this.rawMessages.values()]; }
    async catchup() { return { events: [], next: null }; }
    async sendMessage(params: { kind: 'group' | 'private'; peerId: string; segments: QQSegment[] }) {
      this.sent.push(params);
      return { message_id: String(80000 + this.sent.length) };
    }
    async sendPoke() { return { ok: true }; }
    async getRawMessage(params: { kind: 'group' | 'private'; peerId: string; messageId: string }) {
      return this.rawMessages.get(`${params.kind}:${params.peerId}:${params.messageId}`) ?? null;
    }
    async getRecommendContactArk(params: { targetKind: 'user' | 'group'; targetId: string }) {
      return JSON.stringify({
        app: params.targetKind === 'group' ? 'com.tencent.troopsharecard' : 'com.tencent.contact.lua',
        view: 'contact',
        meta: { contact: { nickname: '官方签发名片', jumpUrl: `mqqapi://card/show_pslcard?uin=${params.targetId}` } },
        config: { token: 'native_signed_tok' },
      });
    }
    async sendForwardMessages(params: Record<string, unknown>) {
      this.forwards.push(params);
      return { message_id: '91001', forwarded: (params.messageIds as string[]).length };
    }
    async scanHistoryCards() {
      return this.scannedCards;
    }
  }

  const baseCfg = loadConfig(path.resolve('.'));
  let cfg = {
    ...baseCfg,
    qq: {
      ...baseCfg.qq,
      enabled: true,
      ownerQQ: '20002',
      allow: { private: ['20002'], groups: ['88888'] },
      cardSignUrl: 'https://sign.example.test/music',
    },
  };
  const secretToken = 'super-secret-api-key-9876543210';
  const transport = new CardFakeTransport();
  const signedOriginalArk = JSON.stringify({
    app: 'com.tencent.structmsg',
    view: 'news',
    config: { token: 'orig_sig_123' },
    meta: { news: { tag: '知乎', title: `含密钥 ${secretToken}`, desc: '测试摘要', jumpUrl: 'https://zhihu.com/p/1' } },
  });
  const cleanOriginalArk = JSON.stringify({
    app: 'com.tencent.structmsg',
    view: 'news',
    config: { token: 'orig_sig_clean' },
    meta: { news: { tag: '知乎', title: '干净卡片标题', desc: '测试摘要', jumpUrl: 'https://zhihu.com/p/2' } },
  });
  transport.rawMessages.set('group:88888:7001', {
    message_id: '7001',
    user_id: '20002',
    time: 1750000000,
    message: [{ type: 'card', data: { data: signedOriginalArk } }],
  });
  transport.rawMessages.set('group:88888:7002', {
    message_id: '7002',
    user_id: '20002',
    time: 1750000010,
    message: [{ type: 'card', data: { data: cleanOriginalArk } }],
  });
  transport.scannedCards = [{ key: 'group:88888', messageId: '7002', time: 1750000010, data: cleanOriginalArk }];

  const templates = new CardTemplateStore(':memory:');
  const channel = new QQChannel({
    rootDir: path.resolve('.'),
    getConfig: () => cfg,
    getSecrets: () => [secretToken],
    transport,
    openReminders: () => openNativeReminders(':memory:'),
    observeCardSegments: (segs) => { templates.observeSegments(segs); },
  });
  await channel.start();
  transport.emit('open');

  const signRequests: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    signRequests.push(body);
    return new Response(
      JSON.stringify({
        app: 'com.tencent.music.lua',
        view: 'music',
        config: { token: 'remote_signed_ok' },
        meta: { music: { title: String(body.title || '晴天'), desc: '周杰伦', jumpUrl: 'https://music.163.com/#/song?id=186016', tag: '网易云音乐' } },
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const svc = new QQCardService({ channel, templates, getConfig: () => cfg, fetchImpl: fakeFetch });

  // getCardDetail redacts known secrets in raw output and rejects disallowed keys
  const detail = (await svc.getCardDetail({ key: 'group:88888', messageId: 'id:7001' })) as {
    cards: Array<{ raw?: string; card: { tag?: string } }>;
  };
  assert.equal(detail.cards.length, 1);
  assert.equal(detail.cards[0].card.tag, '知乎');
  assert.ok(!detail.cards[0].raw?.includes(secretToken));
  assert.ok(detail.cards[0].raw?.includes('[REDACTED]'));
  await assert.rejects(() => svc.getCardDetail({ key: 'group:99999', messageId: 'id:7001' }), /不在允许名单/);

  // listCardTemplates with scanHistory=true populates observed templates
  const listed = (await svc.listCardTemplates({ scanHistory: true, category: 'link' })) as {
    scanReport?: { scannedCards: number; updatedTemplates: number };
    templates: Array<{ templateKey: string }>;
  };
  assert.equal(listed.scanReport?.scannedCards, 1);
  assert.ok(listed.templates.some((t) => t.templateKey === 'ark:com.tencent.structmsg::news'));

  // 1. contact (native)
  const rContact = await svc.sendCard({ key: 'group:88888', mode: 'contact', targetKind: 'user', targetId: '20002' });
  assert.equal(rContact.signedVia, 'native_ntqq');

  // 2. forward (native) & cross-disallowed rejection
  const rFwd = await svc.sendCard({ key: 'group:88888', mode: 'forward', messageIds: ['id:7001', 'id:7002'], comment: '整理一下' });
  assert.equal(rFwd.forwarded, 2);
  assert.equal(transport.forwards.length, 1);
  await assert.rejects(
    () => svc.sendCard({ key: 'group:88888', mode: 'forward', sourceKey: 'group:99999', messageIds: ['id:7001'] }),
    /不在允许名单/,
  );

  // 3. reuse clean card succeeds, secret-bearing card rejected
  const rReuse = await svc.sendCard({ key: 'private:20002', mode: 'reuse', sourceKey: 'group:88888', sourceMessageId: 'id:7002' });
  assert.equal(rReuse.signedVia, 'reused_original');
  await assert.rejects(
    () => svc.sendCard({ key: 'private:20002', mode: 'reuse', sourceKey: 'group:88888', sourceMessageId: 'id:7001' }),
    /敏感凭据/,
  );

  // 4. music via cardSignUrl
  const rMusic = await svc.sendCard({ key: 'group:88888', mode: 'music', platform: 'netease', musicId: '186016' });
  assert.equal(rMusic.signedVia, 'card_sign_url');
  assert.equal(signRequests[0].type, 'netease');
  assert.equal(signRequests[0].id, '186016');

  // Disable cardSignUrl to verify direct link / miniapp / location / raw_ark / xml
  cfg = { ...cfg, qq: { ...cfg.qq, cardSignUrl: '' } };

  // 5. link
  const rLink = await svc.sendCard({ key: 'group:88888', mode: 'link', title: '文档', url: 'https://example.com/doc' });
  assert.equal(rLink.signedVia, 'unsigned_direct');

  // 6. miniapp
  const rMini = await svc.sendCard({ key: 'group:88888', mode: 'miniapp', tag: '工具箱', desc: '点开看看', url: 'https://example.com/m' });
  assert.equal(rMini.mode, 'miniapp');

  // 7. location
  const rLoc = await svc.sendCard({ key: 'group:88888', mode: 'location', name: '外滩', address: '上海', lat: 31.24, lng: 121.49 });
  assert.equal(rLoc.mode, 'location');

  // 8. raw_ark via templateKey + vars
  const rRaw = await svc.sendCard({
    key: 'group:88888',
    mode: 'raw_ark',
    templateKey: 'builtin:location:map',
    vars: { name: '西湖', address: '杭州西湖区', lat: '30.2590', lng: '120.1300' },
  });
  assert.equal(rRaw.templateKey, 'builtin:location:map');

  // 9. xml + outbound secret & replacement char blocking
  const rXml = await svc.sendCard({
    key: 'group:88888',
    mode: 'xml',
    xml: '<?xml version="1.0" encoding="UTF-8"?><msg serviceID="1" brief="[分享] 测试"><item><title>你好</title></item></msg>',
  });
  assert.equal(rXml.mode, 'xml');

  await assert.rejects(
    () => svc.sendCard({ key: 'group:88888', mode: 'raw_ark', arkJson: { app: 'com.test', prompt: `leak ${secretToken}` } }),
    /敏感凭据/,
  );
  await assert.rejects(
    () => svc.sendCard({ key: 'group:88888', mode: 'raw_ark', arkJson: { app: 'com.test', prompt: '-----BEGIN RSA PRIVATE KEY-----' } }),
    /PEM/,
  );
  await assert.rejects(
    () => svc.sendCard({ key: 'group:88888', mode: 'raw_ark', arkJson: { app: 'com.test', prompt: '乱码\uFFFD' } }),
    /U\+FFFD/,
  );

  channel.stop();
  templates.close();
});

test('forward.ts extracts forward IDs and formats nested nodes with cards and media', () => {
  assert.deepEqual(extractForwardIds([{ type: 'forward', data: { id: 'native:1001' } }]), ['native:1001']);
  const out = formatForwardResponse({
    messages: [
      {
        sender: { user_id: '20002', nickname: '甲' },
        time: 1750000000,
        message_id: '101',
        message: [
          { type: 'text', data: { text: '看这张图' } },
          { type: 'image', data: { file: '0123456789abcdef0123456789abcdef' } },
          { type: 'forward', data: { id: 'native:1001:101' } },
        ],
      },
    ],
  });
  assert.equal(out.total, 1);
  assert.equal(out.messages[0].media.length, 1);
  assert.equal(out.messages[0].media[0].kind, 'image');
  assert.deepEqual(out.messages[0].nestedForwardIds, ['native:1001:101']);
});

test('media-refs enforces strict account and conversation key isolation', () => {
  let clock = 1000;
  const refs = createMediaReferences({ ttlMs: 10_000, now: () => clock });
  const ref = refs.remember({
    account: '10001',
    key: 'group:88888',
    media: { kind: 'image', file: '0123456789abcdef0123456789abcdef' },
    context: { messageId: '7001' },
  });
  assert.ok(ref?.startsWith('qqimg:'));
  assert.ok(refs.resolve(ref!, { account: '10001', key: 'group:88888' }));
  assert.equal(refs.resolve(ref!, { account: '10001', key: 'group:99999' }), null);
  assert.equal(refs.resolve(ref!, { account: '99999', key: 'group:88888' }), null);
  clock += 20_000;
  assert.equal(refs.resolve(ref!, { account: '10001', key: 'group:88888' }), null);
});

test('normalize, detail, and video planners handle PNG sniffing, animation grids, crop validation, and storyboards', async () => {
  const sniff = sniffImage(TINY_PNG);
  assert.equal(sniff?.format, 'png');
  assert.equal(sniff?.width, 4);
  assert.equal(sniff?.height, 4);

  // Small still PNG passes through zero-copy
  const norm = await normalizeImageForModel(TINY_PNG, 'image/png');
  assert.equal(norm.ok, true);
  assert.equal(norm.buffer?.equals(TINY_PNG), true);

  // Original small still PNG passes through prepareImageDetail directly
  const detail = await prepareImageDetail(TINY_PNG);
  assert.equal(detail.ok, true);
  assert.equal(detail.representation, 'original');
  assert.equal(detail.width, 4);

  // Invalid crop rejected cleanly
  const badCrop = await prepareImageDetail(TINY_PNG, { crop: { x: 0.8, y: 0, width: 0.5, height: 0.5 } });
  assert.equal(badCrop.ok, false);

  const anim = planAnimation({ frames: 24, durationMs: 2400 }, { gifFrames: 6 });
  assert.equal(anim.cols, 3);
  assert.equal(anim.rows, 2);
  assert.equal(anim.sampleFrames, 6);

  const sb = planVideoStoryboard(40, { framesPerSheet: 9, maxSheets: 4 });
  assert.equal(sb.sheetCount, 2);
  assert.equal(sb.frames, 18);
  assert.equal(formatVideoTimestamp(75), '01:15');
});

test('FFmpeg crops a PNG and converts a single-frame GIF for vision models', async t => {
  const probe = spawnSync(resolveFfmpeg(), ['-version'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return t.skip('FFmpeg unavailable');
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, 'FFmpeg failed its version check');
  const cropped = await prepareImageDetail(TINY_PNG, { crop: { x: 0, y: 0, width: 0.5, height: 0.5 } });
  assert.equal(cropped.ok, true);
  assert.equal(cropped.representation, 'crop');
  assert.equal(cropped.width, 2);
  assert.equal(cropped.height, 2);

  // 1-frame GIF must be transcoded to JPEG/PNG rather than leaking raw image/gif to vision models
  const singleGif = Buffer.from('R0lGODlhAgACAKEAAAD/AP///wAAAAAAACH5BAEKAAEALAAAAAACAAIAAgIChF8AOw==', 'base64');
  const gifNorm = await normalizeImageForModel(singleGif, 'image/gif');
  assert.equal(gifNorm.ok, true);
  assert.ok(gifNorm.buffer);
  assert.match(gifNorm.mimeType ?? '', /^image\/(jpeg|png)$/);
  assert.equal('image/' + sniffImage(gifNorm.buffer)?.format, gifNorm.mimeType);
});

test('MarketStickerStore installs, searches, edits, reads bytes, and removes pure market packs', async () => {
  assert.equal(parseMarketPackReference('249046'), '249046');
  assert.equal(parseMarketPackReference('https://zb.vip.qq.com/hybrid/emoticonmall/detail?id=249046'), '249046');
  assert.throws(() => parseMarketPackReference('https://evil.example.com/detail?id=123'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-market-'));
  const faceA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const faceB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const fakeFetch = (async (url: string | URL) => {
    const s = String(url);
    if (s.endsWith('/249046.json')) {
      return new Response(JSON.stringify({
        id: 249046,
        name: '测试萌宠包',
        imgs: [
          { id: faceA, name: '开心摇尾巴', keywords: ['开心', '摇尾巴'] },
          { id: faceB, name: '无语盯', keywords: ['无语', '盯'] },
        ],
      }), { status: 200 });
    }
    if (s.endsWith('/raw300.gif')) return new Response('', { status: 404 });
    return new Response(new Uint8Array(TINY_PNG), { status: 200, headers: { 'content-type': 'image/png' } });
  }) as typeof fetch;

  const store = new MarketStickerStore({ rootDir: tmpDir, fetchImpl: fakeFetch });
  const installed = await store.installPack('249046');
  assert.equal(installed.installed, true);
  assert.equal(installed.count, 2);

  const hits = store.searchStickers('开心');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, `249046:${faceA}`);

  store.updateStickerMeta(`249046:${faceB}`, { desc: '翻白眼盯人', tags: ['吐槽'], usage: '别人讲冷笑话时用' });
  assert.equal(store.searchStickers('冷笑话')[0]?.id, `249046:${faceB}`);

  const raw = store.readStickerBytes(`249046:${faceA}`);
  assert.equal(raw.mimeType, 'image/png');
  assert.equal(raw.buffer.equals(TINY_PNG), true);

  assert.equal(store.removePack('249046'), true);
  assert.equal(store.listInstalledPacks().length, 0);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('QQMediaService treats full-frame 0,0,1,1 crop as uncropped for preview and handleMediaRoutes does not coerce null optional numbers to 0', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-media-crop-'));
  const baseCfg = loadConfig(tmpDir);
  const cfg = {
    ...baseCfg,
    qq: { ...baseCfg.qq, enabled: true, allow: { private: ['20002'], groups: ['88888'] } },
  };

  class CropFakeTransport extends EventEmitter implements QQTransportLike {
    account = '10001';
    health = {
      mode: 'native' as const,
      connected: true,
      readerReady: true,
      accountOnline: true,
      hint: '',
      readerError: '',
      eventError: '',
      lastPacketAt: 0,
    };
    async connect(): Promise<void> {}
    close(): void {}
    async getGroupList() { return [{ group_id: '88888', group_name: '测试群' }]; }
    async getFriendList() { return []; }
    async getHistory(): Promise<RawQQMessage[]> {
      return [
        {
          message_id: '9001',
          time: 1_750_000_100,
          message_type: 'group',
          group_id: '88888',
          user_id: '20002',
          sender: { user_id: '20002', nickname: '群友' },
          message: [
            {
              type: 'card',
              data: {
                data: JSON.stringify({
                  app: 'com.tencent.structmsg',
                  view: 'news',
                  meta: {
                    news: {
                      tag: '测试卡片',
                      title: '带封面的卡片',
                      preview: 'https://img.example.com/test.png',
                      jumpUrl: 'https://example.com/post',
                    },
                  },
                }),
              },
            },
          ],
        },
      ];
    }
    async catchup() { return { events: [], next: null }; }
    async sendMessage() { return { message_id: '9002' }; }
    async sendPoke() { return { ok: true }; }
    async getGroupMemberList() { return []; }
    async getForwardMsg() { return { messages: [] }; }
    async sendGroupForwardMsg() { return { message_id: '9003' }; }
    async sendPrivateForwardMsg() { return { message_id: '9004' }; }
    async listFriendRequests() { return []; }
    async handleFriendRequest() { return { ok: true }; }
    async listGroupInvites() { return []; }
    async handleGroupInvite() { return { ok: true }; }
  }

  const transport = new CropFakeTransport();
  const channel = new QQChannel({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getSecrets: () => [],
    transport,
    openReminders: () => openNativeReminders(':memory:'),
  });
  await channel.start();
  transport.emit('open');
  const stickers = new MarketStickerStore({ rootDir: tmpDir });
  const mediaSvc = new QQMediaService({
    channel,
    marketStickers: stickers,
    fetchImpl: (async () =>
      new Response(new Uint8Array(TINY_PNG), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })) as typeof fetch,
  });

  try {
    const listed = await mediaSvc.getMessageImages({ key: 'group:88888', messageId: 'id:9001' });
    assert.equal(listed.images.length, 1);
    const imageRef = listed.images[0]!.imageRef!;
    assert.ok(imageRef.startsWith('qqimg:'));

    const previewFull = await mediaSvc.getImageDetail({
      key: 'group:88888',
      imageRef,
      quality: 'preview',
      crop: { x: 0, y: 0, width: 1, height: 1 },
    });
    assert.equal(previewFull.images.length, 1);
    assert.ok(previewFull.images[0]!.data);

    await assert.rejects(
      () =>
        mediaSvc.getImageDetail({
          key: 'group:88888',
          imageRef,
          quality: 'preview',
          crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        }),
      /crop 仅支持 quality=original/,
    );

    let capturedVideoParams: Record<string, unknown> | null = null;
    let capturedScanParams: Record<string, unknown> | null = null;
    const fakeMediaCtx = {
      cardService: {
        scanHistoryCards: async (p: Record<string, unknown>) => {
          capturedScanParams = p;
          return { scannedMessages: 0, templatesAdded: 0 };
        },
      },
      mediaService: {
        getMessageVideo: async (p: Record<string, unknown>) => {
          capturedVideoParams = p;
          return { ok: true };
        },
      },
      marketStickers: stickers,
      readJsonBody: async () => ({
        key: 'group:88888',
        messageId: null,
        videoRef: 'qqvid:test',
        startSec: null,
        endSec: null,
        frames: null,
        days: null,
        limit: null,
      }),
      sendJson: () => {},
    };

    await handleMediaRoutes(
      { method: 'POST' } as never,
      {} as never,
      new URL('http://127.0.0.1:3200/api/qq/media/video'),
      fakeMediaCtx as never,
    );
    assert.deepEqual(capturedVideoParams, {
      key: 'group:88888',
      messageId: undefined,
      videoRef: 'qqvid:test',
      startSec: undefined,
      endSec: undefined,
      frames: undefined,
    });

    await handleMediaRoutes(
      { method: 'POST' } as never,
      {} as never,
      new URL('http://127.0.0.1:3200/api/qq/cards/scan'),
      fakeMediaCtx as never,
    );
    assert.deepEqual(capturedScanParams, {
      days: undefined,
      limit: undefined,
    });
  } finally {
    channel.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
