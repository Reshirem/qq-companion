import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { loadConfig } from '../src/config.ts';
import type { QQChannel } from '../src/qq/channel.ts';
import { handleQQRoutes } from '../src/web/qq-routes.ts';
import { QQSettingsPanel } from '../src/web/public/panels/qq-settings.js';

function settings(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-settings-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const file = path.join(rootDir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ qq: { enabled: false } }));
  let cfg = loadConfig(rootDir);
  async function save(body: Record<string, unknown>, actor = 'webui') {
    let status = 0;
    const headers = actor === 'webui' ? {} : { 'x-mcp-actor': actor };
    await handleQQRoutes(
      { method: 'POST', headers } as IncomingMessage, {} as ServerResponse,
      new URL('http://127.0.0.1/api/qq/config'), {
        rootDir, getConfig: () => cfg, setConfig: next => { cfg = next; },
        qqChannel: { syncLifecycle: async () => {}, getStatus: () => ({}) } as unknown as QQChannel,
        readJsonBody: async () => body, sendJson: (_res, code) => { status = code; },
      },
    );
    return status;
  }
  return { file, save, current: () => cfg.qq, persisted: () => loadConfig(rootDir).qq };
}

test('旧版 QQ 配置使用本机转写，控制台切换原声后部分更新和重载都保留选择', async t => {
  const { save, current, persisted, file } = settings(t);
  assert.equal(current().voiceMode, 'local');
  assert.equal(await save({ voiceMode: 'direct' }), 200);
  assert.equal(current().voiceMode, 'direct');
  assert.equal(await save({ sendDelayPerCharMs: 31 }), 200);
  assert.equal(persisted().voiceMode, 'direct');
  assert.equal(persisted().sendDelayPerCharMs, 31);
  assert.equal(await save({ voiceMode: 'auto' }), 200);
  assert.equal(persisted().voiceMode, 'auto');
  assert.equal(await save({ voiceMode: 'auto' }, 'foreground'), 403);
  assert.equal(await save({ voiceMode: 'local' }), 200);
  assert.equal(persisted().voiceMode, 'local');
  fs.writeFileSync(file, JSON.stringify({ qq: { voiceMode: 'unknown' } }));
  assert.equal(persisted().voiceMode, 'local');
});

test('QQ 设置拒绝无效模式或来自角色的切换，拒绝时不改变任何配置', async t => {
  const { save, current, persisted } = settings(t);
  for (const voiceMode of [true, 'remote', '', null, ['direct']]) {
    assert.equal(await save({ voiceMode, enabled: true }), 400);
  }
  for (const actor of ['foreground', 'solo', 'external', 'delegate']) {
    assert.equal(await save({ voiceMode: 'direct', enabled: true }, actor), 403);
  }
  assert.equal(current().enabled, false);
  assert.equal(persisted().voiceMode, 'local');
  assert.equal(await save({ voiceMode: 'direct' }), 200);
  assert.equal(await save({ voiceMode: 'local' }, 'foreground'), 403);
  assert.equal(current().voiceMode, 'direct');
  assert.equal(persisted().voiceMode, 'direct');
});

// Real Preact hooks and event handlers, with only the DOM surface used by this panel.
class ElementStub {
  localName = '';
  data = '';
  style = {};
  checked = false;
  disabled = false;
  value = '';
  type = '';
  onclick = null;
  onchange = null;
  parentNode?: ElementStub;
  children: ElementStub[] = [];
  handlers: Record<string, (e: { type: string; target: ElementStub }) => unknown> = {};
  setAttribute() {}
  removeAttribute() {}
  addEventListener(key: string, fn: typeof this.handlers[string]) { this.handlers[key] = fn; }
  insertBefore(child: ElementStub, before?: ElementStub) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
  }
  removeChild(child: ElementStub) { this.children.splice(this.children.indexOf(child), 1); }
  fire(type: string) { return act(async () => { await this.handlers[type].call(this, { type, target: this }); }); }
  get text(): string { return this.data + this.children.map(c => c.text).join(''); }
  get all(): ElementStub[] { return [this, ...this.children.flatMap(c => c.all)]; }
}

