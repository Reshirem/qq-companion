import { spawnSync, type ChildProcess } from 'node:child_process';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
  touch?: () => void;
}

export function formatAcpRpcError(errObj: Record<string, unknown>, fallbackDetail = ''): string {
  const base = String(errObj.message ?? '').trim();
  const data = errObj.data;
  let detail = '';
  if (typeof data === 'string') {
    detail = data.trim();
  } else if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    detail = String(d.message ?? d.detail ?? d.error ?? '').trim();
  }
  if (!detail && fallbackDetail.trim()) detail = fallbackDetail.trim();
  if (base && detail && !base.includes(detail)) return `${base}: ${detail}`;
  return detail || base || JSON.stringify(errObj);
}

export function killChildTree(child: ChildProcess | null): void {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {}
}

export class AcpRpc {
  private nextRpcId = 1;
  private pending = new Map<number, PendingRpc>();
  private sendRaw: (message: Record<string, unknown>) => void;

  constructor(send: (message: Record<string, unknown>) => void) {
    this.sendRaw = send;
  }

  call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
    options: { resetOnActivity?: boolean; onTimeout?: () => void } = {},
  ): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const slot: PendingRpc = { resolve, reject, timer: null };
      const armTimer = () => {
        if (slot.timer) clearTimeout(slot.timer);
        if (timeoutMs <= 0) {
          slot.timer = null;
          return;
        }
        slot.timer = setTimeout(() => {
          this.pending.delete(id);
          try { options.onTimeout?.(); } catch {}
          const label = options.resetOnActivity
            ? `ACP RPC ${method} 静默超时（连续 ${Math.round(timeoutMs / 1000)}s 无进展）`
            : `ACP RPC ${method} 超时（${Math.round(timeoutMs / 1000)}s）`;
          reject(new Error(label));
        }, timeoutMs);
      };
      if (options.resetOnActivity && timeoutMs > 0) {
        slot.touch = armTimer;
      }
      armTimer();
      this.pending.set(id, slot);
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (slot.timer) clearTimeout(slot.timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  touch(): void {
    for (const slot of this.pending.values()) {
      slot.touch?.();
    }
  }

  // Server-initiated requests have a separate ID space from our pending calls.
  receive(msg: Record<string, unknown>, detail = ''): boolean {
    if (!msg.method && typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const slot = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (slot.timer) clearTimeout(slot.timer);
      if (msg.error) {
        const errObj = msg.error as Record<string, unknown>;
        slot.reject(new Error(formatAcpRpcError(errObj, detail)));
      } else {
        slot.resolve(msg.result);
      }
      return true;
    }

    return false;
  }

  rejectAll(err: Error): void {
    for (const [id, slot] of this.pending) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.reject(err);
      this.pending.delete(id);
    }
  }
}
