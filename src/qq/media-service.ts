import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { cachedVoice, readVoice, transcribeVoice, voiceCommand } from './voice.ts';
import { decodeQQVoice } from '../media/voice-audio.ts';
import path from 'node:path';
import { checkKnownSecretLeak } from '../runtime/outbound-guard.ts';
import { prepareImageDetail, type NormalizedCropRect } from '../media/detail.ts';
import { mimeForFormat, normalizeImageForModel, sniffImage } from '../media/normalize.ts';
import { extractVideoStoryboard } from '../media/video.ts';
import type { DecisionGateImage } from '../scheduler/decision-gate.ts';
import type { QQChannel } from './channel.ts';
import { formatForwardResponse, segmentToMediaDescriptor, type MediaDescriptor } from './forward.ts';
import type { MarketStickerStore } from './market-stickers.ts';
import { createMediaReferences, type MediaRefEntry, type MediaReferenceStore } from './media-refs.ts';
import { parseQQKey } from './message-reference.ts';
import { matchesQQSource } from './drawing-origin.ts';
import type { QQSegment, RawQQMessage } from './model-view.ts';
import { NativeMediaBridge } from './native-media.ts';

export interface ReturnedMediaImage {
  index: number;
  kind: MediaDescriptor['kind'];
  imageRef?: string;
  videoRef?: string;
  representation?: string;
  width?: number | null;
  height?: number | null;
  originalWidth?: number | null;
  originalHeight?: number | null;
  originalAvailable?: boolean;
  canFetchOriginal?: boolean;
  mimeType?: string;
  data?: string;
  text?: string;
  duration?: number;
  sizeBytes?: number;
  frameCount?: number;
  sheetCount?: number;
  frameTimestamps?: number[] | null;
  fallbackCover?: boolean;
  sheets?: Array<{ data: string; mimeType: string; text: string }>;
}

const MAX_REMOTE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_IMAGES = 5;

function isFullFrameCrop(crop: NormalizedCropRect | undefined): boolean {
  if (!crop) return false;
  return crop.x === 0 && crop.y === 0 && crop.width === 1 && crop.height === 1;
}

export class QQMediaService {
  private readonly channel: QQChannel;
  private readonly marketStickers: MarketStickerStore;
  private readonly nativeMedia: NativeMediaBridge;
  private readonly imageRefs: MediaReferenceStore;
  private readonly videoRefs: MediaReferenceStore;
  private readonly fetchImpl: typeof fetch;

  private readonly rootDir?: string;

  constructor(opts: { channel: QQChannel; marketStickers: MarketStickerStore; fetchImpl?: typeof fetch; rootDir?: string }) {
    this.rootDir = opts.rootDir;
    this.channel = opts.channel;
    this.marketStickers = opts.marketStickers;
    this.nativeMedia = new NativeMediaBridge(() => this.channel.getMediaHost().getNativeQQ());
    this.imageRefs = createMediaReferences({ prefix: 'qqimg:' });
    this.videoRefs = createMediaReferences({ prefix: 'qqvid:', allowKinds: ['video'] });
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async fetchRemoteBytes(rawUrl: string): Promise<Buffer> {
    const u = new URL(rawUrl);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
      throw new Error('不支持的图片链接协议');
    }
    const res = await this.fetchImpl(u.toString(), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`下载图片失败（HTTP ${res.status}）`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_REMOTE_IMAGE_BYTES) throw new Error('远程图片为空或超过 8MB 上限');
    return buf;
  }

