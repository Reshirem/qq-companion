import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { CompanionConfig } from '../config.ts';
import { MAX_TOOL_TEXT_CHARS } from '../runtime/mcp-client.ts';
import { checkQQOutboundText } from '../runtime/outbound-guard.ts';
import { normalizeAtUserIds, normalizeSendBubbles, parseQQKey, resolveReferenceMessageId } from './message-reference.ts';
export { parseQQKey };
import {
  classifyIncomingWake,
  AUTO_HISTORY_MAX_BYTES,
  compactModelMessage,
  describeAge,
  extractSegmentsSummary,
  formatRawMessageForModel,
  isPokeToSelf,
  normalizeEpochMs,
  serializeModelData,
  type ModelMessageView,
  type QQSegment,
  type RawQQMessage,
} from './model-view.ts';
import { parseQQCard } from './card.ts';
import { matchesQQSource } from './drawing-origin.ts';
import {
  NativeQQ,
  type NativeQQHealth,
  type QQChatKind,
  type QQFriendRequestItem,
  type QQGroupInviteCardRow,
  type QQGroupInviteItem,
} from './native-qq.ts';
import { openNativeReminders, type NativeRemindersStore, type ReminderRecord } from './native-reminders.ts';

export interface QQTransportLike extends EventEmitter {
  account: string;
  health: NativeQQHealth;
  connect(): Promise<void>;
  close(): void;
  getGroupList(): Promise<Array<{ group_id: string; group_name?: string }>>;
  getFriendList(): Promise<Array<{ user_id: string; nickname?: string; remark?: string }>>;
  getHistory(params: {
    kind: QQChatKind;
    peerId: string;
    count: number;
    anchorId?: string;
    reverseOrder?: boolean;
  }): Promise<RawQQMessage[]>;
  getHistoryRange?(params: {
    kind: QQChatKind;
    peerId: string;
    afterUnixSec: number;
    afterNativeId?: string;
    count?: number;
  }): Promise<RawQQMessage[]>;
  catchup(params: {
    kind: QQChatKind;
    start: number;
    end: number;
    cursor?: [number, string] | null;
  }): Promise<{ events: RawQQMessage[]; next: [number, string] | null }>;
  sendMessage(params: { kind: QQChatKind; peerId: string; segments: QQSegment[] }): Promise<{ message_id?: string; marketResourceMissing?: boolean; mentionedUserIds?: string[] }>;
  sendPoke(params: { kind: QQChatKind; peerId: string; targetUserId: string }): Promise<unknown>;
  getGroupMemberList?(groupId: string): Promise<Array<{ user_id: string; nickname?: string; card?: string; role?: string }>>;
  getRawMessage?(params: { kind: QQChatKind; peerId: string; messageId: string }): Promise<RawQQMessage | null>;
  getRecommendContactArk?(params: { targetKind: 'user' | 'group'; targetId: string; phone?: string }): Promise<string>;
  sendForwardMessages?(params: {
    srcKind: QQChatKind;
    srcPeerId: string;
    dstKind: QQChatKind;
    dstPeerId: string;
    messageIds: string[];
    comment?: string;
    single?: boolean;
  }): Promise<{ message_id?: string; forwarded?: number; single?: boolean }>;
  getFriendRequests?(): Promise<QQFriendRequestItem[]>;
  setFriendAddRequest?(params: { flag: string; user_id: string; approve: boolean; remark?: string; reason?: string }): Promise<unknown>;
  getGroupInvites?(): Promise<QQGroupInviteItem[]>;
  setGroupInviteRequest?(params: { flag: string; group_id: string; approve: boolean; reason?: string }): Promise<unknown>;
  scanGroupInviteCards?(): Promise<QQGroupInviteCardRow[]>;
  scanHistoryCards?(params?: {
    days?: number;
    limit?: number;
    allowedGroups?: string[];
    allowedPrivate?: string[];
    denyGroups?: string[];
    denyPrivate?: string[];
    allowAll?: boolean;
  }): Promise<Array<{ key: string; messageId: string; time: number; data: string }>>;
}

/** Metadata-only social request notice for the scheduler; never carries applicant text. */
export interface SocialRequestEvent {
  kind: 'friend' | 'group_invite';
  flag: string;
  userId: string;
  groupId: string;
}

export interface IncomingQQEvent {
  key: string;
  kind: QQChatKind;
  peerId: string;
  messageId: string;
  seq: number;
  userId: string;
  senderName: string;
  isOwner: boolean;
  text: string;
  mediaKinds: string[];
  time: number;
  unreadCount: number;
  directWakeReason: string | null;
  replyTargetIsSelf?: boolean;
  isPoke: boolean;
}

interface PendingOlderUnreadState {
  floorSeq: number;
  ceilingSeq: number;
  lastShownSeq: number;
  lastShownId: string;
  nextAnchorId: string;
  nextAnchorAlreadyShown: boolean;
  remainingCount: number;
  priorHandledAt: number;
  updatedAt: number;
}

export interface RecallEvent {
  key: string;
  messageId: string;
  unreadCount: number;
  replacement?: ReminderRecord;
}

interface ConvState {
  account: string;
  recalled: Map<string, number>;
  key: string;
  kind: QQChatKind;
  peerId: string;
  name: string;
  unreadCount: number;
  lastUnreadSeq: number;
  lastReadSeq: number;
  unread: ReminderRecord[];
  readReferences: Array<{ messageId: string; seq?: number }>;
  recentMessages: ModelMessageView[];
  lastIncomingMessageId: string;
  lastMessageAt: number;
  lastAiReplyAt: number;
  previousHandledAt: number;
  lastHistoryReadAt: number;
  seenInContextIds: string[];
  announcedPeopleDigests: Map<string, { digest: string; at: number }>;
  pendingOlderUnread: PendingOlderUnreadState | null;
}

export interface QQChannelOptions {
  rootDir: string;
  getConfig: () => CompanionConfig;
  getSecrets: () => readonly string[];
  transport?: QQTransportLike;
  openReminders?: (file: string) => NativeRemindersStore;
  resolvePeople?: (params: {
    scopeKey: string;
    messages: ReadonlyArray<ModelMessageView>;
    selfUserId?: string;
  }) => Record<string, Record<string, unknown>>;
  getMemoryScopeMeta?: (key: string) => { exists: boolean; bytes: number };
  observeCardSegments?: (segments: readonly QQSegment[] | undefined) => void;
  now?: () => number;
}

const KEY_RE = /^(group|private):([1-9]\d{4,19})$/;
const HISTORY_RECENT_WINDOW_MS = 15 * 60_000;
const PEOPLE_RECENT_WINDOW_MS = 30 * 60_000;
const MEMBER_NAMES_TTL_MS = 15 * 60_000;
const MAX_CACHED_GROUPS = 50;
const MAX_SEEN_IN_CONTEXT_IDS = 120;
const MAX_READ_REFERENCES = 500;
const AUTO_HISTORY_MAX_COUNT = 40;

// Take whole messages in transport order, keeping even a large first message intact.
function historyPrefix<T>(rows: T[], budget: number, size: (row: T) => number): T[] {
  let used = 0;
  for (let i = 0; i < rows.length; i++) {
    used += size(rows[i]) + 1;
    if (i > 0 && used > budget) return rows.slice(0, i);
  }
  return rows;
}

function cleanDisplayName(raw: unknown, userId: string): string {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s === userId) return '';
  return [...s].slice(0, 40).join('');
}

const MAX_SOCIAL_REQUEST_FLAGS = 500;
const MAX_SOCIAL_LIST_ITEMS = 50;

function validQQId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return /^[1-9]\d{4,19}$/.test(s) ? s : '';
}

function cleanBoundedText(raw: unknown, maxLen: number): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function computeSuggestedReadCount(conv: Pick<ConvState, 'unreadCount' | 'lastHistoryReadAt'>, now: number): number {
  const recent = conv.lastHistoryReadAt > 0 && now - conv.lastHistoryReadAt <= HISTORY_RECENT_WINDOW_MS;
  if (recent) return Math.min(AUTO_HISTORY_MAX_COUNT, Math.max(8, conv.unreadCount + 4));
  return Math.min(AUTO_HISTORY_MAX_COUNT, Math.max(12, conv.unreadCount + 5));
}

function unreadAfter(conv: ConvState, seq: number): number {
  let count = conv.lastUnreadSeq - seq;
  for (const removed of conv.recalled.values()) if (removed > seq) count--;
  return Math.max(0, count);
}

function forgetMessage(conv: ConvState, id: string): void {
  const reminder = conv.unread.find(r => r.messageId === id);
  const seq = reminder?.seq ?? conv.readReferences.find(r => r.messageId === id)?.seq ??
    (conv.lastIncomingMessageId === id ? conv.lastUnreadSeq : 0);
  conv.recalled.set(id, seq);
  if (conv.recalled.size > MAX_READ_REFERENCES) conv.recalled.delete(conv.recalled.keys().next().value!);
  conv.unread = conv.unread.filter(r => r.messageId !== id);
  conv.readReferences = conv.readReferences.filter(r => r.messageId !== id);
  conv.recentMessages = conv.recentMessages.filter(r => r.messageId !== 'id:' + id);
  conv.seenInContextIds = conv.seenInContextIds.filter(mid => mid !== id);
  if (reminder || seq > conv.lastReadSeq) conv.unreadCount = Math.max(0, conv.unreadCount - 1);
  if (conv.lastIncomingMessageId === id) {
    conv.lastIncomingMessageId = conv.readReferences.findLast(r => r.seq)?.messageId ?? conv.unread.at(-1)?.messageId ?? '';
  }
  if (conv.pendingOlderUnread?.nextAnchorId === id) conv.pendingOlderUnread = null;
}

function convMeta(conv: ConvState): Record<string, unknown> {
  return {
    name: conv.name,
    // Keep only bounded IDs/positions, never message bodies, across reader reconnects.
    recalled: [...conv.recalled],
    unreadPositions: conv.readReferences.filter(r => r.seq && r.seq > conv.lastReadSeq),
    unreadCount: conv.unreadCount,
    lastUnreadSeq: conv.lastUnreadSeq,
    lastIncomingMessageId: conv.lastIncomingMessageId,
    lastReadSeq: conv.lastReadSeq,
    lastMessageAt: conv.lastMessageAt,
    lastAiReplyAt: conv.lastAiReplyAt,
    previousHandledAt: conv.previousHandledAt,
  };
}

interface DeliveryProgress {
  retryId: string;
  sentIds: string[];
  mentioned: string[];
  confirmed: number;
  unknown: boolean;
  inFlight: boolean;
}

