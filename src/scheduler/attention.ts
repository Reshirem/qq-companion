import { EventEmitter } from 'node:events';
import type { CompanionConfig } from '../config.ts';
import {
  type DelegateTaskRow,
  type LifeStore,
  type SelfIntentRow,
  type SelfThoughtRow,
} from '../life/store.ts';
import type { RecallEvent, IncomingQQEvent, QQChannel, SocialRequestEvent } from '../qq/channel.ts';
import { summarizeFailures } from '../runtime/failure-review.ts';
import { foregroundEvent, localTime } from '../runtime/foreground-event.ts';
import { AUTO_HISTORY_MAX_BYTES, describeAge, serializeModelData } from '../qq/model-view.ts';
import { NonRetryableTurnError, type BrainTurnOptions, type TrustTier } from '../runtime/brain.ts';
import type { EvalTrigger } from '../runtime/eval-store.ts';
import type { AcpStatusSnapshot } from '../runtime/grok-acp.ts';
import type { DecisionGate, DecisionGateImage } from './decision-gate.ts';

export type WakePriority = 1 | 2 | 3;

export interface QueuedWake {
  key: string;
  priority: WakePriority;
  reason: string;
  userId: string;
  messageId: string;
  seq: number;
  unreadCount: number;
  at: number;
  /** 普通门禁留下的当前话题。只在这一次叫醒里带给主会话，不累积。 */
  topicNote?: string;
  replyBaselineAt?: number;
  replyTargetIsSelf?: boolean;
  exchangeStreak?: number;
  needsConfirm?: boolean;
  confirmAttempts?: number;
}

export interface RuntimeLike {
  getActiveTurn?(): import('../runtime/brain.ts').ActiveTurnSnapshot | null;
  getStatus(): Pick<AcpStatusSnapshot, 'state' | 'roleName'> & { context?: { tokens: number } };
  sendPrompt(text: string, options?: BrainTurnOptions): Promise<unknown>;
  compact?(guidance: string): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface SchedulerStatusSnapshot {
  sleeping: boolean;
  sleepSchedule: { enabled: boolean; sleepTime: string; wakeTime: string };
  pendingCount: number;
  pendingKeys: string[];
  hotGroups: number;
  coldPending: number;
  flushing: boolean;
  consecutiveErrors: number;
  backoffUntil: number;
  lastFailureReason: string;
  gateStats: ReturnType<DecisionGate['getStats']>;
}

export interface AttentionChannelLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  getLastAiReplyAt(key: string): number;
  getStatus?: QQChannel['getStatus'];
  getUnreadCount?(key: string): number;
  isRecalled?(key: string, id: string): boolean;
  isKeyAllowed?(key: string): boolean;
  getRecentContext(key: string, count?: number): ReturnType<QQChannel['getRecentContext']>;
  prepareHistory?: QQChannel['prepareHistory'];
  clearRecallViews?: QQChannel['clearRecallViews'];
  sendMessage?: QQChannel['sendMessage'];
  markDelivered(key: string, seq: number): void;
}

export interface AttentionSchedulerOptions {
  getConfig: () => CompanionConfig;
  channel: AttentionChannelLike;
  decisionGate: DecisionGate;
  runtime: RuntimeLike;
  lifeStore?: LifeStore;
  fetchGateImages?: (key: string, messageIds: readonly string[], maxImages: number) => Promise<DecisionGateImage[]>;
  initialSleeping?: boolean;
  p1MergeMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  onSleepChange?: (sleeping: boolean) => void;
  onLifeChange?: () => void;
  onDrawingChange?: () => void;
  onActivity?: () => void;
  now?: () => number;
}

interface PendingDebounce {
  timer: NodeJS.Timeout;
  firstAt: number;
  latestEvent: IncomingQQEvent;
  deferredOnce: boolean;
}

export const GROUP_SUMMARY_TTL_MS = 20 * 60_000;

function isGroupReplyWake(item: Pick<QueuedWake, 'key' | 'reason' | 'replyTargetIsSelf'>): boolean {
  if (!item.key.startsWith('group:')) return false;
  return item.replyTargetIsSelf === undefined ? item.reason === 'reply' : item.replyTargetIsSelf;
}

export function formatMetadataWakePrompt(item: QueuedWake, trust: TrustTier, now: number, loaded = false): string {
  const { key, userId, reason, messageId, exchangeStreak, needsConfirm } = item;
  if (reason === 'friendRequest' || reason === 'groupInvite') {
    return foregroundEvent('qq.' + reason, key, trust, now, { userId });
  }
  return foregroundEvent('qq.message', key, trust, now, {
    reason, ...(item.replyTargetIsSelf && reason !== 'reply' && { replyTargetIsSelf: true }),
    messageId: messageId ? 'id:' + messageId : undefined,
    ...(!loaded && { history: 'unavailable', userId, unread: item.unreadCount }),
    ...((exchangeStreak ?? 0) >= 2 && { exchangeStreak }),
    ...(needsConfirm && { interrupted: true }),
  });
}

/**
 * Pure trust classification for a QQ wake batch:
 * ONLY a pure private:<ownerQQ> batch (no group chats, no third-party users, no social requests)
 * receives `trusted` host authority. Any mixed batch or group wake drops to `external`.
 */
export function classifyWakeBatchTrust(batch: readonly QueuedWake[], ownerQQ: string): TrustTier {
  const owner = String(ownerQQ ?? '').trim();
  if (!owner || batch.length === 0) return 'external';
  const ownerKey = `private:${owner}`;
  const allPureOwnerDm = batch.every(
    (item) =>
      item.key === ownerKey &&
      item.userId === owner &&
      item.reason !== 'friendRequest' &&
      item.reason !== 'groupInvite',
  );
  return allPureOwnerDm ? 'trusted' : 'external';
}

/**
 * Pure trust classification for proactive wakes (`delegate`, `self-intent`, `self-thought`):
 * ONLY WebUI console or pure `private:<ownerQQ>` targets retain `trusted` authority.
 * Any external group chat or non-owner DM target drops to `external`, because proactive
 * prompts direct the foreground brain to inspect external chat history before replying.
 */
export function classifyProactiveTargetTrust(
  targetKey: string | undefined,
  ownerQQ: string,
  options: { emptyIsWebui?: boolean } = {},
): TrustTier {
  const clean = String(targetKey ?? '').trim().toLowerCase();
  if (!clean) return options.emptyIsWebui ? 'trusted' : 'external';
  if (clean === 'webui') return 'trusted';
  const owner = String(ownerQQ ?? '').trim().toLowerCase();
  if (owner && clean === `private:${owner}`) return 'trusted';
  return 'external';
}

function localHhMm(ms: number): string {
  const d = new Date(ms);
  const hh = d.getHours() < 10 ? `0${d.getHours()}` : String(d.getHours());
  const mm = d.getMinutes() < 10 ? `0${d.getMinutes()}` : String(d.getMinutes());
  return `${hh}:${mm}`;
}