  private async loadRawMessage(key: string, messageId: string | number): Promise<{ raw: RawQQMessage; realId: string }> {
    const host = this.channel.getMediaHost();
    const transport = host.getTransport();
    if (!transport) throw new Error('QQ 通道未启动');
    const { kind, peerId } = parseQQKey(key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const realId = host.resolveRef(key, messageId);
    if (!realId) throw new Error('请提供有效的消息定位（id: 或 seq:）');
    const account = host.getAccount();
    const rows = await transport.getHistory({ kind, peerId, count: 1, anchorId: realId, reverseOrder: true });
    if (host.getAccount() !== account || host.getTransport() !== transport || !host.isAllowed(kind, peerId)) {
      throw Error('读取期间 QQ 账号、连接或权限已变化');
    }
    const matched = rows.find(r => String(r.message_id) === realId && matchesQQSource(r, account, kind, peerId));
    if (!matched) throw new Error(`找不到消息 ${messageId}`);
    return { raw: matched, realId };
  }

  private async resolveImagePreview(
    key: string,
    media: MediaDescriptor,
    context: { messageId?: string; forward?: boolean; forwardId?: string },
    index: number,
    existingImageRef?: string,
  ): Promise<ReturnedMediaImage> {
    const host = this.channel.getMediaHost();
    const account = host.getAccount();
    const imageRef = existingImageRef ?? (this.imageRefs.remember({ account, key, media, context, index }) ?? undefined);

    if (media.kind === 'face') {
      return { index, kind: 'face', text: `QQ 系统表情 #${media.faceId ?? ''}` };
    }

    if (media.kind === 'video') {
      const videoRef = this.videoRefs.remember({ account, key, media, context, index }) ?? undefined;
      const vid = await this.renderVideoItem(key, media, { messageId: context.messageId, forwardId: context.forwardId }, index, videoRef);
      return vid;
    }

    try {
      let buf: Buffer;
      let meta: Record<string, unknown> = {};
      if (media.kind === 'cardCover' && media.url) {
        buf = await this.fetchRemoteBytes(media.url);
        meta = { representation: 'preview', originalAvailable: false, canFetchOriginal: false };
      } else {
        const nativeRes = await this.nativeMedia.getImage({
          file: media.file,
          emojiId: media.emojiId,
          emojiPackageId: media.emojiPackageId,
          key,
          messageId: media.nativeMessageId || context.messageId,
          forwardId: media.nativeForwardId || context.forwardId,
          quality: 'preview',
        });
        if (nativeRes.file) {
          buf = fs.readFileSync(nativeRes.file);
        } else if (nativeRes.url) {
          buf = await this.fetchRemoteBytes(nativeRes.url);
        } else {
          return { index, kind: media.kind, imageRef, text: '未获取到本地缓存图片' };
        }
        meta = {
          representation: nativeRes.representation ?? 'preview',
          originalWidth: nativeRes.originalWidth,
          originalHeight: nativeRes.originalHeight,
          originalAvailable: nativeRes.originalAvailable,
          canFetchOriginal: nativeRes.canFetchOriginal,
        };
      }

      const previewOpts =
        media.kind === 'sticker'
          ? { maxLongEdge: 512, maxModelBytes: 256 * 1024, gifFrames: 4, gifTile: 200 }
          : { maxLongEdge: 896, maxModelBytes: 512 * 1024, gifFrames: 4, gifTile: 200 };
      const norm = await normalizeImageForModel(buf, '', previewOpts);
      if (!norm.ok || !norm.buffer) {
        return { index, kind: media.kind, imageRef, text: norm.error || '图片处理失败' };
      }
      const sniffed = sniffImage(norm.buffer);
      return {
        index,
        kind: media.kind,
        imageRef,
        ...(meta as Partial<ReturnedMediaImage>),
        width: sniffed?.width ?? null,
        height: sniffed?.height ?? null,
        mimeType: norm.mimeType || (sniffed ? mimeForFormat(sniffed.format) : 'image/jpeg'),
        data: norm.buffer.toString('base64'),
        text: [media.summary, norm.note].filter(Boolean).join('；'),
      };
    } catch (err) {
      return { index, kind: media.kind, imageRef, text: err instanceof Error ? err.message : String(err) };
    }
  }

  private async renderVideoItem(
    key: string,
    media: MediaDescriptor,
    locator: { messageId?: string; forwardId?: string },
    index: number,
    videoRef?: string,
    opts: { startSec?: number; endSec?: number; frames?: number } = {},
  ): Promise<ReturnedMediaImage> {
    if (!media.file) return { index, kind: 'video', videoRef, text: '视频缺少 MD5 标识' };
    try {
      const res = await this.nativeMedia.getVideo({
        file: media.file,
        key,
        messageId: media.nativeMessageId || locator.messageId,
        forwardId: media.nativeForwardId || locator.forwardId,
      });
      if (res.file) {
        const sb = await extractVideoStoryboard(res.file, {
          durationSec: res.duration ?? media.duration,
          width: res.width ?? media.width,
          height: res.height ?? media.height,
          startSec: opts.startSec,
          endSec: opts.endSec,
          frames: opts.frames,
        });
        if (sb.ok && sb.sheets?.length) {
          return {
            index,
            kind: 'video',
            videoRef,
            duration: sb.durationSec ?? res.duration ?? media.duration,
            sizeBytes: sb.sizeBytes ?? res.sizeBytes ?? media.size,
            width: sb.width,
            height: sb.height,
            originalWidth: res.width ?? media.width ?? null,
            originalHeight: res.height ?? media.height ?? null,
            frameCount: sb.frameCount,
            sheetCount: sb.sheetCount,
            frameTimestamps: sb.timestamps,
            mimeType: sb.mimeType,
            data: sb.buffer?.toString('base64'),
            text: sb.note,
            sheets: sb.sheets.map((s) => ({ data: s.buffer.toString('base64'), mimeType: s.mimeType, text: s.note })),
          };
        }
        return { index, kind: 'video', videoRef, text: sb.error || '视频抽帧失败' };
      }
      if (res.cover && fs.existsSync(res.cover)) {
        const coverBuf = fs.readFileSync(res.cover);
        const norm = await normalizeImageForModel(coverBuf, '', {});
        if (norm.ok && norm.buffer) {
          return {
            index,
            kind: 'video',
            videoRef,
            duration: res.duration ?? media.duration,
            sizeBytes: res.sizeBytes ?? media.size ?? undefined,
            fallbackCover: true,
            mimeType: norm.mimeType || 'image/jpeg',
            data: norm.buffer.toString('base64'),
            text: res.oversized ? '视频体积超出上限，仅返回视频封面图' : '视频下载超时，仅返回视频封面图',
          };
        }
      }
      return { index, kind: 'video', videoRef, text: res.oversized ? '视频超出读取上限且无封面' : '未能下载该视频' };
    } catch (err) {
      return { index, kind: 'video', videoRef, text: err instanceof Error ? err.message : String(err) };
    }
  }

  async getMessageImages(params: { key: string; messageId: string | number }): Promise<{ key: string; messageId: string; images: ReturnedMediaImage[]; note?: string }> {
    const { key } = parseQQKey(params.key);
    const { raw, realId } = await this.loadRawMessage(key, params.messageId);
    const descriptors: MediaDescriptor[] = [];
    for (const seg of raw.message ?? []) {
      const m = segmentToMediaDescriptor(seg);
      if (m) descriptors.push(m);
      if (descriptors.length >= MAX_MESSAGE_IMAGES) break;
    }
    if (!descriptors.length) return { key, messageId: `id:${realId}`, images: [], note: '该消息不包含图片、表情、卡片封面或视频' };
    const images: ReturnedMediaImage[] = [];
    for (let i = 0; i < descriptors.length; i++) {
      images.push(await this.resolveImagePreview(key, descriptors[i], { messageId: realId }, i + 1));
    }
    return { key, messageId: `id:${realId}`, images };
  }

  private async localImage(file: string) {
    if (!file || /^(?:[\\/]{2}|[a-z]+:\/\/|qqimg:)/i.test(file)) throw Error('请使用本地文件路径，QQ 图片请传 imageRef');
    const handle = await fs.promises.open(path.resolve(file), 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size || stat.size > 50 * 1024 * 1024) throw Error('需要非空且不超过 50 MiB 的图片文件');
      const bytes = await handle.readFile();
      if (bytes.length !== stat.size) throw Error('读取期间文件发生变化');
      return bytes;
    } finally { await handle.close(); }
  }