export function isDeliveryUnknown(error: unknown) {
  return /未知|超时|断开|连接已关闭|timeout|ECONNRESET|EPIPE/i.test(String(error));
}

export class QQChannel extends EventEmitter {
  private readonly rootDir: string;
  private readonly getConfig: () => CompanionConfig;
  private readonly getSecrets: () => readonly string[];
  private readonly openRemindersFn: (file: string) => NativeRemindersStore;
  private readonly resolvePeople?: QQChannelOptions['resolvePeople'];
  private readonly getMemoryScopeMeta?: (key: string) => { exists: boolean; bytes: number };
  private readonly observeCardSegments?: QQChannelOptions['observeCardSegments'];
  private readonly nowFn: () => number;
  private readonly injectedTransport: boolean;
  private transport: QQTransportLike | null = null;
  private transportBound = false;
  private reminders: NativeRemindersStore | null = null;
  private bufferId: string = randomUUID();
  private conversations = new Map<string, ConvState>();
  private hintedMemoryScopes = new Map<string, number>();
  private friendNames = new Map<string, string>();
  private groupMemberNames = new Map<string, { fetchedAt: number; names: Map<string, string> }>();
  private seenSocialRequestFlags = new Set<string>();
  private handledSocialRequests = new Map<string, 'approved' | 'rejected'>();
  private started = false;

  constructor(options: QQChannelOptions) {
    super();
    this.rootDir = options.rootDir;
    this.getConfig = options.getConfig;
    this.getSecrets = options.getSecrets;
    this.openRemindersFn = options.openReminders ?? openNativeReminders;
    this.resolvePeople = options.resolvePeople;
    this.getMemoryScopeMeta = options.getMemoryScopeMeta;
    this.observeCardSegments = options.observeCardSegments;
    this.nowFn = options.now ?? (() => Date.now());
    this.injectedTransport = Boolean(options.transport);
    if (options.transport) this.transport = options.transport;
  }

  /** Clear per-conversation context dedup caches (called after session compaction or reset). */
  resetReadContextCache(): void {
    this.hintedMemoryScopes.clear();
    for (const conv of this.conversations.values()) {
      conv.lastHistoryReadAt = 0;
      conv.seenInContextIds = [];
      conv.announcedPeopleDigests.clear();
      conv.pendingOlderUnread = null;
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    const cfg = this.getConfig();
    if (!cfg.qq.enabled) return;
    this.started = true;
    if (!this.transport) {
      this.transport = new NativeQQ({ rootDir: this.rootDir, ntqqStateDir: cfg.qq.ntqqStateDir });
      this.transportBound = false;
    }
    if (!this.transportBound) {
      this.bindTransport(this.transport);
      this.transportBound = true;
    }
    this.emit('status', this.getStatus());
    try {
      await this.transport.connect();
    } catch (err) {
      this.started = false;
      if (!this.injectedTransport) {
        this.transport?.close();
        this.transport = null;
        this.transportBound = false;
      }
      this.emit('status', this.getStatus());
      throw err;
    }
  }

  stop(): void {
    this.clearRecallViews();
    this.started = false;
    this.transport?.close();
    if (!this.injectedTransport) {
      this.transport = null;
      this.transportBound = false;
    }
    this.reminders?.close();
    this.reminders = null;
    this.seenSocialRequestFlags.clear();
    this.friendNames.clear();
    this.groupMemberNames.clear();
    this.emit('status', this.getStatus());
  }

  async syncLifecycle(forceRestart = false): Promise<void> {
    const enabled = this.getConfig().qq.enabled;
    if (!enabled) {
      if (this.started || this.transport) this.stop();
      return;
    }
    if (forceRestart && this.started) this.stop();
    if (!this.started) await this.start();
  }

  private bindTransport(t: QQTransportLike): void {
    t.on('open', () => {
      this.openAccountReminders(t.account);
      void this.syncDirectoryNames();
      this.emit('status', this.getStatus());
    });
    t.on('close', () => {
      this.emit('status', this.getStatus());
    });
    t.on('reader-offline', () => this.emit('status', this.getStatus()));
    t.on('reader-ready', () => {
      void this.runCatchup();
      this.emit('status', this.getStatus());
    });
    t.on('private', (ev: RawQQMessage) => this.handleRawEvent('private', ev));
    t.on('group', (ev: RawQQMessage) => this.handleRawEvent('group', ev));
    t.on('notice:group_recall', (ev: RawQQMessage) => this.handleRawEvent('group', ev));
    t.on('notice:friend_recall', (ev: RawQQMessage) => this.handleRawEvent('private', ev));
    t.on('notice:notify', (ev: RawQQMessage) => {
      const kind: QQChatKind = ev.message_type === 'group' ? 'group' : 'private';
      this.handleRawEvent(kind, ev);
    });
    t.on('request:friend', (ev: unknown) => this.handleRequestEvent('friend', ev));
    t.on('request:group_invite', (ev: unknown) => this.handleRequestEvent('group_invite', ev));
  }

  private openAccountReminders(account: string): void {
    this.reminders?.close();
    this.clearRecallViews();
    this.stagedReads.clear();
    this.conversations.clear();
    this.friendNames.clear();
    this.groupMemberNames.clear();
    const file = path.join(this.rootDir, 'state', `ntqq-reminders-${account}.sqlite`);
    const store = this.openRemindersFn(file);
    this.reminders = store;
    const loaded = store.load();
    if (loaded) {
      this.bufferId = loaded.bufferId;
      for (const [key, data] of Object.entries(loaded.conversations)) {
        const parsed = KEY_RE.exec(key);
        if (!parsed) continue;
        const loadedUnreadCount = Math.max(0, Number(data.unreadCount) || data.unread.length);
        const loadedLastUnreadSeq = Math.max(
          Number(data.lastUnreadSeq) || 0,
          ...data.unread.map((u) => Number(u.seq) || 0),
        );
        const rawLastReadSeq = Number(data.lastReadSeq);
        const loadedLastReadSeq =
          Number.isFinite(rawLastReadSeq) && rawLastReadSeq >= 0
            ? Math.min(loadedLastUnreadSeq, Math.floor(rawLastReadSeq))
            : Math.max(0, loadedLastUnreadSeq - loadedUnreadCount);
        this.conversations.set(key, {
          key, account,
          kind: parsed[1] as QQChatKind,
          peerId: parsed[2],
          name: typeof data.name === 'string' ? data.name : '',
          unreadCount: loadedUnreadCount,
          lastUnreadSeq: loadedLastUnreadSeq,
          lastReadSeq: loadedLastReadSeq,
          unread: data.unread,
          recalled: new Map(Array.isArray(data.recalled) ? data.recalled : []),
          readReferences: Array.isArray(data.unreadPositions) ? data.unreadPositions : [],
          recentMessages: [],
          lastIncomingMessageId: String(data.lastIncomingMessageId ?? ''),
          lastMessageAt: Number(data.lastMessageAt) || 0,
          lastAiReplyAt: Number(data.lastAiReplyAt) || 0,
          previousHandledAt: Number(data.previousHandledAt) || 0,
          lastHistoryReadAt: 0,
          seenInContextIds: [],
          announcedPeopleDigests: new Map(),
          pendingOlderUnread: null,
        });
      }
    } else {
      this.bufferId = randomUUID();
      store.replace(this.bufferId);
    }
  }

  private async syncDirectoryNames(): Promise<void> {
    if (!this.transport) return;
    try {
      const [groups, friends] = await Promise.all([
        this.transport.getGroupList().catch(() => []),
        this.transport.getFriendList().catch(() => []),
      ]);
      for (const g of groups) {
        const id = String(g.group_id ?? '');
        if (!id || !this.isAllowed('group', id)) continue;
        const conv = this.ensureConv('group', id);
        if (g.group_name) conv.name = g.group_name;
      }
      for (const f of friends) {
        const id = String(f.user_id ?? '');
        if (!id) continue;
        const label = f.remark || f.nickname || '';
        if (label) this.rememberSenderName('private', id, id, label);
        if (!this.isAllowed('private', id)) continue;
        const conv = this.ensureConv('private', id);
        if (label) conv.name = label;
      }
    } catch {}
  }

  private handleRequestEvent(kind: SocialRequestEvent['kind'], raw: unknown): void {
    const ev = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const flag = String(ev.flag ?? '').trim().slice(0, 256);
    if (!flag) return;
    const userId = validQQId(ev.user_id);
    const groupId = validQQId(ev.group_id);
    if (kind === 'friend' && !userId) return;
    if (kind === 'group_invite' && !groupId) return;
    const dedupeKey = `${kind}:${flag}`;
    if (this.handledSocialRequests.has(flag) || this.seenSocialRequestFlags.has(dedupeKey)) return;
    this.seenSocialRequestFlags.add(dedupeKey);
    while (this.seenSocialRequestFlags.size > MAX_SOCIAL_REQUEST_FLAGS) {
      const oldest = this.seenSocialRequestFlags.values().next().value;
      if (!oldest) break;
      this.seenSocialRequestFlags.delete(oldest);
    }
    // Metadata only: applicant nickname/comment never reach the wake path.
    this.emit('social_request', { kind, flag, userId, groupId } satisfies SocialRequestEvent);
  }

  private rememberHandledSocialRequest(flag: string, status: 'approved' | 'rejected'): void {
    this.handledSocialRequests.delete(flag);
    this.handledSocialRequests.set(flag, status);
    while (this.handledSocialRequests.size > MAX_SOCIAL_REQUEST_FLAGS) {
      const oldest = this.handledSocialRequests.keys().next().value;
      if (!oldest) break;
      this.handledSocialRequests.delete(oldest);
    }
  }

  private assertSocialText(raw: unknown, label: string, maxLen: number): string {
    const text = String(raw ?? '');
    if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error(`${label} 不能包含换行或控制字符`);
    const clean = text.trim();
    if (clean.length > maxLen) throw new Error(`${label} 长度不能超过 ${maxLen} 个字符`);
    if (clean) {
      const check = checkQQOutboundText(clean, this.getSecrets());
      if (!check.ok) throw new Error(check.reason);
    }
    return clean;
  }

  async listFriendRequests(): Promise<{ count: number; totalPending: number; requests: Array<Record<string, unknown>> }> {
    if (!this.transport?.getFriendRequests) throw new Error('QQ 通道未连接或不支持好友申请列表');
    const rows = await this.transport.getFriendRequests();
    const ownerQQ = this.getConfig().qq.ownerQQ.trim();
    const requests: Array<Record<string, unknown>> = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const flag = String(row?.flag ?? '').trim().slice(0, 256);
      const userId = validQQId(row?.user_id);
      if (!flag || !userId || this.handledSocialRequests.has(flag)) continue;
      const nickname = cleanBoundedText(row.nickname, 100);
      const sourceGroupId = validQQId(row.group_id);
      requests.push({
        flag,
        userId,
        ...(nickname ? { nickname } : {}),
        comment: cleanBoundedText(row.comment, 300),
        ...(sourceGroupId ? { sourceGroupId } : {}),
        ...(row.is_doubt ? { isDoubt: true } : {}),
        ...(ownerQQ && userId === ownerQQ ? { isOwner: true } : {}),
        time: Math.max(0, Math.floor(Number(row.time) || 0)),
      });
    }
    requests.sort((a, b) => Number(b.time) - Number(a.time));
    const sliced = requests.slice(0, MAX_SOCIAL_LIST_ITEMS);
    return { count: sliced.length, totalPending: requests.length, requests: sliced };
  }

