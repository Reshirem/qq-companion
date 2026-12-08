import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';
import { SoloLifeRunner, type SoloRuntimeFactoryParams } from '../src/life/solo-runner.ts';
import {
  ensureWorkspaceScaffold,
  LifeStore,
  listWorkspaceFiles,
  readWorkspaceFile,
} from '../src/life/store.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('LifeStore persists self_state, intents, thoughts, and proactive eligibility/cooldown rules', () => {
  let now = Date.parse('2026-12-07T08:00:00Z');
  const store = new LifeStore(':memory:', { now: () => now });
  const cfg = loadConfig(os.tmpdir());
  cfg.qq.ownerQQ = '88888';
  cfg.autonomy.proactiveAllowPrivate = true;
  cfg.autonomy.proactiveAllowGroups = ['60001'];
  cfg.autonomy.proactiveCooldownMin = 120;
  cfg.autonomy.maxDailyProactivePerKey = 2;
  cfg.autonomy.requireReplyBeforeFollowup = true;

  try {
    // 1. Self state round-trip
    assert.equal(store.getState().statusText, '');
    const st = store.updateState({ statusText: '刚翻完新游戏口碑', focus: '独立游戏', updatedBy: 'solo' });
    assert.equal(st.statusText, '刚翻完新游戏口碑');
    assert.equal(st.focus, '独立游戏');
    assert.equal(st.updatedBy, 'solo');

    // 2. Intents priority & solo separation
    const soloIntent = store.createIntent({ kind: 'solo', title: '查下周末发售表', inMinutes: 10, createdBy: 'foreground' });
    const followup = store.createIntent({ kind: 'followup', title: '问阿明面试咋样', targetKey: 'private:50001', inMinutes: 5 });
    const reminder = store.createIntent({ kind: 'reminder', title: '喊哥哥打本', targetKey: 'private:88888', inMinutes: 5 });
    assert.equal(store.claimNextDueIntent({ nowMs: now }), null);

    now += 10 * 60_000;
    // Foreground claims reminder before followup, ignores solo
    const c1 = store.claimNextDueIntent({ soloOnly: false, nowMs: now });
    assert.equal(c1?.id, reminder.id);
    assert.equal(c1?.status, 'triggered');
    const c2 = store.claimNextDueIntent({ soloOnly: false, nowMs: now });
    assert.equal(c2?.id, followup.id);
    assert.equal(store.claimNextDueIntent({ soloOnly: false, nowMs: now }), null);

    // Solo claims only solo intent
    const s1 = store.claimNextDueIntent({ soloOnly: true, nowMs: now });
    assert.equal(s1?.id, soloIntent.id);
    store.updateIntentStatus(s1!.id, 'done');
    assert.equal(store.getIntent(s1!.id)?.status, 'done');

    // 3. Proactive whitelist / empty-target fallback / awaiting_reply / cooldown / daily cap
    const blockedGroup = store.checkProactiveEligibility('group:99999', cfg, { nowMs: now });
    assert.equal(blockedGroup.allowed, false);
    assert.equal(blockedGroup.reason, 'group_not_whitelisted');

    const okGroup = store.checkProactiveEligibility('group:60001', cfg, { nowMs: now });
    assert.equal(okGroup.allowed, true);
    assert.equal(okGroup.resolvedKey, 'group:60001');

    const fallbackOwner = store.checkProactiveEligibility('', cfg, { nowMs: now });
    assert.equal(fallbackOwner.allowed, true);
    assert.equal(fallbackOwner.resolvedKey, 'private:88888');

    // Recording a proactive send locks awaiting_reply until incoming message clears it
    store.recordProactiveSent('group:60001', 'share', now);
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now + 1000 }).reason, 'awaiting_reply');

    store.markIncomingReply('group:60001');
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now + 60_000 }).reason, 'cooldown');

    now += 121 * 60_000;
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now }).allowed, true);

    store.recordProactiveSent('group:60001', 'share', now);
    store.markIncomingReply('group:60001');
    now += 121 * 60_000;
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now }).reason, 'daily_cap');

    // 4. Thought expiration & claim
    const expired = store.pushThought({ summary: '过期的想法', targetKey: 'private:88888', ttlHours: 0.25 });
    const fresh = store.pushThought({ summary: '新鲜的想法', targetKey: '', mood: '开心', ttlHours: 6 });
    now += 20 * 60_000;
    const claimed = store.claimNextEligibleThought(cfg, { nowMs: now });
    assert.equal(claimed?.thought.id, fresh.id);
    assert.equal(claimed?.thought.status, 'handed_off');
    assert.equal(claimed?.resolvedKey, 'private:88888');
    assert.equal(store.getThought(expired.id)?.status, 'expired');
  } finally {
    store.close();
  }
});

