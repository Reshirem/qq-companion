// 真机 ACP 冒烟测试：拉起本机 grok agent stdio，验证 systemPromptOverride、热切模型、
// 对话流式回传、SQLite 留底写入，并在结束时自动清理临时 Grok 会话。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvalStore } from '../src/runtime/eval-store.ts';
import { GrokAcpRuntime } from '../src/runtime/grok-acp.ts';
import { ensureGrokPluginBundle } from '../src/runtime/plugin-bundle.ts';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-smoke-'));
const bundle = ensureGrokPluginBundle({ rootDir: tmpRoot, readOnlyGuard: true });
const evalStore = new EvalStore(path.join(tmpRoot, 'state', 'smoke.sqlite'));

const runtime = new GrokAcpRuntime({
  cli: 'grok',
  cwd: bundle.workspaceDir,
  pluginDir: bundle.pluginDir,
  model: 'grok-4.7',
  reasoningEffort: 'low',
  systemPrompt: '你是小热狗，一只活泼直球的毛龙弟弟。只用轻松纯文本口语回一句话，不自称AI。',
  roleName: 'smoke-test',
  coreBytes: 120,
  roleBytes: 0,
  coreOverBudget: false,
  evalStore,
});

const streamed: string[] = [];
runtime.on('text_delta', (ev: { text: string }) => streamed.push(ev.text));

let createdSid = '';
try {
  console.log('[smoke] 启动常驻 Grok ACP…');
  await runtime.start({ resetSession: true });
  const st = runtime.getStatus();
  createdSid = st.sessionId;
  assert.equal(st.state, 'ready');
  assert.ok(createdSid.length > 8, '应返回有效 sessionId');
  console.log(`[smoke] ACP 就绪：pid=${st.pid}, sessionId=${createdSid}, models=${st.availableModels.map((m) => m.id).join(',')}`);

  console.log('[smoke] 测试 session/set_model 热切换…');
  await runtime.setModel('grok-4.7', 'low');

  console.log('[smoke] 发送真实对话轮…');
  const out = await runtime.sendPrompt('嗨热狗，跟我打个招呼证明你在线吧！', { trigger: 'smoke' });
  console.log(`[smoke] 收到回复 (${out.stopReason}, input=${out.usage.inputTokens}, cached=${out.usage.cachedReadTokens}): ${out.text}`);
  assert.equal(out.stopReason, 'end_turn');
  assert.ok(out.text.length > 0, '回复不应为空');
  assert.ok(streamed.join('').length > 0, '应收到流式 text_delta');

  const stored = evalStore.listTurns();
  assert.equal(stored.total, 1, 'SQLite 应已落盘 1 条留底记录');
  assert.equal(stored.items[0].model, 'grok-4.7');
  console.log('[smoke] SQLite 留底校验通过，flags=', JSON.stringify(stored.items[0].flags));
  console.log('[smoke] ✅ 全链路冒烟通过！');
} finally {
  runtime.stop();
  evalStore.close();
  if (createdSid) {
    const del = spawnSync('grok', ['sessions', 'delete', createdSid], { encoding: 'utf8', timeout: 10000 });
    console.log(`[smoke] 清理临时 Grok 会话 ${createdSid}: exit=${del.status}`);
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}
