import crypto from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { FailureReview } from './failure-review.ts';
import type { ReasoningEffort } from '../config.ts';
import type { EvalTrigger, EvalTurnRow, TurnUsage } from './eval-store.ts';
import type {
  AcpStatusSnapshot,
  ActiveTurnSnapshot,
  AvailableModelOption,
  ContextUsageSnapshot,
  RuntimeConnectionState,
} from './grok-acp.ts';

export type BrainEngineId = 'grok' | 'agy' | 'agy-acp' | 'native';
export type TrustTier = 'trusted' | 'external';

/** Repeating this turn could repeat a completed external action. */
export class NonRetryableTurnError extends Error {}

export interface BrainProfileConfig {
  engine: BrainEngineId;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
}

export interface SystemPromptBundle {
  systemPrompt: string;
  roleName: string;
  coreBytes: number;
  roleBytes: number;
  coreOverBudget: boolean;
}

export interface BrainTurnOptions {
  sourceScope?: string;
  delegateReview?: FailureReview & { status?: string };
  prepareQQ?: () => Promise<{ text: string; prompt: string; confirm: () => void; close?: () => void }>;
  trigger?: EvalTrigger;
  trustTier?: TrustTier;
  timeoutMs?: number;
}

export interface BrainTurnResult {
  turnId: string;
  text: string;
  thinking: string;
  stopReason: string;
  usage: TurnUsage;
  record: EvalTurnRow | null;
  /** Task evidence also available when eval recording is disabled. */
  review?: FailureReview;
}

export interface BrainStatusSnapshot extends AcpStatusSnapshot {
  engine: BrainEngineId;
  providerId: string;
  gitCommit: string;
  roleHash: string;
  trustTier: TrustTier;
}

export interface BrainRuntime extends EventEmitter {
  readonly engine: BrainEngineId;
  start(options?: { resetSession?: boolean }): Promise<void>;
  stop(): void;
  cancelTurn(): Promise<boolean>;
  sendPrompt(text: string, options?: BrainTurnOptions): Promise<BrainTurnResult>;
  reloadSystemPrompt(next: SystemPromptBundle, options?: { resetSession?: boolean }): Promise<BrainStatusSnapshot>;
  setModel(
    model: string,
    reasoningEffort: ReasoningEffort,
    options?: { forceRestart?: boolean; providerId?: string },
  ): Promise<BrainStatusSnapshot>;
  compact(guidance: string): Promise<EvalTurnRow | null>;
  getStatus(): BrainStatusSnapshot;
  getActiveTurn(): ActiveTurnSnapshot | null;
  getPendingCarryover(): string;
  setPendingCarryover(summary: string): void;
}

export type {
  ActiveTurnSnapshot,
  AvailableModelOption,
  ContextUsageSnapshot,
  RuntimeConnectionState,
};

export function normalizeLineEndings(text: string): string {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

export function computeRoleHash(systemPrompt: string): string {
  return crypto.createHash('sha256').update(normalizeLineEndings(systemPrompt), 'utf8').digest('hex').slice(0, 12);
}

export function normalizeBrainEngine(raw: unknown, fallback: BrainEngineId = 'grok'): BrainEngineId {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'grok' || s === 'agy' || s === 'agy-acp' || s === 'native') return s;
  return fallback;
}
