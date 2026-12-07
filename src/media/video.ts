import fs from 'node:fs';
import path from 'node:path';
import { cleanupWorkspace, makeTempWorkspace, readNonEmptyFile, resolveFfmpeg, runFfmpeg } from './ffmpeg.ts';
import { sniffImage } from './normalize.ts';

export const VIDEO_DEFAULTS = Object.freeze({
  maxVideoBytes: 50 * 1024 * 1024,
  hardMaxVideoBytes: 100 * 1024 * 1024,
  maxModelBytes: 1024 * 1024,
  defaultShortFrames: 6,
  framesPerSheet: 9,
  defaultMaxSheets: 4,
  hardMaxSheets: 6,
  hardMaxFrames: 54,
  tileBox: 360,
  timeoutMs: 30_000,
});

export interface VideoStoryboardOptions {
  maxVideoBytes?: number;
  maxModelBytes?: number;
  durationSec?: number;
  width?: number;
  height?: number;
  startSec?: number;
  endSec?: number;
  frames?: number;
  framesPerSheet?: number;
  maxSheets?: number;
  tileBox?: number;
  ffmpegPath?: string | null;
  tmpDir?: string | null;
  timeoutMs?: number;
}

export interface RenderedVideoSheet {
  index: number;
  buffer: Buffer;
  mimeType: string;
  width: number | null;
  height: number | null;
  frameCount: number;
  cols: number;
  rows: number;
  timestamps: number[] | null;
  windowStart: number;
  windowEnd: number;
  note: string;
}

export interface VideoStoryboardResult {
  ok: boolean;
  error?: string;
  buffer?: Buffer;
  mimeType?: string;
  width?: number | null;
  height?: number | null;
  durationSec?: number;
  sizeBytes?: number;
  frameCount?: number;
  sheetCount?: number;
  sheets?: RenderedVideoSheet[];
  timestamps?: number[] | null;
  note?: string;
}

const HARD_MAX_MODEL_BYTES = Math.floor(3.0 * 1024 * 1024);
const VIDEO_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,flv';

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