  async handleFriendRequest(params: {
    flag?: string;
    userId?: string;
    approve?: boolean;
    remark?: string;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    if (typeof params.approve !== 'boolean') throw new Error('approve 必须是布尔值（true 同意 / false 拒绝）');
    const approve = params.approve;
    const rawFlag = String(params.flag ?? '').trim().slice(0, 256);
    const rawUserId = String(params.userId ?? '').trim();
    if (rawUserId && !validQQId(rawUserId)) throw new Error('userId 格式无效：必须是 QQ 号');
    if (!rawFlag && !rawUserId) throw new Error('flag 和 userId 至少需要提供一个');
    const remark = approve ? this.assertSocialText(params.remark, 'remark', 64) : '';
    const reason = !approve ? this.assertSocialText(params.reason, 'reason', 100) : '';
    if (!this.transport?.setFriendAddRequest) throw new Error('QQ 通道未连接或不支持处理好友申请');
    const { requests } = await this.listFriendRequests();
    const target = rawFlag
      ? requests.find((r) => r.flag === rawFlag && (!rawUserId || r.userId === rawUserId))
      : requests.find((r) => r.userId === rawUserId);
    if (!target) throw new Error('未找到对应的 QQ 好友申请，请先调用 qq_list_friend_requests 查看最新申请列表');
    const flag = String(target.flag);
    const userId = String(target.userId);
    await this.transport.setFriendAddRequest({
      flag,
      user_id: userId,
      approve,
      ...(remark ? { remark } : {}),
      ...(reason ? { reason } : {}),
    });
    const status = approve ? 'approved' : 'rejected';
    this.rememberHandledSocialRequest(flag, status);
    this.seenSocialRequestFlags.add(`friend:${flag}`);
    if (approve) void this.syncDirectoryNames().catch(() => {});
    return { ok: true, flag, userId, approve, status, ...(remark ? { remark } : {}) };
  }

  async listGroupInvites(): Promise<{ count: number; totalPending: number; invites: Array<Record<string, unknown>> }> {
    if (!this.transport?.getGroupInvites) throw new Error('QQ 通道未连接或不支持群邀请列表');
    const [rows, joinedRows] = await Promise.all([
      this.transport.getGroupInvites(),
      this.transport.getGroupList().catch(() => []),
    ]);
    const joined = new Set(
      (Array.isArray(joinedRows) ? joinedRows : []).map((g) => validQQId(g?.group_id)).filter(Boolean),
    );
    const ownerQQ = this.getConfig().qq.ownerQQ.trim();
    const selfAccount = String(this.transport.account ?? '');
    const invites: Array<Record<string, unknown>> = [];
    const seenSeq = new Set<string>();
    for (const row of Array.isArray(rows) ? rows : []) {
      const flag = String(row?.flag ?? '').trim().slice(0, 256);
      const groupId = validQQId(row?.group_id);
      if (!flag || !groupId || this.handledSocialRequests.has(flag)) continue;
      const seqPart = flag.split(':').at(-1) ?? '';
      if (seqPart) seenSeq.add(`${groupId}:${seqPart}`);
      let inviterUserId = validQQId(row.user_id);
      if (inviterUserId && inviterUserId === selfAccount) inviterUserId = '';
      const groupName = cleanBoundedText(row.group_name, 100);
      const inviterNickname = cleanBoundedText(row.nickname, 100);
      const warningTips = cleanBoundedText(row.warning_tips, 200);
      const source = cleanBoundedText(row.source, 24);
      invites.push({
        flag,
        groupId,
        ...(groupName ? { groupName } : {}),
        ...(inviterUserId ? { inviterUserId } : {}),
        ...(inviterNickname ? { inviterNickname } : {}),
        comment: cleanBoundedText(row.comment, 300),
        ...(warningTips ? { warningTips } : {}),
        ...(source ? { source } : {}),
        ...(row.is_doubt ? { isDoubt: true } : {}),
        ...(ownerQQ && inviterUserId === ownerQQ ? { isOwner: true } : {}),
        time: Math.max(0, Math.floor(Number(row.time) || 0)),
      });
    }
    const cardRows = (await this.transport.scanGroupInviteCards?.().catch(() => [])) ?? [];
    const seenCardGroups = new Set<string>();
    for (const row of Array.isArray(cardRows) ? cardRows : []) {
      const parsed = parseQQCard(row.data);
      const inv = parsed?.invite;
      if (!inv?.groupId || !inv.seq) continue;
      const groupId = validQQId(inv.groupId);
      if (!groupId || joined.has(groupId)) continue;
      const seqKey = `${groupId}:${inv.seq}`;
      if (seenSeq.has(seqKey) || seenCardGroups.has(groupId)) continue;
      seenSeq.add(seqKey);
      seenCardGroups.add(groupId);
      const flag = `native-card:${groupId}:${inv.seq}`;
      if (this.handledSocialRequests.has(flag)) continue;
      let inviterUserId = validQQId(inv.senderId) || validQQId(row.user_id);
      if (inviterUserId && inviterUserId === selfAccount) inviterUserId = '';
      const groupName = cleanBoundedText(inv.groupName, 100);
      invites.push({
        flag,
        groupId,
        ...(groupName ? { groupName } : {}),
        ...(inviterUserId ? { inviterUserId } : {}),
        comment: cleanBoundedText(parsed?.desc, 300),
        source: 'card',
        ...(ownerQQ && inviterUserId === ownerQQ ? { isOwner: true } : {}),
        time: Math.max(0, Math.floor(Number(row.time) || 0)),
      });
    }
    invites.sort((a, b) => Number(b.time) - Number(a.time));
    const sliced = invites.slice(0, MAX_SOCIAL_LIST_ITEMS);
    return { count: sliced.length, totalPending: invites.length, invites: sliced };
  }

  async handleGroupInvite(params: {
    flag?: string;
    groupId?: string;
    approve?: boolean;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    if (typeof params.approve !== 'boolean') throw new Error('approve 必须是布尔值（true 同意 / false 拒绝）');
    const approve = params.approve;
    const rawFlag = String(params.flag ?? '').trim().slice(0, 256);
    const rawGroupId = String(params.groupId ?? '').trim();
    if (rawGroupId && !validQQId(rawGroupId)) throw new Error('groupId 格式无效：必须是群号');
    if (!rawFlag && !rawGroupId) throw new Error('flag 和 groupId 至少需要提供一个');
    const reason = !approve ? this.assertSocialText(params.reason, 'reason', 100) : '';
    if (!this.transport?.setGroupInviteRequest) throw new Error('QQ 通道未连接或不支持处理群邀请');
    const { invites } = await this.listGroupInvites();
    const target = rawFlag
      ? invites.find((r) => r.flag === rawFlag && (!rawGroupId || r.groupId === rawGroupId))
      : invites.find((r) => r.groupId === rawGroupId);
    if (!target) throw new Error('未找到对应的 QQ 群邀请，请先调用 qq_list_group_invites 查看最新邀请列表');
    const flag = String(target.flag);
    const groupId = String(target.groupId);
    const res = await this.transport.setGroupInviteRequest({
      flag,
      group_id: groupId,
      approve,
      ...(reason ? { reason } : {}),
    });
    const status = approve ? 'approved' : 'rejected';
    this.rememberHandledSocialRequest(flag, status);
    this.seenSocialRequestFlags.add(`group_invite:${flag}`);
    if (approve) void this.syncDirectoryNames().catch(() => {});
    const confirmed = (res && typeof res === 'object' ? (res as Record<string, unknown>).confirmedByGroupList : undefined) === true;
    return { ok: true, flag, groupId, approve, status, ...(confirmed ? { confirmedByGroupList: true } : {}) };
  }

  private trimGroupMemberCache(): void {
    while (this.groupMemberNames.size > MAX_CACHED_GROUPS) {
      const oldestKey = this.groupMemberNames.keys().next().value;
      if (!oldestKey) break;
      this.groupMemberNames.delete(oldestKey);
    }
  }

  private rememberSenderName(kind: QQChatKind, peerId: string, userId: string, rawName: unknown): void {
    const uid = String(userId ?? '').trim();
    if (!uid) return;
    const name = cleanDisplayName(rawName, uid);
    if (!name) return;
    if (kind === 'group') {
      let entry = this.groupMemberNames.get(peerId);
      if (!entry) {
        entry = { fetchedAt: 0, names: new Map() };
        this.groupMemberNames.set(peerId, entry);
        this.trimGroupMemberCache();
      }
      entry.names.set(uid, name);
    } else {
      this.friendNames.set(uid, name);
    }
  }

  private async resolvePeerSenderNames(kind: QQChatKind, peerId: string): Promise<ReadonlyMap<string, string> | undefined> {
    if (kind !== 'group') return undefined;
    const now = this.nowFn();
    const existing = this.groupMemberNames.get(peerId);
    if (existing && existing.fetchedAt > 0 && now - existing.fetchedAt <= MEMBER_NAMES_TTL_MS) {
      return existing.names;
    }
    if (!this.transport?.getGroupMemberList) {
      return existing?.names;
    }
    try {
      const members = await this.transport.getGroupMemberList(peerId);
      const names = new Map<string, string>(existing?.names ?? []);
      for (const m of Array.isArray(members) ? members : []) {
        const uid = String(m?.user_id ?? '').trim();
        if (!uid) continue;
        const label = cleanDisplayName(m?.card || m?.nickname, uid);
        if (label) names.set(uid, label);
      }
      this.groupMemberNames.delete(peerId);
      this.groupMemberNames.set(peerId, { fetchedAt: now, names });
      this.trimGroupMemberCache();
      return names;
    } catch {
      return existing?.names;
    }
  }

  private applySenderNames(
    kind: QQChatKind,
    peerId: string,
    msg: ModelMessageView,
    groupMap?: ReadonlyMap<string, string>,
  ): void {
    const lookup = (uid: string): string => {
      if (!uid) return '';
      if (kind === 'group') {
        const g = groupMap?.get(uid) || this.groupMemberNames.get(peerId)?.names.get(uid);
        if (g) return g;
      }
      const f = this.friendNames.get(uid);
      if (f) return f;
      if (kind === 'private' && uid === peerId) {
        const convName = cleanDisplayName(this.conversations.get(`private:${peerId}`)?.name, uid);
        if (convName) return convName;
      }
      return '';
    };
    if (msg.userId && (!msg.sender || msg.sender === msg.userId)) {
      const resolved = lookup(msg.userId);
      if (resolved) msg.sender = resolved;
    }
    if (msg.replyTo?.userId && (!msg.replyTo.sender || msg.replyTo.sender === msg.replyTo.userId)) {
      const resolved = lookup(msg.replyTo.userId);
      if (resolved) msg.replyTo.sender = resolved;
    }
  }

  /** Read-only in-memory display name lookup for WebUI (never persists unprofiled passersby). */
  getScopeDisplayName(scopeKey: string): string {
    const clean = String(scopeKey ?? '').trim().toLowerCase();
    const conv = this.conversations.get(clean);
    if (conv?.name && conv.name !== conv.peerId) return conv.name;
    if (clean.startsWith('private:')) {
      const uid = clean.slice('private:'.length);
      return this.friendNames.get(uid) || '';
    }
    return '';
  }

  /** Read-only in-memory user display name lookup for WebUI (cache-only, no RPC). */
  getKnownUserDisplayName(userId: string): string {
    const uid = String(userId ?? '').trim();
    if (!uid) return '';
    const fromFriend = this.friendNames.get(uid);
    if (fromFriend) return fromFriend;
    const fromPrivConv = this.conversations.get(`private:${uid}`)?.name;
    if (fromPrivConv && fromPrivConv !== uid) return fromPrivConv;
    for (const entry of this.groupMemberNames.values()) {
      const hit = entry.names.get(uid);
      if (hit) return hit;
    }
    return '';
  }

  private async runCatchup(): Promise<void> {
    if (!this.transport || !this.reminders) return;
    const now = Date.now();
    const startSec = Math.floor(Math.max(this.reminders.coverage || now - 300_000, now - 86_400_000) / 1000);
    const endSec = Math.floor(now / 1000);
    for (const kind of ['private', 'group'] as const) {
      let cursor: [number, string] | null = null;
      for (let page = 0; page < 5; page++) {
        try {
          const res = await this.transport.catchup({ kind, start: startSec, end: endSec, cursor });
          for (const ev of res.events) this.handleRawEvent(kind, ev);
          if (!res.next) break;
          cursor = res.next;
        } catch {
          break;
        }
      }
    }
    this.reminders.cover(now);
  }

  isAllowed(kind: QQChatKind, peerId: string): boolean {
    const qq = this.getConfig().qq;
    const deny = kind === 'group' ? qq.deny.groups : qq.deny.private;
    if (deny.includes(peerId)) return false;
    const allow = kind === 'group' ? qq.allow.groups : qq.allow.private;
    if (allow.length > 0) return allow.includes(peerId);
    return qq.allowAllWhenEmpty;
  }

  private ensureConv(kind: QQChatKind, peerId: string): ConvState {
    const key = `${kind}:${peerId}`;
    let conv = this.conversations.get(key);
    if (!conv) {
      conv = {
        key,
        account: this.transport?.account || '',
        kind,
        peerId,
        name: '',
        unreadCount: 0,
        lastUnreadSeq: 0,
        lastReadSeq: 0,
        unread: [],
        recalled: new Map(),
        readReferences: [],
        recentMessages: [],
        lastIncomingMessageId: '',
        lastMessageAt: 0,
        lastAiReplyAt: 0,
        previousHandledAt: 0,
        lastHistoryReadAt: 0,
        seenInContextIds: [],
        announcedPeopleDigests: new Map(),
        pendingOlderUnread: null,
      };
      this.conversations.set(key, conv);
    }
    return conv;
  }

  handleRawEvent(kind: QQChatKind, ev: RawQQMessage): void {
    const cfg = this.getConfig();
    const selfId = this.transport?.account || String(ev.self_id ?? '');
    const peerId = String(kind === 'group' ? (ev.group_id ?? ev.peer_id ?? '') : (ev.peer_id ?? ev.user_id ?? ''));
    const userId = String(ev.sender_id ?? ev.user_id ?? '');
    const msgId = String(ev.message_id ?? '');
    if (!peerId || !msgId || !this.isAllowed(kind, peerId)) return;
    const key = kind + ':' + peerId;
    if (this.isRecalled(key, msgId)) return;
    if (ev.post_type === 'notice' && ev.notice_type === (kind === 'group' ? 'group_recall' : 'friend_recall')) {
      const conv = this.ensureConv(kind, peerId);
      forgetMessage(conv, msgId);
      const view = this.stagedReads.get(key)?.view;
      if (view) forgetMessage(view, msgId);
      const recalled = this.recallViews.get(key);
      if (recalled) forgetMessage(recalled, msgId);
      const seq = conv.recalled.get(msgId)!;
      this.reminders?.acknowledge(key, convMeta(conv), seq ? [seq] : []);
      this.emit('recall', { key, messageId: msgId, unreadCount: conv.unreadCount,
        replacement: conv.unread.findLast(r => r.stage === 0) } satisfies RecallEvent);
      return;
    }
    if (selfId && userId === selfId) return;
    if (this.reminders?.seen(key, msgId)) return;

    const conv = this.ensureConv(kind, peerId);
    this.observeCardSegments?.(ev.message);
    const extracted = extractSegmentsSummary(ev.message);
    const isPoke = isPokeToSelf(ev);
    if (ev.post_type === 'notice' && !isPoke) return;

    const roleNames = cfg.activeRole ? [cfg.activeRole] : [];
    const directWakeReason = isPoke
      ? (cfg.qq.reminders.poke ? 'poke' : null)
      : classifyIncomingWake({
          kind,
          message: ev.message,
          selfId,
          replyTargetIsSelf: extracted.replyTargetIsSelf,
          text: extracted.text,
          attentionKeywords: cfg.qq.attentionKeywords,
          roleCardNames: roleNames,
          reminders: cfg.qq.reminders,
        });

    const seq = ++conv.lastUnreadSeq;
    const time = normalizeEpochMs(ev.time) || Date.now();
    conv.unreadCount = Math.min(500, conv.unreadCount + 1);
    conv.lastIncomingMessageId = msgId;
    conv.lastMessageAt = Math.max(conv.lastMessageAt, time);

    const view = formatRawMessageForModel(ev, { selfId, ownerQQ: cfg.qq.ownerQQ, seq, maxTextChars: 1000 });
    this.rememberSenderName(kind, peerId, userId, ev.sender?.card || ev.sender?.nickname);
    this.applySenderNames(kind, peerId, view);
    conv.recentMessages.push(view);
    if (conv.recentMessages.length > 30) conv.recentMessages.shift();
    conv.readReferences.push({ messageId: msgId, seq });
    if (conv.readReferences.length > MAX_READ_REFERENCES) conv.readReferences.shift();

    if (directWakeReason) {
      const rec: ReminderRecord = { messageId: msgId, seq, reason: directWakeReason, time, userId, stage: 0 };
      conv.unread.push(rec);
      this.reminders?.add(key, { messageId: msgId, seq, reason: directWakeReason, time, userId });
    }
    this.reminders?.save(key, convMeta(conv));
    this.reminders?.cover(Date.now());

    const incoming: IncomingQQEvent = {
      key,
      kind,
      peerId,
      messageId: msgId,
      seq,
      userId,
      senderName: view.sender,
      isOwner: Boolean(cfg.qq.ownerQQ && userId === cfg.qq.ownerQQ),
      text: extracted.text,
      mediaKinds: extracted.mediaKinds,
      time,
      unreadCount: conv.unreadCount,
      directWakeReason,
      replyTargetIsSelf: extracted.replyTargetIsSelf,
      isPoke,
    };
    this.emit('incoming', incoming);
  }

  getStatus(): Record<string, unknown> {
    const cfg = this.getConfig();
    const h = this.transport?.health;
    return {
      enabled: cfg.qq.enabled,
      connected: Boolean(h?.connected),
      readerReady: Boolean(h?.readerReady),
      account: this.transport?.account || '',
      ownerQQ: cfg.qq.ownerQQ || '',
      ownerConfigured: Boolean(cfg.qq.ownerQQ),
      hint: cfg.qq.enabled ? (h?.hint || '') : 'QQ 通道未启用（可在 config.json 将 qq.enabled 设为 true）',
      readerError: h?.readerError || '',
      lastPacketAt: h?.lastPacketAt || 0,
      conversations: this.conversations.size,
    };
  }

  getLastAiReplyAt(key: string): number {
    return this.conversations.get(key)?.lastAiReplyAt ?? 0;
  }

  isRecalled(key: string, id: string): boolean {
    return this.conversations.get(key)?.recalled.has(id) ?? false;
  }

  getUnreadCount(key: string): number {
    return this.conversations.get(key)?.unreadCount ?? 0;
  }

  markDelivered(key: string, seq: number): void {
    this.reminders?.delivered(key, seq, false);
    const conv = this.conversations.get(key);
    if (!conv) return;
    for (const r of conv.unread) {
      if (r.seq <= seq) r.stage = Math.max(r.stage, 1);
    }
  }

  listConversations(params: { kind?: string; onlyUnread?: boolean; offset?: number; limit?: number } = {}): Record<string, unknown> {
    const kindFilter = params.kind === 'group' || params.kind === 'private' ? params.kind : 'all';
    const onlyUnread = params.onlyUnread !== false;
    const offset = Math.max(0, Number(params.offset) || 0);
    const limit = Math.min(500, Math.max(1, Number(params.limit) || 100));

    const all = [...this.conversations.values()]
      .filter((c) => kindFilter === 'all' || c.kind === kindFilter)
      .filter((c) => !onlyUnread || c.unreadCount > 0 || c.unread.length > 0)
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt);

    const now = this.nowFn();
    const items = all.slice(offset, offset + limit).map((c) => ({
      key: c.key,
      kind: c.kind,
      name: c.name || c.peerId,
      unreadCount: c.unreadCount,
      reminderCount: c.unread.length,
      suggestedReadCount: computeSuggestedReadCount(c, now),
      ...(c.lastMessageAt ? { lastMessageAgo: describeAge(c.lastMessageAt, now) } : {}),
    }));
    return {
      total: all.length,
      offset,
      ...(offset + items.length < all.length ? { nextOffset: offset + items.length } : {}),
      conversations: items,
    };
  }

  isKeyAllowed(rawKey: string): boolean {
    try {
      const { kind, peerId } = parseQQKey(rawKey);
      return this.isAllowed(kind, peerId);
    } catch {
      return false;
    }
  }

  // Only the foreground holds a recall cursor. It can never be confirmed into live state.
  private recallViews = new Map<string, ConvState>();
  // Keep the displayed sender and words together, separate from new arrivals and cross-chat recall.
  private displayed = new Map<string, ModelMessageView[]>();

  resolveDrawingRequest(key: string, messageId?: string | number) {
    const { kind, peerId } = parseQQKey(key);
    const account = this.transport?.account;
    if (!account || !this.isAllowed(kind, peerId)) throw Error('QQ 未连接或来源会话未获允许');
    const live = this.conversations.get(key);
    if (live && live.account !== account) throw Error('QQ 账号已切换，请重新读取绘图请求');
    const conv = this.stagedReads.get(key)?.view ?? live;
    if (typeof messageId === 'number' && !Number.isSafeInteger(messageId)) throw Error('长消息编号请使用 id: 字符串');
    const id = resolveReferenceMessageId({
      bufferId: this.bufferId, unread: conv?.unread, readReferences: conv?.readReferences,
    }, messageId, '绘图请求');
    if (id && live?.recalled.has(id)) throw Error('绘图请求已撤回');
    const messages = this.displayed.get(key) ?? live?.recentMessages;
    const request = messages?.findLast(m =>
      (!id || m.messageId === 'id:' + id) && /^id:-?[1-9]\d*$/.test(m.messageId) &&
      !m.isSelf && m.userId && m.userId !== account && (kind === 'group' || m.userId === peerId) &&
      !live?.recalled.has(m.messageId.slice(3)));
    if (!request) throw Error('未找到当前会话的绘图请求，请读取消息并指定他人的消息编号');
    return { account, requesterId: request.userId, requestMessageId: request.messageId, requestText: request.text };
  }

  clearRecallViews(): void {
    this.recallViews.clear();
    this.displayed.clear();
  }

  private stagedReads = new Map<string, { view: ConvState; commits: Array<() => void> }>();

  async getHistory(params: Parameters<QQChannel['prepareHistory']>[0]): Promise<Record<string, unknown>> {
    const page = await this.prepareHistory(params);
    page.confirm();
    return page.payload;
  }

  async prepareHistory(params: {
    key: string;
    messageId?: string | number;
    count?: number;
    reverseOrder?: boolean;
    includeSeen?: boolean;
    staged?: boolean;
    recall?: boolean;
  }): Promise<{ payload: Record<string, unknown>; confirm: () => void; close: () => void }> {
    if (!this.transport) throw new Error('QQ 通道未启动');
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!this.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);

    const live = this.ensureConv(kind, peerId);
    const existing = params.recall ? undefined : this.stagedReads.get(key);
    const stage = params.staged ? { view: structuredClone(live), commits: [] as Array<() => void> } : existing;
    // An unanchored read starts at the latest messages, including arrivals since the previous page.
    const recall = params.recall ? (params.messageId && this.recallViews.get(key)) || structuredClone(live) : undefined;
    const conv = recall ?? stage?.view ?? live;
    const anchorId = resolveReferenceMessageId(
      { bufferId: this.bufferId, unread: conv.unread, readReferences: conv.readReferences },
      params.messageId,
      '该会话的本地消息',
    );

    const now = this.nowFn();
    const historyFresh = conv.lastHistoryReadAt > 0 && now - conv.lastHistoryReadAt <= HISTORY_RECENT_WINDOW_MS;
    if (!historyFresh && conv.seenInContextIds.length > 0) {
      conv.seenInContextIds = [];
    }
    if (conv.pendingOlderUnread && now - conv.pendingOlderUnread.updatedAt > HISTORY_RECENT_WINDOW_MS) {
      conv.pendingOlderUnread = null;
    }

    const preFetchSeqById = new Map<string, number>();
    for (const r of conv.readReferences) {
      if (r.messageId && r.seq != null && r.seq > 0) preFetchSeqById.set(r.messageId, r.seq);
    }
    for (const r of conv.unread) preFetchSeqById.set(r.messageId, r.seq);

    const anchorSeqPreFetch = anchorId ? (preFetchSeqById.get(anchorId) ?? 0) : 0;
    let continuationPending: PendingOlderUnreadState | null = null;
    let continuationAnchorAlreadyShown = false;
    let jumpInsidePending: PendingOlderUnreadState | null = null;
    if (conv.pendingOlderUnread && anchorId && params.reverseOrder !== false) {
      const pending = conv.pendingOlderUnread;
      const matchesNextAnchor = Boolean(pending.nextAnchorId) && anchorId === pending.nextAnchorId;
      const matchesLastShown = Boolean(pending.lastShownId) && anchorId === pending.lastShownId;
      const matchesUpperEdge =
        anchorSeqPreFetch > 0 &&
        pending.floorSeq > 0 &&
        pending.ceilingSeq > 0 &&
        anchorSeqPreFetch >= Math.max(pending.floorSeq, pending.ceilingSeq - 1) &&
        anchorSeqPreFetch <= pending.ceilingSeq + 1;
      if (matchesNextAnchor || matchesLastShown || matchesUpperEdge) {
        continuationPending = pending;
        if (matchesNextAnchor) {
          continuationAnchorAlreadyShown = pending.nextAnchorAlreadyShown;
        } else if (matchesLastShown) {
          continuationAnchorAlreadyShown = true;
        } else {
          continuationAnchorAlreadyShown =
            anchorSeqPreFetch > 0 && pending.lastShownSeq > 0 && anchorSeqPreFetch >= pending.lastShownSeq;
        }
      } else {
        const insideSeqRange =
          anchorSeqPreFetch > 0 &&
          pending.floorSeq > 0 &&
          pending.ceilingSeq > 0 &&
          anchorSeqPreFetch >= pending.floorSeq &&
          anchorSeqPreFetch < pending.ceilingSeq - 1;
        const matchesBuriedReminder = conv.unread.some(
          (r) => r.messageId === anchorId && (pending.ceilingSeq === 0 || r.seq <= pending.ceilingSeq),
        );
        if (insideSeqRange || matchesBuriedReminder) {
          jumpInsidePending = pending;
        }
      }
    }

    const explicitCount = Number(params.count);
    const isAutoCount = !(Number.isFinite(explicitCount) && explicitCount > 0);
    let autoCount = computeSuggestedReadCount(conv, now);
    if (isAutoCount && continuationPending) {
      let expectedOlder = continuationPending.remainingCount;
      if (anchorSeqPreFetch > 0 && continuationPending.floorSeq > 0) {
        const seqRemaining = continuationAnchorAlreadyShown
          ? anchorSeqPreFetch - continuationPending.floorSeq
          : anchorSeqPreFetch - continuationPending.floorSeq + 1;
        expectedOlder = Math.max(0, Math.min(continuationPending.remainingCount, seqRemaining));
      }
      autoCount = Math.min(
        AUTO_HISTORY_MAX_COUNT,
        Math.max(8, expectedOlder + (continuationAnchorAlreadyShown ? 1 : 0) + 2),
      );
    }
    const count = Math.min(500, Math.max(1, isAutoCount ? autoCount : Math.round(explicitCount)));
    const ackedBefore = conv.lastUnreadSeq;
    // Snapshot the incoming id with its sequence before awaiting the database.
    const latestTrackedId = conv.lastIncomingMessageId || conv.unread.find(r => r.seq === ackedBefore)?.messageId || '';
    const unreadBeforeFetch = conv.unreadCount;
    const prevReadSeq = conv.lastReadSeq;
    const priorSeenSnapshot = continuationPending ? new Set(conv.seenInContextIds) : null;
    const previousHandledAt =
      continuationPending || jumpInsidePending
        ? (continuationPending ?? jumpInsidePending)!.priorHandledAt
        : conv.previousHandledAt;
    if (recall) this.recallViews.set(key, recall);
    const account = this.transport.account;
    const rawRows = await this.transport.getHistory({
      kind,
      peerId,
      count,
      anchorId,
      reverseOrder: params.reverseOrder !== false,
    });

    const cfg = this.getConfig();
    const selfId = this.transport.account;
    const peerNames = await this.resolvePeerSenderNames(kind, peerId);
    if (recall && this.recallViews.get(key) !== recall) throw Error('本轮回忆已结束');
    const knownSeqById = new Map<string, number>(preFetchSeqById);
    for (const r of live.readReferences) {
      if (r.messageId && r.seq != null && r.seq > 0) knownSeqById.set(r.messageId, r.seq);
    }
    for (const r of live.unread) knownSeqById.set(r.messageId, r.seq);

    const formattedEntries = rawRows.filter(row => !live.recalled.has(String(row.message_id)) && (knownSeqById.get(String(row.message_id)) ?? 0) <= ackedBefore).map((row, idx) => {
      this.observeCardSegments?.(row.message);
      const mid = String(row.message_id ?? '');
      const knownSeq = mid ? knownSeqById.get(mid) : undefined;
      if (stage && mid && !live.readReferences.some(r => r.messageId === mid)) {
        live.readReferences.push({ messageId: mid, seq: knownSeq });
        if (live.readReferences.length > MAX_READ_REFERENCES) live.readReferences.shift();
      }
      if (mid && !conv.readReferences.some((r) => r.messageId === mid)) {
        conv.readReferences.push({ messageId: mid, seq: knownSeq });
        if (conv.readReferences.length > MAX_READ_REFERENCES) conv.readReferences.shift();
      }
      const msg = formatRawMessageForModel(row, { selfId, ownerQQ: cfg.qq.ownerQQ, seq: knownSeq });
      this.applySenderNames(kind, peerId, msg, peerNames);
      return { idx, rawId: mid, msg, row };
    });

    let candidateEntries = formattedEntries;
    let omittedSeen = 0;
    const allowTrimSeen =
      !anchorId &&
      params.reverseOrder !== false &&
      params.includeSeen !== true &&
      (isAutoCount || count < 20) &&
      historyFresh &&
      conv.seenInContextIds.length > 0 &&
      formattedEntries.length > 2;

    if (allowTrimSeen) {
      const seenSet = new Set(conv.seenInContextIds);
      const chrono = formattedEntries
        .map((e) => ({ ...e, seen: Boolean(e.rawId && seenSet.has(e.rawId)) }))
        .sort((a, b) => (a.msg.time || 0) - (b.msg.time || 0) || a.idx - b.idx);
      const firstUnseenPos = chrono.findIndex((e) => !e.seen);
      let keptChrono = chrono;
      if (firstUnseenPos === -1) {
        keptChrono = chrono.slice(-Math.min(2, chrono.length));
      } else if (firstUnseenPos > 1) {
        keptChrono = chrono.slice(firstUnseenPos - 1);
      }
      if (keptChrono.length < formattedEntries.length) {
        const keptIdx = new Set(keptChrono.map((e) => e.idx));
        candidateEntries = formattedEntries.filter((e) => keptIdx.has(e.idx));
        omittedSeen = formattedEntries.length - candidateEntries.length;
      }
    }

    let memoryHint = '';
    if (this.getMemoryScopeMeta && cfg.memory.enabled) {
      const lastHintAt = this.hintedMemoryScopes.get(key) ?? 0;
      if (!lastHintAt || now - lastHintAt > PEOPLE_RECENT_WINDOW_MS) {
        const meta = this.getMemoryScopeMeta(key);
        if (meta?.exists && meta.bytes > 0) {
          const kb = meta.bytes >= 1024 ? `${(meta.bytes / 1024).toFixed(1)} KB` : `${meta.bytes} B`;
          memoryHint = `已存长期笔记（${kb}），涉及旧事或背景可调用 memory_read(target="${key}")`;
        }
      }
    }

    const resolvePeopleReadonly = (msgs: ModelMessageView[]) => {
      const rawPeople = this.resolvePeople?.({
        scopeKey: key,
        messages: msgs,
        selfUserId: selfId,
      });
      if (!rawPeople) return { people: undefined as Record<string, Record<string, unknown>> | undefined, digestsToCommit: [] as Array<[string, string]> };
      if (!anchorId && params.includeSeen !== true) {
        const filtered: Record<string, Record<string, unknown>> = {};
        const digestsToCommit: Array<[string, string]> = [];
        for (const [uid, prof] of Object.entries(rawPeople)) {
          const digest = JSON.stringify(prof);
          const prev = conv.announcedPeopleDigests.get(uid);
          if (!(params.staged && (prof.basicImpression || prof.scopeNote)) && prev && prev.digest === digest && now - prev.at <= PEOPLE_RECENT_WINDOW_MS) continue;
          filtered[uid] = prof;
          digestsToCommit.push([uid, digest]);
        }
        return { people: filtered, digestsToCommit };
      }
      return { people: rawPeople, digestsToCommit: [] as Array<[string, string]> };
    };

    const effectiveFloorSeq = continuationPending ? continuationPending.floorSeq : prevReadSeq + 1;
    const evaluateSelection = (kept: typeof formattedEntries) => {
      const omittedByBudget = Math.max(0, candidateEntries.length - kept.length);
      const deliveredIds = new Set<string>();
      let maxCoveredSeq = 0;
      let minShownSeq = 0;
      let minShownUnreadSeq = 0;
      let minShownUnreadIdx = -1;
      let oldestShownTime = 0;
      for (let i = 0; i < kept.length; i++) {
        const e = kept[i];
        if (e.rawId) deliveredIds.add(e.rawId);
        const s = e.rawId ? (knownSeqById.get(e.rawId) ?? 0) : 0;
        if (s > 0) {
          if (s > maxCoveredSeq) maxCoveredSeq = s;
          if (minShownSeq === 0 || s < minShownSeq) minShownSeq = s;
          if (s >= effectiveFloorSeq && (minShownUnreadSeq === 0 || s < minShownUnreadSeq)) {
            minShownUnreadSeq = s;
            minShownUnreadIdx = i;
          }
        }
        const t = Number(e.msg.time) || 0;
        if (t > 0 && (oldestShownTime === 0 || t < oldestShownTime)) oldestShownTime = t;
      }
      // A requested anchor may still be missing from the native history database.
      const coversLatest =
        (!anchorId && (ackedBefore <= prevReadSeq || !latestTrackedId || deliveredIds.has(latestTrackedId))) ||
        (!continuationPending &&
          !jumpInsidePending &&
          params.reverseOrder !== false &&
          deliveredIds.size > 0 &&
          Boolean(latestTrackedId) &&
          deliveredIds.has(latestTrackedId));

      const reachedHistoryBottom = omittedByBudget === 0 && rawRows.length < count;
      const isTruncatedPage =
        params.reverseOrder !== false &&
        (continuationPending
          ? !reachedHistoryBottom
          : omittedByBudget > 0 || (isAutoCount && unreadBeforeFetch > count && rawRows.length >= count));

      let tailUnseqIncoming = 0;
      if (minShownUnreadIdx >= 0 && params.reverseOrder !== false) {
        for (let i = minShownUnreadIdx + 1; i < kept.length; i++) {
          const e = kept[i];
          const s = e.rawId ? (knownSeqById.get(e.rawId) ?? 0) : 0;
          if (s === 0 && !e.msg.isSelf) tailUnseqIncoming += 1;
        }
      }

      let olderUnreadCount = 0;
      if (continuationPending) {
        if (params.reverseOrder !== false && !reachedHistoryBottom) {
          if (minShownSeq > 0 && continuationPending.floorSeq > 0) {
            if (minShownSeq <= continuationPending.floorSeq) {
              olderUnreadCount = 0;
            } else if (minShownUnreadSeq > continuationPending.floorSeq) {
              olderUnreadCount = Math.max(0, minShownUnreadSeq - continuationPending.floorSeq - tailUnseqIncoming);
            }
          } else {
            const newlyShownIncoming = kept.filter((e) => {
              if (e.msg.isSelf) return false;
              if (continuationAnchorAlreadyShown && e.rawId && e.rawId === anchorId) return false;
              if (e.rawId && priorSeenSnapshot?.has(e.rawId)) return false;
              return true;
            }).length;
            olderUnreadCount = Math.max(0, continuationPending.remainingCount - newlyShownIncoming);
          }
        }
      } else if (isTruncatedPage && unreadBeforeFetch > 0) {
        if (minShownSeq > 0 && minShownSeq <= effectiveFloorSeq) {
          olderUnreadCount = 0;
        } else if (minShownUnreadSeq > effectiveFloorSeq) {
          olderUnreadCount = Math.max(0, minShownUnreadSeq - effectiveFloorSeq - tailUnseqIncoming);
        } else {
          const shownIncoming = kept.filter((e) => !e.msg.isSelf).length;
          olderUnreadCount = Math.max(0, unreadBeforeFetch - shownIncoming);
        }
      }

      const effectiveUpperSeq = coversLatest
        ? ackedBefore
        : maxCoveredSeq > 0
          ? maxCoveredSeq
          : continuationPending && continuationPending.ceilingSeq > 0
            ? continuationPending.ceilingSeq
            : continuationPending
              ? Number.MAX_SAFE_INTEGER
              : 0;
      const shouldSurfaceDirectReminders =
        (isTruncatedPage && effectiveUpperSeq > 0) && (!continuationPending || olderUnreadCount > 0);
      const unshownDirectReminders = shouldSurfaceDirectReminders
        ? conv.unread.filter((r) => {
            if (r.seq > effectiveUpperSeq || deliveredIds.has(r.messageId)) return false;
            if (minShownSeq > 0 && tailUnseqIncoming === 0) return r.seq < minShownSeq;
            return oldestShownTime > 0 && r.time < oldestShownTime;
          })
        : [];

      let nextAnchorMessageId = '';
      let nextAnchorRawId = '';
      let nextAnchorAlreadyShown = false;
      if (olderUnreadCount > 0 || omittedByBudget > 0) {
        if (omittedByBudget > 0 && candidateEntries[kept.length]?.msg.messageId) {
          nextAnchorMessageId = candidateEntries[kept.length].msg.messageId;
          nextAnchorRawId = candidateEntries[kept.length].rawId;
          nextAnchorAlreadyShown = false;
        } else if (kept.length > 0 && kept[kept.length - 1].msg.messageId) {
          nextAnchorMessageId = kept[kept.length - 1].msg.messageId;
          nextAnchorRawId = kept[kept.length - 1].rawId;
          nextAnchorAlreadyShown = true;
        }
      }
      const lastShownId = kept.length > 0 ? kept[kept.length - 1].rawId : '';

      const newerUnreadCount =
        !coversLatest && maxCoveredSeq > prevReadSeq ? unreadAfter(conv, maxCoveredSeq) : 0;

      // NTQQ pages are newest first. After restart some arrivals no longer have a local seq.
      let remaining = continuationPending?.remainingCount ?? (coversLatest ? unreadBeforeFetch : 0);
      const msgs = kept.map(({ msg, rawId }) => {
        const seq = knownSeqById.get(rawId);
        const fresh = !msg.isSelf && !conv.seenInContextIds.includes(rawId) &&
          (seq != null ? seq >= effectiveFloorSeq && seq <= effectiveUpperSeq : remaining > 0);
        if (fresh) remaining--;
        return { ...msg, new: fresh };
      });
      const { people, digestsToCommit } = resolvePeopleReadonly(msgs);
      const pendingDirectReminders = unshownDirectReminders.slice(-10).map((r) => ({
        messageId: `id:${r.messageId}`,
        seq: r.seq,
        reason: r.reason,
        userId: r.userId,
        ...(r.time ? { ago: describeAge(r.time, now) } : {}),
      }));

      const payload: Record<string, unknown> = {
        key,
        name: conv.name || peerId,
        count: msgs.length,
        ...(omittedSeen > 0 ? { omittedSeen } : {}),
        ...(omittedByBudget > 0 ? { truncatedByBudget: true } : {}),
        ...(olderUnreadCount > 0 ? { hasMoreUnread: true, olderUnreadCount } : {}),
        ...(nextAnchorMessageId ? { nextAnchorMessageId } : {}),
        ...(newerUnreadCount > 0 ? { newerUnreadCount } : {}),
        ...(pendingDirectReminders.length ? { pendingDirectReminders } : {}),
        ...(previousHandledAt ? { previousHandledAgo: describeAge(previousHandledAt, now) } : {}),
        ...(conv.lastAiReplyAt ? { lastAiReplyAgo: describeAge(conv.lastAiReplyAt, now) } : {}),
        ...(memoryHint ? { memoryHint } : {}),
        ...(people && Object.keys(people).length ? { people } : {}),
        messages: msgs,
      };
      return {
        payload,
        digestsToCommit,
        deliveredIds,
        maxCoveredSeq,
        minShownSeq,
        minShownUnreadSeq,
        tailUnseqIncoming,
        olderUnreadCount,
        nextAnchorRawId,
        nextAnchorAlreadyShown,
        lastShownId,
        coversLatest,
        unshownDirectReminders,
      };
    };

    // The auto budget is in UTF-8 bytes. Explicit reads are bounded by the compact MCP string.
    let keptEntries = isAutoCount
      ? historyPrefix(candidateEntries, AUTO_HISTORY_MAX_BYTES - 512, e => Buffer.byteLength(serializeModelData(e.msg, now)))
      : historyPrefix(candidateEntries, MAX_TOOL_TEXT_CHARS, e =>
          JSON.stringify(compactModelMessage({ ...e.msg, new: true }, now)).length);
    let selected = evaluateSelection(keptEntries);
    while (keptEntries.length > 1) {
      const payload = (params.staged || recall) && !isAutoCount ? { ...selected.payload, readOnly: true } : selected.payload;
      const wire = serializeModelData(payload, now);
      if (isAutoCount ? Buffer.byteLength(wire) <= AUTO_HISTORY_MAX_BYTES : wire.length <= MAX_TOOL_TEXT_CHARS) break;
      keptEntries = keptEntries.slice(0, keptEntries.length - 1);
      selected = evaluateSelection(keptEntries);
    }

    const apply = (conv: ConvState) => {
      if (conv === live && memoryHint) this.hintedMemoryScopes.set(key, now);
      for (const [uid, digest] of selected.digestsToCommit) {
        conv.announcedPeopleDigests.set(uid, { digest, at: now });
      }

      const recordSeen = (ids: ReadonlySet<string>): void => {
        for (const mid of ids) {
          const pos = conv.seenInContextIds.indexOf(mid);
          if (pos >= 0) conv.seenInContextIds.splice(pos, 1);
          conv.seenInContextIds.push(mid);
        }
        if (conv.seenInContextIds.length > MAX_SEEN_IN_CONTEXT_IDS) {
          conv.seenInContextIds.splice(0, conv.seenInContextIds.length - MAX_SEEN_IN_CONTEXT_IDS);
        }
      };

      // Only a displayed reminder can be acknowledged. The local DB can lag behind incoming events.
      const acked = conv.unread.filter(r => selected.deliveredIds.has(r.messageId));
      if (acked.length) {
        conv.unread = conv.unread.filter(r => !selected.deliveredIds.has(r.messageId));
      }
      const advanced = selected.coversLatest || selected.maxCoveredSeq > prevReadSeq;
      if (advanced) {
        const watermark = selected.coversLatest ? ackedBefore : selected.maxCoveredSeq;
        conv.lastReadSeq = Math.max(conv.lastReadSeq, watermark);
        conv.previousHandledAt = now;
        conv.lastHistoryReadAt = now;
      }
      if (advanced || acked.length) {
        const remaining = Math.min(500, unreadAfter(conv, conv.lastReadSeq));
        const buried = conv.unread.filter(r => r.seq <= conv.lastReadSeq).length;
        conv.unreadCount = Math.min(500, remaining + buried);
        if (conv === live) this.reminders?.acknowledge(key, convMeta(conv), acked.map(r => r.seq));
      }
      if (advanced || continuationPending) recordSeen(selected.deliveredIds);

      if (conv.lastReadSeq > ackedBefore) return;
      if (continuationPending) {
        if (selected.olderUnreadCount > 0 && selected.nextAnchorRawId) {
          const computedCeiling =
            selected.minShownUnreadSeq > 0
              ? Math.max(continuationPending.floorSeq, selected.minShownUnreadSeq - 1 - selected.tailUnseqIncoming)
              : selected.minShownSeq > 0
                ? Math.max(continuationPending.floorSeq, selected.minShownSeq - 1)
                : continuationPending.ceilingSeq;
          conv.pendingOlderUnread = {
            floorSeq: continuationPending.floorSeq,
            ceilingSeq: computedCeiling,
            lastShownSeq: selected.minShownUnreadSeq || selected.minShownSeq || continuationPending.lastShownSeq,
            lastShownId: selected.lastShownId || continuationPending.lastShownId,
            nextAnchorId: selected.nextAnchorRawId,
            nextAnchorAlreadyShown: selected.nextAnchorAlreadyShown,
            remainingCount: selected.olderUnreadCount,
            priorHandledAt: continuationPending.priorHandledAt,
            updatedAt: now,
          };
        } else {
          conv.pendingOlderUnread = null;
        }
      } else if (selected.coversLatest || selected.maxCoveredSeq > prevReadSeq) {
        if (selected.olderUnreadCount > 0 && selected.nextAnchorRawId) {
          const floorSeq = prevReadSeq + 1;
          const computedCeiling =
            selected.minShownUnreadSeq > 0
              ? Math.max(floorSeq, selected.minShownUnreadSeq - 1 - selected.tailUnseqIncoming)
              : 0;
          conv.pendingOlderUnread = {
            floorSeq,
            ceilingSeq: computedCeiling,
            lastShownSeq: selected.minShownUnreadSeq || selected.minShownSeq || 0,
            lastShownId: selected.lastShownId,
            nextAnchorId: selected.nextAnchorRawId,
            nextAnchorAlreadyShown: selected.nextAnchorAlreadyShown,
            remainingCount: selected.olderUnreadCount,
            priorHandledAt: previousHandledAt,
            updatedAt: now,
          };
        } else if (
          conv.pendingOlderUnread &&
          selected.minShownSeq > 0 &&
          conv.pendingOlderUnread.floorSeq > 0 &&
          selected.minShownSeq <= conv.pendingOlderUnread.floorSeq
        ) {
          conv.pendingOlderUnread = null;
        }
      }
    };
    if (recall) {
      apply(recall);
      return { payload: { ...selected.payload, readOnly: true }, confirm() {}, close() {} };
    }
    if (this.transport?.account === account && this.conversations.get(key) === live) {
      const previous = this.displayed.get(key) ?? [];
      const shown = keptEntries.filter(({ row }) => matchesQQSource(row, account, kind, peerId)).map(({ msg }) => msg);
      if (params.reverseOrder !== false) shown.reverse();
      const messages = anchorId ? [...shown, ...previous] : [...previous, ...shown];
      this.displayed.set(key, messages.slice(-MAX_READ_REFERENCES));
    }
    let confirmed = false;
    const close = () => {
      if (params.staged && this.stagedReads.get(key) === stage) this.stagedReads.delete(key);
      confirmed = true;
    };
    if (stage) {
      // Model pagination reads a private cursor. Live arrivals are never replaced by this snapshot.
      apply(stage.view);
      stage.commits.push(() => apply(live));
      if (params.staged) this.stagedReads.set(key, stage);
    }
    const confirm = () => {
      if (confirmed) return;
      confirmed = true;
      if (!stage) apply(live);
      else if (params.staged) {
        close();
        for (const commit of stage.commits) commit();
      }
    };
    return { payload: selected.payload, confirm, close };
  }

