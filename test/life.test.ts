import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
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
  runMemoryConsolidate,
  stripMessageIdAnchors,
  validateScopeRewrite,
  type ConsolidateQQChannelLike,
} from '../src/life/memory-consolidate.ts';
import {
  ensureWorkspaceScaffold,
  LifeStore,
  listWorkspaceFiles,
  readWorkspaceFile,
} from '../src/life/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { handleLifeRoutes } from '../src/web/life-routes.ts';
import { soloContext } from '../src/life/solo.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('autonomous contact keeps channel boundaries and legacy contact settings survive mode switches', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-contact-'));
  const store = new LifeStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  let cfg = loadConfig(rootDir);
  const group = 'group:60001';
  assert.equal(store.checkProactiveEligibility(group, cfg).allowed, true);
  assert.equal(cfg.autonomy.proactiveMode, 'autonomous');
  assert.equal(store.checkProactiveEligibility('invalid', cfg).reason, 'invalid_target');
  assert.equal(store.checkProactiveEligibility('', cfg).reason, 'no_target');
  const denied = { isChannelKeyAllowed: () => false };
  assert.equal(store.checkProactiveEligibility(group, cfg, denied).reason, 'channel_disallowed');
  const file = path.join(rootDir, 'config.json');
  fs.copyFileSync(path.join(ROOT, 'config.example.json'), file);
  assert.equal(loadConfig(rootDir).autonomy.proactiveMode, 'autonomous');
  fs.writeFileSync(file, JSON.stringify({ autonomy: { freeSolo: { enabled: false } } }));
  assert.equal(loadConfig(rootDir).autonomy.proactiveMode, 'autonomous');
  fs.writeFileSync(file, JSON.stringify({ autonomy: { proactiveAllowPrivate: false,
    proactiveAllowGroups: ['60002'], proactiveCooldownMin: 45, maxDailyProactivePerKey: 1 } }));
  cfg = loadConfig(rootDir);
  const original = cfg.autonomy;
  assert.equal(cfg.autonomy.proactiveMode, 'rules');
  assert.equal(store.checkProactiveEligibility('private:55555', cfg).reason, 'private_disabled');
  assert.equal(store.checkProactiveEligibility(group, cfg).reason, 'group_not_whitelisted');
  async function change(body: Record<string, unknown>, actor = 'webui') {
    let status = 0;
    const req: Partial<IncomingMessage> = { method: 'POST', headers: { 'x-mcp-actor': actor } };
    await handleLifeRoutes(req as IncomingMessage,
      {} as ServerResponse, new URL('http://localhost/api/life/config'), {
        rootDir, lifeStore: store, getConfig: () => cfg, setConfig: next => { cfg = next; },
        readJsonBody: async () => body, sendJson: (_, code) => { status = code; },
      });
    return status;
  }
  assert.equal(await change({ proactiveMode: 'autonomous' }, 'external'), 403);
  assert.equal(await change({ proactiveMode: 'invalid' }), 400);
  assert.equal(loadConfig(rootDir).autonomy.proactiveMode, 'rules');
  assert.equal(await change({ proactiveMode: 'autonomous' }), 200);
  assert.equal(await change({ freeSolo: { enabled: false } }), 200);
  cfg = loadConfig(rootDir);
  assert.equal(cfg.autonomy.proactiveMode, 'autonomous');
  assert.equal(store.checkProactiveEligibility('private:55555', cfg).allowed, true);
  store.recordProactiveSent(group, 'share');
  assert.equal(store.checkProactiveEligibility(group, cfg).allowed, true);
  assert.equal(store.checkProactiveEligibility(group, cfg, denied).reason, 'channel_disallowed');
  const context = soloContext(store, rootDir, cfg, Date.now());
  assert.match(context, /QQ 通道/);
  assert.doesNotMatch(context, /60002/);
  assert.equal(await change({ proactiveMode: 'rules' }), 200);
  assert.deepEqual(loadConfig(rootDir).autonomy, { ...original, freeSolo: cfg.autonomy.freeSolo });
  assert.equal(store.checkProactiveEligibility(group, cfg).reason, 'group_not_whitelisted');
});

