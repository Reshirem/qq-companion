import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { loadConfig } from '../src/config.ts';
import { LifeRunner } from '../src/life/runner.ts';
import { LifeStore } from '../src/life/store.ts';
import { MemoryStore } from '../src/memory/store.ts';
import { EvolutionStore } from '../src/evolution/store.ts';
import { EvolutionRunner } from '../src/evolution/runner.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { ChannelRouter } from '../src/runtime/channel-router.ts';
import { withRouting } from '../src/runtime/routing-config.ts';
import { parseAgyUsageJson } from '../src/runtime/drivers/agy-brain.ts';
import type { BrainManager } from '../src/runtime/brain-manager.ts';
import type { BrainTurnOptions } from '../src/runtime/brain.ts';

test('后台入口共享同一账号余额时，委派、独处、记忆、成长各走各的预留和备用', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-life-'));
  const initial = loadConfig(rootDir);
  initial.activeRole = '小雨';
  initial.memory.enabled = true;
  initial.autonomy.routines.memory_consolidate.enabled = false;
  fs.mkdirSync(path.join(rootDir, 'roles'));
  fs.writeFileSync(path.join(rootDir, 'roles', '小雨.md'), '你叫小雨。');
  const primary = { engine:'agy-acp', model:'gemini-4-neon-high', providerId:'', reasoningEffort:'high' };
  const backup = { engine:'native', model:'solo-only', providerId:'mock', reasoningEffort:'low' };
  initial.llmProviders.providers = [{ id:'mock', name:'Mock', preset:'custom', apiKey:'example',
    apiKeyEnv:'', baseUrl:'https://example.test', systemOneUrl:'' }];
  const cfg = withRouting(initial, { scenes:{
    foreground: { primary, policy:{reserve5hPct:10} },
    delegate: { primary:null, policy:{reserve5hPct:18} },
    solo: { primary:null, policy:{reserve5hPct:30}, fallbacks:[{profile:backup}] },
    memory: { primary:null, policy:{reserve5hPct:15} },
    evolution: { primary:{...primary, engine:'agy'}, policy:{reserve5hPct:40, onLow:'pause'}, fallbacks:[{profile:backup}] },
  } });
  const getConfig = () => cfg;
  const router = new ChannelRouter(getConfig, async options => parseAgyUsageJson(JSON.stringify({
    data:{groups:[{name:'Gemini', buckets:[{window:'5h',remaining_fraction:0.2}]}]},
  }), {...options, fetchedAt:Date.now()}));
  const dbPath = path.join(rootDir, 'state', 'test.sqlite');
  const lifeStore = new LifeStore(dbPath);
  const evalStore = new EvalStore(dbPath);
  const memoryStore = new MemoryStore({ rootDir, dbPath, getConfig });
  const evolutionStore = new EvolutionStore(dbPath, rootDir);
  const calls: string[] = [];
  const brainManager = {
    router,
    createEphemeralBrain(p: Parameters<BrainManager['createEphemeralBrain']>[0]) {
      return {
        async start() {}, stop() {}, getStatus: () => ({sessionId:'s'}), getActiveTurn: () => null,
        async sendPrompt(_prompt:string, opts:BrainTurnOptions) {
          calls.push([opts.trigger, p.profile.engine, p.profile.model, p.guardMode].join('/'));
          const text = opts.trigger === 'memory-consolidate'
            ? '<<<SUMMARY>>>\n已记录\n<<<SCOPE>>>\n# 自我笔记\n- 种花\n<<<END>>>' : '今天种了花';
          return { text, stopReason:'end_turn' };
        },
      };
    },
  } as unknown as BrainManager;
  const shared = {rootDir, getConfig, brainManager, lifeStore, evalStore,
    getMcpSnapshot: () => ({mcpServers:{}, skills:[], trustedExtensionIds:[]}), getSkillIndexAppendix: () => ''};
  const life = new LifeRunner({...shared, memoryStore});
  const growth = new EvolutionRunner({...shared, evolutionStore});
  t.after(() => {
    life.stop(); growth.stop();
    lifeStore.close(); evolutionStore.close(); evalStore.close(); memoryStore.close();
    fs.rmSync(rootDir, {recursive:true, force:true});
  });
  growth.setPaused(true);
  life.start();
  const delegate = await life.startDelegate({title:'测试', prompt:'记录一件事', sourceScope:'group:111', trustOrigin:'external'});
  assert.ok(delegate.started);
  assert.equal((await life.waitForTask(delegate.task.id))?.status, 'completed');
  assert.ok(life.startFreeSolo());
  await flush();
  assert.equal(lifeStore.getSolo().lastStatus, 'ok');
  evalStore.recordTurn({
    turnId:'t', sessionId:'s', trigger:'webui', model:'test', reasoningEffort:'high', roleName:cfg.activeRole,
    promptPreview:'种花', assistantText:'好', thinkingText:'', toolCalls:[], stopReason:'end_turn',
    errorText:'', durationMs:10,
    usage:{inputTokens:10, cachedReadTokens:0, outputTokens:1, reasoningTokens:0, costUsdTicks:0, apiDurationMs:1},
  });
  assert.equal((await life.runMemoryConsolidateNow()).status, 'ok');
  assert.equal((await growth.resolveEffectiveBrain()).ok, false);
  assert.equal(growth.getStatus().paused, true);
  assert.equal((await router.plan('foreground')).profile.engine, 'agy-acp');
  assert.deepEqual(calls, [
    'delegate/agy-acp/gemini-4-neon-high/',
    'free-solo/native/solo-only/',
    'memory-consolidate/agy-acp/gemini-4-neon-high/no_tools',
  ]);
  assert.equal(router.last('delegate')?.index, 0);
  assert.equal(router.last('solo')?.index, 1);
  assert.equal(router.last('memory')?.index, 0);
  assert.equal(router.last('evolution')?.status, 'paused');
});
