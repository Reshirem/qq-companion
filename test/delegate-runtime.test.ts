import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { NativeApiBrain } from '../src/runtime/drivers/native-brain.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import { loadConfig } from '../src/config.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { LifeStore } from '../src/life/store.ts';

function folder(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function shell(rootDir: string, command: string, signal?: AbortSignal, timeoutSec = 20) {
  const brain = new NativeApiBrain({
    rootDir, slot: 'delegate-1', getProvider: () => undefined, providerId: '', model: '',
    reasoningEffort: 'high', systemPrompt: '', roleName: '', coreBytes: 0, roleBytes: 0, coreOverBudget: false,
  });
  const res = await brain['executeHostTool']('shell_pwsh', { command, timeoutSec }, 'trusted', signal);
  const first = res.content[0];
  assert.equal(first.type, 'text');
  return { ...JSON.parse(first.text), isError: Boolean(res.isError) };
}

const windows = { skip: process.platform !== 'win32' };
test('#5.2: shell drains both streams past 1 MiB without losing the exit status', windows, async t => {
  const result = await shell(folder(t), "[Console]::Write('x' * 2000000 + 'OUT'); [Console]::Error.Write('y' * 2000000 + 'ERR'); exit 7");
  assert.equal(result.code, 7);
  assert.equal(result.isError, true);
  assert.ok(result.output.length <= 12000);
  assert.match(result.output, /OUT/);
  assert.match(result.output, /ERR/);
});

test('#5.2: inherited pipes cannot block cancellation after the shell exits', windows, async t => {
  const root = folder(t);
  const pidFile = path.join(root, 'child.txt');
  fs.writeFileSync(path.join(root, 'child.js'), "require('fs').writeFileSync('child.txt', String(process.pid));setTimeout(()=>{},8000)");
  const controller = new AbortController();
  const running = shell(root, "Start-Process -NoNewWindow -FilePath '" + process.execPath.replaceAll("'", "''") + "' -ArgumentList child.js", controller.signal);
  for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await delay(50);
  const pid = Number(fs.readFileSync(pidFile));
  assert.ok(pid > 0);
  await delay(500);
  controller.abort();
  try {
    const result = await running;
    assert.match(result.output, /取消/);
  } finally {
    try { process.kill(pid); } catch {}
  }
});

for (const cancel of [true, false]) {
  test('#5.2: shell clears descendants on ' + (cancel ? 'abort' : 'timeout'), windows, async t => {
    const root = folder(t);
    const pidFile = path.join(root, 'child.txt');
    fs.writeFileSync(path.join(root, 'child.js'), "require('fs').writeFileSync('child.txt', String(process.pid));setTimeout(()=>{},20000)");
    const controller = new AbortController();
    const running = shell(root, "& '" + process.execPath.replaceAll("'", "''") + "' child.js", controller.signal, cancel ? 20 : 5);
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await delay(50);
    const pid = Number(fs.readFileSync(pidFile));
    assert.ok(pid > 0);
    let verified = false;
    t.after(() => { if (!verified) try { process.kill(pid); } catch {} });
    if (cancel) controller.abort();
    const result = await running;
    assert.equal(result.isError, true);
    assert.equal(result.code, null);
    assert.match(result.output, cancel ? /取消/ : /超时/);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    verified = true;
  });
}

test('#5.3: external slot distinguishes work, waiting, contention and cancellation without exposing task details', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-slot-'));
  const cfg = loadConfig(rootDir);
  cfg.brain.foreground.engine = 'native';
  cfg.brain.delegate = null;
  const lifeStore = new LifeStore(path.join(rootDir, 'state', 'test.sqlite'));
  let now = 1000;
  const releases: Array<() => void> = [];
  const runner = new LifeRunner({
    rootDir, getConfig: () => cfg, lifeStore, now: () => now,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    getSkillIndexAppendix: () => '',
    brainManager: {
      createEphemeralBrain() {
        let release: () => void;
        return {
          start: async () => {}, stop() {}, getStatus: () => ({}),
          cancelTurn: async () => release(),
          async sendPrompt() {
            await new Promise<void>(resolve => releases.push(release = resolve));
            return { text: '完成', stopReason: 'end_turn' };
          },
        };
      },
    } as unknown as BrainManager,
  });
  t.after(() => { runner.stop(); lifeStore.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const input = { title: '隐私', prompt: '隐私', trustOrigin: 'external' as const, sourceScope: 'group:12345' };
  const start = await runner.startDelegate(input);
  assert.ok(start.started);
  const id = start.task.id;
  now += 1400;
  assert.equal((await runner.startDelegate(input)).started, false);
  const child = await runner.startDelegate({ ...input, parentTaskId: id });
  assert.ok(child.started);
  releases[0]();
  await flush();
  assert.equal((await runner.waitForTask(id, 5))?.status, 'running');
  assert.deepEqual(runner.getStatus().externalDelegate, {
    phase: 'waiting', elapsedMs: 1400, rejectedStarts: 1, activeChildren: 1,
  });
  const cancellation = runner.cancelDelegate(id);
  assert.equal(runner.getStatus().externalDelegate?.phase, 'canceling');
  await cancellation;
  assert.equal((await runner.waitForTask(id))?.status, 'canceled');
  assert.equal((await runner.waitForTask(child.task.id))?.status, 'canceled');
  assert.equal(runner.getStatus().externalDelegate, undefined);
});
