import type { IncomingMessage } from 'node:http';
import type { AttentionScheduler } from '../scheduler/attention.ts';
import type { TrustTier } from '../runtime/brain.ts';

export function resolveRequestTrust(req: IncomingMessage, scheduler?: AttentionScheduler) {
  const headers = req.headers ?? {};
  const raw = String(headers['x-mcp-actor'] || 'webui');
  const parentTaskId = Number(headers['x-life-task']) || 0;
  const actor = parentTaskId ? 'delegate' : raw === 'external' ? 'solo' : raw;
  const foreground = actor === 'foreground';
  const trustTier: TrustTier = raw === 'external' ? 'external' :
    foreground ? scheduler?.getActiveTrustTier() ?? 'external' : 'trusted';
  const sourceScope = foreground ? scheduler?.getActiveSourceScope() || '' :
    String(headers['x-life-target'] || (trustTier === 'external' ? '' : actor));
  const replyTarget = parentTaskId ? 'task:' + parentTaskId : foreground ? sourceScope : actor;
  return { actor, trustTier, sourceScope, parentTaskId, replyTarget };
}
