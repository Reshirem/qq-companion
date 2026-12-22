import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { EvolutionRunner } from '../src/evolution/runner.ts';
import { EvolutionStore } from '../src/evolution/store.ts';
import type { ExtensionRegistry } from '../src/extensions/registry.ts';
import { LifeStore } from '../src/life/store.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { createWebServer } from '../src/web/server.ts';
import { ApprovalPanel } from '../src/web/public/panels/evolution.js';

test('owner can inspect evidence, toggle policy and decide deferred suggestions', () => {
  const actions: unknown[] = [];
  const controls: any[] = [];
  const walk = (node: any): string => {
    if (Array.isArray(node)) return node.map(walk).join('');
    if (!node?.props) return String(node ?? '');
    if (node.type === 'input' || node.type === 'button') controls.push(node.props);
    return walk(node.props.children);
  };
  const text = walk(ApprovalPanel({
    state: { requireExternalApproval: true, approvals: [{
      id: 17, sourceScope: 'private:60002', title: '图像质量', ownerDecision: 'defer',
      assessment: '保留画质但增加流量', evidence: '压缩痕迹',
    }] }, busy: false,
    onPolicy: (value: boolean) => actions.push(value),
    onDecision: (id: number, decision: string) => actions.push([id, decision]),
  }));
  for (const value of ['图像质量', 'private:60002', '已暂缓', '保留画质但增加流量', '压缩痕迹']) assert.ok(text.includes(value));
  assert.equal(controls[0].checked, true);
  controls[0].onChange({ currentTarget: { checked: false } });
  for (const button of controls.slice(1)) button.onClick();
  assert.deepEqual(actions, [false, [17, 'approve'], [17, 'defer'], [17, 'reject']]);
});

