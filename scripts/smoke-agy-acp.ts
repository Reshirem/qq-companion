// Run explicitly with --live <model>. --jfk <public jfk.wav> also tests audio handoff.
// Uses an anonymous temporary role and MCP fixture, never the running QQ service.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStdioMcpServer } from '../src/mcp/stdio-server.ts';
import { AgyAcpBrain } from '../src/runtime/drivers/agy-acp-brain.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';

if (process.argv[2] === '--fixture') {
  const tool = (name: string, description: string) => ({ name, description, inputSchema: { type: 'object', properties: {} } });
  startStdioMcpServer({
    name: 'fixture',
    tools: [tool('sample_nonce', 'Get the current test nonce.'), tool('qq_get_message_audio', 'Get the public audio sample.'),
    tool('self_draw', 'Simulate a drawing acknowledgement (local test only).')],
    async executeTool(name, _args, meta) {
      fs.appendFileSync(process.env.SMOKE_LOG!, JSON.stringify({ name, nonce: process.env.SMOKE_NONCE }) + '\n');
      if (name === 'sample_nonce') return process.env.SMOKE_NONCE;
      if (name === 'self_draw') return { id: 1, status: 'running', replyTarget: 'group:2', acknowledged: true };
      if (!meta?.qqAudio) throw Error('Missing audio handoff');
      fs.writeFileSync(process.env.SMOKE_RECEIPT!, String(meta.qqAudio));
      return 'The recording will be attached in the next message. End this response now and wait.';
    },
  });
} else if (process.argv[2] === '--live' && process.argv[3]) {
  await smoke(process.argv[3], process.argv[4] === '--jfk' ? process.argv[5] : undefined);
} else {
  console.log('node scripts/smoke-agy-acp.ts --live <model> [--jfk <public-jfk.wav>]');
}

async function smoke(model: string, sample?: string) {
  const wav = sample ? fs.readFileSync(sample).toString('base64') : '';
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-smoke-agy-'));
  const receipt = path.join(rootDir, 'voice');
  const id = () => randomBytes(5).toString('hex').toUpperCase();
  const prefix = 'TEST' + id();
  const env = { SMOKE_NONCE: id(), SMOKE_RECEIPT: receipt, SMOKE_LOG: path.join(rootDir, 'calls.ndjson') };
  const reached = (name: string) => fs.readFileSync(env.SMOKE_LOG, 'utf8').split('\n').includes(JSON.stringify({ name, nonce: env.SMOKE_NONCE }));
  const evalStore = new EvalStore(path.join(rootDir, 'sample.sqlite'));
  const runtime = new AgyAcpBrain({
    rootDir, model, slot: 'foreground', reasoningEffort: 'low', roleName: 'smoke',
    systemPrompt: 'Always start your final reply with the exact prefix ' + prefix + '.',
    coreBytes: 0, roleBytes: 0, coreOverBudget: false, evalStore,
    mcpServers: { qq: { command: process.execPath, args: [import.meta.filename, '--fixture'], env } },
    audioTurn: ({ turnId, supported }) => wav ? {
      take: async () => {
        if (!fs.existsSync(receipt)) return [];
        assert.ok(supported);
        assert.equal(fs.readFileSync(receipt, 'utf8'), 'acp:' + turnId);
        fs.unlinkSync(receipt);
        return [
          { type: 'text', text: 'Transcribe the first 12 words of the attached spoken recording.' },
          { type: 'audio', mimeType: 'audio/wav', data: wav },
        ];
      },
      close: () => { },
    } : undefined,
  });
  const ask = async (text: string) => {
    const r = await runtime.sendPrompt(text, { trigger: 'smoke', trustTier: 'external', sourceScope: 'group:1', timeoutMs: 90_000 });
    console.log({ model: r.record?.model, stopReason: r.stopReason, usage: r.usage, tools: r.record?.toolCalls.map(t => [t.name, t.status]) });
    assert.equal(r.stopReason, 'end_turn');
    assert.ok(r.usage.inputTokens > 0 && r.usage.outputTokens > 0);
    assert.ok(r.text.includes(prefix), 'agent prefix missing');
    return r;
  };
  try {
    await runtime.start();
    const original = runtime.getStatus().sessionId;
    const first = await ask('Call sample_nonce once. Reply with the current nonce and required prefix.');
    assert.ok(first.record?.toolCalls.some(t => t.name === 'sample_nonce'));
    assert.ok(reached('sample_nonce'), 'first fixture call absent');
    assert.ok(first.text.toUpperCase().includes(env.SMOKE_NONCE), 'MCP nonce missing');
    const previous = env.SMOKE_NONCE;
    const draw = await runtime.sendPrompt('Call the local self_draw fixture exactly once.', {
      trigger: 'qq-p1', trustTier: 'external', sourceScope: 'group:2', timeoutMs: 90_000,
    });
    assert.equal(draw.stopReason, 'end_turn');
    assert.notEqual(draw.record?.sessionId, original);
    assert.deepEqual(draw.record?.toolCalls.map(t => t.name), ['self_draw']);
    assert.ok(reached('self_draw'), 'drawing fixture call absent');
    const last = runtime.getStatus().sessionId;
    console.log('Anonymous drawing handoff returned', draw.stopReason);
    runtime.stop();
    env.SMOKE_NONCE = id();
    await runtime.start();
    assert.equal(runtime.getStatus().sessionId, last);
    const second = await ask('Call sample_nonce now. Its value has changed. Reply verbatim with both the previous nonce and the new one, including the exact required prefix.');
    assert.equal(runtime.getStatus().sessionId, original);
    assert.ok(reached('sample_nonce'), 'resumed fixture call absent');
    assert.ok(second.text.toUpperCase().includes(previous), 'lost previous turn');
    assert.ok(second.text.toUpperCase().includes(env.SMOKE_NONCE), 'resumed MCP nonce missing');
    if (wav) {
      const audio = await ask('Use qq_get_message_audio exactly once and transcribe the first 12 words when the recording arrives.');
      assert.ok(reached('qq_get_message_audio'), 'audio fixture call absent');
      assert.ok(audio.record?.toolCalls.some(t => t.name === 'qq_get_message_audio'));
      assert.ok(/fellow Americans[\s,:.!-]+ask not what your country/i.test(audio.text), 'audio content missing');
    }
    console.log('agy ACP smoke passed');
  } finally {
    runtime.stop();
    evalStore.close();
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
