import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildSystemPrompt,
  listRoleCards,
  loadConfig,
  readRoleCardParts,
  snapshotPromptBundle,
} from '../src/config.ts';
import {
  isRoutineDueToday,
  parseConsolidateOutput,
  stripMessageIdAnchors,
  validateScopeRewrite,
  type ConsolidateQQChannelLike,
} from '../src/life/memory-consolidate.ts';
import { rollbackPromptChange, runPromptOptimize } from '../src/life/prompt-optimizer.ts';
import { SoloLifeRunner, type SoloRuntimeFactoryParams } from '../src/life/solo-runner.ts';
import {
  ensureWorkspaceScaffold,
  LifeStore,
  listWorkspaceFiles,
  readWorkspaceFile,
} from '../src/life/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { emptyUsage } from '../src/runtime/llm-providers.ts';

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

    // Failed solo intent requeues once after backoff, then expires and notifies targetKey via reminder
    let fakeNow = Date.now();
    let failNotifyCount = 0;
    const retryStore = new LifeStore(':memory:', { now: () => fakeNow });
    const retryRunner = new SoloLifeRunner({
      rootDir: tmpDir,
      getConfig: () => ({ ...cfg, autonomy: { ...cfg.autonomy, enabled: false } }),
      lifeStore: retryStore,
      retryBaseMs: 1000,
      now: () => fakeNow,
      onThoughtsReady: () => { failNotifyCount += 1; },
      createRuntime: () => ({
        async start() {},
        async sendPrompt() { return { stopReason: 'error', errorText: 'Internal error: missing sequence_number' }; },
        stop() {},
      }),
    });
    try {
      retryRunner.start();
      const job = retryStore.createIntent({
        kind: 'solo',
        title: '构建页游',
        targetKey: 'private:88888',
        allowAgy: true,
        inMinutes: 0,
      });
      assert.equal(retryRunner.checkDueSoloIntent(), true);
      await new Promise((r) => setTimeout(r, 20));
      // First failure -> requeued as pending after backoff, no failure reminder yet
      const afterFirst = retryStore.getIntent(job.id);
      assert.equal(afterFirst?.status, 'pending');
      assert.ok((afterFirst?.dueAt ?? 0) >= fakeNow + 1000);
      assert.equal(failNotifyCount, 0);

      // Advance past backoff and fail a second time -> expired + failure reminder to targetKey
      fakeNow += 2000;
      assert.equal(retryRunner.checkDueSoloIntent(), true);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(retryStore.getIntent(job.id)?.status, 'expired');
      const reminders = retryStore.listIntents({ status: 'pending', kind: 'reminder' });
      assert.equal(reminders.length, 1);
      assert.equal(reminders[0].targetKey, 'private:88888');
      assert.ok(reminders[0].reason.includes('missing sequence_number'));
      assert.equal(failNotifyCount, 1);
    } finally {
      retryRunner.stop();
      retryStore.close();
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

test('dual-file role cards isolate .ext.md, handle empty core/ext cleanly, and snapshotPromptBundle creates collision-free backups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-dual-role-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '测试角.md'), '# 基础卡\n干净设定', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '测试角.ext.md'), '   \n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '双卡角.md'), '# 双卡基础', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '双卡角.ext.md'), '# 双卡扩展', 'utf8');

    const cfg = { ...loadConfig(tmpDir), rolesDir: './roles', activeRole: '测试角' };
    cfg.decisionGate.roleWakeHint = '留意游戏消息';
    const cards = listRoleCards(tmpDir, cfg);
    assert.deepEqual(cards.map((c) => c.name).sort(), ['双卡角', '测试角']);

    const blankExt = readRoleCardParts(tmpDir, cfg, '测试角');
    assert.equal(blankExt.extended, '');
    assert.equal(blankExt.extendedBytes, 0);
    assert.equal(cards.find((c) => c.name === '测试角')?.hasExtended, false);

    // Empty core.md must not emit a leading '---' separator
    const noCorePrompt = buildSystemPrompt(tmpDir, cfg, { includeExtended: true });
    assert.ok(!noCorePrompt.prompt.startsWith('---'));
    assert.ok(noCorePrompt.prompt.includes('干净设定'));

    // Extended card included only when includeExtended: true
    fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '口语化回复。\n', 'utf8');
    const dualCfg = { ...cfg, activeRole: '双卡角' };
    const bgPrompt = buildSystemPrompt(tmpDir, dualCfg, { includeExtended: false });
    const fgPrompt = buildSystemPrompt(tmpDir, dualCfg, { includeExtended: true });
    assert.ok(bgPrompt.prompt.includes('双卡基础'));
    assert.ok(!bgPrompt.prompt.includes('双卡扩展'));
    assert.ok(fgPrompt.prompt.includes('双卡扩展'));
    assert.equal(fgPrompt.hasExtendedRole, true);

    const fixedNow = Date.parse('2026-12-10T15:00:00Z');
    const s1 = snapshotPromptBundle(tmpDir, dualCfg, 'manual', fixedNow);
    const s2 = snapshotPromptBundle(tmpDir, dualCfg, 'manual', fixedNow);
    assert.notEqual(s1.dir, s2.dir);
    for (const file of ['core.md', '双卡角.md', '双卡角.ext.md', 'gate-hint.txt', 'meta.json']) {
      assert.ok(fs.existsSync(path.join(s1.dir, file)), `missing ${file}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LifeStore memory_scope_cursors preserves negative 64-bit nativeId and isRoutineDueToday checks local clock', () => {
  const store = new LifeStore(':memory:');
  try {
    const seeded = store.seedMemoryScopeCursorIfMissing('group:10001', 1_750_000_000);
    assert.equal(seeded.lastNativeId, '');
    const saved = store.saveMemoryScopeCursor('group:10001', 1_750_000_050, '-9223372036854775001');
    assert.equal(saved.lastNativeId, '-9223372036854775001');
    assert.equal(store.seedMemoryScopeCursorIfMissing('group:10001', 1_760_000_000).lastUnixSec, 1_750_000_050);

    const early = new Date(2026, 11, 10, 3, 59).getTime();
    const onTime = new Date(2026, 11, 10, 4, 0).getTime();
    assert.equal(isRoutineDueToday({ enabled: false, time: '04:00' }, '', onTime), false);
    assert.equal(isRoutineDueToday({ enabled: true, time: '04:00' }, '', early), false);
    assert.equal(isRoutineDueToday({ enabled: true, time: '04:00' }, '', onTime), true);
    assert.equal(isRoutineDueToday({ enabled: true, time: '04:00' }, '2026-12-10', onTime), false);
  } finally {
    store.close();
  }
});

test('SoloLifeRunner runs memory_consolidate with no_tools guard, whitelist filter, anti-truncation safety, and external provider option', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-routine-mem-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let cfg = loadConfig(tmpDir);
  cfg.autonomy.enabled = false;
  cfg.autonomy.readOnlyGuard = false; // Must still force no_tools for fixed routines
  cfg.dev.enabled = true;
  cfg.memory.enabled = true;
  cfg.qq.allowAllWhenEmpty = true;
  cfg.autonomy.routines.memory_consolidate.useGroupWhitelist = false;

  const lifeStore = new LifeStore(dbPath);
  const evalStore = new EvalStore(dbPath);
  const memoryStore = new MemoryStore({ rootDir: tmpDir, dbPath, getConfig: () => cfg });

  try {
    memoryStore.writeDoc('group:10001', `# 群聊笔记：10001\n\n${'- 旧记录内容用于触发体积保护检查。\n'.repeat(18)}`);
    lifeStore.saveMemoryScopeCursor('group:10001', 1000, '10');
    lifeStore.saveMemoryScopeCursor('group:10002', 1000, '20');
    evalStore.recordTurn({
      turnId: 'w-1',
      sessionId: 's1',
      trigger: 'webui',
      model: 'grok-4.7',
      reasoningEffort: 'low',
      roleName: '',
      promptPreview: '帮我记住我最近改喝乌龙茶了',
      assistantText: '记下啦，乌龙茶。',
      thinkingText: '',
      toolCalls: [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 200,
      usage: emptyUsage(),
    });

    const messagesByScope: Record<string, Array<{ nativeId: string; unixSec: number; message: { messageId: string; userId: string; sender: string; text: string; time: number } }>> = {
      'group:10001': [{ nativeId: '11', unixSec: 1050, message: { messageId: 'id:11', userId: '20001', sender: '甲', text: '周五去吃火锅', time: 1_050_000 } }],
      'group:10002': [{ nativeId: '21', unixSec: 1060, message: { messageId: 'id:21', userId: '20002', sender: '乙', text: '周末打怪猎', time: 1_060_000 } }],
    };
    const fakeQQ: ConsolidateQQChannelLike = {
      isKeyAllowed: () => true,
      listConversations: (p) => ({
        conversations: p?.kind === 'group' ? [{ key: 'group:10001' }, { key: 'group:10002' }] : [],
      }),
      readScopeMessagesSince: async (key, cursor) =>
        (messagesByScope[key] || []).filter((m) => m.unixSec > cursor.afterUnixSec),
    };

    const spawned: SoloRuntimeFactoryParams[] = [];
    const responses = new Map<string, string>([
      ['group:10001', JSON.stringify({ scopeContent: '# 群聊笔记：10001\n\n- 周五去吃火锅\n…其余同上', peopleSections: {}, diaryLines: [], summary: '懒省事截断' })],
      ['group:10002', JSON.stringify({ scopeContent: '# 群聊笔记：10002\n\n- 2026-12-10: 周末打怪猎 (id:21)', peopleSections: { '99999': { scopeNote: '伪造用户' } }, diaryLines: [], summary: '伪造发言人' })],
      ['self', JSON.stringify({ scopeContent: '# 自我笔记\n\n- 2026-12-10: 号主最近改喝乌龙茶', peopleSections: {}, diaryLines: [], summary: '更新饮茶偏好' })],
    ]);

    const runner = new SoloLifeRunner({
      rootDir: tmpDir,
      getConfig: () => cfg,
      lifeStore,
      memoryStore,
      qqChannel: fakeQQ,
      evalStore,
      createRuntime: (params) => {
        spawned.push(params);
        const ee = new EventEmitter();
        return Object.assign(ee, {
          async start() {},
          async sendPrompt(userPrompt: string) {
            const key = userPrompt.includes('group:10001') ? 'group:10001' : userPrompt.includes('group:10002') ? 'group:10002' : 'self';
            return { text: responses.get(key) || '{"scopeContent":null,"peopleSections":{},"diaryLines":[],"summary":"无"}', stopReason: 'end_turn' };
          },
          stop() {},
        });
      },
    });

    // 1. Grok ACP path: verifies no_tools bundle, rejects lazy omission & unknown userId without advancing cursors, updates self.md
    const r1 = await runner.runRoutineNow('memory_consolidate');
    assert.ok(spawned.length >= 3);
    const mcpJson = JSON.parse(fs.readFileSync(path.join(spawned[0].pluginDir, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(mcpJson.mcpServers, {});
    const hookScript = fs.readFileSync(path.join(spawned[0].pluginDir, 'hooks', 'read-only-guard.mjs'), 'utf8');
    assert.ok(hookScript.includes('decision') && hookScript.includes('deny'));
    assert.equal(lifeStore.getMemoryScopeCursor('group:10001')?.lastNativeId, '10');
    assert.equal(lifeStore.getMemoryScopeCursor('group:10002')?.lastNativeId, '20');
    assert.ok(memoryStore.readRawRel('self.md').includes('乌龙茶'));
    assert.equal(r1.status, 'ok');
    assert.ok(r1.error.includes('部分失败'));
    assert.ok(r1.error.includes('group:10001'));
    assert.ok(r1.error.includes('group:10002'));

    // 2. External provider path + sentinel-block protocol + reasoningEffort/max_tokens step-down + finish_reason=length truncation guard
    memoryStore.writeDoc('group:10002', '# 群聊笔记：10002\n\n- 旧事项\n');
    cfg = {
      ...cfg,
      llmProviders: {
        providers: [{
          id: 'custom-llm',
          name: 'Custom LLM',
          preset: 'custom',
          baseUrl: 'http://127.0.0.1:9999/v1',
          systemOneUrl: '',
          apiKey: 'test-key-123456',
          apiKeyEnv: '',
        }],
      },
      autonomy: {
        ...cfg.autonomy,
        routines: {
          ...cfg.autonomy.routines,
          memory_consolidate: {
            ...cfg.autonomy.routines.memory_consolidate,
            providerId: 'custom-llm',
            model: 'fast-note-model',
            reasoningEffort: 'low',
            useGroupWhitelist: true,
            groups: ['10002'],
          },
        },
      },
    };

    // First external run returns finish_reason='length' -> must abort write, keep cursor at '20', and record thinkingText/reasoningTokens
    let simulateLengthTruncation = true;
    const seenRequestBodies: Array<Record<string, unknown>> = [];
    const seenPrompts: string[] = [];
    const extRunner = new SoloLifeRunner({
      rootDir: tmpDir,
      getConfig: () => cfg,
      lifeStore,
      memoryStore,
      qqChannel: fakeQQ,
      evalStore,
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> & { messages: Array<{ content: string }> };
        seenRequestBodies.push(body);
        if (simulateLengthTruncation) {
          return new Response(
            JSON.stringify({
              choices: [{
                finish_reason: 'length',
                message: {
                  reasoning_content: '思考了太久把配额吃光了',
                  content: '<<<SUMMARY>>>\n半截输出\n<<<SCOPE>>>\n# 群聊笔记：10002',
                },
              }],
              usage: {
                prompt_tokens: 9000,
                completion_tokens: 32768,
                completion_tokens_details: { reasoning_tokens: 32750 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        // Exercise HTTP 400 fallback for unsupported reasoning_effort and oversized max_tokens (32768 -> 16384 -> 8192)
        if (body.reasoning_effort !== undefined) {
          return new Response('{"error":"unknown parameter reasoning_effort"}', { status: 400 });
        }
        if (Number(body.max_tokens) > 8192) {
          return new Response('{"error":"max_tokens must be <= 8192"}', { status: 400 });
        }
        seenPrompts.push(body.messages[1].content);
        return new Response(
          JSON.stringify({
            choices: [{
              finish_reason: 'stop',
              message: {
                reasoning_content: '提炼怪猎约定与人物印象',
                content: [
                  '<<<SUMMARY>>>',
                  '记录怪猎约定',
                  '<<<SCOPE>>>',
                  '# 群聊笔记：10002',
                  '',
                  '- 旧事项',
                  '- 2026-12-10: 周末打"怪猎" C:\\Games\\MH (id:7718082256134749278)(id:7718081271024473456)',
                  '<<<PERSON:20002|impression>>>',
                  '动作游戏常客 (id:7718082256134749278)',
                  '<<<PERSON:20002|note>>>',
                  '爱打"怪猎" [id:7718081271024473456]',
                  '<<<END>>>',
                ].join('\n'),
              },
            }],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 420,
              completion_tokens_details: { reasoning_tokens: 300 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const rTrunc = await extRunner.runRoutineNow('memory_consolidate');
    assert.equal(rTrunc.status, 'error');
    assert.ok(rTrunc.error.includes('截断'));
    assert.equal(seenRequestBodies[0].max_tokens, 32768);
    assert.equal(seenRequestBodies[0].reasoning_effort, 'low');
    assert.equal(lifeStore.getMemoryScopeCursor('group:10002')?.lastNativeId, '20');

    simulateLengthTruncation = false;
    seenRequestBodies.length = 0;
    const r2 = await extRunner.runRoutineNow('memory_consolidate');
    assert.equal(r2.status, 'ok');
    // 1st attempt: 32768 + low -> 400 strip effort; 2nd: 32768 -> 400 step to 16384; 3rd: 16384 -> 400 step to 8192; 4th: 8192 -> 200
    assert.deepEqual(
      seenRequestBodies.map((b) => [b.max_tokens, b.reasoning_effort ?? '']),
      [
        [32768, 'low'],
        [32768, ''],
        [16384, ''],
        [8192, ''],
      ],
    );
    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0].includes('group:10002'));
    assert.ok(!seenPrompts[0].includes('[id:'));
    assert.equal(lifeStore.getMemoryScopeCursor('group:10002')?.lastNativeId, '21');
    assert.equal(lifeStore.getMemoryScopeCursor('group:10001')?.lastNativeId, '10');
    const savedScope = memoryStore.readRawRel('scopes/group-10002.md');
    const savedPerson = memoryStore.readRawRel('people/20002.md');
    assert.ok(savedScope.includes('周末打"怪猎" C:\\Games\\MH'));
    assert.ok(!savedScope.includes('id:7718'));
    assert.ok(savedPerson.startsWith('---\nname: 乙\n---\n'));
    assert.ok(savedPerson.includes('爱打"怪猎"'));
    assert.ok(savedPerson.includes('动作游戏常客'));
    assert.ok(!savedPerson.includes('id:7718'));
    const backupDirs = fs.readdirSync(path.join(tmpDir, 'state', 'memory-backups'));
    assert.ok(backupDirs.length >= 1);
    const consolidateTurns = evalStore.listTurns({ trigger: 'memory-consolidate' }).items;
    assert.ok(consolidateTurns.length >= 2);
    assert.equal(consolidateTurns[0].thinkingText, '提炼怪猎约定与人物印象');
    assert.equal(consolidateTurns[0].usage.reasoningTokens, 300);
  } finally {
    memoryStore.close();
    lifeStore.close();
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseConsolidateOutput parses zero-escape sentinel blocks, strips think/code wrappers, rejects truncated or malformed headers, and stays compatible with legacy JSON', () => {
  // 1. Unchanged fast-path inside <think> and outer fence
  const unchanged = parseConsolidateOutput(
    '<think>无需更新</think>\n```text\n<<<SUMMARY>>>\n无新增长期信息\n<<<SCOPE>>>\nUNCHANGED\n<<<END>>>\n```',
  );
  assert.equal(unchanged.scopeContent, null);
  assert.deepEqual(unchanged.peopleSections, {});
  assert.deepEqual(unchanged.diaryLines, []);
  assert.equal(unchanged.summary, '无新增长期信息');

  // 2. Multi-line raw quotes, backslashes, DELETE person note, and diary lines
  const rich = parseConsolidateOutput([
    '<<<SUMMARY>>>',
    '整理群梗与旧事归档',
    '<<<SCOPE>>>',
    '# 会话笔记：group:10002',
    '',
    '- 原话含双引号 "hello" 与路径 D:\\Work\\test，无需 JSON 转义',
    '<<<PERSON:20002|impression>>>',
    'UNCHANGED',
    '<<<PERSON:20002|note>>>',
    'DELETE',
    '<<<DIARY>>>',
    '- 2026-11-20 [group:10002]: 旧活动完结',
    'NONE',
    '<<<END>>>',
  ].join('\n'));
  assert.ok(rich.scopeContent?.includes('"hello" 与路径 D:\\Work\\test'));
  assert.deepEqual(rich.peopleSections, { '20002': { scopeNote: null } });
  assert.deepEqual(rich.diaryLines, ['- 2026-11-20 [group:10002]: 旧活动完结']);

  // 3. Missing <<<END>>> (truncated output) and malformed <<<PERSON:nickname|note>>> must throw
  assert.throws(
    () => parseConsolidateOutput('<<<SUMMARY>>>\n半截\n<<<SCOPE>>>\n# 笔记\n- 条目'),
    /缺少 <<<END>>>/,
  );
  assert.throws(
    () => parseConsolidateOutput('<<<SUMMARY>>>\n错头\n<<<SCOPE>>>\nUNCHANGED\n<<<PERSON:小明|note>>>\n内容\n<<<END>>>'),
    /无效分块头/,
  );

  // 4. Legacy JSON fallback remains intact and strips message ID anchors
  const legacy = parseConsolidateOutput(
    '{"scopeContent":"# 笔记\\n- 公告 18969518 已发 (id:7718082256134749278)(id:7718081271024473456)。","peopleSections":{},"diaryLines":["2026-12-10 [group:10002]: 旧事 （id:7718082256134749278）"],"summary":"兼容旧JSON"}',
  );
  assert.equal(legacy.scopeContent, '# 笔记\n- 公告 18969518 已发。');
  assert.deepEqual(legacy.diaryLines, ['2026-12-10 [group:10002]: 旧事']);
  assert.equal(legacy.summary, '兼容旧JSON');

  // 5. stripMessageIdAnchors preserves ordinary numbers while validateScopeRewrite uses stripped baseline
  assert.equal(
    stripMessageIdAnchors('- 2026-12-14: 公告 18969518，来源 gameID535 (id:7717958049527806206, id:7717958121157872658)。'),
    '- 2026-12-14: 公告 18969518，来源 gameID535。',
  );
  const idHeavyPrev = '# 会话笔记：group:10002\n\n' + Array.from(
    { length: 12 },
    (_, i) => `- 2026-12-11: 条目${i + 1}保留事实 (id:77180000000000000${10 + i})(id:77180000000000000${30 + i})(id:77180000000000000${50 + i})`,
  ).join('\n');
  const cleanedNext = stripMessageIdAnchors(idHeavyPrev);
  assert.ok(Buffer.byteLength(cleanedNext, 'utf8') < Buffer.byteLength(idHeavyPrev, 'utf8') * 0.6);
  assert.equal(validateScopeRewrite(idHeavyPrev, cleanedNext, 6144, false).ok, true);
  assert.equal(validateScopeRewrite(idHeavyPrev, '# 会话笔记：group:10002\n\n- 2026-12-11: 只剩一条', 6144, false).ok, false);
});

test('runPromptOptimize enforces thresholds and proposal guards, auto-applies with full backup, rolls back cleanly, and blocks re-applying rolled-back patch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-routine-opt-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '口语化聊天。\n重活派后台。\n重复句\n重复句\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n爱聊游戏。', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), '', 'utf8');

  let cfg = { ...loadConfig(tmpDir), rolesDir: './roles', activeRole: '小测' };
  const secret = 'sk-secret-do-not-write-123456';
  const lifeStore = new LifeStore(dbPath);
  const evalStore = new EvalStore(dbPath);

  const addGroupTurn = (
    idx: number,
    overrides: Partial<{
      trigger: Parameters<EvalStore['recordTurn']>[0]['trigger'];
      model: string;
      reasoningEffort: string;
      promptPreview: string;
      assistantText: string;
      toolCalls: Array<{ id: string; name: string; status: string; inputPreview?: string; error?: string }>;
    }> = {},
  ) =>
    evalStore.recordTurn({
      turnId: `t-${idx}`,
      sessionId: 'main',
      trigger: overrides.trigger ?? 'qq-p2',
      model: overrides.model ?? 'grok-4.7',
      reasoningEffort: overrides.reasoningEffort ?? 'low',
      roleName: '小测',
      promptPreview: overrides.promptPreview ?? `群聊消息 ${idx}`,
      assistantText: overrides.assistantText ?? `回复 ${idx}`,
      thinkingText: '',
      toolCalls: overrides.toolCalls ?? [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 300,
      usage: emptyUsage(),
    });

  try {
    addGroupTurn(1);
    addGroupTurn(2);
    let modelCalls = 0;

    // 1. First auto run seeds baseline cursor with 0 LLM calls
    const first = await runPromptOptimize({
      rootDir: tmpDir,
      mode: 'auto',
      getConfig: () => cfg,
      setConfig: (n) => { cfg = n; },
      getSecrets: () => [secret],
      lifeStore,
      evalStore,
      invokeModel: async () => { modelCalls += 1; return { ok: true, text: '{}' }; },
    });
    assert.equal(first.status, 'skipped');
    assert.equal(modelCalls, 0);

    // 2. decision-gate turns are excluded from optimization count and sampling; fewer than 15 real turns still skips
    for (let i = 0; i < 20; i += 1) {
      addGroupTurn(100 + i, {
        trigger: 'decision-gate',
        model: 'muse-ember-1.1',
        reasoningEffort: 'minimal',
        promptPreview: `门禁上下文 ${i}`,
        assistantText: '[拦截] action=ignore',
      });
    }
    const t3 = addGroupTurn(3, {
      trigger: 'qq-p1',
      model: 'opencode-go--muse-ember-1.1-free',
      reasoningEffort: 'max',
      assistantText: '群里回完哥哥了，先收住。',
      toolCalls: [
        { id: 'c1', name: 'qq__qq_get_conversation_history', status: 'completed', inputPreview: '{"key":"group:10001"}' },
        {
          id: 'c2',
          name: 'qq__qq_send_message',
          status: 'completed',
          inputPreview: JSON.stringify({
            variant: 'UseTool',
            tool_name: 'qq__qq_send_message',
            tool_input: {
              key: 'group:10001',
              messages: [{ text: '哥哥我看到啦' }, { text: '等下一起打' }],
            },
          }),
        },
      ],
    });
    const t4 = addGroupTurn(4, {
      trigger: 'qq-p2',
      model: 'grok-4.7',
      reasoningEffort: 'low',
      toolCalls: [
        {
          id: 'c3',
          name: 'qq__qq_send_message',
          status: 'completed',
          // Legacy 300-char truncated JSON fallback
          inputPreview:
            '{"variant":"UseTool","tool_name":"qq__qq_send_message","tool_input":{"key":"group:10001","messages":[{"text":"这波确实离谱，而且后面被截断了一半',
        },
      ],
    });
    const t5 = addGroupTurn(5, {
      trigger: 'qq-p1',
      model: 'grok-4.7',
      reasoningEffort: 'low',
      toolCalls: [
        {
          id: 'c4',
          name: 'qq__qq_send_card',
          status: 'completed',
          inputPreview: JSON.stringify({ key: 'group:10001', mode: 'link', title: '测试链接' }),
        },
        {
          id: 'c5',
          name: 'qq__qq_handle_friend_request',
          status: 'completed',
          inputPreview: JSON.stringify({ approve: true, remark: '新群友' }),
        },
      ],
    });
    const eligibleCheck = evalStore.listTurnsForOptimization({ afterId: 2, sinceReviewUpdatedAt: 0, limit: 120 });
    assert.deepEqual(eligibleCheck.newTurns.map((t) => t.id), [t3.id, t4.id, t5.id]);

    const tooFew = await runPromptOptimize({
      rootDir: tmpDir,
      mode: 'auto',
      getConfig: () => cfg,
      setConfig: (n) => { cfg = n; },
      getSecrets: () => [secret],
      lifeStore,
      evalStore,
      invokeModel: async () => { modelCalls += 1; return { ok: true, text: '{}' }; },
    });
    assert.equal(tooFew.status, 'skipped');
    assert.equal(modelCalls, 0);

    // 3. Manual run passes model tags + parsed QQ outbound actions (excl. decision-gate), filters invalid proposals, auto-applies valid add onto empty .ext.md + records code_note, creates full backup (incl. core.md), triggers reload once
    const validExtLine = '- 互动时保持轻快自然的节奏。';
    const proposalPayload = JSON.stringify({
      summary: '过滤坏提案并补充扩展锚点',
      proposals: [
        // Forged ID -> rejected
        { target: 'core', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [9991, 9992, 9993], title: '伪造', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: '伪造规则' },
        // < 3 recurring evidence -> rejected
        { target: 'core', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id], title: '不足三次', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: '不足三次规则' },
        // Fake owner_review on unreviewed group turn -> rejected
        { target: 'core', op: 'add', sourceKind: 'owner_review', evidenceTurnIds: [t3.id], title: '假标评', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: '假标评规则' },
        // Non-unique find -> rejected
        { target: 'core', op: 'refine', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id, t5.id], title: '不唯一', rationale: 'r', antiPatternCheck: 'ok', find: '重复句', replace: '单一句' },
        // Core leak of group ID / 6+ digits / secret -> rejected
        { target: 'core', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id, t5.id], title: '含群号', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: '在 group:123456 里安静些' },
        { target: 'core', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id, t5.id], title: '含密钥', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: `密钥 ${secret}` },
        // Over-budget gate_hint -> rejected
        { target: 'gate_hint', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id, t5.id], title: '超预算', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: '超'.repeat(650) },
        // Valid add onto empty 0 B .ext.md -> accepted & applied
        { target: 'role_ext', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id, t5.id], title: '补扩展节奏', rationale: '三次复现', antiPatternCheck: '正向表述', find: '', replace: validExtLine },
        // Valid read-only code_note -> accepted as status='note'
        { target: 'code_note', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t3.id, t4.id, t5.id], title: '上游偶发超时', rationale: '属网络抖动', antiPatternCheck: '不改提示词', find: '', replace: '建议观察超时阈值' },
      ],
    });
    let reloadCount = 0;
    let capturedUserPrompt = '';
    const applied = await runPromptOptimize({
      rootDir: tmpDir,
      mode: 'manual',
      getConfig: () => cfg,
      setConfig: (n) => { cfg = n; },
      getSecrets: () => [secret],
      lifeStore,
      evalStore,
      invokeModel: async (req) => {
        capturedUserPrompt = req.userPrompt;
        return { ok: true, text: proposalPayload };
      },
      onPromptFilesChanged: () => { reloadCount += 1; },
    });
    assert.ok(capturedUserPrompt.includes('【本批涉及模型】'));
    assert.ok(capturedUserPrompt.includes('grok-4.7(low) (2条)'));
    assert.ok(capturedUserPrompt.includes('opencode-go--muse-ember-1.1-free(max) (1条)'));
    assert.ok(capturedUserPrompt.includes('model=opencode-go--muse-ember-1.1-free(max)'));
    assert.ok(capturedUserPrompt.includes('sent: 发QQ[group:10001]: 哥哥我看到啦 / 等下一起打'));
    assert.ok(capturedUserPrompt.includes('sent: 发QQ[group:10001]: 这波确实离谱，而且后面被截断了一半'));
    assert.ok(capturedUserPrompt.includes('发卡片[group:10001](link:测试链接)'));
    assert.ok(capturedUserPrompt.includes('同意好友申请(新群友)'));
    assert.ok(capturedUserPrompt.includes('note: 群里回完哥哥了，先收住。'));
    assert.ok(!capturedUserPrompt.includes('[decision-gate]'));
    assert.equal(applied.status, 'ok');
    assert.equal(applied.appliedCount, 1);
    assert.equal(applied.noteCount, 1);
    assert.equal(reloadCount, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), 'utf8').trim(), validExtLine);
    const backupDirs = fs.readdirSync(path.join(tmpDir, 'state', 'prompt-backups'));
    assert.equal(backupDirs.length, 1);
    assert.ok(fs.existsSync(path.join(tmpDir, 'state', 'prompt-backups', backupDirs[0], 'core.md')));

    // 4. Rollback restores empty file, marks rolled_back, and prevents re-applying identical patch
    const changes = lifeStore.listPromptChanges({ limit: 10 });
    const appliedRow = changes.find((c) => c.status === 'applied')!;
    let rollbackReloads = 0;
    const rb = await rollbackPromptChange(appliedRow.id, {
      rootDir: tmpDir,
      getConfig: () => cfg,
      setConfig: (n) => { cfg = n; },
      lifeStore,
      isRuntimeBusy: () => false,
      reloadRuntime: async () => { rollbackReloads += 1; },
    });
    assert.equal(rb.ok, true);
    assert.equal(rollbackReloads, 1);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), 'utf8'), '');

    const t6 = addGroupTurn(6);
    const t7 = addGroupTurn(7);
    const t8 = addGroupTurn(8);
    const repeat = await runPromptOptimize({
      rootDir: tmpDir,
      mode: 'manual',
      getConfig: () => cfg,
      setConfig: (n) => { cfg = n; },
      getSecrets: () => [secret],
      lifeStore,
      evalStore,
      invokeModel: async () => ({
        ok: true,
        text: JSON.stringify({
          summary: '尝试重复已回滚改动',
          proposals: [
            { target: 'role_ext', op: 'add', sourceKind: 'recurring_pattern', evidenceTurnIds: [t6.id, t7.id, t8.id], title: '重复', rationale: 'r', antiPatternCheck: 'ok', find: '', replace: validExtLine },
          ],
        }),
      }),
    });
    assert.equal(repeat.appliedCount, 0);
  } finally {
    lifeStore.close();
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
