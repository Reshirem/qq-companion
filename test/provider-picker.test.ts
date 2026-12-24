import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { ChatPanel } from '../src/web/public/panels/chat.js';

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

function picker(t: TestContext) {
  const root = new ElementStub();
  const host = root as unknown as HTMLElement;
  t.after(() => act(() => render(null, host)));
  const document = {
    createElementNS: (_ns: string, localName: string) => Object.assign(new ElementStub(), { localName }),
    createTextNode: (data: string) => Object.assign(new ElementStub(), { data }),
  };
  for (const [key, value] of Object.entries({ document, localStorage: { getItem: () => null } })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
  }
  const providers = ['first', 'second'].map(id => ({ id, name: id, preset: 'custom', baseUrl: 'http://localhost' }));
  const changes: Array<{url: string; body: unknown}> = [];
  const catalogs: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      changes.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ ok: true });
    }
    catalogs.push(url);
    return Response.json({ ok: true, models: [{ id: 'same', efforts: ['low', 'high'] }] });
  });
  const show = (engine: string, providerId: string, model = 'same') => act(async () => {
    const foreground = { engine, providerId, model, reasoningEffort: 'high' };
    const runtime = { ...foreground, state: 'ready', availableModels: [{ id: model }],
      model: engine === 'grok' && providerId ? providerId + '--' + model : model };
    const statusData = { runtime, config: { providers, brain: { foreground }, grok: { providerId: 'obsolete', model: 'old' } } };
    render(h(ChatPanel, { statusData, runtime, turns: [], liveTurn: null,
      onRefresh: async () => {}, onError: assert.fail, openEval: () => {} }), host);
    await new Promise(resolve => setImmediate(resolve));
  });
  const selects = () => root.all.filter(el => el.localName === 'select');
  const change = async (index: number, value: string) => {
    const el = selects()[index];
    el.value = value;
    await el.fire('change');
  };
  return { root, changes, catalogs, show, selects, change };
}

test('聊天页显示正在使用的 Native 供应商，同名型号切换和调整思考档均提交前台配置', async t => {
  const ui = picker(t);
  await ui.show('native', 'first');
  assert.deepEqual(ui.selects().map(el => el.value), ['first', 'same', 'high']);
  assert.doesNotMatch(ui.selects()[0].text, /Grok CLI/);
  assert.deepEqual(ui.catalogs, ['/api/providers/models?id=first']);
  await ui.change(0, 'second');
  assert.equal(ui.selects()[1].value, '');
  assert.equal(ui.changes.length, 0);
  await ui.change(1, 'same');
  await ui.show('native', 'second');
  assert.match(ui.root.all.find(el => el.localName === 'summary')!.text, /second.*same/);
  await ui.change(2, 'low');
  assert.deepEqual(ui.changes, ['high', 'low'].map(reasoningEffort => ({
    url: '/api/brain/config', body: { foreground: { providerId: 'second', model: 'same', reasoningEffort } },
  })));
});

test('Grok 继续切换托管模型，agy 只列 CLI 模型，不沿用外部供应商', async t => {
  const ui = picker(t);
  await ui.show('grok', 'first');
  assert.match(ui.selects()[0].text, /Grok CLI/);
  await ui.change(2, 'low');
  assert.deepEqual(ui.changes[0], { url: '/api/runtime/model', body: { providerId: 'first', model: 'same', reasoningEffort: 'low' } });
  await ui.show('agy', '', 'example-cli-model');
  assert.doesNotMatch(ui.root.text, /Grok CLI|渠道：first|渠道：second/);
  assert.equal(ui.selects()[0].value, 'example-cli-model');
});