  /**
   * Read-only chronological scan directly against the live NTQQ database for background memory consolidation.
   * Never mutates unread queues, seenInContextIds, or reminder watermarks.
   */
  async readScopeMessagesSince(
    rawKey: string,
    cursor: { afterUnixSec: number; afterNativeId?: string },
    limit = 300,
  ): Promise<Array<{ nativeId: string; unixSec: number; message: ModelMessageView }>> {
    const { key, kind, peerId } = parseQQKey(rawKey);
    if (!this.isAllowed(kind, peerId)) return [];
    if (!this.transport?.getHistoryRange) return [];
    const rows = await this.transport.getHistoryRange({
      kind,
      peerId,
      afterUnixSec: cursor.afterUnixSec,
      afterNativeId: cursor.afterNativeId ?? '',
      count: Math.max(1, Math.min(500, Math.round(limit))),
    });
    const cfg = this.getConfig();
    const selfId = this.transport.account;
    const peerNames = await this.resolvePeerSenderNames(kind, peerId);
    return rows.filter(row => !this.isRecalled(key, String(row.message_id))).map((row) => {
      this.observeCardSegments?.(row.message);
      const nativeId = String(row.message_id ?? '');
      const rawTime = Number(row.time ?? 0);
      const unixSec = rawTime > 1e11 ? Math.floor(rawTime / 1000) : Math.max(0, Math.floor(rawTime));
      const message = formatRawMessageForModel(row, { selfId, ownerQQ: cfg.qq.ownerQQ, maxTextChars: 1200 });
      this.applySenderNames(kind, peerId, message, peerNames);
      return { nativeId, unixSec, message };
    });
  }

