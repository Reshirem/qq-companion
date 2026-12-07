import crypto from 'node:crypto';
import fs from 'node:fs';
import { atomicWriteJson } from '../config.ts';
import type { ModelMessageView } from './model-view.ts';

export const MAX_PEOPLE = 2000;
export const MAX_USER_IDS_PER_PERSON = 10;
export const MAX_ALIASES_PER_PERSON = 20;
export const MAX_GROUP_CARDS_PER_PERSON = 20;
export const MAX_NAME_CHARS = 40;
export const MAX_ALIAS_CHARS = 40;
export const MAX_NICKNAME_CHARS = 64;
export const MAX_RELATION_CHARS = 120;
export const MAX_IMPRESSION_CHARS = 300;

export type PersonSource = 'auto' | 'learned' | 'agent' | 'manual';

export interface GroupCardEntry {
  card: string;
  seenAt: string;
}

export interface PersonRecord {
  id: string;
  userIds: string[];
  name: string;
  aliases: string[];
  qqNickname: string;
  groupCards: Record<string, GroupCardEntry>;
  relation: string;
  impression: string;
  confirmed: boolean;
  source: PersonSource;
  seenCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  updatedAt: string;
}

export interface CompactPersonProfile {
  name?: string;
  aliases?: string[];
  qqNickname?: string;
  relation?: string;
  impression?: string;
  isOwner?: boolean;
  linkedUserIds?: string[];
  confirmed?: boolean;
  mentionedByAlias?: boolean;
}

const USER_ID_RE = /^[1-9]\d{4,19}$/;
const GROUP_KEY_RE = /^group:[1-9]\d{4,19}$/;
const PERSON_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const GENERIC_ALIAS_STOPWORDS = new Set([
  '大佬', '群友', '哥们', '兄弟', '姐妹', '朋友', '同学', '老板', '管理', '管理员', '群主',
  '新人', '萌新', '网友', '大家', '各位', '别人', '对方', '路人', '某人', '老哥', '老铁',
]);

function cleanSingleLine(value: unknown, maxChars: number): string {
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? Array.from(s).slice(0, maxChars).join('') : '';
}

function cleanMultiLine(value: unknown, maxChars: number): string {
  const s = String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\r\n?/g, '\n').trim();
  return s ? Array.from(s).slice(0, maxChars).join('') : '';
}

function foldCompact(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

export function normalizeQQUserId(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return USER_ID_RE.test(s) ? s : '';
}

function normalizeUserIds(raw: unknown): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : raw != null
        ? [raw]
        : [];
  const out: string[] = [];
  for (const item of items) {
    const uid = normalizeQQUserId(item);
    if (uid && !out.includes(uid)) out.push(uid);
    if (out.length >= MAX_USER_IDS_PER_PERSON) break;
  }
  return out;
}

function normalizeAliases(raw: unknown, maxItems = MAX_ALIASES_PER_PERSON): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，、;；\r\n]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = cleanSingleLine(item, MAX_ALIAS_CHARS);
    const key = foldCompact(clean);
    if (!clean || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeGroupCards(raw: unknown): Record<string, GroupCardEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: Array<[string, GroupCardEntry]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!GROUP_KEY_RE.test(k)) continue;
    const card = typeof v === 'string'
      ? cleanSingleLine(v, MAX_NICKNAME_CHARS)
      : cleanSingleLine((v as Record<string, unknown> | null)?.card, MAX_NICKNAME_CHARS);
    if (!card) continue;
    const seenAtRaw = v && typeof v === 'object' ? (v as Record<string, unknown>).seenAt : '';
    const seenAt = typeof seenAtRaw === 'string' ? seenAtRaw.trim() : '';
    entries.push([k, { card, seenAt }]);
  }
  entries.sort((a, b) => b[1].seenAt.localeCompare(a[1].seenAt));
  return Object.fromEntries(entries.slice(0, MAX_GROUP_CARDS_PER_PERSON));
}

