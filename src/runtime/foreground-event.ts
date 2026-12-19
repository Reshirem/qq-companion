import type { TrustTier } from './brain.ts';

export function localTime(ms: number): string {
  const offset = -new Date(ms).getTimezoneOffset();
  const local = new Date(ms + offset * 60_000).toISOString().slice(0, 19);
  const two = (n: number) => String(n).padStart(2, '0');
  return local + (offset < 0 ? '-' : '+') + two(Math.floor(Math.abs(offset) / 60)) + ':' + two(Math.abs(offset) % 60);
}

export function foregroundEvent(event: string, scope: string, trust: TrustTier, ms: number, data?: object): string {
  return JSON.stringify({ event, time: localTime(ms), scope, trust, ...data });
}
