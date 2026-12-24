import { EventEmitter } from 'node:events';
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
import { AgyBrain } from './drivers/agy-brain.ts';
import { NativeApiBrain } from './drivers/native-brain.ts';
import type { EvalStore, EvalTurnRow } from './eval-store.ts';
import { GrokAcpRuntime, syncManagedGrokModelConfig } from './grok-acp.ts';
import { ensureGrokPluginBundle, type ExtensionSkillLink, type McpServerEntry, type PluginGuardMode } from './plugin-bundle.ts';
import { writeTurnTrustState } from './trust-gate.ts';

export interface BrainSessionMap {
  grok: string;
  agy: string;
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
  private boundListeners: Array<[string, (...args: unknown[]) => void]> = [];

  constructor(options: BrainManagerOptions) {
    super();
    this.opts = options;
    this.promptBundle = { ...options.initialPrompt };
    this.sessions = {
      grok: options.sessions?.grok?.trim() ?? '',
      agy: options.sessions?.agy?.trim() ?? '',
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

  private instantiateForegroundDriver(profile: BrainProfileConfig): BrainRuntime {
    const cfg = this.opts.getConfig();
    const mcp = this.opts.getMcpSnapshot('foreground');
    const onTrustTierChange = (tier: TrustTier, turnId: string, noTools = false) => {
      writeTurnTrustState(this.opts.rootDir, { actor: 'foreground', trustTier: tier, turnId, noTools, updatedAt: Date.now() }, 'foreground');
    };
    const onCarryoverChange = (summary: string) => {
      this.pendingCarryover = summary;
      this.opts.onCarryoverChange?.(summary);
    };

    if (profile.engine === 'agy') {
      return new AgyBrain({
        rootDir: this.opts.rootDir,
        slot: 'foreground',
        cli: cfg.brain.agyCli,
        workspaceDir: this.opts.rootDir,
        model: profile.model || 'claude-opus-5-5-high',
        reasoningEffort: profile.reasoningEffort,
        ...this.promptBundle,
        gitCommit: this.opts.gitCommit, getGitCommit: this.opts.getGitCommit,
        sessionId: this.sessions.agy,
        pendingCarryover: this.pendingCarryover,
        mcpServers: mcp.mcpServers,
        skills: mcp.skills,
        trustedExtensionIds: mcp.trustedExtensionIds,
        evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
        onSessionIdChange: (sid) => {
          this.sessions.agy = sid;
          this.opts.onSessionChange?.('agy', sid);
        },
        onCarryoverChange,
        onTrustTierChange,
      });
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
        onSessionIdChange: (sid) => {
          this.sessions.native = sid;
          this.opts.onSessionChange?.('native', sid);
        },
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
      onSessionIdChange: (sid) => {
        this.sessions.grok = sid;
        this.opts.onSessionChange?.('grok', sid);
      },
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

    if (params.profile.engine === 'agy') {
      return new AgyBrain({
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
        evalStore: cfg.eval.enabled ? this.opts.evalStore : undefined,
        onTrustTierChange,
      });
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

  /** Hot-switches Foreground Brain across engines (grok <-> agy <-> native), carrying continuity across if requested. */
  async switchForegroundBrain(
    nextProfile: BrainProfileConfig,
    options: { resetSession?: boolean; carryoverGuidance?: string } = {},
  ): Promise<BrainStatusSnapshot> {
    if (this.active.getStatus().state === 'busy') {
      throw new Error('前台主脑正在生成中，请稍候或中止后再切换引擎');
    }
    const prevEngine = this.active.engine;
    const engineChanged = prevEngine !== nextProfile.engine;

    if (!engineChanged) {
      if (nextProfile.engine === 'grok') {
        const effectiveModel = this.syncGrokManagedProvider(nextProfile);
        return await this.active.setModel(effectiveModel, nextProfile.reasoningEffort, {
          providerId: nextProfile.providerId,
          forceRestart: true,
        });
      }
      return await this.active.setModel(nextProfile.model, nextProfile.reasoningEffort, {
        providerId: nextProfile.providerId,
      });
    }

    // Best-effort continuity carryover when crossing engines if current session is warm
    if (options.carryoverGuidance && !options.resetSession && this.active.getStatus().state === 'ready' && this.active.getStatus().sessionId) {
      try {
        await this.active.compact(options.carryoverGuidance);
      } catch {}
    }

    this.active.stop();
    const nextDriver = this.instantiateForegroundDriver(nextProfile);
    this.mountDriver(nextDriver);
    await this.active.start({ resetSession: options.resetSession });
    this.emit('status', this.active.getStatus());
    return this.active.getStatus();
  }

  /**
   * Zero-restart tool/extension hot-reload: atomically updates system prompt (when provided),
   * refreshes plugin/MCP bundle, and reloads the active foreground driver in a single pass.
   */
  async reloadTools(nextPrompt?: SystemPromptBundle): Promise<BrainStatusSnapshot> {
    if (this.active.getStatus().state === 'busy') {
      throw new Error('前台主脑正在生成中，将在回合结束后重载工具');
    }
    if (nextPrompt) {
      this.promptBundle = { ...nextPrompt };
    }
    const cfg = this.opts.getConfig();
    this.active.stop();
    const rebuilt = this.instantiateForegroundDriver(cfg.brain.foreground);
    this.mountDriver(rebuilt);
    await this.active.start({ resetSession: false });
    this.emit('status', this.active.getStatus());
    return this.active.getStatus();
  }

  start(options?: { resetSession?: boolean }): Promise<void> {
    return this.active.start(options);
  }

  stop(): void {
    this.active.stop();
  }

  cancelTurn(): Promise<boolean> {
    return this.active.cancelTurn();
  }

  sendPrompt(text: string, options?: BrainTurnOptions): Promise<BrainTurnResult> {
    return this.active.sendPrompt(text, options);
  }

  reloadSystemPrompt(next: SystemPromptBundle, options?: { resetSession?: boolean }): Promise<BrainStatusSnapshot> {
    this.promptBundle = { ...next };
    return this.active.reloadSystemPrompt(next, options);
  }

  setModel(
    model: string,
    reasoningEffort: ReasoningEffort,
    options?: { forceRestart?: boolean; providerId?: string },
  ): Promise<BrainStatusSnapshot> {
    return this.active.setModel(model, reasoningEffort, options);
  }

  compact(guidance: string): Promise<EvalTurnRow | null> {
    return this.active.compact(guidance);
  }

  getStatus(): BrainStatusSnapshot {
    return this.active.getStatus();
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