function normalizeStoredPerson(raw: unknown): PersonRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && PERSON_ID_RE.test(obj.id.trim()) ? obj.id.trim() : '';
  const userIds = normalizeUserIds(obj.userIds);
  if (!id || userIds.length === 0) return null;
  const srcRaw = String(obj.source ?? 'auto');
  const source: PersonSource = srcRaw === 'learned' || srcRaw === 'agent' || srcRaw === 'manual' ? srcRaw : 'auto';
  return {
    id,
    userIds,
    name: cleanSingleLine(obj.name, MAX_NAME_CHARS),
    aliases: normalizeAliases(obj.aliases),
    qqNickname: cleanSingleLine(obj.qqNickname, MAX_NICKNAME_CHARS),
    groupCards: normalizeGroupCards(obj.groupCards),
    relation: cleanSingleLine(obj.relation, MAX_RELATION_CHARS),
    impression: cleanMultiLine(obj.impression, MAX_IMPRESSION_CHARS),
    confirmed: obj.confirmed === true,
    source,
    seenCount: Math.max(0, Math.round(Number(obj.seenCount) || 0)),
    firstSeenAt: typeof obj.firstSeenAt === 'string' ? obj.firstSeenAt : '',
    lastSeenAt: typeof obj.lastSeenAt === 'string' ? obj.lastSeenAt : '',
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
  };
}

function hasCuratedMetadata(p: PersonRecord): boolean {
  return Boolean(
    p.confirmed ||
    p.source !== 'auto' ||
    p.name ||
    p.relation ||
    p.impression ||
    p.aliases.length > 0 ||
    p.userIds.length > 1,
  );
}

function retentionScore(p: PersonRecord, nowMs: number): number {
  const seen = Math.max(0, p.seenCount || 0);
  const lastMs = Date.parse(p.lastSeenAt || p.updatedAt || p.firstSeenAt || '');
  const ageDays = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 86_400_000) : 365;
  const recency = 30 / (1 + ageDays / 15);
  const freq = Math.log2(1 + seen) * 2.5;
  const multiGroup = Math.min(6, Math.max(0, Object.keys(p.groupCards).length - 1) * 2);
  const curated = (p.name || p.relation || p.impression || p.aliases.length ? 6 : 0) + (p.source === 'agent' ? 6 : 0);
  return recency + freq + multiGroup + curated;
}

function matchesAliasInText(compactText: string, candidate: string): boolean {
  const term = foldCompact(candidate);
  if (!term || Array.from(term).length < 2 || GENERIC_ALIAS_STOPWORDS.has(term)) return false;
  if (/^[a-z0-9]+$/.test(term)) {
    if (term.length < 3) return false;
    return new RegExp(`(?<![a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`, 'i').test(compactText);
  }
  return compactText.includes(term);
}

function readPeopleFile(filePath: string): { version?: number; people?: unknown[] } | null {
  if (!fs.existsSync(filePath)) return null;
  let raw = fs.readFileSync(filePath, 'utf8');
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  return JSON.parse(raw) as { version?: number; people?: unknown[] };
}

export class PeopleStore {
  private readonly filePath: string;
  private readonly maxPeople: number;
  private readonly flushDelayMs: number;
  private readonly people: PersonRecord[] = [];
  private readonly byId = new Map<string, PersonRecord>();
  private readonly byUserId = new Map<string, PersonRecord>();
  private dirty = false;
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(filePath: string, opts: { maxPeople?: number; flushDelayMs?: number } = {}) {
    this.filePath = filePath;
    this.maxPeople = opts.maxPeople ?? MAX_PEOPLE;
    this.flushDelayMs = opts.flushDelayMs ?? 1_500;
    this.loadExisting();
  }

