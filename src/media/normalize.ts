import fs from 'node:fs';
import path from 'node:path';
import { cleanupWorkspace, makeTempWorkspace, readNonEmptyFile, resolveFfmpeg, runFfmpeg } from './ffmpeg.ts';

export type ImageFormat = 'gif' | 'png' | 'jpeg' | 'webp';

export interface SniffedImage {
  format: ImageFormat;
  width: number;
  height: number;
  frames: number;
  durationMs: number;
  animated: boolean;
  alpha: boolean;
}

export interface NormalizeImageOptions {
  maxModelBytes?: number;
  maxLongEdge?: number;
  gifFrames?: number;
  gifTile?: number;
  enabled?: boolean;
  ffmpegPath?: string | null;
  tmpDir?: string | null;
  timeoutMs?: number;
}

export interface NormalizeImageResult {
  ok: boolean;
  buffer?: Buffer;
  mimeType?: string;
  note?: string;
  error?: string;
  skipped?: boolean;
}

export const MEDIA_DEFAULTS = Object.freeze({
  maxModelBytes: 1024 * 1024,
  maxLongEdge: 1280,
  gifFrames: 6,
  gifTile: 240,
  timeoutMs: 25_000,
});

const HARD_MAX_MODEL_BYTES = Math.floor(3.0 * 1024 * 1024);

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

function skipGifSubBlocks(buf: Buffer, pos: number): number {
  let p = pos;
  let guard = 0;
  while (p < buf.length) {
    const size = buf[p];
    p += 1;
    if (size === 0) return p;
    p += size;
    if (++guard > 1_000_000) return -1;
  }
  return -1;
}

function parseGif(buf: Buffer): Omit<SniffedImage, 'format' | 'animated'> | null {
  if (buf.length < 13) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10];
  let pos = 13;
  if (packed & 0x80) pos += 3 * (2 << (packed & 0x07));
  let frames = 0;
  let durationCs = 0;
  let alpha = false;
  let delayCs = 0;
  let guard = 0;
  while (pos >= 0 && pos < buf.length && ++guard < 5_000_000) {
    const block = buf[pos++];
    if (block === 0x3b) break;
    if (block === 0x21) {
      if (pos >= buf.length) break;
      const label = buf[pos++];
      if (label === 0xf9 && pos + 4 <= buf.length && buf[pos] >= 4 && pos + 4 < buf.length) {
        if (buf[pos + 1] & 0x01) alpha = true;
        delayCs = buf.readUInt16LE(pos + 2);
      }
      pos = skipGifSubBlocks(buf, pos);
      continue;
    }
    if (block === 0x2c) {
      if (pos + 9 > buf.length) break;
      const descPacked = buf[pos + 8];
      pos += 9;
      if (descPacked & 0x80) pos += 3 * (2 << (descPacked & 0x07));
      pos += 1;
      pos = skipGifSubBlocks(buf, pos);
      frames += 1;
      durationCs += delayCs || 0;
      delayCs = 0;
      continue;
    }
    break;
  }
  return { width, height, frames: Math.max(1, frames), durationMs: durationCs > 0 ? durationCs * 10 : 0, alpha };
}

function parseWebp(buf: Buffer): Omit<SniffedImage, 'format' | 'animated'> | null {
  if (buf.length < 30) return null;
  const fourcc = buf.toString('ascii', 12, 16);
  let width = 0;
  let height = 0;
  if (fourcc === 'VP8X') {
    width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
    height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
  } else if (fourcc === 'VP8L') {
    width = 1 + (((buf[22] & 0x3f) << 8) | buf[21]);
    height = 1 + (((buf[24] & 0x0f) << 10) | (buf[23] << 2) | ((buf[22] & 0xc0) >> 6));
  } else if (fourcc === 'VP8 ') {
    width = buf.readUInt16LE(26) & 0x3fff;
    height = buf.readUInt16LE(28) & 0x3fff;
  } else {
    return null;
  }
  let frames = 0;
  let pos = 12;
  let guard = 0;
  while (pos + 8 <= buf.length && ++guard < 1_000_000) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'ANMF') frames += 1;
    pos += 8 + size + (size & 1);
  }
  const alpha = fourcc === 'VP8X' ? (buf[20] & 0x10) !== 0 : true;
  return { width, height, frames: Math.max(1, frames), durationMs: 0, alpha };
}