test('thought retries coalesce while pending and while the same send awaits a reply', t => {
  let now = Date.now();
  const store = new LifeStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const thought = { summary: '想说一件新鲜事', targetKey: 'group:60001' };
  const pending = store.pushThought(thought);
  assert.equal(store.pushThought(thought).id, pending.id);
  store.resolveThought(pending.id, 'handed_off');
  assert.equal(store.pushThought(thought).id, pending.id);
  store.resolveThought(pending.id, 'sent');
  store.recordProactiveSent(thought.targetKey, 'share', now);
  now += 1_000;
  assert.equal(store.pushThought(thought).id, pending.id);
  assert.notEqual(store.pushThought({ ...thought, summary: '刚收到其他消息' }).id, pending.id);
  assert.notEqual(store.pushThought({ ...thought, targetKey: 'group:60002' }).id, pending.id);
  store.markIncomingReply(thought.targetKey);
  const fresh = store.pushThought(thought);
  assert.notEqual(fresh.id, pending.id);
  now = fresh.expiresAt;
  assert.notEqual(store.pushThought(thought).id, fresh.id);
  const owner = { summary: '回家啦', ownerQQ: '88888' };
  const implicit = store.pushThought(owner);
  assert.equal(store.pushThought({ ...owner, targetKey: 'private:88888' }).id, implicit.id);
  assert.notEqual(store.pushThought({ ...owner, targetKey: 'private:77777' }).id, implicit.id);
});

test('LifeStore persists self_state, intents, thoughts, and proactive eligibility/cooldown rules', () => {
  let now = Date.parse('2026-12-07T08:00:00Z');
  const store = new LifeStore(':memory:', { now: () => now });
  const cfg = loadConfig(os.tmpdir());
  cfg.qq.ownerQQ = '88888';
  cfg.autonomy.proactiveMode = 'rules';
  cfg.autonomy.proactiveAllowPrivate = true;
  cfg.autonomy.proactiveAllowGroups = ['60001'];
  cfg.autonomy.proactiveCooldownMin = 120;
  cfg.autonomy.maxDailyProactivePerKey = 2;
  cfg.autonomy.requireReplyBeforeFollowup = true;

  try {
    assert.equal(store.getState().statusText, '');
    const st = store.updateState({ statusText: '刚翻完新游戏口碑', focus: '独立游戏', updatedBy: 'solo' });
    assert.equal(st.statusText, '刚翻完新游戏口碑');
    assert.equal(st.focus, '独立游戏');
    assert.equal(st.updatedBy, 'solo');

    const soloIntent = store.createIntent({ kind: 'solo', title: '查下周末发售表', inMinutes: 10, createdBy: 'foreground' });
    const followup = store.createIntent({ kind: 'followup', title: '问阿明面试咋样', targetKey: 'private:50001', inMinutes: 5 });
    const reminder = store.createIntent({ kind: 'reminder', title: '喊哥哥打本', targetKey: 'private:88888', inMinutes: 5 });
    assert.equal(store.claimNextDueIntent({ nowMs: now }), null);

    now += 10 * 60_000;
    const c1 = store.claimNextDueIntent({ soloOnly: false, nowMs: now });
    assert.equal(c1?.id, reminder.id);
    assert.equal(c1?.status, 'triggered');
    const c2 = store.claimNextDueIntent({ soloOnly: false, nowMs: now });
    assert.equal(c2?.id, followup.id);
    assert.equal(store.claimNextDueIntent({ soloOnly: false, nowMs: now }), null);

    const s1 = store.claimNextDueIntent({ soloOnly: true, nowMs: now });
    assert.equal(s1?.id, soloIntent.id);
    store.updateIntentStatus(s1!.id, 'done');
    assert.equal(store.getIntent(s1!.id)?.status, 'done');

    assert.equal(store.checkProactiveEligibility('group:99999', cfg, { nowMs: now }).reason, 'group_not_whitelisted');
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now }).allowed, true);
    assert.equal(store.checkProactiveEligibility('', cfg, { nowMs: now }).resolvedKey, 'private:88888');

    store.recordProactiveSent('group:60001', 'share', now);
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now + 1000 }).reason, 'awaiting_reply');
    store.markIncomingReply('group:60001');
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now + 60_000 }).reason, 'cooldown');
    now += 121 * 60_000;
    assert.equal(store.checkProactiveEligibility('group:60001', cfg, { nowMs: now }).allowed, true);

    const expired = store.pushThought({ summary: '过期的想法', targetKey: 'private:88888', ttlHours: 0.25 });
    const fresh = store.pushThought({ summary: '新鲜的想法', targetKey: '', mood: '开心', ttlHours: 6 });
    now += 20 * 60_000;
    const claimed = store.claimNextEligibleThought(cfg, { nowMs: now });
    assert.equal(claimed?.thought.id, fresh.id);
    assert.equal(store.getThought(expired.id)?.status, 'expired');
  } finally {
    store.close();
  }
});

