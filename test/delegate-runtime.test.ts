import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { executeHostTool } from '../src/runtime/host-tools.ts';
import { withRouting } from '../src/runtime/routing-config.ts';
import type { BrainProfileConfig } from '../src/runtime/brain.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import { loadConfig } from '../src/config.ts';
import { BackgroundResources } from '../src/life/resources.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { LifeStore } from '../src/life/store.ts';

function folder(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function shell(rootDir: string, command: string, signal?: AbortSignal, timeoutSec = 20) {
  const res = await executeHostTool({ rootDir, slot: 'delegate-1' }, 'shell_pwsh', { command, timeoutSec }, 'trusted', signal);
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
  const pidFile = path.join(root, 'child.json');
  fs.writeFileSync(path.join(root, 'child.js'), `
    const fs = require('node:fs');
    console.log('pipe-ready');
    fs.writeFileSync('starting.json', JSON.stringify([Number(process.argv[2]), process.pid]));
    fs.renameSync('starting.json', 'child.json');
    const poll = setInterval(() => { if (fs.existsSync('release')) clearInterval(poll); }, 25);
    setTimeout(() => clearInterval(poll), 15000).unref();
  `);
  function alive(pid: number) {
    try { process.kill(pid, 0); return true; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw e;
    }
  }
  const controller = new AbortController();
  // Redirecting stdin makes .NET pass the parent's stdout and stderr handles to the hidden child.
  const command = `
    $info = [Diagnostics.ProcessStartInfo]::new('${process.execPath.replaceAll("'", "''")}', "child.js $PID")
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.WorkingDirectory = (Get-Location).Path
    [Diagnostics.Process]::Start($info).Dispose()
  `;
  const running = shell(root, command, controller.signal);
  let child = 0;
  try {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) await delay(25);
    assert.ok(fs.existsSync(pidFile), 'pipe holder did not start');
    const [parent, pid] = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as [number, number];
    child = pid;
    assert.ok(parent > 0 && child > 0);
    while (alive(parent) && Date.now() < deadline) await delay(25);
    assert.ok(!alive(parent), 'PowerShell must have exited before cancellation');
    assert.ok(alive(child), 'child must still hold the inherited pipes');
    const start = performance.now();
    controller.abort();
    const result = await running;
    assert.ok(performance.now() - start < 3000, 'cancellation waited for the child to exit');
    assert.equal(result.code, null);
    assert.equal(result.isError, true);
    assert.match(result.output, /pipe-ready/);
    assert.match(result.output, /取消/);
    assert.ok(alive(child), 'caller returned while the pipe holder was still running');
  } finally {
    controller.abort();
    fs.writeFileSync(path.join(root, 'release'), '');
    for (let i = 0; child && alive(child) && i < 100; i++) await delay(25);
    if (child) assert.ok(!alive(child), 'pipe holder did not exit after release');
    await running;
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

test('#5.3: external slot distinguishes work, waiting, reuse and cancellation without exposing task details', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-slot-'));
  const cfg = loadConfig(rootDir);
  cfg.brain.foreground.engine = 'native';
  cfg.brain.delegate = null;
  const lifeStore = new LifeStore(path.join(rootDir, 'state', 'test.sqlite'));
  let now = 1000;
  const releases: Array<() => void> = [];
  const runner = new LifeRunner({
    resources: new BackgroundResources(() => 2),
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
  assert.equal((await runner.startDelegate(input)).started, true);
  const child = await runner.startDelegate({ ...input, prompt: '查子项', parentTaskId: id });
  assert.ok(child.started);
  releases[0]();
  await flush();
  assert.equal((await runner.waitForTask(id, 5))?.status, 'running');
  assert.deepEqual(runner.getStatus().externalDelegate, {
    phase: 'waiting', elapsedMs: 1400, rejectedStarts: 0, activeChildren: 1,
  });
  const cancellation = runner.cancelDelegate(id);
  assert.equal(runner.getStatus().externalDelegate?.phase, 'canceling');
  await cancellation;
  assert.equal((await runner.waitForTask(id))?.status, 'canceled');
  assert.equal((await runner.waitForTask(child.task.id))?.status, 'canceled');
  assert.equal(runner.getStatus().externalDelegate, undefined);
});

test('#6.5 multiple scopes queue fairly, deduplicate only identical work and cancel a queued tree', async t => {
  const rootDir = folder(t);
  const cfg = loadConfig(rootDir);
  cfg.brain.foreground.engine = 'native';
  cfg.brain.delegate = null;
  const lifeStore = new LifeStore(':memory:');
  const started: number[] = [];
  const pending = new Map<number, () => void>();
  const completed: string[] = [];
  const runner = new LifeRunner({
    resources: new BackgroundResources(() => 2),
    rootDir, getConfig: () => cfg, lifeStore,
    getMcpSnapshot: () => ({mcpServers:{},skills:[],trustedExtensionIds:[]}),
    getSkillIndexAppendix: () => '',
    onDelegateFinished: task => completed.push(task.replyTarget!),
    brainManager: {
      createEphemeralBrain({slot}: {slot:string}) {
        const id = Number(slot.slice('delegate-'.length));
        started.push(id);
        return {
          start: async () => {}, stop() {}, getStatus: () => ({}),
          cancelTurn: async () => pending.get(id)?.(),
          async sendPrompt(prompt: string) {
            if (!prompt.includes('子任务回报')) await new Promise<void>(resolve => pending.set(id,resolve));
            return {text:'完成',stopReason:'end_turn'};
          },
        };
      },
    } as unknown as BrainManager,
  });
  t.after(() => {runner.stop(); lifeStore.close();});
  const run = async (sourceScope: string, prompt='一', parentTaskId?: number) => {
    const out = await runner.startDelegate({sourceScope, title:'图', prompt, trustOrigin:'external', parentTaskId});
    assert.ok(out.started);
    return out.task.id;
  };
  const first = await run('group:10001');
  const second = await run('group:10002');
  assert.equal(await run('group:10001'),first);
  const third = await run('group:10003');
  const child = await run('group:10001','二',first);
  await flush();
  assert.deepEqual(started,[first,second]);
  assert.equal(runner.getStatus().delegateTasks.find(row => row.id === child)?.phase,'queued');
  pending.get(first)!();
  await flush();
  assert.deepEqual(started,[first,second,third]);
  assert.equal(runner.getStatus().delegateTasks.find(row => row.id === first)?.phase,'waiting');
  await runner.cancelDelegate(first);
  assert.equal((await runner.waitForTask(child))?.status,'canceled');
  assert.equal((await runner.waitForTask(first))?.status,'canceled');
  pending.get(second)!();
  pending.get(third)!();
  await Promise.all([runner.waitForTask(second),runner.waitForTask(third)]);
  assert.deepEqual(completed,['group:10002','group:10003']);
  assert.deepEqual(started,[first,second,third]);
});

test('#6.5 background admission shares FIFO, reserves foreground capacity and recovers after cancellation', async () => {
  const resources = new BackgroundResources(() => 2);
  resources.foregroundBusy = () => true;
  const free = await resources.acquire('solo');
  const stop = new AbortController();
  const first = resources.acquire('reflection');
  const canceled = resources.acquire('memory', stop.signal);
  const last = resources.acquire('evolution');
  assert.equal(resources.getStatus().queued, 3);
  stop.abort();
  await assert.rejects(canceled, { name: 'AbortError' });
  free();
  free();
  const end = await first;
  assert.deepEqual(resources.getStatus().kinds, ['reflection']);
  resources.foregroundBusy = () => false;
  const memory = resources.acquire('memory');
  const done = await last;
  assert.deepEqual(resources.getStatus().kinds, ['reflection', 'evolution']);
  end();
  done();
  (await memory)();
  assert.equal(resources.getStatus().active, 0);
});

test('#6.5 single slot handles nested joins and rejects work repeated by an ancestor', async t => {
  const rootDir = folder(t);
  const cfg = loadConfig(rootDir);
  cfg.brain.foreground.engine = 'native';
  cfg.brain.delegate = null;
  const lifeStore = new LifeStore(':memory:');
  const calls: number[] = [];
  const runner = new LifeRunner({
    rootDir, getConfig: () => cfg, lifeStore, resources: new BackgroundResources(() => 1),
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    getSkillIndexAppendix: () => '',
    brainManager: {
      createEphemeralBrain({slot}: {slot: string}) {
        const id = Number(slot.split('-')[1]);
        return {
          start: async () => {}, stop() {}, getStatus: () => ({}),
          async sendPrompt() {
            calls.push(id);
            if (calls.length < 3) {
              const res = await runner.startDelegate({ title: '调查', prompt: String(id + 1), parentTaskId: id });
              if (!res.started) throw Error(res.error);
            } else if (id === 3) {
              const repeat = await runner.startDelegate({ title: '重复', prompt: '1', parentTaskId: id });
              if (repeat.started) throw Error('重复任务');
              return { text: '子项完成', stopReason: 'end_turn' };
            }
            return { text: '完成', stopReason: 'end_turn' };
          },
        };
      },
    } as unknown as BrainManager,
  });
  t.after(() => { runner.stop(); lifeStore.close(); });
  const root = await runner.startDelegate({ title: '调查', prompt: '1' });
  assert.ok(root.started);
  assert.equal((await runner.waitForTask(root.task.id, 2000))?.status, 'completed');
  assert.deepEqual(calls, [1, 2, 3, 2, 1]);
  assert.equal(lifeStore.getDelegateTask(3)?.status, 'completed');
  assert.equal(runner.getStatus().resources.active, 0);
});

test('日常委派使用自己的额度与备用链，实际渠道被记录，续做始终绑定原渠道', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-route-'));
  const initial = loadConfig(rootDir);
  initial.llmProviders.providers = ['one', 'two'].map(id => ({...initial.llmProviders.providers[0], id}));
  const first = {engine:'native', model:'same', providerId:'one', reasoningEffort:'medium'} as const;
  const second = {...first, providerId:'two', reasoningEffort:'high'} as const;
  const cfg = withRouting(initial,{scenes:{delegate:{primary:first,fallbacks:[{profile:second}]}}});
  const lifeStore = new LifeStore(path.join(rootDir, 'state', 'test.sqlite'));
  const calls: Array<[string, string | undefined]> = [];
  const runner = new LifeRunner({
    rootDir, getConfig: () => cfg, lifeStore, getSkillIndexAppendix: () => '',
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    brainManager: {
      createEphemeralBrain({profile,sessionId}:{profile:BrainProfileConfig;sessionId?:string}) {
        return {
          start: async () => {}, stop() {}, getStatus: () => ({sessionId: 'local-' + profile.providerId}),
          async sendPrompt() {
            calls.push([profile.providerId,sessionId]);
            if (profile.providerId === 'one') throw Error('404 model_not_found');
            return { text: '完成', stopReason: 'end_turn' };
          },
        };
      },
    } as unknown as BrainManager,
  });
  t.after(() => { runner.stop(); lifeStore.close(); fs.rmSync(rootDir, {recursive:true,force:true}); });
  const input = { title:'测试', prompt:'查看', trustOrigin:'external' as const,sourceScope:'group:12345' };
  const started = await runner.startDelegate(input);
  assert.ok(started.started);
  const task = await runner.waitForTask(started.task.id);
  assert.equal(task?.status, 'completed');
  assert.equal(task.providerId, 'two');
  assert.equal(task.reasoningEffort, 'high');
  const next = await runner.startDelegate({...input, resumeId: task.id});
  assert.ok(next.started);
  assert.equal((await runner.waitForTask(next.task.id))?.status, 'completed');
  cfg.llmProviders.providers[1].enabled = false;
  assert.equal((await runner.startDelegate({...input, resumeId:task.id})).started,false);
  assert.deepEqual(calls, [['one',undefined],['two',undefined],['two','local-two']]);
});