test('workspace file preview lists safe files and blocks path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-ws-'));
  try {
    const ws = path.join(tmpDir, 'grok-workspace');
    ensureWorkspaceScaffold(ws);
    fs.writeFileSync(path.join(tmpDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');
    fs.writeFileSync(path.join(ws, 'journal.md'), '今天翻了点游戏资料', 'utf8');
    fs.writeFileSync(path.join(ws, 'projects', 'weekend.md'), '# 周末联机', 'utf8');

    const files = listWorkspaceFiles(ws);
    assert.deepEqual(files.map((f) => f.path).sort(), ['journal.md', 'projects/weekend.md']);
    assert.equal(readWorkspaceFile(ws, 'projects/weekend.md').content, '# 周末联机');
    assert.throws(() => readWorkspaceFile(ws, '../secret.txt'), /无效/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SoloLifeRunner builds isolated solo plugin bundle, prevents overlap, backs off on error, and notifies on new thoughts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-solo-'));
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '# 核心\n测试协议\n', 'utf8');
  const cfg = loadConfig(tmpDir);
  cfg.autonomy.enabled = true;
  cfg.autonomy.readOnlyGuard = true;
  cfg.autonomy.model = 'grok-4.6-relay';
  cfg.autonomy.reasoningEffort = 'medium';

  const store = new LifeStore(':memory:');
  const seenParams: SoloRuntimeFactoryParams[] = [];
  let notified = 0;
  let stopped = 0;
  let mode: 'ok' | 'fail' = 'ok';
  const forwardedEvents: string[] = [];
  let activeSnapshotSeen = false;

  const runner = new SoloLifeRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    lifeStore: store,
    onThoughtsReady: (n) => { notified += n; },
    createRuntime: (params) => {
      seenParams.push(params);
      const bus = new EventEmitter();
      return {
        on: (ev, fn) => bus.on(ev, fn),
        off: (ev, fn) => bus.off(ev, fn),
        getActiveTurn: () => ({ turnId: 'solo-1', promptPreview: 'p', text: 'stream', thinking: '', tools: [], startedAt: 1 }),
        async start() {},
        async sendPrompt(_text, opts) {
          assert.equal(opts?.trigger, 'solo-life');
          bus.emit('turn_start', { turnId: 'solo-1', promptPreview: 'p' });
          bus.emit('text_delta', { turnId: 'solo-1', text: 'hi' });
          if (runner.getActiveTurn()?.turnId === 'solo-1') activeSnapshotSeen = true;
          if (mode === 'fail') throw new Error('upstream 503');
          store.pushThought({ summary: '看到一款有趣的 indie 游戏', mood: '安利' });
          bus.emit('turn_end', { turnId: 'solo-1', stopReason: 'end_turn' });
          return { text: '记完笔记了，留了个念头。', stopReason: 'end_turn' };
        },
        stop() { stopped += 1; },
      };
    },
  });
  runner.on('solo_turn_start', () => forwardedEvents.push('start'));
  runner.on('solo_text_delta', () => forwardedEvents.push('delta'));
  runner.on('solo_turn_end', () => forwardedEvents.push('end'));

  try {
    const r1 = await runner.runNow('单测触发');
    assert.equal(r1.started, true);
    assert.equal(r1.ok, true);
    assert.equal(r1.thoughtsCreated, 1);
    assert.equal(notified, 1);
    assert.equal(stopped, 1);
    assert.equal(activeSnapshotSeen, true);
    assert.deepEqual(forwardedEvents, ['start', 'delta', 'end']);
    assert.equal(runner.getActiveTurn(), null);
    assert.ok(seenParams[0].pluginDir.endsWith('grok-solo-plugin'));
    assert.ok(seenParams[0].cwd.endsWith('grok-workspace'));
    assert.equal(seenParams[0].model, 'grok-4.6-relay');
    assert.equal(fs.existsSync(path.join(seenParams[0].pluginDir, 'hooks', 'hooks.json')), true);
    const soloMcp = JSON.parse(
      fs.readFileSync(path.join(seenParams[0].pluginDir, '.mcp.json'), 'utf8'),
    ) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(Object.keys(soloMcp.mcpServers).sort(), ['life', 'memory', 'web']);

    // Turning off autonomy.readOnlyGuard removes hooks on next run immediately
    cfg.autonomy.readOnlyGuard = false;
    mode = 'fail';
    const r2 = await runner.runNow('单测失败退避');
    assert.equal(r2.ok, false);
    assert.equal(fs.existsSync(path.join(seenParams[1].pluginDir, 'hooks', 'hooks.json')), false);
    assert.equal(runner.getStatus().consecutiveErrors, 1);
    assert.ok(runner.getStatus().backoffUntil > Date.now() - 1000);

    // Explicit kind='solo' intent still runs on time even when periodic random schedule is disabled
    const quietRunner = new SoloLifeRunner({
      rootDir: tmpDir,
      getConfig: () => ({ ...cfg, autonomy: { ...cfg.autonomy, enabled: false } }),
      lifeStore: store,
      createRuntime: () => ({
        async start() {},
        async sendPrompt() { return { text: '查完了', stopReason: 'end_turn' }; },
        stop() {},
      }),
    });
    try {
      quietRunner.start();
      const dueSolo = store.createIntent({
        kind: 'solo',
        title: '准点自查',
        targetKey: 'private:88888',
        allowAgy: true,
        inMinutes: 0,
        createdBy: 'foreground',
      });
      assert.equal(dueSolo.targetKey, 'private:88888');
      assert.equal(dueSolo.allowAgy, true);
      assert.equal(quietRunner.checkDueSoloIntent(), true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(store.getIntent(dueSolo.id)?.status, 'done');
    } finally {
      quietRunner.stop();
    }

    // When dev.enabled=true and autonomy.readOnlyGuard=false:
    // - non-owner solo intent (allowAgy=false): NO dev MCP AND readOnlyGuard is forced ON (blocks shell/SSH/external writes)
    // - owner solo intent (allowAgy=true): mounts dev MCP AND respects autonomy.readOnlyGuard=false
    const seenMcpKeys: string[][] = [];
    const seenGuards: boolean[] = [];
    const devRunner = new SoloLifeRunner({
      rootDir: tmpDir,
      getConfig: () => ({
        ...cfg,
        autonomy: { ...cfg.autonomy, enabled: false, readOnlyGuard: false },
        dev: { ...cfg.dev, enabled: true },
      }),
      lifeStore: store,
      createRuntime: (p) => {
        const parsed = JSON.parse(fs.readFileSync(path.join(p.pluginDir, '.mcp.json'), 'utf8')) as {
          mcpServers: Record<string, unknown>;
        };
        seenMcpKeys.push(Object.keys(parsed.mcpServers).sort());
        seenGuards.push(fs.existsSync(path.join(p.pluginDir, 'hooks', 'hooks.json')));
        return {
          async start() {},
          async sendPrompt() { return { text: 'ok', stopReason: 'end_turn' }; },
          stop() {},
        };
      },
    });
    try {
      devRunner.start();
      store.createIntent({ kind: 'solo', title: '群友小工具', targetKey: 'group:60001', allowAgy: false, inMinutes: 0 });
      assert.equal(devRunner.checkDueSoloIntent(), true);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(seenMcpKeys[0], ['life', 'memory', 'web']);
      assert.equal(seenGuards[0], true);

      store.createIntent({ kind: 'solo', title: '号主项目', targetKey: 'webui', allowAgy: true, inMinutes: 0 });
      assert.equal(devRunner.checkDueSoloIntent(), true);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(seenMcpKeys[1], ['dev', 'life', 'memory', 'web']);
      assert.equal(seenGuards[1], false);
    } finally {
      devRunner.stop();
    }
  } finally {
    runner.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('life stdio MCP server responds to initialize and exposes the 7 self-life tools', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'life', 'mcp-server.ts')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, QQ_COMPANION_ROOT: ROOT, LIFE_MCP_ACTOR: 'solo' },
  });
  const rl = readline.createInterface({ input: child.stdout });
  const replies: Array<Record<string, unknown>> = [];
  rl.on('line', (line) => {
    try { replies.push(JSON.parse(line) as Record<string, unknown>); } catch {}
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('life MCP timeout')), 5000);
    const check = setInterval(() => {
      if (replies.length >= 2) {
        clearInterval(check);
        clearTimeout(timer);
        resolve();
      }
    }, 30);
  });

  child.kill();
  const init = replies.find((r) => r.id === 1)?.result as Record<string, unknown>;
  assert.equal((init.serverInfo as Record<string, unknown>).name, 'life');
  const list = replies.find((r) => r.id === 2)?.result as { tools: Array<{ name: string }> };
  assert.deepEqual(
    list.tools.map((t) => t.name),
    [
      'self_state_get',
      'self_state_update',
      'self_schedule_create',
      'self_schedule_list',
      'self_schedule_cancel',
      'self_thought_push',
      'self_thought_resolve',
    ],
  );
});
