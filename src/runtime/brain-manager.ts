import { EventEmitter } from 'node:events';
import { ChannelRouter, runBrainAttempt } from './channel-router.ts';
import { channelError, sameProfile } from './routing-config.ts';
import type { AudioInput } from './audio-input.ts';
import {
  resolveActiveGrokModelId,
  type CompanionConfig,
  type ReasoningEffort,
} from '../config.ts';
import type {
  ActiveTurnSnapshot,
  BrainEngineId,
  BrainProfileConfig,
  BrainRuntime,
  BrainStatusSnapshot,
  BrainTurnOptions,
  BrainTurnResult,
  SystemPromptBundle,
  TrustTier,
} from './brain.ts';
import { AgyAcpBrain, type AgyAcpBrainOptions } from './drivers/agy-acp-brain.ts';
import { AgyBrain } from './drivers/agy-brain.ts';
import { NativeApiBrain } from './drivers/native-brain.ts';
import type { EvalStore, EvalTurnRow } from './eval-store.ts';
import { GrokAcpRuntime, syncManagedGrokModelConfig } from './grok-acp.ts';
import { ensureGrokPluginBundle, type ExtensionSkillLink, type McpServerEntry, type PluginGuardMode } from './plugin-bundle.ts';
import { writeTurnTrustState } from './trust-gate.ts';

export interface BrainSessionMap {
  grok: string;
  agy: string;
  'agy-acp': string;
  native: string;
}

export interface BrainMcpSnapshot {
  mcpServers: Record<string, McpServerEntry>;
  skills: ExtensionSkillLink[];
  trustedExtensionIds: string[];
}

export interface BrainManagerOptions {
  audioInput?: AudioInput;
  rootDir: string;
  getConfig: () => CompanionConfig;
  getMcpSnapshot: (actor: 'foreground' | 'delegate' | 'evolution') => BrainMcpSnapshot;
  initialPrompt: SystemPromptBundle;
  gitCommit: string;
  getGitCommit?: () => string;
  sessions?: Partial<BrainSessionMap>;
  pendingCarryover?: string;
  evalStore?: EvalStore;
  onSessionChange?: (engine: BrainEngineId, sessionId: string) => void;
  onCarryoverChange?: (summary: string) => void;
}

interface SwitchOptions {
  resetSession?: boolean;
  carryoverGuidance?: string;
  forceRestart?: boolean;
  config?: CompanionConfig;
  managedModel?: string;
  beforeReplace?: (status: BrainStatusSnapshot) => void;
}

const FORWARDED_EVENTS = [
  'status',
  'turn_start',
  'text_delta',
  'thought_delta',
  'tool_call',
  'tool_update',
  'turn_end',
  'context_reset',
] as const;

export class BrainManager extends EventEmitter implements BrainRuntime {
  private readonly opts: BrainManagerOptions;
  private promptBundle: SystemPromptBundle;
  private sessions: BrainSessionMap;
  private pendingCarryover: string;
  private active!: BrainRuntime;
  readonly router: ChannelRouter;
  private foregroundTurn?: AbortController;
  private transition?: AbortController;
  private mounted: BrainProfileConfig;
  private boundListeners: Array<[string, (...args: unknown[]) => void]> = [];

  constructor(options: BrainManagerOptions) {
    super();
    this.opts = options;
    this.router = new ChannelRouter(options.getConfig);
    this.mounted = {...options.getConfig().brain.foreground};
    this.promptBundle = { ...options.initialPrompt };
    this.sessions = {
      grok: options.sessions?.grok?.trim() ?? '',
      agy: options.sessions?.agy?.trim() ?? '',
      'agy-acp': options.sessions?.['agy-acp']?.trim() ?? '',
      native: options.sessions?.native?.trim() ?? '',
    };
    this.pendingCarryover = options.pendingCarryover ?? '';
    const cfg = options.getConfig();
    this.mountDriver(this.instantiateForegroundDriver(cfg.brain.foreground));
  }

  get engine(): BrainEngineId {
    return this.active.engine;
  }

  private detachListeners(): void {
    if (!this.active) return;
    for (const [ev, fn] of this.boundListeners) {
      this.active.off(ev, fn);
    }
    this.boundListeners = [];
  }