  private validateImage(bytes: Buffer) {
    const info = sniffImage(bytes);
    if (!info) throw Error('需要有效的 PNG、JPEG、GIF 或 WebP 图片');
    const check = checkKnownSecretLeak(bytes.toString('utf8'), this.channel.getMediaHost().getSecrets());
    if (!check.ok) throw Error(check.reason);
    return info;
  }

  async readArtwork(file: string): Promise<Buffer> {
    const bytes = await this.localImage(file);
    this.validateImage(bytes);
    return bytes;
  }

  async viewLocalImage(file: string) {
    const bytes = await this.readArtwork(file);
    const image = await normalizeImageForModel(bytes, '', {});
    if (!image.ok || !image.buffer) throw Error(image.error || '图片预览失败');
    return { images: [{ kind: 'image', index: 1, data: image.buffer.toString('base64'), mimeType: image.mimeType }] };
  }

  private imageReference(key: string, ref: string, account: string) {
    const entry = this.imageRefs.resolve(ref, { account, key });
    if (!entry || !['image', 'sticker'].includes(entry.media.kind)) throw Error('请重新获取本会话有效的图片引用');
    return entry;
  }

  private async referencedImage(entry: MediaRefEntry, quality: 'original' | 'preview') {
    const result = await this.nativeMedia.getImage({
      key: entry.context.key, file: entry.media.file, emojiId: entry.media.emojiId, emojiPackageId: entry.media.emojiPackageId,
      messageId: entry.media.nativeMessageId || entry.context.messageId,
      forwardId: entry.media.nativeForwardId || entry.context.forwardId,
      quality,
    });
    if (!result.file) throw Error('没有可发送的本地 QQ 图片缓存');
    return { file: result.file, representation: result.representation || quality };
  }

