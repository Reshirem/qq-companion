import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { prepareImageDetail } from '../src/media/detail.ts';
import { isFfmpegAvailable } from '../src/media/ffmpeg.ts';
import { normalizeImageForModel, planAnimation, sniffImage } from '../src/media/normalize.ts';
import { formatVideoTimestamp, planVideoStoryboard } from '../src/media/video.ts';
import { extractCardsFromSegments, formatQQCardText, parseQQCard } from '../src/qq/card.ts';
import { extractForwardIds, formatForwardResponse } from '../src/qq/forward.ts';
import { MarketStickerStore, parseMarketPackReference } from '../src/qq/market-stickers.ts';
import { createMediaReferences } from '../src/qq/media-refs.ts';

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

  if (isFfmpegAvailable()) {
    const cropped = await prepareImageDetail(TINY_PNG, { crop: { x: 0, y: 0, width: 0.5, height: 0.5 } });
    assert.equal(cropped.ok, true);
    assert.equal(cropped.representation, 'crop');
    assert.equal(cropped.width, 2);
    assert.equal(cropped.height, 2);

    // 1-frame GIF must be transcoded to JPEG/PNG rather than leaking raw image/gif to vision models
    const singleGif = Buffer.from('R0lGODlhAgACAKEAAAD/AP///wAAAAAAACH5BAEKAAEALAAAAAACAAIAAgIChF8AOw==', 'base64');
    const gifNorm = await normalizeImageForModel(singleGif, 'image/gif');
    assert.equal(gifNorm.ok, true);
    assert.notEqual(gifNorm.mimeType, 'image/gif');
  }

  const anim = planAnimation({ frames: 24, durationMs: 2400 }, { gifFrames: 6 });
  assert.equal(anim.cols, 3);
  assert.equal(anim.rows, 2);
  assert.equal(anim.sampleFrames, 6);

  const sb = planVideoStoryboard(40, { framesPerSheet: 9, maxSheets: 4 });
  assert.equal(sb.sheetCount, 2);
  assert.equal(sb.frames, 18);
  assert.equal(formatVideoTimestamp(75), '01:15');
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
