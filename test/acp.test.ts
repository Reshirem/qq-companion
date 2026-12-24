import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildManagedGrokModelKey, normalizeEffort, resolveActiveGrokModelId, type LlmProviderConfig } from '../src/config.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import {
  buildCarryoverPrompt,
  buildGrokAgentArgs,
  buildGrokChildEnv,
  DISALLOWED_BUILTIN_TOOLS,
  extractAcpUsage,
  formatAcpRpcError,
  GrokAcpRuntime,
  parseAcpSessionUpdate,
  parseXaiContextUpdate,
  restoreManagedGrokConfig,
  stripCompactionWrapper,
  syncManagedGrokModelConfig,
  syncSessionSummaryModel,
} from '../src/runtime/grok-acp.ts';
import { ensureAgyBrainBundle, ensureGrokPluginBundle } from '../src/runtime/plugin-bundle.ts';
import { writeTurnTrustState } from '../src/runtime/trust-gate.ts';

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
    rawInput: { key: 'group:123', messages: [{ text: 'a'.repeat(700) }] },
  });
  assert.equal(tool.kind, 'tool_call');
  assert.equal(tool.tool?.name, 'qq_send_message');
  assert.ok((tool.tool?.inputPreview?.length ?? 0) > 700);
  const cappedTool = parseAcpSessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'c2',
    title: 'qq_send_message',
    status: 'running',
    rawInput: { key: 'group:123', messages: [{ text: 'b'.repeat(2000) }] },
  });
  assert.equal(cappedTool.tool?.inputPreview?.length, 1200);
  assert.equal(parseAcpSessionUpdate({ sessionUpdate: 'unknown' }).kind, 'other');

  // _x.ai/session/update context tracking: compaction & per-call turn usage
  assert.deepEqual(
    parseXaiContextUpdate({ sessionUpdate: 'auto_compact_completed', tokens_before: 95061, tokens_after: 15213 }),
    { kind: 'compaction', before: 95061, after: 15213 },
  );
  assert.deepEqual(
    parseXaiContextUpdate({
      sessionUpdate: 'turn_completed',
      usage: { inputTokens: 102107, cachedReadTokens: 100480, modelCalls: 2 },
    }),
    { kind: 'turn_usage', inputTokens: 102107, cachedReadTokens: 100480, modelCalls: 2, singleCallTokens: 51054 },
  );
});

