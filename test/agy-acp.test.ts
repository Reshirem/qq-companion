import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { NonRetryableTurnError } from '../src/runtime/brain.ts';
import { AgyAcpBrain, type AgyAcpBrainOptions } from '../src/runtime/drivers/agy-acp-brain.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';

type Block = { type: string; text?: string; data?: string };
type Endpoint = { name: string; url: string; headers: { name: string; value: string }[] };
type Message = { method: string; id: number; params: { sessionId: string; modelId: string; configId?: string; value?: string; mcpServers: Endpoint[]; prompt: Block[] }; result?: unknown };

function setup(t: TestContext, options: Partial<AgyAcpBrainOptions> = {}) {
  const rootDir = options.rootDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'qq-acp-test-'));
  const store = new EvalStore(':memory:');
  const starts: { argv: string[]; cwd: string }[] = [];
  const requests: Message[] = [];
  const fixture = new EventEmitter();
  let ignoreCancel = false;
  let session = options.rootDir ? 100 : 0;
  let server: Endpoint | undefined;
  let child: ChildProcessWithoutNullStreams;
  const emit = (o: object) => child.stdout.push(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
  const reply = (m: Message, result: object = { stopReason: 'end_turn' }) => emit({ id: m.id, result });
  const update = (m: Message, u: object) => emit({ method: 'session/update', params: { sessionId: m.params.sessionId, update: u } });
  const text = (m: Message, value: string) => update(m, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
  const onPrompt = (handler: (m: Message) => void) => fixture.once('prompt', handler);
  const brain = new AgyAcpBrain({
    rootDir, slot: 'foreground', model: 'gemini-4-carbon-low', reasoningEffort: 'low',
    systemPrompt: '测试角色。', roleName: '测试', coreBytes: 1, roleBytes: 2, coreOverBudget: false,
    getGitCommit: () => '1234567', evalStore: store, ...options,
    spawnProcess: (_cli, argv, cwd) => {
      starts.push({ argv, cwd });
      // agy caches the first companion endpoint for the lifetime of its worker.
      let endpoint: Endpoint | undefined;
      const stdin = new PassThrough();
      child = Object.assign(new EventEmitter(), {
        stdin, stdout: new PassThrough(), stderr: new PassThrough(),
        kill: () => { child.emit('close', 0); return true; }
      }) as unknown as ChildProcessWithoutNullStreams;
      stdin.on('data', raw => {
        const m: Message = JSON.parse(String(raw)); requests.push(m);
        if (m.method === 'initialize') reply(m, {
          protocolVersion: 1, agentCapabilities: {
            promptCapabilities: { audio: true, image: true }, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true },
          }
        });
        if (m.method === 'session/resume' && m.params.sessionId === 'denied') {
          return emit({ id: m.id, error: { code: -32003, message: 'Permission denied' } });
        }
        if (m.method === 'session/resume' && m.params.sessionId === 'resume-error') {
          return emit({ id: m.id, error: { code: -32603, message: 'Failed to read session resume-error; retry, or load it with session/load' } });
        }
        if (m.method === 'session/new' || m.method === 'session/resume' || m.method === 'session/load') {
          server = endpoint ??= m.params.mcpServers[0];
          if (m.params.sessionId === 'missing') return emit({ id: m.id, error: { code: -32002, message: 'Session not found' } });
          reply(m, {
            configOptions: [{ id: "model" }], sessionId: m.params.sessionId || 'sid-' + ++session, models: {
              currentModelId: 'gemini-4-carbon-high',
              availableModels: [...['low', 'high'].map(e => ({ modelId: 'gemini-4-carbon-' + e, name: 'Carbon ' + e })), { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator' }],
            }
          });
        }
        if (m.method === 'session/set_model') reply(m, {});
        if (m.method === 'session/set_config_option') {
          if (m.params.configId === 'model') reply(m, { configOptions: [{ id: 'model' }] });
          else emit({ id: m.id, error: { message: 'unsupported thought_level' } });
        }
        if (m.method === 'session/prompt') fixture.emit('prompt', m);
        if (m.method === 'session/cancel' && !ignoreCancel) reply(requests.findLast(r => r.method === 'session/prompt')!, { stopReason: 'cancelled' });
      });
      return child;
    },
  });
  t.after(() => { brain.stop(); store.close(); fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 }); });
  const mcp = async (name: string, args: object = {}, authorized: boolean | string = true) => {
    assert.ok(server);
    const res = await fetch(server.url, {
      method: 'POST',
      headers: typeof authorized === 'string' ? { Authorization: 'Bearer ' + authorized } : authorized ? Object.fromEntries(server.headers.map(h => [h.name, h.value])) : {},
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args, _meta: { qqAudio: 'forged' } } })
    });
    return res.ok ? (await res.json() as any).result : { status: res.status };
  };
  return {
    rootDir, brain, starts, requests, onPrompt, reply, emit, update, text, mcp, store,
    ignoreCancel: () => ignoreCancel = true,
    writeError: (text: string) => child.stderr.push(text),
    auth: () => server!.headers[0].value.slice(7),
  };
}

