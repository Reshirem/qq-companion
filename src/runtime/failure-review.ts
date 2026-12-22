import { stripMcpToolPrefix } from './trust-gate.ts';
import type { RecordedToolCall } from './eval-store.ts';

/** Only tool names cross the task boundary. Arguments and raw errors stay in their original turn. */
export interface FailureReview {
  failedTools?: string[];
  proposed?: boolean;
}

export function summarizeFailures(
  tools: readonly Pick<RecordedToolCall, 'name' | 'status' | 'error'>[], ...prior: (FailureReview | undefined)[]
): FailureReview {
  const failed = new Set(prior.flatMap(r => r?.proposed ? [] : r?.failedTools ?? []));
  let proposed = prior.some(r => r?.proposed);
  for (const tool of tools) {
    const name = stripMcpToolPrefix(tool.name);
    if (tool.status === 'failed' || tool.status === 'error' || tool.error) {
      failed.add(name);
    } else if (['done', 'completed', 'success'].includes(tool.status)) {
      failed.delete(name);
      if (name === 'evo_propose') {
        failed.clear();
        proposed = true;
      }
    }
  }
  const failedTools = [...failed].map(name => /^[\w.:-]{1,100}$/.test(name) ? name : 'tool').slice(0, 16);
  return { failedTools, proposed: proposed && failedTools.length === 0 };
}
