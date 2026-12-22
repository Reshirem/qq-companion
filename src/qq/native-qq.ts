import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { QQSegment, RawQQMessage } from './model-view.ts';

export type QQChatKind = 'group' | 'private';

export interface QQFriendRequestItem {
  flag: string;
  user_id: string;
  nickname?: string;
  comment?: string;
  group_id?: string;
  is_doubt?: boolean;
  time?: number;
}

export interface QQGroupInviteItem {
  flag: string;
  group_id: string;
  group_name?: string;
  user_id?: string;
  nickname?: string;
  comment?: string;
  warning_tips?: string;
  is_doubt?: boolean;
  source?: string;
  time?: number;
}

export interface QQGroupInviteCardRow {
  message_id: string;
  user_id?: string;
  peer_id?: string;
  time?: number;
  data: string;
}

export interface NativeQQHealth {
  mode: 'native';
  connected: boolean;
  readerReady: boolean;
  accountOnline: boolean;
  hint: string;
  readerError: string;
  eventError: string;
  lastPacketAt: number;
}

export interface NativeQQOptions {
  rootDir: string;
  ntqqStateDir?: string;
}

type RpcCall = (action: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

function rpcStream(
  output: Writable,
  input: Readable,
  notification: (packet: Record<string, unknown>) => void,
): RpcCall {
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const lines = createInterface({ input });
  let next = 0;
  let closed = false;

  lines.on('line', (line) => {
    let packet: Record<string, unknown>;
    try {
      packet = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof packet.id === 'number' ? packet.id : -1;
    const req = pending.get(id);
    if (!req) {
      notification(packet);
      return;
    }
    pending.delete(id);
    clearTimeout(req.timer);
    if (packet.error) req.reject(new Error(String(packet.error)));
    else req.resolve(packet.data);
  });

  const close = (): void => {
    closed = true;
    for (const req of pending.values()) {
      clearTimeout(req.timer);
      req.reject(new Error('QQ 通道已断开'));
    }
    pending.clear();
    lines.close();
  };
  input.once('close', close);
  output.on('error', close);

  return (action, params = {}, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      if (closed || !output.writable) {
        reject(new Error('QQ 通道未连接'));
        return;
      }
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('QQ 请求超时，操作结果未知'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      output.write(JSON.stringify({ id, action, params }) + '\n');
    });
}

export class NativeQQ extends EventEmitter {
  private readonly rootDir: string;
  private readonly fallbackStateDir: string;
  private readonly pipe: string;
  private readonly token: string;
  private server: Server | null = null;
  private socket: Socket | null = null;
  private call: RpcCall | null = null;
  private read: RpcCall | null = null;
  private loader: ChildProcess | null = null;
  private reader: ChildProcess | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private readerRetry: NodeJS.Timeout | null = null;
  private closed = false;
  account = '';
  mediaRoot = '';
  health: NativeQQHealth = {
    mode: 'native',
    connected: false,
    readerReady: false,
    accountOnline: false,
    hint: '等待桌面 QQ 登录',
    readerError: '',
    eventError: '',
    lastPacketAt: 0,
  };

  constructor(options: NativeQQOptions) {
    super();
    this.rootDir = options.rootDir;
    this.fallbackStateDir = options.ntqqStateDir
      ? path.resolve(options.rootDir, options.ntqqStateDir)
      : '';
    this.pipe = `\\\\.\\pipe\\qq-companion-${randomUUID()}`;
    this.token = randomUUID();
    this.health.hint = this.environmentProblem('ntqq-probe') || this.health.hint;
    this.health.readerError = this.environmentProblem('ntqq-reader');
  }

  private resolveEnvPaths(envName: 'ntqq-probe' | 'ntqq-reader'): { pythonExe: string; stateDir: string } {
    const localState = path.join(this.rootDir, 'state');
    const localPy = path.join(localState, envName, 'venv', 'Scripts', 'python.exe');
    if (fs.existsSync(localPy)) return { pythonExe: localPy, stateDir: localState };
    if (this.fallbackStateDir) {
      const fbPy = path.join(this.fallbackStateDir, envName, 'venv', 'Scripts', 'python.exe');
      if (fs.existsSync(fbPy)) return { pythonExe: fbPy, stateDir: this.fallbackStateDir };
    }
    return { pythonExe: localPy, stateDir: localState };
  }

  private environmentProblem(name: 'ntqq-probe' | 'ntqq-reader'): string {
    const { pythonExe, stateDir } = this.resolveEnvPaths(name);
    const guide = '，请按 README 的「接入桌面 QQ」检查环境';
    if (!fs.existsSync(pythonExe)) return '缺少 ' + name + ' 的 venv/Scripts/python.exe' + guide;
    if (name === 'ntqq-reader' && !fs.existsSync(path.join(stateDir, name, 'ntqq_vfs.dll'))) {
      return '缺少 ntqq-reader/ntqq_vfs.dll' + guide;
    }
    return '';
  }

  private spawnPython(envName: 'ntqq-probe' | 'ntqq-reader', script: string, args: string[] = []): ChildProcess {
    const { pythonExe, stateDir } = this.resolveEnvPaths(envName);
    return spawn(pythonExe, ['-B', '-u', path.join(this.rootDir, 'scripts', script), ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', NTQQ_STATE_DIR: stateDir },
    });
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.pipe, () => resolve());
    });
    this.attach();
  }

  private attach(): void {
    if (this.closed || this.socket || this.loader) return;
    const child = this.spawnPython('ntqq-probe', 'ntqq-probe/attach_runtime.py');
    this.loader = child;
    let last = '';
    child.stdin?.on('error', () => {});
    child.stderr?.on('data', (d) => { last = (last + String(d)).slice(-700); });
    child.on('error', (e) => { last = e.message; });
    child.once('close', () => {
      this.loader = null;
      if (!this.socket && !this.closed) {
        this.health.hint = this.environmentProblem('ntqq-probe') || last.trim().split('\n').at(-1) || '等待桌面 QQ 连接';
        this.scheduleRetry();
      }
    });
    child.stdin?.end(JSON.stringify({ pipe: this.pipe, token: this.token }));
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.attach();
    }, 5_000);
    this.retryTimer.unref();
  }

  private startReader(hello: { account: string; pid: number; uid: string }, attempt = 0): void {
    const socket = this.socket;
    if (!socket || this.closed || this.reader) return;
    let readyAt: number | undefined;
    const child = this.spawnPython('ntqq-reader', 'ntqq_reader_service.py', [
      hello.account,
      String(hello.pid),
      hello.uid,
    ]);
    this.reader = child;
    let last = '';
    child.stderr?.on('data', (b) => { last = (last + String(b)).slice(-700); });
    child.on('error', (e) => { last = e.message; });
    const call = rpcStream(child.stdin!, child.stdout!, (packet) => {
      if (packet.ready && this.reader === child) {
        readyAt ??= Date.now();
        this.read = call;
        this.health.readerReady = true;
        this.health.readerError = '';
        if (typeof packet.mediaRoot === 'string' && packet.mediaRoot) this.mediaRoot = packet.mediaRoot;
        this.emit('reader-ready');
      }
    });
    child.once('close', () => {
      if (this.reader !== child) return;
      this.read = null;
      this.reader = null;
      this.mediaRoot = '';
      this.health.readerReady = false;
      if (this.closed || this.socket !== socket) return;
      const delays = [2, 5, 15, 30];
      const index = readyAt !== undefined && Date.now() - readyAt >= 60_000 ? 0 : Math.min(attempt, delays.length - 1);
      const seconds = delays[index];
      const reason = this.environmentProblem('ntqq-reader') || last.trim().split('\n').at(-1) || '只读连接已结束';
      this.health.readerError = reason + '，' + seconds + ' 秒后重试';
      this.readerRetry = setTimeout(() => {
        this.readerRetry = null;
        if (this.socket === socket) this.startReader(hello, index + 1);
      }, seconds * 1000);
      this.readerRetry.unref();
      this.emit('reader-offline');
    });
  }

  private accept(socket: Socket): void {
    const timeout = setTimeout(() => socket.destroy(), 3_000);
    socket.on('error', () => socket.destroy());
    const call = rpcStream(socket, socket, (packet) => {
      if (socket !== this.socket) {
        const account = String(packet.account ?? '');
        const uid = String(packet.uid ?? '');
        const pid = Number(packet.pid ?? 0);
        if (this.closed || this.socket || packet.hello !== this.token || !/^[1-9]\d+$/.test(account) || !uid) {
          socket.destroy();
          return;
        }
        clearTimeout(timeout);
        this.socket = socket;
        this.call = call;
        this.account = account;
        Object.assign(this.health, { connected: true, accountOnline: true, hint: '' });
        this.startReader({ account, pid, uid });
        this.emit('open');
        return;
      }
      if (packet.event && typeof packet.event === 'object') {
        const ev = packet.event as RawQQMessage;
        if (String(ev.self_id ?? '') !== this.account) return;
        const requestType = String((ev as unknown as Record<string, unknown>).request_type ?? '').trim();
        if (ev.post_type === 'request' && requestType) {
          this.health.lastPacketAt = Date.now();
          this.emit(`request:${requestType}`, ev);
          return;
        }
        if (ev.message_type !== 'private' && ev.message_type !== 'group') return;
        this.health.lastPacketAt = Date.now();
        if (ev.post_type === 'notice' && ev.notice_type) {
          this.emit(`notice:${ev.notice_type}`, ev);
        } else {
          this.emit(ev.message_type, ev);
        }
      } else if (packet.warning) {
        this.health.eventError = String(packet.warning).slice(0, 500);
      }
    });

    socket.once('close', () => {
      clearTimeout(timeout);
      if (socket !== this.socket) return;
      this.socket = null;
      this.call = null;
      if (this.readerRetry) clearTimeout(this.readerRetry);
      this.readerRetry = null;
      this.mediaRoot = '';
      this.reader?.kill();
      this.reader = null;
      this.read = null;
      Object.assign(this.health, {
        connected: false,
        readerReady: false,
        accountOnline: false,
        hint: '等待重新连接桌面 QQ',
      });
      this.emit('close');
      this.scheduleRetry();
    });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.readerRetry) clearTimeout(this.readerRetry);
    this.retryTimer = null;
    this.readerRetry = null;
    this.loader?.kill();
    this.reader?.kill();
    this.socket?.destroy();
    this.server?.close();
  }

  private async resolveUid(uin: string): Promise<string> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const uid =
      (await this.read?.('uid', { uin })) ||
      (await this.call('resolveUid', { uin }));
    if (!uid || typeof uid !== 'string') throw new Error('QQ 无法解析此账号的 NT UID');
    return uid;
  }

  private async peer(kind: QQChatKind, id: string): Promise<{ chatType: number; peerUid: string }> {
    return {
      chatType: kind === 'group' ? 2 : 1,
      peerUid: kind === 'group' ? String(id) : await this.resolveUid(String(id)),
    };
  }

  async getGroupList(): Promise<Array<{ group_id: string; group_name?: string }>> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    try {
      const list = await this.call('get_group_list', {});
      return Array.isArray(list) ? (list as Array<{ group_id: string; group_name?: string }>) : [];
    } catch (err) {
      if (!this.read) throw err;
      const fallback = await this.read('get_group_list', {});
      return Array.isArray(fallback) ? (fallback as Array<{ group_id: string; group_name?: string }>) : [];
    }
  }

  async getFriendList(): Promise<Array<{ user_id: string; nickname?: string; remark?: string }>> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    let list: Array<{ user_id: string; nickname?: string; remark?: string }>;
    try {
      const res = await this.call('get_friend_list', {});
      list = Array.isArray(res) ? (res as Array<{ user_id: string; nickname?: string; remark?: string }>) : [];
    } catch (err) {
      if (!this.read) throw err;
      const res = await this.read('get_friend_list', {});
      return Array.isArray(res) ? (res as Array<{ user_id: string; nickname?: string; remark?: string }>) : [];
    }
    if (this.read) {
      try {
        const fromDb = await this.read('get_friend_list', {});
        if (Array.isArray(fromDb)) {
          const seen = new Set(list.map((i) => String(i.user_id ?? '')));
          for (const row of fromDb as Array<{ user_id?: string }>) {
            const id = String(row?.user_id ?? '');
            if (id && !seen.has(id)) {
              seen.add(id);
              list.push({ user_id: id });
            }
          }
        }
      } catch {}
    }
    return list;
  }

  async getFriendRequests(): Promise<QQFriendRequestItem[]> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const call = this.call;
    const account = this.account;
    const res = await call('get_friend_requests', {}, 20_000);
    if (this.call !== call || this.account !== account) throw new Error('QQ 连接或登录账号已切换，请重新读取');
    return Array.isArray(res) ? (res as QQFriendRequestItem[]) : [];
  }

  async setFriendAddRequest(params: {
    flag: string;
    user_id: string;
    approve: boolean;
    remark?: string;
    reason?: string;
  }): Promise<unknown> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const call = this.call;
    const account = this.account;
    const res = await call('set_friend_add_request', { ...params }, 20_000);
    if (this.call !== call || this.account !== account) throw new Error('QQ 连接或登录账号已切换，操作结果未知');
    return res;
  }

  async getGroupInvites(): Promise<QQGroupInviteItem[]> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const call = this.call;
    const account = this.account;
    const res = await call('get_group_invites', {}, 20_000);
    if (this.call !== call || this.account !== account) throw new Error('QQ 连接或登录账号已切换，请重新读取');
    return Array.isArray(res) ? (res as QQGroupInviteItem[]) : [];
  }

  async setGroupInviteRequest(params: {
    flag: string;
    group_id: string;
    approve: boolean;
    reason?: string;
  }): Promise<unknown> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const call = this.call;
    const account = this.account;
    const res = await call('set_group_invite_request', { ...params }, 20_000);
    if (this.call !== call || this.account !== account) throw new Error('QQ 连接或登录账号已切换，操作结果未知');
    return res;
  }

  async scanGroupInviteCards(): Promise<QQGroupInviteCardRow[]> {
    if (!this.read) return [];
    const res = await this.read('group_invite_cards', { days: 7, limit: 50 }, 30_000);
    return Array.isArray(res) ? (res as QQGroupInviteCardRow[]) : [];
  }

  async getHistory(params: {
    kind: QQChatKind;
    peerId: string;
    count: number;
    anchorId?: string;
    reverseOrder?: boolean;
  }): Promise<RawQQMessage[]> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const query = {
      kind: params.kind,
      peer: String(params.peerId),
      count: params.count,
      anchor: params.anchorId,
      older: params.reverseOrder !== false,
    };
    if (this.read) {
      const messages = (await this.read('history', query)) as RawQQMessage[];
      const hydrateIds = messages
        .filter((row) =>
          row.message?.some(
            (s) =>
              s.type === 'notice' ||
              s.data?.incomplete === true ||
              (s.type === 'card' && !s.data?.data),
          ),
        )
        .map((row) => String(row.message_id));
      if (hydrateIds.length) {
        const hydrated = (await this.call('history', {
          peer: await this.peer(params.kind, params.peerId),
          ids: hydrateIds,
        }).catch(() => [])) as RawQQMessage[];
        for (let i = 0; i < messages.length; i++) {
          const resolved = hydrated.find((r) => String(r.message_id) === String(messages[i].message_id));
          if (!resolved) continue;
          const origHasNotice = messages[i].message?.some((s) => s.type === 'notice');
          if (origHasNotice) {
            if (resolved.notice_type === 'notify' && resolved.sub_type === 'poke') messages[i] = resolved;
          } else if (Array.isArray(resolved.message) && resolved.message.length > 0) {
            messages[i] = resolved;
          }
        }
      }
      if (messages.length || !query.anchor) return messages;
      if (query.count === 1) {
        return (await this.call('history', {
          peer: await this.peer(params.kind, params.peerId),
          ids: [String(query.anchor)],
        })) as RawQQMessage[];
      }
    }
    return (await this.call('history', {
      ...query,
      peer: await this.peer(params.kind, params.peerId),
    })) as RawQQMessage[];
  }

  async getHistoryRange(params: {
    kind: QQChatKind;
    peerId: string;
    afterUnixSec: number;
    afterNativeId?: string;
    count?: number;
  }): Promise<RawQQMessage[]> {
    if (!this.read) return [];
    const count = Math.max(1, Math.min(500, Math.round(Number(params.count) || 200)));
    return (await this.read('range', {
      kind: params.kind,
      peer: String(params.peerId),
      afterUnixSec: Math.max(0, Math.floor(Number(params.afterUnixSec) || 0)),
      afterNativeId: String(params.afterNativeId ?? '').trim(),
      count,
    })) as RawQQMessage[];
  }

  async catchup(params: {
    kind: QQChatKind;
    start: number;
    end: number;
    cursor?: [number, string] | null;
  }): Promise<{ events: RawQQMessage[]; next: [number, string] | null }> {
    if (!this.read) return { events: [], next: null };
    return (await this.read('catchup', params)) as { events: RawQQMessage[]; next: [number, string] | null };
  }

  async sendMessage(params: { kind: QQChatKind; peerId: string; segments: QQSegment[] }): Promise<{ message_id?: string; mentionedUserIds?: string[] }> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const call = this.call;
    const peer = await this.peer(params.kind, params.peerId);
    const resolved: QQSegment[] = [];
    for (const seg of params.segments) {
      if (seg.type === 'at') {
        const qq = String(seg.data?.qq ?? '').trim();
        if (qq.toLowerCase() === 'all') throw new Error('不支持 @全体成员，请指定具体群成员 QQ 号');
        if (!/^[1-9]\d{4,19}$/.test(qq)) throw new Error(`无效的 @ 目标 QQ 号：${qq}`);
        const uid = await this.resolveUid(qq);
        resolved.push({
          ...seg,
          data: { ...seg.data, qq, uid },
        });
      } else {
        resolved.push(seg);
      }
    }
    return (await call('send', { peer, message: resolved })) as { message_id?: string; mentionedUserIds?: string[] };
  }

  async sendPoke(params: { kind: QQChatKind; peerId: string; targetUserId: string }): Promise<unknown> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const targetUin = String(params.targetUserId ?? '');
    const aioUin = params.kind === 'group' ? String(params.peerId ?? '') : targetUin;
    if (![targetUin, aioUin].every((id) => /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 9223372036854775807n)) {
      throw new Error('QQ 戳一戳目标或会话编号无效');
    }
    const call = this.call;
    const account = this.account;
    const peer = await this.peer(params.kind, aioUin);
    if (this.call !== call || this.account !== account) {
      throw new Error('QQ 连接或登录账号已切换，未发送戳一戳');
    }
    return call('poke', { peer, targetUin, aioUin });
  }

  async getGroupMemberList(groupId: string): Promise<Array<{ user_id: string; nickname?: string; card?: string; role?: string }>> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const res = await this.call('get_group_member_list', { group_id: String(groupId) });
    return Array.isArray(res) ? (res as Array<{ user_id: string; nickname?: string; card?: string; role?: string }>) : [];
  }

  async getRawMessage(params: { kind: QQChatKind; peerId: string; messageId: string }): Promise<RawQQMessage | null> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const peer = await this.peer(params.kind, params.peerId);
    const res = await this.call('get_raw_message', { peer, messageId: String(params.messageId) });
    return res && typeof res === 'object' ? (res as RawQQMessage) : null;
  }

  async getRecommendContactArk(params: { targetKind: 'user' | 'group'; targetId: string; phone?: string }): Promise<string> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const res = (await this.call('get_recommend_contact_ark', {
      targetKind: params.targetKind,
      targetId: String(params.targetId),
      ...(params.phone ? { phone: params.phone } : {}),
    })) as { arkJson?: string } | null;
    const arkJson = String(res?.arkJson ?? '').trim();
    if (!arkJson) throw new Error('QQ 未返回有效的推荐名片 Ark JSON');
    return arkJson;
  }

  async sendForwardMessages(params: {
    srcKind: QQChatKind;
    srcPeerId: string;
    dstKind: QQChatKind;
    dstPeerId: string;
    messageIds: string[];
    comment?: string;
    single?: boolean;
  }): Promise<{ message_id?: string; forwarded?: number; single?: boolean }> {
    if (!this.call) throw new Error(this.health.hint || 'QQ 独立通道未连接');
    const [srcPeer, dstPeer] = await Promise.all([
      this.peer(params.srcKind, params.srcPeerId),
      this.peer(params.dstKind, params.dstPeerId),
    ]);
    return (await this.call(
      'send_forward_msgs',
      {
        srcPeer,
        dstPeer,
        messageIds: params.messageIds.map(String),
        ...(params.comment ? { comment: params.comment } : {}),
        ...(params.single === true ? { single: true } : {}),
      },
      25_000,
    )) as { message_id?: string; forwarded?: number; single?: boolean };
  }

  async scanHistoryCards(params: {
    days?: number;
    limit?: number;
    allowedGroups?: string[];
    allowedPrivate?: string[];
    denyGroups?: string[];
    denyPrivate?: string[];
    allowAll?: boolean;
  } = {}): Promise<Array<{ key: string; messageId: string; time: number; data: string }>> {
    if (!this.read) return [];
    const res = await this.read('scan_cards', params, 30_000);
    return Array.isArray(res) ? (res as Array<{ key: string; messageId: string; time: number; data: string }>) : [];
  }

  /** Expose active RPC handles for companion media helpers (native-media.ts). */
  getMediaBridge(): {
    call: RpcCall | null;
    read: RpcCall | null;
    account: string;
    closed: boolean;
    resolvePeer: (kind: QQChatKind, id: string) => Promise<{ chatType: number; peerUid: string }>;
  } {
    return {
      call: this.call,
      read: this.read,
      account: this.account,
      closed: this.closed,
      resolvePeer: (kind, id) => this.peer(kind, id),
    };
  }
}
