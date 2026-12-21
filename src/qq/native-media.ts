import type { NativeQQ, QQChatKind } from './native-qq.ts';

export interface NativeImageResult {
  file: string | null;
  url?: string;
  representation?: 'preview' | 'original';
  width?: number | null;
  height?: number | null;
  originalWidth?: number | null;
  originalHeight?: number | null;
  originalAvailable?: boolean;
  originalUnavailableReason?: string | null;
  canFetchOriginal?: boolean;
}

export interface NativeVideoResult {
  file: string | null;
  cover: string | null;
  sizeBytes?: number | null;
  duration?: number;
  width?: number;
  height?: number;
  oversized: boolean;
  downloadTimedOut?: boolean;
}

function checkImageQuality(value: unknown): 'preview' | 'original' | undefined {
  if (value !== undefined && value !== 'preview' && value !== 'original') {
    throw new Error('图片 quality 必须是 preview 或 original');
  }
  return value;
}

function checkImageMaxBytes(value: unknown, quality: 'preview' | 'original' | undefined): number | undefined {
  const max = (quality === undefined ? 20 : 32) * 1024 * 1024;
  if (value === undefined) return quality === undefined ? undefined : (quality === 'original' ? 32 : 8) * 1024 * 1024;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`图片 maxBytes 必须是 1 至 ${max} 之间的整数`);
  }
  return value;
}

function checkVideoMaxBytes(value: unknown): number {
  const max = 100 * 1024 * 1024;
  if (value === undefined) return 50 * 1024 * 1024;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`视频 maxBytes 必须是 1 至 ${max} 之间的整数`);
  }
  return value;
}

function dim(n: unknown): number | null {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 0xffffffff ? n : null;
}

export class NativeMediaBridge {
  private readonly getNative: () => NativeQQ | null;
  private imageInFlight = new Map<string, Promise<NativeImageResult>>();
  private videoInFlight = new Map<string, Promise<NativeVideoResult>>();
  private forwardInFlight = new Map<string, Promise<unknown>>();

  constructor(getNative: () => NativeQQ | null) {
    this.getNative = getNative;
  }

  private requireBridge() {
    const qq = this.getNative();
    if (!qq) throw new Error('QQ 原生通道未启动');
    const b = qq.getMediaBridge();
    if (!b.call) throw new Error('QQ 独立通道未连接');
    return { qq, ...b, call: b.call };
  }

  async getImage(params: {
    file?: string;
    emojiId?: string;
    emojiPackageId?: string;
    key?: string;
    messageId?: string;
    forwardId?: string;
    quality?: 'preview' | 'original';
    maxBytes?: number;
  }): Promise<NativeImageResult> {
    const quality = checkImageQuality(params.quality);
    const maxBytes = checkImageMaxBytes(params.maxBytes, quality);
    const dedupKey = JSON.stringify([params.file, params.emojiId, params.emojiPackageId, params.key, params.messageId, params.forwardId, quality, maxBytes]);
    const existing = this.imageInFlight.get(dedupKey);
    if (existing) return existing;

    const promise = this.doGetImage({ ...params, quality, maxBytes }).finally(() => {
      if (this.imageInFlight.get(dedupKey) === promise) this.imageInFlight.delete(dedupKey);
    });
    this.imageInFlight.set(dedupKey, promise);
    return promise;
  }

