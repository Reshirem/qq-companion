import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, type CompanionConfig } from '../src/config.ts';
import { QQChannel, type QQTransportLike } from '../src/qq/channel.ts';
import { findQQMessageReference, parseQQMessageReference } from '../src/qq/message-reference.ts';
import {
  classifyIncomingWake,
  compactModelData,
  describeAge,
  extractSegmentsSummary,
  isPokeToSelf,
  serializeModelData,
  type QQSegment,
  type RawQQMessage,
} from '../src/qq/model-view.ts';
import { MemoryStore } from '../src/memory/store.ts';
import type { QQFriendRequestItem, QQGroupInviteCardRow, QQGroupInviteItem } from '../src/qq/native-qq.ts';
import { openNativeReminders } from '../src/qq/native-reminders.ts';
import { AttentionScheduler, type RuntimeLike } from '../src/scheduler/attention.ts';
import { DecisionGate } from '../src/scheduler/decision-gate.ts';
import { handleQQRoutes } from '../src/web/qq-routes.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class FakeTransport extends EventEmitter implements QQTransportLike {
  account = '10001';
  health = {
    mode: 'native' as const,
    connected: true,
    readerReady: true,
    accountOnline: true,
    hint: '',
    readerError: '',
    eventError: '',
    lastPacketAt: 0,
  };
  sent: Array<{ kind: string; peerId: string; segments: QQSegment[] }> = [];
  pokes: Array<{ kind: string; peerId: string; targetUserId: string }> = [];
  historyRows: RawQQMessage[] = [];
  friendRequests: QQFriendRequestItem[] = [];
  groupInvites: QQGroupInviteItem[] = [];
  inviteCards: QQGroupInviteCardRow[] = [];
  handledFriends: Array<{ flag: string; user_id: string; approve: boolean; remark?: string; reason?: string }> = [];
  handledInvites: Array<{ flag: string; group_id: string; approve: boolean; reason?: string }> = [];

  async connect(): Promise<void> {}
  close(): void {}
  async getGroupList() { return [{ group_id: '88888', group_name: '测试群' }]; }
  async getFriendList() { return [{ user_id: '20002', nickname: '号主' }]; }
  async getHistory(_params?: { count: number; anchorId?: string; reverseOrder?: boolean }) { return this.historyRows; }
  getHistoryRange?: QQTransportLike['getHistoryRange'];
  getGroupMemberList?: QQTransportLike['getGroupMemberList'];
  async catchup() { return { events: [], next: null }; }
  async sendMessage(params: { kind: 'group' | 'private'; peerId: string; segments: QQSegment[] }) {
    this.sent.push(params);
    return { message_id: String(90000 + this.sent.length) };
  }
  async sendPoke(params: { kind: 'group' | 'private'; peerId: string; targetUserId: string }) {
    this.pokes.push(params);
    return { ok: true };
  }
  async getFriendRequests() { return this.friendRequests; }
  async setFriendAddRequest(params: { flag: string; user_id: string; approve: boolean; remark?: string; reason?: string }) {
    this.handledFriends.push(params);
    this.friendRequests = this.friendRequests.filter((r) => r.flag !== params.flag);
    return { ok: true };
  }
  async getGroupInvites() { return this.groupInvites; }
  async setGroupInviteRequest(params: { flag: string; group_id: string; approve: boolean; reason?: string }) {
    this.handledInvites.push(params);
    this.groupInvites = this.groupInvites.filter((r) => r.flag !== params.flag);
    return { ok: true };
  }
  async scanGroupInviteCards() { return this.inviteCards; }
}

test('message-reference strictly separates QQ message IDs and local seqs', () => {
  const uuid = '11111111-2222-3333-4444-555555555555';
  assert.deepEqual(parseQQMessageReference('id:-74123456789'), { kind: 'id', value: '-74123456789', bufferId: null });
  assert.deepEqual(parseQQMessageReference(`seq:3@${uuid}`), { kind: 'seq', value: '3', bufferId: uuid });
  assert.throws(() => parseQQMessageReference('seq:0'));
  assert.throws(() => parseQQMessageReference(`id:123@${uuid}`));

  const state = {
    bufferId: uuid,
    unread: [{ messageId: '-999', seq: 3 }],
    readReferences: [{ messageId: '3', seq: 4 }],
  };
  assert.equal(findQQMessageReference(state, 'seq:3').message?.messageId, '-999');
  assert.equal(findQQMessageReference(state, 'id:3').message?.seq, 4);
  assert.throws(() => findQQMessageReference(state, '3'));
  assert.throws(() => findQQMessageReference(state, 'seq:3@aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'));
});

test('openNativeReminders persists references, delivery stages, and acknowledgements without bodies', () => {
  const store = openNativeReminders(':memory:');
  assert.equal(store.load(), null);
  store.replace('buf-1');
  store.add('group:88888', { messageId: 'm1', seq: 1, reason: 'atMention', time: 1_700_000_000_000, userId: '20002' });
  assert.equal(store.seen('group:88888', 'm1'), true);
  assert.equal(store.seen('group:88888', 'm2'), false);

  store.delivered('group:88888', 1, false);
  const loaded1 = store.load();
  assert.equal(loaded1?.bufferId, 'buf-1');
  assert.equal(loaded1?.conversations['group:88888'].unread[0].stage, 1);

  store.acknowledge('group:88888', { unreadCount: 0 }, [1]);
  const loaded2 = store.load();
  assert.equal(loaded2?.conversations['group:88888'].unread.length, 0);
  store.close();
});

test('model-view formats relative ages, compacts model payloads, and classifies P1/poke triggers', () => {
  const now = 1_750_000_000_000;
  assert.equal(describeAge(now - 45_000, now), '45s');
  assert.equal(describeAge(now - 5 * 60_000, now), '5m');
  assert.equal(describeAge(now - 3 * 3600_000, now), '3h');

  const compact = compactModelData(
    { messages: [{ messageId: 'id:1', text: 'hi', time: now - 120_000, isSelf: false, isOwner: true }] },
    now,
  ) as { messages: Array<Record<string, unknown>> };
  assert.equal(compact.messages[0].ago, undefined);
  assert.match(String(compact.messages[0].at), /\d{2}:\d{2}/);
  assert.equal('isSelf' in compact.messages[0], false);
  assert.equal(compact.messages[0].isOwner, true);

  assert.equal(classifyIncomingWake({ kind: 'private', selfId: '10001' }), 'private');
  assert.equal(
    classifyIncomingWake({ kind: 'group', selfId: '10001', message: [{ type: 'at', data: { qq: '10001' } }] }),
    'atMention',
  );
  assert.equal(
    classifyIncomingWake({ kind: 'group', selfId: '10001', replyTargetIsSelf: true }),
    'reply',
  );
  assert.equal(
    classifyIncomingWake({ kind: 'group', selfId: '10001', text: '呼叫小热狗', roleCardNames: ['小热狗'] }),
    'roleCardName:小热狗',
  );
  assert.equal(
    isPokeToSelf({ notice_type: 'notify', sub_type: 'poke', self_id: '10001', sender_id: '20002', target_id: '10001' }),
    true,
  );

  // Extended rich card segments (XML, redPacket, calendar, location, markdown+button, forward preview)
  const richSummary = extractSegmentsSummary([
    { type: 'xml', data: { content: '<msg serviceID="1" brief="[分享] XML卡"><item><title>XML标题</title></item></msg>' } },
    { type: 'redPacket', data: { title: '新年快乐' } },
    { type: 'location', data: { name: '故宫', address: '北京', lat: 39.9163, lng: 116.3972 } },
    { type: 'forward', data: { id: 'native:55', xmlContent: '<msg serviceID="35" brief="[聊天记录]"><item><title>群聊记录</title></item><summary>查看2条转发消息</summary></msg>' } },
  ]);
  assert.ok(richSummary.text.includes('XML标题'));
  assert.ok(richSummary.text.includes('[红包：新年快乐]'));
  assert.ok(richSummary.text.includes('故宫'));
  assert.ok(richSummary.text.includes('native:55'));
  assert.ok(richSummary.mediaKinds.includes('card'));
  assert.ok(richSummary.mediaKinds.includes('forward'));
});

