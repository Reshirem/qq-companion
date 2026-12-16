import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createNonGitSnapshot } from '../src/evolution/identity-anchor.ts';
import { commitWorktreeChanges, createEvolutionWorktree, getGitHead, runGit } from '../src/evolution/worktree.ts';
import {
  CRASH_RECOVERY_REL,
  DEPLOY_PENDING_REL,
  LAST_GOOD_COMMIT_REL,
  startSupervisor,
  type CrashRecoveryReport,
  type DeployPendingManifest,
} from '../src/supervisor.ts';

function allocFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

function initTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-sup-repo-'));
  runGit(dir, ['init']);
  runGit(dir, ['config', 'user.name', 'test']);
  runGit(dir, ['config', 'user.email', 'test@local']);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'state/\nroles/\nconfig.json\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'roles', '测试.md'), 'ORIGINAL_ROLE_V1', 'utf8');
  // Minimal HTTP health worker simulating src/app.ts
  fs.writeFileSync(
    path.join(dir, 'src', 'worker.mjs'),
    `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const VERSION = 'v1';
const port = Number(process.env.QQ_COMPANION_PORT || 3200);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: VERSION }));
    return;
  }
  if (req.url === '/trigger-deploy') {
    res.writeHead(200, { connection: 'close' });
    res.end('restarting');
    server.close(() => process.exit(42));
    server.closeAllConnections?.();
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1', () => {
  fs.appendFileSync(path.join(process.cwd(), 'state', 'boot-log.txt'), VERSION + '\\n');
});
`,
    'utf8',
  );
  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-m', 'init v1']);
  return dir;
}

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

