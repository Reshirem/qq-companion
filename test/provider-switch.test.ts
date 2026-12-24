import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig, saveConfig, type CompanionConfig } from '../src/config.ts';
import { BrainManager } from '../src/runtime/brain-manager.ts';
import { syncManagedGrokModelConfig } from '../src/runtime/grok-acp.ts';
import { createWebServer, type WebServerDeps } from '../src/web/server.ts';

const model = 'gpt-6.3-astra';
const from = 'wegoo-us-codex';
const to = 'dogeapi-codex';

async function listen(server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('missing test port');
  return 'http://127.0.0.1:' + address.port;
}

async function setup(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-switch-'));
  t.mock.method(os, 'homedir', () => rootDir);
  const toml = path.join(rootDir, '.grok', 'config.toml');
  fs.mkdirSync(path.dirname(toml));
  fs.writeFileSync(toml, '# existing\n');
  const requests: Array<{ url?: string; auth?: string; model: string }> = [];
  const gateway = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: model }, { id: 'version--two' }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, model: JSON.parse(body).model });
    res.setHeader('content-type', 'text/event-stream');
    const event = { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
    res.end('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
  });
  const base = await listen(gateway);
  let cfg = loadConfig(rootDir);
  cfg.brain.foreground = { engine: 'native', providerId: from, model, reasoningEffort: 'xhigh' };
  cfg.llmProviders.providers = [from, to].map(id => ({
    id, name: id, preset: 'custom', wireApi: 'openai-completions',
    baseUrl: base + '/' + id, apiKey: 'fixture-' + id, apiKeyEnv: '', systemOneUrl: '',
  }));
  saveConfig(rootDir, cfg);
  const getConfig = () => cfg;
  const runtime = new BrainManager({
    rootDir, getConfig, gitCommit: 'test',
    initialPrompt: { systemPrompt: 'test', roleName: 'test', coreBytes: 4, roleBytes: 0, coreOverBudget: false },
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
  });
  const consoleToken = 'test-loopback';
  const server = createWebServer({
    rootDir, getConfig, setConfig: (next: CompanionConfig) => { cfg = next; }, runtime, consoleToken,
    evolutionRunner: Object.assign(new EventEmitter(), { getStatus: () => ({}), notifyNewActivity() {} }),
  } as unknown as WebServerDeps);
  t.after(() => {
    runtime.stop();
    server.close();
    gateway.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  await runtime.start();
  const url = await listen(server);
  const post = async (route: string, body: object) => {
    const res = await fetch(url + route, {
      method: 'POST', headers: { 'x-console-token': consoleToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  return { post, runtime, requests, getConfig, rootDir, grokFile: () => fs.readFileSync(toml, 'utf8') };
}

test('聊天页切换同名模型后 Native 首次请求使用新供应商、对应密钥和原始型号', async t => {
  const f = await setup(t);
  const sessionId = f.runtime.getStatus().sessionId;
  const legacy = { ...f.getConfig().grok };
  const switched = await f.post('/api/runtime/model', { providerId: to, model, reasoningEffort: 'high' });
  assert.equal(switched.status, 200);
  const chat = await f.post('/api/chat', { text: 'test' });
  assert.deepEqual(f.requests, [{ url: '/' + to + '/chat/completions', auth: 'Bearer fixture-' + to, model }]);
  assert.equal(chat.data.text, 'ok');
  assert.equal(switched.data.runtime.providerId, to);
  assert.equal(switched.data.runtime.model, model);
  assert.equal(switched.data.runtime.sessionId, sessionId);
  assert.equal(switched.data.managedProfileKey, '');
  assert.equal(switched.data.configUpdated, false);
  assert.deepEqual(loadConfig(f.rootDir).brain.foreground, { engine: 'native', providerId: to, model, reasoningEffort: 'high' });
  assert.deepEqual(f.getConfig().grok, legacy);
  assert.equal(f.grokFile(), '# existing\n');
});

test('前台配置切换后只改思考档沿用 Native 当前渠道，原样保留型号中的双横线', async t => {
  const f = await setup(t);
  const foreground = { providerId: to, model: 'version--two' };
  assert.equal((await f.post('/api/brain/config', { foreground })).status, 200);
  const switched = await f.post('/api/runtime/model', { reasoningEffort: 'low' });
  assert.equal(switched.status, 200);
  await f.post('/api/chat', { text: 'test' });
  assert.deepEqual(f.requests, [{ url: '/' + to + '/chat/completions', auth: 'Bearer fixture-' + to, model: 'version--two' }]);
  assert.equal(f.runtime.getStatus().reasoningEffort, 'low');
  assert.equal(f.grokFile(), '# existing\n');
});

test('两个切换入口都拒绝未知供应商，切换失败后配置、会话与 Grok 文件保持原样', async t => {
  const f = await setup(t);
  const initial = f.runtime.getStatus();
  const previous = loadConfig(f.rootDir).brain.foreground;
  for (const [route, body] of [
    ['/api/runtime/model', { providerId: 'missing', model }],
    ['/api/brain/config', { foreground: { providerId: 'missing', model } }],
  ] as const) {
    assert.equal((await f.post(route, body)).status, 400);
    assert.deepEqual(f.getConfig().brain.foreground, previous);
    assert.deepEqual(loadConfig(f.rootDir).brain.foreground, previous);
    assert.deepEqual(f.runtime.getStatus(), initial);
  }
  t.mock.method(f.runtime, 'switchForegroundBrain', async () => { throw Error('switch failed'); });
  assert.equal((await f.post('/api/brain/config', { foreground: { providerId: to, model } })).status, 500);
  assert.deepEqual(loadConfig(f.rootDir).brain.foreground, previous);
  assert.deepEqual(f.getConfig().brain.foreground, previous);
  assert.equal(f.grokFile(), '# existing\n');
});

test('保存 Native 供应商时即使旧 Grok 配置指向同一供应商也不写入 Grok 文件', async t => {
  const f = await setup(t);
  const cfg = f.getConfig();
  cfg.grok.providerId = from;
  cfg.grok.model = model;
  const res = await f.post('/api/providers', { ...cfg.llmProviders.providers[0], name: 'updated' });
  assert.equal(res.status, 200);
  assert.equal(f.grokFile(), '# existing\n');
});

test('已有错误热切状态时重新应用同份 Native 配置即可修复，不更换会话', async t => {
  const f = await setup(t);
  const sessionId = f.runtime.getStatus().sessionId;
  await f.runtime.setModel(from + '--' + model, 'high', { providerId: to });
  const response = await f.post('/api/brain/config', { foreground: f.getConfig().brain.foreground });
  assert.equal(response.status, 200);
  assert.equal(response.data.runtime.providerId, from);
  assert.equal(response.data.runtime.model, model);
  assert.equal(response.data.runtime.sessionId, sessionId);
});

test('只创建主脑或临时 Grok 驱动不会删除或改写用户正在使用的托管配置', async t => {
  const f = await setup(t);
  syncManagedGrokModelConfig({ provider: f.getConfig().llmProviders.providers[0], modelId: model });
  const previous = f.grokFile();
  const cfg = f.getConfig();
  cfg.brain.foreground = { engine: 'grok', providerId: '', model: 'grok-4.7', reasoningEffort: 'low' };
  const manager = new BrainManager({
    rootDir: f.rootDir, getConfig: () => cfg, gitCommit: 'test',
    initialPrompt: { systemPrompt: 'test', roleName: 'test', coreBytes: 4, roleBytes: 0, coreOverBudget: false },
    getMcpSnapshot: () => ({ mcpServers: {}, skills: [], trustedExtensionIds: [] }),
  });
  t.after(() => manager.stop());
  assert.equal(f.grokFile(), previous);
  const background = manager.createEphemeralBrain({
    profile: { ...cfg.brain.foreground, providerId: to, model },
    slot: 'delegate', systemPrompt: 'test', roleName: 'test',
  });
  t.after(() => background.stop());
  assert.equal(background.getStatus().model, to + '--' + model);
  assert.equal(f.grokFile(), previous);
});

test('切换失败或忙碌时两个入口均保留已应用的 Native 渠道', async t => {
  const f = await setup(t);
  const initial = f.runtime.getStatus();
  const original = f.getConfig().brain.foreground;
  const endpoints = [
    ['/api/runtime/model', { providerId: to, model }],
    ['/api/brain/config', { foreground: { providerId: to, model } }],
  ] as const;
  const busy = t.mock.method(f.runtime, 'getStatus', () => ({ ...initial, state: 'busy' }));
  for (const [route, body] of endpoints) assert.equal((await f.post(route, body)).status, 409);
  busy.mock.restore();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source: fs.PathLike, dest: fs.PathLike) => {
    if (dest === path.join(f.rootDir, 'config.json')) throw Error('模拟配置保存失败');
    return rename(source, dest);
  });
  for (const [route, body] of endpoints) {
    assert.equal((await f.post(route, body)).status, 500);
    assert.deepEqual(f.runtime.getStatus(), initial);
    assert.deepEqual(f.getConfig().brain.foreground, original);
    assert.deepEqual(loadConfig(f.rootDir).brain.foreground, original);
    assert.equal(f.grokFile(), '# existing\n');
  }
});
