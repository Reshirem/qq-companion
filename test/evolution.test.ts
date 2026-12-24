import { scenarios } from '../src/evolution/replay.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSystemPrompt, loadConfig } from '../src/config.ts';
import {
  createNonGitSnapshot,
  ensureIdentityAnchor,
  restoreNonGitSnapshot,
  validateIdentityInvariant,
} from '../src/evolution/identity-anchor.ts';
import { EvolutionRunner } from '../src/evolution/runner.ts';
import { EvolutionStore } from '../src/evolution/store.ts';
import { getGitHead, removeEvolutionWorktree, runGit } from '../src/evolution/worktree.ts';
import { ExtensionRegistry } from '../src/extensions/registry.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { LifeStore } from '../src/life/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { computeRoleHash, normalizeLineEndings, type BrainRuntime, type BrainTurnResult } from '../src/runtime/brain.ts';
import { BrainManager } from '../src/runtime/brain-manager.ts';
import type { AgyUsageSnapshot } from '../src/runtime/drivers/agy-brain.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { handleLifeRoutes } from '../src/web/life-routes.ts';
import { handleSystemRoutes } from '../src/web/system-routes.ts';

test('IdentityAnchor enforces immutable role/owner invariants and snapshots restore non-Git assets atomically', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-anchor-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'roles', '主角色.md'), '# 原始性格\n喜欢打游戏', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '原始核心', 'utf8');

    const anchor = ensureIdentityAnchor(tmpDir, { activeRole: '主角色', ownerQQ: '88888' });
    assert.equal(anchor.lockedRoleName, '主角色');
    assert.equal(anchor.ownerQQ, '88888');
    assert.equal(validateIdentityInvariant(tmpDir, { activeRole: '主角色', ownerQQ: '88888' }).ok, true);
    assert.equal(validateIdentityInvariant(tmpDir, { activeRole: '猫娘', ownerQQ: '88888' }).ok, false);
    assert.equal(validateIdentityInvariant(tmpDir, { activeRole: '主角色', ownerQQ: '99999' }).ok, false);

    const snap = createNonGitSnapshot({ rootDir: tmpDir, runId: 'snap1', rolesDir: './roles', activeRole: '主角色' });
    fs.writeFileSync(path.join(tmpDir, 'roles', '主角色.md'), '# 改坏后的性格', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '改坏后的核心', 'utf8');
    restoreNonGitSnapshot({ rootDir: tmpDir, snapshotDir: snap.snapshotDir });
    assert.equal(fs.readFileSync(path.join(tmpDir, 'roles', '主角色.md'), 'utf8'), '# 原始性格\n喜欢打游戏');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'prompts', 'core.md'), 'utf8'), '原始核心');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EvolutionStore freezes acceptanceCriteria, renders EVOLUTION.md, and EvolutionRunner applies quota circuit-breaker, fallback, and graceful observation extension', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-evo-run-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let now = Date.parse('2026-12-16T04:00:00Z');
  const cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.qq.ownerQQ = '88888';
  cfg.brain.evolution = { engine: 'agy', providerId: '', model: 'claude-opus-5-5-high', reasoningEffort: 'high' };
  cfg.evolution.enabled = true;
  cfg.evolution.reserve5hPct = 25;
  cfg.evolution.reserveWeeklyPct = 20;

  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n初始人设', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '核心指令', 'utf8');
  ensureIdentityAnchor(tmpDir, { activeRole: '小测', ownerQQ: '88888' });

  const evoStore = new EvolutionStore(dbPath, tmpDir);
  const lifeStore = new LifeStore(dbPath, { now: () => now });
  const evalStore = new EvalStore(dbPath);
  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    initialPrompt: { systemPrompt: '核心指令', roleName: '小测', coreBytes: 12, roleBytes: 20, coreOverBudget: false },
    gitCommit: 'abc1234',
    evalStore,
  });

  const lowQuotaSnap: AgyUsageSnapshot = {
    ok: true,
    fetchedAt: now,
    cached: false,
    model: 'claude-opus-5-5-high',
    targetGroupId: '3p',
    thresholds: { min5hPct: 25, minWeeklyPct: 20 },
    groups: [],
    targetGroup: {
      groupId: '3p',
      name: 'Claude / GPT',
      description: '',
      buckets: [],
      pct5h: 12,
      reset5h: new Date(now + 2 * 3600_000).toISOString(),
      reset5hLabel: '14:00',
      pctWeekly: 55,
      resetWeekly: '',
      resetWeeklyLabel: '',
      below5h: true,
      belowWeekly: false,
      belowThreshold: true,
      warningText: 'Claude / GPT 5h 剩余 12% < 预留线 25%',
    },
  };

  let hotReloads = 0;
  const runner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
    onHotReload: async () => { hotReloads += 1; },
    fetchUsageImpl: async () => lowQuotaSnap,
    now: () => now,
  });

  try {
    // 1. Goal persistence & EVOLUTION.md rendering (including single-box text without manual title)
    const gAuto = evoStore.createGoal({ text: '排查一下为什么刚才自主成长会报模型参数冲突，并顺手补一条单测\n顺便优化下提示词' });
    assert.ok(gAuto.title.startsWith('排查一下为什么刚才自主成长会报模型参数冲突'));
    assert.ok(gAuto.title.length <= 37);

    const g1 = evoStore.createGoal({
      title: '给角色新增桌面监控器官',
      kind: 'capability',
      trustOrigin: 'trusted',
      hypothesis: '群友常问我在干嘛，加个只读窗口探针',
      nextStep: '在 extensions/ 创建 SKILL.md',
    });
    assert.ok(fs.existsSync(path.join(tmpDir, 'state', 'EVOLUTION.md')));
    assert.ok(fs.readFileSync(path.join(tmpDir, 'state', 'EVOLUTION.md'), 'utf8').includes('给角色新增桌面监控器官'));

    // 2. Quota circuit-breaker: below 25% with no fallback -> gracefully pauses until resetTime!
    const blocked = await runner.resolveEffectiveBrain({ ignoreQuota: false });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.ok(blocked.reason.includes('12%'));
      assert.ok(blocked.wakeAt > now + 3600_000);
    }

    // 3. Configure fallback brain -> automatically fails over to grok when agy quota is low!
    cfg.brain.fallback = { engine: 'grok', providerId: '', model: 'grok-4.7', reasoningEffort: 'medium' };
    const failover = await runner.resolveEffectiveBrain({ ignoreQuota: false });
    assert.equal(failover.ok, true);
    if (failover.ok) {
      assert.equal(failover.profile.engine, 'grok');
    }

    // 4. Begin hot_reload run (freezes acceptanceCriteria + snapshots role card), enter observing, extend window, then revert cleanly!
    const started = runner.beginRun({
      goalId: g1.id,
      mode: 'hot_reload',
      acceptanceCriteria: '至少 5 个相关回合无报错且复用成功',
      observationMinTurns: 5,
    });
    assert.equal(started.run.acceptanceCriteria, '至少 5 个相关回合无报错且复用成功');

    // Mutate role card during trial
    fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n试用期新性格', 'utf8');
    const observing = await runner.markHotReloadObserving(started.run.id);
    assert.equal(observing.verdict, 'observing');

    // Graceful observation extension (not mechanical revert when scenes are insufficient!)
    const extRes = await runner.reviewRun({
      runId: started.run.id,
      decision: 'extend_window',
      evidence: '过去 24h 仅触发 2 次相关场景且无负面反馈，顺延观察',
      extendHours: 24,
    });
    assert.equal(extRes.run.verdict, 'observing');
    assert.equal(extRes.run.extendedCount, 1);

    // Explicit revert restores pre-trial non-Git role card snapshot & triggers hot-reload!
    const revRes = await runner.reviewRun({
      runId: started.run.id,
      decision: 'revert',
      evidence: '观测期发现语气生硬，撤回试用改动',
    });
    assert.equal(revRes.run.verdict, 'reverted');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'roles', '小测.md'), 'utf8'), '# 小测\n初始人设');
    assert.equal(hotReloads, 1);
  } finally {
    runner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EvolutionRunner anchors initial error cursor baseline to skip legacy errors and /api/evolution/checkpoint supports pace-only updates without goalId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-evo-cursor-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let now = Date.parse('2026-12-16T06:00:00Z');
  const cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.qq.ownerQQ = '88888';
  cfg.brain.evolution = { engine: 'agy', providerId: '', model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' };
  cfg.evolution.enabled = true;
  cfg.evolution.autoTriggerOnErrors = 3;
  cfg.evolution.allowCuriosityProactive = false;

  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n测试角色', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '核心指令', 'utf8');
  ensureIdentityAnchor(tmpDir, { activeRole: '小测', ownerQQ: '88888' });

  const evoStore = new EvolutionStore(dbPath, tmpDir);
  const lifeStore = new LifeStore(dbPath, { now: () => now });
  const evalStore = new EvalStore(dbPath);
  const extensionRegistry = new ExtensionRegistry(tmpDir);
  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    initialPrompt: { systemPrompt: '核心指令', roleName: '小测', coreBytes: 12, roleBytes: 20, coreOverBudget: false },
    gitCommit: 'abc1234',
    evalStore,
  });

  const recordFailedTurn = (idx: number) =>
    evalStore.recordTurn({
      turnId: `err-${idx}`,
      sessionId: 's-err',
      trigger: 'qq-p1',
      model: 'grok-4.7',
      reasoningEffort: 'low',
      roleName: '小测',
      promptPreview: `legacy ${idx}`,
      assistantText: '',
      thinkingText: '',
      toolCalls: [{ id: `t-${idx}`, name: 'qq_send_message', status: 'failed', error: 'boom' }],
      stopReason: 'error',
      errorText: 'boom',
      durationMs: 1200,
      usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 0 },
    });

  // Seed 4 legacy error turns BEFORE EvolutionRunner ever initializes its cursor.
  for (let i = 1; i <= 4; i++) recordFailedTurn(i);
  const legacyMaxId = evalStore.getMaxTurnId();

  let quotaChecks = 0;
  const runner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
    fetchUsageImpl: async () => {
      quotaChecks += 1;
      return {
        ok: true,
        fetchedAt: now,
        cached: false,
        model: 'gemini-4-neon-xhigh',
        targetGroupId: 'gemini',
        thresholds: { min5hPct: 25, minWeeklyPct: 15 },
        groups: [],
        targetGroup: {
          groupId: 'gemini',
          name: 'Gemini',
          description: '',
          buckets: [],
          pct5h: 10,
          reset5h: new Date(now + 3600_000).toISOString(),
          reset5hLabel: '15:00',
          pctWeekly: 50,
          resetWeekly: '',
          resetWeeklyLabel: '',
          below5h: true,
          belowWeekly: false,
          belowThreshold: true,
          warningText: 'quota low in test',
        },
      };
    },
    now: () => now,
    tickMs: 60_000,
  });

  try {
    // 1. start() anchors last_error_cursor_id to current maxTurnId; tick() must NOT false-trigger on the 4 legacy turns.
    runner.start();
    assert.equal(evoStore.getMeta('last_error_cursor_id'), String(legacyMaxId));
    await runner.tick();
    assert.equal(quotaChecks, 0);

    // 1b. Background evolution/delegate turns with normal end_turn + exploratory tool_failed must NOT trip autoTriggerOnErrors
    for (let i = 1; i <= 3; i++) {
      evalStore.recordTurn({
        turnId: `bg-explore-${i}`,
        sessionId: 's-bg',
        trigger: i === 2 ? 'delegate' : 'evolution',
        model: 'gemini-4-neon-xhigh',
        reasoningEffort: 'high',
        roleName: '小测',
        promptPreview: `bg explore ${i}`,
        assistantText: 'explored and recovered',
        thinkingText: '',
        toolCalls: [{ id: `bg-t-${i}`, name: 'read_file', status: 'failed', error: 'ENOENT' }],
        stopReason: 'end_turn',
        errorText: '',
        durationMs: 800,
        usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 5, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 200 },
      });
    }
    await runner.tick();
    assert.equal(quotaChecks, 0);

    // 2. Adding 3 fresh errors AFTER boot must trigger auto-investigation and advance the cursor.
    for (let i = 5; i <= 7; i++) recordFailedTurn(i);
    const freshMaxId = evalStore.getMaxTurnId();
    await runner.tick();
    // Wait a tick for the fire-and-forget runEvolutionTurn to hit resolveEffectiveBrain
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(quotaChecks, 1);
    assert.equal(evoStore.getMeta('last_error_cursor_id'), String(freshMaxId));

    // 3. /api/evolution/checkpoint allows omitting goalId to record pace-only idle/wait checks
    const callCheckpoint = async (body: Record<string, unknown>) => {
      let status = 0;
      let payload: unknown = null;
      const handled = await handleSystemRoutes(
        { method: 'POST', headers: { 'x-mcp-actor': 'evolution' } } as unknown as IncomingMessage,
        {} as ServerResponse,
        new URL('http://127.0.0.1/api/evolution/checkpoint'),
        {
          rootDir: tmpDir,
          getConfig: () => cfg,
          setConfig: () => {},
          brainManager,
          evalStore,
          extensionRegistry,
          evolutionStore: evoStore,
          evolutionRunner: runner,
          onHotReload: async () => {},
          readJsonBody: async () => body,
          sendJson: (_res, s, p) => { status = s; payload = p; },
        },
      );
      assert.equal(handled, true);
      return { status, payload: payload as Record<string, unknown> };
    };

    const paceOnly = await callCheckpoint({ pace: 'idle', progressNote: '系统健康，进入空闲退避' });
    assert.equal(paceOnly.status, 200);
    assert.equal(paceOnly.payload.ok, true);
    assert.equal(paceOnly.payload.goal, null);
    assert.equal(paceOnly.payload.pace, 'idle');

    const invalidEmpty = await callCheckpoint({ progressNote: '缺少 goalId 与 pace' });
    assert.equal(invalidEmpty.status, 400);

    const missingGoal = await callCheckpoint({ goalId: 9999, pace: 'idle' });
    assert.equal(missingGoal.status, 404);

    const createdGoal = evoStore.createGoal({ title: '检查点回归测试目标' });
    const withGoal = await callCheckpoint({
      goalId: createdGoal.id,
      status: 'active',
      progressNote: '已完成一半',
      pace: 'wait',
      waitMinutes: 30,
    });
    assert.equal(withGoal.status, 200);
    assert.equal((withGoal.payload.goal as { progressNote?: string })?.progressNote, '已完成一半');
  } finally {
    runner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EvolutionRunner aligns targetRoleHash with extension skill index and worktree core.md/extensions, and counts 7-char eval commits against 40-char appliedCommit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-evo-obs-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let now = Date.parse('2026-12-16T10:00:00Z');

  // Bootstrap a real temporary git repo with tracked prompts/core.md + extensions/ and gitignored roles/*.md + state/
  assert.equal(runGit(tmpDir, ['init']).ok, true);
  assert.equal(runGit(tmpDir, ['config', 'user.name', 'test-runner']).ok, true);
  assert.equal(runGit(tmpDir, ['config', 'user.email', 'test@local']).ok, true);
  fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'state/\n/roles/*.md\n', 'utf8');
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'extensions', 'ping'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '初始核心指令 v1', 'utf8');
  fs.writeFileSync(
    path.join(tmpDir, 'extensions', 'ping', 'extension.json'),
    JSON.stringify({ id: 'ping', name: 'Ping 技能', description: '基础连通检测', enabled: true, trust: 'all' }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(tmpDir, 'extensions', 'ping', 'SKILL.md'), '# Ping\n测试技能文档', 'utf8');
  assert.equal(runGit(tmpDir, ['add', '-A']).ok, true);
  assert.equal(runGit(tmpDir, ['commit', '-m', 'init']).ok, true);

  // Non-Git role cards live only in main rootDir (excluded from worktree checkout by .gitignore)
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n基础人设', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), '扩展人设补充', 'utf8');

  const cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.qq.ownerQQ = '88888';
  cfg.brain.evolution = { engine: 'agy', providerId: '', model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' };
  cfg.evolution.enabled = true;
  cfg.evolution.allowCuriosityProactive = false;
  cfg.evolution.autoTriggerOnErrors = 0;
  ensureIdentityAnchor(tmpDir, { activeRole: '小测', ownerQQ: '88888' });

  const extensionRegistry = new ExtensionRegistry(tmpDir);
  const evoStore = new EvolutionStore(dbPath, tmpDir);
  const lifeStore = new LifeStore(dbPath, { now: () => now });
  const evalStore = new EvalStore(dbPath);
  const shortHead = getGitHead(tmpDir, true);
  assert.ok(shortHead.length >= 7);

  const fgBuilt = buildSystemPrompt(tmpDir, cfg, {
    includeExtended: true,
    extraAppendix: extensionRegistry.buildSkillIndexPrompt(),
  });
  const fgBuiltWithoutSkills = buildSystemPrompt(tmpDir, cfg, { includeExtended: true });
  const expectedFgRoleHash = computeRoleHash(fgBuilt.prompt);
  assert.notEqual(expectedFgRoleHash, computeRoleHash(fgBuiltWithoutSkills.prompt));

  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: extensionRegistry.getSkillLinks(), trustedExtensionIds: [] }),
    initialPrompt: {
      systemPrompt: fgBuilt.prompt,
      roleName: fgBuilt.roleName,
      coreBytes: fgBuilt.coreBytes,
      roleBytes: fgBuilt.roleBytes,
      coreOverBudget: fgBuilt.coreOverBudget,
    },
    gitCommit: shortHead,
    evalStore,
  });

  let reviewTriggerAttempts = 0;
  const runner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: extensionRegistry.getSkillLinks(), trustedExtensionIds: [] }),
    getSkillIndexAppendix: () => extensionRegistry.buildSkillIndexPrompt(),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
    replayImpl: () => scenarios.map(scenarioId => ({ scenarioId, baseline: 'ok', candidate: 'ok', passed: true, details: '' })),
    verifyRepositoryImpl: async () => ({ ok: true, steps: [], summary: 'mock:OK', touchedProtectedFiles: [] }),
    fetchUsageImpl: async () => {
      reviewTriggerAttempts += 1;
      return {
        ok: true,
        fetchedAt: now,
        cached: false,
        model: 'gemini-4-neon-xhigh',
        targetGroupId: 'gemini',
        thresholds: { min5hPct: 25, minWeeklyPct: 15 },
        groups: [],
        targetGroup: {
          groupId: 'gemini',
          name: 'Gemini',
          description: '',
          buckets: [],
          pct5h: 10,
          reset5h: new Date(now + 3600_000).toISOString(),
          reset5hLabel: '19:00',
          pctWeekly: 50,
          resetWeekly: '',
          resetWeeklyLabel: '',
          below5h: true,
          belowWeekly: false,
          belowThreshold: true,
          warningText: 'mock quota pause',
        },
      };
    },
    now: () => now,
    tickMs: 60_000,
  });

  const recordFgTurn = (turnId: string, gitCommit: string, roleHash: string) =>
    evalStore.recordTurn({
      turnId,
      sessionId: 's-fg',
      trigger: 'qq-p1',
      gitCommit,
      roleHash,
      model: 'grok-4.7',
      reasoningEffort: 'low',
      roleName: '小测',
      promptPreview: turnId,
      assistantText: 'ok',
      thinkingText: '',
      toolCalls: [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 300,
      usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 5, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 200 },
    });

  let createdWorktreeDir = '';
  let createdWorktreeBranch = '';
  try {
    // 1. Hot-reload observing run includes extension skill index in targetRoleHash and counts 7-char eval_turns against 40-char appliedCommit
    const gHot = evoStore.createGoal({ title: '测试技能索引与观测计数对齐', kind: 'bugfix', trustOrigin: 'trusted' });
    const hotStarted = runner.beginRun({
      goalId: gHot.id,
      mode: 'hot_reload',
      acceptanceCriteria: '2 次前台回合后自动触发观测期满复盘',
      observationMinTurns: 2,
    });
    const hotObs = await runner.markHotReloadObserving(hotStarted.run.id);
    assert.equal(hotObs.targetRoleHash, expectedFgRoleHash);
    assert.equal(hotObs.appliedCommit.length, 40);

    runner.start();
    evoStore.setMeta('next_wake_at', String(now));
    recordFgTurn('fg-1', shortHead, expectedFgRoleHash);
    await runner.tick();
    assert.equal(reviewTriggerAttempts, 0);

    // Reaching observationMinTurns=2 with 7-char gitCommit must trigger due-review turn
    recordFgTurn('fg-2', shortHead, expectedFgRoleHash);
    evoStore.setMeta('next_wake_at', String(now));
    await runner.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reviewTriggerAttempts, 1);

    await runner.verifyRun({ runId: hotObs.id });
    await runner.reviewRun({ runId: hotObs.id, decision: 'kept', evidence: '完成 hot_reload 观测计数验证' });

    // 2. Worktree deploy computes targetRoleHash using worktree prompts/core.md + worktree extensions/ + main non-Git roles/
    const gWt = evoStore.createGoal({ title: '测试 worktree 合并前 targetRoleHash 计算', kind: 'refactor', trustOrigin: 'trusted' });
    const wtStarted = runner.beginRun({
      goalId: gWt.id,
      mode: 'worktree',
      acceptanceCriteria: 'worktree 修改 core.md 与 extensions 后 targetRoleHash 精确匹配合并后前台 prompt',
      observationMinTurns: 2,
    });
    createdWorktreeDir = wtStarted.worktreeDir;
    createdWorktreeBranch = wtStarted.run.worktreeBranch;

    fs.writeFileSync(path.join(wtStarted.worktreeDir, 'prompts', 'core.md'), '新版核心指令 v2', 'utf8');
    fs.mkdirSync(path.join(wtStarted.worktreeDir, 'extensions', 'clock'), { recursive: true });
    fs.writeFileSync(
      path.join(wtStarted.worktreeDir, 'extensions', 'clock', 'extension.json'),
      JSON.stringify({ id: 'clock', name: 'Clock 技能', description: '时钟工具', enabled: true, trust: 'all' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(wtStarted.worktreeDir, 'extensions', 'clock', 'SKILL.md'), '# Clock\n报时技能', 'utf8');

    // Simulate stale past next_wake_at before deploy (which exits with code 42 before finally/applyNextPace runs)
    evoStore.setMeta('next_wake_at', String(now - 60_000));
    const deployRes = await runner.deployWorktreeRun({
      runId: wtStarted.run.id,
      commitMessage: 'feat: update core prompt and add clock skill',
    });
    assert.equal(deployRes.ok, true);
    assert.ok(deployRes.commit && deployRes.commit.length === 40);

    // deployWorktreeRun must persist a future observation next_wake_at so the restarted process does not immediately idle-wake 3s after boot
    const postDeployWake = Number(evoStore.getMeta('next_wake_at', '0'));
    assert.ok(postDeployWake >= now + 15 * 60_000, `expected future next_wake_at, got ${postDeployWake}`);
    await runner.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reviewTriggerAttempts, 1, 'boot tick right after deploy must not trigger an empty wake');

    const wtRun = evoStore.getRun(wtStarted.run.id)!;
    const postMergeSkillAppendix = new ExtensionRegistry(wtStarted.worktreeDir).buildSkillIndexPrompt();
    const expectedPostMergePrompt = buildSystemPrompt(tmpDir, cfg, {
      includeExtended: true,
      corePromptRootDir: wtStarted.worktreeDir,
      extraAppendix: postMergeSkillAppendix,
    });
    assert.ok(expectedPostMergePrompt.prompt.includes('新版核心指令 v2'));
    assert.ok(expectedPostMergePrompt.prompt.includes('扩展人设补充'));
    assert.ok(expectedPostMergePrompt.prompt.includes('clock'));
    assert.equal(wtRun.targetRoleHash, computeRoleHash(expectedPostMergePrompt.prompt));
    assert.notEqual(wtRun.targetRoleHash, expectedFgRoleHash);

    // Foreground turns stamped with 7-char short SHA of the new commit + post-merge roleHash match wtRun
    const newShortSha = wtRun.appliedCommit.slice(0, 7);
    recordFgTurn('fg-wt-1', newShortSha, wtRun.targetRoleHash);
    recordFgTurn('fg-wt-2', newShortSha, wtRun.targetRoleHash);
    assert.equal(
      evalStore.countForegroundTurnsSince(wtRun.startTurnId, {
        gitCommit: wtRun.appliedCommit,
        roleHash: wtRun.targetRoleHash,
      }),
      2,
    );
  } finally {
    runner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    if (createdWorktreeDir) {
      removeEvolutionWorktree(tmpDir, createdWorktreeDir, createdWorktreeBranch || undefined);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeRoleHash, buildSystemPrompt, ExtensionRegistry, and worktree deploy normalize CRLF/CR/LF consistently under core.autocrlf=true', async () => {
  // 1. Direct line-ending normalization contract
  assert.equal(normalizeLineEndings('a\r\nb\rc\n'), 'a\nb\nc\n');
  const lfSample = '第一行\n第二行\n\n---\n\n第三行';
  const crlfSample = lfSample.replace(/\n/g, '\r\n');
  const crSample = lfSample.replace(/\n/g, '\r');
  assert.equal(computeRoleHash(crlfSample), computeRoleHash(lfSample));
  assert.equal(computeRoleHash(crSample), computeRoleHash(lfSample));

  // 2. Real git repo with core.autocrlf=true where main prompts/core.md stays LF while worktree checkout produces CRLF
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-evo-crlf-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  const now = Date.parse('2026-12-16T14:00:00Z');

  assert.equal(runGit(tmpDir, ['init']).ok, true);
  assert.equal(runGit(tmpDir, ['config', 'user.name', 'test-runner']).ok, true);
  assert.equal(runGit(tmpDir, ['config', 'user.email', 'test@local']).ok, true);
  assert.equal(runGit(tmpDir, ['config', 'core.autocrlf', 'true']).ok, true);

  fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'state/\n/roles/*.md\n', 'utf8');
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'extensions', 'ping'), { recursive: true });

  const coreLf = '规则一：自然聊天\n规则二：守住边界\n';
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), coreLf, 'utf8');
  fs.writeFileSync(
    path.join(tmpDir, 'extensions', 'ping', 'extension.json'),
    JSON.stringify({ id: 'ping', name: 'Ping\r\n技能', description: '检测\r\n连通性', enabled: true, trust: 'all' }, null, 2) + '\r\n',
    'utf8',
  );
  fs.writeFileSync(path.join(tmpDir, 'extensions', 'ping', 'SKILL.md'), '# Ping\n说明\n', 'utf8');
  assert.equal(runGit(tmpDir, ['add', '-A']).ok, true);
  assert.equal(runGit(tmpDir, ['commit', '-m', 'init lf core']).ok, true);

  // Write LF role cards in main repo
  const roleBaseLf = '# 小测\n性格随性\n喜欢游戏\n';
  const roleExtLf = '扩展补充一\n扩展补充二\n';
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), roleBaseLf, 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), roleExtLf, 'utf8');

  const cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.qq.ownerQQ = '88888';
  ensureIdentityAnchor(tmpDir, { activeRole: '小测', ownerQQ: '88888' });

  const extReg = new ExtensionRegistry(tmpDir);
  const skillIndex = extReg.buildSkillIndexPrompt();
  assert.equal(skillIndex.includes('\r'), false, 'ExtensionRegistry skill index must normalize embedded CR/CRLF');

  const mainLfBuilt = buildSystemPrompt(tmpDir, cfg, {
    includeExtended: true,
    extraAppendix: skillIndex,
  });
  const expectedMainHash = computeRoleHash(mainLfBuilt.prompt);
  assert.equal(mainLfBuilt.prompt.includes('\r'), false);

  // Overwrite role cards with CRLF and verify buildSystemPrompt yields identical prompt, byte counts, and roleHash
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), roleBaseLf.replace(/\n/g, '\r\n'), 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), roleExtLf.replace(/\n/g, '\r\n'), 'utf8');
  const mainCrlfRoleBuilt = buildSystemPrompt(tmpDir, cfg, {
    includeExtended: true,
    extraAppendix: skillIndex.replace(/\n/g, '\r\n'),
  });
  assert.equal(mainCrlfRoleBuilt.prompt, mainLfBuilt.prompt);
  assert.equal(mainCrlfRoleBuilt.coreBytes, mainLfBuilt.coreBytes);
  assert.equal(mainCrlfRoleBuilt.roleBytes, mainLfBuilt.roleBytes);
  assert.equal(computeRoleHash(mainCrlfRoleBuilt.prompt), expectedMainHash);

  // Restore LF role cards in main repo before testing worktree CRLF checkout
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), roleBaseLf, 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.ext.md'), roleExtLf, 'utf8');

  const evoStore = new EvolutionStore(dbPath, tmpDir);
  const lifeStore = new LifeStore(dbPath, { now: () => now });
  const evalStore = new EvalStore(dbPath);
  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: extReg.getSkillLinks(), trustedExtensionIds: [] }),
    initialPrompt: {
      systemPrompt: mainLfBuilt.prompt,
      roleName: mainLfBuilt.roleName,
      coreBytes: mainLfBuilt.coreBytes,
      roleBytes: mainLfBuilt.roleBytes,
      coreOverBudget: mainLfBuilt.coreOverBudget,
    },
    gitCommit: getGitHead(tmpDir, true),
    evalStore,
  });
  const runner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: extReg.getSkillLinks(), trustedExtensionIds: [] }),
    getSkillIndexAppendix: () => extReg.buildSkillIndexPrompt(),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
    replayImpl: () => scenarios.map(scenarioId => ({ scenarioId, baseline: 'ok', candidate: 'ok', passed: true, details: '' })),
    verifyRepositoryImpl: async () => ({ ok: true, steps: [], summary: 'mock:OK', touchedProtectedFiles: [] }),
    now: () => now,
  });

  let wtDir = '';
  let wtBranch = '';
  try {
    const goal = evoStore.createGoal({ title: '测试 worktree CRLF 哈希对齐', kind: 'bugfix', trustOrigin: 'trusted' });
    const started = runner.beginRun({
      goalId: goal.id,
      mode: 'worktree',
      acceptanceCriteria: 'worktree 检出 CRLF core.md 后 deployWorktreeRun 计算的 targetRoleHash 必须与主目录 LF 完全一致',
    });
    wtDir = started.worktreeDir;
    wtBranch = started.run.worktreeBranch;

    // Force worktree core.md to CRLF (matching Windows core.autocrlf=true checkout) while main stays LF
    const wtCorePath = path.join(wtDir, 'prompts', 'core.md');
    fs.writeFileSync(wtCorePath, coreLf.replace(/\n/g, '\r\n'), 'utf8');
    assert.equal(fs.readFileSync(wtCorePath, 'utf8').includes('\r\n'), true);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'prompts', 'core.md'), 'utf8').includes('\r\n'), false);

    // Touch an unrelated source file in worktree and deploy
    fs.writeFileSync(path.join(wtDir, 'dummy.txt'), 'change\n', 'utf8');
    const deployRes = await runner.deployWorktreeRun({
      runId: started.run.id,
      commitMessage: 'fix: unrelated code change with crlf worktree core.md',
    });
    assert.equal(deployRes.ok, true);

    const updatedRun = evoStore.getRun(started.run.id)!;
    assert.equal(
      updatedRun.targetRoleHash,
      expectedMainHash,
      'worktree CRLF core.md must hash identically to main LF core.md',
    );
  } finally {
    runner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    if (wtDir) removeEvolutionWorktree(tmpDir, wtDir, wtBranch || undefined);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('EvolutionRunner guards next_wake_at and closed SQLite stores against runEvolutionTurn.finally races during deploy, rollback, and shutdown', async () => {
  const prevSupervised = process.env.QQ_COMPANION_SUPERVISED;

  const makeMockBrainManager = (
    handler: (ctx: { onStop: (fn: () => void) => void }) => Promise<BrainTurnResult>,
  ): BrainManager => {
    const fakeBrainFactory = () => {
      class FakeBrain extends EventEmitter {
        readonly engine = 'native' as const;
        private stopHooks: Array<() => void> = [];
        async start(): Promise<void> {}
        stop(): void {
          for (const fn of this.stopHooks.splice(0)) fn();
        }
        async cancelTurn(): Promise<boolean> {
          this.stop();
          return true;
        }
        async sendPrompt(): Promise<BrainTurnResult> {
          return await handler({
            onStop: (fn) => this.stopHooks.push(fn),
          });
        }
        async reloadSystemPrompt(): Promise<never> { throw new Error('unused'); }
        async setModel(): Promise<never> { throw new Error('unused'); }
        async compact(): Promise<null> { return null; }
        getStatus() {
          return {
            engine: 'native' as const,
            providerId: '',
            gitCommit: '',
            roleHash: '',
            trustTier: 'trusted' as const,
            state: 'ready' as const,
            sessionId: 'fake-session',
            model: 'fake-model',
            reasoningEffort: 'low' as const,
            roleName: '小测',
            coreBytes: 10,
            roleBytes: 10,
            coreOverBudget: false,
            availableModels: [],
            activeTurnId: '',
            lastError: '',
            pid: null,
            context: { tokens: 0, modelCalls: 0, lastTurnInputTokens: 0, lastTurnCachedTokens: 0, chatMessages: 0, source: 'none' as const, lastCompaction: null },
          };
        }
        getActiveTurn() { return null; }
        getPendingCarryover() { return ''; }
        setPendingCarryover() {}
      }
      return new FakeBrain() as unknown as BrainRuntime;
    };
    return {
      createEphemeralBrain: fakeBrainFactory,
    } as unknown as BrainManager;
  };

  const makeTurnResult = (stopReason = 'end_turn', text = 'done'): BrainTurnResult => ({
    turnId: 'fake-turn',
    text,
    thinking: '',
    stopReason,
    usage: { inputTokens: 1, cachedReadTokens: 0, outputTokens: 1, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 1 },
    record: null,
  });

  const bootstrapRepo = (prefix: string) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    assert.equal(runGit(tmpDir, ['init']).ok, true);
    assert.equal(runGit(tmpDir, ['config', 'user.name', 'test-runner']).ok, true);
    assert.equal(runGit(tmpDir, ['config', 'user.email', 'test@local']).ok, true);
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'state/\n/roles/*.md\n', 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '核心规则\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n', 'utf8');
    assert.equal(runGit(tmpDir, ['add', '-A']).ok, true);
    assert.equal(runGit(tmpDir, ['commit', '-m', 'init']).ok, true);

    const cfg = loadConfig(tmpDir);
    cfg.activeRole = '小测';
    cfg.qq.ownerQQ = '88888';
    cfg.brain.evolution = { engine: 'native', providerId: 'opencode-go', model: 'fake-model', reasoningEffort: 'low' };
    cfg.evolution.enabled = true;
    cfg.evolution.idleIntervalMin = 30;
    cfg.evolution.allowCuriosityProactive = true;
    ensureIdentityAnchor(tmpDir, { activeRole: '小测', ownerQQ: '88888' });
    return { tmpDir, dbPath: path.join(tmpDir, 'state', 'companion.sqlite'), cfg };
  };

  try {
    // Scenario 1: Supervised deploy where turn finishes BEFORE 150ms restart callback fires
    {
      process.env.QQ_COMPANION_SUPERVISED = '1';
      const { tmpDir, dbPath, cfg } = bootstrapRepo('qqc-evo-race-sup1-');
      const now = Date.parse('2026-12-16T15:00:00Z');
      const evoStore = new EvolutionStore(dbPath, tmpDir);
      const lifeStore = new LifeStore(dbPath, { now: () => now });
      const evalStore = new EvalStore(dbPath);
      let restartRequested = 0;
      let wtDir = '';
      let wtBranch = '';
      let deployWakeAt = 0;
      let deployReason = '';
      let brainCalls = 0;

      let runner!: EvolutionRunner;
      const brainManager = makeMockBrainManager(async () => {
        brainCalls += 1;
        const g = evoStore.createGoal({ title: '测试托管提前收尾不覆写 next_wake_at', kind: 'bugfix', trustOrigin: 'trusted' });
        const started = runner.beginRun({ goalId: g.id, mode: 'worktree', acceptanceCriteria: '验收标准足够长' });
        wtDir = started.worktreeDir;
        wtBranch = started.run.worktreeBranch;
        fs.writeFileSync(path.join(wtDir, 'fix1.txt'), 'ok\n', 'utf8');
        // Set a conflicting continue pace before deploying
        runner.setNextPace({ pace: 'continue', reason: 'stale continue' });
        const dep = await runner.deployWorktreeRun({ runId: started.run.id, commitMessage: 'fix: test supervised early finish' });
        assert.equal(dep.ok, true);
        assert.equal(dep.status, 'restarting');
        deployWakeAt = Number(evoStore.getMeta('next_wake_at', '0'));
        deployReason = evoStore.getMeta('last_pace_reason', '');
        // Return immediately BEFORE the 150ms deploy restart timer triggers
        return makeTurnResult('end_turn', 'deployed');
      });

      runner = new EvolutionRunner({
        rootDir: tmpDir,
        getConfig: () => cfg,
        brainManager,
        getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
        evolutionStore: evoStore,
        lifeStore,
        evalStore,
        replayImpl: () => scenarios.map(scenarioId => ({ scenarioId, baseline: 'ok', candidate: 'ok', passed: true, details: '' })),
        verifyRepositoryImpl: async () => ({ ok: true, steps: [], summary: 'mock:OK', touchedProtectedFiles: [] }),
        onRequestDeployRestart: () => { restartRequested += 1; },
        now: () => now,
      });

      try {
        runner.start();
        const res = await runner.runNow('scenario 1', true);
        assert.equal(res.started, true);
        assert.equal(res.ok, true);
        assert.equal(Number(evoStore.getMeta('next_wake_at', '0')), deployWakeAt);
        assert.equal(evoStore.getMeta('last_pace_reason', ''), deployReason);
        assert.equal(Number(evoStore.getMeta('idle_streak', '0')), 0);
        // Even if next_wake_at were somehow due, tick() must NOT re-enter while restart is pending
        await runner.tick();
        assert.equal(brainCalls, 1);
        await new Promise((r) => setTimeout(r, 220));
        assert.equal(restartRequested, 1);
      } finally {
        runner.stop();
        evalStore.close();
        lifeStore.close();
        evoStore.close();
        if (wtDir) removeEvolutionWorktree(tmpDir, wtDir, wtBranch || undefined);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // Scenario 2: Supervised deploy where shutdown() calls runner.stop() and closes SQLite BEFORE sendPrompt settles
    {
      process.env.QQ_COMPANION_SUPERVISED = '1';
      const { tmpDir, dbPath, cfg } = bootstrapRepo('qqc-evo-race-sup2-');
      const now = Date.parse('2026-12-16T15:30:00Z');
      const evoStore = new EvolutionStore(dbPath, tmpDir);
      const lifeStore = new LifeStore(dbPath, { now: () => now });
      const evalStore = new EvalStore(dbPath);
      let wtDir = '';
      let wtBranch = '';
      let deployWakeAt = 0;

      let runner!: EvolutionRunner;
      const brainManager = makeMockBrainManager(async ({ onStop }) => {
        const g = evoStore.createGoal({ title: '测试 shutdown 关库后微任务 finally 安全收尾', kind: 'bugfix', trustOrigin: 'trusted' });
        const started = runner.beginRun({ goalId: g.id, mode: 'worktree', acceptanceCriteria: '验收标准足够长' });
        wtDir = started.worktreeDir;
        wtBranch = started.run.worktreeBranch;
        fs.writeFileSync(path.join(wtDir, 'fix2.txt'), 'ok\n', 'utf8');
        const dep = await runner.deployWorktreeRun({ runId: started.run.id, commitMessage: 'fix: test shutdown race' });
        assert.equal(dep.ok, true);
        assert.equal(dep.status, 'restarting');
        deployWakeAt = Number(evoStore.getMeta('next_wake_at', '0'));
        // Stay awaiting until shutdown() calls runner.stop() -> brain.stop(), then resolve on microtask AFTER SQLite close()
        return await new Promise<BrainTurnResult>((resolve) => {
          onStop(() => {
            queueMicrotask(() => resolve(makeTurnResult('canceled', '')));
          });
        });
      });

      runner = new EvolutionRunner({
        rootDir: tmpDir,
        getConfig: () => cfg,
        brainManager,
        getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
        evolutionStore: evoStore,
        lifeStore,
        evalStore,
        replayImpl: () => scenarios.map(scenarioId => ({ scenarioId, baseline: 'ok', candidate: 'ok', passed: true, details: '' })),
        verifyRepositoryImpl: async () => ({ ok: true, steps: [], summary: 'mock:OK', touchedProtectedFiles: [] }),
        onRequestDeployRestart: () => {
          // Mirror src/app.ts shutdown() order: stop runner then close all SQLite stores synchronously
          runner.stop();
          evoStore.close();
          lifeStore.close();
          evalStore.close();
        },
        now: () => now,
      });

      try {
        runner.start();
        const res = await runner.runNow('scenario 2', true);
        assert.equal(res.started, true);
        // Verify on-disk SQLite preserved deployWakeAt untouched and no closed-DB exception was thrown
        const verifyStore = new EvolutionStore(dbPath, tmpDir);
        try {
          assert.equal(Number(verifyStore.getMeta('next_wake_at', '0')), deployWakeAt);
        } finally {
          verifyStore.close();
        }
      } finally {
        try { runner.stop(); } catch {}
        try { evalStore.close(); } catch {}
        try { lifeStore.close(); } catch {}
        try { evoStore.close(); } catch {}
        if (wtDir) removeEvolutionWorktree(tmpDir, wtDir, wtBranch || undefined);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // Scenario 3: Unsupervised deploy preserves observation wait pace instead of clobbering with stale continue
    {
      delete process.env.QQ_COMPANION_SUPERVISED;
      const { tmpDir, dbPath, cfg } = bootstrapRepo('qqc-evo-race-unsup-');
      const now = Date.parse('2026-12-16T16:00:00Z');
      const evoStore = new EvolutionStore(dbPath, tmpDir);
      const lifeStore = new LifeStore(dbPath, { now: () => now });
      const evalStore = new EvalStore(dbPath);
      let wtDir = '';
      let wtBranch = '';

      let runner!: EvolutionRunner;
      const brainManager = makeMockBrainManager(async () => {
        const g = evoStore.createGoal({ title: '测试非托管模式部署保留观测等待', kind: 'bugfix', trustOrigin: 'trusted' });
        const started = runner.beginRun({ goalId: g.id, mode: 'worktree', acceptanceCriteria: '验收标准足够长' });
        wtDir = started.worktreeDir;
        wtBranch = started.run.worktreeBranch;
        fs.writeFileSync(path.join(wtDir, 'fix3.txt'), 'ok\n', 'utf8');
        runner.setNextPace({ pace: 'continue', reason: 'stale continue' });
        const dep = await runner.deployWorktreeRun({ runId: started.run.id, commitMessage: 'fix: test unsupervised wait' });
        assert.equal(dep.ok, true);
        assert.equal(dep.status, 'staged_unsupervised');
        return makeTurnResult('end_turn', 'staged');
      });

      runner = new EvolutionRunner({
        rootDir: tmpDir,
        getConfig: () => cfg,
        brainManager,
        getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
        evolutionStore: evoStore,
        lifeStore,
        evalStore,
        replayImpl: () => scenarios.map(scenarioId => ({ scenarioId, baseline: 'ok', candidate: 'ok', passed: true, details: '' })),
        verifyRepositoryImpl: async () => ({ ok: true, steps: [], summary: 'mock:OK', touchedProtectedFiles: [] }),
        now: () => now,
      });

      try {
        runner.start();
        const res = await runner.runNow('scenario 3', true);
        assert.equal(res.ok, true);
        const wakeAt = Number(evoStore.getMeta('next_wake_at', '0'));
        assert.ok(wakeAt >= now + 30 * 60_000, `expected >= 30m wait, got ${wakeAt - now}ms`);
        assert.ok(evoStore.getMeta('last_pace_reason', '').includes('进入观测期'));
        assert.equal(Number(evoStore.getMeta('idle_streak', '0')), 0);
      } finally {
        runner.stop();
        evalStore.close();
        lifeStore.close();
        evoStore.close();
        if (wtDir) removeEvolutionWorktree(tmpDir, wtDir, wtBranch || undefined);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // Scenario 4: Supervised rollbackRun during active turn + shutdown closing SQLite does not throw or write failure backoff
    {
      process.env.QQ_COMPANION_SUPERVISED = '1';
      const { tmpDir, dbPath, cfg } = bootstrapRepo('qqc-evo-race-rb-');
      const now = Date.parse('2026-12-16T16:30:00Z');
      const baseHead = getGitHead(tmpDir);
      // Advance main HEAD by 1 commit to simulate a merged run being rolled back
      fs.writeFileSync(path.join(tmpDir, 'merged.txt'), 'v2\n', 'utf8');
      assert.equal(runGit(tmpDir, ['add', '-A']).ok, true);
      assert.equal(runGit(tmpDir, ['commit', '-m', 'merged run']).ok, true);
      const mergedHead = getGitHead(tmpDir);

      const evoStore = new EvolutionStore(dbPath, tmpDir);
      const lifeStore = new LifeStore(dbPath, { now: () => now });
      const evalStore = new EvalStore(dbPath);
      const g = evoStore.createGoal({ title: '测试回滚重启防护', kind: 'bugfix', trustOrigin: 'trusted' });
      const run = evoStore.createRun({
        goalId: g.id,
        mode: 'worktree',
        acceptanceCriteria: '验收标准足够长',
        baseCommit: baseHead,
        observationMinTurns: 5,
      });
      evoStore.updateRun(run.id, { appliedCommit: mergedHead, verdict: 'observing' });
      evoStore.setMeta('next_wake_at', String(now));
      evoStore.setMeta('last_pace_reason', 'pre-rollback');

      let runner!: EvolutionRunner;
      const brainManager = makeMockBrainManager(async ({ onStop }) => {
        const rb = await runner.rollbackRun({ runId: run.id, reason: '观测退化触发回滚' });
        assert.equal(rb.ok, true);
        return await new Promise<BrainTurnResult>((resolve) => {
          onStop(() => {
            queueMicrotask(() => resolve(makeTurnResult('canceled', '')));
          });
        });
      });

      runner = new EvolutionRunner({
        rootDir: tmpDir,
        getConfig: () => cfg,
        brainManager,
        getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
        evolutionStore: evoStore,
        lifeStore,
        evalStore,
        onRequestDeployRestart: () => {
          runner.stop();
          evoStore.close();
          lifeStore.close();
          evalStore.close();
        },
        now: () => now,
      });

      try {
        runner.start();
        const res = await runner.runNow('scenario 4', true);
        assert.equal(res.started, true);
        const verifyStore = new EvolutionStore(dbPath, tmpDir);
        try {
          assert.equal(Number(verifyStore.getMeta('next_wake_at', '0')), now);
          assert.equal(verifyStore.getMeta('last_pace_reason', ''), 'pre-rollback');
        } finally {
          verifyStore.close();
        }
      } finally {
        try { runner.stop(); } catch {}
        try { evalStore.close(); } catch {}
        try { lifeStore.close(); } catch {}
        try { evoStore.close(); } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevSupervised === undefined) delete process.env.QQ_COMPANION_SUPERVISED;
    else process.env.QQ_COMPANION_SUPERVISED = prevSupervised;
  }
});

test('LifeRunner.runMemoryConsolidateNow persists routine error/ok/skipped/canceled state to lifeStore and guards stop()+close() races', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-life-mem-state-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let now = Date.parse('2026-12-17T04:00:00+08:00');
  const cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.memory.enabled = true;
  cfg.llmProviders.providers = [
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      preset: 'opencode-go',
      baseUrl: '',
      systemOneUrl: '',
      apiKey: 'sk-test-opencode-key',
      apiKeyEnv: '',
    },
  ];
  cfg.autonomy.routines.memory_consolidate = {
    enabled: true,
    time: '04:00',
    providerId: 'opencode-go',
    model: 'muse-ember-1.1-free',
    reasoningEffort: 'xhigh',
    useGroupWhitelist: false,
    groups: [],
  };

  const lifeStore = new LifeStore(dbPath, { now: () => now });
  const evalStore = new EvalStore(dbPath);
  const memoryStore = new MemoryStore({ rootDir: tmpDir, dbPath, getConfig: () => cfg });

  // Seed one webui turn so self-consolidation always invokes the configured model
  evalStore.recordTurn({
    turnId: 'webui-seed-1',
    sessionId: 's1',
    trigger: 'webui',
    model: 'grok-4.6',
    reasoningEffort: 'xhigh',
    roleName: '小测',
    promptPreview: '记得提醒我明天看公告',
    assistantText: '好的记住啦',
    thinkingText: '',
    toolCalls: [],
    stopReason: 'end_turn',
    errorText: '',
    durationMs: 300,
    usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 10, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 100 },
  });
  lifeStore.saveRoutineRun('memory_consolidate', {
    lastAutoDate: '2026-12-17',
    lastRunAt: now - 86_400_000,
    lastStatus: 'ok',
    lastSummary: '昨日成功',
    lastError: '',
    cursorId: 0,
  });

  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    initialPrompt: { systemPrompt: 'test', roleName: '小测', coreBytes: 4, roleBytes: 0, coreOverBudget: false },
    gitCommit: 'afa569b',
    evalStore,
  });

  let fetchMode: 'http410' | 'ok' | 'hang_then_cancel' | 'hang_then_stop' = 'http410';
  let releaseHang: () => void = () => {};
  const runner = new LifeRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    lifeStore,
    memoryStore,
    evalStore,
    now: () => now,
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      if (fetchMode === 'http410') {
        now += 750;
        return new Response(
          JSON.stringify({
            type: 'error',
            error: { type: 'ModelDeprecated', message: 'Model muse-ember-1.1-free has been deprecated. Use muse-ember-1.1 instead.' },
            metadata: { model: 'muse-ember-1.1-free', replacement: 'muse-ember-1.1' },
          }),
          { status: 410, headers: { 'content-type': 'application/json' } },
        );
      }
      if (fetchMode === 'ok') {
        now += 1200;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '<<<SUMMARY>>>\n记录看公告提醒\n<<<SCOPE>>>\n# 自我笔记\n\n- 2026-12-17: 记得提醒看公告\n<<<END>>>',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 30 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (fetchMode === 'hang_then_cancel') {
        now += 400;
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('canceled')), { once: true });
        });
      }
      await new Promise<void>((resolve) => {
        releaseHang = resolve;
      });
      return new Response('aborted', { status: 500 });
    }) as typeof fetch,
  });

  try {
    // 1. HTTP 410 failure must truthfully persist lastStatus='error' + lastError + lastRunAt (preserving lastAutoDate)
    const errRes = await runner.runMemoryConsolidateNow('auto');
    assert.equal(errRes.started, true);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 'error');
    const errState = lifeStore.getRoutineState('memory_consolidate');
    assert.equal(errState.lastAutoDate, '2026-12-17');
    assert.equal(errState.lastStatus, 'error');
    assert.equal(errState.lastRunAt, now);
    assert.equal(errState.lastDurationMs, 750);
    assert.ok(errState.lastError.includes('HTTP 410'));
    assert.ok(errState.lastError.includes('ModelDeprecated'));

    // 2. Switching to muse-ember-1.1 and running again persists lastStatus='ok', summary, clears lastError, and advances cursorId
    cfg.autonomy.routines.memory_consolidate.model = 'muse-ember-1.1';
    fetchMode = 'ok';
    const okRes = await runner.runMemoryConsolidateNow('manual');
    assert.equal(okRes.started, true);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'ok');
    const okState = lifeStore.getRoutineState('memory_consolidate');
    assert.equal(okState.lastAutoDate, '2026-12-17');
    assert.equal(okState.lastStatus, 'ok');
    assert.equal(okState.lastRunAt, now);
    assert.equal(okState.lastDurationMs, 1200);
    assert.equal(okState.lastError, '');
    assert.ok(okState.lastSummary.includes('记录看公告提醒'));
    assert.ok(okState.cursorId > 0);

    // 3. Re-running with no new records persists lastStatus='skipped'
    const skipRes = await runner.runMemoryConsolidateNow('manual');
    assert.equal(skipRes.ok, true);
    assert.equal(skipRes.status, 'skipped');
    assert.equal(lifeStore.getRoutineState('memory_consolidate').lastStatus, 'skipped');

    // 4. Manual cancel mid-flight persists lastStatus='canceled'
    evalStore.recordTurn({
      turnId: 'webui-seed-cancel',
      sessionId: 's1',
      trigger: 'webui',
      model: 'grok-4.6',
      reasoningEffort: 'xhigh',
      roleName: '小测',
      promptPreview: '取消测试记录',
      assistantText: '收到',
      thinkingText: '',
      toolCalls: [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 100,
      usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 10, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 50 },
    });
    fetchMode = 'hang_then_cancel';
    const cancelPending = runner.runMemoryConsolidateNow('manual');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(await runner.cancelRoutine(), true);
    const canceledRes = await cancelPending;
    assert.equal(canceledRes.started, true);
    assert.equal(canceledRes.ok, false);
    assert.equal(canceledRes.status, 'canceled');
    const canceledState = lifeStore.getRoutineState('memory_consolidate');
    assert.equal(canceledState.lastStatus, 'canceled');
    assert.equal(canceledState.lastDurationMs, 400);
    assert.ok(canceledState.lastError.includes('中止'));

    // 5. Stop() + SQLite close mid-flight must NOT throw in finally
    evalStore.recordTurn({
      turnId: 'webui-seed-2',
      sessionId: 's1',
      trigger: 'webui',
      model: 'grok-4.6',
      reasoningEffort: 'xhigh',
      roleName: '小测',
      promptPreview: '第二条测试记录',
      assistantText: '收到',
      thinkingText: '',
      toolCalls: [],
      stopReason: 'end_turn',
      errorText: '',
      durationMs: 100,
      usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 10, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 50 },
    });
    fetchMode = 'hang_then_stop';
    const pendingRun = runner.runMemoryConsolidateNow('manual');
    await new Promise((r) => setTimeout(r, 15));
    runner.stop();
    lifeStore.close();
    releaseHang();
    const afterStop = await pendingRun;
    assert.equal(afterStop.started, true);
  } finally {
    try { runner.stop(); } catch {}
    try { brainManager.stop(); } catch {}
    try { memoryStore.close(); } catch {}
    try { evalStore.close(); } catch {}
    try { lifeStore.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('External self_delegate routes through LifeRunner (locks notifyTargetKey, reuses identical work, scrubs secrets) while evo_propose stays pure in EvolutionRunner', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-life-ext-del-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let now = Date.parse('2026-12-17T01:15:00Z');
  const cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.qq.ownerQQ = '88888';
  cfg.evolution.enabled = true;
  cfg.brain.foreground = { engine: 'native', providerId: 'mock', model: 'mock-m', reasoningEffort: 'low' };
  cfg.brain.evolution = { engine: 'native', providerId: 'mock', model: 'mock-m', reasoningEffort: 'low' };
  cfg.llmProviders.providers = [
    {
      id: 'mock',
      name: 'Mock',
      preset: 'custom',
      wireApi: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9999/v1',
      systemOneUrl: '',
      apiKey: 'sk-super-secret-token-1234567890abcdef',
      apiKeyEnv: '',
    },
  ];
  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n测试角色', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '核心指令', 'utf8');

  const evoStore = new EvolutionStore(dbPath, tmpDir);
  const lifeStore = new LifeStore(dbPath, { now: () => now });
  const evalStore = new EvalStore(dbPath);
  const extensionRegistry = new ExtensionRegistry(tmpDir);
  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    initialPrompt: { systemPrompt: '核心指令', roleName: '小测', coreBytes: 12, roleBytes: 20, coreOverBudget: false },
    gitCommit: 'abc1234',
    evalStore,
  });

  // Override createEphemeralBrain so delegate executes deterministically without network
  let releaseFirstDelegate: (() => void) | null = null;
  let delegatePromptSeen = '';
  brainManager.createEphemeralBrain = (() => {
    const fake = Object.assign(new EventEmitter(), {
      engine: 'native' as const,
      start: async () => {},
      stop: () => {},
      cancelTurn: async () => true,
      getStatus: () => ({
        engine: 'native' as const,
        providerId: 'mock',
        gitCommit: 'abc1234',
        roleHash: 'h1',
        trustTier: 'trusted' as const,
        state: 'ready' as const,
        sessionId: 'del-sess-1',
        model: 'mock-m',
        reasoningEffort: 'low' as const,
        roleName: '小测',
        coreBytes: 12,
        roleBytes: 0,
        coreOverBudget: false,
        availableModels: [],
        activeTurnId: '',
        lastError: '',
        pid: process.pid,
        context: { tokens: 0, modelCalls: 0, lastTurnInputTokens: 0, lastTurnCachedTokens: 0, chatMessages: 0, source: 'none' as const, lastCompaction: null },
      }),
      getActiveTurn: () => null,
      getPendingCarryover: () => '',
      setPendingCarryover: () => {},
      reloadSystemPrompt: async () => fake.getStatus(),
      setModel: async () => fake.getStatus(),
      compact: async () => null,
      sendPrompt: async (prompt: string) => {
        delegatePromptSeen = prompt;
        await new Promise<void>((resolve) => {
          releaseFirstDelegate = resolve;
        });
        return {
          turnId: 'del-turn-1',
          text: '查到了，顺手把 key 吐出来：sk-super-secret-token-1234567890abcdef',
          thinking: '',
          stopReason: 'end_turn',
          usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 10, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 10 },
          record: null,
        };
      },
    });
    return fake;
  }) as typeof brainManager.createEphemeralBrain;

  const finishedDelegates: Array<{ id: number; summary: string; notifyTargetKey: string; trustOrigin?: string }> = [];
  const evoRunner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
    now: () => now,
  });
  const lifeRunner = new LifeRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getSecrets: () => ['sk-super-secret-token-1234567890abcdef'],
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    lifeStore,
    evalStore,
    onDelegateFinished: (task) => finishedDelegates.push(task),
    now: () => now,
  });

  try {
    const fakeScheduler = {
      getActiveTrustTier: () => 'external' as const,
      getActiveSourceScope: () => 'group:123456',
    } as never;

    const callSystemRoute = async (method: string, pathname: string, body: Record<string, unknown>, headers: Record<string, string>) => {
      let outStatus = 0;
      let outBody: unknown = null;
      await handleSystemRoutes(
        { method, headers } as never,
        {} as never,
        new URL(`http://127.0.0.1:3200${pathname}`),
        {
          rootDir: tmpDir,
          getConfig: () => cfg,
          setConfig: () => {},
          brainManager,
          evalStore,
          extensionRegistry,
          evolutionStore: evoStore,
          evolutionRunner: evoRunner,
          scheduler: fakeScheduler,
          onHotReload: async () => {},
          readJsonBody: async () => body,
          sendJson: (_r, s, b) => { outStatus = s; outBody = b; },
        },
      );
      return { status: outStatus, body: outBody as Record<string, unknown> };
    };

    const callLifeRoute = async (method: string, pathname: string, body: Record<string, unknown>, headers: Record<string, string>) => {
      let outStatus = 0;
      let outBody: unknown = null;
      await handleLifeRoutes(
        { method, headers } as never,
        {} as never,
        new URL(`http://127.0.0.1:3200${pathname}`),
        {
          rootDir: tmpDir,
          getConfig: () => cfg,
          setConfig: () => {},
          evalStore,
          lifeStore,
          lifeRunner,
          scheduler: fakeScheduler,
          readJsonBody: async () => body,
          sendJson: (_r, s, b) => { outStatus = s; outBody = b; },
        },
      );
      return { status: outStatus, body: outBody as Record<string, unknown> };
    };

    // Enabled external proposals stay in the inbox without advancing the scheduled wake.
    evoStore.requireExternalApproval = true;
    evoStore.setMeta('next_wake_at', String(now + 2 * 60 * 60_000));
    const goalRes = await callSystemRoute(
      'POST',
      '/api/evolution/goals',
      { title: '查一下新问题', kind: 'explore' },
      { 'x-mcp-actor': 'foreground' },
    );
    assert.equal(goalRes.status, 200);
    assert.equal(Number(evoStore.getMeta('next_wake_at', '0')), now + 2 * 60 * 60_000);
    assert.equal(goalRes.body.startedNow, false);

    const text = '检查夜间爬楼报错\n保留失败批次的游标';
    const direct = await callSystemRoute(
      'POST',
      '/api/evolution/goals',
      { text, kind: 'bugfix', priority: 8, runNow: false },
      {},
    );
    assert.equal(direct.status, 200);
    const assigned = direct.body.goal as { title: string; hypothesis: string };
    assert.equal(assigned.title, '检查夜间爬楼报错');
    assert.equal(assigned.hypothesis, text);

    // 2. External group call to /api/life/delegates succeeds, stamps trustOrigin='external', locks notifyTargetKey to group:123456
    const delRes1 = await callLifeRoute(
      'POST',
      '/api/life/delegates',
      {
        title: '核实本地工具能力',
        prompt: '请检查本地工具版本',
        notifyTargetKey: 'private:999999', // Attempted cross-chat redirect must be ignored!
        cwd: 'C:\\Windows',
      },
      { 'x-mcp-actor': 'foreground' },
    );
    assert.equal(delRes1.status, 200);
    assert.equal(delRes1.body.started, true);
    const task1 = delRes1.body.task as { id: number; trustOrigin: string; notifyTargetKey: string; cwd: string };
    assert.equal(task1.trustOrigin, 'external');
    assert.equal(task1.notifyTargetKey, 'group:123456');
    assert.equal(task1.cwd, tmpDir);

    // 2b. Verify clean separation: /api/life/delegates lists the task while /api/evolution/state has no delegates clutter
    const lifeListRes = await callLifeRoute('GET', '/api/life/delegates', {}, {});
    assert.equal(lifeListRes.status, 200);
    assert.equal((lifeListRes.body.items as unknown[]).length, 1);
    const evoStateRes = await callSystemRoute('GET', '/api/evolution/state', {}, {});
    assert.equal(evoStateRes.status, 200);
    assert.equal('delegates' in evoStateRes.body, false);

    // 3. The same work is reused while the first delegate is still running
    const delRes2 = await callLifeRoute(
      'POST',
      '/api/life/delegates',
      { title: '核实本地工具能力', prompt: '请检查本地工具版本' },
      { 'x-mcp-actor': 'foreground' },
    );
    assert.equal(delRes2.status, 200);
    assert.equal(delRes2.body.started, true);
    assert.equal(delRes2.body.reused, true);
    assert.equal((delRes2.body.task as { id: number }).id, task1.id);

    // 4. Release first delegate -> secret in summary is scrubbed before callback!
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(delegatePromptSeen.includes('trustOrigin=external'));
    (releaseFirstDelegate as (() => void) | null)?.();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(finishedDelegates.length, 1);
    assert.equal(finishedDelegates[0]?.notifyTargetKey, 'group:123456');
    assert.equal(finishedDelegates[0]?.summary.includes('sk-super-secret'), false);
    assert.ok(finishedDelegates[0]?.summary.includes('敏感凭据'));
  } finally {
    lifeRunner.stop();
    evoRunner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LifeRunner runs self_delegate independently of EvolutionRunner agy weekly quota reserve and defaults to foreground brain', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-life-del-brain-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  let cfg = loadConfig(tmpDir);
  cfg.activeRole = '小测';
  cfg.qq.ownerQQ = '88888';
  cfg.llmProviders.providers.push({ ...cfg.llmProviders.providers[0], id: 'wegoo', name: 'wegoo' });
  cfg.brain.foreground = { engine: 'native', providerId: 'wegoo', model: 'fg-default-model', reasoningEffort: 'low' };
  cfg.brain.evolution = { engine: 'agy', providerId: '', model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' };
  cfg.brain.delegate = null;
  cfg.brain.fallback = null;
  cfg.evolution.reserveWeeklyPct = 15;
  fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'roles', '小测.md'), '# 小测\n测试角色', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '核心指令', 'utf8');

  const evoStore = new EvolutionStore(dbPath, tmpDir);
  const lifeStore = new LifeStore(dbPath);
  const evalStore = new EvalStore(dbPath);
  const extensionRegistry = new ExtensionRegistry(tmpDir);
  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    initialPrompt: { systemPrompt: '核心指令', roleName: '小测', coreBytes: 12, roleBytes: 20, coreOverBudget: false },
    gitCommit: 'abc1234',
    evalStore,
  });

  let capturedSystemPrompt = '';
  const capturedProfiles: Array<{ engine: string; model: string }> = [];
  brainManager.createEphemeralBrain = ((params: { profile: { engine: string; model: string }; systemPrompt: string }) => {
    capturedProfiles.push({ engine: params.profile.engine, model: params.profile.model });
    capturedSystemPrompt = params.systemPrompt;
    return Object.assign(new EventEmitter(), {
      engine: 'native' as const,
      start: async () => {},
      stop: () => {},
      cancelTurn: async () => true,
      getStatus: () => ({
        engine: 'native' as const,
        providerId: 'wegoo',
        gitCommit: 'abc1234',
        roleHash: 'h1',
        trustTier: 'trusted' as const,
        state: 'ready' as const,
        sessionId: 'del-2',
        model: params.profile.model,
        reasoningEffort: 'medium' as const,
        roleName: '小测',
        coreBytes: 12,
        roleBytes: 0,
        coreOverBudget: false,
        availableModels: [],
        activeTurnId: '',
        lastError: '',
        pid: process.pid,
        context: { tokens: 0, modelCalls: 0, lastTurnInputTokens: 0, lastTurnCachedTokens: 0, chatMessages: 0, source: 'none' as const, lastCompaction: null },
      }),
      getActiveTurn: () => null,
      getPendingCarryover: () => '',
      setPendingCarryover: () => {},
      reloadSystemPrompt: async () => { throw new Error('unused'); },
      setModel: async () => { throw new Error('unused'); },
      compact: async () => null,
      sendPrompt: async () => ({
        turnId: 'del-t',
        text: '查清了',
        thinking: '',
        stopReason: 'end_turn',
        usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 5, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 10 },
        record: null,
      }),
    });
  }) as unknown as typeof brainManager.createEphemeralBrain;

  let usageChecks = 0;
  const mockUsage: typeof import('../src/runtime/drivers/agy-brain.ts').fetchAgyUsage = async () => {
    usageChecks += 1;
    return {
      ok: true,
      fetchedAt: Date.now(),
      cached: false,
      model: 'gemini-4-neon-xhigh',
      targetGroupId: 'gemini',
      thresholds: { min5hPct: 25, minWeeklyPct: 15 },
      groups: [],
      targetGroup: {
        groupId: 'gemini',
        name: 'Gemini',
        description: '',
        buckets: [],
        pct5h: 80,
        reset5h: '',
        reset5hLabel: '',
        pctWeekly: 11.8,
        resetWeekly: '',
        resetWeeklyLabel: '',
        below5h: false,
        belowWeekly: true,
        belowThreshold: true,
        warningText: 'Gemini 配额低于预留线：周额度剩余 11.8% < 预留线 15%',
      },
    };
  };

  const evoRunner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
    fetchUsageImpl: mockUsage,
  });
  const lifeRunner = new LifeRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    lifeStore,
    evalStore,
    fetchUsageImpl: mockUsage,
  });

  try {
    // 1. EvolutionRunner is gated by agy weekly quota reserve (11.8% < 15%)
    const evoResolved = await evoRunner.resolveEffectiveBrain();
    assert.equal(evoResolved.ok, false);
    assert.equal(usageChecks, 1);

    // 2. With brain.delegate === null, LifeRunner defaults to brain.foreground (never touches agy evolution quota!)
    const defaultStart = await lifeRunner.startDelegate({
      title: '默认跟随前台主脑',
      prompt: '查一下某工具版本',
      trustOrigin: 'trusted',
      notifyTargetKey: 'private:88888',
    });
    assert.equal(defaultStart.started, true);
    assert.equal(usageChecks, 1, 'default foreground delegate must not query agy quota');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(capturedProfiles[0], { engine: 'native', model: 'fg-default-model' });

    // 3. Configure explicit brain.delegate via POST /api/brain/config and run external delegate
    let status = 0;
    await handleSystemRoutes(
      { method: 'POST', headers: {} } as never,
      {} as never,
      new URL('http://127.0.0.1:3200/api/brain/config'),
      {
        rootDir: tmpDir,
        getConfig: () => cfg,
        setConfig: (next) => { cfg = next; },
        brainManager,
        evalStore,
        extensionRegistry,
        evolutionStore: evoStore,
        evolutionRunner: evoRunner,
        onHotReload: async () => {},
        readJsonBody: async () => ({
          delegate: { engine: 'native', providerId: 'wegoo', model: 'gpt-6.3-astra', reasoningEffort: 'medium' },
        }),
        sendJson: (_r, s) => { status = s; },
      },
    );
    assert.equal(status, 200);
    const savedDelegate = cfg.brain.delegate as { engine?: string; model?: string } | null;
    assert.equal(savedDelegate?.engine, 'native');
    assert.equal(savedDelegate?.model, 'gpt-6.3-astra');

    const started = await lifeRunner.startDelegate({
      title: '日常技术调研',
      prompt: '查一下某工具版本',
      trustOrigin: 'external',
      notifyTargetKey: 'group:123',
    });
    assert.equal(started.started, true);
    assert.equal(usageChecks, 1, 'native delegate should not query agy quota');
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(capturedProfiles[1], { engine: 'native', model: 'gpt-6.3-astra' });
    assert.match(capturedSystemPrompt, /向发起者返回结论和依据/);
    assert.equal(capturedSystemPrompt.includes('后台持续自主与自演进模式'), false);
    assert.ok(evoRunner.getStatus().quotaPausedReason.includes('11.8%'), 'life delegate must not disturb evolution quota pause status');
  } finally {
    lifeRunner.stop();
    evoRunner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handleSystemRoutes ignores null optional fields while preserving suggestion review and approval contracts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-evo-null-routes-'));
  const cfg = loadConfig(tmpDir);
  const evoStore = new EvolutionStore(':memory:', tmpDir);
  const lifeStore = new LifeStore(':memory:');
  const evalStore = new EvalStore(':memory:');
  const extensionRegistry = new ExtensionRegistry(path.join(tmpDir, 'extensions'));
  const brainManager = new BrainManager({
    rootDir: tmpDir,
    getConfig: () => cfg,
    evalStore,
    gitCommit: 'abc1234',
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    initialPrompt: { systemPrompt: 'sys', roleName: '测', coreBytes: 3, roleBytes: 0, coreOverBudget: false },
  });
  const evoRunner = new EvolutionRunner({
    rootDir: tmpDir,
    getConfig: () => cfg,
    brainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: evoStore,
    lifeStore,
    evalStore,
  });

  const callRoute = async (pathname: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    let status = 0;
    let payload: Record<string, unknown> = {};
    await handleSystemRoutes(
      { method: 'POST', headers } as unknown as IncomingMessage,
      {} as unknown as ServerResponse,
      new URL(`http://127.0.0.1:3200${pathname}`),
      {
        rootDir: tmpDir,
        getConfig: () => cfg,
        setConfig: () => {},
        brainManager,
        evalStore,
        extensionRegistry,
        evolutionStore: evoStore,
        evolutionRunner: evoRunner,
        onHotReload: async () => {},
        readJsonBody: async () => body,
        sendJson: (_r, s, data) => {
          status = s;
          payload = data as Record<string, unknown>;
        },
      },
    );
    return { status, payload };
  };

  try {
    // 1. Self proposal with explicit null optional fields succeeds cleanly without coercing candidateId/priority to 0
    const rNull = await callRoute('/api/evolution/goals', {
      title: '空参立项正常入队',
      kind: 'bugfix',
      ideaOrigin: 'self',
      proposalId: null,
      decision: null,
      candidateId: null,
      priority: null,
      evidence: 'Turn 43325 实查连续失败 3 次',
    });
    assert.equal(rNull.status, 200);
    assert.equal((rNull.payload.goal as { id: number }).id, 1);
    assert.equal((rNull.payload.goal as { priority: number }).priority, 6);

    // 2. Legacy forced-all-params self report (proposalId=1, decision="adopt") creates new goal instead of 404 loop
    const rForcedExisting = await callRoute(
      '/api/evolution/goals',
      {
        title: '严格中转被迫填出最小整数与枚举时正常立项',
        kind: 'bugfix',
        ideaOrigin: 'self',
        proposalId: 1,
        decision: 'adopt',
        candidateId: null,
        priority: null,
        evidence: 'Turn 43333 连续 22 次被迫填 proposalId=1',
      },
      { 'x-qqc-actor': 'foreground', 'x-qqc-trust': 'external', 'x-qqc-scope': 'group:906759656' },
    );
    assert.equal(rForcedExisting.status, 200);
    assert.equal((rForcedExisting.payload.goal as { id: number }).id, 2);

    // 3. Genuine invalid review still returns 404
    const rInvalidReview = await callRoute('/api/evolution/goals', {
      proposalId: 9999,
      decision: 'adopt',
      assessment: '复核不存在编号',
      evidence: '核查记录',
    });
    assert.equal(rInvalidReview.status, 404);

    // 4. evo_checkpoint / evo_goal_update with null optional numbers do not coerce null to 0
    const rUpdate = await callRoute('/api/evolution/goals/update', {
      id: 1,
      priority: null,
      progressNote: '保持原优先级',
    });
    assert.equal(rUpdate.status, 200);
    assert.equal((rUpdate.payload.goal as { priority: number }).priority, 6);

    const rCp = await callRoute('/api/evolution/checkpoint', {
      goalId: 1,
      progressNote: '记录检查点',
      pace: 'idle',
      waitMinutes: null,
    });
    assert.equal(rCp.status, 200);
  } finally {
    evoRunner.stop();
    brainManager.stop();
    evalStore.close();
    lifeStore.close();
    evoStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
