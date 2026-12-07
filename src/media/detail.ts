import fs from 'node:fs';
import path from 'node:path';
import { cleanupWorkspace, makeTempWorkspace, resolveFfmpeg, runFfmpeg } from './ffmpeg.ts';
import { mimeForFormat, sniffImage, type SniffedImage } from './normalize.ts';

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PrepareImageDetailResult {
  ok: boolean;
  buffer: Buffer | null;
  mimeType: string | null;
  representation: 'original' | 'reencoded' | 'crop';
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  note: string;
  error: string;
}

const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_MODEL_BYTES = 3 * 1024 * 1024;
const MAX_PIXELS = 64_000_000;
const MAX_EDGE = 32768;

function tiffOrientation(bytes: Buffer): number {
  let b = bytes;
  if (b.subarray(0, 6).equals(Buffer.from('Exif\0\0'))) b = b.subarray(6);
  if (b.length < 8) return 1;
  const little = b.toString('ascii', 0, 2) === 'II';
  if (!little && b.toString('ascii', 0, 2) !== 'MM') return 1;
  const u16 = (p: number) => (little ? b.readUInt16LE(p) : b.readUInt16BE(p));
  const u32 = (p: number) => (little ? b.readUInt32LE(p) : b.readUInt32BE(p));
  if (u16(2) !== 42) return 1;
  const ifd = u32(4);
  if (ifd < 8 || ifd + 2 > b.length) return 1;
  const count = Math.min(u16(ifd), 1024);
  for (let i = 0; i < count; i++) {
    const p = ifd + 2 + 12 * i;
    if (p + 12 > b.length) break;
    if (u16(p) === 0x112 && u16(p + 2) === 3 && u32(p + 4) === 1) {
      const val = u16(p + 8);
      return val >= 1 && val <= 8 ? val : 1;
    }
  }
  return 1;
}

function inspectMetadata(buffer: Buffer, info: SniffedImage): { orientation: number; animated: boolean; alpha: boolean } {
  let orientation = 1;
  let animated = info.animated;
  let alpha = info.alpha;
  if (info.format === 'jpeg') {
    for (let p = 2; p + 4 <= buffer.length;) {
      if (buffer[p] !== 0xff) break;
      const marker = buffer[p + 1];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xff) { p++; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { p += 2; continue; }
      const size = buffer.readUInt16BE(p + 2);
      if (size < 2 || p + 2 + size > buffer.length) break;
      if (marker === 0xe1 && buffer.toString('ascii', p + 4, p + 10) === 'Exif\0\0') {
        orientation = tiffOrientation(buffer.subarray(p + 4, p + 2 + size));
      }
      p += 2 + size;
    }
  } else if (info.format === 'png') {
    for (let p = 8; p + 12 <= buffer.length;) {
      const size = buffer.readUInt32BE(p);
      const end = p + 12 + size;
      if (end > buffer.length) break;
      const tag = buffer.toString('ascii', p + 4, p + 8);
      if (tag === 'eXIf') orientation = tiffOrientation(buffer.subarray(p + 8, p + 8 + size));
      if (tag === 'acTL') animated = true;
      if (tag === 'tRNS') alpha = true;
      p = end;
      if (tag === 'IEND') break;
    }
  } else if (info.format === 'webp') {
    for (let p = 12; p + 8 <= buffer.length;) {
      const size = buffer.readUInt32LE(p + 4);
      const end = p + 8 + size;
      if (end > buffer.length) break;
      const tag = buffer.toString('ascii', p, p + 4);
      if (tag === 'EXIF') orientation = tiffOrientation(buffer.subarray(p + 8, end));
      if (tag === 'ANIM' || tag === 'ANMF' || (tag === 'VP8X' && size >= 1 && (buffer[p + 8] & 2))) animated = true;
      p = end + (size & 1);
    }
  }
  return { orientation, animated, alpha };
}

function checkedCrop(crop: NormalizedCropRect | null | undefined, width: number, height: number) {
  if (crop == null) return null;
  const { x, y, width: w, height: h } = crop;
  if (
    ![x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n)) ||
    x < 0 || y < 0 || w <= 0 || h <= 0 || x > 1 || y > 1 || w > 1 || h > 1 || x + w > 1 || y + h > 1
  ) {
    throw new Error('crop 坐标须为 0..1 的有限数字，宽高须大于 0，整个区域必须位于图片内');
  }
  const left = Math.floor(x * width);
  const top = Math.floor(y * height);
  return { x: left, y: top, width: Math.max(1, Math.ceil((x + w) * width) - left), height: Math.max(1, Math.ceil((y + h) * height) - top) };
}

function orientationFilters(orientation: number): string[] {
  const map: Record<number, string[]> = {
    2: ['hflip'], 3: ['hflip', 'vflip'], 4: ['vflip'],
    5: ['transpose=clock', 'hflip'], 6: ['transpose=clock'],
    7: ['transpose=clock', 'vflip'], 8: ['transpose=cclock'],
  };
  return map[orientation] ? [...map[orientation]] : [];
}

/**
 * Prepare a full-resolution still or crop in upright coordinates without implicit downscaling.
 */
