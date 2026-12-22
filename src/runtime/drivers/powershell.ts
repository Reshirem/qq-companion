import { execFile, spawn } from 'node:child_process';
import path from 'node:path';

const MAX_OUTPUT = 12_000;

function combine(stdout: string, stderr: string, reason: string) {
  // Give either stream unused space from the other, without losing the end of either.
  const budget = MAX_OUTPUT - reason.length - 2;
  const errLimit = Math.max(Math.floor(budget / 2), budget - stdout.length);
  const err = stderr.slice(-errLimit);
  return [stdout.slice(-(budget - err.length)), err, reason].filter(Boolean).join('\n');
}

export function runPowerShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<{ code: number | null; output: string }>(resolve => {
    if (signal?.aborted) return resolve({ code: null, output: '已取消' });
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let reason = '';
    let cleanup: Promise<void> | undefined;
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-MAX_OUTPUT); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_OUTPUT); });

    function terminate(message: string) {
      if (reason || !child.pid) return;
      reason = message;
      // A background process can keep inherited pipes open after PowerShell exits.
      // The old PID is no longer safe to terminate in that case.
      if (child.exitCode !== null || child.signalCode !== null) {
        reason += '，命令已退出，无法确认子进程清理';
        child.stdout.destroy();
        child.stderr.destroy();
        return;
      }
      // taskkill needs the live parent's PID to find descendants. Never kill the shell first.
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      cleanup = new Promise<void>(done => {
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, err => {
          if (err) {
            reason += '，无法确认子进程清理';
            child.kill();
            child.stdout.destroy();
            child.stderr.destroy();
          }
          done();
        });
      });
    }
    const abort = () => terminate('已取消');
    const timer = setTimeout(() => terminate('命令超时'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', err => { reason ||= err.message; });
    child.once('close', async code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      await cleanup;
      resolve({ code: reason ? null : code, output: combine(stdout.trim(), stderr.trim(), reason) });
    });
  });
}
