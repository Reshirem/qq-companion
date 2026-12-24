import { AudioInput } from './runtime/audio-input.ts';
import { resolveProviderModelMeta } from './runtime/llm-providers.ts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSystemPrompt,
  collectConfigSecrets,
  ensureConsoleToken,
  loadConfig,
  loadRuntimeState,
  saveRuntimeState,
} from './config.ts';
import { ensureIdentityAnchor } from './evolution/identity-anchor.ts';
import { EvolutionRunner } from './evolution/runner.ts';
import { EvolutionStore } from './evolution/store.ts';
import { getGitHead } from './evolution/worktree.ts';
import { ExtensionRegistry } from './extensions/registry.ts';
import { LifeRunner } from './life/runner.ts';
import { LifeStore } from './life/store.ts';
import { MemoryStore } from './memory/store.ts';
import { QQCardService } from './qq/card-service.ts';
import { CardTemplateStore } from './qq/card-templates.ts';
import { QQChannel } from './qq/channel.ts';
import { MarketStickerStore } from './qq/market-stickers.ts';
import { QQMediaService } from './qq/media-service.ts';
import { BrainManager, HotReloadCoordinator, type BrainMcpSnapshot, type HotReloadTarget } from './runtime/brain-manager.ts';
import { EvalStore } from './runtime/eval-store.ts';
import type { McpServerEntry } from './runtime/plugin-bundle.ts';
import { AttentionScheduler } from './scheduler/attention.ts';
import { DecisionGate } from './scheduler/decision-gate.ts';
import { DEPLOY_RESTART_EXIT_CODE } from './supervisor.ts';
import { WebSearchService } from './web-search/service.ts';
import { createWebServer } from './web/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DRY_RUN = process.env.QQ_COMPANION_DRY_RUN === '1';
const DATA_DIR = process.env.QQ_COMPANION_DATA_DIR
  ? path.resolve(process.env.QQ_COMPANION_DATA_DIR)
  : path.join(ROOT, 'state');

let config = loadConfig(ROOT);
const envPort = Number(process.env.QQ_COMPANION_PORT);
if (Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535) {
  config = { ...config, port: envPort };
}

const consoleToken = ensureConsoleToken(ROOT, config);
const savedState = loadRuntimeState(ROOT);
const gitCommit = getGitHead(ROOT, true);

if (!DRY_RUN) {
  ensureIdentityAnchor(ROOT, {
    activeRole: config.activeRole,
    ownerQQ: config.qq.ownerQQ,
  });
}

const extensionRegistry = new ExtensionRegistry(ROOT);
const getPromptInfo = () => {
  const built = buildSystemPrompt(ROOT, config, {
    includeExtended: true,
    extraAppendix: extensionRegistry.buildSkillIndexPrompt(),
  });
  return {
    systemPrompt: built.prompt,
    roleName: built.roleName,
    coreBytes: built.coreBytes,
    roleBytes: built.roleBytes,
    coreOverBudget: built.coreOverBudget,
  };
};
const initialPrompt = getPromptInfo();

const getMcpSnapshot = (actor: 'foreground' | 'delegate' | 'evolution'): BrainMcpSnapshot => {
  const envBase = {
    QQ_COMPANION_ROOT: ROOT,
    QQ_COMPANION_PORT: String(config.port),
  };
  const mcpServers: Record<string, McpServerEntry> = {
    ...(actor === 'foreground'
      ? {
          qq: {
            command: process.execPath,
            args: [path.join(ROOT, 'src', 'qq', 'mcp-server.ts')],
            env: envBase,
          },
        }
      : {}),
    memory: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'memory', 'mcp-server.ts')],
      env: { ...envBase, LIFE_MCP_ACTOR: actor },
    },
    web: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'web-search', 'mcp-server.ts')],
      env: envBase,
    },
    life: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'life', 'mcp-server.ts')],
      env: { ...envBase, LIFE_MCP_ACTOR: actor },
    },
    system: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'system', 'mcp-server.ts')],
      env: { ...envBase, SYSTEM_MCP_ACTOR: actor },
    },
    ...extensionRegistry.getMcpServers(config.port),
  };
  return {
    mcpServers,
    skills: extensionRegistry.getSkillLinks(),
    trustedExtensionIds: extensionRegistry.getTrustedExtensionIds(),
  };
};

