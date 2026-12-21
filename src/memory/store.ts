import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  allocateUniqueBackupDir,
  atomicWriteText,
  formatBackupTimestamp,
  type CompanionConfig,
} from '../config.ts';
import { checkKnownSecretLeak } from '../runtime/outbound-guard.ts';

export type MemoryDocKind = 'self' | 'scope' | 'person' | 'diary';

export interface MemoryDocMeta {
  relPath: string;
  target: string;
  kind: MemoryDocKind;
  scopeKey: string;
  title?: string;
  bytes: number;
  softLimitBytes: number;
  lineCount: number;
  updatedAt: number;
}

export interface MemoryStatusSnapshot {
  enabled: boolean;
  memoryDir: string;
  docCount: number;
  totalBytes: number;
}

export interface MemoryReadResult {
  found: boolean;
  relPath: string;
  target: string;
  kind: MemoryDocKind;
  scopeKey: string;
  scopedFilter: string;
  bytes: number;
  softLimitBytes: number;
  updatedAt: number;
  content: string;
}

export interface MemorySearchHit {
  relPath: string;
  target: string;
  kind: MemoryDocKind;
  scopeKey: string;
  snippets: string[];
  updatedAt: number;
}

export interface MemoryStoreOptions {
  rootDir: string;
  dbPath: string;
  getConfig: () => CompanionConfig;
  getSecrets?: () => readonly string[];
  now?: () => number;
}

export const MEMORY_SOFT_LIMITS = {
  self: 6 * 1024,
  privateScope: 8 * 1024,
  groupScope: 6 * 1024,
  person: 3 * 1024,
  diary: 0,
} as const;

const HARD_DIARY_BYTES = 128 * 1024;
const MAX_NOTE_CHARS = 1_200;
const SCOPE_KEY_RE = /^(group|private):([1-9]\d{4,19})$/;
const USER_ID_RE = /^[1-9]\d{4,19}$/;
const MONTH_RE = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const REL_SELF_RE = /^self\.md$/;
const REL_SCOPE_RE = /^scopes\/(group|private)-([1-9]\d{4,19})\.md$/;
const REL_PERSON_RE = /^people\/([1-9]\d{4,19})\.md$/;
const REL_DIARY_RE = /^diary\/(\d{4}-(?:0[1-9]|1[0-2]))\.md$/;
const HEADING_SCOPE_RE = /^(group|private):([1-9]\d{4,19})\b/i;

export interface ParsedDocPath {
  relPath: string;
  target: string;
  kind: MemoryDocKind;
  scopeKey: string;
  softLimitBytes: number;
  hardLimitBytes: number;
  defaultHeading: string;
}

export function parseMemoryRelPath(raw: string): ParsedDocPath {
  const rel = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (REL_SELF_RE.test(rel)) {
    return {
      relPath: 'self.md',
      target: 'self',
      kind: 'self',
      scopeKey: 'self',
      softLimitBytes: MEMORY_SOFT_LIMITS.self,
      hardLimitBytes: MEMORY_SOFT_LIMITS.self * 2,
      defaultHeading: '# 自我笔记',
    };
  }
  const sm = REL_SCOPE_RE.exec(rel);
  if (sm) {
    const scopeKey = `${sm[1]}:${sm[2]}`;
    const soft = sm[1] === 'private' ? MEMORY_SOFT_LIMITS.privateScope : MEMORY_SOFT_LIMITS.groupScope;
    return {
      relPath: `scopes/${sm[1]}-${sm[2]}.md`,
      target: scopeKey,
      kind: 'scope',
      scopeKey,
      softLimitBytes: soft,
      hardLimitBytes: soft * 2,
      defaultHeading: `# 会话笔记：${scopeKey}`,
    };
  }
  const pm = REL_PERSON_RE.exec(rel);
  if (pm) {
    return {
      relPath: `people/${pm[1]}.md`,
      target: `person:${pm[1]}`,
      kind: 'person',
      scopeKey: '',
      softLimitBytes: MEMORY_SOFT_LIMITS.person,
      hardLimitBytes: MEMORY_SOFT_LIMITS.person * 2,
      defaultHeading: `# 人物笔记：${pm[1]}`,
    };
  }
  const dm = REL_DIARY_RE.exec(rel);
  if (dm) {
    return {
      relPath: `diary/${dm[1]}.md`,
      target: `diary:${dm[1]}`,
      kind: 'diary',
      scopeKey: '',
      softLimitBytes: MEMORY_SOFT_LIMITS.diary,
      hardLimitBytes: HARD_DIARY_BYTES,
      defaultHeading: `# 月度记录：${dm[1]}`,
    };
  }
  throw new Error(`无效的记忆文件路径：${raw}（仅允许 self.md、scopes/{group,private}-<id>.md、people/<id>.md、diary/YYYY-MM.md）`);
}