test('agy ACP selects the advertised model, streams role-bound events and resumes the original session', async t => {
  const resumed: string[] = [];
  const f = setup(t, { sessionId:'missing', onSessionRestored:model => resumed.push(model) });
  await Promise.all([f.brain.start(), f.brain.start()]);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(resumed, []);
  assert.equal(f.starts[0].argv[0], 'acp');
  assert.ok(!f.starts[0].argv.includes('--dangerously-skip-permissions'));
  assert.equal(f.brain.getStatus().sessionId, 'sid-1');
  assert.equal(f.requests.find(r => r.method === 'session/set_model')?.params.modelId, 'gemini-4-carbon-low');
  assert.equal(f.brain.getStatus().availableModels.length, 3);
  const events: string[] = [];
  for (const e of ['thought_delta', 'text_delta', 'tool_call', 'tool_update', 'turn_end']) f.brain.on(e, () => events.push(e));
  f.onPrompt(m => {
    f.emit({ method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'stale' } } } });
    f.emit({ id: m.id, method: 'session/request_permission', params: { options: [{ kind: 'allow_once' }] } });
    f.update(m, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想' } });
    f.update(m, { sessionUpdate: 'tool_call', toolCallId: 'call', name: 'call_mcp_tool', title: 'MCP Tool a', rawInput: { ServerName: 'companion', ToolName: 'qq_send_message', Arguments: { key: 'group:1' } } });
    f.update(m, { sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' });
    f.text(m, '完成'); f.update(m, { sessionUpdate: 'usage_update', used: 44, size: 4000 });
    f.reply(m, { stopReason: 'end_turn', usage: { inputTokens: 70, cachedReadTokens: 7, outputTokens: 4, thoughtTokens: 1 } });
  });
  const result = await f.brain.sendPrompt('test', { trigger: 'qq-p1', trustTier: 'external', sourceScope: 'group:1' });
  assert.equal(result.text, '完成');
  assert.equal(result.thinking, '想');
  assert.equal(result.usage.reasoningTokens, 1);
  assert.equal(result.record?.sourceScope, 'group:1');
  assert.equal(result.record?.brainEngine, 'agy-acp');
  assert.equal(result.record?.gitCommit, '1234567');
  assert.equal(result.record?.toolCalls[0].name, 'qq_send_message');
  assert.deepEqual(events, ['thought_delta', 'tool_call', 'tool_update', 'text_delta', 'turn_end']);
  assert.equal(f.brain.getStatus().context.tokens, 44);
  assert.deepEqual(f.requests.find(r => !r.method)?.result, { outcome: { outcome: 'cancelled' } });
  await f.brain.setModel('gemini-4-carbon', 'high');
  assert.equal(f.requests.at(-1)?.params.modelId, 'gemini-4-carbon-high');
  await assert.rejects(f.brain.setModel('invalid-model', 'high'), /模型/);
  assert.equal(f.brain.getStatus().model, 'gemini-4-carbon-high');
  f.brain.stop();
  await f.brain.start();
  assert.equal(f.requests.findLast(r => r.method === 'session/resume')?.params.sessionId, 'sid-1');
  assert.deepEqual(resumed, ['gemini-4-carbon-high']);
  assert.equal(f.brain.getStatus().sessionId, 'sid-1');
});