  private async doGetImage(p: {
    file?: string;
    emojiId?: string;
    emojiPackageId?: string;
    key?: string;
    messageId?: string;
    forwardId?: string;
    quality?: 'preview' | 'original';
    maxBytes?: number;
  }): Promise<NativeImageResult> {
    const b = this.requireBridge();
    if (!b.read) throw new Error('QQ 媒体只读库尚未连接');
    const { read, call, account } = b;
    const ensureSame = () => {
      const cur = b.qq.getMediaBridge();
      if (cur.closed || cur.read !== read || cur.call !== call || cur.account !== account) {
        throw new Error('QQ 图片读取期间连接或账号已切换，请重试');
      }
    };

    const md5 = String(p.file ?? '').toLowerCase();
    const emojiId = String(p.emojiId ?? '').toLowerCase();
    const packageId = String(p.emojiPackageId ?? '');
    const hasMd5 = /^[a-f0-9]{32}$/.test(md5);
    const marketFace = /^[a-f0-9]{16,64}$/.test(emojiId) && /^[1-9]\d{0,18}$/.test(packageId);
    if (!hasMd5 && !marketFace) {
      if (p.quality) throw new Error('QQ 图片标识无效');
      return { file: null };
    }
    if (p.quality === 'original' && !hasMd5) throw new Error('QQ 商城表情暂不支持读取原图');

    const key = String(p.key ?? '').trim();
    const messageId = String(p.messageId ?? '').trim();
    const source = /^(group|private):([1-9]\d{0,18})$/.exec(key);
    const hasLocator = Boolean(source && /^-?[1-9]\d{0,19}$/.test(messageId));
    const sizeLimit = { ...(p.maxBytes !== undefined ? { maxBytes: p.maxBytes } : {}), ...(p.quality ? { quality: p.quality } : {}) };

    const mapResult = (raw: unknown, verifiedPreview = false): NativeImageResult => {
      if (p.quality === undefined && !verifiedPreview) {
        return { file: typeof raw === 'string' ? raw : ((raw as Record<string, unknown> | null)?.file as string | null) ?? null };
      }
      const v = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
      if (!v || (v.representation !== 'preview' && v.representation !== 'original') || typeof v.originalAvailable !== 'boolean') {
        throw new Error('QQ 媒体读取器未返回有效画质信息');
      }
      if (p.quality === 'original' && v.file && (v.representation !== 'original' || !v.originalAvailable)) {
        throw new Error('QQ 尚未取得经过校验的原图，未使用预览代替');
      }
      const reason = typeof v.originalUnavailableReason === 'string' ? v.originalUnavailableReason : null;
      if (p.quality === undefined) return { file: (v.file as string | null) || null };
      return {
        file: (v.file as string | null) || null,
        representation: v.representation,
        width: dim(v.width),
        height: dim(v.height),
        originalWidth: dim(v.originalWidth),
        originalHeight: dim(v.originalHeight),
        originalAvailable: v.originalAvailable,
        originalUnavailableReason: reason,
        canFetchOriginal: hasMd5 && reason !== 'source_too_large' && reason !== 'unsupported' && (v.originalAvailable || hasLocator),
      };
    };

    let forwardPeer: { chatType: number; peerUid: string } | undefined;
    if (p.forwardId) {
      if (!source) throw new Error('QQ 转发图片来源无效');
      forwardPeer = await b.resolvePeer(source[1] as QQChatKind, source[2]);
      ensureSame();
      await call('check_forward_image', {
        peer: forwardPeer, forwardId: p.forwardId, messageId, md5: hasMd5 ? md5 : '', emojiId, emojiPackageId: packageId,
      });
      ensureSame();
    }

    const mediaQuery = { ...(hasMd5 ? { type: 'image', md5 } : { type: 'marketFace', emojiId, packageId }), ...sizeLimit };
    let result = mapResult(await read('media', mediaQuery));
    ensureSame();
    if (!result.file && hasMd5 && marketFace && p.quality !== 'original') {
      result = mapResult(await read('media', { type: 'marketFace', emojiId, packageId, ...sizeLimit }));
      ensureSame();
    }
    if (result.file) return result;
    if (!hasMd5) {
      return marketFace
        ? { ...result, url: `https://gxh.vip.qq.com/club/item/parcel/item/${emojiId.slice(0, 2)}/${emojiId}/raw300.gif` }
        : result;
    }
    if (!hasLocator || !source) return result;

    const peer = forwardPeer ?? (await b.resolvePeer(source[1] as QQChatKind, source[2]));
    ensureSame();
    const fetched = (await call('fetch_message_image', {
      peer, messageId, md5, ...(p.forwardId ? { forwardId: p.forwardId } : {}), ...(p.quality ? { quality: p.quality } : {}),
    }, 30_000)) as Record<string, unknown> | null;
    ensureSame();

    const previewPath = p.quality !== 'original' && typeof fetched?.verifiedPreviewPath === 'string' ? fetched.verifiedPreviewPath : undefined;
    const sourcePreview = p.quality !== 'original' ? fetched?.verifiedSourcePreview : undefined;
    const verifiedPreview = Boolean(previewPath || sourcePreview);
    const retryQuery = verifiedPreview
      ? { ...mediaQuery, quality: 'preview', maxBytes: p.maxBytes ?? 20 * 1024 * 1024, ...(previewPath ? { verifiedPreviewPath: previewPath } : {}), ...(sourcePreview ? { verifiedSourcePreview: sourcePreview } : {}) }
      : mediaQuery;

    const deadline = Date.now() + 12_000;
    do {
      ensureSame();
      result = mapResult(await read('media', retryQuery), verifiedPreview);
      if (result.file) return result;
      await new Promise((r) => setTimeout(r, 250));
    } while (Date.now() < deadline);

    throw new Error(p.quality === 'original' ? 'QQ 原图缓存超时，未用预览代替。如可接受预览，可用原 imageRef 和 quality=preview，不传 crop' : 'QQ 未能在规定时间内完成图片缓存');
  }

