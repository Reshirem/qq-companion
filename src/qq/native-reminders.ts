import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface ReminderRecord {
  messageId: string;
  seq: number;
  reason: string;
  time: number;
  userId: string;
  stage: number;
}

export interface LoadedConversationReminders {
  lastUnreadSeq: number;
  unread: ReminderRecord[];
  [key: string]: unknown;
}

export interface NativeRemindersStore {
  load(): { bufferId: string; conversations: Record<string, LoadedConversationReminders> } | null;
  save(key: string, metadata: Record<string, unknown>): void;
  seen(key: string, id: string): boolean;
  add(key: string, ref: Omit<ReminderRecord, 'stage'>): void;
  readonly coverage: number;
  cover(time: number): void;
  delivered(key: string, seq: number, followup?: boolean): void;
  acknowledge(key: string, metadata: Record<string, unknown> | null, seqs: readonly number[]): void;
  replace(uuid: string): void;
  close(): void;
}

/**
 * Persists only attention references, positions, and coverage interval.
 * Deliberately has no column for chat bodies or attachments.
 */
export function openNativeReminders(file: string): NativeRemindersStore {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec(`
    -- Bound the synchronous wait on the event loop. Persistent locks still surface to the caller.
    PRAGMA busy_timeout = 250;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS positions (source TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reminders (
      source TEXT,
      id TEXT,
      seq INTEGER NOT NULL,
      reason TEXT NOT NULL,
      time INTEGER NOT NULL,
      sender TEXT NOT NULL,
      stage INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (source, id),
      UNIQUE (source, seq)
    );
  `);

  const setting = (key: string): string | undefined => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined;
    return row?.value;
  };
  const set = (key: string, value: string | number): void => {
    db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, String(value));
  };
  const transaction = (fn: () => void): void => {
    db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  return {
    load() {
      const uuid = setting('uuid');
      if (!uuid) return null;
      const conversations: Record<string, LoadedConversationReminders> = {};
      for (const r of db.prepare('SELECT source, seq FROM positions').all() as Array<{ source: string; seq: number }>) {
        conversations[r.source] = { lastUnreadSeq: Number(r.seq), unread: [] };
      }
      for (const r of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'meta:%'").all() as Array<{
        key: string;
        value: string;
      }>) {
        const source = r.key.slice(5);
        try {
          const meta = JSON.parse(r.value) as Record<string, unknown>;
          const prev = conversations[source] ?? { lastUnreadSeq: 0, unread: [] };
          const mergedLastUnreadSeq = Math.max(prev.lastUnreadSeq, Number(meta.lastUnreadSeq) || 0);
          conversations[source] = { ...prev, ...meta, lastUnreadSeq: mergedLastUnreadSeq, unread: prev.unread };
        } catch {}
      }
      for (const r of db.prepare('SELECT * FROM reminders WHERE stage < 3 ORDER BY source, seq').all() as Array<
        Record<string, unknown>
      >) {
        const source = String(r.source);
        if (!conversations[source]) conversations[source] = { lastUnreadSeq: Number(r.seq), unread: [] };
        conversations[source].unread.push({
          messageId: String(r.id),
          seq: Number(r.seq),
          reason: String(r.reason),
          time: Number(r.time),
          userId: String(r.sender),
          stage: Number(r.stage),
        });
      }
      return { bufferId: uuid, conversations };
    },
    save(key, metadata) {
      if (metadata && typeof metadata === 'object') set(`meta:${key}`, JSON.stringify(metadata));
    },
    seen(key, id) {
      return Boolean(db.prepare('SELECT 1 FROM reminders WHERE source = ? AND id = ?').get(key, String(id)));
    },
    add(key, ref) {
      transaction(() => {
        db.prepare('INSERT OR IGNORE INTO reminders(source, id, seq, reason, time, sender) VALUES (?, ?, ?, ?, ?, ?)')
          .run(key, ref.messageId, ref.seq, ref.reason, ref.time, ref.userId);
        db.prepare('INSERT OR REPLACE INTO positions VALUES (?, ?)').run(key, ref.seq);
      });
    },
    get coverage() {
      return Number(setting('coverage')) || 0;
    },
    cover(time) {
      set('coverage', time);
      db.prepare('DELETE FROM reminders WHERE stage = 3 AND time < ?').run(time - 120_000);
    },
    delivered(key, seq, followup = false) {
      db.prepare('UPDATE reminders SET stage = max(stage, ?) WHERE source = ? AND seq <= ? AND stage < 3')
        .run(followup ? 2 : 1, key, seq);
    },
    acknowledge(key, metadata, seqs) {
      transaction(() => {
        for (const seq of seqs) {
          db.prepare('UPDATE reminders SET stage = 3 WHERE source = ? AND seq = ?').run(key, seq);
        }
        if (metadata && typeof metadata === 'object' && Object.keys(metadata).length) {
          set(`meta:${key}`, JSON.stringify(metadata));
        }
      });
    },
    replace(uuid) {
      transaction(() => {
        db.exec("DELETE FROM reminders; DELETE FROM positions; DELETE FROM settings WHERE key LIKE 'meta:%'");
        set('uuid', uuid);
        set('coverage', Date.now());
      });
    },
    close() {
      try { db.close(); } catch {}
    },
  };
}