test('agy ACP cancellation is not a failure; timing out or disconnecting after a tool cannot repeat the action', async t => {
  const f = setup(t);
  await f.brain.start();
  const started = once(f.brain, 'turn_start');
  const pending = f.brain.sendPrompt('hold');
  await started;
  await assert.rejects(f.brain.sendPrompt('busy'), /正在|上一轮/);
  assert.equal(await f.brain.cancelTurn(), true);
  assert.equal((await pending).stopReason, 'canceled');
  f.onPrompt(m => {
    f.update(m, { sessionUpdate: 'tool_call', toolCallId: 'x', title: 'qq_send_message' });
    f.emit({ id: m.id, error: { message: 'connection lost' } });
  });
  await assert.rejects(f.brain.sendPrompt('test'), NonRetryableTurnError);
  await assert.rejects(f.brain.sendPrompt('timeout', { timeoutMs: 20 }), /超时/);
  assert.ok(f.requests.some(r => r.method === 'session/cancel'));
  f.onPrompt(m => { f.text(m, '\n⚠ failed to construct executor: unknown component'); f.reply(m); });
  await assert.rejects(f.brain.sendPrompt('reconnect'), /failed to construct/);
});

test('agy ACP anonymous MCP enforces trust on every call and isolates QQ voice, turn and compact', async t => {
  let delivered = false, closed = 0, confirmed = 0, pageClosed = 0;
  const f = setup(t, {
    trustedExtensionIds: ['ext_exclusive'],
    mcpServers: { qq: fixture('qq', ['qq_get_message_audio', 'qq_get_conversation_history']), ext_exclusive: fixture('ext_exclusive', ['private_tool']) },
    audioTurn: ({ supported }) => {
      assert.ok(supported);
      return { take: async () => delivered ? [] : (delivered = true, [{ type: 'audio', mimeType: 'audio/wav', data: 'TEST' }]), close: () => closed++ };
    },
  });
  await f.brain.start();
  assert.ok([401, 403].includes((await f.mcp('private_tool', {}, false)).status));
  assert.ok((await f.mcp('private_tool')).isError);
  const previousAuth = f.auth();
  const first = oncePrompt(f);
  const result = f.brain.sendPrompt('qq', {
    trigger: 'qq-p1', sourceScope: 'group:1', trustTier: 'external', prepareQQ: async () => ({
      prompt: '预取', text: '匿名消息', confirm: () => confirmed++, close: () => pageClosed++,
    })
  });
  const m = await first;
  assert.match(JSON.stringify(m.params.prompt), /预取.*匿名消息/);
  assert.ok((await f.mcp('private_tool')).isError);
  assert.ok((await f.mcp('shell_pwsh')).isError);
  const payload = JSON.parse((await f.mcp('qq_get_message_audio', { key: 'group:1', messageId: 'id:22' })).content[0].text);
  assert.equal(payload.nonce, 'acp:' + f.brain.getActiveTurn()?.turnId);
  const follow = oncePrompt(f);
  f.text(m, '稍等原声到达。');
  f.reply(m, { stopReason: 'end_turn', usage: { inputTokens: 3 } });
  const n = await follow;
  assert.ok(n.params.prompt.some(p => p.type === 'audio' && p.data === 'TEST'));
  f.text(n, '听到了');
  f.reply(n, { stopReason: 'end_turn', usage: { inputTokens: 4 } });
  const out = await result;
  assert.equal(out.usage.inputTokens, 7);
  assert.equal(out.text, '听到了');
  assert.equal(out.record?.assistantText, '听到了');
  assert.ok('prefetched' in out.record!.toolCalls[0]);
  assert.ok(!('prefetched' in out.record!.toolCalls[1]));
  assert.equal(confirmed, 1); assert.equal(closed, 1); assert.equal(pageClosed, 1);
  const next = oncePrompt(f);
  const owner = f.brain.sendPrompt('owner');
  const p = await next;
  assert.notEqual(f.auth(), previousAuth);
  assert.equal((await f.mcp('private_tool', {}, previousAuth)).status, 403);
  assert.equal(f.starts.length, 2);
  assert.equal((await f.mcp('private_tool')).isError, false);
  f.reply(p); await owner;
  const compact = oncePrompt(f);
  const summary = f.brain.compact('按场合整理');
  const c = await compact;
  assert.ok((await f.mcp('private_tool')).isError);
  f.text(c, '秘密摘要'.repeat(12)); f.reply(c);
  await summary;
  assert.notEqual(f.brain.getStatus().sessionId, 'sid-1');
  f.onPrompt(msg => { assert.doesNotMatch(JSON.stringify(msg.params.prompt), /秘密摘要/); f.reply(msg); });
  await f.brain.sendPrompt('external', { sourceScope: 'group:1', trustTier: 'external' });
  assert.match(f.brain.getPendingCarryover(), /秘密摘要/);
});

