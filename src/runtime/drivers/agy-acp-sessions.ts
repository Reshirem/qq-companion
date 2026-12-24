import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../config.ts';
import type { TrustTier } from '../brain.ts';

type SessionEntry = { id: string; summary?: string };

// ACP owns its transcript. Only persist the association with the current origin
// and any scoped continuation still waiting to be delivered after compaction.
export class AgyAcpSessions {
  private readonly file: string;
  private readonly sessions = new Map<string, SessionEntry>();
  private key = '';

  constructor(rootDir: string, sessionId: string) {
    this.file = path.join(rootDir, 'state', 'agy-acp-foreground.json');
    if (!sessionId) return;
    // A missing or damaged association never authorizes reusing an old transcript.
    this.key = 'unbound';
    try {
      const rows = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [key, row] of Object.entries(rows) as [string, SessionEntry][]) {
        if (!/^(external|trusted)\//.test(key) || typeof row?.id !== 'string' || !row.id) continue;
        this.sessions.set(key, { id: row.id, summary: typeof row.summary === 'string' ? row.summary : undefined });
        if (row.id === sessionId) this.key = key;
      }
    } catch { /* Fresh scope on the first prompt. */ }
  }

  private save() {
    atomicWriteJson(this.file, Object.fromEntries(this.sessions));
  }

  reset() {
    this.key = '';
    this.sessions.clear();
    this.save();
  }

  // There is no ACP operation for removing one recalled tool result. Retire
  // that transcript before returning cross-scope material to the model.
  retire() {
    if (this.sessions.delete(this.key)) this.save();
    this.key = 'unbound';
  }

  replaced(id: string) {
    if (this.detached) this.key = '';
    else this.set(id, this.summary);
  }

  get detached() { return this.key === 'unbound'; }
  get global() { return !this.key || this.key === 'trusted/webui'; }
  get sourceScope() { return this.key.split('/').slice(1).join('/'); }
  get summary() { return this.sessions.get(this.key)?.summary; }

  set(id: string, summary?: string) {
    if (!this.key || this.detached) return;
    this.sessions.set(this.key, { id, summary });
    this.save();
  }

  async select(scope: string, tier: TrustTier, currentId: string, load: (resume: string) => Promise<string>) {
    const key = tier + '/' + scope;
    if (this.key === key) return;
    const entry = this.sessions.get(key);
    const id = (this.key || entry) ? await load(entry?.id ?? '') : currentId;
    this.key = key;
    if (id !== entry?.id) this.set(id, entry?.summary);
  }
}

export function isCrossScopeRecall(name: string, args: Record<string, unknown>, current: string) {
  if (name !== 'qq_get_conversation_history' && !name.startsWith('memory_')) return false;
  return [args.key, args.recallScope, args.scope, args.target].some(value =>
    typeof value === 'string' && /^(private|group):/.test(value) && value !== current);
}
