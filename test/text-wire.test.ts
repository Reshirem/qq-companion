import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import type { LlmProviderConfig, ProviderWireApi } from '../src/config.ts';
import { callRoutineChatCompletion, clearProviderModelsCache, fetchProviderModels, listProviderModels } from '../src/runtime/llm-providers.ts';
import { callChatGate, CHAT_GATE_SYSTEM_PROMPT } from '../src/scheduler/chat-gate.ts';

const model = 'example--model';
const decision = JSON.stringify({ summary: '有人正在询问方案', action: 'defer', reason: '尚未说完' });
const mockKey = 'fixture-secret';
const input = { model, systemPrompt: '匿名整理', userPrompt: '匿名用户问题', timeoutMs: 2_000 };
const provider = (wireApi: ProviderWireApi, baseUrl = 'https://fixture.invalid/v1'): LlmProviderConfig => ({
  preset: 'custom', id: 'demo', name: 'demo', baseUrl, wireApi, systemOneUrl: '', apiKey: mockKey, apiKeyEnv: '',
});

const fixtures = {
  'openai-completions': {
    path: '/v1/chat/completions', models: '/v1/models', header: 'authorization',
    data: { choices: [{ message: { content: decision, reasoning_content: '推理' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } } },
  },
  'openai-responses': {
    path: '/v1/responses', models: '/v1/models', header: 'authorization',
    data: { status: 'completed', output: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: '推理' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: decision }] },
    ], usage: { input_tokens: 20, output_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } } },
  },
  'anthropic-messages': {
    path: '/v1/messages', models: '/v1/models', header: 'x-api-key',
    data: { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '推理' }, { type: 'text', text: decision }],
      usage: { input_tokens: 15, output_tokens: 10, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens_details: { thinking_tokens: 2 } } },
  },
  'google-generative-ai': {
    path: '/v1beta/models/' + model + ':generateContent', models: '/v1beta/models', header: 'x-goog-api-key',
    data: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '推理', thought: true }, { text: decision }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, cachedContentTokenCount: 4, thoughtsTokenCount: 2 } },
  },
};

for (const wire of Object.keys(fixtures) as ProviderWireApi[]) {
  test(wire + ' uses the same endpoint, auth and model for catalog, gate and tool-free routine', async t => {
    const fixture = fixtures[wire];
    const calls: { url?: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      calls.push({ url: req.url, headers: req.headers, body: raw && JSON.parse(raw) });
      const catalog = wire === 'google-generative-ai' ? { models: [{ name: 'models/' + model, displayName: 'Demo' }] }
        : { data: [{ id: model, display_name: 'Demo' }] };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.method === 'GET' ? catalog : fixture.data));
    });
    t.after(() => { server.close(); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const channel = provider(wire, 'http://127.0.0.1:' + address.port + fixture.path + '/');
    const catalog = await fetchProviderModels({ provider: channel });
    const routine = await callRoutineChatCompletion({ ...input, provider: channel, reasoningEffort: 'medium' });
    const gate = await callChatGate({ ...input, provider: channel, reasoningEffort: 'high' });
    assert.deepEqual(calls.map(c => c.url), [fixture.models, fixture.path, fixture.path]);
    assert.equal(catalog.models[0]?.id, model);
    assert.equal(routine.ok, true, routine.message);
    assert.equal(routine.text, decision);
    assert.equal(gate.ok, true, gate.message);
    assert.equal(gate.action, 'defer');
    assert.equal(gate.summary, '有人正在询问方案');
    for (const reply of [routine, gate]) {
      assert.equal(reply.thinkingText, '推理');
      assert.equal(reply.usage.inputTokens, 20);
      assert.equal(reply.usage.outputTokens, 10);
      assert.equal(reply.usage.cachedReadTokens, 4);
      assert.equal(reply.usage.reasoningTokens, 2);
    }
    for (const { headers } of calls) {
      assert.equal(headers[fixture.header], (fixture.header === 'authorization' ? 'Bearer ' : '') + mockKey);
      if (fixture.header !== 'authorization') assert.equal(headers.authorization, undefined);
      if (wire === 'anthropic-messages') assert.equal(headers['anthropic-version'], '2023-06-01');
    }
    for (const [i, { body }] of calls.slice(1).entries()) {
      assert.equal(body.tools, undefined);
      const content = JSON.stringify(body);
      assert.ok(content.includes(input.userPrompt));
      assert.ok(content.includes(JSON.stringify(i ? CHAT_GATE_SYSTEM_PROMPT : input.systemPrompt).slice(1, -1)));
      if (wire !== 'google-generative-ai') assert.equal(body.model, model);
      const expectedLimit = i ? 1024 : 32_768;
      const effort = i ? 'high' : 'medium';
      assert.equal(body.max_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens, expectedLimit);
      if (wire === 'openai-completions') assert.equal(body.reasoning_effort, effort);
      if (wire === 'openai-responses') {
        assert.equal(body.reasoning?.effort, effort);
        assert.equal(body.store, false);
        assert.equal(body.messages, undefined);
        assert.equal(body.max_tokens, undefined);
        assert.ok(body.input);
      }
      if (wire === 'anthropic-messages') assert.equal(body.output_config?.effort, effort);
      if (wire === 'google-generative-ai') assert.equal(body.generationConfig?.thinkingConfig?.thinkingLevel, effort.toUpperCase());
    }
  });
}

