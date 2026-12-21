import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface GitCmdResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface WorktreeHandle {
  runId: string;
  branch: string;
  worktreeDir: string;
  baseCommit: string;
}

export interface VerifyStepResult {
  name: string;
  ok: boolean;
  durationMs: number;
  output: string;
}

export interface WorktreeVerifyResult {
  ok: boolean;
  steps: VerifyStepResult[];
  summary: string;
  touchedProtectedFiles: string[];
}

export const PROTECTED_CORE_FILES = [
  'src/supervisor.ts',
  'state/identity-anchor.json',
];

export function runGit(cwd: string, args: readonly string[], timeoutMs = 30_000): GitCmdResult {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    code: res.status,
    stdout: String(res.stdout ?? '').trim(),
    stderr: String(res.stderr ?? '').trim(),
  };
}

export function getGitHead(rootDir: string, short = false): string {
  const args = short ? ['rev-parse', '--short', 'HEAD'] : ['rev-parse', 'HEAD'];
  const res = runGit(rootDir, args);
  return res.ok ? res.stdout : '';
}

export function getGitCurrentBranch(rootDir: string): string {
  const res = runGit(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.ok ? res.stdout : '';
}

export function getDirtyFiles(rootDir: string): string[] {
  const res = runGit(rootDir, ['status', '--porcelain', '--untracked-files=normal']);
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function isWorkingTreeClean(rootDir: string): boolean {
  return getDirtyFiles(rootDir).length === 0;
}

export function createEvolutionWorktree(rootDir: string, runId: string): WorktreeHandle {
  const baseCommit = getGitHead(rootDir);
  if (!baseCommit) {
    throw new Error('当前目录不是有效的 Git 仓库，无法创建演进隔离工作树');
  }
  const safeId = String(runId).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || String(Date.now());
  const branch = `evo/${safeId}`;
  const worktreesRoot = path.join(rootDir, 'state', 'worktrees');
  const worktreeDir = path.join(worktreesRoot, `evo-${safeId}`);
  fs.mkdirSync(worktreesRoot, { recursive: true });

  // Clean stale worktree directory or branch if retrying the same runId
  if (fs.existsSync(worktreeDir)) {
    runGit(rootDir, ['worktree', 'remove', '--force', worktreeDir]);
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch {}
  }
  runGit(rootDir, ['branch', '-D', branch]);

  const add = runGit(rootDir, ['worktree', 'add', '-b', branch, worktreeDir, baseCommit]);
  if (!add.ok) {
    throw new Error(`创建隔离工作树失败：${add.stderr || add.stdout}`);
  }

  // Link node_modules (directory junction on Windows) so tsc/node_modules resolve instantaneously.
  const srcNm = path.join(rootDir, 'node_modules');
  const dstNm = path.join(worktreeDir, 'node_modules');
  if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
    try {
      fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {}
  }

  return { runId: safeId, branch, worktreeDir, baseCommit };
}

export function removeEvolutionWorktree(rootDir: string, worktreeDir: string, branch?: string): void {
  if (worktreeDir && fs.existsSync(worktreeDir)) {
    // Remove junction first so git worktree remove never touches main node_modules
    const dstNm = path.join(worktreeDir, 'node_modules');
    try {
      const st = fs.lstatSync(dstNm);
      if (st.isSymbolicLink()) fs.unlinkSync(dstNm);
    } catch {}
    runGit(rootDir, ['worktree', 'remove', '--force', worktreeDir]);
    try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch {}
  }
  if (branch) {
    runGit(rootDir, ['branch', '-D', branch]);
  }
}

export function getChangedFilesAgainst(worktreeDir: string, baseCommit: string): string[] {
  const tracked = runGit(worktreeDir, ['diff', '--name-only', baseCommit]);
  const untracked = runGit(worktreeDir, ['ls-files', '--others', '--exclude-standard']);
  const set = new Set<string>();
  for (const raw of [tracked.stdout, untracked.stdout]) {
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.trim().replace(/\\/g, '/');
      if (clean && !clean.startsWith('node_modules/')) set.add(clean);
    }
  }
  return [...set].sort();
}

export function commitWorktreeChanges(
  worktreeDir: string,
  message: string,
  baseCommit?: string,
): { commit: string; filesChanged: string[] } {
  const filesChanged = baseCommit ? getChangedFilesAgainst(worktreeDir, baseCommit) : getDirtyFiles(worktreeDir);
  if (filesChanged.length === 0) {
    const head = getGitHead(worktreeDir);
    return { commit: head, filesChanged: [] };
  }
  const add = runGit(worktreeDir, ['add', '-A']);
  if (!add.ok) throw new Error(`git add 失败：${add.stderr || add.stdout}`);
  const commit = runGit(worktreeDir, [
    '-c', 'user.name=qq-companion-evolution',
    '-c', 'user.email=evolution@qq-companion.local',
    'commit', '-m', message,
  ]);
  if (!commit.ok) {
    throw new Error(`git commit 失败：${commit.stderr || commit.stdout}`);
  }
  return { commit: getGitHead(worktreeDir), filesChanged };
}

function runShellStep(
  name: string,
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 120_000,
): Promise<VerifyStepResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(command, [...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({
        name,
        ok: false,
        durationMs: Date.now() - t0,
        output: `步骤超时（${Math.round(timeoutMs / 1000)}s）\n${Buffer.concat(chunks).toString('utf8').slice(-4000)}`,
      });
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ name, ok: false, durationMs: Date.now() - t0, output: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString('utf8').trim();
      resolve({
        name,
        ok: code === 0,
        durationMs: Date.now() - t0,
        output: out.length > 6000 ? out.slice(-6000) : out,
      });
    });
  });
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Spawns worktree's src/app.ts in QQ_COMPANION_DRY_RUN=1 mode on an ephemeral port
 * with an isolated temporary state dir (QQ disabled, no real LLM calls) to catch boot/import crashes.
 */
