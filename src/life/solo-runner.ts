import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  buildSystemPrompt,
  resolveActiveGrokModelId,
  type CompanionConfig,
  type LifeRoutineId,
  type LifeRoutineScheduleConfig,
  type ReasoningEffort,
} from '../config.ts';
import type { MemoryStore } from '../memory/store.ts';
import type { EvalStore, EvalTrigger } from '../runtime/eval-store.ts';
import { GrokAcpRuntime, type ActiveTurnSnapshot } from '../runtime/grok-acp.ts';
import { callRoutineChatCompletion } from '../runtime/llm-providers.ts';
import { ensureGrokPluginBundle } from '../runtime/plugin-bundle.ts';
import {
  isRoutineDueToday,
  runMemoryConsolidate,
  type ConsolidateQQChannelLike,
  type RoutineInvokeFn,
} from './memory-consolidate.ts';
import { PROMPT_OPTIMIZE_MIN_NEW_TURNS, runPromptOptimize } from './prompt-optimizer.ts';
import {
  ensureWorkspaceScaffold,
  formatLocalClockLabel,
  formatLocalDateKey,
  listWorkspaceFiles,
  type LifeRoutineStateRow,
  type LifeStore,
  type SelfIntentRow,
} from './store.ts';

export interface SoloRuntimeLike {
  start(options?: { resetSession?: boolean }): Promise<void>;
  sendPrompt(text: string, options?: { trigger?: EvalTrigger; timeoutMs?: number }): Promise<{ text?: string; stopReason?: string; errorText?: string }>;
  getActiveTurn?(): ActiveTurnSnapshot | null;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  cancel?(): Promise<void> | void;
  stop(): void;
}

export interface SoloRuntimeFactoryParams {
  cli: string;
  cwd: string;
  pluginDir: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  systemPrompt: string;
  roleName: string;
  coreBytes: number;
  roleBytes: number;
  coreOverBudget: boolean;
  evalStore?: EvalStore;
}