  /**
   * Read-only non-intrusive history inspection for background review / evolution.
   * Never modifies unread queues, seenInContextIds, lastHistoryReadAt, or reminder watermarks.
   */
  async inspectHistoryReadonly(params: {
    key: string;
    afterUnixSec?: number;
    anchorMessageId?: string;
    count?: number;
    reverseOrder?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!this.transport) throw new Error('QQ 通道未启动');
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!this.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const count = Math.min(200, Math.max(1, Math.round(Number(params.count) || 30)));
    const cfg = this.getConfig();
    const selfId = this.transport.account;
    const peerNames = await this.resolvePeerSenderNames(kind, peerId);

    let rawRows: RawQQMessage[] = [];
    const after = params.afterUnixSec ?? 0;
    const anchor = String(params.anchorMessageId ?? '').replace(/^id:/i, '').trim();
    if (after > 0 && !anchor && this.transport.getHistoryRange) {
      rawRows = await this.transport.getHistoryRange({
        kind,
        peerId,
        afterUnixSec: Math.floor(after),
        afterNativeId: '',
        count,
      });
    } else {
      rawRows = await this.transport.getHistory({
        kind,
        peerId,
        count,
        anchorId: anchor || undefined,
        // Range scans run oldest first. Resume inclusively at the first omitted row.
        reverseOrder: after > 0 && anchor ? false : params.reverseOrder !== false,
      });
    }
    const candidates = rawRows.filter(row => !this.isRecalled(key, String(row.message_id))).map(row => {
      const msg = formatRawMessageForModel(row, { selfId, ownerQQ: cfg.qq.ownerQQ });
      this.applySenderNames(kind, peerId, msg, peerNames);
      return msg;
    });
    const messages = historyPrefix(candidates, MAX_TOOL_TEXT_CHARS - 512, msg => JSON.stringify(msg).length);
    const next = candidates[messages.length];
    const conv = this.conversations.get(key);
    return {
      key,
      name: conv?.name || peerId,
      readOnly: true,
      count: messages.length,
      ...(next ? { truncatedByBudget: true, nextAnchorMessageId: next.messageId } : {}),
      messages: messages.sort((a, b) => (a.time || 0) - (b.time || 0)),
    };
  }