test('Responses SSE accepts only completed text, preserving final usage and rejecting truncated gate JSON', async () => {
  const channel = provider('openai-responses');
  const invoke = (events: object[]) => callChatGate({ ...input, provider: channel, fetchImpl: async () =>
    new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } }) });
  const delta = { type: 'response.output_text.delta', delta: decision };
  const result = await invoke([delta, { type: 'response.completed', response: fixtures['openai-responses'].data }]);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.action, 'defer');
  assert.equal(result.usage.reasoningTokens, 2);
  const truncated = await invoke([delta, { type: 'response.incomplete', response: {
    ...fixtures['openai-responses'].data, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
  } }]);
  assert.equal(truncated.ok, false);
  assert.match(truncated.message, /截断/);
  assert.equal(truncated.usage.outputTokens, 10);
  assert.equal((await invoke([delta])).ok, false);
  assert.equal((await invoke([delta, { type: 'response.failed', response: { error: { message: 'denied' } } }])).ok, false);
});

test('unsupported effort and token limits retry on the same endpoint using one cancellation budget', async () => {
  for (const wire of ['openai-completions', 'openai-responses'] as const) {
    const attempts: { url: string; limit: number; effort?: string; signal?: AbortSignal | null }[] = [];
    const { path, data } = fixtures[wire];
    const reply = await callRoutineChatCompletion({ ...input, provider: provider(wire), reasoningEffort: 'high', fetchImpl: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      attempts.push({ url: String(url), limit: body.max_tokens ?? body.max_output_tokens,
        effort: body.reasoning_effort ?? body.reasoning?.effort, signal: init?.signal });
      if (attempts.length === 1) return new Response('unsupported parameter: reasoning_effort', { status: 400 });
      if (attempts.length < 5) return new Response('maximum context length: reduce output tokens', { status: 400 });
      return Response.json(data);
    } });
    assert.equal(reply.ok, true, reply.message);
    assert.deepEqual(attempts.map(a => a.limit), [32768, 32768, 16384, 8192, 4096]);
    assert.deepEqual(attempts.map(a => a.effort), ['high', undefined, undefined, undefined, undefined]);
    assert.ok(attempts.every(a => a.url === 'https://fixture.invalid' + path && a.signal === attempts[0].signal));
  }
});

test('truncated, blocked, and empty protocol replies never trigger a decision or a successful memory write', async () => {
  for (const [wire, data] of [
    ['openai-responses', { ...fixtures['openai-responses'].data, status: 'failed', error: { message: 'bad' } }],
    ['anthropic-messages', { ...fixtures['anthropic-messages'].data, stop_reason: 'max_tokens' }],
    ['google-generative-ai', { candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: decision }] } }] }],
    ['google-generative-ai', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: decision }] } }] }],
    ['openai-completions', { choices: [{ finish_reason: 'length', message: { content: decision } }] }],
    ['openai-completions', {}],
  ] as const) {
    const opts = { ...input, provider: provider(wire), fetchImpl: async () => Response.json(data) };
    assert.equal((await callRoutineChatCompletion(opts)).ok, false);
    assert.equal((await callChatGate(opts)).ok, false);
  }
});

