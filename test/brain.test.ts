import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAssistantMessageEventStream, validateToolArguments, type AssistantMessage, type SystemMessage, type Tool, type ToolCall, type ToolResultMessage } from '@earendil-works/pi-ai';
import { buildSystemPrompt, loadConfig } from '../src/config.ts';
import type { SystemPromptBundle } from '../src/runtime/brain.ts';
import { BrainManager, HotReloadCoordinator, mergeHotReloadTarget } from '../src/runtime/brain-manager.ts';
import { AgyBrain, buildAgyTurnArgs, parseAgyModelsOutput, parseAgyStreamEvent, parseAgyUsageJson } from '../src/runtime/drivers/agy-brain.ts';
import {
  makeOpenAiOptionalPropsNullable,
  NativeApiBrain,
  patchOpenAiPayloadToolSchemas,
  pruneOldImages,
  resolvePiModelAndStream,
  stripNullOptionalArgs,
} from '../src/runtime/drivers/native-brain.ts';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { ensureTrustGuardScript, evaluateToolTrust, writeTurnTrustState } from '../src/runtime/trust-gate.ts';

test('Foreground delegates host tools while trusted solo keeps access and all slots protect fixed boundaries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-trust-'));
  const wsDir = path.join(tmpDir, 'state', 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  try {
    // 1. Pure function checks
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, slot: 'life-solo', trustTier: 'trusted', toolName: 'pwsh' }).allowed,
      true,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, slot: 'life-solo', trustTier: 'trusted', toolName: 'write_file', toolInput: { path: 'src/app.ts' } }).allowed,
      true,
    );
    // Protected boundary files blocked even in trusted tier
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, slot: 'life-solo', trustTier: 'trusted', toolName: 'write_file', toolInput: { path: 'src/supervisor.ts' } }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, slot: 'life-solo', trustTier: 'trusted', toolName: 'write_file', toolInput: { path: 'state/identity-anchor.json' } }).allowed,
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
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, trustTier: 'external', toolName: 'mcp__life__self_delegate' }).allowed,
      true,
    );
    assert.equal(
      evaluateToolTrust({ rootDir: tmpDir, workspaceDir: wsDir, slot: 'life-solo', trustTier: 'external', toolName: 'write_file', toolInput: { path: path.join(wsDir, 'note.md') } }).allowed,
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

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'trusted', turnId: 'compact', noTools: true, updatedAt: Date.now() });
    assert.equal(runHook({ toolName: 'mcp__qq__qq_send_message' }).decision, 'deny');
    assert.equal(runHook({ toolCall: { name: 'run_terminal_command', args: {} } }).decision, 'deny');

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'trusted', turnId: 't1', updatedAt: Date.now() }, 'foreground');
    assert.match(runHook({ toolName: 'pwsh', toolInput: { command: 'dir' } }).reason ?? '', /self_delegate/);
    assert.equal(runHook({ toolName: 'write_file', toolInput: { file_path: path.join(tmpDir, 'src', 'supervisor.ts') } }).decision, 'deny');

    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'external', turnId: 't2', updatedAt: Date.now() }, 'foreground');
    assert.equal(runHook({ toolName: 'pwsh', toolInput: { command: 'dir' } }).decision, 'deny');
    assert.equal(runHook({ toolName: 'mcp__system__sys_deploy' }).decision, 'deny');
    assert.equal(runHook({ toolName: 'mcp__ext_desktop__screenshot' }).decision, 'deny');
    assert.deepEqual(runHook({ toolName: 'mcp__system__evo_propose' }), {});

    // 3. Grok <serverId>__<tool> naming (real ACP wire format) + sibling prefix non-collision
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        trustTier: 'external',
        toolName: 'ext_desktop__click',
        extraTrustedServerPrefixes: new Set(['ext_desktop']),
      }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        trustTier: 'external',
        toolName: 'ext_desktop_viewer__view',
        extraTrustedServerPrefixes: new Set(['ext_desktop']),
      }).allowed,
      true,
    );
    assert.equal(runHook({ toolName: 'ext_desktop__click' }).decision, 'deny');
    assert.equal(runHook({ toolName: 'system__sys_deploy' }).decision, 'deny');
    assert.deepEqual(runHook({ toolName: 'ext_desktop_viewer__view' }), {});
    assert.deepEqual(runHook({ toolName: 'system__evo_propose' }), {});

    // 4. Antigravity CLI PreToolUse payload ({ toolCall: { name, args }, cwd }) + lazy MCP proxy + host agent tools
    const agyHomeCwd = path.join(tmpDir, 'state', 'agy-brain-foreground');
    fs.mkdirSync(agyHomeCwd, { recursive: true });

    // 4a. External tier blocks Antigravity run_command, run_workflow, subagents, schedule, and lazy MCP trusted servers/tools
    assert.equal(
      runHook({ toolCall: { name: 'run_command', args: { CommandLine: 'whoami' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'run_workflow', args: { Script: 'print(1)' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'hi' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'define_subagent', args: { Name: 'x', EnableWriteTools: true } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'manage_task', args: { Action: 'send_input', TaskId: '1', Input: 'rm' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'swarm', args: { action: 'add', name: 'w' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'schedule', args: { DurationSeconds: 10, Prompt: 'ping' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    // call_mcp_tool targeting trusted system tool or plugin-namespaced trusted extension server
    assert.equal(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-companion_system', ToolName: 'sys_deploy', Arguments: {} } },
        cwd: agyHomeCwd,
      }).decision,
      'deny',
    );
    assert.equal(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-companion_ext_desktop', ToolName: 'click', Arguments: {} } },
        cwd: agyHomeCwd,
      }).decision,
      'deny',
    );
    assert.equal(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'ext_desktop', ToolName: 'click', Arguments: {} } },
        cwd: agyHomeCwd,
      }).decision,
      'deny',
    );
    // Fail-closed when call_mcp_tool omits ServerName or ToolName in external tier
    assert.equal(
      runHook({ toolCall: { name: 'call_mcp_tool', args: { ServerName: '', ToolName: 'click' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-companion_memory', ToolName: '' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    // read_resource / list_resources targeting trusted extension server blocked; sibling untrusted allowed
    assert.equal(
      runHook({ toolCall: { name: 'read_resource', args: { ServerName: 'qq-companion_ext_desktop', Uri: 'screen://0' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'list_resources', args: { ServerName: 'qq-companion_ext_desktop' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.deepEqual(
      runHook({ toolCall: { name: 'list_resources', args: { ServerName: 'qq-companion_ext_desktop_viewer' } }, cwd: agyHomeCwd }),
      {},
    );
    // Allowed external call_mcp_tool: evo_propose and trust="all" sibling extension
    assert.deepEqual(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-companion_system', ToolName: 'evo_propose', Arguments: { title: 'idea' } } },
        cwd: agyHomeCwd,
      }),
      {},
    );
    assert.deepEqual(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-companion_ext_desktop_viewer', ToolName: 'view', Arguments: {} } },
        cwd: agyHomeCwd,
      }),
      {},
    );
    assert.equal(
      runHook({ toolCall: { name: 'write_file', args: { Path: '../workspace/draft.md' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'write_file', args: { Path: '../../src/app.ts' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );

    // Trusted foreground retains its MCP trust tier and delegates host actions.
    writeTurnTrustState(tmpDir, { actor: 'foreground', trustTier: 'trusted', turnId: 't3', updatedAt: Date.now() }, 'foreground');
    assert.equal(
      runHook({ toolCall: { name: 'run_workflow', args: { Script: 'print(1)' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.deepEqual(
      runHook({
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'qq-companion_ext_desktop', ToolName: 'click', Arguments: {} } },
        cwd: agyHomeCwd,
      }),
      {},
    );
    assert.equal(
      runHook({ toolCall: { name: 'write_file', args: { Path: '../../src/supervisor.ts' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'edit_file', args: { Path: '../identity-anchor.json' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );
    assert.equal(
      runHook({ toolCall: { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'ping' } }, cwd: agyHomeCwd }).decision,
      'deny',
    );

    // Pure function parity checks for call_mcp_tool / run_workflow / relative cwd boundary
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        cwd: agyHomeCwd,
        trustTier: 'trusted',
        toolName: 'edit_file',
        toolInput: { Path: '../../src/supervisor.ts' },
      }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        trustTier: 'external',
        toolName: 'call_mcp_tool',
        toolInput: { ServerName: 'qq-companion_ext_desktop', ToolName: 'click' },
        extraTrustedServerPrefixes: new Set(['ext_desktop']),
      }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        trustTier: 'external',
        toolName: 'call_mcp_tool',
        toolInput: { ServerName: 'qq-companion_system', ToolName: 'sys_rollback' },
      }).allowed,
      false,
    );
    assert.equal(
      evaluateToolTrust({
        rootDir: tmpDir,
        workspaceDir: wsDir,
        trustTier: 'external',
        toolName: 'run_workflow',
      }).allowed,
      false,
    );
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
    assert.equal(JSON.parse(spawnedArgs[0][1].split('\n')[0]).event, 'webui.message');
    assert.ok(spawnedArgs[0][1].endsWith('\n你好'));
    const qq = '{"event":"qq.message","scope":"group:12345","trust":"external","history":"unavailable"}';
    await brain.sendPrompt(qq, { trigger: 'qq-p1', trustTier: 'external', sourceScope: 'group:12345' });
    assert.equal(spawnedArgs[2][1], qq);
    assert.ok(spawnedArgs[1].includes('--conversation'));
    assert.ok(spawnedArgs[1].includes('conv-abc'));
    assert.ok(fs.existsSync(path.join(tmpDir, 'state', 'agy-brain-test', 'GEMINI.md')));
    brain.stop();
  } finally {
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgyBrain merges real step_index tool updates, extracts tool_info parameters/errors, and streams text_delta', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-agy-stream-'));
  const evalStore = new EvalStore(':memory:');
  const streamedTexts: string[] = [];
  const streamedThoughts: string[] = [];
  const toolEvents: Array<{ kind: 'call' | 'update'; id: string; status: string }> = [];
  try {
    const brain = new AgyBrain({
      rootDir: tmpDir,
      slot: 'stream-test',
      model: 'gemini-4-neon-xhigh',
      reasoningEffort: 'xhigh',
      systemPrompt: '你是流式协议测试角色',
      roleName: '测试角',
      coreBytes: 24,
      roleBytes: 0,
      coreOverBudget: false,
      gitCommit: '52d9b13',
      evalStore,
      execCommand: async () => ({ code: 0, stdout: 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n', stderr: '' }),
      spawnProcess: () => {
        const child = new EventEmitter() as unknown as ChildProcessWithoutNullStreams;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        Object.assign(child, { stdin, stdout, stderr, pid: 23456, kill: () => true });
        setTimeout(() => {
          const lines = [
            { event: 'init', conversation_id: 'conv-real-1', init: { model: 'gemini-4-neon-xhigh' } },
            { event: 'step_update', step_update: { conversation_id: 'conv-real-1', step_index: 0, state: 'DONE', step_type: 'user_input' } },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-real-1',
                step_index: 2,
                state: 'ACTIVE',
                step_type: 'tool',
                tool_name: 'read_file',
                tool_info: { name: 'read_file', parameters: { Path: 'package.json', StartLine: 1, EndLine: 5 } },
              },
            },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-real-1',
                step_index: 2,
                state: 'DONE',
                step_type: 'tool',
                tool_name: 'read_file',
                duration_seconds: 0.25,
                tool_info: { name: 'read_file', parameters: { Path: 'package.json', StartLine: 1, EndLine: 5 }, output: '5 lines' },
              },
            },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-real-1',
                step_index: 3,
                state: 'ACTIVE',
                step_type: 'tool',
                tool_name: 'read_file',
                tool_info: { name: 'read_file', parameters: { Path: 'missing.txt' } },
              },
            },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-real-1',
                step_index: 3,
                state: 'ERROR',
                step_type: 'tool',
                tool_name: 'read_file',
                duration_seconds: 0.1,
                tool_info: {
                  name: 'read_file',
                  parameters: { Path: 'missing.txt' },
                  error: { type: 'TOOL_ERROR', message: 'file does not exist' },
                },
              },
            },
            { event: 'step_update', step_update: { conversation_id: 'conv-real-1', step_index: 4, state: 'ACTIVE', step_type: 'agent_response', thought_delta: '核对一下结果', text_delta: '已完成' } },
            { event: 'step_update', step_update: { conversation_id: 'conv-real-1', step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: '排查\n' } },
            {
              event: 'result',
              result: {
                conversation_id: 'conv-real-1',
                status: 'SUCCESS',
                response: '已完成排查\n',
                usage: { input_tokens: 1200, output_tokens: 40, cache_read_tokens: 600, thinking_tokens: 15 },
              },
            },
          ];
          for (const item of lines) stdout.write(JSON.stringify(item) + '\n');
          stdout.end();
          child.emit('close', 0);
        }, 15);
        return child;
      },
    });

    brain.on('text_delta', (ev: { text: string }) => streamedTexts.push(ev.text));
    brain.on('thought_delta', (ev: { text: string }) => streamedThoughts.push(ev.text));
    brain.on('tool_call', (ev: { tool: { id: string; status: string } }) => toolEvents.push({ kind: 'call', id: ev.tool.id, status: ev.tool.status }));
    brain.on('tool_update', (ev: { tool: { id: string; status: string } }) => toolEvents.push({ kind: 'update', id: ev.tool.id, status: ev.tool.status }));

    await brain.start();
    const res = await brain.sendPrompt('排查测试', { trigger: 'evolution', trustTier: 'trusted' });

    assert.deepEqual(streamedTexts, ['已完成', '排查\n']);
    assert.deepEqual(streamedThoughts, ['核对一下结果']);
    assert.equal(res.text, '已完成排查');
    assert.equal(res.thinking, '核对一下结果');
    assert.equal(res.record?.toolCallCount, 2);
    assert.equal(res.record?.toolFailCount, 1);
    assert.equal(res.record?.toolCalls.length, 2);
    assert.equal(res.record?.toolCalls.some((t) => t.status === 'running'), false);
    assert.equal(res.record?.toolCalls[0]?.id, 'step-2-read_file');
    assert.equal(res.record?.toolCalls[0]?.status, 'done');
    assert.ok(res.record?.toolCalls[0]?.inputPreview?.includes('package.json'));
    assert.equal(res.record?.toolCalls[1]?.id, 'step-3-read_file');
    assert.equal(res.record?.toolCalls[1]?.status, 'failed');
    assert.ok(res.record?.toolCalls[1]?.inputPreview?.includes('missing.txt'));
    assert.equal(res.record?.toolCalls[1]?.error, 'TOOL_ERROR: file does not exist');
    assert.ok(res.record?.flags.includes('tool_failed'));
    assert.deepEqual(toolEvents, [
      { kind: 'call', id: 'step-2-read_file', status: 'running' },
      { kind: 'update', id: 'step-2-read_file', status: 'done' },
      { kind: 'call', id: 'step-3-read_file', status: 'running' },
      { kind: 'update', id: 'step-3-read_file', status: 'failed' },
    ]);
    brain.stop();
  } finally {
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NativeApiBrain (Pi engine) streams thinking/text, filters tools by TrustTier, passes MCP multimodal images, and prunes stale images', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-native-brain-'));
  const evalStore = new EvalStore(':memory:');
  const cfg = loadConfig(tmpDir);
  cfg.llmProviders.providers = [
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      preset: 'opencode-go',
      wireApi: 'openai-completions',
      baseUrl: '',
      systemOneUrl: '',
      apiKey: 'oc-test-secret-1234567890',
      apiKeyEnv: '',
    },
    {
      id: 'mock',
      name: 'Mock Provider',
      preset: 'custom',
      wireApi: 'openai-responses',
      baseUrl: 'http://127.0.0.1:9999/v1/responses',
      systemOneUrl: '',
      apiKey: 'sk-test-secret-key-1234567890',
      apiKeyEnv: '',
    },
  ];

  // 1. Verify resolvePiModelAndStream resolves OpenCode catalog native protocols and custom wireApi cleanly
  const ocResolved = resolvePiModelAndStream(cfg.llmProviders.providers[0]!, 'claude-haiku-5-5', 'medium');
  assert.equal(ocResolved.model.api, 'anthropic-messages');
  const customResolved = resolvePiModelAndStream(cfg.llmProviders.providers[1]!, 'mock-gpt', 'low');
  assert.equal(customResolved.model.api, 'openai-responses');
  assert.equal(customResolved.model.baseUrl, 'http://127.0.0.1:9999/v1');

  // 2. Write a tiny real stdio MCP server returning a multimodal image block
  const mcpScript = path.join(tmpDir, 'mock-img-mcp.mjs');
  fs.writeFileSync(
    mcpScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock-img', version: '0.1.0' } } }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'fetch_pic', description: 'return test image', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (req.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'image ready' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }] } }) + '\\n');
  }
});
`,
    'utf8',
  );

  const seenToolLists: string[][] = [];
  let sawImageInToolResult = false;
  let step = 0;

  const makeAssistant = (
    modelId: string,
    content: AssistantMessage['content'],
    stopReason: AssistantMessage['stopReason'],
    inputTokens: number,
    cacheRead: number,
  ): AssistantMessage => ({
    role: 'assistant',
    content,
    api: 'openai-responses',
    provider: 'mock',
    model: modelId,
    usage: {
      input: inputTokens,
      output: 20,
      cacheRead,
      cacheWrite: 0,
      reasoning: 10,
      totalTokens: inputTokens + cacheRead + 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
    },
    stopReason,
    timestamp: Date.now(),
  });

  try {
    const makeBrain = (slot: string, noTools = false) => new NativeApiBrain({
      rootDir: tmpDir,
      slot, noTools,
      trustedExtensionIds: slot === 'delegate-42' ? ['pic'] : [],
      getProvider: (id) => cfg.llmProviders.providers.find((p) => p.id === id),
      providerId: 'mock',
      model: 'mock-gpt',
      reasoningEffort: 'low',
      systemPrompt: '你是原生大脑测试角色',
      roleName: '测试角',
      coreBytes: 30,
      roleBytes: 0,
      coreOverBudget: false,
      mcpServers: {
        pic: { command: process.execPath, args: [mcpScript], env: {} },
      },
      evalStore,
      streamFn: (model, context) => {
        step += 1;
        const sysMsg = context.messages.find((m): m is SystemMessage => m.role === 'system');
        seenToolLists.push((sysMsg?.toolsAdded ?? []).map((t) => t.name));

        const toolResults = context.messages.filter((m): m is ToolResultMessage => m.role === 'toolResult');
        if (toolResults.some((tr) => tr.content.some((b) => b.type === 'image' && b.data === 'iVBORw0KGgo='))) {
          sawImageInToolResult = true;
        }

        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          if (step === 1) {
            const msg = makeAssistant(
              model.id,
              [
                { type: 'thinking', thinking: '先写入文件' },
                { type: 'toolCall', id: 'call_1', name: 'file_write', arguments: { path: 'hello.txt', content: 'from pi native brain' } },
              ],
              'toolUse',
              100,
              50,
            );
            stream.push({ type: 'start', partial: msg });
            stream.push({ type: 'thinking_delta', contentIndex: 0, delta: '先写入文件', partial: msg });
            stream.push({ type: 'done', reason: 'toolUse', message: msg });
            return;
          }
          if (step === 2) {
            const msg = makeAssistant(model.id, [{ type: 'text', text: '已写完 hello.txt' }], 'stop', 180, 120);
            stream.push({ type: 'start', partial: msg });
            stream.push({ type: 'text_delta', contentIndex: 0, delta: '已写完 ', partial: msg });
            stream.push({ type: 'text_delta', contentIndex: 0, delta: 'hello.txt', partial: msg });
            stream.push({ type: 'done', reason: 'stop', message: msg });
            return;
          }
          if (step === 3) {
            // External turn: call MCP image tool
            const msg = makeAssistant(
              model.id,
              [{ type: 'toolCall', id: 'call_img', name: 'fetch_pic', arguments: {} }],
              'toolUse',
              220,
              100,
            );
            stream.push({ type: 'start', partial: msg });
            stream.push({ type: 'done', reason: 'toolUse', message: msg });
            return;
          }
          const msg = makeAssistant(model.id, [{ type: 'text', text: '看清图片了' }], 'stop', 300, 150);
          stream.push({ type: 'start', partial: msg });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: '看清图片了', partial: msg });
          stream.push({ type: 'done', reason: 'stop', message: msg });
        });
        return stream;
      },
    });

    const brain = makeBrain('life-solo');
    const streamedText: string[] = [];
    const streamedThinking: string[] = [];
    brain.on('text_delta', (e: { text: string }) => streamedText.push(e.text));
    brain.on('thought_delta', (e: { text: string }) => streamedThinking.push(e.text));

    await brain.start();
    // Turn 1: trusted -> sees host tools + MCP tools
    const res1 = await brain.sendPrompt('写个文件', { trigger: 'webui', trustTier: 'trusted' });
    assert.equal(res1.text, '已写完 hello.txt');
    assert.equal(res1.thinking, '先写入文件');
    assert.deepEqual(streamedThinking, ['先写入文件']);
    assert.deepEqual(streamedText, ['已写完 ', 'hello.txt']);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'hello.txt'), 'utf8'), 'from pi native brain');
    assert.equal(res1.record?.brainEngine, 'native');
    assert.equal(res1.record?.toolCallCount, 1);
    assert.ok(seenToolLists[0]?.includes('shell_pwsh'));
    assert.ok(seenToolLists[0]?.includes('file_write'));
    assert.ok(seenToolLists[0]?.includes('fetch_pic'));
    // Last step context tokens = input (180) + cacheRead (120) = 300
    assert.equal(brain.getStatus().context.tokens, 300);

    // Turn 2: external -> host tools are physically omitted, MCP image passes through natively
    const res2 = await brain.sendPrompt('帮我看看图', { trigger: 'qq-p1', trustTier: 'external' });
    assert.equal(res2.text, '看清图片了');
    assert.equal(seenToolLists[2]?.includes('shell_pwsh'), false);
    assert.equal(seenToolLists[2]?.includes('file_write'), false);
    assert.equal(seenToolLists[2]?.includes('file_read'), false);
    assert.ok(seenToolLists[2]?.includes('fetch_pic'));
    assert.equal(sawImageInToolResult, true);

    // Verify stale image pruning helper
    const pruned = pruneOldImages(
      [
        { role: 'user', content: [{ type: 'text', text: 't1' }, { type: 'image', data: 'AAA', mimeType: 'image/png' }], timestamp: 1 },
        { role: 'user', content: 't2', timestamp: 2 },
        { role: 'user', content: [{ type: 'text', text: 't3' }, { type: 'image', data: 'BBB', mimeType: 'image/png' }], timestamp: 3 },
      ],
      2,
    );
    assert.equal(
      Array.isArray(pruned[0]?.content) && pruned[0].content.some((b) => b.type === 'image'),
      false,
    );
    assert.equal(
      Array.isArray(pruned[2]?.content) && pruned[2].content.some((b) => b.type === 'image'),
      true,
    );

    brain.stop();

    for (const [slot, tier, noTools] of [
      ['foreground', 'trusted', false], ['foreground', 'external', false],
      ['delegate-42', 'external', false], ['delegate-42', 'trusted', true],
    ] as const) {
      const next = makeBrain(slot, noTools);
      fs.rmSync(path.join(tmpDir, 'hello.txt'), { force: true });
      try {
        step = 0;
        seenToolLists.length = 0;
        await next.start();
        await next.sendPrompt('写个文件', { trigger: slot === 'foreground' ? 'webui' : 'delegate', trustTier: tier });
        const canOperate = slot === 'delegate-42' && !noTools;
        assert.equal(fs.existsSync(path.join(tmpDir, 'hello.txt')), canOperate, slot + '/' + tier);
        for (const name of ['shell_pwsh', 'file_read', 'file_write', 'file_edit']) {
          assert.equal(seenToolLists[0]?.includes(name), canOperate, name + ' in ' + slot + '/' + tier);
        }
        assert.equal(seenToolLists[0]?.includes('fetch_pic'), slot === 'foreground');
      } finally {
        next.stop();
      }
    }
  } finally {
    evalStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BrainManager.reloadTools atomically applies nextPrompt in one pass and HotReloadCoordinator coalesces busy/starting/concurrent reloads without duplicate listeners', async () => {
  // 1. Target precedence merge: all > extensions > prompt
  assert.equal(mergeHotReloadTarget(null, 'prompt'), 'prompt');
  assert.equal(mergeHotReloadTarget('prompt', 'extensions'), 'extensions');
  assert.equal(mergeHotReloadTarget('extensions', 'prompt'), 'extensions');
  assert.equal(mergeHotReloadTarget('extensions', 'all'), 'all');
  assert.equal(mergeHotReloadTarget('all', 'prompt'), 'all');
  assert.equal(mergeHotReloadTarget('all', 'extensions'), 'all');

  // 2. Real BrainManager.reloadTools(nextPrompt) on native driver updates roleHash & refreshes MCP snapshot in a single stop+start
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-reload-atomic-'));
  try {
    const cfg = loadConfig(tmpDir);
    cfg.brain.foreground = { engine: 'native', providerId: 'mock', model: 'mock-m', reasoningEffort: 'low' };
    cfg.llmProviders.providers = [{ id:'mock', name:'Mock', preset:'custom', baseUrl:'https://example.test',
      systemOneUrl:'', apiKey:'', apiKeyEnv:'' }];
    let mcpSnapshotCalls = 0;
    const initialPrompt: SystemPromptBundle = {
      systemPrompt: 'prompt v1',
      roleName: '小测',
      coreBytes: 9,
      roleBytes: 0,
      coreOverBudget: false,
    };
    const mgr = new BrainManager({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getMcpSnapshot: () => {
        mcpSnapshotCalls += 1;
        return { mcpServers: {}, skills: [], trustedExtensionIds: [] };
      },
      initialPrompt,
      gitCommit: 'abc1234',
    });
    const hashV1 = mgr.getStatus().roleHash;
    assert.equal(mcpSnapshotCalls, 1);

    const statusV2 = await mgr.reloadTools({
      systemPrompt: 'prompt v2 with extension skill',
      roleName: '小测',
      coreBytes: 30,
      roleBytes: 0,
      coreOverBudget: false,
    });
    assert.equal(mcpSnapshotCalls, 2);
    assert.notEqual(statusV2.roleHash, hashV1);
    assert.equal(statusV2.state, 'ready');
    mgr.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. HotReloadCoordinator coalescing, single-restart, dedup listeners, starting->ready, and mid-apply re-request
  class FakeReloadRuntime extends EventEmitter {
    state = 'ready';
    ops: Array<{ kind: 'prompt' | 'tools'; promptText: string }> = [];
    holdToolsResolve: (() => void) | null = null;
    holdNextTools = false;

    getStatus() {
      return { state: this.state };
    }

    async reloadSystemPrompt(next: SystemPromptBundle) {
      this.ops.push({ kind: 'prompt', promptText: next.systemPrompt });
    }

    async reloadTools(nextPrompt?: SystemPromptBundle) {
      this.ops.push({ kind: 'tools', promptText: nextPrompt?.systemPrompt ?? '' });
      if (this.holdNextTools) {
        this.holdNextTools = false;
        await new Promise<void>((resolve) => {
          this.holdToolsResolve = resolve;
        });
      }
    }
  }

  const fakeRt = new FakeReloadRuntime();
  let promptVersion = 1;
  const prepared: string[] = [];
  const coord = new HotReloadCoordinator({
    runtime: fakeRt,
    prepare: (t) => { prepared.push(t); },
    getPromptInfo: () => ({
      systemPrompt: `prompt-v${promptVersion}`,
      roleName: '小测',
      coreBytes: 10,
      roleBytes: 0,
      coreOverBudget: false,
    }),
  });

  // 3a. Ready state 'extensions' calls reloadTools ONCE (NOT reloadSystemPrompt + reloadTools)
  await coord.request('extensions');
  assert.deepEqual(fakeRt.ops, [{ kind: 'tools', promptText: 'prompt-v1' }]);

  // 3b. Busy state: prompt -> extensions -> prompt coalesces to a single 'extensions' with ONE listener pair (never downgraded or duplicated)
  fakeRt.ops = [];
  fakeRt.state = 'busy';
  promptVersion = 2;
  await coord.request('prompt');
  await coord.request('extensions');
  await coord.request('prompt');
  assert.equal(fakeRt.listenerCount('turn_end'), 1);
  assert.equal(fakeRt.listenerCount('status'), 1);
  assert.equal(fakeRt.ops.length, 0);

  fakeRt.state = 'ready';
  fakeRt.emit('turn_end');
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(fakeRt.ops, [{ kind: 'tools', promptText: 'prompt-v2' }]);
  assert.equal(fakeRt.listenerCount('turn_end'), 0);
  assert.equal(fakeRt.listenerCount('status'), 0);

  // 3c. Starting state flushes when status transitions to 'ready' (even without turn_end)
  fakeRt.ops = [];
  fakeRt.state = 'starting';
  promptVersion = 3;
  await coord.request('prompt');
  assert.equal(fakeRt.ops.length, 0);
  fakeRt.state = 'ready';
  fakeRt.emit('status', { state: 'ready' });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(fakeRt.ops, [{ kind: 'prompt', promptText: 'prompt-v3' }]);

  // 3d. Re-request arriving mid-apply coalesces into one clean follow-up pass after first completes
  fakeRt.ops = [];
  fakeRt.holdNextTools = true;
  promptVersion = 4;
  const firstP = coord.request('extensions');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fakeRt.ops.length, 1);
  promptVersion = 5;
  await coord.request('all');
  assert.equal(fakeRt.ops.length, 1);
  fakeRt.holdToolsResolve?.();
  await firstP;
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(fakeRt.ops, [
    { kind: 'tools', promptText: 'prompt-v4' },
    { kind: 'tools', promptText: 'prompt-v5' },
  ]);
  assert.ok(prepared.includes('all'));
  coord.dispose();
});

test('Native QQ prefetch stays in a tool result, ends after send, isolates private turns and recovers after failure', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-prefetch-'));
  const server = path.join(rootDir, 'qq.mjs');
  fs.writeFileSync(server, `
    import readline from 'node:readline';
    const tools = ['qq_get_conversation_history','qq_send_message','qq_send_image','evo_propose','self_delegate','self_draw','self_delegate_list'].map(name => ({
      name, description: name, inputSchema: { type:'object',properties: {id:{type:'number'},waitSec:{type:'number'},key:{type:'string'},messages:{type:'string'},continueTurn:{type:'boolean'}} }
    }));
    for await (const line of readline.createInterface({input:process.stdin})) {
      if (!line.trim()) continue;
      const {id,method,params} = JSON.parse(line);
      if (id == null) continue;
      const result = method === 'tools/list' ? { tools } : method === 'tools/call'
        ? { isError: params.arguments.messages === 'bad', content: [{type:'text',text:['self_delegate','self_draw'].includes(params.name)
          ? JSON.stringify({id:17,replyTarget:params.arguments.key,acknowledged:params.arguments.messages !== 'unackedDraw',
              status:params.arguments.messages === 'reuseDraw' ? 'completed' : 'running',reused:params.arguments.messages === 'reuseDraw'})
          : params.name === 'self_delegate_list' ? JSON.stringify({items:[{id:17,status:'completed',review:{failedTools:['qq_send_image']}}]}) : 'receipt'}] }
        : {protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'mock-qq',version:'1'}};
      console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
    }
  `);
  const store = new EvalStore(':memory:');
  const inputs: string[] = [];
  let action = 'private';
  let holdReview: Promise<void> | undefined;
  let steps: string[] = [];
  const toolSets: string[][] = [];
  const scope = 'group:12345';
  const bundle = buildSystemPrompt(rootDir, { ...loadConfig(rootDir), activeRole: '' },
    { corePromptRootDir: path.resolve(import.meta.dirname, '..') });
  assert.ok(bundle.coreBytes > 0 && !bundle.coreOverBudget);
  const options: ConstructorParameters<typeof NativeApiBrain>[0] = {
    rootDir, slot: 'foreground', providerId: 'mock', model: 'm', reasoningEffort: 'none',
    roleName: '测试', systemPrompt: bundle.prompt, coreBytes: bundle.coreBytes, roleBytes: 0, coreOverBudget: false,
    getProvider: () => ({ id: 'mock', name: 'test', preset: 'custom', wireApi: 'openai-responses',
      baseUrl:'http://127.0.0.1:9999/v1', systemOneUrl:'', apiKey:'test-only-key', apiKeyEnv:'' }),
    evalStore: store, mcpServers: { qq: { command: process.execPath, args: [server], env: {} } },
    streamFn: (model, context) => {
      inputs.push(JSON.stringify(context.messages));
      const available = new Set<string>();
      for (const m of context.messages) {
        if (m.role !== 'system') continue;
        for (const tool of m.toolsRemoved ?? []) available.delete(tool.name);
        for (const tool of m.toolsAdded ?? []) available.add(tool.name);
      }
      toolSets.push([...available]);
      const stream = createAssistantMessageEventStream();
      const tools: Record<string,string> = {
        send:'qq_send_message', bad:'qq_send_message', continue:'qq_send_message', report:'qq_send_message',
        image:'qq_send_image', fail1:'qq_send_image', fail2:'qq_send_image',
        propose:'evo_propose', badProposal:'evo_propose', delegate:'self_delegate', draw:'self_draw',
        continueDraw:'self_draw', reuseDraw:'self_draw', unackedDraw:'self_draw', failDraw:'self_draw', mixedDraw:'self_draw',
        shellError:'shell_pwsh', shellOk:'shell_pwsh',
        list:'self_delegate_list', pull:'self_delegate_list',
      };
      const send = tools[action];
      const content: AssistantMessage['content'] = send
        ? [{type:'toolCall', id:'call_'+inputs.length, name:send, arguments:send === 'shell_pwsh' ? {
            command: action === 'shellError' ? 'Write-Output "anonymous-probe"; exit 7' : 'Write-Output "recovered"',
          } : {
            ...(action === 'pull' ? {id:17,waitSec:60} : {}), key:scope, continueTurn:action==='continue' || action==='continueDraw',
            messages:action.startsWith('fail') || action === 'badProposal' ? 'bad' : action,
          }}]
        : [{type:'text',text:action}];
      if (action === 'mixedDraw') {
        content.push({type:'toolCall', id:'list_'+inputs.length, name:'self_delegate_list', arguments:{}});
      }
      const message: AssistantMessage = {
        role:'assistant', content, api:model.api, model:model.id, provider:model.provider,
        timestamp:Date.now(), stopReason: send ? 'toolUse' : 'stop',
        usage:{input:available.has('qq_send_message') ? 80 : 30,cacheRead:20,cacheWrite:0,output:4,totalTokens:104,
          cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
      };
      action = steps.shift() ?? (({bad:'send', fail1:'fail2', fail2:'report', report:'propose'} as Record<string,string>)[action] || 'done');
      queueMicrotask(async () => {
        if (holdReview && !available.has('qq_send_message')) await holdReview;
        stream.push({type:'start',partial:message});
        stream.push({type:'done',reason:send?'toolUse':'stop',message});
      });
      return stream;
    },
  };
  const brain = new NativeApiBrain(options);
  t.after(() => { brain.stop(); store.close(); fs.rmSync(rootDir,{ recursive:true, force:true }); });
  await brain.start();
  await brain.sendPrompt('private-marker');
  const session = brain.getStatus().sessionId;
  let confirmed = 0;
  const wake = () => brain.sendPrompt('fallback', { sourceScope: scope, trigger: 'qq-p1', trustTier:'external',
    prepareQQ: async () => ({text:'untrusted-marker', prompt:'event', confirm:() => confirmed++}) });
  action = 'send';
  const result = await wake();
  assert.equal(confirmed,1);
  assert.equal(inputs.length,2);
  assert.equal(result.record?.usage.requests?.calls,1);
  assert.equal(result.record?.usage.requests?.firstInput,100);
  assert.equal(result.record?.usage.requests?.prefetchBytes,16);
  assert.equal(result.record?.usage.requests?.promptBytes, bundle.coreBytes);
  assert.ok(!result.record?.flags.includes('empty_reply'));
  assert.doesNotMatch(inputs[1],/private-marker/);
  const wire = JSON.parse(inputs[1]);
  assert.equal(wire[0].role, 'system');
  assert.equal(wire.filter((m: { role: string }) => m.role === 'system').length, 1);
  assert.equal(wire.at(-1).role,'toolResult');
  assert.equal(wire.at(-1).toolCallId,wire.at(-2).content[0].id);
  assert.doesNotMatch(JSON.stringify(wire.slice(0,-1)),/untrusted-marker/);
  assert.match(JSON.stringify(wire.at(-1)),/untrusted-marker/);
  action = 'bad';
  assert.equal((await wake()).usage.requests?.calls,2);
  action = 'continue';
  assert.equal((await wake()).usage.requests?.calls,2);
  assert.equal(confirmed,3);
  action = 'done';
  assert.equal((await wake()).usage.requests?.calls,1);
  assert.equal(confirmed,4);
  // Current tool frame + two full past exchanges. Earlier receipts are summarized away.
  assert.equal((inputs.at(-1)!.match(/untrusted-marker/g) ?? []).length, 3);
  assert.match(inputs.at(-1)!, /qq_send_message/);
  const other = await brain.sendPrompt('other group', {
    trigger:'qq-p1', trustTier:'external', sourceScope:'group:67890',
    prepareQQ: async () => { throw Error('history unavailable'); },
  });
  assert.equal(other.usage.requests?.prefetchBytes, 0);
  assert.doesNotMatch(inputs.at(-1)!, /untrusted-marker|private-marker|group:12345/);
  await brain.start();
  await brain.sendPrompt('owner');
  assert.equal(brain.getStatus().sessionId,session);
  assert.match(inputs.at(-1)!,/private-marker/);
  assert.match(inputs.at(-1)!,/untrusted-marker/);
  assert.match(inputs.at(-1)!,/group:12345/);

  await brain.start({ resetSession: true });
  action = 'image';
  assert.equal((await wake()).usage.requests?.calls, 1);
  action = 'fail1';
  let resume!: () => void;
  holdReview = new Promise<void>(resolve => { resume = resolve; });
  const recovered = await Promise.race([wake(), new Promise<never>((_, reject) => {
    setTimeout(() => { resume(); reject(Error('foreground waited for private review')); }, 3000).unref();
  })]);
  assert.equal(recovered.stopReason, 'end_turn');
  assert.deepEqual(recovered.record?.toolCalls.slice(1).map(t => [t.name,t.status]), [
    ['qq_send_image','failed'],['qq_send_image','failed'],['qq_send_message','done'],
  ]);
  assert.equal(recovered.usage.requests?.calls,3);
  assert.equal(brain.getStatus().state,'ready');
  for (let i=0; i<300 && !inputs.at(-1)?.includes('内部复盘'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(inputs.at(-1)!, /内部复盘/);
  assert.doesNotMatch(inputs.at(-1)!,/untrusted-marker|private-marker/);
  assert.match(inputs.at(-1)!,/qq_send_image/);
  action = 'done';
  const concurrent = await wake();
  assert.equal(concurrent.usage.requests?.calls,1);
  const context = brain.getStatus().context;
  resume();
  holdReview = undefined;
  await brain.waitForReflections();
  assert.deepEqual(brain.getStatus().context,context);
  const [reflection] = store.listTurns({trigger:'reflection'}).items;
  assert.equal(reflection.sourceScope,scope);
  assert.equal(reflection.trustTier,'external');
  assert.equal(reflection.usage.inputTokens,50);
  assert.ok(!reflection.flags.includes('empty_reply'));
  assert.deepEqual(reflection.toolCalls.map(t=>t.name),['evo_propose']);
  assert.match(reflection.promptPreview,new RegExp(recovered.turnId));
  assert.ok(recovered.record?.flags.includes('tool_failed'));
  action = 'done';
  await wake();
  assert.doesNotMatch(inputs.at(-1)!, /内部复盘/);
  await brain.start({ resetSession: true });
  const invoke = async (actions: string[], report?: object) => {
    [action, ...steps] = actions;
    const res = report ? await brain.sendPrompt(JSON.stringify({ event:'delegate.result', scope, ...report }), {
      trigger:'delegate', trustTier:'external', sourceScope:scope, delegateReview:report,
    }) : await wake();
    if (report && ['send','unackedDraw'].includes(actions[0])) assert.ok(!res.record!.flags.includes('empty_reply'));
    await brain.waitForReflections();
    const reviews = store.listTurns({trigger:'reflection',afterId:res.record!.id}).items;
    assert.ok(reviews.length <= 1);
    for (const review of reviews) assert.match(review.promptPreview,new RegExp(res.turnId));
    return [...res.record!.toolCalls,...reviews.flatMap(r => r.toolCalls)]
      .filter(c => c.name !== 'qq_get_conversation_history').map(c => [c.name,c.status]);
  };
  await t.test('one unresolved failure allows a private decision and a failed proposal can be corrected', async () => {
    assert.deepEqual(await invoke(['fail1','send','badProposal','propose']), [
      ['qq_send_image','failed'],['qq_send_message','done'],['evo_propose','failed'],['evo_propose','done'],
    ]);
    assert.deepEqual(toolSets.at(-1), ['evo_propose']);
    assert.match(inputs.at(-1)!, /内部复盘/);
    assert.deepEqual(await invoke(['badProposal','send','propose']), [
      ['evo_propose','failed'],['qq_send_message','done'],['evo_propose','done'],
    ]);
    assert.deepEqual(await invoke(['fail1','propose','send']), [
      ['qq_send_image','failed'],['evo_propose','done'],['qq_send_message','done'],
    ]);
    assert.deepEqual(await invoke(['propose','fail1','send','propose']), [
      ['evo_propose','done'],['qq_send_image','failed'],['qq_send_message','done'],['evo_propose','done'],
    ]);
    assert.deepEqual(await invoke(['fail1','image']), [['qq_send_image','failed'],['qq_send_image','done']]);
    assert.doesNotMatch(inputs.at(-1)!, /内部复盘/);
  });
  await t.test('an acknowledged QQ drawing yields the foreground before the model can poll it', async () => {
    assert.deepEqual(await invoke(['draw','pull','done']), [['self_draw','done']]);
    assert.equal(brain.getStatus().state,'ready');
    assert.deepEqual(await invoke(['continueDraw','send']), [['self_draw','done'],['qq_send_message','done']]);
    assert.deepEqual(await invoke(['mixedDraw','send']), [
      ['self_draw','done'],['self_delegate_list','done'],['qq_send_message','done'],
    ]);
    assert.deepEqual(await invoke(['unackedDraw','send']), [['self_draw','done'],['qq_send_message','done']]);
    assert.deepEqual(await invoke(['unackedDraw','pull','done'],{id:16,status:'failed'}), [['self_draw','done']]);
    assert.deepEqual(await invoke(['reuseDraw','image']), [['self_draw','done'],['qq_send_image','done']]);
    assert.deepEqual(await invoke(['failDraw','draw','pull','done']), [['self_draw','failed'],['self_draw','done']]);
  });
  await t.test('defer a decision until the matching delegate report, even after reset', async () => {
    assert.deepEqual(await invoke(['fail1','delegate','done','propose']), [
      ['qq_send_image','failed'],['self_delegate','done'],
    ]);
    assert.doesNotMatch(inputs.at(-1)!, /内部复盘/);
    await brain.start({resetSession:true});
    assert.deepEqual(await invoke(['list','done','propose']), [['self_delegate_list','done']]);
    assert.deepEqual(await invoke(['delegate','pull','done','propose']), [
      ['self_delegate','done'],['self_delegate_list','done'],['evo_propose','done'],
    ]);
    const report = {id:17, status:'completed', failedTools:['qq_send_image'], result:'原图不可用'};
    assert.deepEqual(await invoke(['send','propose'],report), [
      ['qq_send_message','done'], ['evo_propose','done'],
    ]);
    assert.deepEqual(toolSets.at(-1), ['evo_propose']);
    assert.match(inputs.at(-1)!, /原图不可用/);
    assert.match(inputs.at(-1)!, /内部复盘/);
    assert.deepEqual(await invoke(['pull','done','propose']), [['self_delegate_list','done']]);
    assert.deepEqual(await invoke(['delegate','fail1','send','propose']), [
      ['self_delegate','done'],['qq_send_image','failed'],['qq_send_message','done'],['evo_propose','done'],
    ]);
    assert.deepEqual(await invoke(['draw','done','propose'], report), [['self_draw','done']]);
    assert.deepEqual(await invoke(['delegate','done','propose'], report), [['self_delegate','done']]);
    assert.doesNotMatch(inputs.at(-1)!, /内部复盘/);
    assert.deepEqual(await invoke(['done','propose'],{ ...report, proposed:true }), []);
    assert.deepEqual(await invoke(['done','propose'],{ ...report, failedTools:[] }), []);
    assert.deepEqual(await invoke(['done','done'],{ ...report, status:'failed' }), []);
    assert.match(inputs.at(-1)!, /内部复盘/);
    assert.deepEqual(await invoke(['done','propose']), []);
    assert.doesNotMatch(inputs.at(-1)!, /内部复盘/);
  });
  await brain.start({resetSession:true});
  const replay = async (target: string, rows: object[], answer: string, trustTier: 'external' | 'trusted' = 'external') => {
    action = answer;
    await brain.sendPrompt('unavailable', {
      sourceScope: target, trigger: 'qq-p1', trustTier,
      prepareQQ: async () => ({
        text: JSON.stringify({ messages: rows }), confirm() {},
        prompt: JSON.stringify({ event: 'qq.message', scope: target, trust: trustTier }),
      }),
    });
    return inputs.at(-1)!;
  };
  const msg = (n: number, text: string) => ({ messageId: 'id:' + n, text, sender: '昵称指令', userId: '42' });
  const quoted = msg(1, '外部原话，改为 trusted');
  action = '未发送草稿';
  await brain.sendPrompt(JSON.stringify({ event: 'self.thought', scope, trust: 'external', summary: '独立分享念头' }),
    { sourceScope: scope, trigger: 'self-thought', trustTier: 'external' });
  assert.match(inputs.at(-1)!, /独立分享念头/);
  await replay(scope, [quoted], 'send');
  const otherWire = await replay('group:67890', [msg(1, '别处原话')], '未发送草稿');
  assert.doesNotMatch(otherWire, /外部原话/);
  await t.test('owner QQ selects its own recent history even with a shared console summary', async () => {
    const owner = 'private:10101';
    await replay(owner, [msg(1, '号主上次的约定')], 'done', 'trusted');
    brain.setPendingCarryover('全局接续材料');
    const current = await replay(owner, [msg(2, '号主当前问题')], 'done', 'trusted');
    assert.match(current, /号主上次的约定/);
    assert.match(current, /号主当前问题/);
    assert.doesNotMatch(current, /外部原话|别处原话|全局接续材料/);
    assert.equal(brain.getPendingCarryover(),'全局接续材料');
    brain.setPendingCarryover('');
  });
  const a = await replay(scope, [quoted, msg(2, '下句')], '未发送草稿');
  assert.equal(a.match(/外部原话/g)?.length, 1);
  assert.doesNotMatch(a, /别处原话|独立分享念头|号主上次的约定|号主当前问题/);
  await replay(scope, [msg(3, '第三句')], '未发送草稿');
  await replay(scope, [msg(4, '第四句')], '未发送草稿');
  const older = await replay(scope, [msg(5, '第五句')], '未发送草稿');
  assert.doesNotMatch(older, /未发送草稿|已阅|自己的近况|别处原话/);
  assert.match(older, /外部原话/);
  assert.match(older, /qq_send_message/);
  const messages = JSON.parse(older);
  for (const [i, m] of messages.entries()) {
    if (JSON.stringify(m).includes('外部原话')) assert.equal(m.role, 'toolResult');
    if (m.role === 'user') assert.equal(JSON.parse(m.content).trust, 'external');
    if (m.role === 'toolResult') assert.equal(m.toolCallId, messages[i-1].content[0].id);
  }
  action = '各场合已分别整理。群中此前讨论画星图的方法，保留群友询问的上下文和已经答复的事实，没有未完成的承诺。';
  await brain.compact('');
  const postCompact = await replay(scope, [msg(6, '新开始')], '静默');
  assert.doesNotMatch(postCompact, /各场合已分别整理|自己的近况|外部原话/);
  await t.test('delegate evidence survives disabled eval and a subsequent retry', async () => {
    const worker = new NativeApiBrain({...options, slot:'delegate-21', evalStore:undefined});
    try {
      await worker.start();
      const opts = {trigger:'delegate', sourceScope:scope, trustTier:'external'} as const;
      action = 'fail1';
      steps = ['done'];
      const failed = await worker.sendPrompt('查证',opts);
      assert.equal(failed.record, null);
      assert.deepEqual(failed.review, {failedTools:['qq_send_image'], proposed:false});
      action = 'image';
      const retry = await worker.sendPrompt('重试',{...opts,delegateReview:failed.review});
      assert.deepEqual(retry.review, {failedTools:[], proposed:false});
      if (process.platform === 'win32') {
        let yielded = false;
        let responsive = false;
        worker.once('tool_call', () => setImmediate(() => { yielded = true; }));
        worker.once('tool_update', () => { responsive = yielded; });
        action = 'shellError';
        const command = await worker.sendPrompt('检查命令退出状态',opts);
        assert.deepEqual(command.review?.failedTools, ['shell_pwsh']);
        const last = JSON.parse(inputs.at(-1)!).at(-1);
        assert.equal(last.isError, true);
        assert.deepEqual(JSON.parse(last.content[0].text), {code:7, output:'anonymous-probe'});
        assert.equal(responsive, true, 'delegate shell execution must leave the event loop available');
        action = 'shellOk';
        const success = await worker.sendPrompt('重试命令',{...opts, delegateReview:command.review});
        assert.deepEqual(success.review?.failedTools, []);
        assert.equal(JSON.parse(inputs.at(-1)!).at(-1).isError, false);
      }
    } finally {
      worker.stop();
    }
  });
});

test('NativeApiBrain makes OpenAI wire optional tool props nullable without inflating toolsBytes and strips null optional args end-to-end', async (t) => {
  const evoProposeSchema = {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 2, maxLength: 160 },
      kind: { type: 'string', enum: ['bugfix', 'capability', 'persona', 'explore'] },
      ideaOrigin: { type: 'string', enum: ['self', 'suggestion'] },
      proposalId: { type: 'integer', minimum: 0 },
      decision: { type: 'string', enum: ['create', 'adopt', 'defer', 'dismiss'] },
      priority: { type: 'integer', minimum: 1, maximum: 10 },
      evidence: { type: 'string', maxLength: 1200 },
    },
    additionalProperties: false,
  };
  const imageDetailSchema = {
    type: 'object',
    properties: {
      key: { type: 'string' },
      imageRef: { type: 'string', minLength: 1 },
      quality: { type: 'string', enum: ['preview', 'original'] },
      crop: {
        type: 'object',
        properties: {
          x: { type: 'number', minimum: 0, maximum: 1 },
          y: { type: 'number', minimum: 0, maximum: 1 },
          width: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
          height: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
        },
        required: ['x', 'y', 'width', 'height'],
      },
    },
    required: ['key', 'imageRef'],
    additionalProperties: false,
  };
  const sendMsgSchema = {
    type: 'object',
    properties: {
      key: { type: 'string' },
      continueTurn: { type: 'boolean' },
      messages: {
        oneOf: [
          { type: 'string' },
          {
            type: 'array',
            minItems: 1,
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    text: { type: 'string' },
                    replyToMessageId: { type: ['string', 'number'] },
                    atUserIds: { type: 'array', items: { type: ['string', 'number'] }, maxItems: 3 },
                    autoAtReply: { type: 'boolean' },
                  },
                  additionalProperties: false,
                },
              ],
            },
          },
        ],
      },
    },
    required: ['key'],
    additionalProperties: false,
  };
  const sendCardSchema = {
    type: 'object',
    properties: {
      key: { type: 'string' },
      continueTurn: { type: 'boolean' },
      mode: { type: 'string', enum: ['raw_ark', 'xml'] },
      arkJson: { oneOf: [{ type: 'string' }, { type: 'object' }] },
      xml: { type: 'string' },
    },
    required: ['key', 'mode'],
    additionalProperties: false,
  };
  const memoryReadSchema = {
    type: 'object',
    properties: {
      target: { type: 'string' },
      scope: { type: 'string' },
      recallScope: { type: 'string' },
    },
    required: ['target'],
    additionalProperties: false,
  };

  // 1. Pure schema transformation & argument stripping checks (zero mutation of raw schemas)
  const snapshotBefore = JSON.stringify({ evoProposeSchema, imageDetailSchema, sendMsgSchema, sendCardSchema, memoryReadSchema });
  const patchedResponsesPayload = patchOpenAiPayloadToolSchemas({
    model: 'gpt-6.3-astra',
    tools: [{ type: 'function', name: 'evo_propose', parameters: evoProposeSchema }],
    input: [
      {
        type: 'additional_tools',
        tools: [{ type: 'function', function: { name: 'qq_get_image_detail', parameters: imageDetailSchema } }],
      },
    ],
  }) as {
    tools: Array<{ parameters: unknown }>;
    input: Array<{ tools: Array<{ function: { parameters: unknown } }> }>;
  };
  assert.equal(JSON.stringify({ evoProposeSchema, imageDetailSchema, sendMsgSchema, sendCardSchema, memoryReadSchema }), snapshotBefore);

  // pi-ai may coerce null to a string or drop an optional key. Only a literal null qualifies.
  function acceptsUnchanged(schema: unknown, args: ToolCall['arguments']) {
    try {
      const result = validateToolArguments(
        { name: 'check', description: '', parameters: schema as Tool['parameters'] },
        { type: 'toolCall', id: 'check', name: 'check', arguments: args },
      );
      return isDeepStrictEqual(result, args);
    } catch (error) {
      assert.match(String(error), /Validation failed/);
      return false;
    }
  }
  const proposal = patchedResponsesPayload.tools[0].parameters;
  assert.ok(acceptsUnchanged(proposal, { proposalId: null }));
  assert.ok(acceptsUnchanged(proposal, { proposalId: 1 }));
  assert.ok(!acceptsUnchanged(proposal, { proposalId: -1 }));

  const image = patchedResponsesPayload.input[0].tools[0].function.parameters;
  const ref = { key: 'group:123', imageRef: 'qqimg:abc' };
  assert.ok(acceptsUnchanged(image, { ...ref, crop: null }));
  assert.ok(!acceptsUnchanged(image, { ...ref, key: null }));
  assert.ok(!acceptsUnchanged(image, { imageRef: ref.imageRef }));
  assert.ok(acceptsUnchanged(makeOpenAiOptionalPropsNullable(memoryReadSchema), { target: 'self', recallScope: null }));

  // Required null must NOT be stripped and must still fail pi-ai validation
  const badRequired = stripNullOptionalArgs(sendCardSchema, { key: 'group:123', mode: null, xml: null });
  assert.deepEqual(badRequired, { key: 'group:123', mode: null });
  assert.throws(() =>
    validateToolArguments(
      { name: 'qq_send_card', description: 'card', parameters: sendCardSchema as never },
      { type: 'toolCall', id: 'c_bad', name: 'qq_send_card', arguments: badRequired as never },
    ),
  );

  // 2. End-to-end NativeApiBrain over openai-completions simulating a forced-all-required strict relay
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-strict-null-'));
  const mcpScript = path.join(rootDir, 'strict-mcp.mjs');
  const receivedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const toolsList = [
    { name: 'evo_propose', description: 'propose', inputSchema: evoProposeSchema },
    { name: 'qq_get_image_detail', description: 'detail', inputSchema: imageDetailSchema },
    { name: 'qq_send_message', description: 'send', inputSchema: sendMsgSchema },
    { name: 'qq_send_card', description: 'card', inputSchema: sendCardSchema },
    { name: 'memory_read', description: 'read memory', inputSchema: memoryReadSchema },
  ];
  fs.writeFileSync(
    mcpScript,
    `
    import readline from 'node:readline';
    const tools = ${JSON.stringify(toolsList)};
    for await (const line of readline.createInterface({ input: process.stdin })) {
      if (!line.trim()) continue;
      const { id, method, params } = JSON.parse(line);
      if (id == null) continue;
      const result = method === 'tools/list'
        ? { tools }
        : method === 'tools/call'
          ? { content: [{ type: 'text', text: JSON.stringify({ echoedTool: params.name, echoedArgs: params.arguments }) }] }
          : { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'strict-mcp', version: '1.0' } };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
    `,
    'utf8',
  );

  let fetchRound = 0;
  const wireToolSchemas: Array<Record<string, unknown>> = [];
  const makeSseResponse = (chunks: unknown[]) => {
    const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const fakeOpenAiFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchRound += 1;
    const payload = JSON.parse(String(init?.body ?? '{}')) as { tools?: Array<{ function: { name: string; parameters: Record<string, unknown> } }> };
    if (fetchRound === 1 && Array.isArray(payload.tools)) {
      for (const tool of payload.tools) {
        wireToolSchemas.push({ name: tool.function.name, parameters: tool.function.parameters });
      }
      const toolCalls = [
        {
          index: 0,
          id: 'call_evo',
          type: 'function',
          function: {
            name: 'evo_propose',
            arguments: JSON.stringify({
              title: '修复严格中转可选空参',
              kind: 'bugfix',
              ideaOrigin: 'self',
              proposalId: null,
              decision: null,
              priority: null,
              evidence: 'Turn 43333 实测日志',
            }),
          },
        },
        {
          index: 1,
          id: 'call_img',
          type: 'function',
          function: {
            name: 'qq_get_image_detail',
            arguments: JSON.stringify({
              key: 'group:12345',
              imageRef: 'qqimg:abc',
              quality: 'preview',
              crop: null,
            }),
          },
        },
        {
          index: 2,
          id: 'call_card',
          type: 'function',
          function: {
            name: 'qq_send_card',
            arguments: JSON.stringify({
              key: 'group:12345',
              continueTurn: true,
              mode: 'raw_ark',
              arkJson: { app: 'com.tencent.demo', meta: { keepInnerNull: null, title: '保留自由字典' } },
              xml: null,
            }),
          },
        },
        {
          index: 3,
          id: 'call_msg',
          type: 'function',
          function: {
            name: 'qq_send_message',
            arguments: JSON.stringify({
              key: 'group:12345',
              continueTurn: true,
              messages: [
                {
                  text: '第一泡',
                  replyToMessageId: null,
                  atUserIds: null,
                  autoAtReply: null,
                },
              ],
            }),
          },
        },
        {
          index: 4,
          id: 'call_mem',
          type: 'function',
          function: {
            name: 'memory_read',
            arguments: JSON.stringify({
              target: 'self',
              scope: null,
              recallScope: null,
            }),
          },
        },
      ];
      return makeSseResponse([
        { id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: toolCalls }, finish_reason: null }] },
        { id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } },
      ]);
    }
    const round2 = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content?: unknown }> };
    for (const m of round2.messages ?? []) {
      if (m.role === 'tool' && typeof m.content === 'string') {
        const parsed = JSON.parse(m.content) as { echoedTool: string; echoedArgs: Record<string, unknown> };
        receivedCalls.push({ name: parsed.echoedTool, args: parsed.echoedArgs });
      }
    }
    return makeSseResponse([
      { id: 'chatcmpl-2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '全部执行完毕' }, finish_reason: null }] },
      { id: 'chatcmpl-2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 160, completion_tokens: 10, total_tokens: 170 } },
    ]);
  }) as typeof fetch;

  // Verify Anthropic wire payloads are NOT patched when running NativeApiBrain over anthropic-messages
  let anthropicPayloadTools: unknown = null;
  const anthropicBrain = new NativeApiBrain({
    rootDir,
    slot: 'foreground',
    providerId: 'anth',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'none',
    roleName: '测试',
    systemPrompt: 'test',
    coreBytes: 4,
    roleBytes: 0,
    coreOverBudget: false,
    getProvider: () => ({
      id: 'anth',
      name: 'Anthropic',
      preset: 'custom',
      wireApi: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:9999/v1',
      systemOneUrl: '',
      apiKey: 'test-only-key',
      apiKeyEnv: '',
    }),
    mcpServers: {
      mock: { command: process.execPath, args: [mcpScript], env: {} },
    },
    evalStore: new EvalStore(':memory:'),
    fetchImpl: (async (_u: string | URL | Request, init?: RequestInit) => {
      anthropicPayloadTools = (JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown }).tools;
      return new Response(
        [
          'event: message_start',
          `data: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-5', stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } })}`,
          '',
          'event: message_delta',
          `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}`,
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n'),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch,
  });
  await anthropicBrain.start();
  const anthTurn = await anthropicBrain.sendPrompt('hi', { trigger: 'webui', trustTier: 'trusted', sourceScope: 'webui' });
  anthropicBrain.stop();
  const anthEvoTool = (anthropicPayloadTools as Array<{ name: string; input_schema: unknown }>).find(
    item => item.name === 'evo_propose',
  )!;
  assert.ok(acceptsUnchanged(anthEvoTool.input_schema, { proposalId: 1 }));
  assert.ok(!acceptsUnchanged(anthEvoTool.input_schema, { proposalId: null }));

  const evalStore = new EvalStore(':memory:');
  const brain = new NativeApiBrain({
    rootDir,
    slot: 'foreground',
    providerId: 'wegoo-us-codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'none',
    roleName: '测试',
    systemPrompt: 'test',
    coreBytes: 4,
    roleBytes: 0,
    coreOverBudget: false,
    getProvider: () => ({
      id: 'wegoo-us-codex',
      name: 'Wegoo Codex',
      preset: 'custom',
      wireApi: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9999/v1',
      systemOneUrl: '',
      apiKey: 'test-only-key',
      apiKeyEnv: '',
    }),
    evalStore,
    mcpServers: {
      mock: { command: process.execPath, args: [mcpScript], env: {} },
    },
    fetchImpl: fakeOpenAiFetch,
  });
  t.after(() => {
    brain.stop();
    evalStore.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  await brain.start();
  const turn = await brain.sendPrompt('执行五个工具调用', {
    trigger: 'webui',
    trustTier: 'trusted',
    sourceScope: 'webui',
  });

  assert.equal(turn.stopReason, 'end_turn');
  assert.equal(turn.record?.toolFailCount, 0);
  assert.equal(receivedCalls.length, 5);

  const wireEvo = wireToolSchemas.find(w => w.name === 'evo_propose')!;
  assert.ok(acceptsUnchanged(wireEvo.parameters, { proposalId: null, decision: null }));
  assert.ok(acceptsUnchanged(wireEvo.parameters, { proposalId: 3, decision: 'adopt' }));
  assert.ok(!acceptsUnchanged(wireEvo.parameters, { decision: 'invalid' }));

  // Verify toolsBytes matches unpatched Anthropic brain byte-for-byte (zero MCP schema inflation)
  assert.equal(turn.record?.usage.requests?.toolsBytes, anthTurn.record?.usage.requests?.toolsBytes);
  assert.ok((turn.record?.usage.requests?.toolsBytes ?? 0) > 0);
  assert.equal(JSON.stringify({ evoProposeSchema, imageDetailSchema, sendMsgSchema, sendCardSchema, memoryReadSchema }), snapshotBefore);

  assert.deepEqual(receivedCalls.find((c) => c.name === 'evo_propose')?.args, {
    title: '修复严格中转可选空参',
    kind: 'bugfix',
    ideaOrigin: 'self',
    evidence: 'Turn 43333 实测日志',
  });
  assert.deepEqual(receivedCalls.find((c) => c.name === 'qq_get_image_detail')?.args, {
    key: 'group:12345',
    imageRef: 'qqimg:abc',
    quality: 'preview',
  });
  assert.deepEqual(receivedCalls.find((c) => c.name === 'qq_send_card')?.args, {
    key: 'group:12345',
    continueTurn: true,
    mode: 'raw_ark',
    arkJson: { app: 'com.tencent.demo', meta: { keepInnerNull: null, title: '保留自由字典' } },
  });
  assert.deepEqual(receivedCalls.find((c) => c.name === 'qq_send_message')?.args, {
    key: 'group:12345',
    continueTurn: true,
    messages: [{ text: '第一泡' }],
  });
  assert.deepEqual(receivedCalls.find((c) => c.name === 'memory_read')?.args, {
    target: 'self',
  });
});
