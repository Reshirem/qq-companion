import { EventEmitter } from 'node:events';
import type { CompanionConfig } from '../config.ts';
import type { IncomingQQEvent, QQChannel } from '../qq/channel.ts';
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
  replyBaselineAt?: number;
  needsConfirm?: boolean;
  confirmAttempts?: number;
}

export interface RuntimeLike {
  getStatus(): Pick<AcpStatusSnapshot, 'state' | 'roleName'>;
  sendPrompt(text: string, options?: { trigger?: EvalTrigger; timeoutMs?: number }): Promise<unknown>;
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
  getUnreadCount?(key: string): number;
  getRecentContext(key: string, count?: number): ReturnType<QQChannel['getRecentContext']>;
  markDelivered(key: string, seq: number): void;
}

export interface AttentionSchedulerOptions {
  getConfig: () => CompanionConfig;
  channel: AttentionChannelLike;
  decisionGate: DecisionGate;
  runtime: RuntimeLike;
  fetchGateImages?: (key: string, messageIds: readonly string[], maxImages: number) => Promise<DecisionGateImage[]>;
  initialSleeping?: boolean;
  p1MergeMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  onSleepChange?: (sleeping: boolean) => void;
  now?: () => number;
}

interface PendingDebounce {
  timer: NodeJS.Timeout;
  firstAt: number;
  latestEvent: IncomingQQEvent;
  deferredOnce: boolean;
}