  private mountDriver(driver: BrainRuntime): void {
    this.detachListeners();
    this.active = driver;
    for (const ev of FORWARDED_EVENTS) {
      const fn = (...args: unknown[]) => this.emit(ev, ...args);
      driver.on(ev, fn);
      this.boundListeners.push([ev, fn]);
    }
  }

  private syncGrokManagedProvider(profile: BrainProfileConfig): string {
    const cfg = this.opts.getConfig();
    if (profile.providerId) {
      const provider = cfg.llmProviders.providers.find((p) => p.id === profile.providerId);
      if (provider) {
        try {
          syncManagedGrokModelConfig({ provider, modelId: profile.model });
        } catch {}
      }
      return resolveActiveGrokModelId({ providerId: profile.providerId, model: profile.model });
    }
    try { syncManagedGrokModelConfig(null); } catch {}
    return profile.model;
  }

  activeProfile() { return { ...this.mounted }; }

  channelCapabilities(profile: BrainProfileConfig) {
    const result = this.router.capabilities(profile);
    if (this.opts.audioInput) result.values.audio = this.opts.audioInput.capability(profile);
    return result;
  }

  private instantiateForegroundDriver(
    profile: BrainProfileConfig, cfg = this.opts.getConfig(), publish: (effect: () => void) => void = effect => effect(),
  ): BrainRuntime {
    const mcp = this.opts.getMcpSnapshot('foreground');
    const onTrustTierChange = (tier: TrustTier, turnId: string, noTools = false) => {
      writeTurnTrustState(this.opts.rootDir, { actor: 'foreground', trustTier: tier, turnId, noTools, updatedAt: Date.now() }, 'foreground');
    };
    const onCarryoverChange = (summary: string) => publish(() => {
      this.pendingCarryover = summary;
      this.opts.onCarryoverChange?.(summary);
    });
    const onSessionIdChange = (sid: string) => publish(() => {
      this.sessions[profile.engine] = sid;
      this.opts.onSessionChange?.(profile.engine, sid);
    });

    if (profile.engine === 'agy-acp' || profile.engine === 'agy') {
      const engine = profile.engine;
      const opts: AgyAcpBrainOptions = {
        rootDir: this.opts.rootDir,
        slot: 'foreground',
        cli: cfg.brain.agyCli,
        workspaceDir: this.opts.rootDir,
        model: profile.model || 'claude-opus-5-5-high',
        reasoningEffort: profile.reasoningEffort,
        ...this.promptBundle,
        gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
        sessionId: this.sessions[engine],
        publishSession: publish,
        onSessionRestored: model => publish(() => this.router.observe({...profile, model}, {resume:'supported'})),
        pendingCarryover: this.pendingCarryover,
        mcpServers: mcp.mcpServers,
        skills: mcp.skills,
        trustedExtensionIds: mcp.trustedExtensionIds,
        evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
        onSessionIdChange,
        onCarryoverChange,
        onTrustTierChange,
        audioTurn: turn => this.opts.audioInput?.openAcpTurn(turn),
      };
      return engine === 'agy-acp' ? new AgyAcpBrain(opts) : new AgyBrain(opts);
    }

    if (profile.engine === 'native') {
      return new NativeApiBrain({
        rootDir: this.opts.rootDir,
        slot: 'foreground',
        workspaceDir: this.opts.rootDir,
        audioInput: this.opts.audioInput,
        getProvider: (pid) => this.opts.getConfig().llmProviders.providers.find((p) => p.id === pid),
        providerId: profile.providerId || cfg.llmProviders.providers[0]?.id || '',
        model: profile.model,
        reasoningEffort: profile.reasoningEffort,
        ...this.promptBundle,
        gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
        recentHistoryBytes: cfg.brain.recentHistoryBytes,
        sessionId: this.sessions.native,
        pendingCarryover: this.pendingCarryover,
        mcpServers: mcp.mcpServers,
        trustedExtensionIds: mcp.trustedExtensionIds,
        evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
        onSessionIdChange,
        onCarryoverChange,
        onTrustTierChange,
      });
    }

    // Default: Grok ACP (unlocked cwd = rootDir + per-turn TrustTier hook)
    const bundle = ensureGrokPluginBundle({
      rootDir: this.opts.rootDir,
      slot: 'foreground',
      pluginDirName: 'grok-plugin',
      mcpServers: mcp.mcpServers,
      skills: mcp.skills,
      trustedExtensionIds: mcp.trustedExtensionIds,
    });
    return new GrokAcpRuntime({
      cli: cfg.brain.grokCli,
      cwd: this.opts.rootDir,
      pluginDir: bundle.pluginDir,
      providerId: profile.providerId,
      model: resolveActiveGrokModelId(profile),
      prepareInitialModel: () => this.syncGrokManagedProvider(profile),
      reasoningEffort: profile.reasoningEffort,
      ...this.promptBundle,
      gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
      sessionId: this.sessions.grok,
      pendingCarryover: this.pendingCarryover,
      evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
      onSessionIdChange,
      onCarryoverChange,
      onTrustTierChange,
    });
  }