export function parseMemoryTarget(raw: string): ParsedDocPath {
  const s = String(raw ?? '').trim();
  const lower = s.toLowerCase();
  if (lower === 'self' || lower === 'self.md') return parseMemoryRelPath('self.md');
  const sm = SCOPE_KEY_RE.exec(lower);
  if (sm) return parseMemoryRelPath(`scopes/${sm[1]}-${sm[2]}.md`);
  if (lower.startsWith('person:')) {
    const uid = lower.slice('person:'.length).trim();
    if (USER_ID_RE.test(uid)) return parseMemoryRelPath(`people/${uid}.md`);
  }
  if (lower.startsWith('diary:')) {
    const ym = lower.slice('diary:'.length).trim();
    if (MONTH_RE.test(ym)) return parseMemoryRelPath(`diary/${ym}.md`);
  }
  if (s.endsWith('.md')) return parseMemoryRelPath(s);
  throw new Error(`无效的记忆目标：${raw}（应为 self、group:<群号>、private:<QQ号>、person:<QQ号> 或 diary:<YYYY-MM>）`);
}

export function normalizeScopeFilter(raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'all') return '';
  if (s === 'self') return 'self';
  if (SCOPE_KEY_RE.test(s)) return s;
  throw new Error(`无效的 scope 过滤条件：${raw}（应为 self、group:<群号> 或 private:<QQ号>）`);
}

interface MarkdownSection {
  heading: string;
  body: string;
}

export interface PersonFrontmatterMeta {
  name: string;
  aliases: string[];
  relation: string;
  userIds: string[];
}

export interface CompactMemoryPerson {
  basicImpression?: string;
  scopeNote?: string;
  [key: string]: unknown;
  target: string;
  name?: string;
  aliases?: string[];
  relation?: string;
  linkedUserIds?: string[];
  hasNote?: boolean;
  mentionedByAlias?: boolean;
}

const GENERIC_ALIAS_STOPWORDS = new Set([
  '大佬', '群友', '哥们', '兄弟', '姐妹', '朋友', '同学', '老板', '管理', '管理员', '群主',
  '新人', '萌新', '网友', '大家', '各位', '别人', '对方', '路人', '某人', '老哥', '老铁',
]);

function foldAlias(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

function parseInlineList(raw: string): string[] {
  const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!trimmed) return [];
  return trimmed
    .split(/[,，、;；]+/)
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '').trim())
    .filter(Boolean);
}