test('external suggestion review follows original source, survives restart and guards the experiment entry', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-approval-'));
  const file = path.join(rootDir, 'state', 'fixture.sqlite');
  const cfg = loadConfig(rootDir);
  const getConfig = () => cfg;
  const evalStore = new EvalStore(file);
  const lifeStore = new LifeStore(file);
  const evolutionStore = new EvolutionStore(file, rootDir);
  const runtime = new EventEmitter() as unknown as BrainManager;
  const evolutionRunner = new EvolutionRunner({
    rootDir, getConfig, brainManager: runtime, lifeStore, evolutionStore, evalStore,
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
  });
  evolutionStore.setMeta('paused', '1');
  const wake: number[] = [];
  t.mock.method(evolutionRunner, 'wakeForNewGoal', (goal: {id: number}) => wake.push(goal.id));
  const token = 'anonymous-console-token';
  let scope = 'group:60001';
  const server = createWebServer({
    rootDir, dryRun: true, getConfig, setConfig: () => {}, consoleToken: token, runtime,
    evalStore, lifeStore, evolutionStore, evolutionRunner, onHotReload: async () => {},
    scheduler: Object.assign(new EventEmitter(), {
      getActiveTrustTier: () => 'external', getActiveSourceScope: () => scope,
    }) as any,
    extensionRegistry: { list: () => [] } as unknown as ExtensionRegistry,
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    evolutionRunner.stop();
    evolutionStore.close();
    evalStore.close();
    lifeStore.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const api = async (route: string, body?: object, actor = 'webui', expected = 200) => {
    const response = await fetch('http://127.0.0.1:' + address.port + '/api/evolution/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-console-token': token, 'x-mcp-actor': actor, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json() as any;
    assert.equal(response.status, expected, route + ' ' + JSON.stringify(data));
    return data;
  };
  const suggest = async () => (await api('goals', {
    title: '外部建议', trustOrigin: 'trusted', sourceScope: 'webui', status: 'queued',
  }, 'foreground')).goal;
  const assessment = '收益是保留画质，风险是传输变慢';
  const evidence = '对照样本可见压缩痕迹';
  const adopt = async (proposalId: number) => (await api('goals', {
    proposalId, decision: 'adopt', assessment, evidence, runNow: true,
  }, 'evolution')).goal;
  assert.equal((await api('state')).requireExternalApproval, false);
  const first = await suggest();
  assert.equal((await adopt(first.id)).status, 'queued');
  const run = evolutionStore.createRun({ goalId: first.id, mode: 'worktree', acceptanceCriteria: '原图大小正确' });
  const proposal = await suggest();
  for (const actor of ['foreground', 'evolution', 'free_solo', 'delegate', 'external']) {
    await api('approval-policy', { enabled: true }, actor, 403);
  }
  await api('approval-policy', { enabled: 'false' }, 'webui', 400);
  await api('approval-policy', { enabled: true });
  assert.equal((await api('state')).requireExternalApproval, true);
  assert.deepEqual(evolutionStore.getRun(run.id), run);
  await api('approvals', { id: proposal.id, decision: 'approve' }, 'webui', 409);
  assert.equal((await api('goals', { proposalId: proposal.id, decision: 'defer', assessment }, 'foreground')).goal.status, 'proposed');
  await api('goals', { proposalId: proposal.id, decision: 'adopt', assessment }, 'foreground', 400);
  const pending = await adopt(proposal.id);
  assert.equal(pending.status, 'pending_approval');
  assert.equal(pending.sourceScope, scope);
  assert.equal(pending.trustOrigin, 'external');
  assert.equal(pending.assessment, assessment);
  assert.equal(pending.evidence, evidence);
  assert.deepEqual(wake, [first.id]);
  assert.equal(evolutionStore.listGoals({ status: 'open' }).some(g => g.id === proposal.id), false);
  const runInput = { goalId: proposal.id, mode: 'worktree' as const, acceptanceCriteria: '实验不应开始' };
  assert.throws(() => evolutionRunner.beginRun(runInput), /号主/);
  assert.throws(() => evolutionStore.createRun(runInput), /号主/);
  assert.throws(() => evolutionStore.updateGoal(proposal.id, { status: 'active' }), /号主/);
  assert.throws(() => evolutionStore.updateGoal(proposal.id, { hypothesis: '换一个目标' }), /号主/);
  await api('goals', { proposalId: proposal.id, decision: 'adopt', assessment, evidence }, 'foreground', 400);
  for (const actor of ['foreground', 'evolution', 'free_solo', 'delegate', 'external']) {
    await api('approvals', { id: proposal.id, decision: 'approve', actor: 'webui' }, actor, 403);
  }
  const pendingState = await api('state?limit=1');
  assert.equal(pendingState.status.counts.pendingApprovals, 1);
  assert.deepEqual(pendingState.approvals, [pending]);
  assert.equal((await api('state?brief=1', undefined, 'foreground')).approvals, undefined);
  const review = (id: number, decision: string, expected = 200) =>
    api('approvals', { id, decision }, 'webui', expected);
  await review(proposal.id, 'adopt', 400);
  const deferred = (await review(proposal.id, 'defer')).goal;
  assert.equal(deferred.ownerDecision, 'defer');
  assert.equal(deferred.status, 'pending_approval');
  assert.throws(() => evolutionStore.requireRunnableGoal(proposal.id), /号主/);
  const anotherConnection = new EvolutionStore(file, rootDir);
  try {
    assert.equal(anotherConnection.requireExternalApproval, true);
    assert.deepEqual(anotherConnection.getGoal(proposal.id), deferred);
  } finally { anotherConnection.close(); }
  scope = 'private:60002';
  const rejected = await adopt((await suggest()).id);
  assert.equal(rejected.sourceScope, scope);
  assert.equal(rejected.status, 'pending_approval');
  assert.equal((await review(rejected.id, 'reject')).goal.status, 'abandoned');
  assert.equal(evolutionStore.getGoal(rejected.id)?.ownerDecision, 'reject');
  await review(rejected.id, 'approve', 409);
  assert.throws(() => evolutionStore.updateGoal(rejected.id, { status: 'queued' }));
  const dismissed = await suggest();
  assert.equal((await api('goals', { decision: 'dismiss', proposalId: dismissed.id, assessment }, 'foreground')).goal.status, 'abandoned');
  assert.deepEqual(wake, [first.id]);
  const self = (await api('goals', { ideaOrigin: 'self', title: '自主分析', evidence }, 'foreground')).goal;
  assert.equal(self.status, 'queued');
  assert.equal(self.trustOrigin, 'external');
  const assigned = (await api('goals', { title: '号主直派' })).goal;
  assert.equal(assigned.status, 'queued');
  const trusted = (await api('goals', { title: '可信来源建议', ideaOrigin: 'suggestion' })).goal;
  assert.equal((await adopt(trusted.id)).status, 'queued');
  const interest = evolutionStore.createGoal({ title: '兴趣', candidateId: 4, trustOrigin: 'external' });
  assert.equal(interest.status, 'queued');
  await api('approval-policy', { enabled: false });
  assert.equal(evolutionStore.getGoal(proposal.id)?.status, 'pending_approval');
  assert.equal((await adopt((await suggest()).id)).status, 'queued');
  const approved = (await review(proposal.id, 'approve')).goal;
  assert.equal(approved.status, 'queued');
  assert.equal(approved.ownerDecision, 'approve');
  assert.equal(approved.assessment, assessment);
  assert.equal(approved.evidence, evidence);
  assert.equal(evolutionStore.requireRunnableGoal(proposal.id).id, proposal.id);
  await review(proposal.id, 'approve', 409);
  assert.equal(wake.filter(id => id === proposal.id).length, 1);
  assert.equal((await api('state')).approvals.length, 0);
  assert.equal(evolutionStore.getMeta('paused'), '1');
  assert.deepEqual(evolutionStore.listRuns(), [run]);
});