test('Supervisor executes --ff-only worktree deploy on exit(42), auto-rolls back broken candidate + snapshot, and blocks dirty main tree', async () => {
  const repo = initTempRepo();
  const port = await allocFreePort();
  const events: Array<{ type: string; [k: string]: unknown }> = [];
  const sup = startSupervisor({
    rootDir: repo,
    workerEntry: path.join('src', 'worker.mjs'),
    port,
    healthTimeoutMs: 4000,
    stabilityWindowMs: 700,
    onEvent: (ev) => events.push(ev),
  });

  try {
    // 1. Wait for v1 boot
    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        const j = (await r.json()) as { ok?: boolean; version?: string };
        return j.ok === true && j.version === 'v1';
      } catch {
        return false;
      }
    });
    const v1Sha = getGitHead(repo);
    assert.equal(fs.readFileSync(path.join(repo, LAST_GOOD_COMMIT_REL), 'utf8').trim(), v1Sha);

    // 2. Stage valid v2 candidate in isolated git worktree and trigger exit(42)
    const wt2 = createEvolutionWorktree(repo, 'run-2');
    const w2Src = fs.readFileSync(path.join(wt2.worktreeDir, 'src', 'worker.mjs'), 'utf8').replace("const VERSION = 'v1';", "const VERSION = 'v2';");
    fs.writeFileSync(path.join(wt2.worktreeDir, 'src', 'worker.mjs'), w2Src, 'utf8');
    const c2 = commitWorktreeChanges(wt2.worktreeDir, 'upgrade to v2', wt2.baseCommit);

    const deploy2: DeployPendingManifest = {
      runId: '2',
      kind: 'deploy',
      candidateCommit: c2.commit,
      baseCommit: v1Sha,
      worktreeDir: wt2.worktreeDir,
      worktreeBranch: wt2.branch,
      requestedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(repo, DEPLOY_PENDING_REL), JSON.stringify(deploy2), 'utf8');
    await fetch(`http://127.0.0.1:${port}/trigger-deploy`);

    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        const j = (await r.json()) as { ok?: boolean; version?: string };
        return j.ok === true && j.version === 'v2';
      } catch {
        return false;
      }
    });
    await waitUntil(() => events.some((e) => e.type === 'deploy_confirmed' && e.runId === '2'));
    const v2Sha = getGitHead(repo);
    assert.equal(v2Sha, c2.commit);
    assert.equal(fs.readFileSync(path.join(repo, LAST_GOOD_COMMIT_REL), 'utf8').trim(), v2Sha);

    // 3. Stage broken v3 candidate that crashes immediately on boot + mutate non-Git role card with snapshot
    const snap3 = createNonGitSnapshot({ rootDir: repo, runId: '3', rolesDir: './roles', activeRole: '测试' });
    fs.writeFileSync(path.join(repo, 'roles', '测试.md'), 'BROKEN_ROLE_MUTATION', 'utf8');

    const wt3 = createEvolutionWorktree(repo, 'run-3');
    fs.writeFileSync(path.join(wt3.worktreeDir, 'src', 'worker.mjs'), "console.error('BOOT_CRASH_V3'); process.exit(1);\n", 'utf8');
    const c3 = commitWorktreeChanges(wt3.worktreeDir, 'broken v3', wt3.baseCommit);

    const deploy3: DeployPendingManifest = {
      runId: '3',
      kind: 'deploy',
      candidateCommit: c3.commit,
      baseCommit: v2Sha,
      worktreeDir: wt3.worktreeDir,
      worktreeBranch: wt3.branch,
      snapshotDir: snap3.snapshotDir,
      requestedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(repo, DEPLOY_PENDING_REL), JSON.stringify(deploy3), 'utf8');
    await fetch(`http://127.0.0.1:${port}/trigger-deploy`);

    // Must automatically roll back to v2, preserve failed ref, restore non-Git role card, and write crash-recovery.json!
    await waitUntil(() => events.some((e) => e.type === 'rollback' && e.runId === '3'), 12_000);
    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        const j = (await r.json()) as { ok?: boolean; version?: string };
        return j.ok === true && j.version === 'v2';
      } catch {
        return false;
      }
    });
    assert.equal(getGitHead(repo), v2Sha);
    assert.equal(fs.readFileSync(path.join(repo, 'roles', '测试.md'), 'utf8'), 'ORIGINAL_ROLE_V1');
    const crashReport = JSON.parse(fs.readFileSync(path.join(repo, CRASH_RECOVERY_REL), 'utf8')) as CrashRecoveryReport;
    assert.equal(crashReport.rolledBackTo, v2Sha);
    assert.equal(crashReport.snapshotRestored, true);
    assert.ok(crashReport.stderrTail.includes('BOOT_CRASH_V3'));
    assert.equal(runGit(repo, ['rev-parse', crashReport.failedRef]).stdout, c3.commit);

    // 4. Dirty main working tree protection: uncommitted human edit must NEVER be overwritten!
    const wt4 = createEvolutionWorktree(repo, 'run-4');
    fs.writeFileSync(path.join(wt4.worktreeDir, 'src', 'worker.mjs'), w2Src.replace("v2", "v4"), 'utf8');
    const c4 = commitWorktreeChanges(wt4.worktreeDir, 'v4', wt4.baseCommit);
    fs.writeFileSync(path.join(repo, 'HUMAN_WIP.txt'), 'do not clobber', 'utf8');

    const deploy4: DeployPendingManifest = {
      runId: '4',
      kind: 'deploy',
      candidateCommit: c4.commit,
      baseCommit: v2Sha,
      worktreeDir: wt4.worktreeDir,
      worktreeBranch: wt4.branch,
      requestedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(repo, DEPLOY_PENDING_REL), JSON.stringify(deploy4), 'utf8');
    await fetch(`http://127.0.0.1:${port}/trigger-deploy`);

    await waitUntil(() => events.some((e) => e.type === 'deploy_blocked_dirty' && e.runId === '4'));
    assert.equal(fs.readFileSync(path.join(repo, 'HUMAN_WIP.txt'), 'utf8'), 'do not clobber');
    assert.equal(getGitHead(repo), v2Sha);
  } finally {
    await sup.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
