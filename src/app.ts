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
import { AgyDevRunner } from './dev/agy-runner.ts';
import { DevJobStore } from './dev/store.ts';
import { SoloLifeRunner } from './life/solo-runner.ts';
import { LifeStore } from './life/store.ts';
import { AMemorixGateway } from './memory/a-memorix.ts';
import { AMemorixServiceManager } from './memory/service.ts';
import { QQChannel } from './qq/channel.ts';
import { MarketStickerStore } from './qq/market-stickers.ts';
import { QQMediaService } from './qq/media-service.ts';
import { PeopleStore } from './qq/people.ts';
import { EvalStore } from './runtime/eval-store.ts';
import { GrokAcpRuntime } from './runtime/grok-acp.ts';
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
const promptInfo = buildSystemPrompt(ROOT, config);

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

const runtime = new GrokAcpRuntime({
  cli: config.grok.cli,
  cwd: bundle.workspaceDir,
  pluginDir: bundle.pluginDir,
  model: config.grok.model,
  reasoningEffort: config.grok.reasoningEffort,
  systemPrompt: promptInfo.prompt,
  roleName: promptInfo.roleName,
  coreBytes: promptInfo.coreBytes,
  roleBytes: promptInfo.roleBytes,
  coreOverBudget: promptInfo.coreOverBudget,
  sessionId: savedState.sessionId,
  evalStore: config.eval.enabled ? evalStore : undefined,
  onSessionIdChange: (sessionId) => saveRuntimeState(ROOT, { sessionId }),
});

const peopleStore = new PeopleStore(path.join(ROOT, 'state', 'qq-people.json'));
const memoryGateway = new AMemorixGateway({ getConfig: () => config });
const memoryService = new AMemorixServiceManager({ rootDir: ROOT });
const webSearch = new WebSearchService({ getConfig: () => config });
const qqChannel = new QQChannel({ rootDir: ROOT, getConfig: () => config, getSecrets, peopleStore });
runtime.on('context_reset', () => qqChannel.resetReadContextCache());
const marketStickers = new MarketStickerStore({ rootDir: ROOT });
const mediaService = new QQMediaService({ channel: qqChannel, marketStickers, peopleStore });
const decisionGate = new DecisionGate({ rootDir: ROOT, getConfig: () => config, evalStore });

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
  lifeStore,
  evalStore,
  onThoughtsReady: () => scheduler.notifyProactiveReady(),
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
  marketStickers,
  peopleStore,
  memoryGateway,
  memoryService,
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
  peopleStore.flush();
  runtime.stop();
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
  console.log(`[qq-companion] 正在拉起常驻 Grok ACP (${config.grok.model} / ${config.grok.reasoningEffort})…`);
  scheduler.start();
  soloRunner.start();
  if (config.memory.enabled && memoryService.isInstalled()) {
    memoryService.ensureRunning().then((st) => {
      console.log(`[qq-companion] 本地 A_Memorix 就绪 (gRPC=${st.grpcPort}, HTTP=${st.httpPort})`);
    }).catch((err: unknown) => {
      console.error(`[qq-companion] 本地 A_Memorix 启动失败：${err instanceof Error ? err.message : String(err)}`);
    });
  }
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