export async function runDryBootSmoke(worktreeDir: string, timeoutMs = 15_000, observeMs = 0): Promise<VerifyStepResult> {
  const t0 = Date.now();
  const port = await allocateFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-dryboot-'));
  const child = spawn(process.execPath, [path.join(worktreeDir, 'src', 'app.ts')], {
    cwd: worktreeDir,
    env: {
      ...process.env,
      QQ_COMPANION_DRY_RUN: '1',
      QQ_COMPANION_PORT: String(port),
      QQ_COMPANION_DATA_DIR: tmpDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => logs.push(c));
  child.stderr.on('data', (c: Buffer) => logs.push(c));

  let exited = false;
  let exitCode: number | null = null;
  child.on('close', (code) => {
    exited = true;
    exitCode = code;
  });

  try {
    const deadline = Date.now() + timeoutMs + observeMs;
    let healthySince = 0;
    while (Date.now() < deadline) {
      if (exited) {
        return {
          name: 'dry_boot_smoke',
          ok: false,
          durationMs: Date.now() - t0,
          output: `隔离干跑进程提前退出 (code=${exitCode})\n${Buffer.concat(logs).toString('utf8').slice(-3000)}`,
        };
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) {
          const data = (await res.json()) as Record<string, unknown>;
          if (data.ok === true && data.dryRun === true) {
            healthySince ||= Date.now();
            if (Date.now() - healthySince < observeMs) {
              await new Promise(resolve => setTimeout(resolve, 500));
              continue;
            }
            return {
              name: 'dry_boot_smoke',
              ok: true,
              durationMs: Date.now() - t0,
              output: `干跑健康探针通过 (port=${port}, dryRun=${String(data.dryRun)})`,
            };
          }
        }
      } catch {}
      if (healthySince) return { name: 'dry_boot_observation', ok: false, durationMs: Date.now() - t0, output: '短观察窗内健康探针失败' };
      await new Promise((r) => setTimeout(r, 250));
    }
    return {
      name: 'dry_boot_smoke',
      ok: false,
      durationMs: Date.now() - t0,
      output: `隔离干跑在 ${Math.round(timeoutMs / 1000)}s 内未通过 /api/health\n${Buffer.concat(logs).toString('utf8').slice(-3000)}`,
    };
  } finally {
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function collectExtensionTests(targetDir: string): string[] {
  const extRoot = path.join(targetDir, 'extensions');
  if (!fs.existsSync(extRoot)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(extRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(extRoot, entry.name, 'extension.json');
    let testRel = 'test.ts';
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      if (m.enabled === false) continue;
      if (typeof m.test === 'string' && m.test.trim()) testRel = m.test.trim();
    } catch {}
    const absTest = path.resolve(extRoot, entry.name, testRel);
    if (fs.existsSync(absTest) && fs.statSync(absTest).isFile()) {
      out.push(absTest);
    }
  }
  return out;
}

export async function verifyRepository(options: {
  targetDir: string;
  baseCommit?: string;
  runDryBoot?: boolean;
}): Promise<WorktreeVerifyResult> {
  const steps: VerifyStepResult[] = [];
  const touchedProtectedFiles: string[] = [];

  if (options.baseCommit) {
    const changed = getChangedFilesAgainst(options.targetDir, options.baseCommit);
    for (const file of changed) {
      if (PROTECTED_CORE_FILES.includes(file)) touchedProtectedFiles.push(file);
    }
    if (touchedProtectedFiles.length > 0) {
      steps.push({
        name: 'protected_boundary',
        ok: false,
        durationMs: 0,
        output: `禁止在自主演进中修改固定边界文件：${touchedProtectedFiles.join(', ')}`,
      });
      return {
        ok: false,
        steps,
        touchedProtectedFiles,
        summary: `拦截受保护文件修改：${touchedProtectedFiles.join(', ')}`,
      };
    }
  }

  const tscBin = path.join(options.targetDir, 'node_modules', 'typescript', 'bin', 'tsc');
  const typecheck = fs.existsSync(tscBin)
    ? await runShellStep('typecheck', process.execPath, [tscBin, '--noEmit'], options.targetDir, 90_000)
    : await runShellStep('typecheck', process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsc', '--noEmit'], options.targetDir, 90_000);
  steps.push(typecheck);
  if (!typecheck.ok) {
    return { ok: false, steps, touchedProtectedFiles, summary: `typecheck 失败：${typecheck.output.slice(0, 300)}` };
  }

  const testDir = path.join(options.targetDir, 'test');
  const coreTests = fs.existsSync(testDir)
    ? fs.readdirSync(testDir).filter((f) => f.endsWith('.test.ts')).sort().map((f) => path.join(testDir, f))
    : [];
  const extTests = collectExtensionTests(options.targetDir);
  const allTests = [...coreTests, ...extTests];
  if (allTests.length > 0) {
    const unit = await runShellStep('unit_tests', process.execPath, ['--test', ...allTests], options.targetDir, 180_000);
    steps.push(unit);
    if (!unit.ok) {
      return { ok: false, steps, touchedProtectedFiles, summary: `测试未通过：${unit.output.slice(0, 300)}` };
    }
  }

  if (options.runDryBoot !== false) {
    const dryBoot = await runDryBootSmoke(options.targetDir);
    steps.push(dryBoot);
    if (!dryBoot.ok) {
      return { ok: false, steps, touchedProtectedFiles, summary: `干跑冒烟失败：${dryBoot.output.slice(0, 300)}` };
    }
  }

  return {
    ok: true,
    steps,
    touchedProtectedFiles,
    summary: steps.map((s) => `${s.name}:OK(${s.durationMs}ms)`).join(' · '),
  };
}
