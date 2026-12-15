import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSystemPrompt,
  collectConfigSecrets,
  ensureConsoleToken,
  loadConfig,
  loadRuntimeState,
  resolveActiveGrokModelId,
  saveRuntimeState,
} from './config.ts';
import { AgyDevRunner } from './dev/agy-runner.ts';
import { DevJobStore } from './dev/store.ts';
import { SoloLifeRunner } from './life/solo-runner.ts';
import { LifeStore } from './life/store.ts';
import { MemoryStore } from './memory/store.ts';
import { QQCardService } from './qq/card-service.ts';
import { CardTemplateStore } from './qq/card-templates.ts';
import { QQChannel } from './qq/channel.ts';
import { MarketStickerStore } from './qq/market-stickers.ts';
import { QQMediaService } from './qq/media-service.ts';
import { EvalStore } from './runtime/eval-store.ts';
import { GrokAcpRuntime, syncManagedGrokModelConfig } from './runtime/grok-acp.ts';
import { ensureGrokPluginBundle } from './runtime/plugin-bundle.ts';
import { AttentionScheduler } from './scheduler/attention.ts';
import { DecisionGate } from './scheduler/decision-gate.ts';
import { WebSearchService } from './web-search/service.ts';
import { createWebServer } from './web/server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let config = loadConfig(ROOT);
const consoleToken = ensureConsoleToken(ROOT, config);
const savedState = loadRuntimeState(ROOT);
const promptInfo = buildSystemPrompt(ROOT, config, { includeExtended: true });

if (promptInfo.coreOverBudget) {
  console.warn(`[warn] prompts/core.md (${promptInfo.coreBytes} B) 超过 5 KB 硬预算，请及时精简。`);
}

const bundle = ensureGrokPluginBundle({
  rootDir: ROOT,
  readOnlyGuard: config.grok.readOnlyGuard,
  mcpServers: {
    qq: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'qq', 'mcp-server.ts')],
      env: { QQ_COMPANION_ROOT: ROOT, QQ_COMPANION_PORT: String(config.port) },
    },
    memory: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'memory', 'mcp-server.ts')],
      env: { QQ_COMPANION_ROOT: ROOT, QQ_COMPANION_PORT: String(config.port) },
    },
    web: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'web-search', 'mcp-server.ts')],
      env: { QQ_COMPANION_ROOT: ROOT, QQ_COMPANION_PORT: String(config.port) },
    },
    life: {
      command: process.execPath,
      args: [path.join(ROOT, 'src', 'life', 'mcp-server.ts')],
      env: { QQ_COMPANION_ROOT: ROOT, QQ_COMPANION_PORT: String(config.port), LIFE_MCP_ACTOR: 'foreground' },
    },
  },
});

const getSecrets = () => collectConfigSecrets(config, consoleToken);
const dbPath = path.join(ROOT, 'state', 'companion.sqlite');
const evalStore = new EvalStore(dbPath, getSecrets);
const lifeStore = new LifeStore(dbPath);
const devStore = new DevJobStore(dbPath, { getSecrets });
const memoryStore = new MemoryStore({ rootDir: ROOT, dbPath, getConfig: () => config, getSecrets });
const cardTemplateStore = new CardTemplateStore(dbPath);

const initialGrokModel = resolveActiveGrokModelId(config.grok);
try {
  if (config.grok.providerId) {
    const activeProvider = config.llmProviders.providers.find((p) => p.id === config.grok.providerId);
    if (activeProvider) {
      syncManagedGrokModelConfig({ provider: activeProvider, modelId: config.grok.model });
    } else {
      console.warn(`[qq-companion] 未找到主会话配置的供应商「${config.grok.providerId}」，跳过写入 ~/.grok/config.toml`);
    }
  } else {
    syncManagedGrokModelConfig(null);
  }
} catch (err) {
  console.warn(`[qq-companion] 同步 ~/.grok/config.toml 动态模型块失败：${err instanceof Error ? err.message : String(err)}`);
}