  private loadExisting(): void {
    if (!fs.existsSync(this.filePath)) return;
    const parsed = readPeopleFile(this.filePath);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.people)) {
      throw new Error('人物画像库格式错误，拒绝覆盖原文件');
    }
    const seenIds = new Set<string>();
    const seenUids = new Set<string>();
    for (const raw of parsed.people) {
      const p = normalizeStoredPerson(raw);
      if (!p) continue;
      if (seenIds.has(p.id)) continue;
      const freshUids = p.userIds.filter((u) => !seenUids.has(u));
      if (!freshUids.length) continue;
      p.userIds = freshUids;
      seenIds.add(p.id);
      for (const u of freshUids) seenUids.add(u);
      this.people.push(p);
    }
    this.rebuildIndexes();
  }

  private rebuildIndexes(): void {
    this.byId.clear();
    this.byUserId.clear();
    for (const p of this.people) {
      this.byId.set(p.id, p);
      for (const uid of p.userIds) this.byUserId.set(uid, p);
    }
  }

  private makeNewId(): string {
    for (let i = 0; i < 8; i++) {
      const id = `p_${crypto.randomBytes(6).toString('hex')}`;
      if (!this.byId.has(id)) return id;
    }
    return `p_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  }

  private saveNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    atomicWriteJson(this.filePath, { version: 1, people: this.people });
    this.dirty = false;
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.flushDelayMs <= 0) {
      this.saveNow();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!this.dirty) return;
      try {
        atomicWriteJson(this.filePath, { version: 1, people: this.people });
        this.dirty = false;
      } catch {}
    }, this.flushDelayMs);
    this.flushTimer.unref();
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty) return;
    atomicWriteJson(this.filePath, { version: 1, people: this.people });
    this.dirty = false;
  }

  private evictOne(nowMs: number): boolean {
    let victim: PersonRecord | null = null;
    let victimScore = Infinity;
    for (const p of this.people) {
      if (p.confirmed || p.source === 'manual') continue;
      const score = retentionScore(p, nowMs);
      if (!victim || score < victimScore) {
        victim = p;
        victimScore = score;
      }
    }
    if (!victim) return false;
    const idx = this.people.indexOf(victim);
    if (idx >= 0) this.people.splice(idx, 1);
    this.byId.delete(victim.id);
    for (const uid of victim.userIds) {
      if (this.byUserId.get(uid) === victim) this.byUserId.delete(uid);
    }
    return true;
  }

  private pruneGroupCards(p: PersonRecord): void {
    const entries = Object.entries(p.groupCards);
    if (entries.length <= MAX_GROUP_CARDS_PER_PERSON) return;
    entries.sort((a, b) => b[1].seenAt.localeCompare(a[1].seenAt));
    p.groupCards = Object.fromEntries(entries.slice(0, MAX_GROUP_CARDS_PER_PERSON));
  }

  observe(params: { userId: unknown; key?: string; card?: string; nickname?: string; ignoreUserId?: string; now?: number }): PersonRecord | null {
    const uid = normalizeQQUserId(params.userId);
    if (!uid) return null;
    if (params.ignoreUserId && uid === String(params.ignoreUserId).trim()) return null;
    const nowMs = params.now ?? Date.now();
    const ts = new Date(nowMs).toISOString();
    const cleanNick = cleanSingleLine(params.nickname, MAX_NICKNAME_CHARS);
    const cleanCard = cleanSingleLine(params.card, MAX_NICKNAME_CHARS);
    const usefulNick = cleanNick && cleanNick !== uid ? cleanNick : '';
    const usefulCard = cleanCard && cleanCard !== uid ? cleanCard : '';
    const validKey = GROUP_KEY_RE.test(String(params.key ?? '').trim()) ? String(params.key).trim() : '';

    let person = this.byUserId.get(uid);
    if (!person) {
      if (!usefulNick && !usefulCard) return null;
      if (this.people.length >= this.maxPeople && !this.evictOne(nowMs)) return null;
      person = {
        id: this.makeNewId(),
        userIds: [uid],
        name: '',
        aliases: [],
        qqNickname: usefulNick,
        groupCards: validKey && usefulCard ? { [validKey]: { card: usefulCard, seenAt: ts } } : {},
        relation: '',
        impression: '',
        confirmed: false,
        source: 'auto',
        seenCount: 1,
        firstSeenAt: ts,
        lastSeenAt: ts,
        updatedAt: ts,
      };
      this.people.push(person);
      this.byId.set(person.id, person);
      this.byUserId.set(uid, person);
      this.scheduleSave();
      return structuredClone(person);
    }

    let changed = false;
    person.seenCount += 1;
    person.lastSeenAt = ts;
    if (usefulNick && person.qqNickname !== usefulNick) {
      person.qqNickname = usefulNick;
      changed = true;
    }
    if (validKey && usefulCard) {
      const prev = person.groupCards[validKey];
      if (!prev || prev.card !== usefulCard) changed = true;
      person.groupCards[validKey] = { card: usefulCard, seenAt: ts };
      this.pruneGroupCards(person);
    }
    if (changed || person.seenCount % 10 === 0) {
      person.updatedAt = ts;
      this.scheduleSave();
    }
    return structuredClone(person);
  }

  observeGroupMembers(
    key: string,
    members: ReadonlyArray<{ user_id?: string | number; nickname?: string; card?: string }>,
    ignoreUserId = '',
  ): void {
    if (!GROUP_KEY_RE.test(key)) return;
    for (const m of members) {
      this.observe({
        userId: m.user_id,
        key,
        nickname: m.nickname,
        card: m.card || m.nickname,
        ignoreUserId,
      });
    }
  }

  getById(id: string): PersonRecord | null {
    const p = this.byId.get(String(id ?? '').trim());
    return p ? structuredClone(p) : null;
  }

  getByUserId(userId: unknown): PersonRecord | null {
    const uid = normalizeQQUserId(userId);
    if (!uid) return null;
    const p = this.byUserId.get(uid);
    return p ? structuredClone(p) : null;
  }

  getStats(): { total: number; namedCount: number; confirmedCount: number } {
    return {
      total: this.people.length,
      namedCount: this.people.filter(hasCuratedMetadata).length,
      confirmedCount: this.people.filter((p) => p.confirmed).length,
    };
  }

  private matchesQuery(p: PersonRecord, rawQuery: string): boolean {
    const q = foldCompact(rawQuery);
    if (!q) return true;
    if (p.userIds.some((u) => u.includes(q))) return true;
    if (foldCompact(p.name).includes(q)) return true;
    if (foldCompact(p.qqNickname).includes(q)) return true;
    if (foldCompact(p.relation).includes(q)) return true;
    if (foldCompact(p.impression).includes(q)) return true;
    if (p.aliases.some((a) => foldCompact(a).includes(q))) return true;
    for (const [gk, entry] of Object.entries(p.groupCards)) {
      if (foldCompact(gk).includes(q) || foldCompact(entry.card).includes(q)) return true;
    }
    return false;
  }

  private matchRank(p: PersonRecord, rawQuery: string): number {
    const q = foldCompact(rawQuery);
    if (!q) return 0;
    if (p.userIds.includes(q)) return 4;
    if (foldCompact(p.name) === q || p.aliases.some((a) => foldCompact(a) === q)) return 3;
    if (foldCompact(p.name).includes(q) || p.aliases.some((a) => foldCompact(a).includes(q))) return 2;
    return 1;
  }

  list(params: {
    query?: string;
    key?: string;
    onlyNamed?: boolean;
    confirmedOnly?: boolean;
    offset?: number;
    limit?: number;
  } = {}): {
    total: number;
    totalAll: number;
    namedCount: number;
    confirmedCount: number;
    offset: number;
    limit: number;
    items: PersonRecord[];
  } {
    const cleanKey = GROUP_KEY_RE.test(String(params.key ?? '').trim()) ? String(params.key).trim() : '';
    const q = String(params.query ?? '').trim();
    const filtered = this.people.filter((p) => {
      if (params.confirmedOnly && !p.confirmed) return false;
      if (params.onlyNamed && !hasCuratedMetadata(p)) return false;
      if (cleanKey && !p.groupCards[cleanKey]) return false;
      return this.matchesQuery(p, q);
    });
    filtered.sort(
      (a, b) =>
        this.matchRank(b, q) - this.matchRank(a, q) ||
        Number(b.confirmed) - Number(a.confirmed) ||
        Number(hasCuratedMetadata(b)) - Number(hasCuratedMetadata(a)) ||
        b.lastSeenAt.localeCompare(a.lastSeenAt),
    );
    const offset = Math.max(0, Math.round(Number(params.offset) || 0));
    const limit = Math.max(1, Math.min(500, Math.round(Number(params.limit) || 100)));
    const stats = this.getStats();
    return {
      total: filtered.length,
      totalAll: stats.total,
      namedCount: stats.namedCount,
      confirmedCount: stats.confirmedCount,
      offset,
      limit,
      items: filtered.slice(offset, offset + limit).map((p) => structuredClone(p)),
    };
  }

  private formatCompactProfile(
    person: PersonRecord | undefined,
    opts: { userId: string; currentKey?: string; pageSenders?: Set<string>; ownerQQ?: string; mentionedByAlias?: boolean },
  ): CompactPersonProfile | null {
    const ownerStr = normalizeQQUserId(opts.ownerQQ);
    const isOwner = Boolean(ownerStr && (opts.userId === ownerStr || person?.userIds.includes(ownerStr)));
    const out: CompactPersonProfile = {};
    if (person?.name) out.name = person.name;
    if (person?.aliases.length) out.aliases = person.aliases.slice(0, 8);

    const seen = new Set([...(opts.pageSenders ?? [])].map(foldCompact).filter(Boolean));
    const curCard = opts.currentKey && person?.groupCards[opts.currentKey]?.card ? person.groupCards[opts.currentKey].card : '';
    if (curCard) seen.add(foldCompact(curCard));

    if (person?.qqNickname) {
      const nf = foldCompact(person.qqNickname);
      if (nf && !seen.has(nf) && nf !== foldCompact(person.name)) out.qqNickname = person.qqNickname;
    }

    if (person?.relation) out.relation = person.relation;
    if (person?.impression) out.impression = person.impression;
    if (isOwner) out.isOwner = true;
    if (person && person.userIds.length > 1) {
      const linked = person.userIds.filter((u) => u !== opts.userId);
      if (linked.length) out.linkedUserIds = linked;
    }
    if (person?.confirmed) out.confirmed = true;
    if (opts.mentionedByAlias) out.mentionedByAlias = true;

    const meaningful = Object.keys(out).filter((k) => k !== 'mentionedByAlias');
    return meaningful.length ? out : null;
  }

  /** Build compact people dictionary for a history page (speakers + reply authors + alias-mentioned acquaintances). */
  resolveForMessages(params: {
    key?: string;
    messages: readonly ModelMessageView[];
    ownerQQ?: string;
    selfUserId?: string;
    maxPeople?: number;
  }): Record<string, CompactPersonProfile> {
    const currentKey = GROUP_KEY_RE.test(String(params.key ?? '').trim()) ? String(params.key).trim() : '';
    const selfStr = normalizeQQUserId(params.selfUserId);
    const cap = Math.max(1, Math.min(40, params.maxPeople ?? 20));
    const sendersByUid = new Map<string, Set<string>>();
    const directUids: string[] = [];
    const seenDirect = new Set<string>();
    const textParts: string[] = [];

    const addDirect = (rawUid: unknown, senderName = '') => {
      const uid = normalizeQQUserId(rawUid);
      if (!uid || (selfStr && uid === selfStr)) return;
      if (!seenDirect.has(uid)) {
        seenDirect.add(uid);
        directUids.push(uid);
      }
      if (senderName && senderName !== uid) {
        let s = sendersByUid.get(uid);
        if (!s) {
          s = new Set();
          sendersByUid.set(uid, s);
        }
        s.add(senderName);
      }
    };

    for (const m of params.messages) {
      addDirect(m.userId, m.sender);
      if (m.replyTo?.userId) addDirect(m.replyTo.userId, m.replyTo.sender || '');
      if (m.text) textParts.push(m.text);
      if (m.replyTo?.text) textParts.push(m.replyTo.text);
    }

    const result: Record<string, CompactPersonProfile> = {};
    const includedPeopleIds = new Set<string>();

    for (const uid of directUids) {
      if (Object.keys(result).length >= cap) break;
      const person = this.byUserId.get(uid);
      const compact = this.formatCompactProfile(person, {
        userId: uid,
        currentKey,
        pageSenders: sendersByUid.get(uid),
        ownerQQ: params.ownerQQ,
      });
      if (compact) {
        result[uid] = compact;
        if (person) includedPeopleIds.add(person.id);
      }
    }

    // Alias-mention lookup so referring to someone by nickname/alias ("龙獭", "哥哥") surfaces their profile too.
    if (Object.keys(result).length < cap && textParts.length > 0) {
      const compactText = foldCompact(textParts.join(' '));
      if (compactText.length >= 2) {
        for (const p of this.people) {
          if (Object.keys(result).length >= cap) break;
          if (includedPeopleIds.has(p.id) || !hasCuratedMetadata(p)) continue;
          const primaryUid = p.userIds[0];
          if (!primaryUid || (selfStr && p.userIds.includes(selfStr))) continue;
          const candidates = [p.name, ...p.aliases].filter(Boolean);
          if (!candidates.some((c) => matchesAliasInText(compactText, c))) continue;
          const compact = this.formatCompactProfile(p, {
            userId: primaryUid,
            currentKey,
            ownerQQ: params.ownerQQ,
            mentionedByAlias: true,
          });
          if (compact) {
            result[primaryUid] = compact;
            includedPeopleIds.add(p.id);
          }
        }
      }
    }

    return result;
  }

  searchForAgent(params: { userId?: string | number; query?: string; key?: string; limit?: number; ownerQQ?: string }): Record<string, unknown> {
    const uid = normalizeQQUserId(params.userId);
    if (uid) {
      const p = this.byUserId.get(uid);
      if (!p) return { found: false, userId: uid };
      return { found: true, person: this.formatAgentPerson(p, params.ownerQQ) };
    }
    const q = String(params.query ?? '').trim();
    const res = this.list({
      query: q,
      key: params.key,
      onlyNamed: !q,
      limit: Math.min(50, Math.max(1, Number(params.limit) || 20)),
    });
    return {
      total: res.total,
      namedCount: res.namedCount,
      items: res.items.map((p) => this.formatAgentPerson(p, params.ownerQQ)),
    };
  }

  private formatAgentPerson(p: PersonRecord, ownerQQ?: string): Record<string, unknown> {
    const ownerStr = normalizeQQUserId(ownerQQ);
    const cards = Object.entries(p.groupCards)
      .sort((a, b) => b[1].seenAt.localeCompare(a[1].seenAt))
      .slice(0, 6)
      .map(([k, v]) => ({ key: k, card: v.card }));
    return {
      userId: p.userIds[0],
      ...(p.userIds.length > 1 ? { linkedUserIds: p.userIds.slice(1) } : {}),
      ...(p.name ? { name: p.name } : {}),
      ...(p.aliases.length ? { aliases: p.aliases } : {}),
      ...(p.qqNickname ? { qqNickname: p.qqNickname } : {}),
      ...(cards.length ? { groupCards: cards } : {}),
      ...(p.relation ? { relation: p.relation } : {}),
      ...(p.impression ? { impression: p.impression } : {}),
      ...(ownerStr && p.userIds.includes(ownerStr) ? { isOwner: true } : {}),
      ...(p.confirmed ? { confirmed: true } : {}),
    };
  }

  upsertByAgent(params: {
    userId: string | number;
    name?: string;
    addAliases?: unknown;
    removeAliases?: unknown;
    relation?: string;
    impression?: string;
    ownerQQ?: string;
  }): { ok: true; person: Record<string, unknown>; lockedFields?: string[] } {
    const uid = normalizeQQUserId(params.userId);
    if (!uid) throw new Error('userId 必须是有效的 QQ 号（5～20 位数字）');
    const nowMs = Date.now();
    const ts = new Date(nowMs).toISOString();

    let person = this.byUserId.get(uid);
    if (!person) {
      if (this.people.length >= this.maxPeople && !this.evictOne(nowMs)) {
        throw new Error('人物画像库已达容量上限');
      }
      person = {
        id: this.makeNewId(),
        userIds: [uid],
        name: '',
        aliases: [],
        qqNickname: '',
        groupCards: {},
        relation: '',
        impression: '',
        confirmed: false,
        source: 'agent',
        seenCount: 1,
        firstSeenAt: ts,
        lastSeenAt: ts,
        updatedAt: ts,
      };
      this.people.push(person);
      this.byId.set(person.id, person);
      this.byUserId.set(uid, person);
    }

    const lockedFields: string[] = [];
    if (params.name !== undefined) {
      const next = cleanSingleLine(params.name, MAX_NAME_CHARS);
      if (person.confirmed && person.name && next !== person.name) lockedFields.push('name');
      else person.name = next;
    }
    if (params.relation !== undefined) {
      const next = cleanSingleLine(params.relation, MAX_RELATION_CHARS);
      if (person.confirmed && person.relation && next !== person.relation) lockedFields.push('relation');
      else person.relation = next;
    }
    if (params.impression !== undefined) {
      const next = cleanMultiLine(params.impression, MAX_IMPRESSION_CHARS);
      if (person.confirmed && person.impression && next !== person.impression) lockedFields.push('impression');
      else person.impression = next;
    }
    if (params.removeAliases !== undefined) {
      const toRemove = new Set(normalizeAliases(params.removeAliases).map(foldCompact));
      if (toRemove.size > 0) {
        if (person.confirmed) lockedFields.push('aliases(remove)');
        else person.aliases = person.aliases.filter((a) => !toRemove.has(foldCompact(a)));
      }
    }
    if (params.addAliases !== undefined) {
      const toAdd = normalizeAliases(params.addAliases);
      if (toAdd.length > 0) {
        person.aliases = normalizeAliases([...person.aliases, ...toAdd]);
      }
    }

    if (person.source === 'auto' || person.source === 'learned') person.source = 'agent';
    person.updatedAt = ts;
    this.saveNow();
    return {
      ok: true,
      person: this.formatAgentPerson(person, params.ownerQQ),
      ...(lockedFields.length ? { lockedFields } : {}),
    };
  }

  saveManual(params: {
    id?: string;
    userIds: unknown;
    name?: string;
    aliases?: unknown;
    relation?: string;
    impression?: string;
    confirmed?: boolean;
  }): PersonRecord {
    const userIds = normalizeUserIds(params.userIds);
    if (!userIds.length) throw new Error('至少需要绑定一个有效的 QQ 号');
    const ts = new Date().toISOString();
    const existing = params.id ? this.byId.get(String(params.id).trim()) : undefined;

    for (const uid of userIds) {
      const owner = this.byUserId.get(uid);
      if (owner && owner !== existing) {
        throw new Error(`QQ 号 ${uid} 已绑定到人物「${owner.name || owner.qqNickname || owner.id}」，请使用合并功能`);
      }
    }

    let person = existing;
    if (!person) {
      if (this.people.length >= this.maxPeople && !this.evictOne(Date.now())) {
        throw new Error('人物画像库已达容量上限');
      }
      person = {
        id: this.makeNewId(),
        userIds,
        name: cleanSingleLine(params.name, MAX_NAME_CHARS),
        aliases: normalizeAliases(params.aliases),
        qqNickname: '',
        groupCards: {},
        relation: cleanSingleLine(params.relation, MAX_RELATION_CHARS),
        impression: cleanMultiLine(params.impression, MAX_IMPRESSION_CHARS),
        confirmed: params.confirmed === true,
        source: 'manual',
        seenCount: 1,
        firstSeenAt: ts,
        lastSeenAt: ts,
        updatedAt: ts,
      };
      this.people.push(person);
    } else {
      person.userIds = userIds;
      if (params.name !== undefined) person.name = cleanSingleLine(params.name, MAX_NAME_CHARS);
      if (params.aliases !== undefined) person.aliases = normalizeAliases(params.aliases);
      if (params.relation !== undefined) person.relation = cleanSingleLine(params.relation, MAX_RELATION_CHARS);
      if (params.impression !== undefined) person.impression = cleanMultiLine(params.impression, MAX_IMPRESSION_CHARS);
      if (typeof params.confirmed === 'boolean') person.confirmed = params.confirmed;
      person.source = 'manual';
      person.updatedAt = ts;
    }

    this.rebuildIndexes();
    this.saveNow();
    return structuredClone(person);
  }

  mergePeople(targetId: string, sourceId: string): PersonRecord {
    const target = this.byId.get(String(targetId ?? '').trim());
    const source = this.byId.get(String(sourceId ?? '').trim());
    if (!target || !source) throw new Error('找不到要合并的人物档案');
    if (target === source) throw new Error('不能合并同一个人物档案');

    const mergedUids = normalizeUserIds([...target.userIds, ...source.userIds]);
    if (mergedUids.length < target.userIds.length + source.userIds.filter((u) => !target.userIds.includes(u)).length) {
      throw new Error(`合并后超过单人最多 ${MAX_USER_IDS_PER_PERSON} 个 QQ 号上限`);
    }
    target.userIds = mergedUids;
    if (!target.name && source.name) target.name = source.name;
    target.aliases = normalizeAliases([...target.aliases, ...source.aliases, ...(source.name && source.name !== target.name ? [source.name] : [])]);
    if (!target.qqNickname && source.qqNickname) target.qqNickname = source.qqNickname;
    for (const [gk, entry] of Object.entries(source.groupCards)) {
      const prev = target.groupCards[gk];
      if (!prev || entry.seenAt.localeCompare(prev.seenAt) > 0) target.groupCards[gk] = entry;
    }
    this.pruneGroupCards(target);
    if (!target.relation && source.relation) target.relation = source.relation;
    if (!target.impression && source.impression) target.impression = source.impression;
    target.confirmed = target.confirmed || source.confirmed;
    target.source = 'manual';
    target.seenCount += source.seenCount;
    if (source.firstSeenAt && (!target.firstSeenAt || source.firstSeenAt < target.firstSeenAt)) target.firstSeenAt = source.firstSeenAt;
    if (source.lastSeenAt && source.lastSeenAt > target.lastSeenAt) target.lastSeenAt = source.lastSeenAt;
    target.updatedAt = new Date().toISOString();

    const idx = this.people.indexOf(source);
    if (idx >= 0) this.people.splice(idx, 1);
    this.rebuildIndexes();
    this.saveNow();
    return structuredClone(target);
  }

  deletePerson(id: string): boolean {
    const person = this.byId.get(String(id ?? '').trim());
    if (!person) return false;
    const idx = this.people.indexOf(person);
    if (idx >= 0) this.people.splice(idx, 1);
    this.rebuildIndexes();
    this.saveNow();
    return true;
  }

  /** Non-destructive import from a legacy qq-bridge state/qq-people.json file. */
  importFromFile(sourceFile: string): { imported: number; updated: number; skipped: number; total: number } {
    if (!fs.existsSync(sourceFile)) throw new Error(`找不到可导入的人物档案文件：${sourceFile}`);
    const parsed = readPeopleFile(sourceFile);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.people)) {
      throw new Error('旧人物档案格式不兼容（需 version=1 且含 people 数组）');
    }

    let imported = 0;
    let updated = 0;
    let skipped = 0;

    for (const raw of parsed.people) {
      const incoming = normalizeStoredPerson(raw);
      if (!incoming) { skipped += 1; continue; }

      const existingMatches = incoming.userIds
        .map((u) => this.byUserId.get(u))
        .filter((p): p is PersonRecord => Boolean(p));
      const uniqueExisting = [...new Set(existingMatches)];

      if (uniqueExisting.length === 0) {
        if (this.people.length >= this.maxPeople && !this.evictOne(Date.now())) {
          skipped += 1;
          continue;
        }
        const id = this.byId.has(incoming.id) ? this.makeNewId() : incoming.id;
        const copy: PersonRecord = { ...incoming, id };
        this.people.push(copy);
        this.byId.set(copy.id, copy);
        for (const u of copy.userIds) this.byUserId.set(u, copy);
        imported += 1;
      } else if (uniqueExisting.length === 1) {
        const target = uniqueExisting[0];
        let changed = false;
        if (!target.name && incoming.name) { target.name = incoming.name; changed = true; }
        if (!target.relation && incoming.relation) { target.relation = incoming.relation; changed = true; }
        if (!target.impression && incoming.impression) { target.impression = incoming.impression; changed = true; }
        if (!target.qqNickname && incoming.qqNickname) { target.qqNickname = incoming.qqNickname; changed = true; }
        const mergedAliases = normalizeAliases([...target.aliases, ...incoming.aliases]);
        if (mergedAliases.length > target.aliases.length) { target.aliases = mergedAliases; changed = true; }
        for (const [gk, entry] of Object.entries(incoming.groupCards)) {
          if (!target.groupCards[gk]) { target.groupCards[gk] = entry; changed = true; }
        }
        this.pruneGroupCards(target);
        if (incoming.confirmed && !target.confirmed) { target.confirmed = true; changed = true; }
        if (changed) {
          if (target.source === 'auto' && incoming.source !== 'auto') target.source = incoming.source;
          target.updatedAt = new Date().toISOString();
          updated += 1;
        } else {
          skipped += 1;
        }
      } else {
        skipped += 1;
      }
    }

    if (imported > 0 || updated > 0) this.saveNow();
    return { imported, updated, skipped, total: this.people.length };
  }
}