  async getRecentContext(key: string, count = 10): Promise<{ messages: ModelMessageView[]; lastAiReplyAgo: string; unreadCount: number }> {
    const { kind, peerId } = parseQQKey(key);
    const conv = this.ensureConv(kind, peerId);
    const lastAiReplyAgo = conv.lastAiReplyAt ? describeAge(conv.lastAiReplyAt) : '';
    if (this.transport?.health.connected) {
      try {
        const rows = await this.transport.getHistory({ kind, peerId, count, reverseOrder: true });
        const cfg = this.getConfig();
        const formatted = rows
          .filter(row => !conv.recalled.has(String(row.message_id)))
          .map((r) => formatRawMessageForModel(r, { selfId: this.transport!.account, ownerQQ: cfg.qq.ownerQQ, maxTextChars: 300 }))
          .sort((a, b) => (a.time || 0) - (b.time || 0));
        if (formatted.length) return { messages: formatted, lastAiReplyAgo, unreadCount: conv.unreadCount };
      } catch {}
    }
    return { messages: conv.recentMessages.slice(-count), lastAiReplyAgo, unreadCount: conv.unreadCount };
  }

  private readonly deliveries = new WeakMap<object, Map<string, DeliveryProgress>>();

  async sendMessage(params: {
    sendTurn?: object;
    retryId?: string;
    onFirstReceipt?: () => void;
    key: string;
    messages?: unknown;
    replyToMessageId?: string | number;
    atUserIds?: unknown;
    atUserId?: string | number | null;
    autoAtReply?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!this.transport) throw new Error('QQ 通道未启动');
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!this.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);

