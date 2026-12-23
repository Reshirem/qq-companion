import type { RawQQMessage } from './model-view.ts';

// The reader omits some routing fields. When present they must match the lookup.
export function matchesQQSource(row: RawQQMessage, account: string, kind: 'private' | 'group', peerId: string): boolean {
  if (row.self_id != null && String(row.self_id) !== account) return false;
  if (row.message_type && row.message_type !== kind) return false;
  if (row.group_id != null && (kind !== 'group' || String(row.group_id) !== peerId)) return false;
  if (row.peer_id != null && String(row.peer_id) !== peerId) return false;
  const sender = row.sender_id ?? row.user_id ?? row.sender?.user_id;
  return kind !== 'private' || sender == null || String(sender) === account || String(sender) === peerId;
}