const runtime = new GrokAcpRuntime({
  cli: config.grok.cli,
  cwd: bundle.workspaceDir,
  pluginDir: bundle.pluginDir,
  model: initialGrokModel,
  reasoningEffort: config.grok.reasoningEffort,
  systemPrompt: promptInfo.prompt,
  roleName: promptInfo.roleName,
  coreBytes: promptInfo.coreBytes,
  roleBytes: promptInfo.roleBytes,
  coreOverBudget: promptInfo.coreOverBudget,
  sessionId: savedState.sessionId,
  pendingCarryover: savedState.pendingCarryover,
  evalStore: config.eval.enabled ? evalStore : undefined,
  onSessionIdChange: (sessionId) => saveRuntimeState(ROOT, { sessionId }),
  onCarryoverChange: (pendingCarryover) => saveRuntimeState(ROOT, { pendingCarryover }),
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
const mediaService = new QQMediaService({ channel: qqChannel, marketStickers });
const cardService = new QQCardService({
  channel: qqChannel,
  templates: cardTemplateStore,
  getConfig: () => config,
});
const decisionGate = new DecisionGate({ rootDir: ROOT, getConfig: () => config, evalStore });

let pendingPromptReload = false;
function schedulePromptReload(): void {
  const apply = () => {
    pendingPromptReload = false;
    const built = buildSystemPrompt(ROOT, config, { includeExtended: true });
    runtime
      .reloadSystemPrompt(
        {
          systemPrompt: built.prompt,
          roleName: built.roleName,
          coreBytes: built.coreBytes,
          roleBytes: built.roleBytes,
          coreOverBudget: built.coreOverBudget,
        },
        { resetSession: false },
      )
      .catch((err: unknown) => {
        console.warn(`[prompt-optimize] 热重载系统提示词失败：${err instanceof Error ? err.message : String(err)}`);
      });
  };
  const st = runtime.getStatus().state;
  if (st === 'busy' || st === 'starting') {
    if (pendingPromptReload) return;
    pendingPromptReload = true;
    runtime.once('turn_end', () => apply());
    return;
  }
  apply();
}

const scheduler = new AttentionScheduler({
  getConfig: () => config,
  channel: qqChannel,
  decisionGate,
  runtime,
  lifeStore,
  fetchGateImages: (key, ids, max) => mediaService.fetchGateImages(key, ids, max),
  initialSleeping: savedState.sleeping,
  onSleepChange: (sleeping) => saveRuntimeState(ROOT, { sleeping }),
  onLifeChange: () => soloRunner.emit('status', soloRunner.getStatus()),
  onDevNotified: (jobId) => devStore.markNotified(jobId),
});

const devRunner = new AgyDevRunner({
  rootDir: ROOT,
  getConfig: () => config,
  store: devStore,
  onJobFinished: (job) => scheduler.enqueueDevCompletion(job),
});

const soloRunner = new SoloLifeRunner({
  rootDir: ROOT,
  getConfig: () => config,
  setConfig: (next) => { config = next; },
  getSecrets,
  lifeStore,
  memoryStore,
  qqChannel,
  evalStore,
  onThoughtsReady: () => scheduler.notifyProactiveReady(),
  onPromptFilesChanged: () => schedulePromptReload(),
});

const server = createWebServer({
  rootDir: ROOT,
  getConfig: () => config,
  setConfig: (next) => { config = next; },
  consoleToken,
  runtime,
  evalStore,
  qqChannel,
  mediaService,
  cardService,
  marketStickers,
  memoryStore,
  webSearch,
  scheduler,
  decisionGate,
  lifeStore,
  soloRunner,
  devStore,
  devRunner,
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在安全关闭…`);
  devRunner.stop();
  soloRunner.stop();
  scheduler.stop();
  qqChannel.stop();
  runtime.stop();
  memoryStore.close();
  cardTemplateStore.close();
  devStore.close();
  lifeStore.close();
  evalStore.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(config.port, '127.0.0.1', () => {
  console.log(`[qq-companion] 控制台已启动：http://127.0.0.1:${config.port}/#token=${consoleToken}`);
  console.log(`[qq-companion] 正在拉起常驻 Grok ACP (${initialGrokModel} / ${config.grok.reasoningEffort})…`);
  const memSt = memoryStore.getStatus();
  console.log(`[qq-companion] 本地活页纸记忆就绪 (${memSt.docCount} 篇, ${(memSt.totalBytes / 1024).toFixed(1)} KB)`);
  scheduler.start();
  soloRunner.start();
  if (config.qq.enabled) {
    qqChannel.start().catch((err: unknown) => {
      console.error(`[qq-companion] QQ 通道启动失败：${err instanceof Error ? err.message : String(err)}`);
    });
  }
  runtime.start().then(() => {
    const st = runtime.getStatus();
    console.log(`[qq-companion] ACP 就绪 (pid=${st.pid}, session=${st.sessionId}, 角色=${st.roleName || '无'})`);
  }).catch((err: unknown) => {
    console.error(`[qq-companion] ACP 启动失败：${err instanceof Error ? err.message : String(err)}`);
  });
});