function oncePrompt(f: ReturnType<typeof setup>) {
  return new Promise<Message>(resolve => f.onPrompt(resolve));
}


function fixture(name: string, tools: string[]) {
  const stdio = new URL('../src/mcp/stdio-server.ts', import.meta.url).href;
  return ({
    command: process.execPath, args: ['--input-type=module', '-e',
      'import {startStdioMcpServer as start} from ' + JSON.stringify(stdio) + ';start({name:' + JSON.stringify(name) +
      ',tools:' + JSON.stringify(tools.map(name => ({ name, description: 'Test MCP', inputSchema: { type: 'object', properties: {} } }))) +
      ',executeTool:async(name,args,meta)=>{if(args.fail) throw Error("test-failure");' +
      'if(name==="self_draw") return {id:3,status:"running",acknowledged:true,replyTarget:args.key};' +
      'return {name,args,nonce:meta?.qqAudio}}})']
  });
}

test('agy ACP keeps QQ scopes and trust tiers separate across restart, reset and scoped compact', async t => {
  let f = setup(t);
  const run = async (sourceScope: string, trustTier: 'trusted' | 'external' = 'external', expect?: RegExp) => {
    f.onPrompt(m => {
      if (expect) assert.match(JSON.stringify(m.params.prompt), expect);
      else assert.doesNotMatch(JSON.stringify(m.params.prompt), /来自甲群/);
      f.text(m, 'ok');
      f.reply(m);
    });
    const out = await f.brain.sendPrompt('test', { trigger: 'qq-p1', sourceScope, trustTier });
    return out.record!.sessionId;
  };
  const group = await run('group:7');
  const chat = await run('private:7');
  assert.notEqual(group, chat);
  assert.notEqual(await run('private:7', 'trusted'), chat);
  assert.equal(await run('group:7'), group);
  f.brain.stop();
  f = setup(t, { rootDir: f.rootDir, sessionId: group });
  assert.equal(await run('private:7'), chat);
  assert.equal(await run('group:7'), group);
  f.onPrompt(m => { f.text(m, '来自甲群'.repeat(12)); f.reply(m); });
  await f.brain.compact('按场合整理');
  assert.equal(f.brain.getPendingCarryover(), '');
  assert.equal(await run('private:7'), chat);
  const compacted = await run('group:7', 'external', /来自甲群/);
  assert.notEqual(compacted, group);
  assert.equal(await run('group:7'), compacted);
  await f.brain.start({ resetSession: true });
  assert.notEqual(await run('private:7'), chat);
  assert.notEqual(await run('group:7'), compacted);
});