  /**
   * Creates an independent ephemeral BrainRuntime for background evolution, delegation, or memory consolidation.
   * Always runs with its own slot (`evolution` or custom) so it never contends with Foreground's trust gate.
   */
  createEphemeralBrain(params: {
    profile: BrainProfileConfig;
    slot: string;
    cwd?: string;
    systemPrompt: string;
    roleName: string;
    guardMode?: PluginGuardMode;
    mcpServers?: Record<string, McpServerEntry>;
    skills?: ExtensionSkillLink[];
    trustedExtensionIds?: string[];
    sessionId?: string;
  }): BrainRuntime {
    const cfg = this.opts.getConfig();
    const cwd = params.cwd || this.opts.rootDir;
    const promptInfo: SystemPromptBundle = {
      systemPrompt: params.systemPrompt,
      roleName: params.roleName,
      coreBytes: Buffer.byteLength(params.systemPrompt, 'utf8'),
      roleBytes: 0,
      coreOverBudget: false,
    };
    const onTrustTierChange = (tier: TrustTier, turnId: string, noTools = false) => {
      writeTurnTrustState(this.opts.rootDir, { actor: params.slot, trustTier: tier, turnId, noTools, updatedAt: Date.now() }, params.slot);
    };

    const disabled = channelError(cfg, params.profile);
    if (disabled) throw Error(disabled);
    if (params.profile.engine === 'agy-acp' || params.profile.engine === 'agy') {
      const opts: AgyAcpBrainOptions = {
        rootDir: this.opts.rootDir,
        slot: params.slot,
        cli: cfg.brain.agyCli,
        workspaceDir: cwd,
        model: params.profile.model || 'claude-opus-5-5-high',
        reasoningEffort: params.profile.reasoningEffort,
        ...promptInfo,
        gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
        sessionId: params.sessionId,
        mcpServers: params.guardMode === 'no_tools' ? {} : (params.mcpServers ?? {}),
        skills: params.guardMode === 'no_tools' ? [] : params.skills,
        trustedExtensionIds: params.trustedExtensionIds,
        guardMode: params.guardMode,
        onSessionRestored: model => this.router.observe({...params.profile, model}, {resume:'supported'}),
        evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
        onTrustTierChange,
        audioTurn: turn => this.opts.audioInput?.openAcpTurn(turn),
      };
      return params.profile.engine === 'agy-acp' ? new AgyAcpBrain(opts) : new AgyBrain(opts);
    }

    if (params.profile.engine === 'native') {
      return new NativeApiBrain({
        rootDir: this.opts.rootDir,
        slot: params.slot,
        noTools: params.guardMode === 'no_tools',
        audioInput: this.opts.audioInput,
        workspaceDir: cwd,
        getProvider: (pid) => this.opts.getConfig().llmProviders.providers.find((p) => p.id === pid),
        providerId: params.profile.providerId || cfg.llmProviders.providers[0]?.id || '',
        model: params.profile.model,
        reasoningEffort: params.profile.reasoningEffort,
        ...promptInfo,
        gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
        sessionId: params.sessionId,
        mcpServers: params.guardMode === 'no_tools' ? {} : (params.mcpServers ?? {}),
        trustedExtensionIds: params.trustedExtensionIds,
        evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
        onTrustTierChange,
      });
    }

    const bundle = ensureGrokPluginBundle({
      rootDir: this.opts.rootDir,
      slot: params.slot,
      pluginDirName: `grok-${params.slot}-plugin`,
      guardMode: params.guardMode,
      mcpServers: params.guardMode === 'no_tools' ? {} : (params.mcpServers ?? {}),
      skills: params.guardMode === 'no_tools' ? [] : params.skills,
      trustedExtensionIds: params.trustedExtensionIds,
    });
    return new GrokAcpRuntime({
      cli: cfg.brain.grokCli,
      cwd,
      pluginDir: bundle.pluginDir,
      providerId: params.profile.providerId,
      model: resolveActiveGrokModelId(params.profile),
      prepareInitialModel: () => this.syncGrokManagedProvider(params.profile),
      reasoningEffort: params.profile.reasoningEffort,
      ...promptInfo,
      gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
      sessionId: params.sessionId,
      evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
      onTrustTierChange,
    });
  }