export function formatVideoTimestamp(seconds: number): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Bounded read-only ISO BMFF / MP4 mvhd duration parser. */
export function readMp4DurationSec(filePath: string): number {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 16) return 0;
    const fileSize = stat.size;
    fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.allocUnsafe(16);

    const readBox = (offset: number, limitEnd: number) => {
      if (offset + 8 > limitEnd) return null;
      const n = fs.readSync(fd!, hdr, 0, 16, offset);
      if (n < 8) return null;
      let size = hdr.readUInt32BE(0);
      const type = hdr.toString('ascii', 4, 8);
      let headerSize = 8;
      if (size === 1) {
        if (n < 16) return null;
        const big = hdr.readBigUInt64BE(8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        size = Number(big);
        headerSize = 16;
      } else if (size === 0) {
        size = limitEnd - offset;
      }
      if (!Number.isSafeInteger(size) || size < headerSize || offset + size > limitEnd) return null;
      return { type, size, headerSize, end: offset + size };
    };

    let offset = 0;
    for (let i = 0; i < 128 && offset < fileSize; i++) {
      const box = readBox(offset, fileSize);
      if (!box) break;
      if (box.type === 'moov') {
        let childOff = offset + box.headerSize;
        for (let j = 0; j < 128 && childOff < box.end; j++) {
          const child = readBox(childOff, box.end);
          if (!child) break;
          if (child.type === 'mvhd') {
            const payloadStart = childOff + child.headerSize;
            const len = child.end - payloadStart;
            if (len >= 20) {
              const mvhd = Buffer.allocUnsafe(Math.min(32, len));
              const readBytes = fs.readSync(fd, mvhd, 0, mvhd.length, payloadStart);
              const ver = mvhd[0];
              if (ver === 0 && readBytes >= 20) {
                const ts = mvhd.readUInt32BE(12);
                const dur = mvhd.readUInt32BE(16);
                if (ts > 0 && dur > 0) {
                  const sec = dur / ts;
                  if (Number.isFinite(sec) && sec > 0 && sec <= 86_400) return sec;
                }
              } else if (ver === 1 && readBytes >= 32) {
                const ts = mvhd.readUInt32BE(20);
                const dur = Number(mvhd.readBigUInt64BE(24));
                if (ts > 0 && dur > 0 && Number.isFinite(dur)) {
                  const sec = dur / ts;
                  if (Number.isFinite(sec) && sec > 0 && sec <= 86_400) return sec;
                }
              }
            }
            return 0;
          }
          childOff = child.end;
        }
        return 0;
      }
      offset = box.end;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function gridLayout(frames: number): [number, number] {
  const table: Record<number, [number, number]> = {
    1: [1, 1], 2: [2, 1], 3: [3, 1], 4: [2, 2], 5: [3, 2], 6: [3, 2],
    7: [4, 2], 8: [4, 2], 9: [3, 3], 10: [5, 2], 11: [4, 3], 12: [4, 3],
  };
  return table[frames] ?? [Math.ceil(Math.sqrt(frames)), Math.ceil(frames / Math.ceil(Math.sqrt(frames)))];
}

interface SheetPlan {
  index: number;
  frames: number;
  cols: number;
  rows: number;
  timestamps: number[] | null;
  windowStart: number;
  windowEnd: number;
}

export function planVideoStoryboard(durationSecInput: number, opts: VideoStoryboardOptions = {}) {
  const durationSec = Number.isFinite(durationSecInput) && durationSecInput > 0 ? durationSecInput : 0;
  let windowStart = 0;
  if (opts.startSec !== undefined) {
    const raw = Number(opts.startSec);
    if (!Number.isFinite(raw) || raw < 0) throw new Error('startSec 必须是非负有限数字');
    if (durationSec > 0 && raw >= durationSec) throw new Error('startSec 超出视频时长');
    windowStart = raw;
  }
  let windowEnd = durationSec;
  if (opts.endSec !== undefined) {
    const raw = Number(opts.endSec);
    if (!Number.isFinite(raw) || raw <= 0 || raw <= windowStart) throw new Error('endSec 必须大于 startSec');
    windowEnd = durationSec > 0 ? Math.min(durationSec, raw) : raw;
    if (windowEnd <= windowStart) throw new Error('endSec 必须大于 startSec');
  }

  const framesPerSheet = clampInt(opts.framesPerSheet, 2, 12, VIDEO_DEFAULTS.framesPerSheet);
  const maxSheets = clampInt(opts.maxSheets, 1, VIDEO_DEFAULTS.hardMaxSheets, VIDEO_DEFAULTS.defaultMaxSheets);
  const maxTotalFrames = Math.min(VIDEO_DEFAULTS.hardMaxFrames, framesPerSheet * maxSheets);

  let frames: number;
  let sheetCount: number;
  if (opts.frames !== undefined) {
    frames = clampInt(opts.frames, 1, maxTotalFrames, framesPerSheet);
    sheetCount = windowEnd <= windowStart ? 1 : Math.min(maxSheets, Math.max(1, Math.ceil(frames / framesPerSheet)));
    if (windowEnd <= windowStart) frames = Math.min(frames, framesPerSheet);
  } else if (windowEnd > windowStart) {
    const span = Math.max(0.1, windowEnd - windowStart);
    if (span < 1.5) { sheetCount = 1; frames = Math.min(framesPerSheet, 3); }
    else if (span <= 8) { sheetCount = 1; frames = Math.min(framesPerSheet, VIDEO_DEFAULTS.defaultShortFrames); }
    else if (span <= 20) { sheetCount = 1; frames = framesPerSheet; }
    else if (span <= 45) { sheetCount = Math.min(2, maxSheets); frames = sheetCount * framesPerSheet; }
    else if (span <= 90) { sheetCount = Math.min(3, maxSheets); frames = sheetCount * framesPerSheet; }
    else if (span <= 150) { sheetCount = Math.min(4, maxSheets); frames = sheetCount * framesPerSheet; }
    else { sheetCount = maxSheets; frames = sheetCount * framesPerSheet; }
    frames = Math.min(maxTotalFrames, frames);
  } else {
    sheetCount = 1;
    frames = Math.min(framesPerSheet, VIDEO_DEFAULTS.defaultShortFrames);
  }

  let timestamps: number[] | null = null;
  if (windowEnd > windowStart) {
    const span = windowEnd - windowStart;
    const maxTarget = durationSec > 0.5 ? Math.max(windowStart, durationSec - 0.25) : Math.max(windowStart, windowEnd - 0.05);
    timestamps = Array.from({ length: frames }, (_, i) => {
      const target = windowStart + (span * (i + 0.5)) / frames;
      return Number(Math.min(Math.max(windowStart, target), maxTarget).toFixed(2));
    });
  }

  const sheets: SheetPlan[] = [];
  let cursor = 0;
  const baseCount = Math.floor(frames / sheetCount);
  const extra = frames % sheetCount;
  for (let i = 0; i < sheetCount; i++) {
    const count = baseCount + (i < extra ? 1 : 0);
    const [cols, rows] = gridLayout(count);
    const sliceTs = timestamps ? timestamps.slice(cursor, cursor + count) : null;
    let swStart = windowStart;
    let swEnd = windowEnd;
    if (windowEnd > windowStart && sheetCount > 1) {
      const step = (windowEnd - windowStart) / frames;
      swStart = Number(Math.max(windowStart, windowStart + step * cursor).toFixed(2));
      swEnd = Number(Math.min(windowEnd, windowStart + step * (cursor + count)).toFixed(2));
    }
    sheets.push({ index: i + 1, frames: count, cols, rows, timestamps: sliceTs, windowStart: swStart, windowEnd: swEnd });
    cursor += count;
  }

  return {
    frames,
    sheetCount,
    sheets,
    durationSec,
    windowStart,
    windowEnd,
    timestamps,
    tileBox: clampInt(opts.tileBox, 128, 480, VIDEO_DEFAULTS.tileBox),
  };
}

async function renderSheet(params: {
  filePath: string;
  ffmpeg: string;
  globalArgs: string[];
  inputFlags: string[];
  maxModelBytes: number;
  timeoutMs: number;
  dir: string;
  sheetPlan: SheetPlan;
  tileBox: number;
}): Promise<{ ok: boolean; error?: string; sheet?: Omit<RenderedVideoSheet, 'note'> }> {
  const { filePath, ffmpeg, globalArgs, inputFlags, maxModelBytes, timeoutMs, dir, sheetPlan, tileBox } = params;
  const tiers = [
    { box: tileBox, q: 4 },
    { box: Math.max(200, Math.round(tileBox * 0.78)), q: 6 },
    { box: Math.max(160, Math.round(tileBox * 0.6)), q: 8 },
  ];
  let lastError = '视频抽帧失败';

  for (let attempt = 0; attempt < tiers.length; attempt++) {
    const { box, q } = tiers[attempt];
    const outFile = path.join(dir, `storyboard-${sheetPlan.index}-${attempt}.jpg`);
    let usedFrames = sheetPlan.frames;
    let usedCols = sheetPlan.cols;
    let usedRows = sheetPlan.rows;
    let usedTimestamps = sheetPlan.timestamps;
    let run: { ok: boolean; error: string } | null = null;
    const scaleExpr = `scale='min(${box},iw)':'min(${box},ih)':force_original_aspect_ratio=decrease:flags=lanczos,setsar=1`;

    if (sheetPlan.timestamps?.length) {
      const args = [...globalArgs];
      for (const t of sheetPlan.timestamps) args.push(...inputFlags, '-ss', String(t), '-i', filePath);
      const fc = sheetPlan.timestamps.length === 1
        ? `[0:v]trim=end_frame=1,setpts=PTS-STARTPTS,${scaleExpr}[out]`
        : `${sheetPlan.timestamps.map((_, idx) => `[${idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,${scaleExpr}[v${idx}]`).join(';')};${sheetPlan.timestamps.map((_, idx) => `[v${idx}]`).join('')}concat=n=${sheetPlan.timestamps.length}:v=1:a=0,tile=${sheetPlan.cols}x${sheetPlan.rows}:padding=4:margin=4:color=white[out]`;
      args.push('-filter_complex', fc, '-map', '[out]', '-an', '-sn', '-dn', '-frames:v', '1', '-q:v', String(q), outFile);
      run = await runFfmpeg(ffmpeg, args, timeoutMs);
    }

    if (!run?.ok) {
      if (run?.error) lastError = run.error;
      const span = sheetPlan.windowEnd > sheetPlan.windowStart ? Math.min(90, Math.max(0.5, sheetPlan.windowEnd - sheetPlan.windowStart)) : 12;
      const fps = Number(Math.max(0.05, Math.min(10, sheetPlan.frames / span)).toFixed(4));
      const vf = sheetPlan.frames === 1 ? scaleExpr : `fps=${fps},${scaleExpr},tile=${sheetPlan.cols}x${sheetPlan.rows}:padding=4:margin=4:color=white`;
      const args = [
        ...globalArgs, ...inputFlags,
        ...(sheetPlan.windowStart > 0 ? ['-ss', String(sheetPlan.windowStart)] : []),
        ...(sheetPlan.windowEnd > sheetPlan.windowStart ? ['-t', String(span)] : ['-t', '60']),
        '-i', filePath, '-vf', vf, '-an', '-sn', '-dn', '-frames:v', '1', '-q:v', String(q), outFile,
      ];
      run = await runFfmpeg(ffmpeg, args, timeoutMs);
    }

    if (!run?.ok && sheetPlan.frames > 1) {
      const args = [
        ...globalArgs, ...inputFlags,
        ...(sheetPlan.windowStart > 0 ? ['-ss', String(sheetPlan.windowStart)] : []),
        '-i', filePath, '-vf', scaleExpr, '-an', '-sn', '-dn', '-frames:v', '1', '-q:v', String(q), outFile,
      ];
      run = await runFfmpeg(ffmpeg, args, timeoutMs);
      if (run.ok) {
        usedFrames = 1;
        usedCols = 1;
        usedRows = 1;
        usedTimestamps = [Number(sheetPlan.windowStart.toFixed(2))];
      }
    }

    if (!run?.ok) {
      lastError = run?.error || lastError;
      continue;
    }
    const out = readNonEmptyFile(outFile);
    if (out && out.length <= maxModelBytes) {
      const imgInfo = sniffImage(out);
      return {
        ok: true,
        sheet: {
          index: sheetPlan.index,
          buffer: out,
          mimeType: 'image/jpeg',
          width: imgInfo?.width ?? null,
          height: imgInfo?.height ?? null,
          frameCount: usedFrames,
          cols: usedCols,
          rows: usedRows,
          timestamps: usedTimestamps,
          windowStart: sheetPlan.windowStart,
          windowEnd: sheetPlan.windowEnd,
        },
      };
    }
    lastError = out ? '输出拼图体积超过模型上限' : '视频解码未产出有效画面';
  }
  return { ok: false, error: lastError };
}

export async function extractVideoStoryboard(filePath: string, opts: VideoStoryboardOptions = {}): Promise<VideoStoryboardResult> {
  if (!filePath) return { ok: false, error: '视频文件路径无效' };
  const maxVideoBytes = clampInt(opts.maxVideoBytes, 1024 * 1024, VIDEO_DEFAULTS.hardMaxVideoBytes, VIDEO_DEFAULTS.maxVideoBytes);
  const maxModelBytes = clampInt(opts.maxModelBytes, 64 * 1024, HARD_MAX_MODEL_BYTES, VIDEO_DEFAULTS.maxModelBytes);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, error: '视频文件不存在或无法读取' };
  }
  if (!stat.isFile() || stat.size <= 0) return { ok: false, error: '视频文件为空' };
  if (stat.size > maxVideoBytes) {
    return { ok: false, error: `视频体积 ${(stat.size / 1024 / 1024).toFixed(2)}MB 超过上限 ${(maxVideoBytes / 1024 / 1024).toFixed(0)}MB` };
  }

  const probed = readMp4DurationSec(filePath);
  const metaDuration = probed > 0 ? probed : (Number(opts.durationSec) > 0 ? Number(opts.durationSec) : 0);
  let plan: ReturnType<typeof planVideoStoryboard>;
  try {
    plan = planVideoStoryboard(metaDuration, opts);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '视频片段参数无效' };
  }

  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const globalArgs = ['-v', 'error', '-nostdin', '-y', '-max_alloc', '268435456', '-max_pixels', '16777216', '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1'];
  const inputFlags = ['-protocol_whitelist', 'file', '-format_whitelist', VIDEO_FORMAT_WHITELIST];
  const perSheetTimeoutMs = clampInt(opts.timeoutMs, 3000, 120_000, VIDEO_DEFAULTS.timeoutMs);
  const deadline = Date.now() + Math.min(150_000, perSheetTimeoutMs * Math.max(1, plan.sheets.length));

  const dir = makeTempWorkspace('qqc-video-', opts.tmpDir);
  try {
    const rawSheets: Array<Omit<RenderedVideoSheet, 'note'>> = [];
    let lastError = '视频抽帧失败';
    for (let i = 0; i < plan.sheets.length; i++) {
      const remaining = deadline - Date.now();
      if (i > 0 && remaining < 2000) break;
      const res = await renderSheet({
        filePath, ffmpeg, globalArgs, inputFlags, maxModelBytes,
        timeoutMs: Math.max(3000, Math.min(perSheetTimeoutMs, remaining)),
        dir, sheetPlan: plan.sheets[i], tileBox: plan.tileBox,
      });
      if (!res.ok || !res.sheet) {
        lastError = res.error || lastError;
        if (rawSheets.length > 0) break;
        return { ok: false, error: lastError };
      }
      rawSheets.push(res.sheet);
    }

    const durText = plan.durationSec > 0 ? ` ${Math.round(plan.durationSec)}s` : '';
    const dimText = Number(opts.width) > 0 && Number(opts.height) > 0 ? `，${opts.width}×${opts.height}` : '';
    const header = `视频${durText}${dimText}，${(stat.size / 1024 / 1024).toFixed(2)}MB`;
    const windowText = (opts.startSec != null || opts.endSec != null)
      ? `片段 ${formatVideoTimestamp(plan.windowStart)}–${formatVideoTimestamp(plan.windowEnd || plan.durationSec)}，`
      : '';
    const sheetCount = rawSheets.length;
    const sheets: RenderedVideoSheet[] = rawSheets.map((s, idx) => {
      const tsText = s.timestamps?.length ? `，时间点 ${s.timestamps.map(formatVideoTimestamp).join('/')}` : '';
      const gridText = s.frameCount > 1 ? `${s.frameCount} 帧 ${s.cols}×${s.rows} 网格，行优先 左上→右下` : '1 帧画面';
      const note = sheetCount === 1
        ? `${header}；${windowText}已抽 ${gridText}${tsText}；仅含画面不含音频`
        : `第 ${idx + 1}/${sheetCount} 张（${gridText}${tsText}）`;
      return { ...s, index: idx + 1, note };
    });
    const totalFrames = sheets.reduce((sum, s) => sum + s.frameCount, 0);
    const allTimestamps = sheets.every((s) => Array.isArray(s.timestamps)) ? sheets.flatMap((s) => s.timestamps ?? []) : null;
    const first = sheets[0];
    return {
      ok: true,
      buffer: first.buffer,
      mimeType: first.mimeType,
      width: first.width,
      height: first.height,
      durationSec: plan.durationSec,
      sizeBytes: stat.size,
      frameCount: totalFrames,
      sheetCount,
      sheets,
      timestamps: allTimestamps,
      note: sheetCount === 1 ? first.note : `${header}；${windowText}共抽 ${totalFrames} 帧分 ${sheetCount} 张网格图，每张行优先 左上→右下；仅含画面不含音频`,
    };
  } finally {
    cleanupWorkspace(dir);
  }
}