  async drawingReference(key: string, ref: string, account: string): Promise<Buffer> {
    const host = this.channel.getMediaHost();
    const { kind, peerId } = parseQQKey(key);
    const transport = host.getTransport();
    const verify = () => {
      if (!transport || host.getTransport() !== transport || host.getAccount() !== account || !host.isAllowed(kind, peerId)) {
        throw Error('QQ 账号、连接或权限变化，请重新获取参考图');
      }
      const entry = this.imageReference(key, ref, account);
      if (entry.context.messageId && !entry.context.forward && this.channel.isRecalled(key, entry.context.messageId)) {
        throw Error('参考图已撤回');
      }
      return entry;
    };
    const { file } = await this.referencedImage(verify(), 'preview');
    const bytes = await this.localImage(file);
    verify();
    this.validateImage(bytes);
    return bytes;
  }

  async findDrawingReceipt(key: string, account: string, requestMessageId: string, md5: string) {
    const host = this.channel.getMediaHost();
    const { kind, peerId } = parseQQKey(key);
    const transport = host.getTransport();
    const current = () => host.getAccount() === account && host.getTransport() === transport && host.isAllowed(kind, peerId);
    if (!transport || !current()) return;
    // Look at one page without acknowledging unread messages. No match cannot prove non-delivery.
    const rows = await transport.getHistory({ kind, peerId, count: 40, reverseOrder: true });
    if (!current()) return;
    const matches = rows.filter(row => matchesQQSource(row, account, kind, peerId) &&
      String(row.sender_id ?? row.user_id ?? row.sender?.user_id) === account &&
      /^-?[1-9]\d*$/.test(String(row.message_id)) && !this.channel.isRecalled(key, String(row.message_id)) &&
      row.message?.some(s => s.type === 'reply' && 'id:' + s.data?.id === requestMessageId) &&
      row.message.some(s => s.type === 'image' && String(s.data?.file).toLowerCase() === md5));
    if (matches.length === 1) return String(matches[0].message_id);
  }