  async getVideo(params: {
    file: string;
    key?: string;
    messageId?: string;
    forwardId?: string;
    maxBytes?: number;
  }): Promise<NativeVideoResult> {
    const maxBytes = checkVideoMaxBytes(params.maxBytes);
    const dedupKey = JSON.stringify([params.file.toLowerCase(), params.key, params.messageId, params.forwardId, maxBytes]);
    const existing = this.videoInFlight.get(dedupKey);
    if (existing) return existing;

    const promise = this.doGetVideo({ ...params, maxBytes }).finally(() => {
      if (this.videoInFlight.get(dedupKey) === promise) this.videoInFlight.delete(dedupKey);
    });
    this.videoInFlight.set(dedupKey, promise);
    return promise;
  }

  private async doGetVideo(p: {
    file: string;
    key?: string;
    messageId?: string;
    forwardId?: string;
    maxBytes: number;
  }): Promise<NativeVideoResult> {
    const b = this.requireBridge();
    if (!b.read) throw new Error('QQ 媒体只读库尚未连接');
    const { read, call, account } = b;
    const ensureSame = () => {
      const cur = b.qq.getMediaBridge();
      if (cur.closed || cur.read !== read || cur.call !== call || cur.account !== account) {
        throw new Error('QQ 视频读取期间连接已切换，请重试');
      }
    };
    const md5 = String(p.file ?? '').toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(md5)) throw new Error('QQ 视频标识无效');
    const source = /^(group|private):([1-9]\d{0,18})$/.exec(String(p.key ?? '').trim());
    const messageId = String(p.messageId ?? '').trim();
    const hasLocator = Boolean(source && /^-?[1-9]\d{0,19}$/.test(messageId));

    let forwardPeer: { chatType: number; peerUid: string } | undefined;
    if (p.forwardId) {
      if (!source) throw new Error('QQ 转发视频来源无效');
      forwardPeer = await b.resolvePeer(source[1] as QQChatKind, source[2]);
      ensureSame();
      await call('check_forward_video', { peer: forwardPeer, forwardId: p.forwardId, messageId, md5 });
      ensureSame();
    }