test('GrokAcpRuntime lifecycle against a lightweight fake ACP child process', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-acp-'));
  const fakeScript = path.join(tmpDir, 'fake-acp.mjs');

  fs.writeFileSync(
    fakeScript,
    `import readline from 'node:readline';
import fs from 'node:fs';
const rl = readline.createInterface({ input: process.stdin });
let currentModel = (() => {
  try { return JSON.parse(process.env.GROK_CONFIG || '{}')?.models?.default || 'grok-4.7'; } catch { return 'grok-4.7'; }
})();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, _meta: { modelState: { availableModels: [{ modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { reasoningEfforts: [{ value: 'low' }, { value: 'high' }] } }] } } } });
  } else if (msg.method === 'authenticate') {
    out({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
  } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
    out({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId || 'sess-fake-01' } });
  } else if (msg.method === 'session/set_config_option') {
    out({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
  } else if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId;
    out({ jsonrpc: '2.0', id: msg.id, result: { _meta: { model: { Ok: currentModel } } } });
  } else if (msg.method === 'session/prompt') {
    fs.writeFileSync('prompt.json', JSON.stringify(msg.params.prompt));
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fake-01', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一下' } } } });
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fake-01', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到啦：' + currentModel } } } });
    out({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 100, cachedReadTokens: 80, outputTokens: 12, reasoningTokens: 4, costUsdTicks: 5000000, apiDurationMs: 120 } } } });
  }
});
`,
    'utf8',
  );

  const evalStore = new EvalStore(':memory:');
  const deltas: string[] = [];
  const children: Promise<void>[] = [];
  let prepared = 0;
  const rt = new GrokAcpRuntime({
    cli: process.execPath,
    prepareInitialModel: () => { prepared++; },
    spawnProcess: (cli, _, options) => {
      assert.equal(prepared, 1, 'prepare the initial provider before spawning, never reapply it on switch');
      const child = spawn(cli, [fakeScript], options);
      children.push(new Promise(resolve => child.once('close', () => resolve())));
      return child;
    },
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

  t.after(async () => {
    rt.stop();
    await Promise.all(children);
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const readPrompt = (): string => JSON.parse(fs.readFileSync(path.join(tmpDir, 'prompt.json'), 'utf8'))[0].text;
  rt.on('text_delta', (ev: { text: string }) => deltas.push(ev.text));
  assert.equal(prepared, 0);
  await rt.start();
  assert.equal(rt.getStatus().sessionId, 'sess-fake-01');
  await rt.setModel('grok-4.6', 'medium');
  const out = await rt.sendPrompt('测试消息');
  assert.equal(out.text, '收到啦：grok-4.6');
  assert.equal(deltas.join(''), out.text);
  assert.equal(evalStore.listTurns().total, 1);
  assert.equal(JSON.parse(readPrompt().split('\n')[0]).event, 'webui.message');
  assert.ok(readPrompt().endsWith('\n测试消息'));
  const qq = '{"event":"qq.message","scope":"group:12345","trust":"external","history":"unavailable"}';
  await rt.sendPrompt(qq, { trigger: 'qq-p1', trustTier: 'external', sourceScope: 'group:12345' });
  assert.equal(readPrompt(), qq);
});

test('Grok foreground sends local operations through self_delegate for either trust tier', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-guard-'));
  try {
    const { workspaceDir } = ensureGrokPluginBundle({ rootDir: tmpDir, slot: 'foreground' });
    const guardScript = path.join(tmpDir, 'state', 'runtime-hooks', 'trust-guard-foreground.mjs');
    const runGuard = (payload: Record<string, unknown>) => {
      const res = spawnSync(process.execPath, [guardScript], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
      });
      assert.equal(res.status, 0);
      return JSON.parse(res.stdout.trim()) as { decision?: string; reason?: string };
    };

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'trusted', turnId: 't1', updatedAt: Date.now() }, 'foreground');
    assert.match(runGuard({ toolName: 'run_terminal_command', toolInput: { command: 'dir' } }).reason ?? '', /self_delegate/);
    assert.equal(runGuard({ toolName: 'write', toolInput: { file_path: path.join(tmpDir, 'src', 'app.ts') } }).decision, 'deny');
    assert.equal(runGuard({ toolName: 'read_file', toolInput: { path: 'package.json' } }).decision, 'deny');
    assert.deepEqual(runGuard({ toolName: 'life__self_delegate' }), {});
    assert.equal(runGuard({ toolName: 'write', toolInput: { file_path: path.join(tmpDir, 'src', 'supervisor.ts') } }).decision, 'deny');
    assert.equal(runGuard({ toolName: 'scheduler_create', toolInput: { interval: '1d', prompt: 'x' } }).decision, 'deny');

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'external', turnId: 't2', updatedAt: Date.now() }, 'foreground');
    assert.equal(runGuard({ toolName: 'run_terminal_command', toolInput: { command: 'dir' } }).decision, 'deny');
    assert.equal(runGuard({ toolName: 'monitor', toolInput: { command: 'tail -f x' } }).decision, 'deny');
    assert.equal(runGuard({ toolName: 'search_replace', toolInput: { file_path: path.join(workspaceDir, 'draft.txt') } }).decision, 'deny');
    assert.deepEqual(runGuard({ toolName: 'life__self_delegate' }), {});
    assert.equal(
      runGuard({ toolName: 'search_replace', toolInput: { file_path: path.join(tmpDir, 'config.json') } }).decision,
      'deny',
    );
    assert.equal(runGuard({ toolName: 'apply_patch', toolInput: {} }).decision, 'deny');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Agy and Grok use delegate host tools without promoting external MCP calls or disabling fixed boundaries', t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-slot-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  for (const engine of ['agy', 'grok']) {
    const slot = engine === 'agy' ? 'delegate-1' : 'delegate-2';
    const opts = { rootDir, slot, trustedExtensionIds: ['desktop'] };
    const config = engine === 'agy'
      ? path.join(ensureAgyBrainBundle({ ...opts, systemPrompt: '', mcpServers: {} }).pluginDir, 'hooks.json')
      : path.join(ensureGrokPluginBundle(opts).pluginDir, 'hooks', 'hooks.json');
    const command = JSON.parse(fs.readFileSync(config, 'utf8')).hooks.PreToolUse[0].hooks[0].command;
    const script = command.match(/^"[^"]+" "(.+)"$/)?.[1];
    assert.ok(script);
    const invoke = (toolName: string, args: Record<string, string> = {}) => {
      const payload = engine === 'agy' ? { toolCall: { name: toolName, args } } : { toolName, toolInput: args };
      const result = spawnSync(process.execPath, [script], { cwd: rootDir, encoding: 'utf8', input: JSON.stringify(payload), windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const state = { actor: slot, trustTier: 'external' as const, turnId: 'turn', updatedAt: Date.now() };
    assert.equal(invoke('run_command').decision, 'deny');
    writeTurnTrustState(rootDir, { ...state, actor: 'foreground' }, slot);
    assert.equal(invoke('run_command').decision, 'deny');
    writeTurnTrustState(rootDir, state, slot);
    assert.deepEqual(invoke(engine === 'agy' ? 'run_command' : 'run_terminal_command'), {});
    assert.deepEqual(invoke('write_file', { Path: 'notes.txt' }), {});
    assert.deepEqual(invoke('system__evo_propose'), {});
    assert.equal(invoke('system__sys_deploy').decision, 'deny');
    assert.equal(invoke('call_mcp_tool', { ServerName: 'desktop', ToolName: 'click' }).decision, 'deny');
    assert.equal(invoke('desktop__write_file', { Path: 'notes.txt' }).decision, 'deny');
    assert.equal(invoke('write_file', { Path: 'src/supervisor.ts' }).decision, 'deny');
    assert.equal(invoke('edit_file', { Path: 'state/identity-anchor.json' }).decision, 'deny');
    assert.equal(invoke('replace_file_content', { TargetFile: 'src/supervisor.ts' }).decision, 'deny');
    assert.equal(invoke('apply_patch').decision, 'deny');
    assert.equal(invoke('schedule').decision, 'deny');
    writeTurnTrustState(rootDir, { ...state, noTools: true }, slot);
    assert.equal(invoke('run_command').decision, 'deny');
    assert.equal(invoke('life__self_delegate').decision, 'deny');
    const invalid = spawnSync(process.execPath, [script], { cwd: rootDir, encoding: 'utf8', input: '{', windowsHide: true });
    assert.equal(invalid.status, 0);
    assert.equal(JSON.parse(invalid.stdout).decision, 'deny');
  }
});