export interface SoloLifeRunnerOptions {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig?: (next: CompanionConfig) => void;
  getSecrets?: () => readonly string[];
  lifeStore: LifeStore;
  memoryStore?: MemoryStore;
  qqChannel?: ConsolidateQQChannelLike;
  evalStore?: EvalStore;
  fetchImpl?: typeof fetch;
  onThoughtsReady?: (count: number) => void;
  onPromptFilesChanged?: () => void;
  createRuntime?: (params: SoloRuntimeFactoryParams) => SoloRuntimeLike;
  random?: () => number;
  now?: () => number;
  tickMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface RoutineStatusSnapshot {
  id: LifeRoutineId;
  label: string;
  enabled: boolean;
  time: string;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort | '';
  effectiveChannel: string;
  effectiveModel: string;
  effectiveEffort: string;
  state: LifeRoutineStateRow;
  trackedScopeCount?: number;
  newTurnsSinceBaseline?: number;
  minNewTurns?: number;
}

export interface SoloStatusSnapshot {
  enabled: boolean;
  running: boolean;
  startedAt: number;
  currentReason: string;
  nextRunAt: number;
  lastRunAt: number;
  lastDurationMs: number;
  lastReason: string;
  lastSummary: string;
  lastError: string;
  lastThoughtsCreated: number;
  consecutiveErrors: number;
  backoffUntil: number;
  readOnlyGuard: boolean;
  effectiveModel: string;
  effectiveEffort: ReasoningEffort;
}

const SOLO_SYSTEM_ADDENDUM = `

---

## 后台独处模式说明

现在是你安静独处的个人时间（独立后台短会话，不连接 QQ；你的网页阅读正文与中间代码输出会随本轮结束销毁，不会污染前台聊天记录）：
- 你可以按自己的兴趣上网逛逛、翻阅或整理本地 \`memory_*\` 活页纸长期记忆，或继续打理书桌上的笔记与想法（实时 QQ 消息由前台主会话负责）。
- 工作区（当前目录）是你的私人书桌：建议把简短生活切片记在 \`journal.md\`，正在追的 2～3 个兴趣线记在 \`threads.md\`，跨天小活动或想折腾的项目单放在 \`projects/\` 目录。
- 可以用 \`self_state_update\` 留一句自然的当下状态；有想稍后跟进或独自再查的事可用 \`self_schedule_create\` 预约。
- **不强迫发消息**：纯独处时只有真正发现好玩/想吐槽/值得分享的内容，才调用 \`self_thought_push\` 写一张 ≤ 400 字的口语简述卡片（勿抄大段网页正文），交由前台在清醒且合适时自然发出。若本轮是前台交办的带目标会话任务且你已直接完成，结束前可建一条 \`self_schedule_create(kind="reminder", inMinutes=0, targetKey=原会话, reason=简短结果摘要)\` 交回前台回报。
- 结束时用第一人称留一句简短的内心独白（勿留空白）。`;

const SOLO_DEV_ADDENDUM = `

### 开发协作边界（\`dev\` MCP / \`agy\` CLI）
- **优先交给 \`agy\`**：只要涉及**写功能代码、做页面/工具/原型（含 MVP）、改已有项目、装依赖构建或复杂排查部署**，默认先调用 \`agy_usage\` 查看配额；余量充足就整理简短任务书（目标、目录/已有文件路径、关键约束、验收标准）调用 \`agy_run\` 异步执行，避免在本轮硬塞大段代码输出。无需干等 \`agy\` 跑完，结束后系统会自动回流结果。
- **自己顺手做**：仅限整理需求/笔记、查状态、跑简短单条命令、改几行配置或几十行内的一次性小片段；若 \`agy\` 配额低于软阈值，结合刷新时间与紧迫度决定先写极简雏形、用 \`self_schedule_create(kind="solo")\` 延后，或传 \`ignoreQuotaWarning=true\` 立即启动。`;

export function buildSoloPrompt(params: {
  nowMs: number;
  reason: string;
  triggerIntent?: SelfIntentRow | null;
  statusText: string;
  focus: string;
  workspaceFiles: readonly string[];
  pendingIntentLines: readonly string[];
  readyThoughtCount: number;
  proactiveGroups: readonly string[];
  proactiveAllowPrivate: boolean;
  ownerQQ: string;
}): string {
  const lines: string[] = [
    `【独处时间｜${formatLocalClockLabel(params.nowMs)}】`,
    `触发原因：${params.reason}`,
  ];
  if (params.triggerIntent) {
    lines.push(
      `到期自预约 #${params.triggerIntent.id}：${params.triggerIntent.title}${params.triggerIntent.reason ? `（${params.triggerIntent.reason}）` : ''}`,
    );
    if (params.triggerIntent.targetKey) {
      lines.push(
        `交办来源会话：${params.triggerIntent.targetKey}（若你本轮直接做完，请建一条 inMinutes=0 的 reminder 附简短结果交回前台回报；若已调用 agy_run 异步执行，完成后系统会自动回流，无需重复提醒）`,
      );
    }
    if (!params.triggerIntent.allowAgy) {
      lines.push('权限提示：本任务由非号主对话发起，本轮未挂载 agy 工具且已强制开启终端/工作区守卫，仅可自行轻量尝试。');
    }
  }
  if (params.statusText || params.focus) {
    lines.push(
      `上次记录状态：${params.statusText || '无'}${params.focus ? `｜近期焦点：${params.focus}` : ''}`,
    );
  }
  lines.push(
    `工作区现有文件：${params.workspaceFiles.length ? params.workspaceFiles.slice(0, 20).join(', ') : '（空，可按需新建 journal.md / threads.md / projects/*.md）'}`,
  );
  if (params.pendingIntentLines.length) {
    lines.push(`近期未到期预约：\n${params.pendingIntentLines.join('\n')}`);
  }
  lines.push(
    `当前队列中待交接念头：${params.readyThoughtCount} 条；可主动开新话题的目标：私聊${params.proactiveAllowPrivate ? `允许${params.ownerQQ ? `（号主 private:${params.ownerQQ}）` : ''}` : '已关闭'}，群白名单 ${params.proactiveGroups.length ? params.proactiveGroups.map((g) => `group:${g}`).join(', ') : '（暂无，切勿强行推往未勾选群）'}。`,
  );
  lines.push('按你的兴趣和当下状态自由安排这小段独处时间即可；若无值得打扰别人的事，整理完笔记安静收尾就好。');
  return lines.join('\n');
}

export class SoloLifeRunner extends EventEmitter {
  private readonly rootDir: string;
  private readonly getConfig: () => CompanionConfig;
  private readonly setConfig?: (next: CompanionConfig) => void;
  private readonly getSecrets: () => readonly string[];
  private readonly lifeStore: LifeStore;
  private readonly memoryStore?: MemoryStore;
  private readonly qqChannel?: ConsolidateQQChannelLike;
  private readonly evalStore?: EvalStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly onThoughtsReady?: (count: number) => void;
  private readonly onPromptFilesChanged?: () => void;
  private readonly createRuntime: (params: SoloRuntimeFactoryParams) => SoloRuntimeLike;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;
  private readonly tickMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  private started = false;
  private running = false;
  private canceling = false;
  private currentAllowAgy = false;
  private activeRuntime: SoloRuntimeLike | null = null;
  private activeRoutineAbort: AbortController | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  private intentTickTimer: NodeJS.Timeout | null = null;