  // The old driver remains available until its replacement is ready. While a
  // switch is pending it must not accept a new chat or a second switch.
  private async changeDriver<T>(change: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.transition || this.foregroundTurn || this.active.getStatus().state === 'busy') {
      throw Error('前台正在启动或生成中，请稍后再切换');
    }
    const controller = this.transition = new AbortController();
    try {
      const result = await change(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    } finally {
      this.transition = undefined;
      if (controller.signal.aborted) this.active.stop();
      this.emit('status', this.active.getStatus());
    }
  }

  switchForegroundBrain(nextProfile: BrainProfileConfig, options: SwitchOptions = {}) {
    return this.changeDriver(async signal => {
      const status = await this.mountProfile(nextProfile, options, signal);
      // Web configuration stages a change and commits its routing state after writing the file.
      if (!options.config) this.router.reset('foreground');
      return status;
    });
  }

  private async mountProfile(nextProfile: BrainProfileConfig, options: SwitchOptions, signal: AbortSignal) {
    signal.throwIfAborted();
    const disabled = channelError(options.config ?? this.opts.getConfig(),nextProfile);
    if (disabled) throw Error(disabled);
    if (this.active.engine === nextProfile.engine && !options.resetSession && !options.forceRestart &&
        this.active.getStatus().state === 'ready') {
      const grok = nextProfile.engine === 'grok';
      const status = await this.active.setModel(grok ? options.managedModel ?? this.syncGrokManagedProvider(nextProfile) : nextProfile.model,
        nextProfile.reasoningEffort, { providerId: nextProfile.providerId, forceRestart:grok });
      this.mounted = {...nextProfile};
      return status;
    }

    // Best-effort continuity carryover when crossing engines if current session is warm
    if (options.carryoverGuidance && !options.resetSession && this.active.getStatus().state === 'ready' && this.active.getStatus().sessionId) {
      try {
        await this.compactMounted(options.carryoverGuidance, signal);
      } catch {}
    }

    signal.throwIfAborted();
    // Startup may announce a new session or clear scoped ACP associations.
    // Publish these changes only once the new driver owns the foreground.
    let pending: Array<() => void> | undefined = [];
    const nextDriver: BrainRuntime = this.instantiateForegroundDriver(nextProfile, options.config, effect => {
      if (pending) pending.push(effect);
      else if (this.active === nextDriver) effect();
    });
    const cancel = () => nextDriver.stop();
    signal.addEventListener('abort', cancel, { once:true });
    try {
      await nextDriver.start({ resetSession: options.resetSession });
      signal.throwIfAborted();
      options.beforeReplace?.(nextDriver.getStatus());
    } catch (error) {
      nextDriver.stop();
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    this.detachListeners();
    this.active.stop();
    this.mountDriver(nextDriver);
    this.mounted = {...nextProfile};
    const changes = pending;
    pending = undefined;
    for (const publish of changes) publish();
    if (options.resetSession) this.emit('context_reset', { reason:'new_session', sessionId:nextDriver.getStatus().sessionId });
    this.emit('status', this.active.getStatus());
    return this.active.getStatus();
  }

  private async initialize(signal: AbortSignal, options: SwitchOptions, nextPrompt?: SystemPromptBundle) {
    const plan = await this.router.plan('foreground', {initialize:true});
    if (!plan.ok) throw Error(plan.reason);
    const previous = this.promptBundle;
    if (nextPrompt) this.promptBundle = { ...nextPrompt };
    try {
      return await this.router.run(plan, async profile => {
        if (sameProfile(this.mounted, profile) && !options.forceRestart) {
          if (nextPrompt) return this.active.reloadSystemPrompt(nextPrompt, options);
          await this.active.start(options);
          return this.active.getStatus();
        }
        return this.mountProfile(profile, options, signal);
      }, signal);
    } catch (error) {
      this.promptBundle = previous;
      throw error;
    }
  }

  reloadTools(nextPrompt?: SystemPromptBundle): Promise<BrainStatusSnapshot> {
    return this.changeDriver(signal => this.initialize(signal, { forceRestart:true }, nextPrompt));
  }

  async start(options?: { resetSession?: boolean }): Promise<void> {
    await this.changeDriver(signal => this.initialize(signal, options ?? {}));
  }

  stop(): void {
    this.transition?.abort();
    this.foregroundTurn?.abort();
    this.active.stop();
  }

  async cancelTurn(): Promise<boolean> {
    const pending = !!this.foregroundTurn;
    this.foregroundTurn?.abort();
    return await this.active.cancelTurn() || pending;
  }

  async sendPrompt(text: string, options?: BrainTurnOptions): Promise<BrainTurnResult> {
    if (this.transition || this.foregroundTurn || this.active.getStatus().state === 'busy') throw Error('前台正在启动或生成中');
    const turn = this.foregroundTurn = new AbortController();
    // The staged QQ cursor belongs to the entire wake, including any pre-action retries.
    const prepare = options?.prepareQQ;
    let page: Awaited<ReturnType<NonNullable<typeof prepare>>> | undefined;
    const closePage = () => { page?.close?.(); page = undefined; };
    const request = prepare ? { ...options, prepareQQ: async () => {
      page ??= await prepare();
      return { ...page, close: undefined };
    } } : options;
    try {
      const plan = await this.router.plan('foreground');
      return await this.router.run(plan, async profile => {
        if (!sameProfile(this.mounted,profile) || this.active.getStatus().state !== 'ready') {
          await this.mountProfile(profile, {}, turn.signal);
        }
        turn.signal.throwIfAborted();
        if (profile.engine !== 'agy-acp' && (profile.engine !== 'native' ||
          this.opts.getConfig().llmProviders.providers.find(p => p.id === profile.providerId)?.wireApi === 'google-generative-ai')) {
          closePage();
        }
        return runBrainAttempt(this.active, () => this.active.sendPrompt(text, request));
      },turn.signal);
    } catch (error) {
      if (turn.signal.aborted) throw new DOMException('Foreground turn canceled','AbortError');
      throw error;
    } finally {
      this.foregroundTurn = undefined;
      closePage();
      this.emit('status', this.active.getStatus());
    }
  }

  reloadSystemPrompt(next: SystemPromptBundle, options?: { resetSession?: boolean }): Promise<BrainStatusSnapshot> {
    return this.changeDriver(signal => this.initialize(signal, options ?? {}, next));
  }

  setModel(
    model: string,
    reasoningEffort: ReasoningEffort,
    options?: { forceRestart?: boolean; providerId?: string },
  ): Promise<BrainStatusSnapshot> {
    const profile = { ...this.mounted, model, reasoningEffort, providerId:options?.providerId ?? this.mounted.providerId };
    return this.switchForegroundBrain(profile, { forceRestart:options?.forceRestart });
  }

  private async compactMounted(guidance: string, signal: AbortSignal) {
    const plan = await this.router.plan('foreground', { override:this.mounted, pinned:true });
    return this.router.run(plan, () => this.active.compact(guidance), signal);
  }

  compact(guidance: string): Promise<EvalTurnRow | null> {
    return this.changeDriver(signal => this.compactMounted(guidance, signal));
  }

  getStatus(): BrainStatusSnapshot {
    const status = this.active.getStatus();
    if (this.transition) return { ...status, state: 'starting' };
    return this.foregroundTurn ? { ...status, state: 'busy' } : status;
  }

  getActiveTurn(): ActiveTurnSnapshot | null {
    return this.active.getActiveTurn();
  }

  getPendingCarryover(): string {
    return this.active.getPendingCarryover();
  }

  setPendingCarryover(summary: string): void {
    this.pendingCarryover = summary;
    this.active.setPendingCarryover(summary);
  }
}

export type HotReloadTarget = 'all' | 'extensions' | 'prompt';

const HOT_RELOAD_PRIORITY: Record<HotReloadTarget, number> = {
  prompt: 1,
  extensions: 2,
  all: 3,
};

export function mergeHotReloadTarget(
  prev: HotReloadTarget | null,
  next: HotReloadTarget,
): HotReloadTarget {
  if (!prev) return next;
  return HOT_RELOAD_PRIORITY[prev] >= HOT_RELOAD_PRIORITY[next] ? prev : next;
}

export interface HotReloadRuntimeLike {
  getStatus(): { state: string };
  reloadSystemPrompt(next: SystemPromptBundle, options?: { resetSession?: boolean }): Promise<unknown>;
  reloadTools(nextPrompt?: SystemPromptBundle): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * Coalesces concurrent/busy hot-reload requests into a single atomic reload pass,
 * prevents duplicate `turn_end` listeners or stale-target closures, and resumes
 * cleanly whether the foreground driver was `busy` or `starting`.
 */
export class HotReloadCoordinator {
  private readonly deps: {
    runtime: HotReloadRuntimeLike;
    dryRun?: boolean;
    prepare?: (target: HotReloadTarget) => void;
    getPromptInfo: () => SystemPromptBundle;
  };
  private pendingTarget: HotReloadTarget | null = null;
  private applying = false;
  private disposed = false;
  private deferredListenerAttached = false;
  private readonly onTurnEndBound: (...args: unknown[]) => void;
  private readonly onStatusBound: (...args: unknown[]) => void;

