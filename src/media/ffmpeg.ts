import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Locate ffmpeg: explicit path takes priority, then FFMPEG_PATH, then PATH. */
export function resolveFfmpeg(opts: { ffmpegPath?: string | null; envVar?: string } = {}): string {
  const candidates = [opts.ffmpegPath, process.env[opts.envVar ?? 'FFMPEG_PATH']].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return 'ffmpeg';
}

export function isFfmpegAvailable(opts: { ffmpegPath?: string | null; timeoutMs?: number } = {}): boolean {
  const result = spawnSync(resolveFfmpeg({ ffmpegPath: opts.ffmpegPath }), ['-version'], {
    windowsHide: true,
    stdio: 'ignore',
    timeout: opts.timeoutMs ?? 3000,
  });
  return !result.error && result.status === 0;
}

export function runFfmpeg(
  ffmpeg: string,
  args: readonly string[],
  timeoutMs = 25_000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; error: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffmpeg, [...args], { windowsHide: true, stdio: 'ignore', signal });
    } catch (error) {
      resolve({ ok: false, error: `ffmpeg 启动失败：${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    let settled = false;
    const settle = (out: { ok: boolean; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      settle({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);
    child.once('error', (error: NodeJS.ErrnoException) =>
      settle({
        ok: false,
        error: error.code === 'ENOENT'
          ? '找不到 ffmpeg（请设置环境变量 FFMPEG_PATH）'
          : `ffmpeg 不可用：${error.message}`,
      }),
    );
    child.once('close', (code) =>
      settle(code === 0 ? { ok: true, error: '' } : { ok: false, error: `ffmpeg 退出码 ${code ?? 'null'}` }),
    );
  });
}

export function makeTempWorkspace(prefix: string, tmpDir?: string | null): string {
  const base = tmpDir ? path.resolve(tmpDir) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

export function cleanupWorkspace(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

export function readNonEmptyFile(file: string): Buffer | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}