function parsePng(buf: Buffer): Omit<SniffedImage, 'format' | 'animated'> | null {
  if (buf.length < 26) return null;
  const colorType = buf[25];
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    frames: 1,
    durationMs: 0,
    alpha: colorType === 4 || colorType === 6,
  };
}

function parseJpeg(buf: Buffer): Omit<SniffedImage, 'format' | 'animated'> | null {
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) { offset += 1; continue; }
    const marker = buf[offset + 1];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5), frames: 1, durationMs: 0, alpha: false };
    }
    offset += 2 + len;
  }
  return null;
}

export function sniffImage(buf: Buffer): SniffedImage | null {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  let format: ImageFormat | null = null;
  let parsed: Omit<SniffedImage, 'format' | 'animated'> | null = null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    format = 'png';
    parsed = parsePng(buf);
  } else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    format = 'jpeg';
    parsed = parseJpeg(buf);
  } else if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
    format = 'gif';
    parsed = parseGif(buf);
  } else if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    format = 'webp';
    parsed = parseWebp(buf);
  }
  if (!format || !parsed || !parsed.width || !parsed.height) return null;
  return {
    format,
    width: parsed.width,
    height: parsed.height,
    frames: Math.max(1, parsed.frames),
    durationMs: parsed.durationMs,
    animated: parsed.frames > 1,
    alpha: parsed.alpha,
  };
}

export function mimeForFormat(format: ImageFormat): string {
  return format === 'jpeg' ? 'image/jpeg' : `image/${format}`;
}

export function planAnimation(info: Pick<SniffedImage, 'frames' | 'durationMs'>, limits: NormalizeImageOptions = {}) {
  const wanted = clampInt(limits.gifFrames, 2, 12, MEDIA_DEFAULTS.gifFrames);
  const frames = Math.max(1, info.frames || 1);
  const sample = Math.min(wanted, frames);
  const layouts: Record<number, [number, number]> = {
    2: [2, 1], 3: [3, 1], 4: [2, 2], 5: [3, 2], 6: [3, 2],
    7: [4, 2], 8: [4, 2], 9: [3, 3], 10: [5, 2], 11: [4, 3], 12: [4, 3],
  };
  const [cols, rows] = layouts[sample] ?? [Math.ceil(Math.sqrt(sample)), Math.ceil(sample / Math.ceil(Math.sqrt(sample)))];
  const durationMs = info.durationMs > 0 ? info.durationMs : frames * 100;
  const seconds = Math.max(0.05, durationMs / 1000);
  const fps = Math.min(30, Math.max(0.05, Number((sample / seconds).toFixed(4))));
  return { cols, rows, fps, sampleFrames: sample, totalFrames: frames, durationMs };
}