const getSecrets = () => collectConfigSecrets(config, consoleToken);
const dbPath = path.join(DATA_DIR, 'companion.sqlite');
const evalStore = new EvalStore(dbPath, getSecrets);
const lifeStore = new LifeStore(dbPath);
const evolutionStore = new EvolutionStore(dbPath, ROOT);
const memoryStore = new MemoryStore({ rootDir: ROOT, dbPath, getConfig: () => config, getSecrets });
const cardTemplateStore = new CardTemplateStore(dbPath);

const audioInput: AudioInput = new AudioInput({
  getActiveProfile: () => runtime.activeProfile(),
  rootDir: ROOT, getConfig: () => config, getAccount: () => qqChannel.getMediaHost().getAccount(),
});
const runtime = new BrainManager({
  audioInput,
  rootDir: ROOT,
  getConfig: () => config,
  getMcpSnapshot,
  initialPrompt,
  gitCommit, getGitCommit: () => getGitHead(ROOT, true),
  sessions: savedState.sessions,
  pendingCarryover: savedState.pendingCarryover,
  evalStore: config.eval.enabled ? evalStore : undefined,
  onSessionChange: (engine, sessionId) => {
    if (!DRY_RUN) saveRuntimeState(ROOT, { sessions: { [engine]: sessionId } });
  },
  onCarryoverChange: (pendingCarryover) => {
    if (!DRY_RUN) saveRuntimeState(ROOT, { pendingCarryover });
  },
});

const webSearch = new WebSearchService({ getConfig: () => config });
const qqChannel = new QQChannel({
  rootDir: ROOT,
  getConfig: () => config,
  getSecrets,
  resolvePeople: (params) => memoryStore.resolvePeopleForMessages(params),
  getMemoryScopeMeta: (key) => memoryStore.getScopeMeta(key),
  observeCardSegments: (segs) => { cardTemplateStore.observeSegments(segs); },
});
runtime.on('context_reset', () => qqChannel.resetReadContextCache());
const marketStickers = new MarketStickerStore({ rootDir: ROOT });
const mediaService = new QQMediaService({ channel: qqChannel, marketStickers, rootDir: ROOT });
const cardService = new QQCardService({
  channel: qqChannel,
  templates: cardTemplateStore,
  getConfig: () => config,
});
const decisionGate = new DecisionGate({ rootDir: ROOT, router: runtime.router, resolveModel: resolveProviderModelMeta, getConfig: () => config, evalStore });

const hotReloader = new HotReloadCoordinator({
  runtime,
  dryRun: DRY_RUN,
  prepare: (target) => {
    if (target === 'all' || target === 'extensions') {
      extensionRegistry.reload();
    }
    if (target === 'all') {
      const reloadedCfg = loadConfig(ROOT);
      config = { ...reloadedCfg, port: config.port };
    }
  },
  getPromptInfo,
});
function performHotReload(target: HotReloadTarget): Promise<void> {
  return hotReloader.request(target);
}

function waitForForegroundIdle(timeoutMs = 30_000): Promise<void> {
  if (runtime.getStatus().state !== 'busy') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      runtime.off('turn_end', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref();
    runtime.once('turn_end', done);
  });
}