test('agy ACP does not carry deliberate cross-scope lookup into the next automatic context', async t => {
  const f = setup(t, { mcpServers: { memory: fixture('memory', ['memory_read']) } });
  const opts = { sourceScope: 'group:8', trustTier: 'external', trigger: 'qq-p1' } as const;
  const query = async (scope: string) => {
    const got = oncePrompt(f);
    const turn = f.brain.sendPrompt('test', opts);
    const m = await got;
    assert.equal((await f.mcp('memory_read', { scope })).isError, false);
    f.reply(m);
    return (await turn).record!.sessionId;
  };
  const original = await query('group:8');
  assert.equal(await query('private:8'), original);
  assert.notEqual(await query('group:8'), original);
});

test('agy ACP retries session/load only after a recoverable resume error', async t => {
  for (const sessionId of ['normal', 'resume-error', 'denied']) {
    const f = setup(t, { sessionId });
    if (sessionId === 'denied') {
      await assert.rejects(f.brain.start(), /Permission denied/);
    } else {
      await f.brain.start();
      assert.equal(f.brain.getStatus().sessionId, sessionId);
    }
    const attempts = f.requests.filter(r => ['session/resume','session/load','session/new'].includes(r.method));
    const expected = sessionId === 'resume-error' ? ['session/resume','session/load'] : ['session/resume'];
    assert.deepEqual(attempts.map(r => [r.method, r.params.sessionId]), expected.map(method => [method, sessionId]));
  }
});

test('agy ACP no-tools guard disables the bridge and automatic history reads', async t => {
  let confirmed = 0, closed = 0;
  const f = setup(t, { guardMode: 'no_tools', mcpServers: { qq: fixture('qq', ['qq_get_conversation_history']) } });
  f.onPrompt(m => { f.emit({ id: m.id, error: { message: 'rate-limited' } }); });
  await assert.rejects(f.brain.sendPrompt('test', {
    trigger: 'qq-p1', sourceScope: 'group:1', prepareQQ: async () => ({
      prompt: 'prefetch', text: 'data', confirm: () => confirmed++, close: () => closed++,
    })
  }), /rate-limited/);
  assert.equal(confirmed, 0);
  assert.equal(closed, 0);
  assert.deepEqual(f.requests.find(s => s.method === 'session/new')?.params.mcpServers, []);
});

test('agy ACP sends a one-time fallback when meaningful audio is rejected and never retries after a tool', async t => {
  let invalid = false, closed = 0, rejected = 0;
  const f = setup(t, {
    audioTurn: () => {
      let ready = true;
      return {
        take: async () => ready ? (ready = false, [{ type: 'audio', mimeType: 'audio/wav', data: 'sample' }]) : [],
        reject: async () => { rejected++; return [{ type: 'text', text: '本机转写' }]; },
        close: () => closed++,
      };
    }
  });
  const run = () => {
    f.onPrompt(m => {
      f.onPrompt(n => {
        assert.equal(n.params.prompt[0].type, 'audio');
        if (!invalid) f.onPrompt(o => { assert.equal(o.params.prompt[0].text, '本机转写'); f.text(o, 'ok'); f.reply(o); });
        else f.update(n, { sessionUpdate: 'tool_call', toolCallId: 'x', name: 'qq_send_message' });
        f.emit({ id: n.id, error: { message: 'audio not supported' } });
      });
      f.reply(m);
    });
    return f.brain.sendPrompt('voice');
  };
  assert.equal((await run()).text, 'ok');
  invalid = true;
  await assert.rejects(run(), NonRetryableTurnError);
  assert.equal(rejected, 1);
  assert.equal(closed, 2);
});