export async function normalizeImageForModel(
  buf: Buffer,
  mimeType = '',
  opts: NormalizeImageOptions = {},
): Promise<NormalizeImageResult> {
  const bytes = Buffer.isBuffer(buf) ? buf.length : 0;
  if (!bytes) return { ok: false, error: '图片字节为空' };
  if (opts.enabled === false) return { ok: true, buffer: buf, mimeType: mimeType || 'image/jpeg', note: '' };

  const maxBytes = clampInt(opts.maxModelBytes, 64 * 1024, HARD_MAX_MODEL_BYTES, MEDIA_DEFAULTS.maxModelBytes);
  const maxLongEdge = clampInt(opts.maxLongEdge, 256, 2048, MEDIA_DEFAULTS.maxLongEdge);
  const info = sniffImage(buf);
  if (!info) {
    return bytes > maxBytes
      ? { ok: false, error: `未知图片格式且 ${bytes} 字节超过上限`, skipped: true }
      : { ok: true, buffer: buf, mimeType: mimeType || 'image/jpeg', note: '' };
  }

  const longEdge = Math.max(info.width, info.height);
  if (!info.animated && info.format !== 'gif' && bytes <= maxBytes && longEdge <= maxLongEdge) {
    return { ok: true, buffer: buf, mimeType: mimeForFormat(info.format), note: '' };
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const timeoutMs = opts.timeoutMs ?? MEDIA_DEFAULTS.timeoutMs;
  const dir = makeTempWorkspace('qqc-media-', opts.tmpDir);
  try {
    const inExt = info.format === 'jpeg' ? '.jpg' : `.${info.format}`;
    const inFile = path.join(dir, `in${inExt}`);
    fs.writeFileSync(inFile, buf);

    if (info.animated) {
      const layout = planAnimation(info, opts);
      const tileWidth = clampInt(opts.gifTile, 64, 400, MEDIA_DEFAULTS.gifTile);
      const outFile = path.join(dir, 'strip.jpg');
      const vf = `fps=${layout.fps},scale=${tileWidth}:-1:flags=lanczos,tile=${layout.cols}x${layout.rows}:padding=4:margin=4:color=white`;
      const run = await runFfmpeg(
        ffmpeg,
        ['-v', 'error', '-y', '-i', inFile, '-filter_complex', `[0:v]${vf}[out]`, '-map', '[out]', '-frames:v', '1', '-q:v', '4', outFile],
        timeoutMs,
      );
      const out = run.ok ? readNonEmptyFile(outFile) : null;
      if (out && out.length <= maxBytes) {
        const seconds = (layout.durationMs / 1000).toFixed(1);
        return {
          ok: true,
          buffer: out,
          mimeType: 'image/jpeg',
          note: `动图 ${layout.totalFrames} 帧/${seconds}s，已抽 ${layout.sampleFrames} 帧拼成 ${layout.cols}×${layout.rows} 网格，行优先 左上→右下；原图 ${(bytes / 1024 / 1024).toFixed(2)}MB`,
        };
      }
      if (bytes <= maxBytes) {
        return {
          ok: true,
          buffer: buf,
          mimeType: mimeForFormat(info.format),
          note: `动图 ${layout.totalFrames} 帧（抽帧拼图失败：${run.ok ? '输出仍超限' : run.error}，仅提供原图）`,
        };
      }
      return { ok: false, error: `动图 ${(bytes / 1024 / 1024).toFixed(2)}MB 无法压缩（${run.ok ? '输出仍超限' : run.error}）` };
    }

    const outExt = info.alpha ? '.png' : '.jpg';
    let edge = maxLongEdge;
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const scale = Math.min(1, edge / longEdge);
      const width = Math.max(2, Math.round(info.width * scale) & ~1);
      const height = Math.max(2, Math.round(info.height * scale) & ~1);
      const outFile = path.join(dir, `out-${attempt}${outExt}`);
      const args = ['-v', 'error', '-y', '-i', inFile, '-frames:v', '1', '-vf', `scale=${width}:${height}:flags=lanczos`];
      if (outExt === '.jpg') args.push('-pix_fmt', 'yuvj444p', '-q:v', String(3 + attempt * 3));
      else args.push('-pix_fmt', 'rgba');
      args.push(outFile);
      const run = await runFfmpeg(ffmpeg, args, timeoutMs);
      if (!run.ok) {
        lastError = run.error;
      } else {
        const out = readNonEmptyFile(outFile);
        if (out && out.length <= maxBytes) {
          return {
            ok: true,
            buffer: out,
            mimeType: outExt === '.jpg' ? 'image/jpeg' : 'image/png',
            note: `原图 ${info.width}×${info.height} ${(bytes / 1024).toFixed(0)}KB → ${width}×${height} ${(out.length / 1024).toFixed(0)}KB`,
          };
        }
        lastError = '压缩后仍超限';
      }
      edge = Math.max(320, Math.round(edge * 0.7));
    }
    if (bytes <= maxBytes) {
      return { ok: true, buffer: buf, mimeType: mimeForFormat(info.format), note: `压缩失败（${lastError}），按原图提供` };
    }
    return { ok: false, error: `${(bytes / 1024 / 1024).toFixed(2)}MB 压不到 ${(maxBytes / 1024).toFixed(0)}KB 以内（${lastError}）` };
  } finally {
    cleanupWorkspace(dir);
  }
}
