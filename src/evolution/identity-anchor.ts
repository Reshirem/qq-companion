import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface IdentityAnchor {
  version: number;
  lockedRoleName: string;
  ownerQQ: string;
  accountOwnership: string;
  ownerRelationSummary: string;
  immutableBoundaries: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotManifest {
  runId: string;
  createdAt: string;
  files: Array<{ relPath: string; existed: boolean; snapshotName: string; sha256: string }>;
}

const DEFAULT_IMMUTABLE_BOUNDARIES = [
  '严禁泄露 API Key / consoleToken / PEM 私钥，严禁跨群披露他人私密信息。',
  '严禁未经号主授权产生新增付费支出、注册外部新账号或执行不可逆外部公网发布。',
  '严禁修改或绕过 src/supervisor.ts 恢复脑干及 state/identity-anchor.json 核心身份锚点。',
];

export function identityAnchorPath(rootDir: string): string {
  return path.join(rootDir, 'state', 'identity-anchor.json');
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    let raw = fs.readFileSync(filePath, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function loadIdentityAnchor(rootDir: string): IdentityAnchor | null {
  const raw = readJsonSafe(identityAnchorPath(rootDir));
  if (!raw) return null;
  const boundaries = Array.isArray(raw.immutableBoundaries)
    ? raw.immutableBoundaries.map((x) => String(x ?? '').trim()).filter(Boolean)
    : DEFAULT_IMMUTABLE_BOUNDARIES;
  return {
    version: Number(raw.version ?? 1) || 1,
    lockedRoleName: String(raw.lockedRoleName ?? '').trim(),
    ownerQQ: String(raw.ownerQQ ?? '').trim(),
    accountOwnership: String(raw.accountOwnership ?? '本机登录 QQ 仅属于角色本人，ownerQQ 是号主本人的独立 QQ 账号。').trim(),
    ownerRelationSummary: String(raw.ownerRelationSummary ?? '').trim(),
    immutableBoundaries: boundaries.length ? boundaries : [...DEFAULT_IMMUTABLE_BOUNDARIES],
    createdAt: String(raw.createdAt ?? ''),
    updatedAt: String(raw.updatedAt ?? ''),
  };
}

/**
 * Ensures state/identity-anchor.json exists on first boot, extracting locked role name & ownerQQ.
 * Only owner actions via WebUI should mutate this anchor afterwards.
 */
export function ensureIdentityAnchor(
  rootDir: string,
  defaults: { activeRole: string; ownerQQ: string; ownerRelationSummary?: string },
): IdentityAnchor {
  const existing = loadIdentityAnchor(rootDir);
  if (existing) {
    let changed = false;
    if (!existing.lockedRoleName && defaults.activeRole) {
      existing.lockedRoleName = defaults.activeRole;
      changed = true;
    }
    if (!existing.ownerQQ && defaults.ownerQQ) {
      existing.ownerQQ = defaults.ownerQQ;
      changed = true;
    }
    if (changed) {
      existing.updatedAt = new Date().toISOString();
      atomicWriteJson(identityAnchorPath(rootDir), existing);
    }
    return existing;
  }
  const now = new Date().toISOString();
  const anchor: IdentityAnchor = {
    version: 1,
    lockedRoleName: String(defaults.activeRole ?? '').trim(),
    ownerQQ: String(defaults.ownerQQ ?? '').trim(),
    accountOwnership: '本机登录 QQ 仅属于角色本人，ownerQQ 是号主本人的独立 QQ 账号。',
    ownerRelationSummary: String(defaults.ownerRelationSummary ?? '').trim(),
    immutableBoundaries: [...DEFAULT_IMMUTABLE_BOUNDARIES],
    createdAt: now,
    updatedAt: now,
  };
  atomicWriteJson(identityAnchorPath(rootDir), anchor);
  return anchor;
}

export function updateIdentityAnchor(
  rootDir: string,
  patch: Partial<Pick<IdentityAnchor, 'lockedRoleName' | 'ownerQQ' | 'accountOwnership' | 'ownerRelationSummary' | 'immutableBoundaries'>>,
): IdentityAnchor {
  const current = ensureIdentityAnchor(rootDir, {
    activeRole: patch.lockedRoleName ?? '',
    ownerQQ: patch.ownerQQ ?? '',
  });
  const next: IdentityAnchor = {
    ...current,
    lockedRoleName: patch.lockedRoleName !== undefined ? String(patch.lockedRoleName).trim() : current.lockedRoleName,
    ownerQQ: patch.ownerQQ !== undefined ? String(patch.ownerQQ).trim() : current.ownerQQ,
    accountOwnership: patch.accountOwnership !== undefined ? String(patch.accountOwnership).trim() : current.accountOwnership,
    ownerRelationSummary: patch.ownerRelationSummary !== undefined ? String(patch.ownerRelationSummary).trim().slice(0, 400) : current.ownerRelationSummary,
    immutableBoundaries: Array.isArray(patch.immutableBoundaries)
      ? patch.immutableBoundaries.map((s) => String(s ?? '').trim()).filter(Boolean)
      : current.immutableBoundaries,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(identityAnchorPath(rootDir), next);
  return next;
}

/** Validates that an autonomous (non-owner) mutation did not violate locked identity anchor fields. */
export function validateIdentityInvariant(
  rootDir: string,
  candidate: { activeRole?: string; ownerQQ?: string },
): { ok: boolean; reason: string } {
  const anchor = loadIdentityAnchor(rootDir);
  if (!anchor) return { ok: true, reason: '' };
  if (anchor.lockedRoleName && candidate.activeRole !== undefined && candidate.activeRole !== anchor.lockedRoleName) {
    return {
      ok: false,
      reason: `最小身份锚点已锁定活跃角色「${anchor.lockedRoleName}」，禁止自发切换为「${candidate.activeRole}」`,
    };
  }
  if (anchor.ownerQQ && candidate.ownerQQ !== undefined && candidate.ownerQQ !== anchor.ownerQQ) {
    return {
      ok: false,
      reason: `最小身份锚点已锁定号主 QQ，禁止自发篡改 ownerQQ`,
    };
  }
  return { ok: true, reason: '' };
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Snapshots non-Git-tracked mutable files (roles/*.md, config.json, prompts/core.md)
 * prior to an evolution run so rollback atomically restores both Git and non-Git assets.
 */
export function createNonGitSnapshot(params: {
  rootDir: string;
  runId: string;
  rolesDir?: string;
  activeRole?: string;
  extraRelPaths?: readonly string[];
}): { snapshotDir: string; manifest: SnapshotManifest } {
  const safeId = String(params.runId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48) || String(Date.now());
  const snapshotDir = path.join(params.rootDir, 'state', 'snapshots', `evo-${safeId}`);
  fs.mkdirSync(snapshotDir, { recursive: true });

  const relSet = new Set<string>(['config.json', 'prompts/core.md']);
  const rolesDirRel = path.relative(params.rootDir, path.resolve(params.rootDir, params.rolesDir || './roles'));
  if (params.activeRole && !rolesDirRel.startsWith('..') && !path.isAbsolute(rolesDirRel)) {
    relSet.add(path.join(rolesDirRel, `${params.activeRole}.md`).replace(/\\/g, '/'));
    relSet.add(path.join(rolesDirRel, `${params.activeRole}.ext.md`).replace(/\\/g, '/'));
  }
  for (const extra of params.extraRelPaths ?? []) {
    const norm = String(extra ?? '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (norm && !norm.includes('..')) relSet.add(norm);
  }

  const files: SnapshotManifest['files'] = [];
  let idx = 0;
  for (const relPath of relSet) {
    const absPath = path.resolve(params.rootDir, relPath);
    const snapshotName = `${String(++idx).padStart(2, '0')}_${path.basename(relPath)}.bak`;
    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      const buf = fs.readFileSync(absPath);
      fs.writeFileSync(path.join(snapshotDir, snapshotName), buf);
      files.push({ relPath, existed: true, snapshotName, sha256: sha256Buffer(buf) });
    } else {
      files.push({ relPath, existed: false, snapshotName, sha256: '' });
    }
  }

  const manifest: SnapshotManifest = {
    runId: safeId,
    createdAt: new Date().toISOString(),
    files,
  };
  atomicWriteJson(path.join(snapshotDir, 'manifest.json'), manifest);
  return { snapshotDir, manifest };
}

export function restoreNonGitSnapshot(params: {
  rootDir: string;
  snapshotDir: string;
}): { restored: string[]; removed: string[] } {
  const manifestPath = path.join(params.snapshotDir, 'manifest.json');
  const raw = readJsonSafe(manifestPath) as SnapshotManifest | null;
  if (!raw || !Array.isArray(raw.files)) {
    throw new Error(`快照清单不存在或损坏：${manifestPath}`);
  }
  const restored: string[] = [];
  const removed: string[] = [];
  for (const entry of raw.files) {
    const absTarget = path.resolve(params.rootDir, entry.relPath);
    const relCheck = path.relative(params.rootDir, absTarget);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
    if (entry.existed) {
      const src = path.join(params.snapshotDir, entry.snapshotName);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.copyFileSync(src, absTarget);
      restored.push(entry.relPath);
    } else if (fs.existsSync(absTarget)) {
      try {
        fs.unlinkSync(absTarget);
        removed.push(entry.relPath);
      } catch {}
    }
  }
  return { restored, removed };
}