  private startedAt = 0;
  private currentReason = '';
  private nextRunAt = 0;
  private lastRunAt = 0;
  private lastDurationMs = 0;
  private lastReason = '';
  private lastSummary = '';
  private lastError = '';
  private lastThoughtsCreated = 0;
  private consecutiveErrors = 0;
  private backoffUntil = 0;
  private readonly intentRetries = new Map<number, number>();

  constructor(options: SoloLifeRunnerOptions) {
    super();
    this.rootDir = options.rootDir;
    this.getConfig = options.getConfig;
    this.setConfig = options.setConfig;
    this.getSecrets = options.getSecrets ?? (() => []);
    this.lifeStore = options.lifeStore;
    this.memoryStore = options.memoryStore;
    this.qqChannel = options.qqChannel;
    this.evalStore = options.evalStore;
    this.fetchImpl = options.fetchImpl;
    this.onThoughtsReady = options.onThoughtsReady;
    this.onPromptFilesChanged = options.onPromptFilesChanged;
    this.randomFn = options.random ?? (() => Math.random());
    this.nowFn = options.now ?? (() => Date.now());
    this.tickMs = Math.max(100, options.tickMs ?? 60_000);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? 60_000);
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 60 * 60_000);
    this.createRuntime =
      options.createRuntime ??
      ((params) =>
        new GrokAcpRuntime({
          cli: params.cli,
          cwd: params.cwd,
          pluginDir: params.pluginDir,
          model: params.model,
          reasoningEffort: params.reasoningEffort,
          systemPrompt: params.systemPrompt,
          roleName: params.roleName,
          coreBytes: params.coreBytes,
          roleBytes: params.roleBytes,
          coreOverBudget: params.coreOverBudget,
          evalStore: params.evalStore,
        }));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    ensureWorkspaceScaffold(path.join(this.rootDir, 'state', 'grok-workspace'));
    this.reschedule();
    this.intentTickTimer = setInterval(() => {
      if (!this.checkDueSoloIntent()) this.checkDueRoutine();
    }, this.tickMs);
    this.intentTickTimer.unref();
  }

  stop(): void {
    this.started = false;
    if (this.periodicTimer) clearTimeout(this.periodicTimer);
    if (this.intentTickTimer) clearInterval(this.intentTickTimer);
    this.periodicTimer = null;
    this.intentTickTimer = null;
    this.nextRunAt = 0;
    if (this.activeRoutineAbort) {
      this.canceling = true;
      try {
        this.activeRoutineAbort.abort(new Error('stopped'));
      } catch {}
      this.activeRoutineAbort = null;
    }
    if (this.activeRuntime) {
      this.canceling = true;
      try {
        this.activeRuntime.stop();
      } catch {}
      this.activeRuntime = null;
    }
    this.running = false;
    this.startedAt = 0;
    this.currentReason = '';
    this.emit('status', this.getStatus());
  }

  reschedule(): void {
    if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }
    const cfg = this.getConfig();
    if (!this.started || !cfg.autonomy.enabled) {
      this.nextRunAt = 0;
      this.emit('status', this.getStatus());
      return;
    }
    const now = this.nowFn();
    const minMs = cfg.autonomy.minIntervalMin * 60_000;
    const maxMs = Math.max(minMs, cfg.autonomy.maxIntervalMin * 60_000);
    const r = Math.min(1, Math.max(0, this.randomFn()));
    const span = maxMs - minMs;
    const chosenDelay = Math.round(minMs + span * r);
    const targetAt = Math.max(now + chosenDelay, this.backoffUntil);
    this.nextRunAt = targetAt;
    this.periodicTimer = setTimeout(() => {
      this.periodicTimer = null;
      this.nextRunAt = 0;
      if (!this.started || !this.getConfig().autonomy.enabled) return;
      void this.runInternal('随机独处时间窗', null);
    }, Math.max(50, targetAt - now));
    this.periodicTimer.unref();
    this.emit('status', this.getStatus());
  }

  checkDueSoloIntent(): boolean {
    if (!this.started || this.running) return false;
    const now = this.nowFn();
    if (this.backoffUntil > now) return false;
    const due = this.lifeStore.claimNextDueIntent({ soloOnly: true, nowMs: now });
    if (!due) return false;
    void this.runInternal(`到期自预约：${due.title}`, due);
    return true;
  }

  async runNow(reason = '控制台手动触发'): Promise<{ started: boolean; ok: boolean; summary: string; thoughtsCreated: number; error: string }> {
    if (this.running) {
      return { started: false, ok: false, summary: '', thoughtsCreated: 0, error: '后台独处探索正在运行中' };
    }
    const cleanReason = String(reason || '控制台手动触发').replace(/\s+/g, ' ').trim().slice(0, 80);
    return await this.runInternal(cleanReason, null);
  }

  checkDueRoutine(): boolean {
    if (!this.started || this.running) return false;
    const now = this.nowFn();
    if (this.backoffUntil > now) return false;
    const cfg = this.getConfig();
    const today = formatLocalDateKey(now);
    for (const id of ['memory_consolidate', 'prompt_optimize'] as const) {
      const routineCfg = cfg.autonomy.routines[id];
      const st = this.lifeStore.getRoutineState(id);
      if (!isRoutineDueToday(routineCfg, st.lastAutoDate, now)) continue;
      this.lifeStore.markRoutineAutoDate(id, today);
      void this.runRoutineInternal(id, 'auto');
      return true;
    }
    return false;
  }

  async runRoutineNow(
    id: LifeRoutineId,
  ): Promise<{ started: boolean; ok: boolean; status: string; summary: string; error: string }> {
    if (this.running) {
      return { started: false, ok: false, status: 'busy', summary: '', error: '后台任务正在运行中，请稍后再试' };
    }
    return await this.runRoutineInternal(id, 'manual');
  }

  async cancel(): Promise<boolean> {
    if (!this.running || (!this.activeRuntime && !this.activeRoutineAbort)) return false;
    this.canceling = true;
    if (this.activeRoutineAbort) {
      try {
        this.activeRoutineAbort.abort(new Error('canceled'));
      } catch {}
    }
    if (this.activeRuntime) {
      try {
        await this.activeRuntime.cancel?.();
      } catch {}
      try {
        this.activeRuntime.stop();
      } catch {}
    }
    this.emit('status', this.getStatus());
    return true;
  }

  getActiveTurn(): ActiveTurnSnapshot | null {
    if (!this.running || !this.activeRuntime) return null;
    return this.activeRuntime.getActiveTurn?.() ?? null;
  }

  isCurrentRunAgyAllowed(): boolean {
    return this.running ? this.currentAllowAgy : true;
  }

  getRoutinesStatus(): RoutineStatusSnapshot[] {
    const cfg = this.getConfig();
    const resolveEffective = (rc: LifeRoutineScheduleConfig) => {
      if (rc.providerId) {
        const provider = cfg.llmProviders.providers.find((p) => p.id === rc.providerId);
        return {
          effectiveChannel: provider ? `${provider.name} (${provider.id})` : `未知供应商 (${rc.providerId})`,
          effectiveModel: rc.model || '（未填写）',
          effectiveEffort: rc.reasoningEffort || '默认',
        };
      }
      return {
        effectiveChannel: 'Grok ACP',
        effectiveModel: rc.model || cfg.autonomy.model || cfg.grok.model,
        effectiveEffort: rc.reasoningEffort || cfg.autonomy.reasoningEffort || cfg.grok.reasoningEffort,
      };
    };

    const memCfg = cfg.autonomy.routines.memory_consolidate;
    const memState = this.lifeStore.getRoutineState('memory_consolidate');
    const optCfg = cfg.autonomy.routines.prompt_optimize;
    const optState = this.lifeStore.getRoutineState('prompt_optimize');
    const newTurnsSinceBaseline = this.evalStore
      ? this.evalStore.listTurnsForOptimization({
          afterId: optState.cursorId,
          sinceReviewUpdatedAt: optState.lastRunAt,
          limit: 200,
        }).newTurns.length
      : 0;

    return [
      {
        id: 'memory_consolidate',
        label: '夜间爬楼与记忆整理',
        enabled: memCfg.enabled,
        time: memCfg.time,
        providerId: memCfg.providerId,
        model: memCfg.model,
        reasoningEffort: memCfg.reasoningEffort,
        ...resolveEffective(memCfg),
        state: memState,
        trackedScopeCount: this.lifeStore.listMemoryScopeCursors().length,
      },
      {
        id: 'prompt_optimize',
        label: '提示词自优化',
        enabled: optCfg.enabled,
        time: optCfg.time,
        providerId: optCfg.providerId,
        model: optCfg.model,
        reasoningEffort: optCfg.reasoningEffort,
        ...resolveEffective(optCfg),
        state: optState,
        newTurnsSinceBaseline,
        minNewTurns: PROMPT_OPTIMIZE_MIN_NEW_TURNS,
      },
    ];
  }

  getStatus(): SoloStatusSnapshot {
    const cfg = this.getConfig();
    return {
      enabled: cfg.autonomy.enabled,
      running: this.running,
      startedAt: this.startedAt,
      currentReason: this.currentReason,
      nextRunAt: this.nextRunAt,
      lastRunAt: this.lastRunAt,
      lastDurationMs: this.lastDurationMs,
      lastReason: this.lastReason,
      lastSummary: this.lastSummary,
      lastError: this.lastError,
      lastThoughtsCreated: this.lastThoughtsCreated,
      consecutiveErrors: this.consecutiveErrors,
      backoffUntil: this.backoffUntil,
      readOnlyGuard: cfg.autonomy.readOnlyGuard,
      effectiveModel: cfg.autonomy.model || resolveActiveGrokModelId(cfg.grok),
      effectiveEffort: cfg.autonomy.reasoningEffort || cfg.grok.reasoningEffort,
    };
  }

  private async runInternal(
    reason: string,
    triggerIntent: SelfIntentRow | null,
  ): Promise<{ started: boolean; ok: boolean; summary: string; thoughtsCreated: number; error: string }> {
    if (this.running) {
      return { started: false, ok: false, summary: '', thoughtsCreated: 0, error: '后台独处探索正在运行中' };
    }
    const cfg = this.getConfig();
    const t0 = this.nowFn();
    const allowAgy = triggerIntent ? triggerIntent.allowAgy : true;
    const mountDevMcp = cfg.dev.enabled && allowAgy;
    this.running = true;
    this.canceling = false;
    this.currentAllowAgy = allowAgy;
    this.startedAt = t0;
    this.currentReason = reason;
    this.emit('status', this.getStatus());

    const beforeReadyIds = new Set(
      this.lifeStore.listThoughts({ status: 'ready', limit: 100, nowMs: t0 }).map((t) => t.id),
    );
    const beforePendingIntentIds = new Set(
      this.lifeStore
        .listIntents({ status: 'pending', limit: 100 })
        .filter((it) => it.kind !== 'solo')
        .map((it) => it.id),
    );

    const envBase = {
      QQ_COMPANION_ROOT: this.rootDir,
      QQ_COMPANION_PORT: String(cfg.port),
    };
    const mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {
      memory: {
        command: process.execPath,
        args: [path.join(this.rootDir, 'src', 'memory', 'mcp-server.ts')],
        env: envBase,
      },
      web: {
        command: process.execPath,
        args: [path.join(this.rootDir, 'src', 'web-search', 'mcp-server.ts')],
        env: envBase,
      },
      life: {
        command: process.execPath,
        args: [path.join(this.rootDir, 'src', 'life', 'mcp-server.ts')],
        env: { ...envBase, LIFE_MCP_ACTOR: 'solo' },
      },
    };
    if (mountDevMcp) {
      mcpServers.dev = {
        command: process.execPath,
        args: [path.join(this.rootDir, 'src', 'dev', 'mcp-server.ts')],
        env: {
          ...envBase,
          DEV_DEFAULT_NOTIFY_KEY: triggerIntent?.targetKey || '',
          DEV_INTENT_ID: String(triggerIntent?.id || 0),
        },
      };
    }
    const bundle = ensureGrokPluginBundle({
      rootDir: this.rootDir,
      pluginDirName: 'grok-solo-plugin',
      readOnlyGuard: cfg.autonomy.readOnlyGuard || !allowAgy,
      mcpServers,
    });
    ensureWorkspaceScaffold(bundle.workspaceDir);

    const promptInfo = buildSystemPrompt(this.rootDir, cfg, { includeExtended: false });
    const model = cfg.autonomy.model || resolveActiveGrokModelId(cfg.grok);
    const reasoningEffort = cfg.autonomy.reasoningEffort || cfg.grok.reasoningEffort;
    const state = this.lifeStore.getState();
    const files = listWorkspaceFiles(bundle.workspaceDir).map((f) => f.path);
    const pendingIntents = this.lifeStore.listIntents({ status: 'pending', limit: 8 });
    const pendingIntentLines = pendingIntents.map(
      (it) => `- #${it.id} [${it.kind}] ${formatLocalClockLabel(it.dueAt)}：${it.title}${it.targetKey ? ` (${it.targetKey})` : ''}`,
    );

    const wakePrompt = buildSoloPrompt({
      nowMs: t0,
      reason,
      triggerIntent,
      statusText: state.statusText,
      focus: state.focus,
      workspaceFiles: files,
      pendingIntentLines,
      readyThoughtCount: beforeReadyIds.size,
      proactiveGroups: cfg.autonomy.proactiveAllowGroups,
      proactiveAllowPrivate: cfg.autonomy.proactiveAllowPrivate,
      ownerQQ: cfg.qq.ownerQQ,
    });

    const rt = this.createRuntime({
      cli: cfg.grok.cli,
      cwd: bundle.workspaceDir,
      pluginDir: bundle.pluginDir,
      model,
      reasoningEffort,
      systemPrompt: `${promptInfo.prompt}${SOLO_SYSTEM_ADDENDUM}${mountDevMcp ? SOLO_DEV_ADDENDUM : ''}`,
      roleName: promptInfo.roleName,
      coreBytes: promptInfo.coreBytes,
      roleBytes: promptInfo.roleBytes,
      coreOverBudget: promptInfo.coreOverBudget,
      evalStore: cfg.eval.enabled ? this.evalStore : undefined,
    });
    this.activeRuntime = rt;
    const forwardedEvents = ['turn_start', 'text_delta', 'thought_delta', 'tool_call', 'tool_update', 'turn_end'] as const;
    const listeners: Array<[string, (...args: unknown[]) => void]> = [];
    for (const evName of forwardedEvents) {
      const fn = (payload: unknown) => this.emit(`solo_${evName}`, payload);
      rt.on?.(evName, fn);
      listeners.push([evName, fn]);
    }

    let ok = false;
    let summary = '';
    let errText = '';
    let createdCount = 0;

    try {
      await rt.start({ resetSession: true });
      const res = await rt.sendPrompt(wakePrompt, {
        trigger: 'solo-life',
        timeoutMs: cfg.autonomy.timeoutMs,
      });
      const stopReason = String(res?.stopReason ?? '').toLowerCase();
      if (stopReason === 'error') {
        throw new Error(res?.errorText || '后台独处回合返回 error');
      }
      if (stopReason === 'canceled' || stopReason === 'cancelled' || this.canceling) {
        errText = '已手动中止';
      } else {
        ok = true;
        summary = String(res?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
        this.consecutiveErrors = 0;
        this.backoffUntil = 0;
        if (triggerIntent) {
          this.intentRetries.delete(triggerIntent.id);
          this.lifeStore.updateIntentStatus(triggerIntent.id, 'done');
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.canceling || msg.toLowerCase().includes('cancel')) {
        errText = '已手动中止';
        if (triggerIntent) this.intentRetries.delete(triggerIntent.id);
      } else {
        errText = msg.slice(0, 240);
        this.consecutiveErrors += 1;
        const exp = Math.min(this.consecutiveErrors - 1, 10);
        const delayMs = Math.min(this.retryBaseMs * 2 ** exp, this.retryMaxMs);
        this.backoffUntil = this.nowFn() + delayMs;
        console.warn(`[solo-life] 后台独处回合失败（连续 ${this.consecutiveErrors} 次）：${errText}`);
        if (triggerIntent) {
          const prevRetries = this.intentRetries.get(triggerIntent.id) ?? 0;
          if (prevRetries < 1) {
            this.intentRetries.set(triggerIntent.id, prevRetries + 1);
            this.lifeStore.requeueIntent(triggerIntent.id, this.backoffUntil);
            console.warn(
              `[solo-life] 预约 #${triggerIntent.id} 将在 ${Math.round(delayMs / 1000)}s 后自动重试（第 ${prevRetries + 1} 次）`,
            );
          } else {
            this.intentRetries.delete(triggerIntent.id);
            this.lifeStore.updateIntentStatus(triggerIntent.id, 'expired');
            if (triggerIntent.targetKey) {
              this.lifeStore.createIntent({
                kind: 'reminder',
                title: `后台任务失败：${triggerIntent.title}`.slice(0, 100),
                reason: `后台任务「${triggerIntent.title}」(#${triggerIntent.id}) 自动重试后仍失败：${errText}`,
                targetKey: triggerIntent.targetKey,
                allowAgy: triggerIntent.allowAgy,
                inMinutes: 0,
                createdBy: 'system',
              });
            }
          }
        }
      }
    } finally {
      for (const [evName, fn] of listeners) {
        try { rt.off?.(evName, fn); } catch {}
      }
      try {
        rt.stop();
      } catch {}
      if (this.activeRuntime === rt) this.activeRuntime = null;
      const doneAt = this.nowFn();
      const afterReady = this.lifeStore.listThoughts({ status: 'ready', limit: 100, nowMs: doneAt });
      createdCount = afterReady.filter((t) => !beforeReadyIds.has(t.id)).length;
      const hasNewDueReminder = this.lifeStore
        .listIntents({ status: 'pending', limit: 100 })
        .some((it) => it.kind !== 'solo' && it.dueAt <= doneAt && !beforePendingIntentIds.has(it.id));
      this.running = false;
      this.canceling = false;
      this.currentAllowAgy = false;
      this.startedAt = 0;
      this.currentReason = '';
      this.lastRunAt = doneAt;
      this.lastDurationMs = Math.max(0, doneAt - t0);
      this.lastReason = reason;
      this.lastSummary = summary;
      this.lastError = errText;
      this.lastThoughtsCreated = createdCount;
      if (this.started && this.getConfig().autonomy.enabled) {
        this.reschedule();
      } else {
        this.emit('status', this.getStatus());
      }
      if (createdCount > 0 || hasNewDueReminder) {
        try {
          this.onThoughtsReady?.(createdCount);
        } catch {}
      }
      if (this.started && ok) {
        const drainTimer = setTimeout(() => {
          if (!this.checkDueSoloIntent()) this.checkDueRoutine();
        }, 50);
        drainTimer.unref();
      }
    }

    return { started: true, ok, summary, thoughtsCreated: createdCount, error: errText };
  }

  private invokeRoutineModel(routineCfg: LifeRoutineScheduleConfig): RoutineInvokeFn {
    return async (params) => {
      if (this.canceling) {
        return { ok: false, text: '', canceled: true, error: '已手动中止' };
      }
      const cfg = this.getConfig();
      if (routineCfg.providerId) {
        const provider = cfg.llmProviders.providers.find((p) => p.id === routineCfg.providerId);
        if (!provider) {
          return { ok: false, text: '', error: `找不到定时任务供应商「${routineCfg.providerId}」` };
        }
        const abort = new AbortController();
        this.activeRoutineAbort = abort;
        try {
          const res = await callRoutineChatCompletion({
            provider,
            model: routineCfg.model,
            reasoningEffort: routineCfg.reasoningEffort,
            systemPrompt: params.systemPrompt,
            userPrompt: params.userPrompt,
            timeoutMs: cfg.autonomy.timeoutMs,
            signal: abort.signal,
            fetchImpl: this.fetchImpl,
          });
          const canceled = this.canceling || abort.signal.aborted;
          if (cfg.eval.enabled && this.evalStore) {
            this.evalStore.recordTurn({
              turnId: crypto.randomUUID(),
              sessionId: params.sessionLabel,
              trigger: params.trigger,
              model: res.model || routineCfg.model,
              reasoningEffort: routineCfg.reasoningEffort
                ? `${routineCfg.providerId}:${routineCfg.reasoningEffort}`
                : routineCfg.providerId,
              roleName: cfg.activeRole,
              promptPreview: params.userPrompt.slice(0, 600),
              assistantText: res.text,
              thinkingText: res.thinkingText,
              toolCalls: [],
              stopReason: canceled ? 'canceled' : res.ok ? 'end_turn' : 'error',
              errorText: canceled ? '已手动中止' : res.ok ? '' : res.message,
              durationMs: res.latencyMs,
              usage: res.usage,
            });
          }
          if (canceled) return { ok: false, text: '', canceled: true, error: '已手动中止' };
          if (!res.ok) return { ok: false, text: '', error: res.message || '外部模型调用失败' };
          return { ok: true, text: res.text };
        } finally {
          if (this.activeRoutineAbort === abort) this.activeRoutineAbort = null;
        }
      }

      // Grok ACP path: strictly tool-free with empty MCP server table regardless of live autonomy/dev toggles.
      const bundle = ensureGrokPluginBundle({
        rootDir: this.rootDir,
        pluginDirName: params.pluginDirName,
        readOnlyGuard: true,
        guardMode: 'no_tools',
        mcpServers: {},
      });
      ensureWorkspaceScaffold(bundle.workspaceDir);
      const model = routineCfg.model || cfg.autonomy.model || resolveActiveGrokModelId(cfg.grok);
      const reasoningEffort = routineCfg.reasoningEffort || cfg.autonomy.reasoningEffort || cfg.grok.reasoningEffort;
      const rt = this.createRuntime({
        cli: cfg.grok.cli,
        cwd: bundle.workspaceDir,
        pluginDir: bundle.pluginDir,
        model,
        reasoningEffort,
        systemPrompt: params.systemPrompt,
        roleName: cfg.activeRole,
        coreBytes: Buffer.byteLength(params.systemPrompt, 'utf8'),
        roleBytes: 0,
        coreOverBudget: false,
        evalStore: cfg.eval.enabled ? this.evalStore : undefined,
      });
      this.activeRuntime = rt;
      const forwardedEvents = ['turn_start', 'text_delta', 'thought_delta', 'tool_call', 'tool_update', 'turn_end'] as const;
      const listeners: Array<[string, (...args: unknown[]) => void]> = [];
      for (const evName of forwardedEvents) {
        const fn = (payload: unknown) => this.emit(`solo_${evName}`, payload);
        rt.on?.(evName, fn);
        listeners.push([evName, fn]);
      }
      try {
        await rt.start({ resetSession: true });
        const res = await rt.sendPrompt(params.userPrompt, {
          trigger: params.trigger,
          timeoutMs: cfg.autonomy.timeoutMs,
        });
        const stopReason = String(res?.stopReason ?? '').toLowerCase();
        if (stopReason === 'canceled' || stopReason === 'cancelled' || this.canceling) {
          return { ok: false, text: '', canceled: true, error: '已手动中止' };
        }
        if (stopReason === 'error') {
          return { ok: false, text: '', error: res?.errorText || '后台固定任务回合返回 error' };
        }
        return { ok: true, text: String(res?.text ?? '') };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.canceling || msg.toLowerCase().includes('cancel')) {
          return { ok: false, text: '', canceled: true, error: '已手动中止' };
        }
        return { ok: false, text: '', error: msg.slice(0, 240) };
      } finally {
        for (const [evName, fn] of listeners) {
          try { rt.off?.(evName, fn); } catch {}
        }
        try {
          rt.stop();
        } catch {}
        if (this.activeRuntime === rt) this.activeRuntime = null;
      }
    };
  }

  private async runRoutineInternal(
    id: LifeRoutineId,
    mode: 'auto' | 'manual',
  ): Promise<{ started: boolean; ok: boolean; status: string; summary: string; error: string }> {
    if (this.running) {
      return { started: false, ok: false, status: 'busy', summary: '', error: '后台任务正在运行中，请稍后再试' };
    }
    const cfg = this.getConfig();
    const routineCfg = cfg.autonomy.routines[id];
    const label = id === 'memory_consolidate' ? '夜间爬楼与记忆整理' : '提示词自优化';
    const reason = `${label}（${mode === 'auto' ? '每日定时' : '手动触发'}）`;
    const t0 = this.nowFn();

    this.running = true;
    this.canceling = false;
    this.currentAllowAgy = false;
    this.startedAt = t0;
    this.currentReason = reason;
    this.emit('status', this.getStatus());

    let status: 'ok' | 'skipped' | 'error' | 'canceled' = 'error';
    let summary = '';
    let error = '';

    try {
      if (id === 'memory_consolidate') {
        if (!this.memoryStore) {
          error = '本地记忆存储未初始化';
        } else {
          const out = await runMemoryConsolidate({
            rootDir: this.rootDir,
            mode,
            getConfig: this.getConfig,
            getSecrets: this.getSecrets,
            lifeStore: this.lifeStore,
            memoryStore: this.memoryStore,
            qqChannel: this.qqChannel,
            evalStore: this.evalStore,
            invokeModel: this.invokeRoutineModel(routineCfg),
            isCanceled: () => this.canceling,
            nowMs: t0,
          });
          status = out.status;
          summary = out.summary;
          error = out.error;
        }
      } else {
        if (!this.evalStore) {
          error = '回合留底库未初始化';
        } else {
          const out = await runPromptOptimize({
            rootDir: this.rootDir,
            mode,
            getConfig: this.getConfig,
            setConfig: this.setConfig ?? (() => {}),
            getSecrets: this.getSecrets,
            lifeStore: this.lifeStore,
            evalStore: this.evalStore,
            invokeModel: this.invokeRoutineModel(routineCfg),
            onPromptFilesChanged: this.onPromptFilesChanged,
            nowMs: t0,
          });
          status = out.status;
          summary = out.summary;
          error = out.error;
        }
      }
    } catch (err) {
      status = this.canceling ? 'canceled' : 'error';
      error = (this.canceling ? '已手动中止' : err instanceof Error ? err.message : String(err)).slice(0, 240);
    } finally {
      const doneAt = this.nowFn();
      const durationMs = Math.max(0, doneAt - t0);
      this.activeRoutineAbort = null;
      this.lifeStore.saveRoutineRun(id, {
        lastRunAt: doneAt,
        lastDurationMs: durationMs,
        lastStatus: status,
        lastSummary: summary.slice(0, 240),
        lastError: error.slice(0, 240),
      });
      this.running = false;
      this.canceling = false;
      this.currentAllowAgy = false;
      this.startedAt = 0;
      this.currentReason = '';
      this.lastRunAt = doneAt;
      this.lastDurationMs = durationMs;
      this.lastReason = reason;
      this.lastSummary = summary.slice(0, 240);
      this.lastError = error.slice(0, 240);
      this.emit('status', this.getStatus());
      if (this.started && (status === 'ok' || status === 'skipped')) {
        const drainTimer = setTimeout(() => {
          if (!this.checkDueSoloIntent()) this.checkDueRoutine();
        }, 50);
        drainTimer.unref();
      }
    }

    return { started: true, ok: status === 'ok' || status === 'skipped', status, summary, error };
  }
}