test('OpenCode gate preserves its session header and retries unsupported optional fields', async () => {
  const calls: { endpoint: string; body: any; session: string | null }[] = [];
  const reply = await callChatGate({ ...input, provider: { ...provider('openai-completions'), preset: 'opencode-go' }, fetchImpl: async (url, init) => {
    calls.push({ endpoint: String(url), body: JSON.parse(String(init?.body)), session: new Headers(init?.headers).get('x-opencode-session') });
    if (calls.length === 1) return new Response('unsupported parameter response_format and reasoning_effort', { status: 400 });
    return Response.json(fixtures['openai-completions'].data);
  } });
  assert.equal(reply.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.reasoning_effort, 'minimal');
  assert.equal(calls[0].body.response_format.type, 'json_object');
  assert.equal(calls[1].body.reasoning_effort, undefined);
  assert.equal(calls[1].body.response_format, undefined);
  assert.ok(calls.every(c => c.endpoint === 'https://opencode.ai/inference/go/openai/v1/chat/completions' && c.session === 'qq-companion-decision-gate'));
});

test('switching credentials or protocol never reuses another model catalog', async t => {
  let requests = 0;
  const server = http.createServer((_, res) => res.end(JSON.stringify({ data: [{ id: 'catalog-' + ++requests }] })));
  t.after(() => { clearProviderModelsCache('demo'); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const primary = provider('openai-responses', 'http://127.0.0.1:' + address.port + '/v1');
  assert.equal((await listProviderModels(primary)).models[0].id, 'catalog-1');
  assert.equal((await listProviderModels({ ...primary, apiKey: 'other' })).models[0].id, 'catalog-2');
  assert.equal((await listProviderModels({ ...primary, wireApi: 'openai-completions' })).models[0].id, 'catalog-3');
  assert.equal((await listProviderModels(primary)).models[0].id, 'catalog-1');
  assert.equal(requests, 3);
});

test('200 responses carrying quota errors remain failures, with the cause but no credentials', async () => {
  const error = { code: 'insufficient_quota', message: 'insufficient credits for ' + mockKey };
  for (const body of [
    JSON.stringify({ error }),
    'data: ' + JSON.stringify({ type: 'response.failed', response: { status: 'failed', error } }) + '\n\n',
  ]) {
    const reply = await callRoutineChatCompletion({ ...input, provider: provider('openai-responses'),
      fetchImpl: async () => new Response(body) });
    assert.equal(reply.ok, false);
    assert.equal(reply.kind, 'quota');
    assert.equal(reply.status, 200);
    assert.doesNotMatch(reply.message, /fixture-secret/);
  }
});

test('a rejected JSON response format keeps the requested effort and cancellation prevents a retry', async () => {
  const attempts: any[] = [];
  const reply = await callChatGate({ ...input, provider: provider('openai-responses'), reasoningEffort: 'high',
    fetchImpl: async (_, init) => {
      attempts.push(JSON.parse(String(init?.body)));
      return attempts.length === 1 ? new Response('unsupported parameter: text.format', { status: 400 })
        : Response.json(fixtures['openai-responses'].data);
    } });
  assert.equal(reply.ok, true, reply.message);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].text, undefined);
  assert.equal(attempts[1].reasoning.effort, 'high');

  const stop = new AbortController();
  let sent = 0;
  const canceled = await callRoutineChatCompletion({ ...input, provider: provider('anthropic-messages'),
    signal: stop.signal, reasoningEffort: 'high', fetchImpl: async () => {
      stop.abort();
      sent++;
      return new Response('unsupported parameter: output_config.effort', { status: 400 });
    } });
  assert.equal(canceled.message, 'canceled');
  assert.equal(sent, 1);
});