test('buildGrokChildEnv disables subscription-bound tools, injects models.default, and syncSessionSummaryModel updates summary.json', () => {
  const env = buildGrokChildEnv({}, 'grok-4.7-relay');
  assert.equal(env.GROK_MEMORY, '0');
  assert.equal(env.GROK_BACKEND_SEARCH, '0');
  assert.equal(env.GROK_WEB_FETCH, '0');
  assert.equal(env.GROK_IMAGE_EDIT, '0');
  assert.equal(env.GROK_WORKFLOWS, '0');
  assert.equal(env.GROK_TURN_SUMMARY, '0');
  assert.equal(env.GROK_SUBAGENTS, undefined);
  const args = buildGrokAgentArgs({ pluginDir: 'C:\\tmp\\plugin', model: 'grok-4.7-relay', reasoningEffort: 'medium' });
  assert.ok(args.includes('--disable-web-search'));
  // Wider upstream tiers (OpenCode Go menus) pass through to the Grok CLI startup arg.
  assert.equal(normalizeEffort('max'), 'max');
  assert.equal(normalizeEffort('minimal'), 'minimal');
  assert.equal(normalizeEffort('bogus', 'high'), 'high');
  const maxArgs = buildGrokAgentArgs({ pluginDir: 'C:\\tmp\\plugin', model: 'opencode-go--muse-ember-1.1-free', reasoningEffort: 'max' });
  assert.equal(maxArgs[maxArgs.indexOf('--reasoning-effort') + 1], 'max');
  const disIdx = args.indexOf('--disallowed-tools');
  assert.ok(disIdx >= 0 && args[disIdx + 1] === DISALLOWED_BUILTIN_TOOLS);
  for (const name of ['scheduler_create', 'scheduler_list', 'scheduler_delete']) {
    assert.ok(DISALLOWED_BUILTIN_TOOLS.split(',').includes(name));
  }
  const overlay = JSON.parse(String(env.GROK_CONFIG)) as {
    features: Record<string, unknown>;
    compaction?: { pruning?: { enabled?: boolean } };
    models?: Record<string, unknown>;
  };
  assert.equal(overlay.features.image_gen, false);
  assert.equal(overlay.features.video_gen, false);
  assert.equal(overlay.features.backend_tools, false);
  assert.equal(overlay.features.web_fetch, false);
  assert.equal(overlay.features.feedback, false);
  assert.equal(overlay.features.send_feedback_tool, false);
  assert.equal(overlay.features.ask_user_question, false);
  assert.equal(overlay.features.codebase_indexing, false);
  assert.equal(overlay.compaction?.pruning?.enabled, false);
  assert.equal(overlay.models?.default, 'grok-4.7-relay');
  assert.equal(stripCompactionWrapper('<compacted-summary>\n## 近期聊天脉络\n- 测试\n</compacted-summary>'), '## 近期聊天脉络\n- 测试');
  const carried = buildCarryoverPrompt('<summary>旧摘要要点</summary>', '新唤醒');
  assert.ok(carried.includes('近期接续摘要') && carried.includes('旧摘要要点') && carried.endsWith('新唤醒'));
  assert.equal(
    formatAcpRpcError({ code: -32603, message: 'Internal error', data: { message: 'missing field `sequence_number`' } }),
    'Internal error: missing field `sequence_number`',
  );
  assert.equal(
    formatAcpRpcError({ code: -32603, message: 'Internal error' }, 'serialization error'),
    'Internal error: serialization error',
  );

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-grok-home-'));
  try {
    const cwd = 'C:\\demo\\ws';
    const sid = 'sess-123';
    assert.equal(syncSessionSummaryModel(cwd, sid, 'grok-4.7-relay', tmpHome), false);
    const sumPath = path.join(tmpHome, 'sessions', encodeURIComponent(cwd), sid, 'summary.json');
    fs.mkdirSync(path.dirname(sumPath), { recursive: true });
    fs.writeFileSync(sumPath, JSON.stringify({ current_model_id: 'grok-4.7', reasoning_effort: 'medium' }), 'utf8');
    assert.equal(syncSessionSummaryModel(cwd, sid, 'grok-4.7-relay', tmpHome), true);
    assert.equal(syncSessionSummaryModel(cwd, sid, 'grok-4.7-relay', tmpHome), false);
    const updated = JSON.parse(fs.readFileSync(sumPath, 'utf8')) as { current_model_id: string };
    assert.equal(updated.current_model_id, 'grok-4.7-relay');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('syncManagedGrokModelConfig upserts, replaces, removes, and restores fenced provider TOML blocks cleanly', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-grok-toml-'));
  const cfgPath = path.join(tmpHome, 'config.toml');
  const goProvider: LlmProviderConfig = {
    id: 'opencode-go',
    name: 'OpenCode Go',
    preset: 'opencode-go',
    baseUrl: '',
    systemOneUrl: '',
    apiKey: 'oc_sk_dummy_123456',
    apiKeyEnv: '',
  };
  const customProvider: LlmProviderConfig = {
    id: 'my-relay',
    name: 'My Relay',
    preset: 'custom',
    baseUrl: 'https://relay.example/v1/chat/completions',
    systemOneUrl: '',
    apiKey: 'sk-relay-123456',
    apiKeyEnv: '',
  };

  try {
    assert.equal(buildManagedGrokModelKey('opencode-go', 'deepseek-v4.1-flash'), 'opencode-go--deepseek-v4.1-flash');
    assert.equal(resolveActiveGrokModelId({ providerId: '', model: 'grok-4.7' }), 'grok-4.7');
    assert.equal(resolveActiveGrokModelId({ providerId: 'opencode-go', model: 'gemini-4-argon' }), 'opencode-go--gemini-4-argon');

    // No-op removal when config.toml does not exist
    const noop = syncManagedGrokModelConfig(null, tmpHome);
    assert.equal(noop.changed, false);
    assert.equal(fs.existsSync(cfgPath), false);

    // Seed user config with UTF-8 comments and CRLF line endings
    const userOriginal = '[cli]\r\n# 用户自有中文注释\r\nauto_update = true\r\n';
    fs.writeFileSync(cfgPath, userOriginal, 'utf8');

    const s1 = syncManagedGrokModelConfig(
      {
        provider: goProvider,
        modelId: 'deepseek-v4.1-flash',
        meta: { name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, vision: true, efforts: ['minimal', 'low', 'high', 'max'] },
      },
      tmpHome,
    );
    assert.equal(s1.changed, true);
    assert.equal(s1.profileKey, 'opencode-go--deepseek-v4.1-flash');
    const after1 = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(after1.includes('# 用户自有中文注释'));
    assert.ok(after1.includes('\r\n'));
    assert.ok(after1.includes('[model."opencode-go--deepseek-v4.1-flash"]'));
    assert.ok(after1.includes('base_url = "https://opencode.ai/inference/go/openai/v1"'));
    assert.ok(after1.includes('api_backend = "chat_completions"'));
    assert.ok(after1.includes('"x-opencode-session" = "qq-companion-main"'));
    assert.ok(after1.includes('{ id = "high", value = "high", label = "High" }'));
    assert.ok(after1.includes('{ id = "minimal", value = "minimal", label = "Minimal" }'));
    assert.ok(after1.includes('{ id = "max", value = "max", label = "Max" }'));

    // Replace in-place with custom provider (no duplicate managed blocks, no x-opencode-session header)
    const s2 = syncManagedGrokModelConfig(
      { provider: customProvider, modelId: 'custom-chat', meta: { vision: false } },
      tmpHome,
    );
    assert.equal(s2.changed, true);
    const after2 = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(!after2.includes('opencode-go--deepseek-v4.1-flash'));
    assert.ok(after2.includes('[model."my-relay--custom-chat"]'));
    assert.ok(after2.includes('base_url = "https://relay.example/v1"'));
    assert.ok(after2.includes('vision = false'));
    assert.ok(!after2.includes('x-opencode-session'));

    // Restore rolls back s2 -> after1 byte-for-byte
    restoreManagedGrokConfig(s2);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), after1);

    // Boot-style sync (undefined) and transient /models miss (null) preserve the previously
    // declared effort menu for the same profileKey, do not bleed across different models,
    // and are replaced when an explicit meta object is passed.
    syncManagedGrokModelConfig({ provider: goProvider, modelId: 'deepseek-v4.1-flash' }, tmpHome);
    const preserved = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(preserved.includes('{ id = "max", value = "max", label = "Max" }'));
    assert.ok(preserved.includes('{ id = "minimal", value = "minimal", label = "Minimal" }'));

    syncManagedGrokModelConfig({ provider: goProvider, modelId: 'deepseek-v4.1-flash', meta: null }, tmpHome);
    const preservedOnNull = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(preservedOnNull.includes('{ id = "max", value = "max", label = "Max" }'));
    assert.ok(preservedOnNull.includes('{ id = "minimal", value = "minimal", label = "Minimal" }'));

    syncManagedGrokModelConfig({ provider: goProvider, modelId: 'other-model' }, tmpHome);
    const otherModelCfg = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(otherModelCfg.includes('[model."opencode-go--other-model"]'));
    assert.ok(!otherModelCfg.includes('reasoning_efforts'));

    // Restore s1 then verify explicit meta replaces the preserved menu
    syncManagedGrokModelConfig(
      { provider: goProvider, modelId: 'deepseek-v4.1-flash', meta: { efforts: ['minimal', 'max'] } },
      tmpHome,
    );
    syncManagedGrokModelConfig(
      { provider: goProvider, modelId: 'deepseek-v4.1-flash', meta: { efforts: ['low'] } },
      tmpHome,
    );
    const replaced = fs.readFileSync(cfgPath, 'utf8');
    assert.ok(replaced.includes('{ id = "low", value = "low", label = "Low" }'));
    assert.ok(!replaced.includes('id = "max"'));

    // Passing null removes managed block and restores original user content cleanly
    const s3 = syncManagedGrokModelConfig(null, tmpHome);
    assert.equal(s3.changed, true);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), userOriginal);

    // Validation guards
    assert.throws(() => syncManagedGrokModelConfig({ provider: { ...goProvider, apiKey: '' }, modelId: 'x' }, tmpHome));
    assert.throws(() => syncManagedGrokModelConfig({ provider: { ...customProvider, baseUrl: '' }, modelId: 'x' }, tmpHome));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
