import os from 'node:os';

export type BackgroundKind = 'delegate' | 'drawing' | 'solo' | 'memory' | 'reflection' | 'evolution';
type Ticket = {
  kind: BackgroundKind;
  grant: (release: () => void) => void;
  cancel: () => void;
  signal?: AbortSignal;
};

// Budget two logical cores and 512 MiB per brain, keeping 1 GiB free when possible.
// Always allow one task to make progress. Pressure only slows new admissions.
function hostCapacity() {
  const cores = os.availableParallelism();
  const free = os.freemem() / 1024 ** 2;
  return Math.max(1, Math.min(Math.floor(cores / 2), Math.floor((free - 1024) / 512)));
}

export class BackgroundResources {
  private readonly capacity: () => number;
  private readonly active = new Set<Ticket>();
  private readonly pending: Ticket[] = [];
  private timer?: NodeJS.Timeout;
  foregroundBusy?: () => boolean;

  constructor(capacity = hostCapacity) {
    this.capacity = capacity;
  }

  getStatus() {
    const available = this.capacity();
    const foreground = this.foregroundBusy?.() ?? false;
    const limit = Math.max(1, foreground ? Math.floor(available / 2) : available);
    return {
      limit, foreground, queued: this.pending.length, active: this.active.size,
      kinds: [...this.active].map(t => t.kind),
    };
  }

  acquire(kind: BackgroundKind, signal?: AbortSignal): Promise<() => void> {
    return new Promise((grant, reject) => {
      signal?.throwIfAborted();
      const ticket: Ticket = {
        kind, grant, signal,
        cancel: () => {
          const index = this.pending.indexOf(ticket);
          if (index < 0) return;
          this.pending.splice(index, 1);
          reject(signal?.reason);
          this.drain();
        },
      };
      this.pending.push(ticket);
      signal?.addEventListener('abort', ticket.cancel, { once: true });
      this.drain();
    });
  }

  private drain() {
    clearTimeout(this.timer);
    if (!this.pending.length) return;
    const { limit } = this.getStatus();
    while (this.pending.length && this.active.size < limit) {
      const ticket = this.pending.shift()!;
      ticket.signal?.removeEventListener('abort', ticket.cancel);
      this.active.add(ticket);
      ticket.grant(() => {
        if (this.active.delete(ticket)) this.drain();
      });
    }
    // Recover from pressure even when no running task has finished yet.
    if (this.pending.length) this.timer = setTimeout(() => this.drain(), 1000).unref();
  }
}

export const backgroundResources = new BackgroundResources();