test('QQChannel enforces allowlist, outbound-guard, reply ref resolution, history ack, and poke', async () => {
  const baseCfg = loadConfig(ROOT);
  const cfg = {
    ...baseCfg,
    activeRole: '小热狗',
    qq: {
      ...baseCfg.qq,
      enabled: true,
      ownerQQ: '20002',
      allow: { private: ['20002'], groups: ['88888'] },
      sendDelayPerCharMs: 0,
    },
  };
  const transport = new FakeTransport();
  const channel = new QQChannel({
    rootDir: ROOT,
    getConfig: () => cfg,
    getSecrets: () => ['top-secret-token-1234567890'],
    transport,
    openReminders: () => openNativeReminders(':memory:'),
  });
  await channel.start();
  transport.emit('open');

  const received: unknown[] = [];
  channel.on('incoming', (ev) => received.push(ev));

  // Unlisted group is ignored
  transport.emit('group', {
    self_id: '10001',
    group_id: '99999',
    user_id: '20002',
    message_id: 'm0',
    time: 1750000000,
    message: [{ type: 'text', data: { text: 'should drop' } }],
  });
  assert.equal(received.length, 0);

  // Allowed group message with @self
  transport.emit('group', {
    self_id: '10001',
    group_id: '88888',
    user_id: '20002',
    message_id: '7001',
    time: 1750000000,
    message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: '在吗' } }],
  });
  assert.equal(received.length, 1);

  // Outbound guard rejects secrets and Markdown before touching transport
  await assert.rejects(
    () => channel.sendMessage({ key: 'group:88888', messages: '泄露 top-secret-token-1234567890' }),
    /敏感凭据/,
  );
  await assert.rejects(
    () => channel.sendMessage({ key: 'group:88888', messages: '带 **粗体** 不行' }),
    /纯文本/,
  );
  assert.equal(transport.sent.length, 0);

  // Valid multi-bubble plain text with seq:1 reply reference (autoAt enabled by default in group)
  const sendRes = await channel.sendMessage({
    key: 'group:88888',
    messages: ['在的！', '啥事呀'],
    replyToMessageId: 'seq:1',
  });
  assert.equal(sendRes.sent, 2);
  assert.equal(transport.sent.length, 2);
  assert.deepEqual(transport.sent[0].segments[0], { type: 'reply', data: { id: '7001', autoAt: true } });

  // Group reply with autoAtReply=false omits autoAt; reply + explicit atUserIds only mentions explicit targets
  await channel.sendMessage({ key: 'group:88888', messages: '仅引用', replyToMessageId: 'seq:1', autoAtReply: false });
  assert.deepEqual(transport.sent[2].segments[0], { type: 'reply', data: { id: '7001' } });

  const replyAtRes = await channel.sendMessage({
    key: 'group:88888',
    messages: '哥哥就这个',
    replyToMessageId: 'seq:1',
    atUserIds: ['20003', '10001'],
  });
  assert.deepEqual(replyAtRes.mentionedUserIds, ['20003']);
  assert.deepEqual(transport.sent[3].segments, [
    { type: 'reply', data: { id: '7001' } },
    { type: 'at', data: { qq: '20003' } },
    { type: 'text', data: { text: ' 哥哥就这个' } },
  ]);

  // Bare direct @ (optional text) & multi-@ with spaces
  await channel.sendMessage({ key: 'group:88888', atUserIds: ['20002'] });
  assert.deepEqual(transport.sent[4].segments, [
    { type: 'at', data: { qq: '20002' } },
    { type: 'text', data: { text: ' ' } },
  ]);

  await channel.sendMessage({ key: 'group:88888', atUserIds: ['20002', '20003'], messages: '走吗' });
  assert.deepEqual(transport.sent[5].segments, [
    { type: 'at', data: { qq: '20002' } },
    { type: 'text', data: { text: ' ' } },
    { type: 'at', data: { qq: '20003' } },
    { type: 'text', data: { text: ' 走吗' } },
  ]);

  // Reject @all, >3 targets, and private chat @
  await assert.rejects(() => channel.sendMessage({ key: 'group:88888', atUserIds: ['all'], messages: '通知' }), /全体/);
  await assert.rejects(() => channel.sendMessage({ key: 'group:88888', atUserIds: ['20001', '20002', '20003', '20004'], messages: 'hi' }), /最多同时/);
  await assert.rejects(() => channel.sendMessage({ key: 'private:20002', atUserIds: ['20002'], messages: 'hi' }), /私聊不支持/);

  // History read clears unread reminders
  transport.historyRows = [
    { message_id: '7001', user_id: '20002', time: 1750000000, message: [{ type: 'text', data: { text: '在吗' } }] },
  ];
  const hist = await channel.getHistory({ key: 'group:88888', count: 10 });
  assert.equal(hist.count, 1);
  const convs = channel.listConversations({ onlyUnread: true }) as { total: number };
  assert.equal(convs.total, 0);

  // Poke validation & execution
  await assert.rejects(() => channel.sendPoke({ key: 'group:88888' }), /targetUserId/);
  await channel.sendPoke({ key: 'group:88888', targetUserId: '20002' });
  assert.equal(transport.pokes.length, 1);
  assert.equal(transport.pokes[0].targetUserId, '20002');

  channel.stop();
});

test('qq stdio MCP server responds to initialize and exposes the 22 QQ, media, card, and social-request MCP tools', async () => {
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'qq', 'mcp-server.ts')], {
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

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP timeout')), 5000);
    const check = setInterval(() => {
      if (replies.length >= 2) {
        clearInterval(check);
        clearTimeout(timer);
        resolve();
      }
    }, 30);
  });

  child.kill();
  const init = replies.find((r) => r.id === 1)?.result as Record<string, unknown>;
  assert.equal((init.serverInfo as Record<string, unknown>).name, 'qq');
  const list = replies.find((r) => r.id === 2)?.result as { tools: Array<{ name: string }> };
  assert.deepEqual(
    list.tools.map((t) => t.name),
    [
      'qq_status',
      'qq_list_conversations',
      'qq_get_conversation_history',
      'qq_send_message',
      'qq_view_local_image',
      'qq_send_image',
      'qq_send_poke',
      'qq_get_group_members',
      'qq_get_message_images',
      'qq_get_image_detail',
      'qq_get_message_audio',
      'qq_get_message_video',
      'qq_get_forward_msg',
      'qq_list_stickers',
      'qq_get_sticker_image',
      'qq_send_sticker',
      'qq_list_friend_requests',
      'qq_handle_friend_request',
      'qq_list_group_invites',
      'qq_handle_group_invite',
      'qq_get_card_detail',
      'qq_list_card_templates',
      'qq_send_card',
    ],
  );
});

test('foreground QQ recall preserves the other conversation’s unread reminder and queued wake', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-history-recall-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const cfg = loadConfig(rootDir);
  cfg.qq.enabled = true;
  cfg.qq.ownerQQ = '20002';
  cfg.qq.allow = { private: ['20002'], groups: ['88888'] };
  const getConfig = () => cfg;
  const group: RawQQMessage = {
    group_id: '88888', self_id: '10001', user_id: '30003', message_id: '7011', time: 1750000000,
    message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: '群里有新消息' } }],
  };
  const dm: RawQQMessage = {
    self_id: '10001', user_id: '20002', message_id: '7012', time: 1750000001,
    message: [{ type: 'text', data: { text: '私聊有新消息' } }],
  };
  for (const [first, second] of [[group, dm], [dm, group]]) {
    const source = first === group ? 'group:88888' : 'private:20002';
    const target = second === group ? 'group:88888' : 'private:20002';
    await t.test(source + ' → ' + target, async t => {
      const transport = new FakeTransport();
      const channel = new QQChannel({ rootDir, getConfig, getSecrets: () => [], transport,
        openReminders: () => openNativeReminders(':memory:') });
      const turns: string[] = [];
      const pages: Array<{ readOnly?: boolean; messages: Array<{ messageId: string; new: boolean }> }> = [];
      const runtime: RuntimeLike = Object.assign(new EventEmitter(), {
        getStatus: () => ({ state: 'ready' as const, roleName: '测试' }),
        async sendPrompt() {
          const scope = scheduler.getActiveSourceScope();
          turns.push(scope);
          if (scope === source) {
            transport.historyRows = [second];
            transport.emit(second === group ? 'group' : 'private', second);
            await assert.rejects(() => read('group:99999'), /不在允许名单内/);
            await read(target, '&messageId=seq:1&count=1');
            await read(target);
          } else {
            await read(scope);
          }
        },
      });
      const scheduler = new AttentionScheduler({ getConfig, channel, runtime, decisionGate: new DecisionGate({ getConfig }) });
      async function read(key: string, query = '') {
        const req: Partial<IncomingMessage> = { method: 'GET', headers: { 'x-mcp-actor': 'foreground' } };
        await handleQQRoutes(req as IncomingMessage,
          {} as ServerResponse, new URL('http://localhost/api/qq/history?key=' + key + query), {
            rootDir, getConfig, setConfig() {}, scheduler, qqChannel: channel, readJsonBody: async () => ({}),
            sendJson: (_, code, data) => { assert.equal(code, 200); pages.push(data as typeof pages[number]); },
          });
      }
      t.after(() => { scheduler.stop(); channel.stop(); });
      await channel.start();
      transport.emit('open');
      scheduler.start();
      transport.emit(first === group ? 'group' : 'private', first);
      assert.equal(await scheduler.flush(), true);
      assert.equal(channel.getUnreadCount(target), 1);
      assert.deepEqual(scheduler.getStatus().pendingKeys, [target]);
      assert.equal(await scheduler.flush(), true);
      assert.deepEqual(turns, [source, target]);
      assert.equal(channel.getUnreadCount(target), 0);
      assert.deepEqual(pages.map(page => Boolean(page.readOnly)), [true, true, false]);
      for (const page of pages) {
        assert.equal(page.messages[0].messageId, 'id:' + second.message_id);
        assert.equal(page.messages[0].new, true);
      }
    });
  }
});

test('cross-scope recall keeps a private three-page cursor and media refs only for this turn', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-recall-pages-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.enabled = true;
  cfg.qq.allow = { private: ['20002'], groups: ['88888'] };
  const getConfig = () => cfg;
  const key = 'group:88888';
  const transport = new FakeTransport();
  const channel = new QQChannel({ rootDir, getConfig, getSecrets: () => [], transport,
    openReminders: () => openNativeReminders(':memory:') });
  type Page = { readOnly: boolean; nextAnchorMessageId?: string; olderUnreadCount?: number;
    messages: Array<{ messageId: string; seq?: number; new: boolean }> };
  const pages: Page[] = [];
  let mediaId: string | undefined;
  transport.getHistory = async params => {
    const start = params?.anchorId ? transport.historyRows.findIndex(row => row.message_id === params.anchorId) : 0;
    return transport.historyRows.slice(start, start + (params?.count ?? 0));
  };
  const runtime: RuntimeLike = Object.assign(new EventEmitter(), {
    getStatus: () => ({ state: 'ready' as const, roleName: 'test' }),
    async sendPrompt() {
      for (let i = 0; i < 3; i++) {
        const anchor = pages.at(-1)?.nextAnchorMessageId;
        const req: Partial<IncomingMessage> = {method:'GET', headers:{'x-mcp-actor':'foreground'}};
        await handleQQRoutes(req as IncomingMessage,
          {} as ServerResponse, new URL('http://localhost/api/qq/history?key=' + key + (anchor ? '&messageId=' + anchor : '')), {
            rootDir, getConfig, setConfig() {}, scheduler, qqChannel: channel, readJsonBody: async () => ({}),
            sendJson: (_, code, data) => { assert.equal(code, 200); pages.push(data as Page); },
          });
      }
      assert.equal(channel.getUnreadCount(key),94);
      const next = await channel.getHistory({key});
      assert.equal(next.olderUnreadCount,54);
      // Evict the second page from the live buffer while the recall cursor still holds it.
      for (let i = 1; i <= 500; i++) {
        transport.emit('group',{group_id:'88888',self_id:'10001',user_id:'30003',message_id:String(90000+i),
          time:1750000100+i,message:[{type:'text',data:{text:'new-'+i}}]});
      }
      mediaId = channel.getMediaHost().resolveRef(key, 'seq:' + pages[1].messages[1].seq);
      return {stopReason:'canceled'};
    },
  });
  const scheduler = new AttentionScheduler({ getConfig, channel, runtime, decisionGate: new DecisionGate({ getConfig }) });
  t.after(() => { scheduler.stop(); channel.stop(); fs.rmSync(rootDir,{recursive:true,force:true}); });
  await channel.start();
  transport.emit('open');
  for (let i = 1; i <= 94; i++) {
    const msg = {group_id:'88888',self_id:'10001',user_id:'30003',message_id:String(70000+i),time:1750000000+i,
      message:[{type:'text',data:{text:'msg-'+i}}]};
    transport.historyRows.unshift(msg);
    transport.emit('group',msg);
  }
  scheduler.start();
  transport.emit('private',{self_id:'10001',user_id:'20002',message_id:'80001',time:1750000100,
    message:[{type:'text',data:{text:'hello'}}]});
  assert.equal(await scheduler.flush(),true);
  assert.ok(pages.every(p => p.readOnly));
  assert.deepEqual(pages.map(p => p.olderUnreadCount ?? 0), [54,15,0]);
  const fresh = pages.flatMap(p => p.messages.filter(m => m.new));
  assert.equal(fresh.length,94);
  assert.equal(new Set(fresh.map(m=>m.messageId)).size,94);
  const media = pages[1].messages[1];
  assert.equal(mediaId,media.messageId.slice(3));
  assert.throws(() => channel.getMediaHost().resolveRef(key,'seq:' + media.seq), /找不到/);
});

