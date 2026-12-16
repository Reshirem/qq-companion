import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ExtensionRegistry } from '../src/extensions/registry.ts';
import { startStdioMcpServer } from '../src/mcp/stdio-server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('startStdioMcpServer handles both NDJSON and Content-Length (LSP) framing transparently', async () => {
  // 1. NDJSON framing
  const in1 = new PassThrough();
  const out1 = new PassThrough();
  let buf1 = '';
  out1.on('data', (c) => { buf1 += c.toString('utf8'); });
  const srv1 = startStdioMcpServer({
    name: 'demo-ndjson',
    tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }],
    executeTool: async (_n, a) => ({ echoed: a.msg }),
    input: in1,
    output: out1,
  });
  in1.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  in1.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { msg: 'hi' } } }) + '\n');
  await new Promise((r) => setTimeout(r, 40));
  srv1.close();
  const lines = buf1.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.ok(String(((lines[1].result as Record<string, unknown>).content as Array<{ text: string }>)[0].text).includes('"hi"'));

  // 2. Content-Length LSP framing
  const in2 = new PassThrough();
  const out2 = new PassThrough();
  let buf2 = '';
  out2.on('data', (c) => { buf2 += c.toString('utf8'); });
  const srv2 = startStdioMcpServer({
    name: 'demo-lsp',
    tools: [{ name: 'ping_tool', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
    executeTool: async () => 'pong',
    input: in2,
    output: out2,
  });
  const sendLsp = (obj: unknown) => {
    const body = JSON.stringify(obj);
    in2.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  };
  sendLsp({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} });
  sendLsp({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} });
  await new Promise((r) => setTimeout(r, 40));
  srv2.close();
  assert.ok(buf2.includes('Content-Length:'));
  assert.ok(buf2.includes('"ping_tool"'));
});

test('system MCP server boots and advertises full self-evolution toolset over Content-Length framing', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'system', 'mcp-server.ts')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, QQ_COMPANION_ROOT: ROOT, SYSTEM_MCP_ACTOR: 'evolution' },
  });
  let rawOut = '';
  child.stdout.on('data', (c: Buffer) => { rawOut += c.toString('utf8'); });
  const sendLsp = (obj: unknown) => {
    const body = JSON.stringify(obj);
    child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);
  };
  sendLsp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  sendLsp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('system MCP timeout')), 5000);
      const iv = setInterval(() => {
        if (rawOut.includes('sys_deploy') && rawOut.includes('evo_begin_run')) {
          clearInterval(iv);
          clearTimeout(t);
          resolve();
        }
      }, 30);
    });
    assert.ok(rawOut.includes('sys_introspect'));
    assert.ok(rawOut.includes('sys_qq_history_readonly'));
    assert.ok(rawOut.includes('sys_rollback'));
    assert.ok(rawOut.includes('sys_delegate'));
  } finally {
    child.kill();
  }
});

test('ExtensionRegistry hot-discovers SKILL.md + MCP extensions, separates trust tiers, and toggles cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-ext-reg-'));
  try {
    const reg = new ExtensionRegistry(tmpDir);
    assert.equal(reg.list().length, 0);

    // Dynamically drop in two new organs (1 trusted MCP+skill, 1 public skill-only)
    const desktopDir = path.join(tmpDir, 'extensions', 'desktop-ctrl');
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(path.join(desktopDir, 'mcp.ts'), '// stub\n', 'utf8');
    fs.writeFileSync(path.join(desktopDir, 'SKILL.md'), '# Desktop Ctrl\nUse script\n', 'utf8');
    fs.writeFileSync(
      path.join(desktopDir, 'extension.json'),
      JSON.stringify({
        id: 'desktop-ctrl',
        name: '桌面控制',
        description: '截屏与键鼠',
        enabled: true,
        trust: 'trusted',
        mcp: { command: 'node', args: ['mcp.ts'] },
      }),
      'utf8',
    );

    const wikiDir = path.join(tmpDir, 'extensions', 'game-wiki');
    fs.mkdirSync(wikiDir, { recursive: true });
    fs.writeFileSync(path.join(wikiDir, 'SKILL.md'), '# Game Wiki\nLookup helper\n', 'utf8');
    fs.writeFileSync(
      path.join(wikiDir, 'extension.json'),
      JSON.stringify({
        id: 'game-wiki',
        name: '游戏百科',
        description: '查攻略与资料',
        enabled: true,
        trust: 'all',
      }),
      'utf8',
    );

    const items = reg.reload();
    assert.equal(items.length, 2);
    assert.deepEqual(reg.getTrustedExtensionIds(), ['ext_desktop-ctrl']);
    assert.equal(Object.keys(reg.getMcpServers(3200)).length, 1);
    assert.equal(reg.getSkillLinks().length, 2);
    const idxPrompt = reg.buildSkillIndexPrompt();
    assert.ok(idxPrompt.includes('desktop-ctrl'));
    assert.ok(idxPrompt.includes('game-wiki'));

    // Toggle off desktop-ctrl
    reg.setEnabled('desktop-ctrl', false);
    assert.deepEqual(reg.getTrustedExtensionIds(), []);
    assert.equal(Object.keys(reg.getMcpServers(3200)).length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