test('life candidates deduplicate by source and evidence and only trusted adoption updates state', () => {
  const store = new LifeStore(':memory:');
  try {
    const first = store.createCandidate({
      kind: 'interest', title: '研究像素风地图', detail: '最近多次提到地图编辑',
      sourceScope: 'group:60001', trustOrigin: 'trusted', evidenceHash: 'same-evidence',
    });
    const second = store.createCandidate({
      kind: 'interest', title: '研究像素风地图', detail: '补充说明',
      sourceScope: 'group:60001', trustOrigin: 'trusted', evidenceHash: 'same-evidence',
    });
    assert.equal(second.id, first.id);
    assert.equal(store.listCandidates({ sourceScope: 'group:60001' }).length, 1);

    const state = store.createCandidate({
      kind: 'state', title: '最近关注', detail: '想继续看独立游戏资料',
      sourceScope: 'private:88888', trustOrigin: 'external',
    });
    assert.equal(store.getState().focus, '');
    store.updateCandidate(state.id, { status: 'active' }, { applyState: true, updatedBy: 'solo' });
    assert.equal(store.getState().focus, '最近关注');
    assert.equal(store.getState().statusText, '想继续看独立游戏资料');
  } finally {
    store.close();
  }
});

test('workspace file preview lists safe files and blocks path traversal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-ws-'));
  try {
    const ws = path.join(tmpDir, 'workspace');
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

test('life stdio MCP server responds to initialize and exposes life, drawing and delegate tools', async () => {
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
      'self_draw',
      'self_delegate',
      'self_delegate_list',
    ],
  );
});