  async sendImage(params: { key: string; path?: string; imageRef?: string; quality?: string; replyToMessageId?: string | number },
    recordImage?: (md5: string) => void) {
    const host = this.channel.getMediaHost();
    const { key, kind, peerId } = parseQQKey(params.key);
    const transport = host.getTransport();
    const account = host.getAccount();
    if (!transport || !account || !host.isAllowed(kind, peerId)) throw Error('QQ 未连接或目标会话未获允许');
    const reply = host.resolveRef(key, params.replyToMessageId);
    const file = params.path?.trim();
    const ref = params.imageRef?.trim() || (file?.startsWith('qqimg:') ? file : '');
    if (!ref && !file || ref && file && ref !== file) throw Error('请提供 path 或 imageRef 其中一项');
    const quality = params.quality || 'original';
    if (!['original', 'preview'].includes(quality)) throw Error('quality 应为 original 或 preview');
    let bytes: Buffer;
    let representation = 'local';
    if (ref) {
      const entry = this.imageReference(key, ref, account);
      const result = await this.referencedImage(entry, quality === 'preview' ? 'preview' : 'original');
      representation = result.representation;
      bytes = await fs.promises.readFile(result.file);
    } else {
      bytes = await this.localImage(file!);
    }
    const info = this.validateImage(bytes);
    if (host.getAccount() !== account || host.getTransport() !== transport || !host.isAllowed(kind, peerId)) {
      throw Error('账号、连接或权限变化，未发送');
    }
    if (reply && this.channel.isRecalled?.(key, reply)) throw Error('引用目标已撤回');
    const segments: QQSegment[] = [];
    if (reply) segments.push({ type: 'reply', data: { id: reply } });
    segments.push({ type: 'image', data: { file: 'base64://' + bytes.toString('base64'), picSubType: 0, summary: '[图片]' } });
    // NTQQ records the image's MD5. Save it before crossing the transport boundary.
    recordImage?.(createHash('md5').update(bytes).digest('hex'));
    const receipt = await transport.sendMessage({ kind, peerId, segments });
    try { host.recordAiReply(key); }
    catch { throw Error('图片已发送，回执记录失败，请核对历史，勿重发（记录结果未知）'); }
    return { ok: true, key, representation, bytes: bytes.length, mimeType: mimeForFormat(info.format), messageId: receipt.message_id };
  }

  async getImageDetail(params: {
    key: string;
    imageRef: string;
    quality?: 'preview' | 'original';
    crop?: NormalizedCropRect;
  }): Promise<{ key: string; images: ReturnedMediaImage[] }> {
    const host = this.channel.getMediaHost();
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const entry = this.imageRefs.resolve(params.imageRef, { account: host.getAccount(), key });
    if (!entry) throw new Error('imageRef 无效、已过期或不属于当前 QQ 会话');
    const quality = params.quality ?? 'original';
    const effectiveCrop = isFullFrameCrop(params.crop) ? undefined : params.crop;
    if (effectiveCrop && quality !== 'original') throw new Error('crop 仅支持 quality=original');

    if (quality === 'preview') {
      const img = await this.resolveImagePreview(key, entry.media, entry.context, entry.index);
      return { key, images: [img] };
    }

    let rawBuf: Buffer;
    if (entry.media.kind === 'cardCover' && entry.media.url) {
      rawBuf = await this.fetchRemoteBytes(entry.media.url);
    } else {
      const nativeRes = await this.nativeMedia.getImage({
        file: entry.media.file,
        emojiId: entry.media.emojiId,
        emojiPackageId: entry.media.emojiPackageId,
        key,
        messageId: entry.media.nativeMessageId || entry.context.messageId,
        forwardId: entry.media.nativeForwardId || entry.context.forwardId,
        quality: 'original',
      });
      if (!nativeRes.file) throw new Error('未能取得经过校验的原图');
      rawBuf = fs.readFileSync(nativeRes.file);
    }

    const detail = await prepareImageDetail(rawBuf, { crop: effectiveCrop });
    if (!detail.ok || !detail.buffer || !detail.mimeType) throw new Error(detail.error || '原图处理失败');
    return {
      key,
      images: [{
        index: entry.index,
        kind: entry.media.kind,
        imageRef: params.imageRef,
        representation: detail.representation,
        width: detail.width,
        height: detail.height,
        originalWidth: detail.originalWidth,
        originalHeight: detail.originalHeight,
        originalAvailable: true,
        canFetchOriginal: true,
        mimeType: detail.mimeType,
        data: detail.buffer.toString('base64'),
        text: detail.note,
      }],
    };
  }

  voiceStatus() {
    const model = process.env.QQ_VOICE_COMMAND ? '自定义转写器' : 'Paraformer 中文 · SILK';
    try {
      const [program] = voiceCommand(this.rootDir);
      if (!fs.existsSync(program)) throw Error('找不到本机转写程序');
      return { model, ready:true, hint:'按需转写，识别时才加载模型' };
    } catch (error) {
      return { model, ready:false, hint:(error as Error).message };
    }
  }