/** Parse optional YAML-lite `---` frontmatter (`name`, `aliases`, `relation`, `userIds`) on `people/<uid>.md`. */
export function parsePersonFrontmatter(raw: string): {
  meta: PersonFrontmatterMeta;
  frontmatterBlock: string;
  body: string;
} {
  const normalized = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const empty: PersonFrontmatterMeta = { name: '', aliases: [], relation: '', userIds: [] };
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return { meta: empty, frontmatterBlock: '', body: normalized };

  const meta: PersonFrontmatterMeta = { name: '', aliases: [], relation: '', userIds: [] };
  const seenAliases = new Set<string>();
  for (const line of match[1].split('\n')) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim().replace(/^['"]|['"]$/g, '').trim();
    if (!val) continue;
    if (key === 'name') {
      meta.name = [...val.replace(/\s+/g, ' ')].slice(0, 40).join('');
    } else if (key === 'relation') {
      meta.relation = [...val.replace(/\s+/g, ' ')].slice(0, 120).join('');
    } else if (key === 'aliases' || key === 'alias') {
      for (const item of parseInlineList(kv[2])) {
        const clean = [...item.replace(/\s+/g, ' ')].slice(0, 40).join('');
        const folded = foldAlias(clean);
        if (!clean || !folded || seenAliases.has(folded)) continue;
        seenAliases.add(folded);
        meta.aliases.push(clean);
        if (meta.aliases.length >= 20) break;
      }
    } else if (key === 'userids' || key === 'uids') {
      for (const item of parseInlineList(kv[2])) {
        if (USER_ID_RE.test(item) && !meta.userIds.includes(item)) {
          meta.userIds.push(item);
          if (meta.userIds.length >= 10) break;
        }
      }
    }
  }
  const frontmatterBlock = `---\n${match[1]}\n---`;
  const body = normalized.slice(match[0].length);
  return { meta, frontmatterBlock, body };
}

function splitLevel2Sections(raw: string): { preamble: string; sections: MarkdownSection[] } {
  const { frontmatterBlock, body } = parsePersonFrontmatter(raw);
  const lines = body.split('\n');
  const preambleLines: string[] = [];
  const sections: MarkdownSection[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (current) sections.push({ heading: current.heading, body: current.lines.join('\n').trim() });
      current = { heading: m[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) sections.push({ heading: current.heading, body: current.lines.join('\n').trim() });
  const bodyPreamble = preambleLines.join('\n').trim();
  const preamble = [frontmatterBlock, bodyPreamble].filter(Boolean).join('\n');
  return { preamble, sections };
}

function sectionMatchesScope(heading: string, scopeKey: string): boolean {
  const m = HEADING_SCOPE_RE.exec(heading.trim());
  if (!m) return false;
  return `${m[1].toLowerCase()}:${m[2]}` === scopeKey.toLowerCase();
}

function isBasicImpressionHeading(heading: string): boolean {
  return heading.trim() === '基本印象';
}

export function extractPersonScopeParts(raw: string, scopeKey: string): { basicImpression: string; scopeNote: string } {
  const { sections } = splitLevel2Sections(raw);
  let basicImpression = '';
  let scopeNote = '';
  for (const sec of sections) {
    if (isBasicImpressionHeading(sec.heading)) {
      basicImpression = sec.body;
    } else if (sectionMatchesScope(sec.heading, scopeKey)) {
      scopeNote = sec.body;
    }
  }
  return { basicImpression, scopeNote };
}

export function filterPersonMarkdownByScope(raw: string, scopeKey: string): string {
  const cleanScope = scopeKey.trim().toLowerCase();
  if (!SCOPE_KEY_RE.test(cleanScope)) return raw.trim();
  const { sections } = splitLevel2Sections(raw);
  const { meta } = parsePersonFrontmatter(raw);
  const kept = sections.filter(
    (s) => isBasicImpressionHeading(s.heading) || sectionMatchesScope(s.heading, cleanScope),
  );
  if (!kept.length) return '';
  const blocks: string[] = [];
  // Legacy unsectioned prose and unknown frontmatter remain available to trusted
  // readers. A scoped view only carries explicitly shared identity metadata.
  const sharedMetadata = [
    meta.name && `name: ${meta.name}`,
    meta.aliases.length && `aliases: ${meta.aliases.join(', ')}`,
    meta.relation && `relation: ${meta.relation}`,
    meta.userIds.length && `userIds: ${meta.userIds.join(', ')}`,
  ].filter(Boolean);
  if (sharedMetadata.length) blocks.push(`---\n${sharedMetadata.join('\n')}\n---`);
  for (const sec of kept) {
    blocks.push(sec.body ? `## ${sec.heading}\n\n${sec.body}` : `## ${sec.heading}`);
  }
  return blocks.join('\n\n').trim() + '\n';
}

function sanitizeFrontmatterName(raw: string | undefined, userId: string): string {
  const clean = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
  if (!clean || clean === userId || USER_ID_RE.test(clean) || /^---+$/.test(clean)) return '';
  return [...clean].slice(0, 40).join('');
}

export function splicePersonScopeSection(
  raw: string,
  userId: string,
  scopeKey: string,
  nextScopeNote: string | null | undefined,
  nextBasicImpression?: string | null,
  defaultName?: string,
): string {
  for (const body of [nextScopeNote, nextBasicImpression]) {
    if (body && /^##\s+/m.test(body)) throw new Error('人物小节正文不能另起其他场合或基本印象');
  }
  const cleanScope = scopeKey.trim().toLowerCase();
  if (!SCOPE_KEY_RE.test(cleanScope)) throw new Error(`人物小节仅支持 group:<id> 或 private:<id>：${scopeKey}`);
  const { meta, frontmatterBlock } = parsePersonFrontmatter(raw);
  const parsed = splitLevel2Sections(raw);
  let preamble = parsed.preamble || `# 人物笔记：${userId}`;
  const seedName = !meta.name ? sanitizeFrontmatterName(defaultName, userId) : '';
  if (seedName) {
    if (frontmatterBlock) {
      const nextFm = `---\nname: ${seedName}\n${frontmatterBlock.slice(4)}`;
      preamble = preamble.replace(frontmatterBlock, () => nextFm);
    } else {
      preamble = `---\nname: ${seedName}\n---\n${preamble}`;
    }
  }
  const sections = parsed.sections.map((s) => ({ ...s }));

  if (typeof nextBasicImpression === 'string') {
    const trimmed = nextBasicImpression.trim();
    const idx = sections.findIndex((s) => isBasicImpressionHeading(s.heading));
    if (trimmed) {
      if (idx >= 0) sections[idx].body = trimmed;
      else sections.unshift({ heading: '基本印象', body: trimmed });
    } else if (idx >= 0) {
      sections.splice(idx, 1);
    }
  }

  if (nextScopeNote !== undefined) {
    const trimmed = nextScopeNote === null ? '' : nextScopeNote.trim();
    const idx = sections.findIndex((s) => sectionMatchesScope(s.heading, cleanScope));
    if (trimmed) {
      if (idx >= 0) sections[idx].body = trimmed;
      else sections.push({ heading: cleanScope, body: trimmed });
    } else if (idx >= 0) {
      sections.splice(idx, 1);
    }
  }

  const blocks = [preamble];
  for (const sec of sections) {
    if (!sec.body) continue;
    blocks.push(`## ${sec.heading}\n\n${sec.body}`);
  }
  return blocks.join('\n\n').trim() + '\n';
}

function filterDiaryByScope(raw: string, scopeKey: string): string {
  const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  const matched = lines.filter((line) => {
    const match = /^\s*(?:[-*•]\s*)?(?:\d{4}-\d{2}-\d{2}\s*[:：]?\s*)?\[(self|(?:group|private):[1-9]\d{4,19})\](?:\s|[:：]|$)/i.exec(line);
    return match?.[1].toLowerCase() === scopeKey.toLowerCase();
  });
  return matched.join('\n');
}

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function escapeFtsTrigramToken(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function extractMatchingSnippets(content: string, tokens: readonly string[], maxSnippets = 4): string[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const lowerTokens = tokens.map((t) => t.toLowerCase());
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (lowerTokens.every((t) => lower.includes(t))) {
      out.push(line.length > 260 ? `${line.slice(0, 260)}…` : line);
      if (out.length >= maxSnippets) return out;
    }
  }
  if (lowerTokens.length > 1) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const lower = line.toLowerCase();
      if (lowerTokens.some((t) => lower.includes(t))) {
        out.push(line.length > 260 ? `${line.slice(0, 260)}…` : line);
        if (out.length >= maxSnippets) break;
      }
    }
  }
  return out;
}

export class MemoryStore {
  readonly rootDir: string;
  readonly memoryDir: string;
  private readonly db: DatabaseSync;
  private readonly getConfig: () => CompanionConfig;
  private readonly getSecrets: () => readonly string[];
  private readonly nowFn: () => number;

  constructor(options: MemoryStoreOptions) {
    this.rootDir = options.rootDir;
    this.memoryDir = path.join(options.rootDir, 'state', 'memory');
    this.getConfig = options.getConfig;
    this.getSecrets = options.getSecrets ?? (() => []);
    this.nowFn = options.now ?? (() => Date.now());
    fs.mkdirSync(path.join(this.memoryDir, 'scopes'), { recursive: true });
    fs.mkdirSync(path.join(this.memoryDir, 'people'), { recursive: true });
    fs.mkdirSync(path.join(this.memoryDir, 'diary'), { recursive: true });
    if (options.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS memory_docs (
        rel_path TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_key TEXT NOT NULL DEFAULT '',
        mtime_ms INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        line_count INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        rel_path UNINDEXED,
        content,
        tokenize = 'trigram'
      );
    `);
    this.syncIndex();
  }

  close(): void {
    this.db.close();
  }

  private assertEnabled(): void {
    if (!this.getConfig().memory.enabled) {
      throw new Error('长期记忆未启用；请在 WebUI「长期记忆」或 config.json 开启 memory.enabled');
    }
  }

  private assertNoSecrets(text: string): void {
    const check = checkKnownSecretLeak(text, this.getSecrets());
    if (!check.ok) throw new Error(check.reason);
  }

  private resolveAbs(relPath: string): string {
    return path.join(this.memoryDir, ...relPath.split('/'));
  }

  private scanDiskFiles(): Array<{ info: ParsedDocPath; absPath: string; mtimeMs: number; bytes: number }> {
    const found: Array<{ info: ParsedDocPath; absPath: string; mtimeMs: number; bytes: number }> = [];
    const inspect = (rel: string) => {
      const abs = this.resolveAbs(rel);
      try {
        const st = fs.statSync(abs);
        if (!st.isFile()) return;
        const info = parseMemoryRelPath(rel);
        found.push({ info, absPath: abs, mtimeMs: Math.round(st.mtimeMs), bytes: st.size });
      } catch {}
    };
    inspect('self.md');
    for (const sub of ['scopes', 'people', 'diary']) {
      const dir = path.join(this.memoryDir, sub);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        inspect(`${sub}/${ent.name}`);
      }
    }
    return found;
  }

  syncIndex(forceRebuild = false): { docCount: number; updated: number; removed: number } {
    const disk = this.scanDiskFiles();
    const existing = new Map<string, { mtimeMs: number; bytes: number }>();
    if (forceRebuild) {
      this.db.exec('DELETE FROM memory_docs; DELETE FROM memory_fts;');
    } else {
      const rows = this.db.prepare('SELECT rel_path, mtime_ms, bytes FROM memory_docs').all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        existing.set(String(r.rel_path), { mtimeMs: Number(r.mtime_ms), bytes: Number(r.bytes) });
      }
    }
    const diskSet = new Set<string>();
    let updated = 0;
    let removed = 0;
    const upsertDoc = this.db.prepare(
      `INSERT INTO memory_docs (rel_path, kind, scope_key, mtime_ms, bytes, line_count, content)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(rel_path) DO UPDATE SET
         kind = excluded.kind,
         scope_key = excluded.scope_key,
         mtime_ms = excluded.mtime_ms,
         bytes = excluded.bytes,
         line_count = excluded.line_count,
         content = excluded.content`,
    );
    const delFts = this.db.prepare('DELETE FROM memory_fts WHERE rel_path = ?');
    const insFts = this.db.prepare('INSERT INTO memory_fts (rel_path, content) VALUES (?, ?)');
    for (const item of disk) {
      diskSet.add(item.info.relPath);
      const prev = existing.get(item.info.relPath);
      if (prev && prev.mtimeMs === item.mtimeMs && prev.bytes === item.bytes) continue;
      let content = '';
      try {
        content = fs.readFileSync(item.absPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      } catch {
        continue;
      }
      const lineCount = content.trim() ? content.trimEnd().split('\n').length : 0;
      upsertDoc.run(item.info.relPath, item.info.kind, item.info.scopeKey, item.mtimeMs, item.bytes, lineCount, content);
      delFts.run(item.info.relPath);
      insFts.run(item.info.relPath, content);
      updated += 1;
    }
    if (!forceRebuild) {
      const delDoc = this.db.prepare('DELETE FROM memory_docs WHERE rel_path = ?');
      for (const rel of existing.keys()) {
        if (diskSet.has(rel)) continue;
        delDoc.run(rel);
        delFts.run(rel);
        removed += 1;
      }
    }
    return { docCount: disk.length, updated, removed };
  }

  getStatus(): MemoryStatusSnapshot {
    this.syncIndex();
    const row = this.db
      .prepare('SELECT COUNT(*) AS c, COALESCE(SUM(bytes), 0) AS b FROM memory_docs')
      .get() as Record<string, unknown>;
    return {
      enabled: this.getConfig().memory.enabled,
      memoryDir: this.memoryDir,
      docCount: Number(row.c ?? 0),
      totalBytes: Number(row.b ?? 0),
    };
  }

  getScopeMeta(scopeKey: string): { exists: boolean; bytes: number; relPath: string } {
    const clean = String(scopeKey ?? '').trim().toLowerCase();
    if (!SCOPE_KEY_RE.test(clean)) return { exists: false, bytes: 0, relPath: '' };
    const info = parseMemoryTarget(clean);
    const abs = this.resolveAbs(info.relPath);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size <= 0) return { exists: false, bytes: 0, relPath: info.relPath };
      const text = fs.readFileSync(abs, 'utf8').trim();
      const nonHeading = text
        .split(/\r?\n/)
        .some((l) => l.trim() && !l.trim().startsWith('#'));
      return { exists: nonHeading, bytes: nonHeading ? st.size : 0, relPath: info.relPath };
    } catch {
      return { exists: false, bytes: 0, relPath: info.relPath };
    }
  }

  /**
   * Build a compact, scope-safe acquaintance lookup dictionary for speakers and alias mentions in `qq_get_conversation_history`.
   * Reads strictly from saved `state/memory/people/<userId>.md` files (never stores strangers or dumps raw note bodies).
   */
  resolvePeopleForMessages(params: {
    scopeKey: string;
    messages: ReadonlyArray<{ userId?: string; text?: string; isSelf?: boolean }>;
    selfUserId?: string;
  }): Record<string, CompactMemoryPerson> {
    if (!this.getConfig().memory.enabled) return {};
    const scope = String(params.scopeKey ?? '').trim().toLowerCase();
    if (!SCOPE_KEY_RE.test(scope)) return {};
    const selfId = String(params.selfUserId ?? '').trim();

    const speakerIds = new Set<string>();
    const combinedTexts: string[] = [];
    for (const m of params.messages) {
      const uid = String(m.userId ?? '').trim();
      if (uid && !m.isSelf && uid !== selfId) speakerIds.add(uid);
      if (typeof m.text === 'string' && m.text.trim()) combinedTexts.push(foldAlias(m.text));
    }
    if (!speakerIds.size && !combinedTexts.length) return {};
    const haystack = combinedTexts.join('\n');

    this.syncIndex();
    const rows = this.db
      .prepare("SELECT rel_path, content FROM memory_docs WHERE kind = 'person' ORDER BY rel_path ASC")
      .all() as Array<Record<string, unknown>>;
    const out: Record<string, CompactMemoryPerson> = {};
    for (const r of rows) {
      const rel = String(r.rel_path);
      const pm = REL_PERSON_RE.exec(rel);
      if (!pm) continue;
      const primaryUid = pm[1];
      const raw = String(r.content ?? '');
      const { meta } = parsePersonFrontmatter(raw);
      const allIds = [primaryUid, ...meta.userIds.filter((id) => id !== primaryUid)];
      const matchedSpeakerIds = allIds.filter((id) => speakerIds.has(id));
      const parts = extractPersonScopeParts(raw, scope);
      const hasNote = Boolean(parts.basicImpression || parts.scopeNote);
      const hasHeader = Boolean(meta.name || meta.aliases.length || meta.relation);

      let mentionedByAlias = false;
      if (!matchedSpeakerIds.length && hasNote && haystack) {
        const terms = [meta.name, ...meta.aliases].filter(Boolean);
        for (const term of terms) {
          const folded = foldAlias(term);
          if ([...folded].length < 2 || GENERIC_ALIAS_STOPWORDS.has(folded)) continue;
          if (haystack.includes(folded)) {
            mentionedByAlias = true;
            break;
          }
        }
      }

      if (!matchedSpeakerIds.length && !mentionedByAlias) continue;
      if (!hasNote && !hasHeader) continue;

      const emitKeys = matchedSpeakerIds.length ? matchedSpeakerIds : [primaryUid];
      for (const uid of emitKeys) {
        const linked = allIds.filter((id) => id !== uid);
        out[uid] = {
          target: `person:${primaryUid}`,
          ...(meta.name ? { name: meta.name } : {}),
          ...(meta.aliases.length ? { aliases: meta.aliases } : {}),
          ...(meta.relation ? { relation: meta.relation } : {}),
          ...(linked.length ? { linkedUserIds: linked } : {}),
          ...(hasNote ? { hasNote: true } : {}),
          ...(parts.basicImpression ? { basicImpression: parts.basicImpression.slice(0, 160) } : {}),
          ...(parts.scopeNote ? { scopeNote: parts.scopeNote.slice(-200) } : {}),
          ...(mentionedByAlias ? { mentionedByAlias: true } : {}),
        };
      }
    }
    return out;
  }

  listIndex(options: { scope?: string; bypassEnabled?: boolean } = {}): MemoryDocMeta[] {
    if (!options.bypassEnabled) this.assertEnabled();
    const scope = normalizeScopeFilter(options.scope);
    this.syncIndex();
    const rows = this.db
      .prepare('SELECT rel_path, kind, scope_key, mtime_ms, bytes, line_count, content FROM memory_docs ORDER BY kind ASC, rel_path ASC')
      .all() as Array<Record<string, unknown>>;
    const out: MemoryDocMeta[] = [];
    for (const r of rows) {
      const rel = String(r.rel_path);
      const info = parseMemoryRelPath(rel);
      const content = String(r.content ?? '');
      let visible = content;
      if (scope) {
        if (scope === 'self') {
          if (info.kind === 'scope' || info.kind === 'person') continue;
          if (info.kind === 'diary') visible = filterDiaryByScope(content, 'self');
        } else {
          if (info.kind === 'self') continue;
          if (info.kind === 'scope' && info.scopeKey !== scope) continue;
          if (info.kind === 'person') visible = filterPersonMarkdownByScope(content, scope);
          if (info.kind === 'diary') visible = filterDiaryByScope(content, scope);
        }
        if (!visible.trim()) continue;
      }
      const title = info.kind === 'person' ? parsePersonFrontmatter(content).meta.name : '';
      out.push({
        relPath: info.relPath,
        target: info.target,
        kind: info.kind,
        scopeKey: info.scopeKey,
        ...(title ? { title } : {}),
        bytes: scope ? Buffer.byteLength(visible, 'utf8') : Number(r.bytes ?? 0),
        softLimitBytes: info.softLimitBytes,
        lineCount: scope ? visible.trimEnd().split('\n').length : Number(r.line_count ?? 0),
        updatedAt: Number(r.mtime_ms ?? 0),
      });
    }
    const order: Record<MemoryDocKind, number> = { self: 0, scope: 1, person: 2, diary: 3 };
    out.sort((a, b) => order[a.kind] - order[b.kind] || (a.kind === 'diary' ? b.relPath.localeCompare(a.relPath) : a.relPath.localeCompare(b.relPath)));
    return out;
  }

  readRawRel(relPath: string): string {
    const info = parseMemoryRelPath(relPath);
    try {
      return fs.readFileSync(this.resolveAbs(info.relPath), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    } catch {
      return '';
    }
  }

  readTarget(params: { target: string; scope?: string; bypassEnabled?: boolean }): MemoryReadResult {
    if (!params.bypassEnabled) this.assertEnabled();
    const info = parseMemoryTarget(params.target);
    const scope = normalizeScopeFilter(params.scope);
    const abs = this.resolveAbs(info.relPath);
    if (!fs.existsSync(abs)) {
      return {
        found: false,
        relPath: info.relPath,
        target: info.target,
        kind: info.kind,
        scopeKey: info.scopeKey,
        scopedFilter: scope,
        bytes: 0,
        softLimitBytes: info.softLimitBytes,
        updatedAt: 0,
        content: '',
      };
    }
    const st = fs.statSync(abs);
    const raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    let content = raw;
    if (scope && info.kind === 'scope' && info.scopeKey !== scope) {
      throw new Error(`目标 ${info.target} 与指定作用域 ${scope} 不一致`);
    }
    if (scope && SCOPE_KEY_RE.test(scope) && info.kind === 'person') {
      content = filterPersonMarkdownByScope(raw, scope);
    } else if (scope && info.kind === 'diary') {
      content = filterDiaryByScope(raw, scope);
    }
    return {
      found: Boolean(content.trim()) || !scope,
      relPath: info.relPath,
      target: info.target,
      kind: info.kind,
      scopeKey: info.scopeKey,
      scopedFilter: scope,
      bytes: Buffer.byteLength(content, 'utf8'),
      softLimitBytes: info.softLimitBytes,
      updatedAt: Math.round(st.mtimeMs),
      content,
    };
  }

  search(params: { query: string; scope?: string; kind?: string; limit?: number; bypassEnabled?: boolean }): {
    query: string;
    scope: string;
    hits: MemorySearchHit[];
  } {
    if (!params.bypassEnabled) this.assertEnabled();
    const query = String(params.query ?? '').trim().slice(0, 400);
    if (!query) throw new Error('检索关键词 query 不能为空');
    const scope = normalizeScopeFilter(params.scope);
    const kindRaw = String(params.kind ?? '').trim().toLowerCase();
    const kind = (['self', 'scope', 'person', 'diary'] as const).includes(kindRaw as MemoryDocKind)
      ? (kindRaw as MemoryDocKind)
      : '';
    const limit = Math.min(30, Math.max(1, Math.round(Number(params.limit) || 10)));
    const tokens = [...new Set(query.split(/\s+/).map((t) => t.trim()).filter(Boolean))].slice(0, 8);
    if (!tokens.length) throw new Error('检索关键词 query 不能为空');

    this.syncIndex();
    const longTokens = tokens.filter((t) => [...t].length >= 3);
    let candidateRows: Array<Record<string, unknown>> = [];
    if (longTokens.length > 0) {
      const matchExpr = longTokens.map(escapeFtsTrigramToken).join(' ');
      const kindSql = kind ? 'AND d.kind = ?' : '';
      const args: Array<string | number> = [matchExpr, ...(kind ? [kind] : [])];
      try {
        candidateRows = this.db
          .prepare(
            `SELECT d.rel_path, d.kind, d.scope_key, d.mtime_ms, d.content
             FROM memory_fts f
             JOIN memory_docs d ON d.rel_path = f.rel_path
             WHERE memory_fts MATCH ? ${kindSql}
             ORDER BY bm25(memory_fts) ASC, d.mtime_ms DESC
             LIMIT 80`,
          )
          .all(...args) as Array<Record<string, unknown>>;
      } catch {
        candidateRows = [];
      }
    }
    if (!candidateRows.length) {
      const clauses = tokens.map(() => "LOWER(content) LIKE ? ESCAPE '\\'");
      const args: Array<string | number> = tokens.map((t) => `%${escapeLike(t.toLowerCase())}%`);
      if (kind) {
        clauses.push('kind = ?');
        args.push(kind);
      }
      candidateRows = this.db
        .prepare(
          `SELECT rel_path, kind, scope_key, mtime_ms, content
           FROM memory_docs
           WHERE ${clauses.join(' AND ')}
           ORDER BY mtime_ms DESC
           LIMIT 80`,
        )
        .all(...args) as Array<Record<string, unknown>>;
    }
    if (!candidateRows.length && tokens.length > 1) {
      const clauses = tokens.map(() => "LOWER(content) LIKE ? ESCAPE '\\'");
      const args: Array<string | number> = tokens.map((t) => `%${escapeLike(t.toLowerCase())}%`);
      const kindSql = kind ? 'AND kind = ?' : '';
      if (kind) args.push(kind);
      candidateRows = this.db
        .prepare(
          `SELECT rel_path, kind, scope_key, mtime_ms, content
           FROM memory_docs
           WHERE (${clauses.join(' OR ')}) ${kindSql}
           ORDER BY mtime_ms DESC
           LIMIT 80`,
        )
        .all(...args) as Array<Record<string, unknown>>;
    }

    const hits: MemorySearchHit[] = [];
    for (const r of candidateRows) {
      const info = parseMemoryRelPath(String(r.rel_path));
      let visible = String(r.content ?? '');
      if (scope) {
        if (scope === 'self') {
          if (info.kind === 'scope' || info.kind === 'person') continue;
          if (info.kind === 'diary') visible = filterDiaryByScope(visible, 'self');
        } else {
          if (info.kind === 'self') continue;
          if (info.kind === 'scope' && info.scopeKey !== scope) continue;
          if (info.kind === 'person') visible = filterPersonMarkdownByScope(visible, scope);
          if (info.kind === 'diary') visible = filterDiaryByScope(visible, scope);
        }
      }
      if (!visible.trim()) continue;
      const snippets = extractMatchingSnippets(visible, tokens, 4);
      if (!snippets.length) continue;
      hits.push({
        relPath: info.relPath,
        target: info.target,
        kind: info.kind,
        scopeKey: info.scopeKey,
        snippets,
        updatedAt: Number(r.mtime_ms ?? 0),
      });
      if (hits.length >= limit) break;
    }
    return { query, scope, hits };
  }

  writeDoc(
    relOrTarget: string,
    content: string,
    options: { bypassEnabled?: boolean; maxBytes?: number } = {},
  ): MemoryDocMeta {
    if (!options.bypassEnabled) this.assertEnabled();
    const info = relOrTarget.includes('/') || relOrTarget.endsWith('.md')
      ? parseMemoryRelPath(relOrTarget)
      : parseMemoryTarget(relOrTarget);
    const normalized = String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trimEnd() + '\n';
    const bytes = Buffer.byteLength(normalized, 'utf8');
    const ceiling = options.maxBytes ?? info.hardLimitBytes;
    if (bytes > ceiling) {
      throw new Error(`文档 ${info.relPath} 超出体积上限（${bytes} B > ${ceiling} B），请精简或归档旧事到月度记录`);
    }
    this.assertNoSecrets(normalized);
    atomicWriteText(this.resolveAbs(info.relPath), normalized);
    this.syncIndex();
    const st = fs.statSync(this.resolveAbs(info.relPath));
    return {
      relPath: info.relPath,
      target: info.target,
      kind: info.kind,
      scopeKey: info.scopeKey,
      bytes: st.size,
      softLimitBytes: info.softLimitBytes,
      lineCount: normalized.trim() ? normalized.trimEnd().split('\n').length : 0,
      updatedAt: Math.round(st.mtimeMs),
    };
  }

  appendNote(params: {
    target: string;
    text: string;
    scope?: string;
    dateKey?: string;
    bypassEnabled?: boolean;
  }): MemoryDocMeta {
    if (!params.bypassEnabled) this.assertEnabled();
    const info = parseMemoryTarget(params.target);
    const cleanText = String(params.text ?? '').replace(/\r\n/g, '\n').replace(/\n+/g, ' ').trim();
    if (!cleanText) throw new Error('笔记内容 text 不能为空');
    if ([...cleanText].length > MAX_NOTE_CHARS) {
      throw new Error(`单条笔记不能超过 ${MAX_NOTE_CHARS} 字`);
    }
    this.assertNoSecrets(cleanText);
    const dateKey = params.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(params.dateKey)
      ? params.dateKey
      : formatLocalDate(this.nowFn());
    const scope = normalizeScopeFilter(params.scope);
    const existing = this.readRawRel(info.relPath);
    const bullet = info.kind === 'diary' && scope
      ? `- ${dateKey} [${scope}]: ${cleanText}`
      : `- ${dateKey}: ${cleanText}`;

    let next: string;
    if (info.kind === 'person' && scope && SCOPE_KEY_RE.test(scope)) {
      const uid = info.target.slice('person:'.length);
      const prev = extractPersonScopeParts(existing, scope).scopeNote;
      const merged = prev ? `${prev}\n${bullet}` : bullet;
      next = splicePersonScopeSection(existing, uid, scope, merged);
    } else if (existing.trim()) {
      next = `${existing.trimEnd()}\n${bullet}\n`;
    } else {
      next = `${info.defaultHeading}\n\n${bullet}\n`;
    }
    return this.writeDoc(info.relPath, next, { bypassEnabled: true });
  }

  appendDiaryLines(lines: readonly string[], defaultScope: string, nowMs = this.nowFn()): string[] {
    const sourceScope = normalizeScopeFilter(defaultScope);
    if (!sourceScope) throw new Error('月记归档需要明确来源场合');
    const grouped = new Map<string, string[]>();
    const fallbackDate = formatLocalDate(nowMs);
    for (const raw of lines) {
      const clean = String(raw ?? '').replace(/^[-*•]\s*/, '').replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      this.assertNoSecrets(clean);
      const dm = /^(\d{4}-\d{2}-\d{2})\b[\s:：-]*(.*)$/.exec(clean);
      const dateStr = dm ? dm[1] : fallbackDate;
      const rest = (dm ? dm[2] : clean).trim()
        .replace(/^\[(?:self|group:[1-9]\d{4,19}|private:[1-9]\d{4,19})\]\s*[:：]?\s*/i, '');
      if (!rest) continue;
      const month = dateStr.slice(0, 7);
      const formatted = `- ${dateStr} [${sourceScope}]: ${rest}`;
      const list = grouped.get(month) ?? [];
      if (!list.includes(formatted)) list.push(formatted);
      grouped.set(month, list);
    }
    const touched: string[] = [];
    for (const [month, items] of grouped) {
      const rel = `diary/${month}.md`;
      const existing = this.readRawRel(rel);
      const fresh = items.filter((line) => !existing.includes(line));
      if (!fresh.length) continue;
      const next = existing.trim()
        ? `${existing.trimEnd()}\n${fresh.join('\n')}\n`
        : `# 月度记录：${month}\n\n${fresh.join('\n')}\n`;
      this.writeDoc(rel, next, { bypassEnabled: true });
      touched.push(rel);
    }
    return touched;
  }

  deleteDoc(relOrTarget: string): boolean {
    const info = relOrTarget.includes('/') || relOrTarget.endsWith('.md')
      ? parseMemoryRelPath(relOrTarget)
      : parseMemoryTarget(relOrTarget);
    const abs = this.resolveAbs(info.relPath);
    if (!fs.existsSync(abs)) return false;
    fs.unlinkSync(abs);
    this.syncIndex();
    return true;
  }

  /** Disk-only pre-overwrite snapshot under `state/memory-backups/<YYYYMMDD-HHmmss>/` (never exposed in WebUI). */
  backupDocs(relPaths: readonly string[], nowMs = Date.now()): string {
    const unique = [...new Set(relPaths.map((r) => parseMemoryRelPath(r).relPath))];
    const existing = unique.filter((rel) => fs.existsSync(this.resolveAbs(rel)));
    if (!existing.length) return '';
    const backupDir = allocateUniqueBackupDir(
      path.join(this.rootDir, 'state', 'memory-backups'),
      formatBackupTimestamp(nowMs),
    );
    for (const rel of existing) {
      const dst = path.join(backupDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(this.resolveAbs(rel), dst);
    }
    return backupDir;
  }
}