export class AttentionScheduler extends EventEmitter {
  private readonly getConfig: () => CompanionConfig;
  private readonly channel: AttentionSchedulerOptions['channel'];
  private readonly decisionGate: DecisionGate;
  private readonly runtime: RuntimeLike;
  private readonly lifeStore?: LifeStore;
  private readonly fetchGateImages?: AttentionSchedulerOptions['fetchGateImages'];
  private readonly p1MergeMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly onSleepChange?: (sleeping: boolean) => void;
  private readonly onLifeChange?: () => void;
  private readonly onDrawingChange?: () => void;
  private readonly onActivity?: () => void;
  private readonly nowFn: () => number;

  private sleeping: boolean;
  private pending = new Map<string, QueuedWake>();
  private pendingDelegateReports: DelegateTaskRow[] = [];
  private reportingDrawingId = 0;
  private activeTurnTrustTier: TrustTier = 'trusted';
  private activeTurnSourceScope = 'webui';
  private handingOffThought = false;
  private chatTurn?: {
    scope: string;
    wakeMessageId?: string;
    drawingContext?: { account: string; requester: string };
    receipt?: Promise<unknown>;
    handoff?: BrainTurnOptions['delegateReview'];
    drawing?: DelegateTaskRow['drawing'];
  };
  private hotDebounces = new Map<string, PendingDebounce>();
  private coldDebounces = new Map<string, PendingDebounce>();
  private deferredWhileBusy = new Map<string, { mode: 'hot' | 'cold'; entry: PendingDebounce }>();
  private evaluatingPassive = new Map<string, { stale: boolean }>();
  private coldBuckets = new Map<string, { since: number; count: number }>();
  private hotRearmAt = new Map<string, number>();
  private gateSeenSeq = new Map<string, number>();
  /** 每个群此刻还在聊的滚动摘要（带更新时间，超 TTL 自动过期，整段替换不累积）。 */
  private groupSummaries = new Map<string, { text: string; updatedAt: number }>();
  private replyExchanges = new Map<string, { count: number; lastPeerAt: number }>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushDueAt = 0;
  private scheduleTimer: NodeJS.Timeout | null = null;
  private lastClockMinute = '';
  private flushing = false;
  private started = false;
  private consecutiveErrors = 0;
  private backoffUntil = 0;
  private lastFailureReason = '';
  private lastAutoCompactAt = 0;

  private readonly onIncomingBound: (ev: IncomingQQEvent) => void;
  private readonly onSocialRequestBound: (ev: SocialRequestEvent) => void;
  private readonly onTurnEndBound: (ev?: { trigger?: string; stopReason?: string; errorText?: string }) => void;