  private async loadVoice(params: {key:string; messageId:string | number}, account?: string, signal?: AbortSignal) {
    const { key, kind, peerId } = parseQQKey(params.key);
    const host = this.channel.getMediaHost();
    if (!host.isAllowed(kind, peerId)) throw Error('会话不在允许名单内');
    const id = host.resolveRef(key, params.messageId);
    if (!id) throw Error('请指定语音消息 id: 或 seq:');
    const qq = host.getNativeQQ();
    const bridge = qq?.getMediaBridge();
    if (!qq || !bridge?.call) throw Error('QQ 未连接');
    const owner = bridge.account;
    const root = qq.mediaRoot;
    const verify = () => {
      if (signal?.aborted) throw Error('语音读取已取消');
      const current = qq.getMediaBridge();
      if (host.getNativeQQ() !== qq || current.closed || current.call !== bridge.call || current.account !== owner ||
          root !== qq.mediaRoot || (account !== undefined && (!account || account !== owner || host.getAccount() !== account))) {
        throw Error('语音读取期间 QQ 账号或连接已切换');
      }
      if (!host.isAllowed(kind, peerId)) throw Error('语音读取权限已变化');
      if (this.channel.isRecalled?.(key, id)) throw Error('语音已撤回');
      if (host.resolveRef(key, params.messageId) !== id) throw Error('语音消息引用已变化');
    };
    verify();
    let bytes: Buffer | null = null;
    let digest: string | undefined;
    if (bridge.read) {
      const rows = await bridge.read('history', {kind, peer:peerId, anchor:id, count:1, older:true}).catch(() => []) as RawQQMessage[];
      verify();
      const row = rows.find(m => String(m.message_id) === id);
      if (row && !matchesQQSource(row, owner, kind, peerId)) throw Error('语音消息来源不匹配');
      const data = row?.message?.find(s => s.type === 'voice' || s.type === 'record')?.data;
      if (data) {
        if (/^[a-f0-9]{32}$/i.test(String(data.md5))) digest = String(data.md5).toLowerCase();
        bytes = await cachedVoice(root, data);
      }
    }
    if (!bytes) {
      verify();
      const peer = await bridge.resolvePeer(kind,peerId).catch(error => {
        if (account === undefined) throw error;
        throw Error('无法定位语音所属会话');
      });
      verify();
      const item = await bridge.call('local_voice',{peer,messageId:id}).catch(() => {
        throw Error('QQ 原消息没有可用语音，请检查消息或在 QQ 中加载');
      }) as {file?:string; md5?:string};
      verify();
      if (digest && item.md5 && digest !== item.md5.toLowerCase()) throw Error('语音消息校验失败');
      bytes = await readVoice(root, {file:item.file, md5:digest ?? item.md5}).catch(error => {
        if (error?.code) throw Error('无法读取本机语音缓存');
        throw error;
      });
    }
    verify();
    return { key, messageId:'id:' + id, bytes, verify };
  }

  // Keep the verified source private so a rejected upload can use the same bytes for ASR.
  async prepareVoice(params: {key:string; messageId:string | number}, account: string, signal?: AbortSignal) {
    const { key, messageId, bytes, verify } = await this.loadVoice(params, account, signal);
    return {
      key, messageId, verify,
      decode: async () => {
        verify();
        const wav = await decodeQQVoice(this.rootDir ?? process.cwd(), bytes, signal);
        verify();
        return wav;
      },
      transcribe: async () => {
        verify();
        const text = await transcribeVoice(voiceCommand(this.rootDir), bytes, signal);
        verify();
        return text;
      },
    };
  }

  async getMessageWav(params: {key:string; messageId:string | number}, account: string, signal?: AbortSignal) {
    const source = await this.prepareVoice(params,account,signal);
    return { key:source.key, messageId:source.messageId, wav:await source.decode(), verify:source.verify };
  }

