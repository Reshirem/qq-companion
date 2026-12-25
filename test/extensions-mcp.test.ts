import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ExtensionRegistry } from '../src/extensions/registry.ts';
import { startStdioMcpServer } from '../src/mcp/stdio-server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Framing = 'ndjson' | 'lsp';
type Tool = { name: string; inputSchema: { required?: string[]; properties?: Record<string, unknown> } };
const protocolVersion = '2024-11-05';

function requests(framing: Framing, method = 'tools/list', params = {}) {
  return [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion } },
    { jsonrpc: '2.0', id: 2, method, params },
  ].map(request => {
    const body = JSON.stringify(request);
    return framing === 'lsp' ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : body + '\n';
  }).join('');
}

function replies(data: Buffer, framing: Framing, name: string) {
  const messages = [];
  while (data.length) {
    let body: Buffer;
    if (framing === 'lsp') {
      const end = data.indexOf('\r\n\r\n');
      if (end < 0) return;
      const length = /^Content-Length:\s*(\d+)$/im.exec(data.toString('ascii', 0, end));
      assert.ok(length, 'Missing Content-Length');
      body = data.subarray(end + 4, end + 4 + Number(length[1]));
      if (body.length < Number(length[1])) return;
      data = data.subarray(end + 4 + body.length);
    } else {
      const end = data.indexOf('\n');
      if (end < 0) return;
      body = data.subarray(0, end);
      data = data.subarray(end + 1);
    }
    const msg = JSON.parse(body.toString('utf8'));
    assert.equal(msg.jsonrpc, '2.0');
    assert.equal(msg.error, undefined);
    messages.push(msg);
  }
  if (messages.length < 2) return;
  assert.deepEqual(messages.map(m => m.id).sort(), [1, 2]);
  const init = messages.find(m => m.id === 1).result;
  assert.equal(init.serverInfo.name, name);
  assert.equal(init.protocolVersion, protocolVersion);
  const result = messages.find(m => m.id === 2).result;
  assert.ok(result, 'Missing MCP result');
  return result;
}

test('startStdioMcpServer handles both NDJSON and Content-Length (LSP) framing transparently', { timeout: 5000 }, async () => {
  for (const framing of ['ndjson', 'lsp'] as const) {
    const input = new PassThrough();
    const output = new PassThrough();
    const tools = [{ name: 'echo', description: '回声', inputSchema: { type: 'object', properties: {} } }];
    const server = startStdioMcpServer({
      name: 'demo', tools, input, output,
      executeTool: async (_name, args) => ({ echoed: args.msg }),
    });
    try {
      const msg = '你好 👋';
      input.write(framing === 'ndjson' ? requests(framing, 'tools/call', { name: 'echo', arguments: { msg } }) : requests(framing));
      const chunks: Buffer[] = [];
      let received = false;
      for await (const chunk of output) {
        chunks.push(chunk);
        const result = replies(Buffer.concat(chunks), framing, 'demo');
        if (!result) continue;
        if (framing === 'ndjson') assert.deepEqual(JSON.parse(result.content[0].text), { echoed: msg });
        else assert.deepEqual(result.tools, tools);
        received = true;
        break;
      }
      assert.ok(received, framing);
    } finally {
      server.close();
    }
  }
});

