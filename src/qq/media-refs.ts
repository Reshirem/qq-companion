import crypto from 'node:crypto';
import type { MediaDescriptor } from './forward.ts';

export interface MediaRefContext {
  key: string;
  messageId?: string;
  forward?: boolean;
  forwardId?: string;
}

export interface MediaRefEntry {
  media: MediaDescriptor;
  context: MediaRefContext;
  index: number;
}

export interface MediaReferenceStore {
  remember(params: {
    account: string;
    key: string;
    media: MediaDescriptor;
    context?: Partial<MediaRefContext>;
    index?: number;
  }): string | null;
  resolve(ref: string, scope: { account: string; key: string }): MediaRefEntry | null;
  clear(): void;
}

/**
 * Session-local handles bound strictly to (account, key).
 * Never accepts arbitrary paths, URLs, or unscoped digests.
 */
export function createMediaReferences(opts: {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
  prefix?: string;
  allowKinds?: readonly MediaDescriptor['kind'][] | null;
} = {}): MediaReferenceStore {
  const maxEntries = opts.maxEntries ?? 2000;
  const ttlMs = opts.ttlMs ?? 24 * 60 * 60 * 1000;
  const now = opts.now ?? Date.now;
  const prefix = opts.prefix ?? 'qqimg:';
  const allowKinds = opts.allowKinds ?? null;

  interface Stored {
    identity: string;
    account: string;
    key: string;
    media: MediaDescriptor;
    context: MediaRefContext;
    index: number;
    touched: number;
  }

  const entries = new Map<string, Stored>();
  const identities = new Map<string, string>();
  const refRegex = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9a-f-]{36}$`);

  const remove = (ref: string) => {
    const e = entries.get(ref);
    if (e) identities.delete(e.identity);
    entries.delete(ref);
  };

  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [ref, entry] of entries) {
      if (entry.touched <= cutoff) remove(ref);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (!oldest) break;
      remove(oldest);
    }
  };

  return {
    remember({ account, key, media, context = {}, index = 1 }) {
      if (!account || !/^(group|private):[1-9]\d*$/.test(key) || !media) return null;
      if (Array.isArray(allowKinds)) {
        if (!allowKinds.includes(media.kind)) return null;
      } else if (media.kind === 'face' || media.kind === 'video') {
        return null;
      }
      if (!media.file && !media.url && !media.emojiId) return null;

      const savedMedia: MediaDescriptor = { ...media };
      delete savedMedia.imageRef;
      delete savedMedia.videoRef;

      const savedContext: MediaRefContext = {
        key,
        ...(context.messageId ? { messageId: String(context.messageId) } : {}),
        ...(context.forward ? { forward: true, forwardId: String(context.forwardId || savedMedia.nativeForwardId || '') } : {}),
      };
      const identity = JSON.stringify([String(account), key, savedContext, index, savedMedia]);
      prune();
      const existing = identities.get(identity);
      const ref = existing || `${prefix}${crypto.randomUUID()}`;
      if (existing) entries.delete(existing);
      entries.set(ref, {
        identity,
        account: String(account),
        key,
        media: savedMedia,
        context: savedContext,
        index,
        touched: now(),
      });
      identities.set(identity, ref);
      prune();
      return ref;
    },
    resolve(ref, { account, key }) {
      if (typeof ref !== 'string' || !refRegex.test(ref)) return null;
      prune();
      const entry = entries.get(ref);
      if (!entry || !account || entry.account !== String(account) || entry.key !== key) return null;
      entries.delete(ref);
      entry.touched = now();
      entries.set(ref, entry);
      return { media: { ...entry.media }, context: { ...entry.context }, index: entry.index };
    },
    clear() {
      entries.clear();
      identities.clear();
    },
  };
}