/** Format metadata-only QQ wake prompt (Security baseline #2: never include chat body). */
export function formatMetadataWakePrompt(items: readonly QueuedWake[]): string {
  const lines = items.map(
    (it) =>
      `- ${it.key}（原因：${it.reason}，发送者：userId=${it.userId}，消息：id:${it.messageId} / seq:${it.seq}，未读 ${it.unreadCount} 条${
        it.needsConfirm ? '，状态：上一轮处理因网络/超时中断且尚未发出回复，请结合最新上下文确认是否仍适合回应' : ''
      }）`,
  );
  return [
    '【QQ 提醒】',
    ...lines,
    '请按需使用 qq_get_conversation_history 查看上下文；觉得无需插嘴可直接安静收尾。',
  ].join('\n');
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
  private readonly fetchGateImages?: AttentionSchedulerOptions['fetchGateImages'];
  private readonly p1MergeMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly onSleepChange?: (sleeping: boolean) => void;
  private readonly nowFn: () => number;

  private sleeping: boolean;
  private pending = new Map<string, QueuedWake>();
  private hotDebounces = new Map<string, PendingDebounce>();
  private coldDebounces = new Map<string, PendingDebounce>();
  private deferredWhileBusy = new Map<string, { mode: 'hot' | 'cold'; entry: PendingDebounce }>();
  private evaluatingPassive = new Set<string>();
  private coldLastWakeAt = new Map<string, number>();
  private gateSeenSeq = new Map<string, number>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushDueAt = 0;
  private scheduleTimer: NodeJS.Timeout | null = null;
  private lastClockMinute = '';
  private flushing = false;
  private started = false;
  private consecutiveErrors = 0;
  private backoffUntil = 0;
  private lastFailureReason = '';

  private readonly onIncomingBound: (ev: IncomingQQEvent) => void;
  private readonly onTurnEndBound: (ev?: { stopReason?: string; errorText?: string }) => void;

  constructor(options: AttentionSchedulerOptions) {
    super();
    this.getConfig = options.getConfig;
    this.channel = options.channel;
    this.decisionGate = options.decisionGate;
    this.runtime = options.runtime;
    this.fetchGateImages = options.fetchGateImages;
    this.p1MergeMs = options.p1MergeMs ?? 1200;
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? 30_000);
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 30 * 60_000);
    this.onSleepChange = options.onSleepChange;
    this.nowFn = options.now ?? (() => Date.now());
    this.sleeping = options.initialSleeping === true;
    this.onIncomingBound = (ev) => this.handleIncoming(ev);
    this.onTurnEndBound = (ev) => {
      // Turns started by flush() are finalized in flush()'s try/catch/finally.
      if (this.flushing) return;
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
      if (this.sleeping || this.backoffUntil > this.nowFn()) return;
      if (this.pending.size > 0) {
        void this.flush();
      } else {
        this.drainDeferredWhileBusy();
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
    this.channel.on('incoming', this.onIncomingBound as (...args: unknown[]) => void);
    this.runtime.on('turn_end', this.onTurnEndBound as (...args: unknown[]) => void);
    this.scheduleTimer = setInterval(() => this.checkSleepClock(), 30_000);
    this.scheduleTimer.unref();
  }

  stop(): void {
    this.started = false;
    this.channel.off('incoming', this.onIncomingBound as (...args: unknown[]) => void);
    this.runtime.off('turn_end', this.onTurnEndBound as (...args: unknown[]) => void);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    for (const d of this.hotDebounces.values()) clearTimeout(d.timer);
    for (const d of this.coldDebounces.values()) clearTimeout(d.timer);
    this.hotDebounces.clear();
    this.coldDebounces.clear();
    this.deferredWhileBusy.clear();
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
      if (!next && this.pending.size > 0) this.scheduleFlush(100);
    }
    return this.getStatus();
  }

  checkSleepClock(nowMs = this.nowFn()): void {
    const ss = this.getConfig().scheduler.sleepSchedule;
    if (!ss.enabled || !ss.sleepTime || !ss.wakeTime) return;
    const hhmm = localHhMm(nowMs);
    if (hhmm === this.lastClockMinute) return;
    this.lastClockMinute = hhmm;
    if (hhmm === ss.sleepTime && !this.sleeping) this.setSleeping(true);
    else if (hhmm === ss.wakeTime && this.sleeping) this.setSleeping(false);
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

  handleIncoming(ev: IncomingQQEvent): void {
    const cfg = this.getConfig();
    // P1 direct wake: bypasses decision-gate completely.
    if (ev.directWakeReason) {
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
        at: this.nowFn(),
        replyBaselineAt: this.channel.getLastAiReplyAt(ev.key),
      });
      if (!this.sleeping) this.scheduleFlush(this.p1MergeMs);
      return;
    }

    if (ev.kind !== 'group' || this.sleeping) return;

    const now = this.nowFn();
    const lastReplyAt = this.channel.getLastAiReplyAt(ev.key);
    const isHot = lastReplyAt > 0 && now - lastReplyAt <= cfg.scheduler.hotWindowMs;

    if (isHot && cfg.qq.reminders.groupFollowup) {
      this.armHotDebounce(ev, now);
      return;
    }

    if (!isHot && cfg.qq.reminders.groupActivity) {
      const lastCold = this.coldLastWakeAt.get(ev.key) ?? 0;
      if (now - lastCold < cfg.scheduler.coldCooldownMs) return;
      this.armColdDebounce(ev, now);
    }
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

  private armColdDebounce(ev: IncomingQQEvent, now: number): void {
    const sched = this.getConfig().scheduler;
    const existing = this.coldDebounces.get(ev.key);
    if (existing) {
      existing.latestEvent = ev;
      return;
    }
    const entry: PendingDebounce = {
      firstAt: now,
      latestEvent: ev,
      deferredOnce: false,
      timer: setTimeout(() => {
        this.coldDebounces.delete(ev.key);
        void this.evaluatePassive('cold', entry);
      }, sched.coldAggregateMs),
    };
    entry.timer.unref();
    this.coldDebounces.set(ev.key, entry);
    this.emit('status', this.getStatus());
  }

  private async evaluatePassive(mode: 'hot' | 'cold', entry: PendingDebounce): Promise<void> {
    if (this.sleeping || this.backoffUntil > this.nowFn()) return;
    const ev = entry.latestEvent;
    if (this.pending.has(ev.key) || this.evaluatingPassive.has(ev.key)) return;
    if (this.flushing || this.runtime.getStatus().state === 'busy') {
      this.deferredWhileBusy.set(ev.key, { mode, entry });
      return;
    }
    if (this.channel.getUnreadCount?.(ev.key) === 0) return;

    this.evaluatingPassive.add(ev.key);
    try {
      const cfg = this.getConfig();
      let ctx: { messages: import('../qq/model-view.ts').ModelMessageView[]; lastAiReplyAgo: string; unreadCount: number };
      try {
        ctx = await this.channel.getRecentContext(ev.key, cfg.decisionGate.contextMessages);
      } catch {
        ctx = { messages: [], lastAiReplyAgo: '', unreadCount: ev.unreadCount };
      }
      if (ctx.unreadCount <= 0 || this.pending.has(ev.key) || this.backoffUntil > this.nowFn()) return;

      const ordered = [...ctx.messages].sort((a, b) => (a.time || 0) - (b.time || 0));
      const prevGateSeq = this.gateSeenSeq.get(ev.key) ?? 0;
      const sinceLastGate = prevGateSeq > 0 && ev.seq > prevGateSeq ? ev.seq - prevGateSeq : ctx.unreadCount;
      const effectiveUnread = Math.max(1, Math.min(ctx.unreadCount, sinceLastGate));

      let images: DecisionGateImage[] = [];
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
          images = await this.fetchGateImages(ev.key, mediaIds, 2).catch(() => []);
        }
      }
      const decision = await this.decisionGate.evaluateGroupWake({
        scopeKey: ev.key,
        mode,
        unreadCount: effectiveUnread,
        messages: ordered,
        images,
        lastAiReplyAgo: ctx.lastAiReplyAgo,
        roleName: this.runtime.getStatus().roleName || cfg.activeRole,
      });
      if (!decision.shouldDefer) {
        this.gateSeenSeq.set(ev.key, Math.max(prevGateSeq, ev.seq));
      }
      this.emit('status', this.getStatus());

      if (decision.shouldSuppress || this.channel.getUnreadCount?.(ev.key) === 0) return;
      if (decision.shouldDefer && !entry.deferredOnce && mode === 'hot') {
        const next: PendingDebounce = {
          firstAt: this.nowFn(),
          latestEvent: ev,
          deferredOnce: true,
          timer: setTimeout(() => {
            this.hotDebounces.delete(ev.key);
            void this.evaluatePassive('hot', next);
          }, Math.max(3_000, cfg.scheduler.hotDebounceMs)),
        };
        next.timer.unref();
        this.hotDebounces.set(ev.key, next);
        return;
      }

      if (mode === 'cold') this.coldLastWakeAt.set(ev.key, this.nowFn());
      this.enqueue({
        key: ev.key,
        priority: mode === 'hot' ? 2 : 3,
        reason: mode === 'hot' ? 'groupFollowup' : 'groupActivity',
        userId: ev.userId,
        messageId: ev.messageId,
        seq: ev.seq,
        unreadCount: ctx.unreadCount,
        at: this.nowFn(),
      });
      this.scheduleFlush(50);
    } finally {
      this.evaluatingPassive.delete(ev.key);
    }
  }

  private enqueue(item: QueuedWake): void {
    const prev = this.pending.get(item.key);
    if (prev && prev.priority < item.priority) return;
    this.pending.set(item.key, item);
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
    this.pending.clear();
    const batch = rawBatch.filter((item) => {
      if (item.needsConfirm) {
        const baseline = item.replyBaselineAt ?? item.at;
        if (this.channel.getLastAiReplyAt(item.key) > baseline) return false;
        return true;
      }
      return this.channel.getUnreadCount?.(item.key) !== 0;
    });
    if (batch.length === 0) {
      this.emit('status', this.getStatus());
      this.drainDeferredWhileBusy();
      return false;
    }
    this.flushing = true;
    this.emit('status', this.getStatus());

    const topPriority = batch[0].priority;
    const trigger: EvalTrigger = topPriority === 1 ? 'qq-p1' : topPriority === 2 ? 'qq-p2' : 'qq-p3';
    const prompt = formatMetadataWakePrompt(batch);
    for (const item of batch) this.channel.markDelivered(item.key, item.seq);

    let failed = false;
    try {
      const res = (await this.runtime.sendPrompt(prompt, { trigger })) as { stopReason?: string; errorText?: string } | undefined;
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason.toLowerCase() : '';
      if (stopReason === 'error') {
        throw new Error(res?.errorText || '模型请求返回 error');
      }
      if (stopReason !== 'canceled' && stopReason !== 'cancelled' && (this.consecutiveErrors > 0 || this.backoffUntil > 0 || this.lastFailureReason)) {
        this.consecutiveErrors = 0;
        this.backoffUntil = 0;
        this.lastFailureReason = '';
      }
      return true;
    } catch (err) {
      failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      const isCanceled = msg.toLowerCase().includes('cancel');
      if (!isCanceled) {
        // Requeue P1 strong wakes (explicit @, role name/alias, reply, poke, DM) on transient error/timeout:
        // - If a reply was already sent in the background after this wake arrived, do NOT duplicate.
        // - If history read already cleared unreadCount to 0 before interruption, mark needsConfirm so
        //   next flush re-checks latest context instead of silently dropping the strong wake.
        for (const item of batch) {
          if (item.priority !== 1 || this.pending.has(item.key)) continue;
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
      this.flushing = false;
      this.emit('status', this.getStatus());
      if (this.pending.size > 0 && !this.sleeping && this.runtime.getStatus().state !== 'busy') {
        const waitMs = failed && this.backoffUntil > this.nowFn()
          ? this.backoffUntil - this.nowFn()
          : 500;
        this.scheduleFlush(waitMs);
      } else if (!failed) {
        this.drainDeferredWhileBusy();
      }
    }
  }
}