    const cached0 = (await read('media', { type: 'video', md5, maxBytes: p.maxBytes })) as Record<string, unknown> | null;
    ensureSame();
    if (cached0?.file || cached0?.oversized) {
      return {
        file: (cached0.file as string | null) || null,
        cover: (cached0.cover as string | null) || null,
        sizeBytes: (cached0.sizeBytes as number | null) ?? null,
        oversized: cached0.oversized === true,
      };
    }
    if (!hasLocator || !source) {
      return { file: null, cover: (cached0?.cover as string | null) || null, sizeBytes: (cached0?.sizeBytes as number | null) ?? null, oversized: false };
    }

    const peer = forwardPeer ?? (await b.resolvePeer(source[1] as QQChatKind, source[2]));
    ensureSame();
    const fetched = (await call('fetch_message_video', {
      peer, messageId, md5, maxBytes: p.maxBytes, ...(p.forwardId ? { forwardId: p.forwardId } : {}),
    }, 40_000)) as Record<string, unknown> | null;
    ensureSame();

    const meta = {
      ...(typeof fetched?.duration === 'number' ? { duration: fetched.duration } : {}),
      ...(typeof fetched?.width === 'number' ? { width: fetched.width } : {}),
      ...(typeof fetched?.height === 'number' ? { height: fetched.height } : {}),
      ...(typeof fetched?.sizeBytes === 'number' ? { sizeBytes: fetched.sizeBytes } : {}),
    };
    const query = {
      type: 'video',
      md5,
      maxBytes: p.maxBytes,
      ...(typeof fetched?.verifiedVideoPath === 'string' ? { verifiedVideoPath: fetched.verifiedVideoPath } : {}),
      ...(typeof fetched?.verifiedCoverPath === 'string' ? { verifiedCoverPath: fetched.verifiedCoverPath } : {}),
    };
    if (fetched?.oversized) {
      const coverOnly = typeof fetched.verifiedCoverPath === 'string'
        ? ((await read('media', query).catch(() => null)) as Record<string, unknown> | null)
        : null;
      return { file: null, cover: (coverOnly?.cover as string | null) || (cached0?.cover as string | null) || null, oversized: true, ...meta };
    }

    let last = cached0;
    const deadline = Date.now() + 15_000;
    do {
      ensureSame();
      const c = (await read('media', query)) as Record<string, unknown> | null;
      last = c;
      if (c?.file) {
        return {
          file: String(c.file),
          cover: (c.cover as string | null) || null,
          oversized: false,
          ...meta,
          ...(typeof c.sizeBytes === 'number' ? { sizeBytes: c.sizeBytes } : {}),
        };
      }
      if (c?.oversized) {
        return { file: null, cover: (c.cover as string | null) || (cached0?.cover as string | null) || null, oversized: true, ...meta };
      }
      await new Promise((r) => setTimeout(r, 300));
    } while (Date.now() < deadline);

    if (last?.cover) {
      return { file: null, cover: String(last.cover), oversized: false, downloadTimedOut: true, ...meta };
    }
    throw new Error('QQ 未能在规定时间内完成视频缓存');
  }

  async getForwardMessage(key: string, id: string): Promise<unknown> {
    const source = /^(group|private):([1-9]\d{0,18})$/.exec(String(key ?? ''));
    if (!source || !/^native:-?[1-9]\d{0,19}(?::-?[1-9]\d{0,19})?$/.test(String(id ?? ''))) {
      throw new Error('QQ 转发定位无效，请使用当前来源消息中的 forwardIds');
    }
    const dedupKey = `${key}|${id}`;
    const existing = this.forwardInFlight.get(dedupKey);
    if (existing) return existing;

    const promise = (async () => {
      const b = this.requireBridge();
      const peer = await b.resolvePeer(source[1] as QQChatKind, source[2]);
      return b.call('get_forward_msg', { peer, id }, 60_000);
    })().finally(() => {
      if (this.forwardInFlight.get(dedupKey) === promise) this.forwardInFlight.delete(dedupKey);
    });
    this.forwardInFlight.set(dedupKey, promise);
    return promise;
  }
}