  async getMessageAudio({key, messageId}: {key:string; messageId:string | number}) {
    const command = voiceCommand(this.rootDir);
    const { bytes, verify } = await this.loadVoice({key, messageId});
    const transcript = await transcribeVoice(command,bytes);
    verify();
    return {key,messageId,transcript};
  }

  async getMessageVideo(params: {
    key: string;
    messageId?: string | number;
    videoRef?: string;
    startSec?: number;
    endSec?: number;
    frames?: number;
  }): Promise<{ key: string; video: ReturnedMediaImage }> {
    const host = this.channel.getMediaHost();
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);

    let media: MediaDescriptor | undefined;
    let locator: { messageId?: string; forwardId?: string } = {};
    let ref = params.videoRef;

    if (params.videoRef) {
      const entry = this.videoRefs.resolve(params.videoRef, { account: host.getAccount(), key });
      if (!entry) throw new Error('videoRef 无效、已过期或不属于当前 QQ 会话');
      media = entry.media;
      locator = { messageId: entry.context.messageId, forwardId: entry.context.forwardId };
    } else if (params.messageId !== undefined) {
      const { raw, realId } = await this.loadRawMessage(key, params.messageId);
      media = (raw.message ?? []).map(segmentToMediaDescriptor).find((m) => m?.kind === 'video') ?? undefined;
      if (!media) throw new Error(`消息 ${params.messageId} 不包含视频`);
      locator = { messageId: realId };
      ref = this.videoRefs.remember({ account: host.getAccount(), key, media, context: { messageId: realId }, index: 1 }) ?? undefined;
    } else {
      throw new Error('messageId 和 videoRef 至少需要提供一个');
    }

