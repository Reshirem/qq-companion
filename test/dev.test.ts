import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import {
  AgyDevRunner,
  buildAgyPrintArgs,
  parseAgyModelsOutput,
  parseAgyStreamLine,
  parseAgyUsageJson,
} from '../src/dev/agy-runner.ts';
import { DevJobStore, type AgyJobRow } from '../src/dev/store.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

const SAMPLE_USAGE_JSON = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Gemini 4 Neon',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.619,
              reset_time: '2026-12-13T02:29:27Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.145,
              reset_time: '2026-12-08T05:27:59Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Claude 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
});

test('parseAgyUsageJson, parseAgyModelsOutput, buildAgyPrintArgs, and parseAgyStreamLine match agy CLI contract', () => {
  const now = Date.parse('2026-12-08T03:00:00Z');
  const geminiSnap = parseAgyUsageJson(SAMPLE_USAGE_JSON, {
    model: 'gemini-4-neon-xhigh',
    min5hPct: 20,
    minWeeklyPct: 15,
    fetchedAt: now,
  });
  assert.equal(geminiSnap.ok, true);
  assert.equal(geminiSnap.targetGroupId, 'gemini');
  assert.equal(geminiSnap.groups.length, 2);
  assert.equal(geminiSnap.targetGroup?.pct5h, 14.5);
  assert.equal(geminiSnap.targetGroup?.pctWeekly, 61.9);
  assert.equal(geminiSnap.targetGroup?.below5h, true);
  assert.equal(geminiSnap.targetGroup?.belowWeekly, false);
  assert.equal(geminiSnap.targetGroup?.belowThreshold, true);
  assert.ok(geminiSnap.targetGroup?.warningText.includes('14.5%'));
  // Epoch 0 reset_time for unused 3p group collapses to empty string
  const thirdParty = geminiSnap.groups.find((g) => g.groupId === '3p');
  assert.equal(thirdParty?.reset5h, '');

  const claudeSnap = parseAgyUsageJson(SAMPLE_USAGE_JSON, {
    model: 'claude-sonnet-5-5-high',
    min5hPct: 20,
    minWeeklyPct: 15,
    fetchedAt: now,
  });
  assert.equal(claudeSnap.targetGroupId, '3p');
  assert.equal(claudeSnap.targetGroup?.belowThreshold, false);

  const models = parseAgyModelsOutput(
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n',
  );
  assert.deepEqual(models, [
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', group: 'gemini' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', group: '3p' },
  ]);

  const argsAuto = buildAgyPrintArgs({
    prompt: 'build app',
    model: 'gemini-4-neon-xhigh',
    permissionMode: 'auto',
    sandbox: true,
    conversationId: 'conv-123',
    timeoutMin: 20,
  });
  assert.ok(argsAuto.includes('--mode') && argsAuto.includes('auto'));
  assert.ok(argsAuto.includes('--sandbox'));
  assert.ok(argsAuto.includes('--conversation') && argsAuto.includes('conv-123'));
  assert.ok(argsAuto.includes('--print-timeout') && argsAuto.includes('20m'));

  const argsBypass = buildAgyPrintArgs({
    prompt: 'x',
    model: 'gemini-4-neon-xhigh',
    permissionMode: 'bypass',
    sandbox: false,
    timeoutMin: 0,
  });
  assert.ok(argsBypass.includes('--dangerously-skip-permissions'));
  assert.equal(argsBypass.includes('--mode'), false);
  assert.equal(argsBypass.includes('--print-timeout'), false);

  const initEv = parseAgyStreamLine(JSON.stringify({ event: 'init', conversation_id: 'abc-1', model: 'gemini-4-neon-xhigh' }));
  assert.equal(initEv?.conversationId, 'abc-1');

  const resEv = parseAgyStreamLine(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'abc-1',
        status: 'SUCCESS',
        response: '全部完成',
        num_turns: 3,
        usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 20, total_tokens: 170 },
      },
    }),
  );
  assert.equal(resEv?.terminal?.status, 'completed');
  assert.equal(resEv?.terminal?.response, '全部完成');
  assert.equal(resEv?.terminal?.usage?.totalTokens, 170);
});