test('QQ 设置面板按需测试匿名音频，切换模式单独保存，刷新在测试结束及卸载后停止', async t => {
  const root = new ElementStub();
  const host = root as unknown as HTMLElement;
  const document = {
    createElementNS: (_ns: string, localName: string) => Object.assign(new ElementStub(), { localName }),
    createTextNode: (data: string) => Object.assign(new ElementStub(), { data }),
  };
  for (const [key, value] of Object.entries({ document, localStorage: { getItem: () => null } })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
  }
  t.mock.timers.enable({ apis: ['setInterval'] });
  const requests: Array<{ url: string; method?: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true }, { status: url.endsWith('audio-test') ? 202 : 200 });
  });
  let refreshes = 0;
  const onRefresh = async () => { refreshes++; };
  const show = (state: string, mode = 'local') => act(() => {
    const statusData = {
      config: { qq: { voiceMode: mode } },
      voice: { model: 'Paraformer', ready: true },
      audioInput: { mode, decoder: true, provider: 'opencode-go', model: 'mimo-v2.6-flash',
        protocol: 'chat', state, canTest: state !== 'unsupported',
        testedAt: state === 'passed' ? '2026-12-15T12:00:00Z' : undefined,
        last: { outcome: '模型已响应', at: '2026-11-01T03:00:00Z', durationMs: 3500, bytes: 112044 } },
    };
    render(h(QQSettingsPanel, { statusData, onRefresh, onError: assert.fail }), host);
  });
  const radios = () => root.all.filter(el => el.type === 'radio');
  const button = (label: string) => root.all.find(el => el.localName === 'button' && el.text.includes(label))!;
  await show('unverified');
  assert.deepEqual(radios().map(el => [el.value, el.checked]), [['local', true], ['auto', false], ['direct', false]]);
  assert.match(root.text, /Paraformer.*SILK.*opencode-go.*mimo-v2\.6-flash.*chat.*模型已响应/s);
  assert.equal(requests.length, 0);
  await radios()[1].fire('change');
  assert.deepEqual(radios().map(el => el.checked), [false, true, false]);
  assert.match(root.text, /优先直传.*回退到本机转写/s);
  assert.match(root.text, /同轮.*多次计费.*重听.*听不清可补查文字/s);
  await button('保存并应用 QQ 配置').fire('click');
  assert.equal(requests.shift()?.body.voiceMode, 'auto');
  refreshes = 0;
  await radios()[2].fire('change');
  assert.deepEqual(radios().map(el => el.checked), [false, false, true]);
  assert.match(root.text, /按需.*供应商.*不转写.*不切换模型/s);
  assert.doesNotMatch(root.text, /补查文字/);
  await button('测试原声').fire('click');
  assert.deepEqual([...requests], [{ url: '/api/qq/audio-test', method: 'POST', body: {} }]);
  assert.equal(refreshes, 1);
  await show('testing');
  assert.equal(button('测试中').disabled, true);
  t.mock.timers.tick(10_000);
  assert.ok(refreshes > 1);
  const count = refreshes;
  await show('passed');
  assert.match(root.text, /已通过.*2026-12-.*模型已响应.*3\.5 秒.*109\.4 KiB/s);
  t.mock.timers.tick(10_000);
  assert.equal(refreshes, count);
  await button('保存并应用 QQ 配置').fire('click');
  assert.equal(requests[1].url, '/api/qq/config');
  assert.equal(requests[1].body.voiceMode, 'direct');
  await show('unsupported', 'direct');
  assert.deepEqual(radios().map(el => el.checked), [false, false, true]);
  assert.equal(button('测试原声').disabled, true);
  await button('测试原声').fire('click');
  assert.equal(requests.length, 2);
  await show('testing', 'direct');
  await act(() => render(null, host));
  t.mock.timers.tick(10_000);
  assert.equal(refreshes, count + 1);
});