    const selfId = this.transport.account;
    const rawHasTopAt =
      (Array.isArray(params.atUserIds) ? params.atUserIds.length > 0 : params.atUserIds != null && String(params.atUserIds).trim() !== '') ||
      (params.atUserId != null && String(params.atUserId).trim() !== '');
    if (kind === 'private' && rawHasTopAt) throw new Error('私聊不支持 @，仅群聊可使用 atUserIds');

    const topAtIds = normalizeAtUserIds(params.atUserIds, params.atUserId, selfId);
    const topAutoAtReply = params.autoAtReply !== false;
    const allowEmptyTop = kind === 'group' && (topAtIds.length > 0 || (params.replyToMessageId != null && String(params.replyToMessageId).trim() !== '' && topAutoAtReply));
    const bubbles = normalizeSendBubbles(params.messages, { allowEmpty: allowEmptyTop, selfId });

    const conv = this.ensureConv(kind, peerId);
    const refState = { bufferId: this.bufferId, unread: conv.unread, readReferences: conv.readReferences };
    const secrets = this.getSecrets();
    const prepared: Array<{ text: string; replyId?: string; atIds: string[]; autoAt: boolean }> = [];

    // Validate ALL bubbles (mention rules, reply refs, and Security baseline #3 outbound-guard) before sending anything.
    for (let i = 0; i < bubbles.length; i++) {
      const b = bubbles[i];
      const atIds = b.atUserIds?.length ? b.atUserIds : (i === 0 ? topAtIds : []);
      if (kind === 'private' && atIds.length > 0) throw new Error('私聊不支持 @，仅群聊可使用 atUserIds');
      const replyId = resolveReferenceMessageId(refState, b.replyTo ?? (i === 0 ? params.replyToMessageId : undefined), '引用目标');
      if (replyId && conv.recalled.has(replyId)) throw Error('引用目标已撤回');
      const bubbleAutoAtReply = b.autoAtReply ?? (i === 0 ? topAutoAtReply : true);
      const autoAt = kind === 'group' && Boolean(replyId) && atIds.length === 0 && bubbleAutoAtReply;
      if (!b.text && atIds.length === 0 && !autoAt) {
        throw new Error('发送内容不能为空（无正文时需指定群聊 atUserIds 或群聊回复对象）');
      }
      if (b.text) {
        const allowMarkdown = kind === 'private' && Boolean(this.getConfig().qq.ownerQQ && peerId === this.getConfig().qq.ownerQQ);
        const check = checkQQOutboundText(b.text, secrets, { allowMarkdown });
        if (!check.ok) throw new Error(check.reason);
      }
      prepared.push({ text: b.text, replyId, atIds, autoAt });
    }