export async function prepareImageDetail(
  buffer: Buffer,
  opts: { crop?: NormalizedCropRect | null; maxModelBytes?: number; ffmpegPath?: string | null; tmpDir?: string | null; timeoutMs?: number } = {},
): Promise<PrepareImageDetailResult> {
  let width = 0;
  let height = 0;
  let originalWidth = 0;
  let originalHeight = 0;
  const representation: 'reencoded' | 'crop' = opts.crop == null ? 'reencoded' : 'crop';
  const fail = (error: string): PrepareImageDetailResult => ({
    ok: false, buffer: null, mimeType: null, representation, width, height, originalWidth, originalHeight, note: '', error,
  });

  if (!Buffer.isBuffer(buffer) || !buffer.length) return fail('图片字节为空');
  if (buffer.length > MAX_SOURCE_BYTES) return fail('原图超过 32MiB 源文件上限');
  const budget = Math.min(MAX_MODEL_BYTES, Math.max(64 * 1024, Math.floor(opts.maxModelBytes ?? MAX_MODEL_BYTES)));
  const duration = Math.min(60_000, Math.max(1000, Math.floor(opts.timeoutMs ?? 25_000)));

  let info: SniffedImage | null;
  let metadata: { orientation: number; animated: boolean; alpha: boolean };
  let region: { x: number; y: number; width: number; height: number } | null;
  try {
    info = sniffImage(buffer);
    if (!info) return fail('无法识别支持的原图格式（JPEG、PNG、GIF 或 WebP）');
    if (info.width > MAX_EDGE || info.height > MAX_EDGE || info.width * info.height > MAX_PIXELS) {
      return fail('原图超过 6400 万像素或单边 32768 像素解码上限');
    }
    metadata = inspectMetadata(buffer, info);
    const swap = metadata.orientation >= 5;
    originalWidth = swap ? info.height : info.width;
    originalHeight = swap ? info.width : info.height;
    width = originalWidth;
    height = originalHeight;
    region = checkedCrop(opts.crop, originalWidth, originalHeight);
    if (region) {
      width = region.width;
      height = region.height;
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : '原图元数据无效');
  }

  if (!region && !metadata.animated && metadata.orientation === 1 && buffer.length <= budget && info.format !== 'gif') {
    return {
      ok: true,
      buffer,
      mimeType: mimeForFormat(info.format),
      representation: 'original',
      width,
      height,
      originalWidth,
      originalHeight,
      note: `原图 ${width}×${height}，保留原始字节与分辨率`,
      error: '',
    };
  }

  const started = Date.now();
  const filters = orientationFilters(metadata.orientation);
  if (region) filters.push(`crop=${width}:${height}:${region.x}:${region.y}:exact=1`);
  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const workspace = makeTempWorkspace('qqc-detail-', opts.tmpDir);
  try {
    const input = path.join(workspace, `input.${info.format === 'jpeg' ? 'jpg' : info.format}`);
    fs.writeFileSync(input, buffer, { mode: 0o600 });
    const jpegAttempts = [2, 4, 6, 8].map((quality) => ({ ext: 'jpg' as const, quality, flatten: metadata.alpha }));
    const attempts = metadata.alpha ? [{ ext: 'png' as const, quality: 0, flatten: false }, ...jpegAttempts] : jpegAttempts;

    for (const [index, attempt] of attempts.entries()) {
      const remaining = duration - (Date.now() - started);
      if (remaining <= 0) return fail('原图处理超时，请缩小 crop 区域后重试');
      const output = path.join(workspace, `output-${index}.${attempt.ext}`);
      const args = [
        '-v', 'error', '-nostdin', '-y', '-max_alloc', '268435456', '-max_pixels', String(MAX_PIXELS),
        '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
        '-protocol_whitelist', 'file,pipe', '-noautorotate', '-i', input,
        '-map_metadata', '-1', '-an', '-sn', '-dn', '-frames:v', '1', '-threads', '1',
      ];
      if (attempt.flatten) {
        const fg = [...filters, 'format=rgba'].join(',');
        args.push(
          '-filter_complex',
          `[0:v]${fg}[fg];color=c=white:s=${width}x${height}:r=1,format=rgba[bg];[bg][fg]overlay=shortest=1:format=auto[out]`,
          '-map', '[out]',
        );
      } else {
        args.push('-map', '0:v:0');
        if (filters.length) args.push('-vf', filters.join(','));
      }
      if (attempt.ext === 'png') args.push('-c:v', 'png', '-compression_level', '9', '-pix_fmt', 'rgba');
      else args.push('-c:v', 'mjpeg', '-q:v', String(attempt.quality), '-pix_fmt', 'yuvj444p');
      args.push('-fs', String(budget + 1), output);

      const res = await runFfmpeg(ffmpeg, args, remaining);
      if (!res.ok) return fail(metadata.animated ? `${res.error}；动态图未提供完整动画` : res.error);
      const size = fs.existsSync(output) ? fs.statSync(output).size : 0;
      if (size > 0 && size <= budget) {
        const out = fs.readFileSync(output);
        const actual = sniffImage(out);
        if (!actual || actual.width !== width || actual.height !== height) {
          return fail('编码输出尺寸不符合原图或裁剪尺寸');
        }
        const notes = [
          region ? `原图 ${originalWidth}×${originalHeight}，局部裁剪 ${width}×${height}，未缩放` : `原图 ${originalWidth}×${originalHeight}，保持分辨率重编码`,
        ];
        if (metadata.orientation !== 1) notes.push('已统一 EXIF 方向');
        if (attempt.ext === 'jpg') notes.push('JPEG 重编码');
        if (attempt.flatten) notes.push('透明背景已合成白色');
        if (metadata.animated) notes.push('动态图仅提供首帧');
        return {
          ok: true,
          buffer: out,
          mimeType: attempt.ext === 'png' ? 'image/png' : 'image/jpeg',
          representation,
          width,
          height,
          originalWidth,
          originalHeight,
          note: notes.join('；'),
          error: '',
        };
      }
      try { fs.unlinkSync(output); } catch {}
    }
    return fail(`保持分辨率重编码后仍超过 ${(budget / 1024 / 1024).toFixed(2)}MiB 上限，请用 crop 读取更小区域`);
  } catch {
    return fail('原图处理失败，请检查 ffmpeg 或缩小 crop 区域');
  } finally {
    cleanupWorkspace(workspace);
  }
}
