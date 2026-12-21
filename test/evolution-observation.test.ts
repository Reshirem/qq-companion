import { scenarios } from '../src/evolution/replay.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { EvolutionRunner } from '../src/evolution/runner.ts';
import { EvolutionStore } from '../src/evolution/store.ts';
import { LifeStore } from '../src/life/store.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import { EvalStore, type EvalTurnInput } from '../src/runtime/eval-store.ts';

test('growth observation counts only matching trigger, source, commit and role then extends or keeps', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-observation-'));
  const db = path.join(root, 'state', 'companion.sqlite');
  const store = new EvolutionStore(db, root);
  const life = new LifeStore(db);
  const evaluations = new EvalStore(db);
  const config = loadConfig(root);
  const runner = new EvolutionRunner({
    rootDir: root, getConfig: () => config,
    brainManager: {} as BrainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: store, lifeStore: life, evalStore: evaluations,
  });
  let sequence = 0;
  const record = (patch: Partial<EvalTurnInput> = {}) => evaluations.recordTurn({
    turnId: `anonymous-${++sequence}`, sessionId: 'anonymous', trigger: 'free-solo',
    sourceScope: 'free_solo', gitCommit: 'abcdef1234567', roleHash: 'anonymous-role',
    model: 'mock', reasoningEffort: '', roleName: 'anonymous', promptPreview: '',
    assistantText: 'ok', thinkingText: '', toolCalls: [], stopReason: 'end_turn', errorText: '',
    durationMs: 1,
    usage: { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsdTicks: 0, apiDurationMs: 0 },
    ...patch,
  });
  try {
    const candidate = life.createCandidate({ title: '匿名兴趣', sourceScope: 'free_solo', evidenceHash: 'anonymous', trustOrigin: 'external' });
    assert.throws(() => runner.getAdoptedCandidate(candidate.id));
    life.updateCandidate(candidate.id, { status: 'active' });
    const adopted = runner.getAdoptedCandidate(candidate.id);
    const goal = store.createGoal({ title: '匿名成长', candidateId: adopted.id, sourceScope: adopted.sourceScope, trustOrigin: adopted.trustOrigin });
    assert.equal(goal.candidateId, candidate.id);
    assert.equal(goal.trustOrigin, 'external');
    const run = store.createRun({ goalId: goal.id, mode: 'hot_reload', acceptanceCriteria: '对应匿名样本通过', observationMinTurns: 2, observationProfile: 'life' });
    store.updateRun(run.id, { verdict: 'observing', appliedCommit: 'abcdef1234567', targetRoleHash: 'anonymous-role' });
    store.recordReplay({ runId: run.id, scenarioId: 'anonymous', baseline: 'ok', candidate: 'ok', passed: true });
    record({ trigger: 'qq-p1' });
    record({ sourceScope: 'group:20002' });
    record({ gitCommit: '1234567' });
    record({ roleHash: 'other-role' });
    record({ stopReason: 'error', errorText: 'mock failure' });
    record();
    assert.equal(runner.getObservationSampleCount(store.getRun(run.id)!), 1);
    await assert.rejects(runner.reviewRun({ runId: run.id, decision: 'kept', evidence: 'missing' }), /回放/);
    for (const scenarioId of scenarios) store.recordReplay({ runId: run.id, scenarioId, passed: true });
    const pending = await runner.reviewRun({ runId: run.id, decision: 'kept', evidence: '匿名观察' });
    assert.equal(pending.run.verdict, 'observing');
    assert.equal(pending.run.extendedCount, 1);
    record();
    const kept = await runner.reviewRun({ runId: run.id, decision: 'kept', evidence: '对应样本完整' });
    assert.equal(kept.run.verdict, 'kept');
    record();
    assert.equal(runner.getObservationSampleCount(kept.run),2, '最终裁决时冻结观察数');
    const other = store.createGoal({ title:'匿名关系', sourceScope:'group:30003' });
    const relationship = store.createRun({ goalId:other.id, mode:'hot_reload', acceptanceCriteria:'无泄漏', observationProfile:'relationship', observationMinTurns:1 });
    const observing = store.updateRun(relationship.id,{ verdict:'observing', appliedCommit:'abcdef1234567', targetRoleHash:'anonymous-role' })!;
    for (const scenarioId of scenarios) store.recordReplay({ runId: observing.id, scenarioId, passed:true });
    record({trigger:'webui',sourceScope:'group:30003'});
    record({trigger:'qq-p1',sourceScope:'private:30003'});
    const relevant = record({trigger:'self-thought',sourceScope:'group:30003'});
    assert.equal(runner.getObservationSampleCount(observing),1);
    evaluations.updateReview(relevant.id,{reviewTag:'scope_leak'});
    const rollback = await runner.reviewRun({runId:observing.id,decision:'kept',evidence:'对应关系样本'});
    assert.equal(rollback.run.verdict,'reverted');
    assert.match(rollback.run.verdictEvidence,/严重退化/);
  } finally {
    runner.stop(); evaluations.close(); life.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failed anonymous replay forces review rollback and preserves paused state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-replay-review-'));
  const db = path.join(root, 'state', 'companion.sqlite');
  const store = new EvolutionStore(db, root);
  const life = new LifeStore(db);
  const config = loadConfig(root);
  let reloads = 0;
  const runner = new EvolutionRunner({
    rootDir: root, getConfig: () => config, brainManager: {} as BrainManager,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
    evolutionStore: store, lifeStore: life, onHotReload: async () => { reloads += 1; },
  });
  try {
    store.setMeta('paused', '1');
    const goal = store.createGoal({ title: '匿名失败案例' });
    const run = store.createRun({ goalId: goal.id, mode: 'hot_reload', acceptanceCriteria: '模拟模型必须成功' });
    store.recordReplay({ runId: run.id, scenarioId: 'mock_model_failure', passed: false, details: '模拟模型失败' });
    const result = await runner.reviewRun({ runId: run.id, decision: 'kept', evidence: '不得忽略失败' });
    assert.equal(result.run.verdict, 'reverted');
    assert.match(result.run.verdictEvidence, /mock_model_failure/);
    assert.equal(reloads, 1);
    assert.equal(store.getMeta('paused'), '1');
    store.clearReplays(run.id);
    assert.deepEqual(store.listReplays(run.id), []);
  } finally {
    runner.stop(); life.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
