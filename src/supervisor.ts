/**
 * Immortal Boot Supervisor (Fixed Boundary Bootloader)
 * Zero imports from mutable app modules — keeps worker alive, performs atomic
 * git --ff-only release swaps, probes /api/health, and auto-rolls back broken mutations.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEPLOY_RESTART_EXIT_CODE = 42;
export const DEPLOY_PENDING_REL = path.join('state', 'deploy-pending.json');
export const LAST_GOOD_COMMIT_REL = path.join('state', 'last-good-commit');
export const CRASH_RECOVERY_REL = path.join('state', 'crash-recovery.json');

export interface DeployPendingManifest {
  runId: string;
  goalId?: number;
  kind: 'deploy' | 'rollback';
  candidateCommit: string;
  baseCommit: string;
  worktreeDir?: string;
  worktreeBranch?: string;
  snapshotDir?: string;
  reason?: string;
  requestedAt: string;
}

export interface CrashRecoveryReport {
  runId: string;
  goalId?: number;
  failedCommit: string;
  failedRef: string;
  rolledBackTo: string;
  snapshotRestored: boolean;
  reason: string;
  stderrTail: string;
  at: string;
}

export interface SupervisorOptions {
  rootDir: string;
  workerEntry?: string;
  port?: number;
  healthTimeoutMs?: number;
  stabilityWindowMs?: number;
  maxCrashBackoffMs?: number;
  extraEnv?: Record<string, string>;
  onEvent?: (ev: { type: string; [key: string]: unknown }) => void;
}

function readJsonSafe<T = Record<string, unknown>>(filePath: string): T | null {
  try {
    let raw = fs.readFileSync(filePath, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function git(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync('git', [...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return {
    ok: res.status === 0,
    stdout: String(res.stdout ?? '').trim(),
    stderr: String(res.stderr ?? '').trim(),
  };
}

function getHead(cwd: string): string {
  const r = git(cwd, ['rev-parse', 'HEAD']);
  return r.ok ? r.stdout : '';
}

function isMainTreeClean(cwd: string): boolean {
  const r = git(cwd, ['status', '--porcelain', '--untracked-files=normal']);
  return r.ok && !r.stdout;
}

function resolvePort(rootDir: string, override?: number): number {
  if (override && Number.isInteger(override) && override > 0) return override;
  const envPort = Number(process.env.QQ_COMPANION_PORT);
  if (Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535) return envPort;
  const cfg = readJsonSafe<{ port?: number }>(path.join(rootDir, 'config.json'));
  if (cfg?.port && Number.isInteger(cfg.port) && cfg.port >= 1024 && cfg.port <= 65535) return cfg.port;
  return 3200;
}

function restoreSnapshotInline(rootDir: string, snapshotDir: string): boolean {
  if (!snapshotDir || !fs.existsSync(snapshotDir)) return false;
  const manifest = readJsonSafe<{
    files?: Array<{ relPath: string; existed: boolean; snapshotName: string }>;
  }>(path.join(snapshotDir, 'manifest.json'));
  if (!manifest?.files) return false;
  for (const entry of manifest.files) {
    const absTarget = path.resolve(rootDir, entry.relPath);
    const relCheck = path.relative(rootDir, absTarget);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
    if (entry.existed) {
      const src = path.join(snapshotDir, entry.snapshotName);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.copyFileSync(src, absTarget);
    } else if (fs.existsSync(absTarget)) {
      try { fs.unlinkSync(absTarget); } catch {}
    }
  }
  return true;
}

function cleanupWorktreeInline(rootDir: string, worktreeDir?: string, branch?: string): void {
  if (worktreeDir && fs.existsSync(worktreeDir)) {
    const nm = path.join(worktreeDir, 'node_modules');
    try {
      if (fs.lstatSync(nm).isSymbolicLink()) fs.unlinkSync(nm);
    } catch {}
    git(rootDir, ['worktree', 'remove', '--force', worktreeDir]);
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch {}
  }
  if (branch) {
    git(rootDir, ['branch', '-D', branch]);
  }
}

function killTree(child: ChildProcess | null): void {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

async function waitForHealth(
  port: number,
  timeoutMs: number,
  isExited: () => boolean,
): Promise<{ ok: boolean; reason: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isExited()) return { ok: false, reason: '子进程在健康检查通过前已退出' };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1200),
      });
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        if (body.ok === true) return { ok: true, reason: '' };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, reason: `健康检查 /api/health 超时（${Math.round(timeoutMs / 1000)}s）` };
}

export interface SupervisorHandle {
  stop: () => Promise<void>;
  getCurrentPid: () => number | null;
  done: Promise<void>;
}

export function startSupervisor(options: SupervisorOptions): SupervisorHandle {
  const rootDir = path.resolve(options.rootDir);
  const workerEntry = path.resolve(rootDir, options.workerEntry ?? path.join('src', 'app.ts'));
  const healthTimeoutMs = Math.max(2_000, options.healthTimeoutMs ?? 20_000);
  const stabilityWindowMs = Math.max(500, options.stabilityWindowMs ?? 15_000);
  const maxCrashBackoffMs = Math.max(1_000, options.maxCrashBackoffMs ?? 30_000);

  const lastGoodFile = path.join(rootDir, LAST_GOOD_COMMIT_REL);
  const pendingFile = path.join(rootDir, DEPLOY_PENDING_REL);
  const crashFile = path.join(rootDir, CRASH_RECOVERY_REL);

  let stopping = false;
  let currentChild: ChildProcess | null = null;
  let activeDeploy: DeployPendingManifest | null = null;
  let crashStreak = 0;

  function readLastGood(): string {
    try {
      return fs.readFileSync(lastGoodFile, 'utf8').trim();
    } catch {
      return '';
    }
  }

  function writeLastGood(sha: string): void {
    if (!sha) return;
    fs.mkdirSync(path.dirname(lastGoodFile), { recursive: true });
    fs.writeFileSync(lastGoodFile, sha + '\n', 'utf8');
  }

  function emit(type: string, extra: Record<string, unknown> = {}): void {
    options.onEvent?.({ type, ...extra });
  }

  function recordCrashAndRollback(deploy: DeployPendingManifest, reason: string, stderrTail: string): void {
    const failedCommit = getHead(rootDir) || deploy.candidateCommit;
    const safeId = deploy.runId.replace(/[^A-Za-z0-9._-]/g, '-');
    const failedRef = `refs/evolution/failed/${safeId}-${Date.now()}`;
    if (failedCommit) {
      git(rootDir, ['update-ref', failedRef, failedCommit]);
    }
    const targetGood = readLastGood() || deploy.baseCommit;
    if (targetGood && getHead(rootDir) !== targetGood) {
      git(rootDir, ['reset', '--hard', targetGood]);
    }
    const snapshotRestored = deploy.snapshotDir ? restoreSnapshotInline(rootDir, deploy.snapshotDir) : false;
    const report: CrashRecoveryReport = {
      runId: deploy.runId,
      goalId: deploy.goalId,
      failedCommit,
      failedRef,
      rolledBackTo: targetGood,
      snapshotRestored,
      reason,
      stderrTail: stderrTail.slice(-3000),
      at: new Date().toISOString(),
    };
    writeJsonAtomic(crashFile, report);
    console.error(`[supervisor] 候选版本 ${failedCommit.slice(0, 8)} 启动异常（${reason}），已自动回滚至 ${targetGood.slice(0, 8)} 并留存 ${failedRef}`);
    emit('rollback', { ...report });
  }

  function applyPendingDeploy(): DeployPendingManifest | null {
    const pending = readJsonSafe<DeployPendingManifest>(pendingFile);
    try { fs.unlinkSync(pendingFile); } catch {}
    if (!pending) return null;

    if (pending.kind === 'rollback') {
      const target = pending.candidateCommit;
      if (target) {
        if (!isMainTreeClean(rootDir)) {
          console.warn('[supervisor] 主目录存在未提交人工改动，跳过 git reset，仅保留快照并重启');
        } else {
          git(rootDir, ['reset', '--hard', target]);
        }
      }
      if (pending.snapshotDir) {
        restoreSnapshotInline(rootDir, pending.snapshotDir);
      }
      emit('deploy_applied', { runId: pending.runId, kind: 'rollback', commit: getHead(rootDir) });
      return pending;
    }

    // Standard deploy: refuse to touch dirty human working tree!
    if (!isMainTreeClean(rootDir)) {
      const msg = '检测到主目录存在未提交的人工代码改动，自动发布已安全挂起，未覆盖任何人工文件';
      console.warn(`[supervisor] ${msg}`);
      writeJsonAtomic(crashFile, {
        runId: pending.runId,
        goalId: pending.goalId,
        failedCommit: pending.candidateCommit,
        failedRef: pending.worktreeBranch || pending.candidateCommit,
        rolledBackTo: getHead(rootDir),
        snapshotRestored: false,
        reason: msg,
        stderrTail: '',
        at: new Date().toISOString(),
      } satisfies CrashRecoveryReport);
      emit('deploy_blocked_dirty', { runId: pending.runId, reason: msg });
      return null;
    }

    const head = getHead(rootDir);
    if (pending.baseCommit && head && head !== pending.baseCommit) {
      const msg = `主分支已推进（当前 ${head.slice(0, 8)} != 实验基线 ${pending.baseCommit.slice(0, 8)}），暂停本次自动合入`;
      console.warn(`[supervisor] ${msg}`);
      writeJsonAtomic(crashFile, {
        runId: pending.runId,
        goalId: pending.goalId,
        failedCommit: pending.candidateCommit,
        failedRef: pending.worktreeBranch || pending.candidateCommit,
        rolledBackTo: head,
        snapshotRestored: false,
        reason: msg,
        stderrTail: '',
        at: new Date().toISOString(),
      } satisfies CrashRecoveryReport);
      emit('deploy_blocked_diverged', { runId: pending.runId, reason: msg });
      return null;
    }

    // Ensure last-good-commit is anchored before merging candidate
    if (head) writeLastGood(head);

    if (pending.candidateCommit && pending.candidateCommit !== head) {
      const merge = git(rootDir, ['merge', '--ff-only', pending.candidateCommit]);
      if (!merge.ok) {
        const msg = `git merge --ff-only 失败：${merge.stderr || merge.stdout}`;
        console.error(`[supervisor] ${msg}`);
        writeJsonAtomic(crashFile, {
          runId: pending.runId,
          goalId: pending.goalId,
          failedCommit: pending.candidateCommit,
          failedRef: pending.worktreeBranch || pending.candidateCommit,
          rolledBackTo: head,
          snapshotRestored: false,
          reason: msg,
          stderrTail: merge.stderr,
          at: new Date().toISOString(),
        } satisfies CrashRecoveryReport);
        emit('deploy_merge_failed', { runId: pending.runId, reason: msg });
        return null;
      }
    }

    emit('deploy_applied', { runId: pending.runId, kind: 'deploy', commit: getHead(rootDir) });
    return pending;
  }

  const done = (async () => {
    const initialHead = getHead(rootDir);
    if (initialHead && isMainTreeClean(rootDir) && !readLastGood()) {
      writeLastGood(initialHead);
    }

    while (!stopping) {
      const port = resolvePort(rootDir, options.port);
      const startedAt = Date.now();
      let exited = false;
      let exitCode: number | null = null;
      let stderrTail = '';

      const child = spawn(process.execPath, [workerEntry], {
        cwd: rootDir,
        env: {
          ...process.env,
          QQ_COMPANION_SUPERVISED: '1',
          QQ_COMPANION_SUPERVISOR_PID: String(process.pid),
          ...(options.port ? { QQ_COMPANION_PORT: String(options.port) } : {}),
          ...(options.extraEnv ?? {}),
        },
        stdio: ['inherit', 'inherit', 'pipe'],
        windowsHide: true,
      });
      currentChild = child;
      emit('worker_spawned', { pid: child.pid, head: getHead(rootDir), deployRunId: activeDeploy?.runId || '' });

      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        process.stderr.write(chunk);
        stderrTail = (stderrTail + text).slice(-6000);
      });

      const exitPromise = new Promise<number | null>((resolve) => {
        child.on('close', (code) => {
          exited = true;
          exitCode = code;
          if (currentChild === child) currentChild = null;
          resolve(code);
        });
        child.on('error', (err) => {
          stderrTail = `${stderrTail}\n${err.message}`.slice(-6000);
          exited = true;
          exitCode = 1;
          if (currentChild === child) currentChild = null;
          resolve(1);
        });
      });

      // If we just swapped to a candidate deploy, run strict health & stability verification.
      const pendingVerify = activeDeploy;
      if (pendingVerify) {
        const health = await waitForHealth(port, healthTimeoutMs, () => exited);
        if (!health.ok && !stopping) {
          killTree(child);
          await exitPromise;
          recordCrashAndRollback(pendingVerify, health.reason, stderrTail);
          cleanupWorktreeInline(rootDir, pendingVerify.worktreeDir, pendingVerify.worktreeBranch);
          activeDeploy = null;
          continue;
        }
        // Passed initial healthcheck — schedule stability confirmation
        const stableTimer = setTimeout(() => {
          if (exited || stopping || activeDeploy !== pendingVerify) return;
          const nowHead = getHead(rootDir);
          if (nowHead) writeLastGood(nowHead);
          cleanupWorktreeInline(rootDir, pendingVerify.worktreeDir, pendingVerify.worktreeBranch);
          activeDeploy = null;
          crashStreak = 0;
          emit('deploy_confirmed', { runId: pendingVerify.runId, commit: nowHead });
        }, stabilityWindowMs);
        stableTimer.unref();

        const code = await exitPromise;
        clearTimeout(stableTimer);
        if (stopping) break;

        // Exited before stabilityWindowMs passed (and not a clean intentional swap)
        if (activeDeploy === pendingVerify && code !== 0 && code !== DEPLOY_RESTART_EXIT_CODE) {
          recordCrashAndRollback(
            pendingVerify,
            `新版本启动后 ${Math.round((Date.now() - startedAt) / 1000)}s 内异常退出 (code=${code})`,
            stderrTail,
          );
          cleanupWorktreeInline(rootDir, pendingVerify.worktreeDir, pendingVerify.worktreeBranch);
          activeDeploy = null;
          continue;
        }
        if (code === DEPLOY_RESTART_EXIT_CODE) {
          activeDeploy = applyPendingDeploy();
          continue;
        }
        if (code === 0) break;
      } else {
        const code = await exitPromise;
        if (stopping) break;
        if (code === 0) {
          emit('worker_clean_exit', { code: 0 });
          break;
        }
        if (code === DEPLOY_RESTART_EXIT_CODE) {
          activeDeploy = applyPendingDeploy();
          crashStreak = 0;
          continue;
        }
      }

      // Unexpected crash on normal run: auto-restart with exponential backoff (never stay dead!)
      const livedMs = Date.now() - startedAt;
      if (livedMs >= stabilityWindowMs) {
        crashStreak = 0;
      } else {
        crashStreak += 1;
      }
      const delayMs = Math.min(maxCrashBackoffMs, 1000 * 2 ** Math.min(crashStreak - 1, 5));
      console.warn(`[supervisor] Worker 异常退出 (code=${exitCode})，${Math.round(delayMs / 1000)}s 后自动拉起…`);
      emit('worker_restarting', { code: exitCode, delayMs, crashStreak });
      await new Promise((r) => setTimeout(r, delayMs));
    }
  })();

  return {
    stop: async () => {
      stopping = true;
      killTree(currentChild);
      await done;
    },
    getCurrentPid: () => currentChild?.pid ?? null,
    done,
  };
}

// Direct CLI entry (`node src/supervisor.ts`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const ROOT = path.resolve(__dirname, '..');
  const sup = startSupervisor({ rootDir: ROOT });
  const handleSignal = (sig: string) => {
    console.log(`\n[supervisor] 收到 ${sig}，正在关闭守护进程与 Worker…`);
    void sup.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}