let shuttingDown = false;
function shutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[qq-companion] 收到 ${signal}，正在安全落盘关闭 (exit=${exitCode})…`);
  hotReloader.dispose();
  lifeRunner.stop();
  evolutionRunner.stop();
  scheduler.stop();
  qqChannel.stop();
  runtime.stop();
  memoryStore.close();
  cardTemplateStore.close();
  evolutionStore.close();
  lifeStore.close();
  evalStore.close();
  server.close(() => process.exit(exitCode));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(exitCode), 2000).unref();
}

const scheduler = new AttentionScheduler({
  getConfig: () => config,
  channel: qqChannel,
  decisionGate,
  runtime,
  lifeStore,
  fetchGateImages: (key, ids, max) => mediaService.fetchGateImages(key, ids, max),
  initialSleeping: savedState.sleeping,
  onSleepChange: (sleeping) => {
    if (!DRY_RUN) saveRuntimeState(ROOT, { sleeping });
  },
  onLifeChange: () => lifeRunner.emitStatus(),
  onDrawingChange: () => lifeRunner.drawingChanged(),
  onActivity: () => evolutionRunner.notifyNewActivity(),
});

const lifeRunner = new LifeRunner({
  rootDir: ROOT,
  getConfig: () => config,
  getSecrets,
  brainManager: runtime,
  getMcpSnapshot,
  getSkillIndexAppendix: () => extensionRegistry.buildSkillIndexPrompt(),
  lifeStore,
  memoryStore,
  qqChannel,
  evalStore,
  onThoughtsReady: () => scheduler.notifyProactiveReady(),
  getGrowthFeedback: () => evolutionStore.lifeFeedback(),
  foregroundBusy: () => {
    const s = scheduler.getStatus();
    return runtime.getStatus().state === 'busy' || s.flushing || (!s.sleeping && s.pendingCount > 0);
  },
  readDrawingReference: async (task, ref, signal) => {
    signal.throwIfAborted();
    return ref.startsWith('qqimg:')
      ? mediaService.drawingReference(task.sourceScope!, ref, task.drawing!.account)
      : mediaService.readArtwork(ref);
  },
  onDelegateFinished: (task) => scheduler.enqueueDelegateCompletion(task),
});

const evolutionRunner = new EvolutionRunner({
  rootDir: ROOT,
  getConfig: () => config,
  brainManager: runtime,
  getMcpSnapshot,
  getSkillIndexAppendix: () => extensionRegistry.buildSkillIndexPrompt(),
  evolutionStore,
  lifeStore,
  evalStore,
  onThoughtsReady: () => scheduler.notifyProactiveReady(),
  onHotReload: performHotReload,
  waitForForegroundIdle,
  onRequestDeployRestart: () => shutdown('DEPLOY_RESTART', DEPLOY_RESTART_EXIT_CODE),
});

const server = createWebServer({
  audioInput,
  rootDir: ROOT,
  dryRun: DRY_RUN,
  getConfig: () => config,
  setConfig: (next) => { config = next; audioInput.configChanged(); },
  consoleToken,
  runtime,
  evalStore,
  extensionRegistry,
  evolutionStore,
  evolutionRunner,
  lifeRunner,
  onHotReload: performHotReload,
  qqChannel,
  mediaService,
  cardService,
  marketStickers,
  memoryStore,
  webSearch,
  scheduler,
  decisionGate,
  lifeStore,
});

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

server.listen(config.port, '127.0.0.1', () => {
  if (DRY_RUN) {
    console.log(`[qq-companion] DRY_RUN 冒烟就绪：http://127.0.0.1:${config.port}/api/health`);
    return;
  }
  const fg = config.brain.foreground;
  const evo = config.brain.evolution;
  console.log(`[qq-companion] 控制台已启动：http://127.0.0.1:${config.port}/#token=${consoleToken}`);
  console.log(`[qq-companion] 前台主脑：${fg.engine}/${fg.model} (${fg.reasoningEffort})｜后台演进大脑：${evo.engine}/${evo.model} (${evo.reasoningEffort})`);
  const memSt = memoryStore.getStatus();
  const extCount = extensionRegistry.list().filter((e) => e.enabled).length;
  console.log(`[qq-companion] 记忆 ${memSt.docCount} 篇 · 动态器官 ${extCount} 个 · Git ${gitCommit || '无'} · 托管=${process.env.QQ_COMPANION_SUPERVISED === '1'}`);
  scheduler.start();
  lifeRunner.start();
  evolutionRunner.start();
  if (config.qq.enabled) {
    qqChannel.start().catch((err: unknown) => {
      console.error(`[qq-companion] QQ 通道启动失败：${err instanceof Error ? err.message : String(err)}`);
    });
  }
  runtime.start().then(() => {
    const st = runtime.getStatus();
    console.log(`[qq-companion] 主脑就绪 (engine=${st.engine}, session=${st.sessionId || 'new'}, 角色=${st.roleName || '无'})`);
  }).catch((err: unknown) => {
    console.error(`[qq-companion] 主脑启动失败：${err instanceof Error ? err.message : String(err)}`);
  });
});