test('AgyDevRunner enforces soft quota warning, concurrency limit, async stream-json lifecycle, cancel, and boot cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-dev-'));
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const fakeScript = path.join(tmpDir, 'fake-agy.mjs');
  fs.writeFileSync(
    fakeScript,
    `
const mode = process.argv.includes('HOLD') ? 'hold' : 'ok';
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-xyz', model: 'gemini-4-neon-xhigh' }));
console.log(JSON.stringify({ event: 'step_update', step: { tool_name: 'write_file', status: 'ok', summary: 'wrote index.ts' } }));
if (mode === 'hold') {
  setTimeout(() => process.exit(0), 30000);
} else {
  setTimeout(() => {
    console.log(JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-xyz',
        status: 'SUCCESS',
        response: 'MVP 已升级为完整版，包含测试。secret=TOP_SECRET_999',
        num_turns: 2,
        usage: { input_tokens: 120, output_tokens: 80, total_tokens: 200 }
      }
    }));
  }, 40);
}
`,
    'utf8',
  );

  let store: DevJobStore | null = null;
  let runner: AgyDevRunner | null = null;
  try {
    // Pre-seed a stale running row to verify boot interruption cleanup
    const preStore = new DevJobStore(dbPath);
    const stale = preStore.createJob({
      actor: 'solo',
      title: '重启前残留',
      prompt: 'old',
      cwd: tmpDir,
      model: 'gemini-4-neon-xhigh',
      permissionMode: 'auto',
      sandbox: false,
    });
    preStore.close();

    store = new DevJobStore(dbPath, { getSecrets: () => ['TOP_SECRET_999'] });
    const cfg = loadConfig(tmpDir);
    cfg.dev.enabled = true;
    cfg.dev.min5hPct = 20;
    cfg.dev.minWeeklyPct = 15;
    cfg.dev.maxConcurrent = 1;

    const finishedJobs: AgyJobRow[] = [];
    const logs: string[] = [];
    runner = new AgyDevRunner({
      rootDir: tmpDir,
      getConfig: () => cfg,
      store,
      onJobFinished: (j) => finishedJobs.push(j),
      execCommand: async (_cli, args) => {
        if (args[0] === 'usage') return { code: 0, stdout: SAMPLE_USAGE_JSON, stderr: '' };
        return { code: 0, stdout: 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n', stderr: '' };
      },
      spawnProcess: (_cli, args, cwd) => {
        const promptArg = args[args.indexOf('-p') + 1] || '';
        const holdFlag = promptArg.includes('HOLD') ? ['HOLD'] : [];
        return spawn(process.execPath, [fakeScript, ...holdFlag], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      },
    });
    runner.on('job_log', (ev: { line: string }) => logs.push(ev.line));

    assert.equal(store.getJob(stale.id)?.status, 'interrupted');

    // 1) Below 5h threshold (14.5% < 20%) returns soft warning without starting
    const warnRes = await runner.startJob({
      actor: 'solo',
      title: '做个小工具',
      prompt: '目标：构建 CLI',
      cwd: 'my-tool',
      notifyTargetKey: 'private:88888',
    });
    assert.equal(warnRes.started, false);
    assert.equal(warnRes.belowThreshold, true);
    assert.ok(warnRes.warning?.includes('14.5%'));
    assert.equal(runner.getStatus().runningCount, 0);

    // 2) ignoreQuotaWarning=true launches asynchronously (including any absolute cwd)
    const customDir = path.join(tmpDir, 'external-repo');
    const okRes = await runner.startJob({
      actor: 'solo',
      title: '做个小工具',
      prompt: '目标：构建 CLI',
      cwd: customDir,
      notifyTargetKey: 'private:88888',
      ignoreQuotaWarning: true,
    });
    assert.equal(okRes.started, true);
    assert.equal(fs.existsSync(customDir), true);

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('agy job timeout')), 5000);
      const check = setInterval(() => {
        if (finishedJobs.length >= 1) {
          clearInterval(check);
          clearTimeout(t);
          resolve();
        }
      }, 20);
    });

    const done = finishedJobs[0];
    assert.equal(done.status, 'completed');
    assert.equal(done.conversationId, 'conv-xyz');
    assert.equal(done.usage.totalTokens, 200);
    assert.equal(done.summary.includes('TOP_SECRET_999'), false);
    assert.ok(logs.some((l) => l.includes('write_file')));

    // 3) Concurrency limit + cancel
    const holdRes = await runner.startJob({
      actor: 'webui',
      title: '长任务',
      prompt: 'HOLD until canceled',
      ignoreQuotaWarning: true,
    });
    assert.equal(holdRes.started, true);
    const blocked = await runner.startJob({
      actor: 'webui',
      title: '并发第二个',
      prompt: 'second',
      ignoreQuotaWarning: true,
    });
    assert.equal(blocked.started, false);
    assert.equal(blocked.runningJobs?.length, 1);

    assert.equal(runner.cancelJob(holdRes.job.id), true);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('cancel timeout')), 5000);
      const check = setInterval(() => {
        if (finishedJobs.length >= 2) {
          clearInterval(check);
          clearTimeout(t);
          resolve();
        }
      }, 20);
    });
    assert.equal(finishedJobs[1].status, 'canceled');
  } finally {
    runner?.stop();
    store?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dev stdio MCP server exposes the 5 agy tools via JSON-RPC', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'dev', 'mcp-server.ts')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, QQ_COMPANION_ROOT: ROOT },
  });
  const rl = readline.createInterface({ input: child.stdout });
  const replies: Array<Record<string, unknown>> = [];
  rl.on('line', (line) => {
    try { replies.push(JSON.parse(line) as Record<string, unknown>); } catch {}
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dev MCP timeout')), 5000);
    const check = setInterval(() => {
      if (replies.length >= 2) {
        clearInterval(check);
        clearTimeout(timer);
        resolve();
      }
    }, 25);
  });

  child.kill();
  const listRes = replies.find((r) => r.id === 2)?.result as { tools: Array<{ name: string }> };
  assert.deepEqual(
    listRes.tools.map((t) => t.name).sort(),
    ['agy_cancel', 'agy_list', 'agy_run', 'agy_status', 'agy_usage'],
  );
});
