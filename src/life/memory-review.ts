import { createHash } from 'node:crypto';
import type { MemoryStore } from '../memory/store.ts';

export function reviewSelf(store: MemoryStore, apply?: { revision: string; lines: number[] }) {
  const before = store.readRawRel('self.md');
  const revision = createHash('sha256').update(before).digest('hex');
  const rows = before.split('\n');
  const candidates = rows.flatMap((text, i) =>
    !/^\s*#/.test(text) && /(?:evo[-_ ]?run|self_delegate|sys_deploy|sys_verify|worktree|npm (?:run|test)|git (?:merge|commit)|tsc --noEmit|委派任务|后台委派|测试通过|编译通过|部署成功|工具调用记录|自演进任务)/i.test(text)
      ? [{ line: i + 1, text }] : []);
  const selected = new Set(apply?.lines ?? candidates.map(c => c.line));
  const after = rows.filter((_, i) => !selected.has(i + 1)).join('\n');
  if (apply) {
    if (apply.revision !== revision) throw Error('记忆已经变化，请重新检查');
    if (!selected.size || !after.trim() || [...selected].some(n => !candidates.some(c => c.line === n))) throw Error('无有效修改');
    store.backupDocs(['self.md']);
    store.writeDoc('self.md', after, { bypassEnabled: true, maxBytes: Buffer.byteLength(before) + 1 });
  }
  return { before, after, candidates, revision };
}
