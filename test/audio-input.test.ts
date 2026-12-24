import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from '../src/config.ts';
import { AudioInput } from '../src/runtime/audio-input.ts';
import { handleMediaRoutes } from '../src/web/media-routes.ts';

test('Responses 支持测试独立的用户音频附件，自动模式不会把未验证的模型标成通过', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-responses-'));
  t.after(() => fs.rmSync(rootDir, { recursive:true, force:true }));
  const cfg = loadConfig(rootDir);
  cfg.qq.voiceMode='auto';
  cfg.llmProviders.providers = [{id:'test',name:'test',apiKey:'sample',apiKeyEnv:'',preset:'custom',
    baseUrl:'https://mock.invalid/v1',systemOneUrl:'',wireApi:'openai-responses'}];
  cfg.brain.foreground = {engine:'native',providerId:'test',model:'gpt-6.3-astra',reasoningEffort:'low'};
  let route;
  const input = new AudioInput({rootDir,getConfig:()=>cfg,getAccount:()=>'12345',runProbe:async target=>{
    route=target.route;
    return 'passed';
  }});
  assert.equal(input.status().protocol,'Responses');
  assert.equal(input.status().state,'unverified');
  assert.equal(input.status().canTest,true);
  await input.test();
  assert.equal(route,'responses-attachment');
  assert.equal(input.status().state,'passed');
});

test('only the console can start one synthetic test, tied to current provider, credentials, address, protocol and model', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-test-'));
  t.after(() => fs.rmSync(rootDir, { recursive:true, force:true }));
  const cfg = loadConfig(rootDir);
  const provider = { id:'anon', name:'test', apiKey:'private-test-value', apiKeyEnv:'', preset:'opencode-go' as const,
    baseUrl:'', systemOneUrl:'', wireApi:'openai-completions' as const };
  cfg.llmProviders.providers = [provider];
  cfg.brain.foreground = { engine:'native', providerId:'anon', model:'mimo-v2.6-flash', reasoningEffort:'low' };
  let calls = 0;
  const pending = Promise.withResolvers<string>();
  const options = { rootDir, getAccount:()=>'12345', getConfig:()=>cfg, runProbe:async () => {
    calls++;
    return pending.promise;
  }};
  const input = new AudioInput(options);
  assert.equal(input.status().mode, 'local');
  assert.equal(input.status().state, 'unverified');
  assert.equal(input.status().canTest, true);
  assert.equal(calls, 0);
  async function request(actor:string, body = {}) {
    let status = 0;
    const handled = await handleMediaRoutes({method:'POST',headers:{'x-mcp-actor':actor}} as never, {} as never,
      new URL('http://localhost/api/qq/audio-test'), {
        audioInput:input, getConfig:()=>cfg, readJsonBody:async()=>body,
        sendJson:(_res,code)=>{status=code;},
      });
    assert.ok(handled);
    return status;
  }
  assert.equal(await request('foreground'),403);
  assert.equal(await request('webui', {file:'private.wav'}),400);
  assert.equal(calls, 0);
  assert.equal(await request('webui'),202);
  assert.equal(input.status().state,'testing');
  assert.equal(await request('webui'),409);
  assert.equal(calls, 1);
  pending.resolve('passed');
  await new Promise(setImmediate);
  assert.equal(input.status().state, 'passed');
  assert.equal(cfg.qq.voiceMode, 'local');
  assert.equal(new AudioInput(options).status().state,'passed');
  assert.doesNotMatch(JSON.stringify(input.status()),/private-test-value|fingerprint|https?:/);
  assert.doesNotMatch(fs.readFileSync(path.join(rootDir,'state','audio-input.json'),'utf8'),/private-test-value|https?:|UklGR/);
  for (const change of [{apiKey:'new-key'}, {baseUrl:'https://example.invalid'}, {wireApi:'openai-responses' as const},
      {preset:'custom' as const}, {id:'another'}]) {
    cfg.llmProviders.providers = [{...provider,...change}];
    assert.notEqual(input.status().state,'passed');
  }
  cfg.llmProviders.providers = [provider];
  cfg.brain.foreground.model = 'mimo-v2.6-pro';
  assert.equal(input.status().state,'unverified');
  cfg.brain.foreground.model = 'deepseek-v4.1-flash';
  assert.equal(input.status().canTest,false);
  for (const engine of ['grok','agy'] as const) {
    cfg.brain.foreground.engine = engine;
    assert.equal(input.status().canTest,false);
    assert.equal(await request('webui'),409);
  }
  assert.equal(calls,1);
});

test('a test may not grant a changed target access, failed tests do not fabricate capability', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'audio-status-'));
  t.after(() => fs.rmSync(rootDir,{recursive:true,force:true}));
  const cfg = loadConfig(rootDir);
  cfg.llmProviders.providers = [{ id:'anon',name:'Test',apiKey:'private',apiKeyEnv:'',preset:'opencode-go',baseUrl:'',systemOneUrl:'' }];
  cfg.brain.foreground = { engine:'native',providerId:'anon',model:'mimo-v2.6-flash',reasoningEffort:'none' };
  const run = async (result:string) => {
    const input = new AudioInput({rootDir,getAccount:()=>'',getConfig:()=>cfg,runProbe:async()=>{
      if (result === 'passed') cfg.brain.foreground.model = 'mimo-v2.6-pro';
      if (result === 'error') throw Error('private-test-value');
      return result;
    }});
    await input.test();
    assert.doesNotMatch(JSON.stringify(input.status()), /private-test-value/);
    return input.status().state;
  };
  assert.equal(await run('passed'), 'unverified');
  assert.equal(await run('error'),'failed');
  assert.equal(await run('unavailable'),'failed');
  assert.equal(await run('hearing-failed'),'failed');
  assert.equal(await run('tool-failed'),'failed');
  assert.equal(await run('receipt-failed'),'failed');
  assert.equal(await run('unsupported'),'unsupported');
});

test('the persisted capability does not silently reappear when a new provider or protocol was selected', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'audio-credential-'));
  t.after(() => fs.rmSync(rootDir,{recursive:true,force:true}));
  const cfg = loadConfig(rootDir);
  cfg.llmProviders.providers = [{id:'test',name:'test',apiKey:'sample',apiKeyEnv:'',preset:'opencode-go',baseUrl:'',systemOneUrl:''}];
  cfg.brain.foreground = {engine:'native',providerId:'test',model:'mimo-v2.6-flash',reasoningEffort:'low'};
  const options = {rootDir,getConfig:()=>cfg,getAccount:()=>'12345',runProbe:async()=>'passed'};
  const input = new AudioInput(options);
  await input.test();
  assert.equal(input.status().state,'passed');
  cfg.qq.voiceMode='direct';
  input.configChanged();
  assert.equal(input.status().state,'passed');
  cfg.llmProviders.providers[0].apiKey='replacement';
  input.configChanged();
  cfg.llmProviders.providers[0].apiKey='sample';
  input.configChanged();
  assert.equal(input.status().state,'unverified');
  assert.equal(new AudioInput(options).status().state,'unverified');
});
