import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectConfigSecrets, loadConfig, type CompanionConfig } from '../src/config.ts';
import { AMemorixGateway } from '../src/memory/a-memorix.ts';
import { AMemorixServiceManager } from '../src/memory/service.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMemConfig(overrides: Partial<CompanionConfig['memory']> = {}): CompanionConfig {
  const base = loadConfig(ROOT);
  return {
    ...base,
    memory: {
      ...base.memory,
      enabled: true,
      baseUrl: 'http://127.0.0.1:8080',
      namespace: 'qq-companion',
      apiKey: 'amx_secret_key_for_test_123456',
      ...overrides,
    },
  };
}

test('AMemorixGateway handles search dedup/supersedes, save, read 404, replace same-QQ-source guard, and secret collection', async () => {
  const cfg = makeMemConfig();
  assert.ok(collectConfigSecrets(cfg, 'tok-1234567890123456').includes('amx_secret_key_for_test_123456'));

  const records = new Map<string, Record<string, unknown>>([
    ['mem-old-1', {
      memoryId: 'mem-old-1',
      sourceType: 'qq',
      content: '旧记录：哥哥喜欢蓝莓',
      metadata: { origin: 'qq', sourceContext: 'group:88888 哥哥提到' },
      tags: ['喜好'],
      participants: ['哥哥'],
      observedAt: '2026-12-01T00:00:00.000Z',
    }],
    ['mem-old-2', {
      memoryId: 'mem-old-2',
      sourceType: 'qq',
      content: '旧记录：另一个群的事',
      metadata: { origin: 'qq', sourceContext: 'group:99999 路人提到' },
      tags: ['闲聊'],
      participants: ['路人'],
      observedAt: '2026-12-01T00:00:00.000Z',
    }],
  ]);
  const deletedIds: string[] = [];

  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const s = String(url);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    assert.equal((init?.headers as Record<string, string>)?.authorization, 'Bearer amx_secret_key_for_test_123456');

    if (s.endsWith('/memories:search')) {
      return new Response(JSON.stringify({
        summary: 'raw summary',
        retrievalReady: true,
        retrievalMode: 'hybrid',
        hits: [
          { memoryId: 'mem-superseded', content: '过时内容', score: 0.9, metadata: { origin: 'qq' } },
          { memoryId: 'mem-new', content: '最新内容', score: 0.95, metadata: { origin: 'qq', supersedes: 'mem-superseded' } },
          { memoryId: 'mem-dup', content: '最新内容', score: 0.8, metadata: { origin: 'qq' } },
          { memoryId: 'mem-other-origin', content: '助手笔记', score: 0.7, metadata: { origin: 'assistant' } },
        ],
      }), { status: 200 });
    }
    if (s.endsWith('/memories:ingest')) {
      const id = `mem-saved-${records.size + 1}`;
      records.set(id, { memoryId: id, content: body.text, metadata: body.metadata, sourceType: body.sourceType });
      return new Response(JSON.stringify({ storedIds: [id], skippedIds: [], warnings: [] }), { status: 200 });
    }
    if (s.endsWith('/memories:get')) {
      const rec = records.get(String(body.memoryId ?? ''));
      if (!rec) return new Response(JSON.stringify({ code: 'not_found', message: 'memory not found' }), { status: 404 });
      return new Response(JSON.stringify({ memory: rec }), { status: 200 });
    }
    if (s.endsWith('/memories:delete')) {
      const id = String(body.memoryId ?? '');
      deletedIds.push(id);
      records.delete(id);
      return new Response(JSON.stringify({ deletedCount: 1, deletedMemoryIds: [id], operationId: 'op-1' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const gw = new AMemorixGateway({ getConfig: () => cfg, fetchImpl: fakeFetch });
  assert.equal(gw.getStatus().configured, true);

  // Search filters out superseded hits, duplicate content, and respects origin
  const srch = await gw.search({ query: '最新', origin: 'qq' });
  assert.equal(srch.hits.length, 1);
  assert.equal(srch.hits[0].memoryId, 'mem-new');

  // Read missing returns null cleanly instead of throwing
  assert.equal(await gw.read({ memoryId: 'nonexistent-id' }), null);

  // Save validates storedIds
  const saved = await gw.save({ content: '记得明天提醒哥哥喝水', origin: 'assistant', tags: ['提醒'] });
  assert.equal(saved.storedIds.length, 1);

  // Replace rejects cross-group merge
  await assert.rejects(
    () => gw.replace({ memoryIds: ['mem-old-1', 'mem-old-2'], content: '非法跨群合并' }),
    /相同来源/,
  );

  // Replace single record preserving QQ source deletes old record after saving new one
  const rep = await gw.replace({
    memoryIds: ['mem-old-1'],
    content: '更新：哥哥更喜欢草莓和蓝莓',
    metadata: { sourceContext: 'group:88888 哥哥补充' },
  });
  assert.ok(rep.memoryId.startsWith('mem-saved-'));
  assert.deepEqual(rep.replacedIds, ['mem-old-1']);
  assert.deepEqual(deletedIds, ['mem-old-1']);

  // Connectivity test succeeds
  const ping = await gw.testConnectivity();
  assert.equal(ping.ok, true);
  assert.equal(ping.namespace, 'qq-companion');
});

test('memory stdio MCP server responds to initialize and exposes the 5 memory tools', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'memory', 'mcp-server.ts')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: child.stdout });
  const replies: Array<Record<string, unknown>> = [];
  rl.on('line', (line) => {
    try { replies.push(JSON.parse(line) as Record<string, unknown>); } catch {}
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');

  const deadline = Date.now() + 5000;
  while (replies.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill();

  assert.equal(replies.length, 2);
  const tools = ((replies[1].result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
  assert.deepEqual(tools, ['memory_search', 'memory_save', 'memory_replace', 'memory_read', 'memory_forget']);
});

test('AMemorixServiceManager detects installation layout and reports stopped status cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-amemorix-svc-'));
  try {
    const mgr = new AMemorixServiceManager({
      rootDir: tmpDir,
      grpcPort: 59951,
      httpPort: 59980,
      fetchImpl: (async () => { throw new Error('offline'); }) as typeof fetch,
    });
    assert.equal(mgr.isInstalled(), false);
    await assert.rejects(() => mgr.start(), /尚未安装/);

    // Populate minimal installed layout
    fs.mkdirSync(path.dirname(mgr.pythonExe), { recursive: true });
    fs.mkdirSync(path.dirname(mgr.gatewayExe), { recursive: true });
    fs.writeFileSync(mgr.configPath, '[server]\nport = 59951\n', 'utf8');
    fs.writeFileSync(mgr.pythonExe, '', 'utf8');
    fs.writeFileSync(mgr.gatewayExe, '', 'utf8');

    assert.equal(mgr.isInstalled(), true);
    const st = await mgr.getStatus();
    assert.equal(st.installed, true);
    assert.equal(st.running, false);
    assert.equal(st.serverPid, null);
    assert.equal(st.gatewayPid, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
