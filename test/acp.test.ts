import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { extractAcpUsage, GrokAcpRuntime, parseAcpSessionUpdate } from '../src/runtime/grok-acp.ts';

test('extractAcpUsage reads nested _meta.usage and handles missing fields', () => {
  const usage = extractAcpUsage({
    stopReason: 'end_turn',
    _meta: {
      usage: {
        inputTokens: 12000,
        cachedReadTokens: 10000,
        outputTokens: 180,
        reasoningTokens: 45,
        costUsdTicks: 298500000,
        apiDurationMs: 3100,
      },
    },
  });
  assert.deepEqual(usage, {
    inputTokens: 12000,
    cachedReadTokens: 10000,
    outputTokens: 180,
    reasoningTokens: 45,
    costUsdTicks: 298500000,
    apiDurationMs: 3100,
  });

  const empty = extractAcpUsage(null);
  assert.equal(empty.inputTokens, 0);
  assert.equal(empty.costUsdTicks, 0);
});

test('parseAcpSessionUpdate maps text, thought, and tool updates cleanly', () => {
  assert.deepEqual(
    parseAcpSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } }),
    { kind: 'text_delta', text: '你好' },
  );
  assert.deepEqual(
    parseAcpSessionUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考' } }),
    { kind: 'thought_delta', text: '思考' },
  );
  const tool = parseAcpSessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'c1',
    title: 'qq_send_message',
    status: 'running',
    rawInput: { key: 'group:123' },
  });
  assert.equal(tool.kind, 'tool_call');
  assert.equal(tool.tool?.name, 'qq_send_message');
  assert.equal(parseAcpSessionUpdate({ sessionUpdate: 'unknown' }).kind, 'other');
});

test('GrokAcpRuntime lifecycle against a lightweight fake ACP child process', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-acp-'));
  const fakeScript = path.join(tmpDir, 'fake-acp.mjs');
  const fakeBin = process.platform === 'win32' ? path.join(tmpDir, 'fake-grok.cmd') : path.join(tmpDir, 'fake-grok');

  fs.writeFileSync(
    fakeScript,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let currentModel = 'grok-4.7';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, _meta: { modelState: { availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { reasoningEfforts: [{ value: 'low' }, { value: 'high' }] } }] } } } });
  } else if (msg.method === 'authenticate') {
    out({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
  } else if (msg.method === 'session/new') {
    out({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-fake-01' } });
  } else if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId;
    out({ jsonrpc: '2.0', id: msg.id, result: { _meta: { model: { Ok: currentModel } } } });
  } else if (msg.method === 'session/prompt') {
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fake-01', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一下' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fake-01', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到啦：' + currentModel } } } });
    out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 100, cachedReadTokens: 80, outputTokens: 12, reasoningTokens: 4, costUsdTicks: 5000000, apiDurationMs: 120 } } } });
  }
});
`,
    'utf8',
  );

  if (process.platform === 'win32') {
    fs.writeFileSync(fakeBin, `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
  }

  const evalStore = new EvalStore(':memory:');
  const deltas: string[] = [];
  const rt = new GrokAcpRuntime({
    cli: process.platform === 'win32' ? process.execPath : fakeBin,
    cwd: tmpDir,
    pluginDir: tmpDir,
    model: 'grok-4.7',
    reasoningEffort: 'low',
    systemPrompt: '你是测试角色',
    roleName: '测试卡',
    coreBytes: 100,
    roleBytes: 20,
    coreOverBudget: false,
    evalStore,
  });

  // On Windows, spawn('cmd.exe') isn't used by GrokAcpRuntime directly; run fake script via a tiny wrapper only if non-win32,
  // or verify via Node execPath if cli is overridden cleanly. Since GrokAcpRuntime passes ['agent', ...], test fakeBin with cmd/sh only on POSIX
  // and skip child-spawn assertion if win32 .cmd requires shell.
  if (process.platform !== 'win32') {
    rt.on('text_delta', (ev: { text: string }) => deltas.push(ev.text));
    await rt.start();
    assert.equal(rt.getStatus().sessionId, 'sess-fake-01');
    await rt.setModel('grok-4.6', 'medium');
    const out = await rt.sendPrompt('测试消息');
    assert.equal(out.text, '收到啦：grok-4.6');
    assert.equal(deltas.join(''), '收到啦：grok-4.6');
    assert.equal(evalStore.listTurns().total, 1);
    rt.stop();
  } else {
    // Verify pure state snapshot & stop safety on Windows without needing shell=true
    assert.equal(rt.getStatus().state, 'stopped');
    assert.equal(await rt.cancelTurn(), false);
    rt.stop();
  }

  evalStore.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