  constructor(deps: {
    runtime: HotReloadRuntimeLike;
    dryRun?: boolean;
    prepare?: (target: HotReloadTarget) => void;
    getPromptInfo: () => SystemPromptBundle;
  }) {
    this.deps = deps;
    this.onTurnEndBound = () => {
      this.tryFlushDeferred();
    };
    this.onStatusBound = (...args: unknown[]) => {
      const st = args[0] as { state?: string } | undefined;
      if (st?.state === 'ready' || st?.state === 'error' || st?.state === 'stopped') {
        this.tryFlushDeferred();
      }
    };
  }

  private isRuntimeBusy(): boolean {
    const st = this.deps.runtime.getStatus().state;
    return st === 'busy' || st === 'starting';
  }

  private attachDeferredListeners(): void {
    if (this.deferredListenerAttached) return;
    this.deferredListenerAttached = true;
    this.deps.runtime.on('turn_end', this.onTurnEndBound);
    this.deps.runtime.on('status', this.onStatusBound);
  }

  private detachDeferredListeners(): void {
    if (!this.deferredListenerAttached) return;
    this.deferredListenerAttached = false;
    this.deps.runtime.off('turn_end', this.onTurnEndBound);
    this.deps.runtime.off('status', this.onStatusBound);
  }

  private tryFlushDeferred(): void {
    if (this.disposed || !this.pendingTarget || this.applying || this.isRuntimeBusy()) return;
    this.detachDeferredListeners();
    void this.drainPending().catch(() => {});
  }

