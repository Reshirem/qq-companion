import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSystemPrompt,
  ensureConsoleToken,
  loadConfig,
  loadRuntimeState,
  saveRuntimeState,
} from './config.ts';
import { EvalStore } from './runtime/eval-store.ts';
import { GrokAcpRuntime } from './runtime/grok-acp.ts';
import { ensureGrokPluginBundle } from './runtime/plugin-bundle.ts';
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
});

const evalStore = new EvalStore(
  path.join(ROOT, 'state', 'companion.sqlite'),
  () => [consoleToken, config.consoleToken],
);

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
  onSessionIdChange: (sessionId) => saveRuntimeState(ROOT, { sessionId, updatedAt: new Date().toISOString() }),
});

const server = createWebServer({
  rootDir: ROOT,
  getConfig: () => config,
  setConfig: (next) => { config = next; },
  consoleToken,
  runtime,
  evalStore,
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在安全关闭…`);
  runtime.stop();
  evalStore.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(config.port, '127.0.0.1', () => {
  console.log(`[qq-companion] 控制台已启动：http://127.0.0.1:${config.port}/#token=${consoleToken}`);
  console.log(`[qq-companion] 正在拉起常驻 Grok ACP (${config.grok.model} / ${config.grok.reasoningEffort})…`);
  runtime.start().then(() => {
    const st = runtime.getStatus();
    console.log(`[qq-companion] ACP 就绪 (pid=${st.pid}, session=${st.sessionId}, 角色=${st.roleName || '无'})`);
  }).catch((err: unknown) => {
    console.error(`[qq-companion] ACP 启动失败：${err instanceof Error ? err.message : String(err)}`);
  });
});