    const recentNames = new Map<string, string>();
    for (const m of conv.recentMessages) {
      if (m.userId && m.sender && m.sender !== m.userId) recentNames.set(m.userId, m.sender);
    }

    const delayPerChar = this.getConfig().qq.sendDelayPerCharMs;
    // Bind retries to a live turn and the exact resolved batch. No text is kept after failure.
    const fingerprint = createHash('sha256').update(JSON.stringify([selfId, key, prepared])).digest('hex');
    const deliveries = params.sendTurn && (this.deliveries.get(params.sendTurn) ?? new Map<string, DeliveryProgress>());
    const prior = deliveries?.get(fingerprint);
    if (params.retryId != null && (!prior || params.retryId !== prior.retryId)) {
      throw Error('重试编号已失效或与本轮会话、整组参数不符，请先核对历史');
    }
    if (prior?.inFlight) throw Error('这组消息正在发送，请等待回执');
    if (prior?.unknown) throw Error('上次投递结果未知，请先核对历史，只补发确认缺失的消息');
    const progress: DeliveryProgress = prior ?? {
      retryId: randomUUID(), sentIds: [], mentioned: [], confirmed: 0, unknown: false, inFlight: false,
    };
    if (params.sendTurn && deliveries) {
      deliveries.set(fingerprint, progress);
      this.deliveries.set(params.sendTurn, deliveries);
    }
    progress.inFlight = true;
    const { sentIds, mentioned } = progress;
    try {
      for (let i = progress.confirmed; i < prepared.length; i++) {
        const item = prepared[i];
        if (i > 0 && delayPerChar > 0) {
          const waitMs = Math.min(1500, Math.max(150, item.text.length * delayPerChar));
          await new Promise((r) => setTimeout(r, waitMs));
        }
        if (item.replyId && conv.recalled.has(item.replyId)) throw Error('引用目标已撤回');
        const segments: QQSegment[] = [];
        if (item.replyId) {
          segments.push({ type: 'reply', data: { id: item.replyId, ...(item.autoAt ? { autoAt: true } : {}) } });
        }
        if (kind === 'group' && item.atIds.length > 0) {
          for (let j = 0; j < item.atIds.length; j++) {
            const uid = item.atIds[j];
            const name = recentNames.get(uid);
            segments.push({ type: 'at', data: { qq: uid, ...(name ? { name } : {}) } });
            if (j < item.atIds.length - 1) segments.push({ type: 'text', data: { text: ' ' } });
            if (!mentioned.includes(uid)) mentioned.push(uid);
          }
          segments.push({ type: 'text', data: { text: item.text ? ` ${item.text}` : ' ' } });
        } else if (item.text) {
          segments.push({ type: 'text', data: { text: item.text } });
        }
        const receipt = await this.transport.sendMessage({ kind, peerId, segments });
        progress.confirmed++;
        if (receipt?.message_id) sentIds.push(String(receipt.message_id));
        if (i === 0) params.onFirstReceipt?.();
        conv.lastAiReplyAt = this.nowFn();
        this.reminders?.save(key, convMeta(conv));
        if (i === 0) this.emit('ai_reply', { key, at: conv.lastAiReplyAt });
        for (const uid of receipt?.mentionedUserIds ?? []) {
          if (uid && !mentioned.includes(uid)) mentioned.push(uid);
        }
      }
      deliveries?.delete(fingerprint);
    } catch (error) {
      progress.unknown = isDeliveryUnknown(error);
      const n = progress.confirmed;
      if (n === prepared.length) {
        deliveries?.delete(fingerprint);
        throw Error('全部消息已送达，记录失败，请勿重复发送：' + String(error));
      }
      if (!n && !progress.unknown) {
        deliveries?.delete(fingerprint);
        throw error;
      }
      const hint = progress.unknown ? '投递结果未知，请核对历史，勿直接重发。'
        : deliveries ? '本轮重试请保留完整参数并传 retryId=' + progress.retryId + '。' : '请只补发未送达部分。';
      throw Error('已发出前 ' + n + ' 条，' + hint + '第 ' + (n + 1) + ' 条失败：' + String(error));
    } finally {
      progress.inFlight = false;
    }

    return {
      ok: true,
      key,
      sent: prepared.length,
      messageIds: sentIds,
      ...(mentioned.length ? { mentionedUserIds: mentioned } : {}),
    };
  }

  async sendPoke(params: { key: string; targetUserId?: string | number }): Promise<Record<string, unknown>> {
    if (!this.transport) throw new Error('QQ 通道未启动');
    const { key, kind, peerId } = parseQQKey(params.key);
    if (!this.isAllowed(kind, peerId)) throw new Error(`会话 ${key} 不在允许名单内`);
    const supplied = params.targetUserId != null ? String(params.targetUserId).trim() : '';
    const targetUserId = kind === 'private' ? (supplied || peerId) : supplied;
    if (kind === 'private' && targetUserId !== peerId) {
      throw new Error('私聊戳一戳目标必须与当前私聊对象一致');
    }
    if (!/^[1-9]\d{4,19}$/.test(targetUserId)) {
      throw new Error('请提供有效的目标 QQ 号（targetUserId）');
    }
    await this.transport.sendPoke({ kind, peerId, targetUserId });
    const conv = this.ensureConv(kind, peerId);
    conv.lastAiReplyAt = this.nowFn();
    this.emit('ai_reply', { key, at: conv.lastAiReplyAt });
    return { ok: true, key, targetUserId };
  }

  /** Controlled host hooks for MediaService (keeps channel.ts focused on core messaging). */
  getMediaHost() {
    return {
      getNativeQQ: (): NativeQQ | null => (this.transport instanceof NativeQQ ? this.transport : null),
      getTransport: (): QQTransportLike | null => this.transport,
      getAccount: (): string => this.transport?.account || '',
      getSecrets: (): readonly string[] => this.getSecrets(),
      isAllowed: (kind: QQChatKind, peerId: string): boolean => this.isAllowed(kind, peerId),
      resolveRef: (key: string, ref: string | number | undefined): string | undefined => {
        const conv = this.conversations.get(key);
        const saved = this.recallViews.get(key);
        const readReferences = saved ? [...(conv?.readReferences ?? []), ...saved.readReferences] : conv?.readReferences;
        const id = resolveReferenceMessageId({ bufferId: this.bufferId, unread: conv?.unread, readReferences }, ref);
        if (id && conv?.recalled.has(id)) throw Error('引用目标已撤回');
        return id;
      },
      recordAiReply: (key: string): void => {
        const parsed = parseQQKey(key);
        const conv = this.ensureConv(parsed.kind, parsed.peerId);
        conv.lastAiReplyAt = this.nowFn();
        this.reminders?.save(key, convMeta(conv));
        this.emit('ai_reply', { key, at: conv.lastAiReplyAt });
      },
    };
  }
}