  constructor(options: AttentionSchedulerOptions) {
    super();
    this.getConfig = options.getConfig;
    this.channel = options.channel;
    this.decisionGate = options.decisionGate;
    this.runtime = options.runtime;
    this.lifeStore = options.lifeStore;
    this.fetchGateImages = options.fetchGateImages;
    this.p1MergeMs = options.p1MergeMs ?? 1200;
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? 30_000);
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 30 * 60_000);
    this.onSleepChange = options.onSleepChange;
    this.onLifeChange = options.onLifeChange;
    this.onDrawingChange = options.onDrawingChange ?? options.onLifeChange;
    this.onActivity = options.onActivity;
    this.nowFn = options.now ?? (() => Date.now());
    this.sleeping = options.initialSleeping === true;
    this.onIncomingBound = (ev) => this.handleIncoming(ev);
    this.onSocialRequestBound = (ev) => this.handleSocialRequest(ev);
    this.onTurnEndBound = (ev) => {
      // Turns started by flush() or rollover compact() finalize in their own try/catch/finally.
      if (this.flushing || ev?.trigger === 'compact') return;
      this.channel.clearRecallViews?.();
      const stopReason = typeof ev?.stopReason === 'string' ? ev.stopReason.toLowerCase() : '';
      const isError = stopReason === 'error' || Boolean(ev?.errorText);
      const isCanceled = stopReason === 'canceled' || stopReason === 'cancelled';
      if (isError) return;
      if (!isCanceled && (this.consecutiveErrors > 0 || this.backoffUntil > 0 || this.lastFailureReason)) {
        this.consecutiveErrors = 0;
        this.backoffUntil = 0;
        this.lastFailureReason = '';
        this.emit('status', this.getStatus());
      }
      if (this.backoffUntil > this.nowFn()) return;
      if (!this.sleeping && this.pending.size > 0) {
        void this.flush();
      } else if (!this.sleeping && this.deferredWhileBusy.size > 0) {
        this.drainDeferredWhileBusy();
      } else {
        void this.flushProactive();
      }
    };
  }

  private drainDeferredWhileBusy(): void {
    if (this.sleeping || this.flushing || this.deferredWhileBusy.size === 0) return;
    if (this.backoffUntil > this.nowFn()) return;
    if (this.runtime.getStatus().state === 'busy') return;
    const queued = [...this.deferredWhileBusy.values()];
    this.deferredWhileBusy.clear();
    for (const item of queued) void this.evaluatePassive(item.mode, item.entry);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.channel.on('status', this.onDrawingReady);
    this.runtime.on('status', this.onDrawingReady);
    this.channel.on('recall', this.onRecall as (...args: unknown[]) => void);
    this.channel.on('incoming', this.onIncomingBound as (...args: unknown[]) => void);
    this.channel.on('social_request', this.onSocialRequestBound as (...args: unknown[]) => void);
    this.runtime.on('turn_end', this.onTurnEndBound as (...args: unknown[]) => void);
    this.scheduleTimer = setInterval(() => this.checkSleepClock(), 30_000);
    this.scheduleTimer.unref();
  }

  stop(): void {
    this.channel.clearRecallViews?.();
    this.started = false;
    this.channel.off('status', this.onDrawingReady);
    this.runtime.off('status', this.onDrawingReady);
    this.channel.off('recall', this.onRecall as (...args: unknown[]) => void);
    this.channel.off('incoming', this.onIncomingBound as (...args: unknown[]) => void);
    this.channel.off('social_request', this.onSocialRequestBound as (...args: unknown[]) => void);
    this.runtime.off('turn_end', this.onTurnEndBound as (...args: unknown[]) => void);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    for (const d of this.hotDebounces.values()) clearTimeout(d.timer);
    for (const d of this.coldDebounces.values()) clearTimeout(d.timer);
    this.hotDebounces.clear();
    this.coldDebounces.clear();
    this.coldBuckets.clear();
    this.hotRearmAt.clear();
    this.groupSummaries.clear();
    this.deferredWhileBusy.clear();
    this.replyExchanges.clear();
    this.flushTimer = null;
    this.flushDueAt = 0;
    this.scheduleTimer = null;
  }

  isSleeping(): boolean {
    return this.sleeping;
  }

  setSleeping(next: boolean): SchedulerStatusSnapshot {
    if (this.sleeping !== next) {
      this.sleeping = next;
      this.onSleepChange?.(next);
      this.emit('status', this.getStatus());
      if (!next) {
        if (this.pending.size > 0) this.scheduleFlush(100);
        else void this.flushProactive();
      }
    }
    return this.getStatus();
  }

  getActiveTrustTier(): TrustTier {
    return this.activeTurnTrustTier;
  }

  getActiveSourceScope(): string {
    return this.activeTurnSourceScope;
  }

  isHandingOffThought(): boolean {
    return this.handingOffThought;
  }

  isCurrentTurnOwnerAuthorized(): boolean {
    return this.activeTurnTrustTier === 'trusted';
  }

  getSendTurn(): object | undefined { return this.chatTurn; }

  drawingHandoff(scope: string) {
    return this.chatTurn?.scope === scope ? this.chatTurn.drawing : undefined;
  }

  drawingRequestId(scope: string) {
    return this.chatTurn?.scope === scope ? this.chatTurn.wakeMessageId : undefined;
  }

  /** The first current history page gets the same context with or without Native prefetch. */
  withDrawingContext(scope: string, turn: object | undefined, page: Record<string, unknown>, maxChars?: number) {
    const current = this.chatTurn;
    if (!current?.drawingContext || current !== turn || current.scope !== scope || !page.count) return page;
    const { account, requester } = current.drawingContext;
    current.drawingContext = undefined;
    if (!account || this.channel.getStatus?.().account !== account) return page;
    const rows = this.lifeStore?.recentDrawings(scope, account, requester, this.activeTurnTrustTier);
    if (!rows?.length) return page;
    // History has already selected whole messages and computed its unread cursor.
    // Fit only optional hints into the remaining space, newest first.
    const size = (s: string) => maxChars ? s.length : Buffer.byteLength(s);
    const room = (maxChars ?? AUTO_HISTORY_MAX_BYTES) - size(serializeModelData(page,this.nowFn()));
    while (rows.length) {
      if (size(',"recentDrawings":' + JSON.stringify(rows)) <= room) return { ...page, recentDrawings:rows };
      rows.shift();
    }
    return page;
  }

  /** Capture the turn before awaiting QQ so a late receipt can't acknowledge the next chat. */
  textReceipt(scope: string) {
    const turn = this.chatTurn;
    if (turn?.scope === scope && !turn.handoff) return () => { turn.receipt = Promise.resolve(); };
  }

  prepareDelegate(scope: string, ack: unknown, name = 'self_delegate') {
    const turn = this.chatTurn;
    if (!turn) return;
    const evidence = () => {
      const calls = this.runtime.getActiveTurn?.()?.tools ?? [];
      // A successful start supersedes previous failed delegation attempts.
      return summarizeFailures([...calls, { name, status:'done' }], turn.handoff);
    };
    return async () => {
      if (turn !== this.chatTurn || turn.scope !== scope) throw Error('发起委派的聊天已结束');
      if (turn.handoff) return { review: evidence() };
      const sentAck = !turn.receipt;
      if (!turn.receipt) {
        const text = typeof ack === 'string' ? ack.trim() : '';
        if (!text) throw Error('请在 ' + name + ' 的 ack 里写一句给当前会话的接话，再次调用。任务尚未启动。');
        if (!this.channel.sendMessage) throw Error('QQ 通道未就绪');
        turn.receipt = this.channel.sendMessage({key:scope, messages:[text]});
      }
      const receipt = turn.receipt;
      try { await receipt; }
      catch (err) {
        if (turn.receipt === receipt) turn.receipt = undefined;
        throw err;
      }
      if (turn !== this.chatTurn) throw Error('发起委派的聊天已结束');
      return { review: evidence(), acknowledged: true, sentAck };
    };
  }

  enqueueDelegateCompletion(task: DelegateTaskRow): void {
    const target = String(task.notifyTargetKey ?? '').trim().toLowerCase();
    if (!target || task.parentTaskId || task.id === this.reportingDrawingId) return;
    if (task.drawing && this.lifeStore?.getDelegateTask(task.id)?.drawing?.reported) return;
    if (!this.pendingDelegateReports.some((t) => t.id === task.id)) {
      this.pendingDelegateReports.push(task);
    }
    this.notifyProactiveReady();
  }

  consumeDelegateReport(id: number, scope: string): boolean {
    // Reading a drawing's progress never replaces its delivery turn.
    const index = this.pendingDelegateReports.findIndex(t => !t.drawing && t.id === id && t.notifyTargetKey === scope);
    if (index < 0) return false;
    this.pendingDelegateReports.splice(index, 1);
    return true;
  }

  private shouldAutoCompact(nowMs: number): boolean {
    const limit = this.getConfig().brain.autoCompactTokens || this.getConfig().grok.autoCompactTokens;
    if (!limit || limit <= 0 || !this.runtime.compact) return false;
    if (nowMs - this.lastAutoCompactAt < 180_000) return false;
    const st = this.runtime.getStatus();
    if (st.state !== 'ready') return false;
    return (st.context?.tokens ?? 0) >= limit;
  }

  private readonly onDrawingReady = () => {
    if (this.pendingDelegateReports.some(t => t.drawing && this.canReport(t))) this.notifyProactiveReady();
  };

  private canReport(task: DelegateTaskRow): boolean {
    if (this.sleeping && task.notifyTargetKey && task.notifyTargetKey !== 'webui') return false;
    if (!task.drawing?.requestMessageId) return true;
    const qq = this.channel.getStatus?.();
    return this.runtime.getStatus().state === 'ready' && Boolean(qq?.connected) &&
      qq?.account === task.drawing.account && this.channel.isKeyAllowed?.(task.notifyTargetKey) !== false;
  }

  private hasEligibleDevReport(): boolean {
    return this.pendingDelegateReports.some(t => this.canReport(t));
  }

  notifyProactiveReady(): void {
    const now = this.nowFn();
    if (this.flushing) return;
    if (this.sleeping && !this.hasEligibleDevReport() && !this.shouldAutoCompact(now)) return;
    if (!this.sleeping && this.pending.size > 0) return;
    if (this.runtime.getStatus().state === 'busy') return;
    if (this.backoffUntil > now) return;
    void this.flushProactive();
  }

  checkSleepClock(nowMs = this.nowFn()): void {
    const ss = this.getConfig().scheduler.sleepSchedule;
    if (ss.enabled && ss.sleepTime && ss.wakeTime) {
      const hhmm = localHhMm(nowMs);
      if (hhmm !== this.lastClockMinute) {
        this.lastClockMinute = hhmm;
        if (hhmm === ss.sleepTime && !this.sleeping) this.setSleeping(true);
        else if (hhmm === ss.wakeTime && this.sleeping) this.setSleeping(false);
      }
    }
    if (!this.sleeping && !this.flushing && this.pending.size === 0 && this.backoffUntil <= nowMs) {
      void this.flushProactive();
    }
  }

  getStatus(): SchedulerStatusSnapshot {
    const cfg = this.getConfig();
    return {
      sleeping: this.sleeping,
      sleepSchedule: { ...cfg.scheduler.sleepSchedule },
      pendingCount: this.pending.size,
      pendingKeys: [...this.pending.keys()],
      hotGroups: this.hotDebounces.size,
      coldPending: this.coldDebounces.size,
      flushing: this.flushing,
      consecutiveErrors: this.consecutiveErrors,
      backoffUntil: this.backoffUntil,
      lastFailureReason: this.lastFailureReason,
      gateStats: this.decisionGate.getStats(),
    };
  }

  clearBackoff(options: { flushNow?: boolean } = {}): SchedulerStatusSnapshot {
    const hadBackoff = this.consecutiveErrors > 0 || this.backoffUntil > 0 || Boolean(this.lastFailureReason);
    this.consecutiveErrors = 0;
    this.backoffUntil = 0;
    this.lastFailureReason = '';
    if (hadBackoff) this.emit('status', this.getStatus());
    if (
      (hadBackoff || options.flushNow) &&
      !this.sleeping &&
      this.pending.size > 0 &&
      !this.flushing &&
      this.runtime.getStatus().state !== 'busy'
    ) {
      this.scheduleFlush(50);
    }
    return this.getStatus();
  }

  private recordGroupReplyExchange(ev: IncomingQQEvent, now: number, lastReplyAt: number, windowMs: number): number {
    const isReply = ev.kind === 'group' && (ev.replyTargetIsSelf === true || ev.directWakeReason === 'reply');
    if (!isReply || ev.isOwner) return 0;
    if (this.replyExchanges.size > 200) {
      for (const [k, v] of this.replyExchanges) {
        if (now - v.lastPeerAt > windowMs) this.replyExchanges.delete(k);
      }
    }
    const peerKey = `${ev.key}|${ev.userId}`;
    const prev = this.replyExchanges.get(peerKey);
    if (!prev || now - prev.lastPeerAt > windowMs || lastReplyAt <= 0 || now - lastReplyAt > windowMs) {
      this.replyExchanges.set(peerKey, { count: 1, lastPeerAt: now });
      return 1;
    }
    if (lastReplyAt > prev.lastPeerAt) {
      const nextCount = prev.count + 1;
      this.replyExchanges.set(peerKey, { count: nextCount, lastPeerAt: now });
      return nextCount;
    }
    prev.lastPeerAt = now;
    return prev.count;
  }

  /** Friend/group-invite request notice: queue a P1 metadata-only wake (ids only, never applicant text). */
  handleSocialRequest(ev: SocialRequestEvent): void {
    const isFriend = ev.kind === 'friend';
    if (isFriend && !ev.userId) return;
    if (!isFriend && !ev.groupId) return;
    const key = isFriend ? `social:friend:${ev.userId}` : `social:group:${ev.groupId}`;
    this.enqueue({
      key,
      priority: 1,
      reason: isFriend ? 'friendRequest' : 'groupInvite',
      userId: isFriend ? ev.userId : (ev.userId ?? ''),
      messageId: '',
      seq: 0,
      unreadCount: 0,
      at: this.nowFn(),
    });
    if (!this.sleeping) this.scheduleFlush(this.p1MergeMs);
  }

  handleIncoming(ev: IncomingQQEvent): void {
    const cfg = this.getConfig();
    this.lifeStore?.markIncomingReply(ev.key);
    // P1 direct wake: bypasses decision-gate completely.
    if (ev.directWakeReason) {
      const now = this.nowFn();
      const lastReplyAt = this.channel.getLastAiReplyAt(ev.key);
      const isReply = ev.kind === 'group' && (ev.replyTargetIsSelf === true || ev.directWakeReason === 'reply');
      const exchangeStreak = this.recordGroupReplyExchange(ev, now, lastReplyAt, cfg.scheduler.hotWindowMs);
      this.cancelDebounces(ev.key);
      this.gateSeenSeq.set(ev.key, Math.max(this.gateSeenSeq.get(ev.key) ?? 0, ev.seq));
      this.enqueue({
        key: ev.key,
        priority: 1,
        reason: ev.directWakeReason,
        userId: ev.userId,
        messageId: ev.messageId,
        seq: ev.seq,
        unreadCount: ev.unreadCount,
        at: now,
        replyBaselineAt: lastReplyAt,
        replyTargetIsSelf: isReply,
        ...(exchangeStreak >= 2 ? { exchangeStreak } : {}),
      });
      if (!this.sleeping) this.scheduleFlush(this.p1MergeMs);
      return;
    }

    if (ev.kind !== 'group' || this.sleeping) return;

    const now = this.nowFn();
    const lastReplyAt = this.channel.getLastAiReplyAt(ev.key);
    const isHot = lastReplyAt > 0 && now - lastReplyAt <= cfg.scheduler.hotWindowMs;

    if (isHot && cfg.qq.reminders.groupFollowup) {
      this.coldBuckets.delete(ev.key);
      this.cancelColdTimer(ev.key);
      this.armHotDebounce(ev, now);
      return;
    }

    if (!isHot && cfg.qq.reminders.groupActivity) {
      this.noteColdMessage(ev, now);
    }
  }

  private readonly onRecall = ({ key, messageId, unreadCount, replacement }: RecallEvent) => {
    const account = String(this.channel.getStatus?.().account || '');
    if (account && this.lifeStore?.withdrawDrawings(account, key, 'id:' + messageId)) this.onDrawingChange?.();
    const active = this.evaluatingPassive.get(key);
    if (active) active.stale = true;
    this.groupSummaries.delete(key);
    if (!unreadCount || this.hotDebounces.get(key)?.latestEvent.messageId === messageId ||
        this.coldDebounces.get(key)?.latestEvent.messageId === messageId ||
        this.deferredWhileBusy.get(key)?.entry.latestEvent.messageId === messageId) {
      this.cancelDebounces(key);
      this.coldBuckets.delete(key);
    }
    const wake = this.pending.get(key);
    if (!wake) return;
    if (wake.messageId !== messageId && unreadCount) {
      wake.unreadCount = unreadCount;
      delete wake.topicNote;
    } else if (wake.priority === 1 && replacement) {
      const { messageId, seq, reason, userId } = replacement;
      this.pending.set(key, { key, priority: 1, messageId, seq, reason, userId, unreadCount,
        at: wake.at, replyBaselineAt: wake.replyBaselineAt });
    } else {
      this.pending.delete(key);
    }
    this.emit('status', this.getStatus());
  };

  private cancelColdTimer(key: string): void {
    const cold = this.coldDebounces.get(key);
    if (!cold) return;
    clearTimeout(cold.timer);
    this.coldDebounces.delete(key);
  }

  /** 冷群按安静时长或条数先到先问。热窗口内不计数，问完两者都清零。 */
  private noteColdMessage(ev: IncomingQQEvent, now: number): void {
    const sched = this.getConfig().scheduler;
    const bucket = this.coldBuckets.get(ev.key) ?? { since: now, count: 0 };
    bucket.count += 1;
    this.coldBuckets.set(ev.key, bucket);
    const quietDue = bucket.since + sched.coldQuietMs;
    const byCount = bucket.count >= sched.coldMessageThreshold;
    const byTime = now >= quietDue;
    if (byCount || byTime) {
      this.cancelColdTimer(ev.key);
      this.resetColdBucket(ev.key);
      void this.evaluatePassive('cold', {
        firstAt: bucket.since,
        latestEvent: ev,
        deferredOnce: false,
        timer: setTimeout(() => undefined, 0),
      });
      return;
    }
    this.armColdTimer(ev, quietDue - now);
  }

  private resetColdBucket(key: string): void {
    this.coldBuckets.delete(key);
  }

  private armColdTimer(ev: IncomingQQEvent, delayMs: number): void {
    this.cancelColdTimer(ev.key);
    const entry: PendingDebounce = {
      firstAt: this.nowFn(),
      latestEvent: ev,
      deferredOnce: false,
      timer: setTimeout(() => {
        this.coldDebounces.delete(ev.key);
        this.resetColdBucket(ev.key);
        void this.evaluatePassive('cold', entry);
      }, Math.max(0, delayMs)),
    };
    entry.timer.unref();
    this.coldDebounces.set(ev.key, entry);
    this.emit('status', this.getStatus());
  }

  private cancelDebounces(key: string): void {
    const hot = this.hotDebounces.get(key);
    if (hot) {
      clearTimeout(hot.timer);
      this.hotDebounces.delete(key);
    }
    const cold = this.coldDebounces.get(key);
    if (cold) {
      clearTimeout(cold.timer);
      this.coldDebounces.delete(key);
    }
    this.deferredWhileBusy.delete(key);
  }

  private armHotDebounce(ev: IncomingQQEvent, now: number): void {
    const sched = this.getConfig().scheduler;
    const rearmAt = this.hotRearmAt.get(ev.key) ?? 0;
    if (now < rearmAt) return;
    const existing = this.hotDebounces.get(ev.key);
    let firstAt = now;
    let delay = sched.hotDebounceMs;
    if (existing) {
      clearTimeout(existing.timer);
      firstAt = existing.firstAt;
      const remainingCap = Math.max(0, firstAt + sched.hotMaxDebounceMs - now);
      delay = Math.min(sched.hotExtendMs, remainingCap);
    }
    const entry: PendingDebounce = {
      firstAt,
      latestEvent: ev,
      deferredOnce: existing?.deferredOnce ?? false,
      timer: setTimeout(() => {
        this.hotDebounces.delete(ev.key);
        void this.evaluatePassive('hot', entry);
      }, delay),
    };
    entry.timer.unref();
    this.hotDebounces.set(ev.key, entry);
    this.emit('status', this.getStatus());
  }

  private getActiveGroupSummary(key: string, now: number): { text: string; ageLabel: string } | null {
    const entry = this.groupSummaries.get(key);
    if (!entry) return null;
    if (now - entry.updatedAt > GROUP_SUMMARY_TTL_MS) {
      this.groupSummaries.delete(key);
      return null;
    }
    return { text: entry.text, ageLabel: describeAge(entry.updatedAt, now) || '刚刚' };
  }

  private async evaluatePassive(mode: 'hot' | 'cold', entry: PendingDebounce): Promise<void> {
    if (this.sleeping || this.backoffUntil > this.nowFn()) return;
    const ev = entry.latestEvent;
    if (this.pending.has(ev.key) || this.evaluatingPassive.has(ev.key)) return;
    if (this.flushing || this.runtime.getStatus().state === 'busy') {
      this.deferredWhileBusy.set(ev.key, { mode, entry });
      return;
    }
    if (mode === 'cold') {
      const lastReplyAt = this.channel.getLastAiReplyAt(ev.key);
      const sched = this.getConfig().scheduler;
      if (lastReplyAt > 0 && this.nowFn() - lastReplyAt <= sched.hotWindowMs) {
        this.resetColdBucket(ev.key);
        this.cancelColdTimer(ev.key);
        return;
      }
    }
    if (this.channel.getUnreadCount?.(ev.key) === 0) return;

    const evaluation = { stale: false };
    this.evaluatingPassive.set(ev.key, evaluation);
    try {
      const cfg = this.getConfig();
      let ctx: { messages: import('../qq/model-view.ts').ModelMessageView[]; lastAiReplyAgo: string; unreadCount: number };
      try {
        ctx = await this.channel.getRecentContext(ev.key, cfg.decisionGate.contextMessages);
      } catch {
        ctx = { messages: [], lastAiReplyAgo: '', unreadCount: ev.unreadCount };
      }
      if (evaluation.stale || ctx.unreadCount <= 0 || this.pending.has(ev.key) || this.backoffUntil > this.nowFn()) return;

      const ordered = [...ctx.messages].sort((a, b) => (a.time || 0) - (b.time || 0));
      const prevGateSeq = this.gateSeenSeq.get(ev.key) ?? 0;
      const sinceLastGate = prevGateSeq > 0 && ev.seq > prevGateSeq ? ev.seq - prevGateSeq : ctx.unreadCount;
      const effectiveUnread = Math.max(1, Math.min(ctx.unreadCount, sinceLastGate));

      let loadImages: (() => Promise<DecisionGateImage[]>) | undefined;
      if (cfg.decisionGate.enabled && cfg.decisionGate.includeImages && this.fetchGateImages) {
        const unreadIncoming = ordered.filter((m) => !m.isSelf).slice(-effectiveUnread);
        const mediaIds = unreadIncoming
          .filter((m) =>
            Boolean(m.messageId) &&
            (Array.isArray(m.mediaKinds)
              ? m.mediaKinds.some((k) => k === 'image' || k === 'sticker')
              : Boolean(m.hasMedia)),
          )
          .map((m) => m.messageId);
        if (mediaIds.length) {
          const fetchImages = this.fetchGateImages;
          loadImages = () => fetchImages(ev.key, mediaIds, 2).catch(() => []);
        }
      }
      const evalNow = this.nowFn();
      if (mode === 'hot') {
        this.hotRearmAt.set(ev.key, evalNow + cfg.scheduler.hotRearmMs);
      }
      const activeSummary = this.getActiveGroupSummary(ev.key, evalNow);
      const decision = await this.decisionGate.evaluateGroupWake({
        scopeKey: ev.key,
        mode,
        unreadCount: effectiveUnread,
        messages: activeSummary ? ordered.slice(-Math.max(4, effectiveUnread + 2)) : ordered,
        loadImages,
        lastAiReplyAgo: ctx.lastAiReplyAgo,
        roleName: this.runtime.getStatus().roleName || cfg.activeRole,
        priorSummary: activeSummary?.text ?? '',
        priorSummaryAge: activeSummary?.ageLabel ?? '',
      });
      if (evaluation.stale) return;
      if (!decision.shouldDefer) {
        this.gateSeenSeq.set(ev.key, Math.max(prevGateSeq, ev.seq));
      }
      if (decision.summaryUpdated) {
        const summary = decision.summary.trim();
        if (summary) this.groupSummaries.set(ev.key, { text: summary, updatedAt: this.nowFn() });
        else this.groupSummaries.delete(ev.key);
      }
      this.emit('status', this.getStatus());

      if (this.pending.has(ev.key) || decision.shouldSuppress || this.channel.getUnreadCount?.(ev.key) === 0) return;
      if (decision.shouldDefer) {
        if (!entry.deferredOnce) {
          const next: PendingDebounce = {
            firstAt: this.nowFn(),
            latestEvent: ev,
            deferredOnce: true,
            timer: setTimeout(() => {
              if (mode === 'hot') this.hotDebounces.delete(ev.key);
              else this.coldDebounces.delete(ev.key);
              void this.evaluatePassive(mode, next);
            }, Math.max(3_000, cfg.scheduler.hotDebounceMs)),
          };
          next.timer.unref();
          if (mode === 'hot') this.hotDebounces.set(ev.key, next);
          else this.coldDebounces.set(ev.key, next);
          return;
        }
        if (mode === 'cold') return;
      }

      const topicNote = this.getActiveGroupSummary(ev.key, this.nowFn())?.text ?? '';
      this.enqueue({
        key: ev.key,
        priority: mode === 'hot' ? 2 : 3,
        reason: mode === 'hot' ? 'groupFollowup' : 'groupActivity',
        userId: ev.userId,
        messageId: ev.messageId,
        seq: ev.seq,
        unreadCount: ctx.unreadCount,
        at: this.nowFn(),
        ...(topicNote ? { topicNote } : {}),
      });
      this.scheduleFlush(50);
    } finally {
      this.evaluatingPassive.delete(ev.key);
    }
  }

  private enqueue(item: QueuedWake): void {
    const prev = this.pending.get(item.key);
    if (prev && prev.priority < item.priority) return;
    const merged =
      prev && prev.priority === 1 && item.priority === 1 && !isGroupReplyWake(prev)
        ? { ...item, reason: prev.reason, messageId: prev.messageId, userId: prev.userId, replyTargetIsSelf: false }
        : item;
    this.pending.set(item.key, merged);
    this.emit('status', this.getStatus());
  }

  private scheduleFlush(delayMs: number): void {
    const now = this.nowFn();
    const targetAt = Math.max(now + Math.max(0, delayMs), this.backoffUntil);
    if (this.flushTimer) {
      if (this.flushDueAt >= this.backoffUntil && targetAt >= this.flushDueAt) return;
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushDueAt = targetAt;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushDueAt = 0;
      void this.flush();
    }, Math.max(0, targetAt - now));
    this.flushTimer.unref();
  }

  async flush(): Promise<boolean> {
    if (this.sleeping || this.flushing || this.pending.size === 0) return false;
    if (this.runtime.getStatus().state === 'busy') return false;
    const now = this.nowFn();
    if (this.backoffUntil > now) {
      this.scheduleFlush(this.backoffUntil - now);
      return false;
    }

    const rawBatch = [...this.pending.values()].sort((a, b) => a.priority - b.priority || a.at - b.at);
    const next = rawBatch.find((item) => {
      this.pending.delete(item.key);
      if (item.needsConfirm) {
        const baseline = item.replyBaselineAt ?? item.at;
        if (this.channel.getLastAiReplyAt(item.key) > baseline) return false;
        return true;
      }
      return this.channel.getUnreadCount?.(item.key) !== 0
        || item.reason === 'friendRequest'
        || item.reason === 'groupInvite';
    });
    if (!next) {
      this.emit('status', this.getStatus());
      this.drainDeferredWhileBusy();
      return false;
    }
    this.flushing = true;
    this.emit('status', this.getStatus());

    const batch = [next];
    const topPriority = next.priority;
    const trigger: EvalTrigger = topPriority === 1 ? 'qq-p1' : topPriority === 2 ? 'qq-p2' : 'qq-p3';
    const trustTier = classifyWakeBatchTrust(batch, this.getConfig().qq.ownerQQ);
    const prompt = formatMetadataWakePrompt(next, trustTier, now);
    const chat = !next.key.startsWith('social:');
    const prepareQQ = chat && this.channel.prepareHistory ? async () => {
      const turn = this.chatTurn;
      const page = await this.channel.prepareHistory!({ key: next.key, includeSeen: next.needsConfirm, staged: true });
      if (!page.payload.count) { page.close(); throw new Error('暂未取得 QQ 正文'); }
      const { key, ...payload } = page.payload;
      const hasContext = (payload.messages as Array<{ new?: boolean }>).some(m => !m.new);
      const modelSummary = !hasContext || payload.hasMoreUnread ? next.topicNote : undefined;
      return {
        text: serializeModelData(this.withDrawingContext(next.key,turn,{ ...payload, modelSummary }), now),
        prompt: formatMetadataWakePrompt(next, trustTier, now, true),
        confirm: page.confirm, close: page.close,
      };
    } : undefined;

    this.activeTurnTrustTier = trustTier;
    this.activeTurnSourceScope = batch[0]?.key || '';
    if (chat) this.chatTurn = {
      scope: next.key, wakeMessageId: next.messageId ? 'id:' + next.messageId : undefined,
      drawingContext: { account: String(this.channel.getStatus?.().account || ''), requester: next.userId },
    };
    this.onActivity?.();

    let failed = false;
    try {
      const res = (await this.runtime.sendPrompt(prompt, { trigger, trustTier, sourceScope: next.key, prepareQQ })) as { stopReason?: string; errorText?: string } | undefined;
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason.toLowerCase() : '';
      if (stopReason === 'error') {
        throw new Error(res?.errorText || '模型请求返回 error');
      }
      if (chat && !/^(cancel|max_)/.test(stopReason)) this.channel.markDelivered(next.key, next.seq);
      if (stopReason !== 'canceled' && stopReason !== 'cancelled' && (this.consecutiveErrors > 0 || this.backoffUntil > 0 || this.lastFailureReason)) {
        this.consecutiveErrors = 0;
        this.backoffUntil = 0;
        this.lastFailureReason = '';
      }
      return true;
    } catch (err) {
      failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof NonRetryableTurnError) {
        this.lastFailureReason = msg.slice(0, 200);
        return false;
      }
      const isCanceled = (err instanceof Error && err.name === 'AbortError') || msg.toLowerCase().includes('cancel');
      if (!isCanceled) {
        // Requeue P1 strong wakes (explicit @, role name/alias, reply, poke, DM) on transient error/timeout:
        // - If a reply was already sent in the background after this wake arrived, do NOT duplicate.
        // - If history read already cleared unreadCount to 0 before interruption, mark needsConfirm so
        //   next flush re-checks latest context instead of silently dropping the strong wake.
        for (const item of batch) {
          if (item.priority !== 1 || this.pending.has(item.key) || this.channel.isRecalled?.(item.key, item.messageId)) continue;
          const baseline = item.replyBaselineAt ?? item.at;
          if (this.channel.getLastAiReplyAt(item.key) > baseline) continue;
          const historyAlreadyCleared = this.channel.getUnreadCount?.(item.key) === 0;
          if (historyAlreadyCleared) {
            const attempts = item.confirmAttempts ?? 0;
            if (attempts >= 2) continue;
            this.pending.set(item.key, {
              ...item,
              unreadCount: 0,
              needsConfirm: true,
              confirmAttempts: attempts + 1,
            });
          } else {
            this.pending.set(item.key, item);
          }
        }
        this.consecutiveErrors += 1;
        const exp = Math.min(this.consecutiveErrors - 1, 20);
        const delayMs = Math.min(this.retryBaseMs * 2 ** exp, this.retryMaxMs);
        this.backoffUntil = this.nowFn() + delayMs;
        this.lastFailureReason = msg.slice(0, 200);
        console.warn(
          `[attention] 模型请求失败（连续 ${this.consecutiveErrors} 次），${Math.round(delayMs / 1000)}s 后重试：${this.lastFailureReason}`,
        );
      }
      return false;
    } finally {
      this.activeTurnTrustTier = 'trusted';
      this.channel.clearRecallViews?.();
      this.activeTurnSourceScope = 'webui';
      this.chatTurn = undefined;
      this.flushing = false;
      this.emit('status', this.getStatus());
      if (this.pending.size > 0 && !this.sleeping && this.runtime.getStatus().state !== 'busy') {
        const waitMs = failed && this.backoffUntil > this.nowFn()
          ? this.backoffUntil - this.nowFn()
          : 500;
        this.scheduleFlush(waitMs);
      } else if (!failed) {
        if (this.deferredWhileBusy.size > 0) this.drainDeferredWhileBusy();
        else void this.flushProactive();
      }
    }
  }

  async flushProactive(): Promise<boolean> {
    if (this.flushing) return false;
    if (!this.sleeping && this.pending.size > 0) return false;
    if (this.runtime.getStatus().state === 'busy') return false;
    const now = this.nowFn();
    if (this.backoffUntil > now) return false;

    if (this.shouldAutoCompact(now)) {
      const cfg = this.getConfig();
      const before = this.runtime.getStatus().context?.tokens ?? 0;
      this.lastAutoCompactAt = now;
      this.flushing = true;
      this.emit('status', this.getStatus());
      try {
        await this.runtime.compact!(cfg.grok.compactPrompt);
        console.log(`[attention] 主会话上下文达 ${before} >= ${cfg.grok.autoCompactTokens}，已完成中文接续压缩并切换新会话。`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[attention] 自动接续压缩失败（已保留原会话，3 分钟后再检查）：${msg.slice(0, 200)}`);
        return false;
      } finally {
        this.flushing = false;
        this.emit('status', this.getStatus());
        if (this.pending.size > 0 && !this.sleeping && this.runtime.getStatus().state !== 'busy') {
          this.scheduleFlush(200);
        }
      }
    }

    while (this.pendingDelegateReports.length) {
      const index = this.pendingDelegateReports.findIndex(t => this.canReport(t));
      if (index < 0) break;
      const [pending] = this.pendingDelegateReports.splice(index, 1);
      const task = pending.drawing ? this.lifeStore?.getDelegateTask(pending.id) ?? pending : pending;
      const art = task.drawing;
      if (art?.reported || art?.deliveryStatus === 'sent' || art?.deliveryStatus === 'withdrawn') continue;
      if (art?.requestMessageId && this.channel.isRecalled?.(task.notifyTargetKey, art.requestMessageId.slice(3))) {
        if (this.lifeStore?.withdrawDrawings(art.account, task.notifyTargetKey, art.requestMessageId)) this.onDrawingChange?.();
        continue;
      }
      if (art) this.reportingDrawingId = task.id;
      const ownerQQ = this.getConfig().qq.ownerQQ.trim();
      const targetKey = String(task.notifyTargetKey ?? '').trim();
      const ok = await this.runProactiveTurn({
        trigger: 'delegate',
        event: 'delegate.result', now,
        delegateReview: { ...task.review, status: task.status }, drawing: art,
        data: { id: task.id, title: task.title, status: task.status,
          drawing: art && {
            requestMessageId: art.requestMessageId, requesterId: art.requesterId, requestText: art.requestText,
            previousId: art.previousId, originalId: art.originalId, referenceCount: art.referencePaths.length,
            referenceCheck: art.referenceCheck,
            outputPath: art.outputPath, width: art.width, height: art.height,
            deliveryStatus: art.deliveryStatus, deliveryError: art.deliveryError,
            next: art.deliveryStatus === 'unknown' ? '先核对原会话历史，勿直接重发'
              : !art.outputPath ? '尚未发图，按错误判断换参考图、补充资料或说明情况。重试可用 baseId 沿用原输入'
              : art.referenceCheck === 'missing' ? '绘图工具遗漏了指定参考图，可用 qq_view_local_image 核对成品后决定是否交付'
              : art.requestMessageId ? '还原形象或改图时可用 qq_view_local_image 对照委托检查。决定交付后用 qq_send_image 将 outputPath 发回原会话'
              : '私人作品，按需查看',
          },
          failedTools: task.review?.failedTools?.length ? task.review.failedTools : undefined,
          proposed: task.review?.proposed || undefined,
          result: (task.summary || task.errorText).slice(0, 1400), origin: task.trustOrigin },
        trustTier: task.trustOrigin === 'external' ? 'external' : classifyProactiveTargetTrust(targetKey, ownerQQ, { emptyIsWebui: true }),
        sourceScope: targetKey || 'webui',
      });
      if (art) {
        this.reportingDrawingId = 0;
        if (ok && this.started) this.lifeStore?.markDrawingReported(task.id);
      }
      if (!ok) this.pendingDelegateReports.unshift(task);
      return ok;
    }

    if (!this.lifeStore || this.sleeping) return false;

    const cfg = this.getConfig();
    const isChannelKeyAllowed = this.channel.isKeyAllowed
      ? (key: string) => this.channel.isKeyAllowed!(key)
      : undefined;

    const intent = this.lifeStore.claimNextDueIntent({ soloOnly: false, nowMs: now });
    if (intent) {
      const targetKey = String(intent.targetKey ?? '').trim();
      const targetTrust = classifyProactiveTargetTrust(targetKey, cfg.qq.ownerQQ, { emptyIsWebui: true });
      return await this.runProactiveTurn({
        trigger: 'self-intent',
        event: 'self.appointment', now,
        data: { id: intent.id, kind: intent.kind, title: intent.title, dueAt: localTime(intent.dueAt), reason: intent.reason || undefined },
        trustTier: intent.allowAgy && targetTrust === 'trusted' ? 'trusted' : 'external',
        sourceScope: targetKey || 'webui',
      });
    }

    const claimed = this.lifeStore.claimNextEligibleThought(cfg, {
      nowMs: now,
      isChannelKeyAllowed,
    });
    if (claimed) {
      return await this.runThoughtHandoff(claimed.thought, claimed.resolvedKey, now);
    }
    return false;
  }

  async handoffThoughtNow(thoughtId: number): Promise<{ ok: boolean; error?: string }> {
    if (!this.lifeStore) return { ok: false, error: '自主生活账本未初始化' };
    if (this.flushing || this.runtime.getStatus().state === 'busy') {
      return { ok: false, error: '前台主会话正在忙碌中，请稍后再试' };
    }
    const existing = this.lifeStore.getThought(thoughtId);
    if (!existing) return { ok: false, error: `未找到念头 #${thoughtId}` };
    if (existing.expiresAt <= this.nowFn()) return { ok: false, error: '念头已过期' };
    if (existing.status !== 'ready') return { ok: false, error: `念头 #${thoughtId} 当前状态为 ${existing.status}` };
    const { allowed, resolvedKey, reason } = this.lifeStore.checkProactiveEligibility(existing.targetKey, this.getConfig(), {
      nowMs: this.nowFn(),
      isChannelKeyAllowed: this.channel.isKeyAllowed?.bind(this.channel),
    });
    if (!allowed) return { ok: false, error: `当前联系设置或通道不允许交接这条念头（${reason}）` };
    const claimed = this.lifeStore.resolveThought(thoughtId, 'handed_off');
    if (!claimed) return { ok: false, error: `念头 #${thoughtId} 已被处理` };
    const ok = await this.runThoughtHandoff(claimed, resolvedKey, this.nowFn());
    return ok ? { ok: true } : { ok: false, error: this.lastFailureReason || '交接执行失败' };
  }

  private async runThoughtHandoff(thought: SelfThoughtRow, resolvedKey: string, now: number): Promise<boolean> {
    const beforeReplyAt = resolvedKey ? this.channel.getLastAiReplyAt(resolvedKey) : 0;
    const ownerQQ = this.getConfig().qq.ownerQQ.trim();
    const cleanTarget = String(resolvedKey ?? '').trim();
    const ok = await this.runProactiveTurn({
      trigger: 'self-thought',
      event: 'self.thought', now,
      data: { id: thought.id, kind: thought.kind, summary: thought.summary, mood: thought.mood || undefined },
      trustTier: classifyProactiveTargetTrust(cleanTarget, ownerQQ, { emptyIsWebui: false }),
      sourceScope: cleanTarget || 'proactive',
    });
    if (resolvedKey && this.lifeStore && this.channel.getLastAiReplyAt(resolvedKey) > beforeReplyAt) {
      this.lifeStore.resolveThought(thought.id, 'sent');
      this.lifeStore.recordProactiveSent(resolvedKey, thought.kind, this.nowFn());
    } else if (!ok) {
      this.lifeStore?.releaseThought(thought.id);
    } else if (this.lifeStore?.getThought(thought.id)?.status === 'handed_off') {
      this.lifeStore.resolveThought(thought.id, 'dismissed');
    }
    this.onLifeChange?.();
    return ok;
  }

  private async runProactiveTurn(params: {
    trigger: EvalTrigger;
    event: string;
    delegateReview?: BrainTurnOptions['delegateReview'];
    drawing?: DelegateTaskRow['drawing'];
    now: number;
    data: object;
    trustTier?: TrustTier;
    sourceScope?: string;
  }): Promise<boolean> {
    this.flushing = true;
    const trustTier: TrustTier = params.trustTier ?? 'external';
    this.activeTurnTrustTier = trustTier;
    this.activeTurnSourceScope = params.sourceScope || 'proactive';
    this.handingOffThought = params.trigger === 'self-thought';
    if (params.delegateReview && /^(?:private|group):/.test(this.activeTurnSourceScope)) {
      this.chatTurn = { scope: this.activeTurnSourceScope, handoff: params.delegateReview, drawing: params.drawing };
    }
    this.emit('status', this.getStatus());
    this.onLifeChange?.();

    let failed = false;
    try {
      const prompt = foregroundEvent(params.event, this.activeTurnSourceScope, trustTier, params.now, params.data);
      const res = (await this.runtime.sendPrompt(prompt, { trigger: params.trigger, trustTier,
        sourceScope: params.sourceScope, delegateReview: params.delegateReview })) as
        | { stopReason?: string; errorText?: string }
        | undefined;
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason.toLowerCase() : '';
      if (stopReason === 'error') {
        throw new Error(res?.errorText || '模型请求返回 error');
      }
      if (params.drawing && /^(cancel|max_|timeout)/.test(stopReason)) return false;
      if (
        stopReason !== 'canceled' &&
        stopReason !== 'cancelled' &&
        (this.consecutiveErrors > 0 || this.backoffUntil > 0 || this.lastFailureReason)
      ) {
        this.consecutiveErrors = 0;
        this.backoffUntil = 0;
        this.lastFailureReason = '';
      }
      return true;
    } catch (err) {
      failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('cancel')) {
        this.consecutiveErrors += 1;
        const exp = Math.min(this.consecutiveErrors - 1, 20);
        const delayMs = Math.min(this.retryBaseMs * 2 ** exp, this.retryMaxMs);
        this.backoffUntil = this.nowFn() + delayMs;
        this.lastFailureReason = msg.slice(0, 200);
        console.warn(`[attention] 主动唤醒失败（连续 ${this.consecutiveErrors} 次）：${this.lastFailureReason}`);
      }
      return false;
    } finally {
      this.activeTurnTrustTier = 'trusted';
      this.channel.clearRecallViews?.();
      this.activeTurnSourceScope = 'webui';
      this.handingOffThought = false;
      this.chatTurn = undefined;
      this.flushing = false;
      this.emit('status', this.getStatus());
      this.onLifeChange?.();
      if (this.pending.size > 0 && !this.sleeping && this.runtime.getStatus().state !== 'busy') {
        const waitMs = failed && this.backoffUntil > this.nowFn() ? this.backoffUntil - this.nowFn() : 200;
        this.scheduleFlush(waitMs);
      } else if (!failed && this.deferredWhileBusy.size > 0) {
        this.drainDeferredWhileBusy();
      } else if (!failed && this.hasEligibleDevReport()) {
        // A fast follow-up may already have finished while its parent was reporting.
        this.notifyProactiveReady();
      }
    }
  }
}
