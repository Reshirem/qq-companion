import assert from 'node:assert/strict';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { AgyBrain, buildAgyTurnArgs, parseAgyModelsOutput, parseAgyStreamEvent, parseAgyUsageJson } from '../src/runtime/drivers/agy-brain.ts';
import { NativeApiBrain } from '../src/runtime/drivers/native-brain.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { ensureTrustGuardScript, evaluateToolTrust, writeTurnTrustState } from '../src/runtime/trust-gate.ts';

test('TrustTier gate allows whole-machine access in trusted turns, blocks shell/core-writes in external turns, and always protects fixed boundaries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-trust-'));
  const wsDir = path.join(tmpDir, 'state', 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    // 1. Pure function checks
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'trusted', toolName: 'pwsh' }).allowed,
      true,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'trusted', toolName: 'write_file', toolInput: { path: 'src/app.ts' } }).allowed,
      true,
    );
    // Protected boundary files blocked even in trusted tier
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'trusted', toolName: 'write_file', toolInput: { path: 'src/supervisor.ts' } }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'trusted', toolName: 'write_file', toolInput: { path: 'state/identity-anchor.json' } }).allowed,
      false,
    );
    // External tier blocks shell, core file writes, sys_deploy, and trusted-only extensions, but allows evo_propose and scratch workspace writes
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'external', toolName: 'run_terminal_command' }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'external', toolName: 'sys_deploy' }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'external', toolName: 'mcp__system__evo_propose' }).allowed,
      true,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'external', toolName: 'write_file', toolInput: { path: path.join(wsDir, 'note.md') } }).allowed,
      true,
    );
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        trustTier: 'external',
        toolName: 'mcp__ext_desktop__click',
        extraTrustedServerPrefixes: new Set(['ext_desktop']),
      }).allowed,
      false,
    );

    // 2. Real generated PreToolUse hook script execution (zero-restart dynamic flip via turn-trust file)
    const hookScript = ensureTrustGuardScript({
      rootDir: tmpDir,
      slot: 'foreground',
      workspaceDir: wsDir,
      trustedExtensionIds: ['ext_desktop'],
    });
    const runHook = (payload: Record<string, unknown>) => {
      const r = spawnSync(process.execPath, [hookScript], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        windowsHide: true,
      });
      return JSON.parse(r.stdout.trim()) as { decision?: string; reason?: string };
    };

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'trusted', turnId: 't1', updatedAt: Date.now() }, 'foreground');
    assert.deepEqual(runHook({ toolName: 'pwsh', toolInput: { command: 'dir' } }), {});
    assert.equal(runHook({ toolName: 'write_file', toolInput: { file_path: path.join(tmpDir, 'src', 'supervisor.ts') } }).decision, 'deny');

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'external', turnId: 't2', updatedAt: Date.now() }, 'foreground');
    assert.equal(runHook({ toolName: 'pwsh', toolInput: { command: 'dir' } }).decision, 'deny');
    assert.equal(runHook({ toolName: 'mcp__system__sys_deploy' }).decision, 'deny');
    assert.equal(runHook({ toolName: 'mcp__ext_desktop__screenshot' }).decision, 'deny');
    assert.deepEqual(runHook({ toolName: 'mcp__system__evo_propose' }), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgyBrain parses usage/models, streams events, resumes conversationId, and records EvalStore telemetry', async () => {
  const usage = parseAgyUsageJson(
    JSON.stringify({
      data: {
        groups: [
          {
            name: 'Claude / GPT',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 0.18, reset_time: '2026-12-16T18:00:00Z' },
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.62, reset_time: '2026-12-21T00:00:00Z' },
            ],
          },
        ],
      },
    }),
    { model: 'claude-opus-5-5-high', min5hPct: 25, minWeeklyPct: 20, fetchedAt: Date.now() },
  );
  assert.equal(usage.ok, true);
  assert.equal(usage.targetGroup?.below5h, true);
  assert.equal(usage.targetGroup?.belowThreshold, true);

  const models = parseAgyModelsOutput('Fetching available models...\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n');
  assert.equal(models.length, 2);
  assert.equal(models[0].group, '3p');
  assert.equal(models[1].group, 'gemini');

  assert.equal(parseAgyStreamEvent('{"event":"init","conversation_id":"conv-99"}')?.conversationId, 'conv-99');

  // agy model IDs embedding effort (e.g. gemini-4-neon-xhigh) must NOT pass conflicting --effort flag
  const argsEmbedded = buildAgyTurnArgs({ prompt: 'hi', model: 'gemini-4-neon-xhigh', reasoningEffort: 'high' });
  assert.ok(!argsEmbedded.includes('--effort'));
  const argsBare = buildAgyTurnArgs({ prompt: 'hi', model: 'gemini-pro-orchestrator', reasoningEffort: 'high' });
  assert.ok(argsBare.includes('--effort') && argsBare.includes('high'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-agy-brain-'));
  const evalStore = new EvalStore(':memory:');
  const spawnedArgs: string[][] = [];
  try {
    const brain = new AgyBrain({
      rootDir: tmpDir,
      slot: 'test',
      model: 'claude-opus-5-5-high',
      reasoningEffort: 'high',
      systemPrompt: '你是测试角色',
      roleName: '测试角',
      coreBytes: 18,
      roleBytes: 0,
      coreOverBudget: false,
      gitCommit: 'deadbeef',
      evalStore,
      execCommand: async () => ({ code: 0, stdout: 'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n', stderr: '' }),
      spawnProcess: (_cli, args) => {
        spawnedArgs.push(args);
        const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        Object.assign(child, { stdin, stdout, stderr, pid: 12345, kill: () => true });
        setTimeout(() => {
          stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-abc' }) + '\n');
          stdout.write(JSON.stringify({ event: 'step_update', step: { thought: '先思考一下' } }) + '\n');
          stdout.write(JSON.stringify({ event: 'step_update', step: { tool_name: 'sys_introspect', status: 'done', call_id: 'c1' } }) + '\n');
          stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-abc', response: '一切就绪！', usage: { input_tokens: 500, output_tokens: 40 } } }) + '\n');
          stdout.end();
          child.emit('close', 0);
        }, 20);
        return child;
      },
    });

    await brain.start();
    const res1 = await brain.sendPrompt('你好', { trigger: 'webui', trustTier: 'trusted' });
    assert.equal(res1.text, '一切就绪！');
    assert.equal(res1.thinking, '先思考一下');
    assert.equal(brain.getStatus().sessionId, 'conv-abc');
    assert.equal(res1.record?.brainEngine, 'agy');
    assert.equal(res1.record?.gitCommit, 'deadbeef');

    // Second turn must automatically resume --conversation conv-abc
    await brain.sendPrompt('继续', { trigger: 'webui', trustTier: 'trusted' });
    assert.ok(spawnedArgs[1].includes('--conversation'));
    assert.ok(spawnedArgs[1].includes('conv-abc'));
    assert.ok(fs.existsSync(path.join(tmpDir, 'state', 'agy-brain-test', 'GEMINI.md')));
    brain.stop();
  } finally {
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NativeApiBrain runs multi-step OpenAI tool-calling loop with TrustTier enforcement', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-native-brain-'));
  const evalStore = new EvalStore(':memory:');
  const cfg = loadConfig(tmpDir);
  cfg.llmProviders.providers = [
    {
      id: 'mock',
      name: 'Mock Provider',
      preset: 'custom',
      baseUrl: 'http://127.0.0.1:9999/v1',
      systemOneUrl: '',
      apiKey: 'sk-test-secret-key-1234567890',
      apiKeyEnv: '',
    },
  ];
  let step = 0;
  try {
    const brain = new NativeApiBrain({
      rootDir: tmpDir,
      slot: 'native-test',
      getProvider: (id) => cfg.llmProviders.providers.find((p) => p.id === id),
      providerId: 'mock',
      model: 'mock-gpt',
      reasoningEffort: 'low',
      systemPrompt: '你是原生大脑测试角色',
      roleName: '测试角',
      coreBytes: 30,
      roleBytes: 0,
      coreOverBudget: false,
      evalStore,
      fetchImpl: (async () => {
        step += 1;
        if (step === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: {
                          name: 'file_write',
                          arguments: JSON.stringify({ path: 'hello.txt', content: 'from native brain' }),
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '已写完 hello.txt' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    await brain.start();
    const res = await brain.sendPrompt('写个文件', { trigger: 'webui', trustTier: 'trusted' });
    assert.equal(res.text, '已写完 hello.txt');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'hello.txt'), 'utf8'), 'from native brain');
    assert.equal(res.record?.brainEngine, 'native');
    assert.equal(res.record?.toolCallCount, 1);
    brain.stop();
  } finally {
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