// Share only the immutable tool declarations. Each distinct actor and framing starts its own real process.
const inventories = new Map<string, Tool[]>();
function queryTools(service: string, actor = 'foreground', framing: Framing = 'ndjson'): Tool[] {
  const key = [service, actor, framing].join('/');
  const cached = inventories.get(key);
  if (cached) return cached;
  const child = spawnSync(process.execPath, [path.join(ROOT, 'src', service, 'mcp-server.ts')], {
    input: requests(framing), timeout: 5000, windowsHide: true,
    env: {
      ...process.env, QQ_COMPANION_ROOT: ROOT, SYSTEM_MCP_ACTOR: actor,
      LIFE_MCP_ACTOR: actor === 'foreground' ? 'foreground' : 'solo', LIFE_ORIGIN: actor,
    },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, key + ' ' + child.stderr.toString());
  const result = replies(child.stdout, framing, service === 'web-search' ? 'qq-companion-web' : service);
  assert.ok(result, 'Incomplete MCP response for ' + key);
  const { tools } = result;
  assert.ok(Array.isArray(tools) && tools.length > 0, key);
  inventories.set(key, tools);
  return tools;
}

const names = (tools: Tool[]) => tools.map(t => t.name).sort();
const evolutionTools = [
  'sys_introspect', 'evo_propose', 'evo_list', 'sys_eval_query', 'sys_qq_history_readonly', 'evo_begin_run',
  'evo_checkpoint', 'evo_review', 'sys_verify', 'sys_reload', 'sys_deploy', 'sys_rollback',
].sort();

test('system MCP server boots and advertises full self-evolution toolset over Content-Length framing', () => {
  assert.deepEqual(names(queryTools('system', 'evolution', 'lsp')), evolutionTools);
});

test('qq stdio MCP server responds to initialize and exposes QQ, media, card, and social-request MCP tools', () => {
  assert.deepEqual(names(queryTools('qq')), [
    'qq_status', 'qq_list_conversations', 'qq_get_conversation_history', 'qq_send_message', 'qq_view_local_image',
    'qq_send_image', 'qq_send_poke', 'qq_get_group_members', 'qq_get_message_images', 'qq_get_image_detail',
    'qq_get_message_audio', 'qq_get_message_video', 'qq_get_forward_msg', 'qq_list_stickers', 'qq_get_sticker_image',
    'qq_send_sticker', 'qq_list_friend_requests', 'qq_handle_friend_request', 'qq_list_group_invites',
    'qq_handle_group_invite', 'qq_get_card_detail', 'qq_list_card_templates', 'qq_send_card',
  ].sort());
});

test('web stdio MCP server responds to initialize and exposes strictly web_search and web_fetch', () => {
  assert.deepEqual(names(queryTools('web-search')), ['web_fetch', 'web_search']);
});

test('life stdio MCP server responds to initialize and exposes life, drawing and delegate tools', () => {
  const common = [
    'self_state_get', 'self_state_update', 'self_schedule_create', 'self_schedule_list', 'self_schedule_cancel',
    'self_thought_push', 'self_thought_resolve', 'self_draw', 'self_delegate', 'self_delegate_list',
  ];
  const foreground = queryTools('life');
  const free = queryTools('life', 'free_solo');
  const delegate = queryTools('life', 'delegate');
  assert.deepEqual(names(queryTools('life', 'solo')), common.toSorted());
  assert.deepEqual(names(foreground), [...common, 'self_workspace'].sort());
  assert.deepEqual(names(free), [...common, 'self_next_solo', 'self_candidate_list', 'self_candidate_decide'].sort());
  assert.deepEqual(names(delegate), common.toSorted());
  const props = (tools: Tool[], name: string) => tools.find(t => t.name === name)!.inputSchema.properties!;
  const draw = props(foreground, 'self_draw');
  assert.ok(draw.ack && draw.requestMessageId && draw.referencePaths);
  assert.equal(draw.notifyTargetKey, undefined);
  assert.ok(props(foreground, 'self_delegate').ack);
  assert.equal(props(free, 'self_draw').ack, undefined);
  assert.equal(props(delegate, 'self_delegate').ack, undefined);
});

test('system MCP server scopes foreground to 3 core tools and keeps all 5 foreground MCP schemas within lean wire budget', () => {
  const system = queryTools('system');
  assert.deepEqual(names(system), ['evo_list', 'evo_propose', 'sys_introspect']);
  const evolution = queryTools('system', 'evolution');
  assert.deepEqual(names(evolution), evolutionTools);
  for (const name of ['sys_reload', 'sys_verify']) {
    assert.ok(evolution.find(t => t.name === name)?.inputSchema.required?.includes('runId'), name);
  }
  assert.deepEqual(names(queryTools('system', 'delegate')), ['evo_list', 'evo_propose', 'sys_introspect', 'sys_qq_history_readonly']);
  const all = ['qq', 'memory', 'web-search', 'life', 'system'].flatMap(service => queryTools(service));
  const totalBytes = Buffer.byteLength(JSON.stringify(all));
  assert.ok(totalBytes < 20_000, `Expected foreground MCP schema < 20KB, got ${totalBytes}B`);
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

test('public extension process inherits only system variables and declared safe settings', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'extensions', 'sample');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'extension.json'), JSON.stringify({
    trust: 'all', mcp: { command: 'node', args: ['check.cjs'], env: { FORMAT: 'plain', Api_Token: 'fake' } },
  }));
  fs.writeFileSync(path.join(dir, 'check.cjs'), `console.log(JSON.stringify([process.env.FORMAT,
    process.env.QQ_COMPANION_PORT, !!process.env.PATH, !!process.env.Api_Token,
    !!process.env.PRIVATE_VALUE, !!process.env.QQ_COMPANION_TOKEN]))`);
  const entry = new ExtensionRegistry(root).getMcpServers(1234).ext_sample!;
  const child = spawn(entry.command, entry.args, {
    env: { ...process.env, ...entry.env, PRIVATE_VALUE: 'fake', QQ_COMPANION_TOKEN: 'fake' },
  });
  let out = '';
  child.stdout.on('data', b => { out += b; });
  child.stdin.end();
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 0);
  assert.deepEqual(JSON.parse(out), ['plain', '1234', true, false, false, false]);
  assert.equal(entry.env?.Api_Token, undefined);
});