test('agy ACP completes an acknowledged drawing before polling and never auto-retries a sent message', async t => {
  const f = setup(t, { mcpServers: { life: fixture('life', ['self_draw']), qq: fixture('qq', ['qq_send_message', 'qq_get_conversation_history']) } });
  const sourceScope = 'group:12';
  let confirmed = 0, closed = 0;
  const wake = () => f.brain.sendPrompt('test', {
    sourceScope, trigger: 'qq-p1', trustTier: 'external', timeoutMs: 3000,
    prepareQQ: async () => ({ text: '匿名消息', prompt: '测试', close: () => closed++, confirm: () => confirmed++ })
  });
  const first = oncePrompt(f);
  const task = wake();
  const m = await first;
  const input = { key: sourceScope, ack: '我试试看' };
  f.update(m, { sessionUpdate: 'tool_call', toolCallId: 'd', name: 'call_mcp_tool', rawInput: { ToolName: 'self_draw', Arguments: input } });
  const draw = await f.mcp('self_draw', input);
  assert.ok(!draw.isError);
  f.update(m, { sessionUpdate: 'tool_call_update', toolCallId: 'd', status: 'completed' });
  const result = await task;
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.record!.toolCalls.filter(c => c.name === 'self_draw').length, 1);
  assert.equal(f.requests.at(-1)?.method, 'session/cancel');
  assert.equal(confirmed, 1);
  const second = oncePrompt(f);
  const delivery = wake();
  const n = await second;
  const res = await f.mcp('qq_send_message', { key: sourceScope, continueTurn: true });
  assert.ok(!res.isError);
  f.emit({ id: n.id, error: { message: 'socket closed' } });
  await assert.rejects(delivery, NonRetryableTurnError);
  assert.equal(confirmed, 2);
  assert.equal(closed, 2);
  assert.equal((await f.mcp('qq_send_message', { key: sourceScope })).isError, true);
});

test('agy ACP authoritative MCP errors leave QQ unread and schedule one private reflection under the original scope', async t => {
  const f = setup(t, {
    mcpServers: {
      qq: fixture('qq', ['qq_send_image', 'qq_get_conversation_history']),
      system: fixture('system', ['evo_propose', 'sys_reload']),
    }
  });
  let confirmed = 0;
  const got = oncePrompt(f);
  const answer = f.brain.sendPrompt('original-private-text', {
    sourceScope: 'group:10', trigger: 'qq-p1', trustTier: 'external',
    prepareQQ: async () => ({ prompt: 'event', text: 'private-text', confirm: () => confirmed++ })
  });
  const m = await got;
  const args = { key: 'group:10', fail: true };
  f.update(m, { sessionUpdate: 'tool_call', toolCallId: 'send', name: 'call_mcp_tool', rawInput: { ToolName: 'qq_send_image', Arguments: args } });
  assert.ok((await f.mcp('qq_send_image', args)).isError);
  f.update(m, { sessionUpdate: 'tool_call_update', toolCallId: 'send', status: 'completed' });
  const reflected = oncePrompt(f);
  f.reply(m);
  await assert.rejects(answer, NonRetryableTurnError);
  assert.equal(confirmed, 0);
  const n = await reflected;
  const report = JSON.stringify(n.params.prompt);
  assert.match(report, /qq_send_image/);
  assert.doesNotMatch(report, /private-text/);
  assert.ok((await f.mcp('sys_reload')).isError);
  assert.ok((await f.mcp('qq_send_image')).isError);
  assert.ok(!(await f.mcp('evo_propose')).isError);
  f.reply(n);
  await f.brain.waitForReflections();
  const runs = f.store.listTurns({ trigger: 'reflection' });
  assert.equal(runs.total, 1);
  assert.equal(runs.items[0].sourceScope, 'group:10');
  assert.equal(runs.items[0].trustTier, 'external');
  const failed = f.store.listTurns({ trigger: 'qq-p1' }).items[0];
  assert.equal(failed.errorText, 'QQ 发送失败');
  assert.equal(failed.toolCalls.at(-1)?.status, 'failed');
});