test('dual-file role cards isolate .ext.md and buildSystemPrompt appends extraAppendix cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-dual-role-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'roles'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'prompts', 'core.md'), '自然松弛纯文本。\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '双卡角.md'), '# 双卡基础', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'roles', '双卡角.ext.md'), '# 双卡扩展', 'utf8');

    const cfg = { ...loadConfig(tmpDir), rolesDir: './roles', activeRole: '双卡角' };
    const cards = listRoleCards(tmpDir, cfg);
    assert.equal(cards.length, 1);
    assert.equal(readRoleCardParts(tmpDir, cfg, '双卡角').extended, '# 双卡扩展');

    const bgPrompt = buildSystemPrompt(tmpDir, cfg, { includeExtended: false });
    const fgPrompt = buildSystemPrompt(tmpDir, cfg, { includeExtended: true, extraAppendix: '## 动态技能索引' });
    assert.ok(!bgPrompt.prompt.includes('双卡扩展'));
    assert.ok(fgPrompt.prompt.includes('双卡扩展'));
    assert.ok(fgPrompt.prompt.includes('动态技能索引'));

    const fixedNow = Date.parse('2026-12-10T15:00:00Z');
    const s1 = snapshotPromptBundle(tmpDir, cfg, 'manual', fixedNow);
    assert.ok(fs.existsSync(path.join(s1.dir, 'core.md')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('memory_consolidate sentinel parsing, negative 64-bit cursor, and direct runMemoryConsolidate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-memcons-'));
  const dbPath = path.join(tmpDir, 'state', 'companion.sqlite');
  const lifeStore = new LifeStore(dbPath);
  const cfg = loadConfig(tmpDir);
  cfg.qq.allow.groups = ['10002'];
  const memoryStore = new MemoryStore({ rootDir: tmpDir, dbPath, getConfig: () => cfg });

  try {
    const saved = lifeStore.saveMemoryScopeCursor('group:10002', 1_750_000_050, '-9223372036854775001');
    assert.equal(saved.lastNativeId, '-9223372036854775001');
    assert.equal(isRoutineDueToday({ enabled: true, time: '04:00' }, '', new Date(2026, 11, 10, 4, 0).getTime()), true);

    const parsed = parseConsolidateOutput([
      '<<<SUMMARY>>>',
      '整理群聊事实',
      '<<<SCOPE>>>',
      '# 会话笔记：group:10002',
      '- 周末一起打"怪猎" (id:7718082256134749278)',
      '<<<PERSON:20002|impression>>>',
      '动作游戏常客',
      '<<<INTEREST>>>',
      '研究像素风地图',
      'detail: 想试试地图编辑',
      'rationale: 最近多次提到相关内容',
      'next: 独处时先看一个教程',
      'evidence: group-10002-interest-1',
      '<<<END>>>',
    ].join('\n'));
    assert.equal(parsed.summary, '整理群聊事实');
    assert.equal(parsed.interestCandidates[0]?.title, '研究像素风地图');
    assert.equal(parsed.interestCandidates[0]?.nextStep, '独处时先看一个教程');
    assert.ok(!parsed.scopeContent?.includes('id:7718'));
    assert.equal(stripMessageIdAnchors('事实 (id:7718082256134749278)。'), '事实。');
    assert.equal(validateScopeRewrite('a\n'.repeat(20), 'a\n'.repeat(18), 4096, false).ok, true);

    const fakeChannel: ConsolidateQQChannelLike = {
      isKeyAllowed: () => true,
      listConversations: () => ({ conversations: [{ key: 'group:10002' }] }),
      readScopeMessagesSince: async () => [
        {
          nativeId: '101',
          unixSec: 1_750_000_100,
          message: {
            messageId: '101',
            time: 1_750_000_100_000,
            userId: '20002',
            sender: '乙',
            isSelf: false,
            text: '周末一起打怪猎🎮'.padEnd(799, '甲') + '😀',
            replyTo: { messageId: '100', userId: '20003', sender: '丙', text: '乙'.repeat(47) + '😀' },
          },
        },
      ],
    };

    const res = await runMemoryConsolidate({
      rootDir: tmpDir,
      mode: 'manual',
      getConfig: () => cfg,
      getSecrets: () => [],
      lifeStore,
      memoryStore,
      qqChannel: fakeChannel,
      invokeModel: async ({ userPrompt }) => {
        assert.ok(userPrompt.isWellFormed(), '爬楼请求中不能包含孤立代理项');
        assert.ok(userPrompt.endsWith('周末一起打怪猎🎮'.padEnd(799, '甲')));
        assert.ok(userPrompt.includes('乙'.repeat(47) + ']'));
        return {
          ok: true,
          text: '<<<SUMMARY>>>\n记录周末约打怪猎\n<<<SCOPE>>>\n# 会话笔记：group:10002\n\n- 2026-12-16: 乙约周末一起打怪猎\n<<<END>>>',
        };
      },
      isCanceled: () => false,
    });
    assert.equal(res.status, 'ok');
    assert.ok(memoryStore.readRawRel('scopes/group-10002.md').includes('乙约周末一起打怪猎'));
  } finally {
    memoryStore.close();
    lifeStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