    const video = await this.renderVideoItem(key, media, locator, 1, ref, {
      startSec: params.startSec,
      endSec: params.endSec,
      frames: params.frames,
    });
    return { key, video };
  }

  async getForwardMessage(params: { key: string; id: string }): Promise<{
    key: string;
    id: string;
    total: number;
    truncated: boolean;
    messages: ReturnType<typeof formatForwardResponse>['messages'];
    inlineImages: ReturnedMediaImage[];
  }> {
    const host = this.channel.getMediaHost();
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const raw = await this.nativeMedia.getForwardMessage(key, params.id);
    const formatted = formatForwardResponse(raw);
    const account = host.getAccount();

    const previewTargets: Array<{ media: MediaDescriptor; index: number }> = [];
    for (const msg of formatted.messages) {
      for (let i = 0; i < msg.media.length; i++) {
        const m = msg.media[i];
        const ctx = { messageId: m.nativeMessageId || msg.messageId || undefined, forward: true, forwardId: m.nativeForwardId || params.id };
        if (m.kind === 'video') {
          m.videoRef = this.videoRefs.remember({ account, key, media: m, context: ctx, index: i + 1 }) ?? undefined;
        } else if (m.kind !== 'face') {
          m.imageRef = this.imageRefs.remember({ account, key, media: m, context: ctx, index: i + 1 }) ?? undefined;
          if (previewTargets.length < MAX_MESSAGE_IMAGES) previewTargets.push({ media: m, index: previewTargets.length + 1 });
        }
      }
    }

    const inlineImages: ReturnedMediaImage[] = [];
    for (const t of previewTargets) {
      inlineImages.push(
        await this.resolveImagePreview(
          key,
          t.media,
          { messageId: t.media.nativeMessageId, forward: true, forwardId: t.media.nativeForwardId || params.id },
          t.index,
          t.media.imageRef,
        ),
      );
    }
    return { key, id: params.id, ...formatted, inlineImages };
  }

  async getGroupMembers(params: { key: string; limit?: number }): Promise<Record<string, unknown>> {
    const host = this.channel.getMediaHost();
    const { key, kind, peerId } = parseQQKey(params.key);
    if (kind !== 'group') throw new Error('仅群聊支持查询群成员');
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const transport = host.getTransport();
    if (!transport?.getGroupMemberList) throw new Error('当前 QQ 通道不支持获取群成员');
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 50));
    const list = await transport.getGroupMemberList(peerId);
    return {
      key,
      total: list.length,
      members: list.slice(0, limit).map((m) => ({
        userId: String(m.user_id),
        nickname: m.nickname || '',
        ...(m.card ? { card: m.card } : {}),
        ...(m.role ? { role: m.role } : {}),
      })),
    };
  }

  async getStickerImage(params: { stickerId: string }): Promise<{ sticker: ReturnType<MarketStickerStore['findSticker']>; data: string; mimeType: string; note: string }> {
    const { item, buffer, mimeType } = this.marketStickers.readStickerBytes(params.stickerId);
    const norm = await normalizeImageForModel(buffer, mimeType, {});
    if (!norm.ok || !norm.buffer) throw new Error(norm.error || '商城表情图像处理失败');
    return {
      sticker: item,
      data: norm.buffer.toString('base64'),
      mimeType: norm.mimeType || mimeType,
      note: norm.note || '',
    };
  }

  async sendMarketSticker(params: {
    key: string;
    stickerId: string;
    replyToMessageId?: string | number;
  }): Promise<Record<string, unknown>> {
    const host = this.channel.getMediaHost();
    const transport = host.getTransport();
    if (!transport) throw new Error('QQ 通道未启动');
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!host.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);

    const { item, buffer } = this.marketStickers.readStickerBytes(params.stickerId);
    const prefixSegs: QQSegment[] = [];
    const replyId = host.resolveRef(key, params.replyToMessageId);
    if (replyId) prefixSegs.push({ type: 'reply', data: { id: replyId } });

    // Try native QQ marketFace first; fallback seamlessly to cached image bytes if local pack resource missing.
    let format = 'marketFace';
    let receipt = await transport.sendMessage({
      kind,
      peerId,
      segments: [
        ...prefixSegs,
        { type: 'mface', data: { emoji_package_id: item.packId, emoji_id: item.faceId, summary: item.name || item.desc } },
      ],
    });
    if (receipt?.marketResourceMissing) {
      format = 'imageFallback';
      receipt = await transport.sendMessage({
        kind,
        peerId,
        segments: [
          ...prefixSegs,
          { type: 'image', data: { file: `base64://${buffer.toString('base64')}`, summary: `[${item.name || '表情'}]` } },
        ],
      });
    }
    host.recordAiReply(key);
    return { ok: true, key, stickerId: item.id, format, ...(receipt?.message_id ? { messageId: String(receipt.message_id) } : {}) };
  }

  /** Fetch up to 2 small thumbnails for multimodal DecisionGate without ever downloading videos or stalling the gate. */
  async fetchGateImages(key: string, messageIds: readonly string[], maxImages = 2, budgetMs = 3_500): Promise<DecisionGateImage[]> {
    const out: DecisionGateImage[] = [];
    const deadline = Date.now() + Math.max(500, budgetMs);
    const { key: normalizedKey } = parseQQKey(key);
    for (const rawId of [...messageIds].reverse()) {
      if (out.length >= maxImages || Date.now() >= deadline) break;
      const cleanId = rawId.replace(/^id:/, '');
      if (!cleanId) continue;
      try {
        const { raw, realId } = await this.loadRawMessage(normalizedKey, `id:${cleanId}`);
        const visuals = (raw.message ?? [])
          .map(segmentToMediaDescriptor)
          .filter((m): m is MediaDescriptor => Boolean(m && (m.kind === 'image' || m.kind === 'sticker')));
        for (let i = 0; i < visuals.length && out.length < maxImages; i++) {
          const remaining = deadline - Date.now();
          if (remaining <= 150) break;
          const img = await Promise.race([
            this.resolveImagePreview(normalizedKey, visuals[i], { messageId: realId }, i + 1),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining).unref()),
          ]);
          if (!img?.data || !img.mimeType) continue;
          const norm = await normalizeImageForModel(Buffer.from(img.data, 'base64'), img.mimeType, {
            maxLongEdge: 512,
            maxModelBytes: 256 * 1024,
            timeoutMs: Math.min(3_000, Math.max(500, deadline - Date.now())),
          });
          if (norm.ok && norm.buffer) {
            out.push({ mimeType: norm.mimeType || img.mimeType, base64: norm.buffer.toString('base64') });
          }
        }
      } catch {}
    }
    return out;
  }
}