test('agy ACP delegates retain their working directory and cannot change fixed files or call trusted extensions', async t => {
  const f = setup(t, { slot: 'delegate-4', mcpServers: { system: fixture('system', ['sys_verify', 'evo_propose']) } });
  const got = oncePrompt(f);
  const answer = f.brain.sendPrompt('test', { trigger: 'delegate', sourceScope: 'group:3', trustTier: 'external' });
  const m = await got;
  assert.ok((await f.mcp('sys_verify')).isError);
  assert.ok(!(await f.mcp('evo_propose')).isError);
  assert.ok(!(await f.mcp('file_write', { path: 'memo.txt', content: '新建' })).isError);
  assert.equal(fs.readFileSync(path.join(f.rootDir, 'memo.txt'), 'utf8'), '新建');
  for (const file of ['src/supervisor.ts', 'state/identity-anchor.json']) {
    assert.ok((await f.mcp('file_write', { path: file, content: '覆盖' })).isError);
    assert.ok(!fs.existsSync(path.join(f.rootDir, file)));
  }
  f.reply(m);
  const out = await answer;
  assert.ok(out.review?.failedTools?.includes('file_write'));
});

test('agy ACP keeps transport credentials out of errors and never starts interactive login', async t => {
  const f = setup(t, { mcpServers: { qq: fixture('qq', ['qq_get_message_audio']) } });
  await f.brain.start();
  const token = f.auth();
  f.onPrompt(m => f.emit({ id: m.id, error: { message: 'HTTP 401 Authorization: Bearer ' + token } }));
  await assert.rejects(f.brain.sendPrompt('test'), e => e instanceof Error && e.message.includes('401') && !e.message.includes(token));
  assert.ok(!f.brain.getStatus().lastError.includes(token));
  assert.ok(!JSON.stringify(f.store.listTurns()).includes(token));
  f.onPrompt(() => f.writeError('Waiting for browser authorization. https://accounts.google.com/o/oauth2/auth?private=redact'));
  await assert.rejects(f.brain.sendPrompt('test', { timeoutMs: 200 }), /授权/);
  assert.ok(!f.brain.getStatus().lastError.includes('private='));
  assert.equal(f.starts.length, 1);
  assert.equal(f.requests.some(m => m.method === 'authenticate'), false);
});

test('agy ACP stop while starting prevents late startup and releases the original process', async t => {
  const f = setup(t, { mcpServers: { qq: fixture('qq', ['qq_get_conversation_history']) } });
  const pending = f.brain.start();
  f.brain.stop();
  await assert.rejects(pending, /取消|停止/);
  assert.equal(f.brain.getStatus().state, 'stopped');
  assert.equal(f.starts.length, 0);
  await f.brain.start();
  assert.equal(f.starts.length, 1);
  const got = oncePrompt(f);
  const task = f.brain.sendPrompt('sample');
  await got;
  f.brain.stop();
  assert.equal((await task).stopReason, 'canceled');
  assert.equal(f.brain.getStatus().state, 'stopped');
  await f.brain.start();
  assert.equal(f.brain.getStatus().state, 'ready');
});

test('agy ACP models without a thought_level omit that setter', async t => {
  const f = setup(t, { model: 'gemini-pro-orchestrator', reasoningEffort: 'medium' });
  await f.brain.start();
  const setters = f.requests.filter(r => r.method === 'session/set_config_option');
  assert.deepEqual(setters.map(r => [r.params.configId, r.params.value]), [['model', 'gemini-pro-orchestrator']]);
  assert.equal(f.brain.getStatus().model, 'gemini-pro-orchestrator');
  assert.equal(f.brain.getStatus().reasoningEffort, 'none');
});

test('agy ACP ends an acknowledged drawing even when the worker ignores session/cancel', async t => {
  const f = setup(t, { mcpServers: { life: fixture('life', ['self_draw']) } });
  f.ignoreCancel();
  const key = 'group:2';
  const got = oncePrompt(f);
  const pending = f.brain.sendPrompt('draw', { trigger: 'qq-p1', sourceScope: key, trustTier: 'external', timeoutMs: 600 });
  const m = await got;
  f.update(m, { sessionUpdate: 'tool_call', toolCallId: 'd', name: 'self_draw' });
  assert.ok(!(await f.mcp('self_draw', { key })).isError);
  f.update(m, { sessionUpdate: 'tool_call_update', toolCallId: 'd', status: 'completed' });
  const out = await pending;
  assert.equal(out.stopReason, 'end_turn');
  assert.equal(out.record?.toolCalls.at(-1)?.name, 'self_draw');
});
