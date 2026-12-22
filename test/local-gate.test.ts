import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { handleQQRoutes, type QQRouteContext } from '../src/web/qq-routes.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';
import { localGateProvider, localGateDraft, isLocalGateProvider } from '../src/web/public/panels/providers.js';

test('local text gate preset stays opt-in, uses only the configured chat endpoint and sends no key or image', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-local-gate-'));
  const calls: { url?: string; auth?: string; body: any }[] = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    calls.push({url: req.url, auth: req.headers.authorization, body: JSON.parse(text)});
    if (calls.length === 3) {
      res.writeHead(307, {location:'/other'});
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({choices:[{message:{content:'{"summary":"聊天","action":"ignore","reason":"闲聊"}'}}]}));
  });
  t.after(() => {
    server.close();
    fs.rmSync(root, {recursive:true, force:true});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let cfg = loadConfig(root);
  async function post(pathname: string, body: Record<string, unknown>, expected = 200) {
    let status = 0;
    await handleQQRoutes({method:'POST', headers:{}} as http.IncomingMessage, {} as http.ServerResponse,
      new URL(pathname, 'http://127.0.0.1'), {
        rootDir: root, getConfig: () => cfg, setConfig: next => {cfg = next;},
        readJsonBody: async () => body, sendJson: (_, code) => {status = code;},
        scheduler: {getStatus: () => ({})} as QQRouteContext['scheduler'],
      });
    assert.equal(status, expected);
  }
  const original = structuredClone(cfg.decisionGate);
  const provider = localGateProvider([{id:'local-gate',apiKey:'unrelated'}]);
  assert.notEqual(provider.id, 'local-gate');
  assert.equal(provider.apiKey, '');
  assert.equal(provider.apiKeyEnv, '');
  assert.equal(isLocalGateProvider(provider), true);
  for (const baseUrl of ['https://127.0.0.1.example/v1', 'http://localhost@example.com', 'invalid']) {
    assert.equal(isLocalGateProvider({...provider, baseUrl}), false);
  }
  provider.baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  await post('/api/providers', {...provider, createOnly:true});
  await post('/api/providers', {...provider, createOnly:true, apiKey:'unrelated'}, 409);
  const draft = localGateDraft(cfg.decisionGate, provider);
  assert.deepEqual(cfg.decisionGate, original);
  assert.equal(draft.enabled, original.enabled);
  assert.equal(draft.model, '');
  assert.equal(draft.fallbackModel, '');
  assert.equal(draft.includeImages, false);
  await post('/api/scheduler/gate', {...draft, enabled:true, dryRun:false, model:'local-decision-small'});
  const restored = loadConfig(root);
  assert.equal(restored.decisionGate.providerId, provider.id);
  assert.equal(restored.decisionGate.includeImages, false);
  assert.equal(restored.decisionGate.fallbackModel, '');
  const gate = new DecisionGate({rootDir:root, getConfig:()=>restored});
  const result = await gate.testConnectivity();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.protocol, 'chat_completions');
  let reads = 0;
  const answer = await gate.evaluateGroupWake({
    mode:'hot', scopeKey:'group:60002', unreadCount:1, roleName:'demo', lastAiReplyAgo:'',
    messages:[{messageId:'m', sender:'a', userId:'60001', text:'test', time:Date.now()}],
    loadImages: async () => {reads++; return [{mimeType:'image/png', base64:'private-data'}];},
  });
  assert.equal(answer.shouldSuppress, true);
  assert.equal(reads, 0);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, '/v1/chat/completions');
    assert.equal(call.auth, undefined);
    assert.equal(call.body.model, 'local-decision-small');
    assert.ok(call.body.messages.every((m: any) => typeof m.content === 'string'));
  }
  const redirected = await gate.testConnectivity();
  assert.equal(redirected.ok, false);
  assert.equal(calls.some(call => call.url === '/other'), false);
});