  private async drainPending(): Promise<void> {
    if (this.disposed || this.applying) return;
    this.applying = true;
    try {
      while (!this.disposed && this.pendingTarget) {
        if (this.isRuntimeBusy()) {
          this.attachDeferredListeners();
          return;
        }
        const target = this.pendingTarget;
        this.pendingTarget = null;
        if (this.deps.dryRun) continue;
        const built = this.deps.getPromptInfo();
        if (target === 'extensions' || target === 'all') {
          await this.deps.runtime.reloadTools(built);
        } else {
          await this.deps.runtime.reloadSystemPrompt(built, { resetSession: false });
        }
      }
    } finally {
      this.applying = false;
      if (!this.disposed && this.pendingTarget) {
        if (this.isRuntimeBusy()) {
          this.attachDeferredListeners();
        } else {
          void this.drainPending().catch(() => {});
        }
      }
    }
  }

  async request(target: HotReloadTarget): Promise<void> {
    if (this.disposed) return;
    this.deps.prepare?.(target);
    this.pendingTarget = mergeHotReloadTarget(this.pendingTarget, target);
    if (this.deps.dryRun) {
      this.pendingTarget = null;
      return;
    }
    if (this.applying || this.isRuntimeBusy()) {
      if (!this.applying) this.attachDeferredListeners();
      return;
    }
    await this.drainPending();
  }

  dispose(): void {
    this.disposed = true;
    this.pendingTarget = null;
    this.detachDeferredListeners();
  }
}
