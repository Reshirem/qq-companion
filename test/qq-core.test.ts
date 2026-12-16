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
  assert.equal(compact.messages[0].ago, '2m');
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

test('qq stdio MCP server responds to initialize and exposes the 20 QQ, media, card, and social-request MCP tools', async () => {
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
      'qq_send_poke',
      'qq_get_group_members',
      'qq_get_message_images',
      'qq_get_image_detail',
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
    const h2 = (await channel.getHistory({ key: 'group:88888', count: 8 })) as {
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
    assert.equal(requestedCounts[2], 8);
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
    assert.equal(requestedCounts[4], 12);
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
    assert.equal(requestedCounts[5], 12);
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