test('WebUI QQ config & provider routes persist settings, hot-toggle QQChannel, and never echo API keys', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-routes-'));
  let cfg: CompanionConfig = loadConfig(tmpDir);
  const transport = new FakeTransport();
  let connectedCount = 0;
  let closedCount = 0;
  transport.connect = async () => { connectedCount += 1; };
  transport.close = () => { closedCount += 1; };

  const channel = new QQChannel({
    rootDir: tmpDir,
    getConfig: () => cfg,
    getSecrets: () => [],
    transport,
    openReminders: () => openNativeReminders(':memory:'),
  });

  async function invoke(method: string, route: string, body: Record<string, unknown> = {}) {
    let status = 0;
    let data: Record<string, unknown> = {};
    const handled = await handleQQRoutes(
      { method } as IncomingMessage,
      {} as ServerResponse,
      new URL(`http://127.0.0.1:3200${route}`),
      {
        rootDir: tmpDir,
        getConfig: () => cfg,
        setConfig: (next) => { cfg = next; },
        qqChannel: channel,
        readJsonBody: async () => body,
        sendJson: (_res, code, payload) => {
          status = code;
          data = payload as Record<string, unknown>;
        },
      },
    );
    return { handled, status, data };
  }

  // Save QQ config (including optional cardSignUrl) and hot-start QQChannel
  const r1 = await invoke('POST', '/api/qq/config', {
    enabled: true,
    ownerQQ: '20002',
    allow: { groups: '88888, 99999', private: '20002' },
    attentionKeywords: '小狗, 出来玩',
    cardSignUrl: 'https://sign.example.com/ark',
    reminders: { groupActivity: true },
  });
  assert.equal(r1.status, 200);
  assert.equal(connectedCount, 1);
  assert.deepEqual(cfg.qq.allow.groups, ['88888', '99999']);
  assert.equal(cfg.qq.cardSignUrl, 'https://sign.example.com/ark');
  assert.equal(cfg.qq.reminders.groupActivity, true);

  await assert.rejects(() => invoke('POST', '/api/qq/config', { cardSignUrl: 'javascript:alert(1)' }), /http\/https/);

  // Hot-stop QQChannel when toggled off
  const r2 = await invoke('POST', '/api/qq/config', { enabled: false });
  assert.equal(r2.status, 200);
  assert.equal(closedCount, 1);

  // Upsert custom provider and ensure raw apiKey is saved to config.json but never returned in response
  const secretKey = 'sk-secret-provider-key-99999999';
  const r3 = await invoke('POST', '/api/providers', {
    id: 'my-fast-llm',
    name: 'My Fast LLM',
    preset: 'custom',
    baseUrl: 'https://api.example.com/v1',
    apiKey: secretKey,
  });
  assert.equal(r3.status, 200);
  assert.ok(!JSON.stringify(r3.data).includes(secretKey));
  const saved = loadConfig(tmpDir);
  assert.equal(saved.llmProviders.providers.find((p) => p.id === 'my-fast-llm')?.apiKey, secretKey);

  // Delete provider cleanly
  const r4 = await invoke('POST', '/api/providers/delete', { id: 'my-fast-llm' });
  assert.equal(r4.status, 200);
  assert.equal(cfg.llmProviders.providers.some((p) => p.id === 'my-fast-llm'), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('QQChannel social requests dedupe metadata-only events, validate list/handle flags, and merge invite cards', async () => {
  const baseCfg = loadConfig(ROOT);
  const cfg = {
    ...baseCfg,
    qq: {
      ...baseCfg.qq,
      enabled: true,
      ownerQQ: '20002',
      allow: { private: ['20002'], groups: ['88888'] },
      sendDelayPerCharMs: 0,
    },
  };
  const transport = new FakeTransport();
  transport.friendRequests = [
    { flag: 'native:u_30003:111', user_id: '30003', nickname: '申请人昵称', comment: '我是群友小明', group_id: '88888', time: 1750000100 },
    { flag: 'native:u_20002:222', user_id: '20002', nickname: '号主', comment: '', time: 1750000050 },
  ];
  transport.groupInvites = [
    { flag: 'native:777001:4242', group_id: '777001', group_name: '测试新群', user_id: '20003', nickname: '邀请人', comment: '一起来玩', time: 1750000200 },
  ];
  transport.inviteCards = [
    {
      message_id: 'card-1',
      user_id: '20004',
      time: 1750000300,
      data: JSON.stringify({
        app: 'com.tencent.groupinvite',
        view: 'invite',
        data: { jumpUrl: 'mqqapi://group/invite_join?groupcode=888001&groupname=CardClub&msgseq=99&senderuin=20004' },
      }),
    },
    {
      message_id: 'card-2',
      user_id: '20005',
      time: 1750000400,
      data: JSON.stringify({
        app: 'com.tencent.groupinvite',
        view: 'invite',
        data: { jumpUrl: 'mqqapi://group/invite_join?groupcode=88888&msgseq=7&senderuin=20005' },
      }),
    },
  ];
  const channel = new QQChannel({
    rootDir: ROOT,
    getConfig: () => cfg,
    getSecrets: () => ['top-secret-token-1234567890'],
    transport,
    openReminders: () => openNativeReminders(':memory:'),
  });
  await channel.start();
  transport.emit('open');

  const socialEvents: Array<Record<string, unknown>> = [];
  channel.on('social_request', (ev: unknown) => socialEvents.push(ev as Record<string, unknown>));
  const requestEv = {
    post_type: 'request',
    request_type: 'friend',
    flag: 'native:u_30003:111',
    user_id: '30003',
    nickname: '不应外泄的昵称',
    comment: '不应外泄的验证留言',
    time: 1750000100,
  };
  transport.emit('request:friend', requestEv);
  transport.emit('request:friend', requestEv);
  assert.equal(socialEvents.length, 1);
  assert.equal(socialEvents[0].kind, 'friend');
  assert.equal(socialEvents[0].userId, '30003');
  assert.ok(!JSON.stringify(socialEvents).includes('不应外泄'));

  const list = await channel.listFriendRequests();
  assert.equal(list.count, 2);
  const ownerEntry = list.requests.find((r) => r.userId === '20002');
  assert.equal(ownerEntry?.isOwner, true);
  assert.equal(list.requests.find((r) => r.userId === '30003')?.sourceGroupId, '88888');

  await assert.rejects(
    channel.handleFriendRequest({ flag: 'native:u_forged:999', approve: true }),
    /未找到对应的 QQ 好友申请/,
  );
  await assert.rejects(
    channel.handleFriendRequest({ flag: 'native:u_30003:111', approve: true, remark: 'x'.repeat(65) }),
    /长度不能超过 64/,
  );
  await assert.rejects(
    channel.handleFriendRequest({ flag: 'native:u_30003:111', approve: true, remark: '含 top-secret-token-1234567890' }),
    /敏感凭据/,
  );

  const handled = await channel.handleFriendRequest({ flag: 'native:u_30003:111', approve: true, remark: '小群友' });
  assert.equal(handled.status, 'approved');
  assert.deepEqual(transport.handledFriends, [
    { flag: 'native:u_30003:111', user_id: '30003', approve: true, remark: '小群友' },
  ]);
  await assert.rejects(
    channel.handleFriendRequest({ flag: 'native:u_30003:111', approve: true }),
    /未找到对应的 QQ 好友申请/,
  );

  const invites = await channel.listGroupInvites();
  const flags = invites.invites.map((i) => i.flag);
  assert.ok(flags.includes('native:777001:4242'));
  assert.ok(flags.includes('native-card:888001:99'));
  assert.ok(!flags.some((f) => String(f).includes('88888')), 'already-joined group card must be filtered');
  const cardInvite = invites.invites.find((i) => i.flag === 'native-card:888001:99');
  assert.equal(cardInvite?.groupName, 'CardClub');
  assert.equal(cardInvite?.source, 'card');

  await assert.rejects(
    channel.handleGroupInvite({ flag: 'native:777001:9999', approve: true }),
    /未找到对应的 QQ 群邀请/,
  );
  const handledInvite = await channel.handleGroupInvite({ groupId: '777001', approve: false, reason: '不熟' });
  assert.equal(handledInvite.status, 'rejected');
  assert.deepEqual(transport.handledInvites, [
    { flag: 'native:777001:4242', group_id: '777001', approve: false, reason: '不熟' },
  ]);
  channel.stop();
});

test('QQChannel.getHistory incrementally trims seen overlap & unchanged people profiles and resets on compaction/TTL', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-hist-opt-'));
  try {
    const baseCfg = loadConfig(ROOT);
    const cfg = {
      ...baseCfg,
      qq: { ...baseCfg.qq, enabled: true, ownerQQ: '20002', allow: { private: ['20002'], groups: ['88888'] } },
    };
    let clock = 1_750_000_000_000;
    const requestedCounts: number[] = [];
    const transport = new FakeTransport();
    transport.getHistory = async (params?: { count: number }) => {
      if (params) requestedCounts.push(params.count);
      return transport.historyRows;
    };
    const memoryStore = new MemoryStore({ rootDir: tmpDir, dbPath: ':memory:', getConfig: () => cfg });
    memoryStore.writeDoc('person:20002', '---\nname: 号主哥哥\nrelation: 主人\n---\n# 人物笔记：20002\n\n## 基本印象\n\n喜欢折腾\n');

    let observedCalls = 0;
    const channel = new QQChannel({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getSecrets: () => [],
      transport,
      openReminders: () => openNativeReminders(':memory:'),
      resolvePeople: (params) => memoryStore.resolvePeopleForMessages(params),
      observeCardSegments: (segs) => {
        if (segs?.some((s) => s.type === 'card')) observedCalls += 1;
      },
      now: () => clock,
    });
    await channel.start();
    transport.emit('open');

    // Initial read (DESC newest-first like NTQQ DB): default count = 12, full messages + full people profile
    transport.historyRows = [
      { message_id: 'm4', user_id: '20002', time: 1750000040, message: [{ type: 'text', data: { text: '第四条' } }] },
      { message_id: 'm3', user_id: '20002', time: 1750000030, message: [{ type: 'text', data: { text: '第三条' } }] },
      { message_id: 'm2', user_id: '20002', time: 1750000020, message: [{ type: 'text', data: { text: '第二条' } }] },
      { message_id: 'm1', user_id: '20002', time: 1750000010, message: [{ type: 'text', data: { text: '第一条' } }] },
    ];
    const h1 = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      omittedSeen?: number;
      people?: Record<string, unknown>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[0], 12);
    assert.equal(h1.count, 4);
    assert.equal(h1.omittedSeen, undefined);
    assert.ok(h1.people?.['20002']);

    // 1 minute later, 1 new message arrives; default count shrinks to 3, and explicit count=8 still trims to [m5, m4] + omits unchanged people
    clock += 60_000;
    transport.emit('group', {
      self_id: '10001',
      group_id: '88888',
      user_id: '20002',
      message_id: 'm5',
      time: 1750000050,
      message: [{ type: 'at', data: { qq: '10001' } }, { type: 'text', data: { text: '第五条' } }],
    });
    const list1 = channel.listConversations({ onlyUnread: true }) as { conversations: Array<{ suggestedReadCount: number }> };
    assert.equal(list1.conversations[0].suggestedReadCount, 8);

    transport.historyRows = [
      { message_id: 'm5', user_id: '20002', time: 1750000050, message: [{ type: 'text', data: { text: '第五条' } }] },
      ...transport.historyRows,
    ];
    const pending = await channel.prepareHistory({ key: 'group:88888', count: 8 });
    assert.equal(channel.getUnreadCount('group:88888'), 1);
    const retry = await channel.prepareHistory({ key: 'group:88888', count: 8 });
    assert.deepEqual(pending.payload, retry.payload);
    retry.confirm();
    retry.confirm();
    assert.equal(channel.getUnreadCount('group:88888'), 0);
    const h2 = retry.payload as {
      count: number;
      omittedSeen?: number;
      people?: Record<string, unknown>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(h2.count, 2);
    assert.equal(h2.omittedSeen, 3);
    assert.deepEqual(
      h2.messages.map((m) => m.messageId),
      ['id:m5', 'id:m4'],
    );
    assert.equal(h2.people, undefined);

    // Updating person's header metadata immediately re-emits their updated people entry on next read
    memoryStore.writeDoc('person:20002', '---\nname: 哥哥\nrelation: 主人\n---\n# 人物笔记：20002\n\n## 基本印象\n\n刚换了中转\n');
    clock += 30_000;
    transport.historyRows = [
      { message_id: 'm6', user_id: '20002', time: 1750000060, message: [{ type: 'text', data: { text: '第六条' } }] },
      ...transport.historyRows,
    ];
    const h3 = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      omittedSeen?: number;
      people?: Record<string, { name?: string; hasNote?: boolean }>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts.at(-1), 8);
    assert.deepEqual(
      h3.messages.map((m) => m.messageId),
      ['id:m6', 'id:m5'],
    );
    assert.equal(h3.people?.['20002']?.name, '哥哥');
    assert.equal(h3.people?.['20002']?.hasNote, true);

    // includeSeen=true returns full un-trimmed page & people
    const h4 = (await channel.getHistory({ key: 'group:88888', count: 6, includeSeen: true })) as {
      count: number;
      omittedSeen?: number;
      people?: Record<string, unknown>;
    };
    assert.equal(h4.count, 6);
    assert.equal(h4.omittedSeen, undefined);
    assert.ok(h4.people?.['20002']);

    // Context reset (e.g. after /compact) invalidates dedup caches so next read returns fresh window + full people
    channel.resetReadContextCache();
    const h5 = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      omittedSeen?: number;
      people?: Record<string, unknown>;
    };
    assert.equal(requestedCounts.at(-1), 12);
    assert.equal(h5.count, 6);
    assert.equal(h5.omittedSeen, undefined);
    assert.ok(h5.people?.['20002']);

    // Advancing clock past 31 minutes expires both history & people caches naturally
    clock += 31 * 60_000;
    const h6 = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      omittedSeen?: number;
      people?: Record<string, unknown>;
    };
    assert.equal(requestedCounts.at(-1), 12);
    assert.equal(h6.count, 6);
    assert.equal(h6.omittedSeen, undefined);
    assert.ok(h6.people?.['20002']);

    // Anchored read targeting the latest incoming message clears unreadCount cleanly (prevents stuck 500 unread)
    transport.emit('group', {
      self_id: '10001',
      group_id: '88888',
      user_id: '20002',
      message_id: '70007',
      time: 1750000070,
      message: [{ type: 'text', data: { text: '第七条' } }],
    });
    assert.equal(channel.getUnreadCount('group:88888'), 1);
    transport.historyRows = [
      { message_id: '70007', user_id: '20002', time: 1750000070, message: [{ type: 'text', data: { text: '第七条' } }] },
      { message_id: '70002', user_id: '20002', time: 1750000020, message: [{ type: 'text', data: { text: '第二条' } }] },
      { message_id: '70001', user_id: '20002', time: 1750000010, message: [{ type: 'text', data: { text: '第一条' } }] },
    ];
    await channel.getHistory({ key: 'group:88888', messageId: 'id:70007', count: 8 });
    assert.equal(channel.getUnreadCount('group:88888'), 0);

    // Anchored read of an OLDER message must NOT clear newer unread messages
    transport.emit('group', {
      self_id: '10001',
      group_id: '88888',
      user_id: '20002',
      message_id: '70008',
      time: 1750000080,
      message: [{ type: 'text', data: { text: '第八条' } }],
    });
    assert.equal(channel.getUnreadCount('group:88888'), 1);
    transport.historyRows = [
      { message_id: '70002', user_id: '20002', time: 1750000020, message: [{ type: 'text', data: { text: '第二条' } }] },
      { message_id: '70001', user_id: '20002', time: 1750000010, message: [{ type: 'text', data: { text: '第一条' } }] },
    ];
    await channel.getHistory({ key: 'group:88888', messageId: 'id:70002', count: 2 });
    assert.equal(channel.getUnreadCount('group:88888'), 1);

    // Enriches numeric-only reader rows in getHistory & readScopeMessagesSince via in-memory group member / friend cache
    let memberListFetches = 0;
    transport.getGroupMemberList = async () => {
      memberListFetches += 1;
      return [
        { user_id: '20002', nickname: '号主昵称', card: '大哥哥' },
        { user_id: '20009', nickname: '氖龙本体', card: '' },
      ];
    };
    transport.getHistoryRange = async () => [
      {
        message_id: '70010',
        user_id: '20009',
        time: 1750000100,
        sender: { user_id: '20009' },
        message: [
          {
            type: 'reply',
            data: {
              id: '70009',
              source: {
                message_id: '70009',
                user_id: '20002',
                time: 1750000095,
                sender: { user_id: '20002' },
                message: [{ type: 'text', data: { text: '早安' } }],
              },
            },
          },
          { type: 'text', data: { text: '来啦' } },
        ],
      },
    ];
    const rangeRows = await channel.readScopeMessagesSince('group:88888', { afterUnixSec: 1750000090 }, 20);
    assert.equal(rangeRows.length, 1);
    assert.equal(rangeRows[0].message.sender, '氖龙本体');
    assert.equal(rangeRows[0].message.replyTo?.sender, '大哥哥');
    assert.equal(memberListFetches, 1);
    // Second call within 15 min TTL hits in-memory cache without re-fetching
    const hNamed = (await channel.getHistory({ key: 'group:88888', count: 2, includeSeen: true })) as {
      messages: Array<{ sender: string }>;
    };
    assert.equal(hNamed.messages[0].sender, '大哥哥');
    assert.equal(memberListFetches, 1);
    assert.equal(channel.getScopeDisplayName('group:88888'), '测试群');
    assert.equal(channel.getKnownUserDisplayName('20009'), '氖龙本体');

    // Card segment observation fires on live incoming event, history read, and night range scan
    const sampleCardSeg: QQSegment = {
      type: 'card',
      data: { data: JSON.stringify({ app: 'com.tencent.structmsg', view: 'news', meta: { news: { title: 't', jumpUrl: 'https://example.com' } } }) },
    };
    transport.emit('group', {
      self_id: '10001',
      group_id: '88888',
      user_id: '20002',
      message_id: '70099',
      time: 1750000200,
      message: [sampleCardSeg],
    });
    assert.equal(observedCalls, 1);
    transport.historyRows = [{ message_id: '70099', user_id: '20002', time: 1750000200, message: [sampleCardSeg] }];
    await channel.getHistory({ key: 'group:88888', count: 1, includeSeen: true });
    assert.equal(observedCalls, 2);
    transport.getHistoryRange = async () => [{ message_id: '70099', user_id: '20002', time: 1750000200, message: [sampleCardSeg] }];
    await channel.readScopeMessagesSince('group:88888', { afterUnixSec: 1750000150 }, 10);
    assert.equal(observedCalls, 3);

    channel.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QQChannel.getHistory supports partial anchored read-ack without unread snowballing and preserves older-anchor contract across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-partial-ack-'));
  try {
    const baseCfg = loadConfig(ROOT);
    const cfg = {
      ...baseCfg,
      qq: { ...baseCfg.qq, enabled: true, ownerQQ: '20002', allow: { private: ['20002'], groups: ['88888'] } },
    };
    let clock = 1_760_000_000_000;
    const reminderDbPath = path.join(tmpDir, 'reminders.sqlite');
    const transport = new FakeTransport();

    const makeChannel = (tr: FakeTransport) =>
      new QQChannel({
        rootDir: tmpDir,
        getConfig: () => cfg,
        getSecrets: () => [],
        transport: tr,
        openReminders: () => openNativeReminders(reminderDbPath),
        now: () => clock,
      });

    const channel = makeChannel(transport);
    await channel.start();
    transport.emit('open');

    // 3 messages arrive (m3 is a direct @self wake); during thinking, m4 (normal) and m5 (@self) arrive
    const emitMsg = (tr: FakeTransport, id: string, sec: number, text: string, atSelf = false) => {
      tr.emit('group', {
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: id,
        time: sec,
        message: [
          ...(atSelf ? [{ type: 'at', data: { qq: '10001' } }] : []),
          { type: 'text', data: { text } },
        ],
      });
    };
    emitMsg(transport, '80001', 1760000010, '第一句');
    emitMsg(transport, '80002', 1760000020, '第二句');
    emitMsg(transport, '80003', 1760000030, '喊你呢', true);
    emitMsg(transport, '80004', 1760000040, '思考期新来一句');
    emitMsg(transport, '80005', 1760000050, '又喊你一句', true);
    assert.equal(channel.getUnreadCount('group:88888'), 5);

    // Anchored read at m3 while latest is m5 must partially ack m1..m3 (leaving unreadCount=2, newerUnreadCount=2)
    transport.historyRows = [
      { message_id: '80003', user_id: '20002', time: 1760000030, message: [{ type: 'text', data: { text: '喊你呢' } }] },
      { message_id: '80002', user_id: '20002', time: 1760000020, message: [{ type: 'text', data: { text: '第二句' } }] },
      { message_id: '80001', user_id: '20002', time: 1760000010, message: [{ type: 'text', data: { text: '第一句' } }] },
    ];
    const partial = (await channel.getHistory({ key: 'group:88888', messageId: 'id:80003', count: 10 })) as {
      count: number;
      newerUnreadCount?: number;
      previousHandledAgo?: string;
    };
    assert.equal(partial.count, 3);
    assert.equal(partial.newerUnreadCount, 2);
    assert.equal(channel.getUnreadCount('group:88888'), 2);
    const convAfterPartial = channel.listConversations({ onlyUnread: true }) as {
      conversations: Array<{ unreadCount: number; reminderCount: number }>;
    };
    assert.equal(convAfterPartial.conversations[0].unreadCount, 2);
    assert.equal(convAfterPartial.conversations[0].reminderCount, 1);

    // Subsequent latest read within 15m reuses seenInContextIds populated by partial ack and trims m1/m2
    clock += 15_000;
    transport.historyRows = [
      { message_id: '80005', user_id: '20002', time: 1760000050, message: [{ type: 'text', data: { text: '又喊你一句' } }] },
      { message_id: '80004', user_id: '20002', time: 1760000040, message: [{ type: 'text', data: { text: '思考期新来一句' } }] },
      { message_id: '80003', user_id: '20002', time: 1760000030, message: [{ type: 'text', data: { text: '喊你呢' } }] },
      { message_id: '80002', user_id: '20002', time: 1760000020, message: [{ type: 'text', data: { text: '第二句' } }] },
      { message_id: '80001', user_id: '20002', time: 1760000010, message: [{ type: 'text', data: { text: '第一句' } }] },
    ];
    const catchup = (await channel.getHistory({ key: 'group:88888' })) as {
      omittedSeen?: number;
      previousHandledAgo?: string;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(catchup.previousHandledAgo, '15s');
    assert.equal(catchup.omittedSeen, 2);
    const wire = JSON.parse(serializeModelData(catchup, clock));
    assert.deepEqual(wire.messages.map((m: Record<string, unknown>) => [m.messageId, m.new]),
      [['id:80003', false], ['id:80004', true], ['id:80005', true]]);
    assert.ok(wire.messages.every((m: object) => !('seq' in m) && !('ago' in m)));
    assert.deepEqual(
      catchup.messages.map((m) => m.messageId),
      ['id:80005', 'id:80004', 'id:80003'],
    );
    assert.equal(channel.getUnreadCount('group:88888'), 0);

    // Restart with the same persisted reminders DB (fresh transport): new message arrives, reading an older anchor must NOT clear it
    channel.stop();
    const transport2 = new FakeTransport();
    const restarted = makeChannel(transport2);
    await restarted.start();
    transport2.emit('open');
    emitMsg(transport2, '80006', 1760000060, '重启后新消息');
    assert.equal(restarted.getUnreadCount('group:88888'), 1);

    transport2.historyRows = [
      { message_id: '80002', user_id: '20002', time: 1760000020, message: [{ type: 'text', data: { text: '第二句' } }] },
      { message_id: '80001', user_id: '20002', time: 1760000010, message: [{ type: 'text', data: { text: '第一句' } }] },
    ];
    await restarted.getHistory({ key: 'group:88888', messageId: 'id:80002', count: 2 });
    assert.equal(restarted.getUnreadCount('group:88888'), 1);
    restarted.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function longHistoryFixture(t: test.TestContext, texts: string[]) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-long-history-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.enabled = true;
  cfg.qq.allow.groups = ['88888'];
  const key = 'group:88888';
  const transport = new FakeTransport();
  const channel = new QQChannel({ rootDir, getConfig: () => cfg, getSecrets: () => [], transport,
    openReminders: () => openNativeReminders(':memory:') });
  t.after(() => { channel.stop(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  const rows: RawQQMessage[] = texts.map((text, i) => ({
    group_id: '88888', self_id: '10001', user_id: '20002', message_id: String(71001 + i),
    time: 1760100000 + i, message: [{ type: 'text', data: { text } }],
  }));
  transport.getHistory = async ({ anchorId, reverseOrder, count } = { count: 40 }) => {
    const ordered = reverseOrder === false ? rows : [...rows].reverse();
    const start = anchorId ? ordered.findIndex(r => r.message_id === anchorId) : 0;
    return ordered.slice(start, start + count);
  };
  transport.getHistoryRange = async () => rows;
  await channel.start();
  transport.emit('open');
  for (const row of rows) transport.emit('group', row);
  return { channel, key };
}

test('QQ history keeps 8000 Unicode characters and identifies a clipped body in both readers', async t => {
  const exact = '文'.repeat(7999) + '🌱';
  const texts = ['中'.repeat(1115) + '结尾', exact + '末', exact];
  const { channel, key } = await longHistoryFixture(t, texts);
  const page = await channel.prepareHistory({ key, staged: true });
  const first = JSON.parse(serializeModelData(page.payload));
  assert.equal(Array.from(first.messages[0].text).length, 8000);
  assert.equal(first.messages[0].text, exact);
  assert.equal(first.messages[0].textTruncated, undefined);
  assert.equal(first.nextAnchorMessageId, 'id:71002');
  page.close();
  const readonly = await channel.inspectHistoryReadonly({ key });
  assert.equal(channel.getUnreadCount(key), 3);
  const manual = await channel.getHistory({ key, count: 3 });
  for (const data of [JSON.stringify(readonly), serializeModelData(manual)]) {
    const [short, clipped, full] = JSON.parse(data).messages;
    assert.equal(short.text, texts[0]);
    assert.equal(clipped.text, exact + '…');
    assert.equal(clipped.textTruncated, true);
    assert.equal(clipped.textLength, 8001);
    assert.equal(full.text, exact);
  }
  const scan = await channel.readScopeMessagesSince(key, { afterUnixSec: 1 });
  assert.equal(scan[1].message.text.length, 1201, 'nightly summaries keep their own preview budget');
});

test('an explicit QQ history count still returns all short messages that fit on the compact wire', async t => {
  const texts = Array.from({ length: 250 }, (_, i) => '短' + i);
  const { channel, key } = await longHistoryFixture(t, texts);
  const page = await channel.getHistory({ key, count: texts.length });
  assert.equal(page.count, texts.length);
  assert.ok(serializeModelData(page).length <= 28_000);
  assert.equal(page.nextAnchorMessageId, undefined);
});

test('long QQ history pages keep complete messages and a usable anchor before the MCP cutoff', async t => {
  const texts = Array.from({ length: 5 }, (_, i) => String(i) + '文'.repeat(7999));
  const { channel, key } = await longHistoryFixture(t, texts);
  for (const mode of ['foreground', 'readonly', 'range']) {
    const read = (anchor?: string) => mode === 'foreground'
      ? channel.getHistory({ key, count: 5, messageId: anchor })
      : channel.inspectHistoryReadonly({ key, count: 5, anchorMessageId: anchor,
          afterUnixSec: mode === 'range' ? 1 : undefined });
    const first = await read();
    assert.equal(first.truncatedByBudget, true);
    assert.ok(first.nextAnchorMessageId);
    const next = await read(String(first.nextAnchorMessageId));
    const ids = new Set<string>();
    for (const page of [first, next]) {
      const wire = mode === 'foreground' ? serializeModelData(page) : JSON.stringify(page);
      assert.ok(wire.length <= 28_000);
      for (const msg of JSON.parse(wire).messages) {
        assert.ok(!ids.has(msg.messageId));
        ids.add(msg.messageId);
        assert.equal(msg.text.length, 8000);
      }
    }
    assert.equal(ids.size, 5);
  }
});

test('QQChannel.getHistory enforces auto page cap (40), 14KB byte budget, pagination hints, pendingDirectReminders, and auto allowTrimSeen >= 20', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-budget-'));
  try {
    const baseCfg = loadConfig(ROOT);
    const cfg = {
      ...baseCfg,
      qq: { ...baseCfg.qq, enabled: true, ownerQQ: '20002', allow: { private: ['20002'], groups: ['88888'] } },
    };
    let clock = 1_760_100_000_000;
    const requestedCounts: number[] = [];
    const allRowsDesc: RawQQMessage[] = [];
    const transport = new FakeTransport();
    transport.getHistory = async (params?: { count: number; anchorId?: string; reverseOrder?: boolean }) => {
      const count = params?.count ?? 40;
      requestedCounts.push(count);
      if (params?.anchorId) {
        const idx = allRowsDesc.findIndex((r) => String(r.message_id) === params.anchorId);
        return idx >= 0 ? allRowsDesc.slice(idx, idx + count) : [];
      }
      return allRowsDesc.slice(0, count);
    };

    const channel = new QQChannel({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getSecrets: () => [],
      transport,
      openReminders: () => openNativeReminders(':memory:'),
      now: () => clock,
    });
    await channel.start();
    transport.emit('open');

    // Emit 55 unread messages with long bodies (~900 bytes each), with message #5 being a direct @self mention
    const longFiller = '这是一段活跃群聊里的超长测试内容用来验证单页字节预算不会触发截断落盘。'.repeat(12);
    for (let i = 1; i <= 55; i++) {
      const id = String(90000 + i);
      const isDirect = i === 5;
      const raw: RawQQMessage = {
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: id,
        time: 1760100000 + i,
        message: [
          ...(isDirect ? [{ type: 'at', data: { qq: '10001' } }] : []),
          { type: 'text', data: { text: `msg-${i} ${longFiller}` } },
        ],
      };
      transport.emit('group', raw);
      allRowsDesc.unshift(raw);
    }

    // Suggested read count is capped at 40 (no longer 500)
    const convs = channel.listConversations({ onlyUnread: true }) as {
      conversations: Array<{ unreadCount: number; suggestedReadCount: number }>;
    };
    assert.equal(convs.conversations[0].unreadCount, 55);
    assert.equal(convs.conversations[0].suggestedReadCount, 40);

    // Auto read enforces count=40, trims under 14KB UTF-8 budget, and surfaces structured pagination + pendingDirectReminders
    const page1 = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      truncatedByBudget?: boolean;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      pendingDirectReminders?: Array<{ messageId: string; seq: number; reason: string }>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[0], 40);
    assert.ok(page1.count >= 1 && page1.count < 40);
    assert.ok(Buffer.byteLength(serializeModelData(page1, clock), 'utf8') <= 14_000);
    assert.equal(page1.truncatedByBudget, true);
    assert.equal(page1.hasMoreUnread, true);
    assert.equal(page1.olderUnreadCount, 55 - page1.count);
    assert.equal(page1.nextAnchorMessageId, `id:${90055 - page1.count}`);
    assert.equal(page1.pendingDirectReminders?.length, 1);
    assert.equal(page1.pendingDirectReminders?.[0].messageId, 'id:90005');
    assert.equal(page1.pendingDirectReminders?.[0].reason, 'atMention');
    // Latest watermark cleared bulk idle unread, keeping only the 1 unshown direct reminder (not snowballing 55)
    assert.equal(channel.getUnreadCount('group:88888'), 1);

    // Following up on pendingDirectReminders[0].messageId reads and clears that buried direct reminder cleanly
    const buried = (await channel.getHistory({ key: 'group:88888', messageId: 'id:90005', count: 3 })) as {
      messages: Array<{ messageId: string }>;
    };
    assert.equal(buried.messages[0].messageId, 'id:90005');
    assert.equal(channel.getUnreadCount('group:88888'), 0);

    // Auto mode keeps allowTrimSeen active even when auto count >= 20 (e.g. 20 new short messages => count=24)
    allRowsDesc.length = 0;
    clock += 20_000;
    const baseShortRows: RawQQMessage[] = [];
    for (let i = 1; i <= 6; i++) {
      const r: RawQQMessage = {
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: String(91000 + i),
        time: 1760101000 + i,
        message: [{ type: 'text', data: { text: `old-${i}` } }],
      };
      baseShortRows.unshift(r);
    }
    allRowsDesc.push(...baseShortRows);
    await channel.getHistory({ key: 'group:88888' }); // marks 91001..91006 as seen

    clock += 30_000;
    for (let i = 1; i <= 20; i++) {
      const r: RawQQMessage = {
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: String(92000 + i),
        time: 1760102000 + i,
        message: [{ type: 'text', data: { text: `new-${i}` } }],
      };
      transport.emit('group', r);
      allRowsDesc.unshift(r);
    }
    const autoTrimmed = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      omittedSeen?: number;
    };
    assert.equal(requestedCounts[requestedCounts.length - 1], 24);
    assert.equal(autoTrimmed.omittedSeen, 3);
    assert.equal(autoTrimmed.count, 21); // 20 unseen + 1 overlap context anchor

    // Single oversized message still returns at least 1 message (never empty)
    allRowsDesc.unshift({
      self_id: '10001',
      group_id: '88888',
      user_id: '20002',
      message_id: '93001',
      time: 1760103000,
      message: [{ type: 'text', data: { text: '超'.repeat(1000) } }],
    });
    const singleFloor = (await channel.getHistory({ key: 'group:88888' })) as { count: number };
    assert.ok(singleFloor.count >= 1);

    channel.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QQChannel.getHistory supports multi-page auto continuation across 94 unread messages without shrinking to 8 or spoiling previousHandledAgo', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-multipage-'));
  try {
    const baseCfg = loadConfig(ROOT);
    const cfg = {
      ...baseCfg,
      qq: { ...baseCfg.qq, enabled: true, ownerQQ: '20002', allow: { private: ['20002'], groups: ['88888', '99999'] } },
    };
    let clock = 1_760_200_000_000;
    const requestedCounts: number[] = [];
    const rowsByPeer = new Map<string, RawQQMessage[]>();
    const transport = new FakeTransport();
    transport.getHistory = async (params?: { peerId?: string; count: number; anchorId?: string; reverseOrder?: boolean }) => {
      const peerId = params?.peerId ?? '88888';
      const rows = rowsByPeer.get(peerId) ?? [];
      const count = params?.count ?? 40;
      requestedCounts.push(count);
      if (params?.anchorId) {
        const idx = rows.findIndex((r) => String(r.message_id) === params.anchorId);
        return idx >= 0 ? rows.slice(idx, idx + count) : [];
      }
      return rows.slice(0, count);
    };

    const channel = new QQChannel({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getSecrets: () => [],
      transport,
      openReminders: () => openNativeReminders(':memory:'),
      now: () => clock,
    });
    await channel.start();
    transport.emit('open');

    // Part A: Established conversation handled 3 hours ago, then 94 unread messages arrive
    const g88Rows: RawQQMessage[] = [];
    rowsByPeer.set('88888', g88Rows);
    const emitToGroup = (groupId: string, id: string, sec: number, text: string, atSelf = false) => {
      const raw: RawQQMessage = {
        self_id: '10001',
        group_id: groupId,
        user_id: '20002',
        message_id: id,
        time: sec,
        message: [
          ...(atSelf ? [{ type: 'at', data: { qq: '10001' } }] : []),
          { type: 'text', data: { text } },
        ],
      };
      transport.emit('group', raw);
      (rowsByPeer.get(groupId) ?? []).unshift(raw);
    };

    // Seed 3 prior handled messages (seq 1..3) so previousHandledAt is set 3h ago
    emitToGroup('88888', '70001', 1760189001, '旧消息1');
    emitToGroup('88888', '70002', 1760189002, '旧消息2');
    emitToGroup('88888', '70003', 1760189003, '旧消息3');
    await channel.getHistory({ key: 'group:88888' });
    assert.equal(channel.getUnreadCount('group:88888'), 0);

    // Advance 3 hours and emit 94 new messages (seq 4..97):
    // - #1..#60 (seq 4..63): short messages, with #5 (seq 8) being a buried @self direct reminder
    // - #61..#94 (seq 64..97): medium-long messages (~500B each) so page 1 hits 14KB budget at <34 msgs
    clock += 3 * 3600_000;
    const medFiller = '群里讨论游戏机制与更新公告细节'.repeat(10);
    for (let i = 1; i <= 94; i++) {
      const id = String(70100 + i);
      const isDirect = i === 5;
      const body = i >= 61 ? `长消息-${i} ${medFiller}` : `短消息-${i}`;
      emitToGroup('88888', id, 1760200000 + i, body, isDirect);
    }
    assert.equal(channel.getUnreadCount('group:88888'), 94);

    // Page 1 (auto count): hits 14KB budget, returns <40 latest messages and surfaces pagination + 3h previousHandledAgo
    const p1 = (await channel.getHistory({ key: 'group:88888' })) as {
      count: number;
      truncatedByBudget?: boolean;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      previousHandledAgo?: string;
      pendingDirectReminders?: Array<{ messageId: string; seq: number }>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[requestedCounts.length - 1], 40);
    assert.ok(p1.count >= 15 && p1.count < 40, `expected page 1 budget trim <40, got ${p1.count}`);
    assert.ok(Buffer.byteLength(serializeModelData(p1, clock), 'utf8') <= 14_000);
    assert.equal(p1.truncatedByBudget, true);
    assert.equal(p1.hasMoreUnread, true);
    assert.equal(p1.olderUnreadCount, 94 - p1.count);
    assert.equal(p1.nextAnchorMessageId, `id:${70100 + (94 - p1.count)}`);
    assert.equal(p1.previousHandledAgo, '3h');
    assert.equal(p1.pendingDirectReminders?.[0]?.messageId, 'id:70105');

    // Page 2 (7s later, omitting count, passing nextAnchorMessageId): must NOT shrink to 8, keeps 40 cap, pagination, pendingDirectReminders, and original 3h previousHandledAgo
    clock += 7_000;
    const p2 = (await channel.getHistory({ key: 'group:88888', messageId: p1.nextAnchorMessageId })) as {
      count: number;
      truncatedByBudget?: boolean;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      previousHandledAgo?: string;
      pendingDirectReminders?: Array<{ messageId: string; seq: number }>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[requestedCounts.length - 1], 40);
    assert.ok(p2.count > 8 && p2.count <= 40, `page 2 must not shrink to 8, got ${p2.count}`);
    assert.ok(Buffer.byteLength(serializeModelData(p2, clock), 'utf8') <= 14_000);
    assert.equal(p2.hasMoreUnread, true);
    assert.equal(p2.olderUnreadCount, 94 - p1.count - p2.count);
    assert.ok(p2.nextAnchorMessageId, 'page 2 must emit nextAnchorMessageId for page 3');
    assert.equal(p2.previousHandledAgo, '3h');
    assert.equal(p2.pendingDirectReminders?.[0]?.messageId, 'id:70105');

    // Follow continuation pages (omitting count) until all 94 older unread messages are covered
    let remaining = p2.olderUnreadCount ?? 0;
    let cursor: string | undefined = p2.nextAnchorMessageId;
    let lastPage: {
      count: number;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      previousHandledAgo?: string;
      pendingDirectReminders?: Array<{ messageId: string }>;
      messages: Array<{ messageId: string }>;
    } = p2;
    let extraPages = 0;
    while (cursor && extraPages < 5) {
      clock += 5_000;
      extraPages += 1;
      const expectedBefore = remaining;
      lastPage = (await channel.getHistory({ key: 'group:88888', messageId: cursor })) as typeof lastPage;
      const lastReq = requestedCounts[requestedCounts.length - 1];
      if (expectedBefore >= 8) {
        assert.ok(lastReq > 8, `continuation page should request >8 when ${expectedBefore} unread remain, got ${lastReq}`);
      }
      assert.equal(lastPage.previousHandledAgo, '3h');
      remaining = lastPage.olderUnreadCount ?? 0;
      cursor = lastPage.nextAnchorMessageId;
    }
    assert.equal(lastPage.hasMoreUnread, undefined);
    assert.equal(lastPage.olderUnreadCount, undefined);
    assert.equal(lastPage.nextAnchorMessageId, undefined);
    assert.equal(lastPage.pendingDirectReminders, undefined);
    assert.ok(lastPage.messages.some((m) => m.messageId === 'id:70105'), 'buried @self message must be delivered');
    assert.ok(lastPage.messages.some((m) => m.messageId === 'id:70101'), 'earliest unread message must be delivered');
    assert.equal(channel.getUnreadCount('group:88888'), 0);

    // After continuation finishes, a subsequent latest read reports fresh previousHandledAgo (not stuck at 3h)
    clock += 30_000;
    emitToGroup('88888', '70300', 1760200300, '翻完之后新来的一句');
    const afterDone = (await channel.getHistory({ key: 'group:88888' })) as {
      hasMoreUnread?: boolean;
      previousHandledAgo?: string;
    };
    assert.equal(afterDone.hasMoreUnread, undefined);
    assert.ok(afterDone.previousHandledAgo && afterDone.previousHandledAgo.endsWith('s'), `expected seconds ago, got ${afterDone.previousHandledAgo}`);

    // Part B: First-ever handled conversation (previousHandledAt=0) must NOT fabricate a "7s" previousHandledAgo on page 2
    const g99Rows: RawQQMessage[] = [];
    rowsByPeer.set('99999', g99Rows);
    for (let i = 1; i <= 55; i++) {
      emitToGroup('99999', String(80100 + i), 1760201000 + i, `首次大未读-${i}`);
    }
    const firstP1 = (await channel.getHistory({ key: 'group:99999' })) as {
      count: number;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      previousHandledAgo?: string;
    };
    assert.equal(firstP1.count, 40);
    assert.equal(firstP1.hasMoreUnread, true);
    assert.equal(firstP1.olderUnreadCount, 15);
    assert.equal(firstP1.nextAnchorMessageId, 'id:80116');
    assert.equal(firstP1.previousHandledAgo, undefined);

    clock += 7_000;
    const firstP2 = (await channel.getHistory({ key: 'group:99999', messageId: firstP1.nextAnchorMessageId })) as {
      count: number;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      previousHandledAgo?: string;
      messages: Array<{ messageId: string }>;
    };
    // 15 remaining + 1 already-shown anchor + 2 context = 18
    assert.equal(requestedCounts[requestedCounts.length - 1], 18);
    assert.equal(firstP2.previousHandledAgo, undefined);
    assert.equal(firstP2.hasMoreUnread, undefined);
    assert.equal(firstP2.olderUnreadCount, undefined);
    assert.equal(firstP2.nextAnchorMessageId, undefined);
    assert.ok(firstP2.messages.some((m) => m.messageId === 'id:80101'));

    channel.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QQChannel.getHistory preserves pendingOlderUnread across jump reads, concurrent new arrivals, small latest catch-ups, TTL expiry, and cache reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-pending-edge-'));
  try {
    const baseCfg = loadConfig(ROOT);
    const cfg = {
      ...baseCfg,
      qq: { ...baseCfg.qq, enabled: true, ownerQQ: '20002', allow: { private: ['20002'], groups: ['88888'] } },
    };
    let clock = 1_760_300_000_000;
    const requestedCounts: number[] = [];
    const allRowsDesc: RawQQMessage[] = [];
    const transport = new FakeTransport();
    transport.getHistory = async (params?: { count: number; anchorId?: string; reverseOrder?: boolean }) => {
      const count = params?.count ?? 40;
      requestedCounts.push(count);
      if (params?.anchorId) {
        const idx = allRowsDesc.findIndex((r) => String(r.message_id) === params.anchorId);
        return idx >= 0 ? allRowsDesc.slice(idx, idx + count) : [];
      }
      return allRowsDesc.slice(0, count);
    };

    const channel = new QQChannel({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getSecrets: () => [],
      transport,
      openReminders: () => openNativeReminders(':memory:'),
      now: () => clock,
    });
    await channel.start();
    transport.emit('open');

    const emitMsg = (id: string, sec: number, text: string, atSelf = false) => {
      const raw: RawQQMessage = {
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: id,
        time: sec,
        message: [
          ...(atSelf ? [{ type: 'at', data: { qq: '10001' } }] : []),
          { type: 'text', data: { text } },
        ],
      };
      transport.emit('group', raw);
      allRowsDesc.unshift(raw);
    };

    // Baseline handled 2h ago
    emitMsg('85000', 1760292000, '基线已读');
    await channel.getHistory({ key: 'group:88888' });
    clock += 2 * 3600_000;

    // 60 unread messages arrive (seq 2..61), #5 (seq 6) is buried @self
    for (let i = 1; i <= 60; i++) {
      emitMsg(String(85000 + i), 1760300000 + i, `大未读-${i}`, i === 5);
    }
    const aborted = await channel.prepareHistory({ key: 'group:88888', staged: true });
    const more = await channel.getHistory({ key: 'group:88888', messageId: 'id:85021' });
    assert.match(JSON.stringify(more), /大未读-5"/);
    assert.equal(channel.getUnreadCount('group:88888'), 60);
    aborted.close();
    aborted.confirm();
    assert.equal(channel.getUnreadCount('group:88888'), 60);
    const retry = await channel.prepareHistory({ key: 'group:88888', staged: true });
    const p1 = retry.payload as {
      count: number;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      previousHandledAgo?: string;
      pendingDirectReminders?: Array<{ messageId: string }>;
    };
    assert.equal(p1.count, 40);
    assert.equal(p1.olderUnreadCount, 20);
    assert.equal(p1.nextAnchorMessageId, 'id:85021');
    assert.equal(p1.previousHandledAgo, '2h');
    assert.equal(p1.pendingDirectReminders?.[0]?.messageId, 'id:85005');
    assert.equal(channel.getUnreadCount('group:88888'), 60);

    // 2 new messages arrive during reading; total unreadCount becomes 3 (1 buried reminder + 2 new)
    clock += 5_000;
    emitMsg('85061', 1760300061, '翻页期间新消息1');
    emitMsg('85062', 1760300062, '翻页期间新消息2');
    retry.confirm();
    retry.confirm();
    assert.equal(channel.getUnreadCount('group:88888'), 3);

    // Jump-reading the buried @self reminder clears it, keeps priorHandledAgo=2h, leaves 2 new unread, and preserves pendingOlderUnread
    const jumped = (await channel.getHistory({ key: 'group:88888', messageId: 'id:85005', count: 3 })) as {
      previousHandledAgo?: string;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(jumped.messages[0].messageId, 'id:85005');
    assert.equal(jumped.previousHandledAgo, '2h');
    assert.equal(channel.getUnreadCount('group:88888'), 2);

    // Catching up on the 2 small new messages without covering floorSeq must NOT discard pendingOlderUnread
    clock += 4_000;
    const smallCatchup = (await channel.getHistory({ key: 'group:88888' })) as {
      omittedSeen?: number;
      messages: Array<{ messageId: string }>;
    };
    assert.ok(smallCatchup.messages.some((m) => m.messageId === 'id:85062'));
    assert.equal(channel.getUnreadCount('group:88888'), 0);

    // Another new message arrives before resuming older continuation
    clock += 3_000;
    emitMsg('85063', 1760300063, '又来一条新消息');
    assert.equal(channel.getUnreadCount('group:88888'), 1);

    // Resuming page 2 with p1.nextAnchorMessageId still pulls 20 + 1 + 2 = 23 (not 8), preserves 2h previousHandledAgo, and keeps the 1 new unread intact!
    const p2 = (await channel.getHistory({ key: 'group:88888', messageId: p1.nextAnchorMessageId })) as {
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      previousHandledAgo?: string;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[requestedCounts.length - 1], 23);
    assert.equal(p2.previousHandledAgo, '2h');
    assert.equal(p2.hasMoreUnread, undefined);
    assert.equal(p2.olderUnreadCount, undefined);
    assert.ok(p2.messages.some((m) => m.messageId === 'id:85001'));
    assert.equal(channel.getUnreadCount('group:88888'), 1);

    // TTL expiry (16m) and resetReadContextCache both clear pendingOlderUnread cleanly
    await channel.getHistory({ key: 'group:88888' }); // clear 85063
    clock += 60_000;
    for (let i = 1; i <= 55; i++) {
      emitMsg(String(86000 + i), 1760301000 + i, `第二轮大未读-${i}`);
    }
    const r1 = (await channel.getHistory({ key: 'group:88888' })) as { nextAnchorMessageId?: string };
    assert.equal(r1.nextAnchorMessageId, 'id:86016');
    clock += 16 * 60_000; // exceed 15m TTL
    await channel.getHistory({ key: 'group:88888', messageId: r1.nextAnchorMessageId });
    // Expired -> falls back to non-recent normal count=12 instead of continuation count=18
    assert.equal(requestedCounts[requestedCounts.length - 1], 12);

    // resetReadContextCache also clears pendingOlderUnread immediately
    for (let i = 1; i <= 55; i++) {
      emitMsg(String(87000 + i), 1760302000 + i, `第三轮大未读-${i}`);
    }
    const r2 = (await channel.getHistory({ key: 'group:88888' })) as { nextAnchorMessageId?: string };
    assert.equal(r2.nextAnchorMessageId, 'id:87016');
    channel.resetReadContextCache();
    await channel.getHistory({ key: 'group:88888', messageId: r2.nextAnchorMessageId });
    assert.equal(requestedCounts[requestedCounts.length - 1], 12);

    channel.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QQChannel.getHistory handles post-restart seq-less continuation (with sparse reminder seq), recalled floor message, and DB history bottom cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-companion-restart-cont-'));
  try {
    const baseCfg = loadConfig(ROOT);
    const cfg = {
      ...baseCfg,
      qq: { ...baseCfg.qq, enabled: true, ownerQQ: '20002', allow: { private: ['20002'], groups: ['88888', '77777', '66666'] } },
    };
    let clock = 1_760_400_000_000;
    const reminderDbPath = path.join(tmpDir, 'reminders.sqlite');
    const rowsByPeer = new Map<string, RawQQMessage[]>();
    const requestedCounts: number[] = [];

    const makeTransport = () => {
      const tr = new FakeTransport();
      tr.getHistory = async (params?: { peerId?: string; count: number; anchorId?: string; reverseOrder?: boolean }) => {
        const peerId = params?.peerId ?? '88888';
        const rows = rowsByPeer.get(peerId) ?? [];
        const count = params?.count ?? 40;
        requestedCounts.push(count);
        if (params?.anchorId) {
          const idx = rows.findIndex((r) => String(r.message_id) === params.anchorId);
          return idx >= 0 ? rows.slice(idx, idx + count) : [];
        }
        return rows.slice(0, count);
      };
      return tr;
    };

    // Session 1: persist 55 unread messages with #5 being @self direct reminder, plus 5 older DB rows below them
    const tr1 = makeTransport();
    const ch1 = new QQChannel({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getSecrets: () => [],
      transport: tr1,
      openReminders: () => openNativeReminders(reminderDbPath),
      now: () => clock,
    });
    await ch1.start();
    tr1.emit('open');

    const g88Rows: RawQQMessage[] = [];
    rowsByPeer.set('88888', g88Rows);
    // 5 pre-existing older rows in DB (not unread) so page 2 returns full 18 rows without hitting DB bottom
    for (let i = 1; i <= 5; i++) {
      g88Rows.unshift({
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: String(94990 + i),
        time: 1760399000 + i,
        message: [{ type: 'text', data: { text: `历史底图-${i}` } }],
      });
    }
    for (let i = 1; i <= 55; i++) {
      const raw: RawQQMessage = {
        self_id: '10001',
        group_id: '88888',
        user_id: '20002',
        message_id: String(95000 + i),
        time: 1760400000 + i,
        message: [
          ...(i === 5 ? [{ type: 'at', data: { qq: '10001' } }] : []),
          { type: 'text', data: { text: `重启未读-${i}` } },
        ],
      };
      tr1.emit('group', raw);
      g88Rows.unshift(raw);
    }
    ch1.stop();

    // Session 2: after restart, readReferences is empty; only #5 (id:95005) has a seq in conv.unread
    const tr2 = makeTransport();
    const ch2 = new QQChannel({
      rootDir: tmpDir,
      getConfig: () => cfg,
      getSecrets: () => [],
      transport: tr2,
      openReminders: () => openNativeReminders(reminderDbPath),
      now: () => clock,
    });
    await ch2.start();
    tr2.emit('open');
    assert.equal(ch2.getUnreadCount('group:88888'), 55);

    const rp1 = (await ch2.getHistory({ key: 'group:88888' })) as {
      count: number;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      pendingDirectReminders?: Array<{ messageId: string }>;
    };
    assert.equal(rp1.count, 40);
    assert.equal(rp1.hasMoreUnread, true);
    assert.equal(rp1.olderUnreadCount, 15);
    assert.equal(rp1.nextAnchorMessageId, 'id:95016');
    assert.equal(rp1.pendingDirectReminders?.[0]?.messageId, 'id:95005');

    // Page 2 after restart: requests 18 rows (returns full 18 rows: 95016..95001 + 2 older DB rows), covers sparse seq=5 AND 6 tail seq-less incoming rows -> tailUnseqIncoming deducts cleanly to 0!
    clock += 6_000;
    const rp2 = (await ch2.getHistory({ key: 'group:88888', messageId: rp1.nextAnchorMessageId })) as {
      count: number;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      pendingDirectReminders?: Array<{ messageId: string }>;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[requestedCounts.length - 1], 18);
    assert.equal(rp2.count, 18);
    assert.equal(rp2.hasMoreUnread, undefined);
    assert.equal(rp2.olderUnreadCount, undefined);
    assert.equal(rp2.nextAnchorMessageId, undefined);
    assert.equal(rp2.pendingDirectReminders, undefined);
    assert.ok(rp2.messages.some((m) => m.messageId === 'id:95005'));
    assert.ok(rp2.messages.some((m) => m.messageId === 'id:95001'));
    assert.equal(ch2.getUnreadCount('group:88888'), 0);

    // Part B: Recalled floorSeq message must NOT leave a phantom olderUnreadCount=1 when page crosses below floorSeq
    const g77Rows: RawQQMessage[] = [];
    rowsByPeer.set('77777', g77Rows);
    const emit77 = (id: string, sec: number, text: string, keepInDb = true) => {
      const raw: RawQQMessage = {
        self_id: '10001',
        group_id: '77777',
        user_id: '20002',
        message_id: id,
        time: sec,
        message: [{ type: 'text', data: { text } }],
      };
      tr2.emit('group', raw);
      if (keepInDb) g77Rows.unshift(raw);
    };
    for (let i = 1; i <= 5; i++) emit77(String(96000 + i), 1760401000 + i, `旧底-${i}`);
    await ch2.getHistory({ key: 'group:77777' });
    // Emit 50 new messages (seq 6..55), where floorSeq=6 (id:96006) was recalled/deleted from DB
    for (let i = 6; i <= 55; i++) {
      emit77(String(96000 + i), 1760401000 + i, `新消息-${i}`, i !== 6);
    }
    const recP1 = (await ch2.getHistory({ key: 'group:77777' })) as {
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
    };
    assert.equal(recP1.hasMoreUnread, true);
    assert.equal(recP1.olderUnreadCount, 10);
    assert.equal(recP1.nextAnchorMessageId, 'id:96016');

    clock += 5_000;
    const recP2 = (await ch2.getHistory({ key: 'group:77777', messageId: recP1.nextAnchorMessageId })) as {
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
      messages: Array<{ messageId: string }>;
    };
    assert.equal(requestedCounts[requestedCounts.length - 1], 13);
    assert.equal(recP2.hasMoreUnread, undefined);
    assert.equal(recP2.olderUnreadCount, undefined);
    assert.equal(recP2.nextAnchorMessageId, undefined);
    assert.ok(recP2.messages.some((m) => m.messageId === 'id:96007'));
    assert.ok(recP2.messages.some((m) => m.messageId === 'id:96005'));

    // Part C: DB history bottom (fewer rows exist in DB than theoretical unread count) terminates without infinite pagination loop
    const g66Rows: RawQQMessage[] = [];
    rowsByPeer.set('66666', g66Rows);
    for (let i = 1; i <= 55; i++) {
      const raw: RawQQMessage = {
        self_id: '10001',
        group_id: '66666',
        user_id: '20002',
        message_id: String(97000 + i),
        time: 1760402000 + i,
        message: [{ type: 'text', data: { text: `稀疏历史-${i}` } }],
      };
      tr2.emit('group', raw);
      // Only latest 45 rows survive in DB (earliest 10 deleted/purged)
      if (i >= 11) g66Rows.unshift(raw);
    }
    const botP1 = (await ch2.getHistory({ key: 'group:66666' })) as {
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
    };
    assert.equal(botP1.hasMoreUnread, true);
    assert.equal(botP1.olderUnreadCount, 15);
    assert.equal(botP1.nextAnchorMessageId, 'id:97016');

    clock += 5_000;
    const botP2 = (await ch2.getHistory({ key: 'group:66666', messageId: botP1.nextAnchorMessageId })) as {
      count: number;
      hasMoreUnread?: boolean;
      olderUnreadCount?: number;
      nextAnchorMessageId?: string;
    };
    // Requested 18, DB only returned 6 (97016..97011) -> history bottom reached, must terminate cleanly
    assert.equal(botP2.count, 6);
    assert.equal(botP2.hasMoreUnread, undefined);
    assert.equal(botP2.olderUnreadCount, undefined);
    assert.equal(botP2.nextAnchorMessageId, undefined);

    ch2.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a stale history page never acknowledges an unseen ordinary arrival, even after restart', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-lag-'));
  const cfg = loadConfig(rootDir);
  cfg.qq.enabled = true;
  cfg.qq.allow.groups = ['88888'];
  const key = 'group:88888';
  const create = async () => {
    const transport = new FakeTransport();
    const channel = new QQChannel({ rootDir, getConfig: () => cfg, getSecrets: () => [], transport,
      openReminders: () => openNativeReminders(path.join(rootDir, 'refs.db')) });
    await channel.start();
    transport.emit('open');
    return { channel, transport };
  };
  const msg = (id: string): RawQQMessage => ({ group_id: '88888', self_id: '10001', user_id: '20002',
    message_id: id, time: Math.floor(Date.now()/1000), message: [{ type: 'text', data: { text: 'sample-' + id } }] });
  let current = await create();
  t.after(() => { current.channel.stop(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  current.transport.emit('group', msg('71002'));
  current.transport.historyRows = [msg('71001')];
  await current.channel.getHistory({ key, messageId: 'id:71002', count: 10 });
  assert.equal(current.channel.getUnreadCount(key), 1);
  const page = await current.channel.prepareHistory({ key, staged: true });
  assert.doesNotMatch(JSON.stringify(page.payload), /sample-71002/);
  page.confirm();
  assert.equal(current.channel.getUnreadCount(key), 1);
  current.channel.stop();
  current = await create();
  current.transport.historyRows = [msg('71001')];
  await current.channel.getHistory({ key });
  assert.equal(current.channel.getUnreadCount(key), 1);
  current.transport.historyRows.unshift(msg('71002'));
  await current.channel.getHistory({ key });
  assert.equal(current.channel.getUnreadCount(key), 0);
});
