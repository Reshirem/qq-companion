import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface GrokConfig {
  cli: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  readOnlyGuard: boolean;
  compactPrompt: string;
}

export interface CompanionConfig {
  port: number;
  consoleToken: string;
  rolesDir: string;
  activeRole: string;
  grok: GrokConfig;
  eval: { enabled: boolean };
}

export interface RuntimeState {
  sessionId: string;
  updatedAt: string;
}

export interface RoleCardInfo {
  name: string;
  fileName: string;
  bytes: number;
}

export const CORE_PROMPT_MAX_BYTES = 5 * 1024;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const VALID_EFFORTS = new Set<ReasoningEffort>(['low', 'medium', 'high', 'xhigh']);

const DEFAULT_CONFIG: CompanionConfig = {
  port: 3200,
  consoleToken: '',
  rolesDir: '../qq-bridge/roles',
  activeRole: '',
  grok: {
    cli: 'grok',
    model: 'grok-4.7',
    reasoningEffort: 'low',
    readOnlyGuard: true,
    compactPrompt:
      '请用轻松自然的生活与聊天回忆视角总结近期对话、人物互动和未完话题，保留关键事实与气氛，不要写成软件工程任务报告。',
  },
  eval: { enabled: true },
};

export function atomicWriteJson(filePath: string, value: unknown): void {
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

function readJsonFile(filePath: string): Record<string, unknown> | null {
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

export function normalizeEffort(value: unknown, fallback: ReasoningEffort = 'low'): ReasoningEffort {
  const s = String(value ?? '').trim().toLowerCase() as ReasoningEffort;
  return VALID_EFFORTS.has(s) ? s : fallback;
}

export function loadConfig(rootDir: string): CompanionConfig {
  const raw = readJsonFile(path.join(rootDir, 'config.json')) ?? {};
  const rawGrok = (raw.grok && typeof raw.grok === 'object' ? raw.grok : {}) as Record<string, unknown>;
  const rawEval = (raw.eval && typeof raw.eval === 'object' ? raw.eval : {}) as Record<string, unknown>;
  const port = Number(raw.port);
  return {
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_CONFIG.port,
    consoleToken: typeof raw.consoleToken === 'string' ? raw.consoleToken.trim() : '',
    rolesDir: typeof raw.rolesDir === 'string' && raw.rolesDir.trim()
      ? raw.rolesDir.trim()
      : DEFAULT_CONFIG.rolesDir,
    activeRole: typeof raw.activeRole === 'string' ? raw.activeRole.trim() : '',
    grok: {
      cli: typeof rawGrok.cli === 'string' && rawGrok.cli.trim() ? rawGrok.cli.trim() : DEFAULT_CONFIG.grok.cli,
      model: typeof rawGrok.model === 'string' && rawGrok.model.trim()
        ? rawGrok.model.trim()
        : DEFAULT_CONFIG.grok.model,
      reasoningEffort: normalizeEffort(rawGrok.reasoningEffort, DEFAULT_CONFIG.grok.reasoningEffort),
      readOnlyGuard: rawGrok.readOnlyGuard !== false,
      compactPrompt: typeof rawGrok.compactPrompt === 'string' && rawGrok.compactPrompt.trim()
        ? rawGrok.compactPrompt.trim()
        : DEFAULT_CONFIG.grok.compactPrompt,
    },
    eval: {
      enabled: rawEval.enabled !== false,
    },
  };
}

export function saveConfig(rootDir: string, cfg: CompanionConfig): void {
  atomicWriteJson(path.join(rootDir, 'config.json'), cfg);
}

export function ensureConsoleToken(rootDir: string, cfg: CompanionConfig): string {
  if (TOKEN_RE.test(cfg.consoleToken)) return cfg.consoleToken;
  const tokenPath = path.join(rootDir, 'state', 'console-token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (TOKEN_RE.test(existing)) return existing;
  } catch {}
  const generated = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, generated + '\n', { encoding: 'utf8', mode: 0o600 });
  return generated;
}

export function loadRuntimeState(rootDir: string): RuntimeState {
  const raw = readJsonFile(path.join(rootDir, 'state', 'runtime.json'));
  return {
    sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId.trim() : '',
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

export function saveRuntimeState(rootDir: string, state: RuntimeState): void {
  atomicWriteJson(path.join(rootDir, 'state', 'runtime.json'), {
    sessionId: state.sessionId,
    updatedAt: state.updatedAt || new Date().toISOString(),
  });
}

export function resolveRolesDir(rootDir: string, cfg: CompanionConfig): string {
  const primary = path.resolve(rootDir, cfg.rolesDir);
  if (fs.existsSync(primary)) return primary;
  const local = path.join(rootDir, 'roles');
  if (fs.existsSync(local)) return local;
  return primary;
}

export function listRoleCards(rootDir: string, cfg: CompanionConfig): RoleCardInfo[] {
  const dir = resolveRolesDir(rootDir, cfg);
  if (!fs.existsSync(dir)) return [];
  const items: RoleCardInfo[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    if (entry.name.toLowerCase() === 'readme.md') continue;
    const abs = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(abs);
      items.push({
        name: entry.name.slice(0, -3),
        fileName: entry.name,
        bytes: stat.size,
      });
    } catch {}
  }
  return items.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function readRoleCard(rootDir: string, cfg: CompanionConfig, roleName: string): string {
  const clean = roleName.trim();
  if (!clean || /[\\/]|\.\./.test(clean)) return '';
  const dir = resolveRolesDir(rootDir, cfg);
  const abs = path.join(dir, `${clean}.md`);
  try {
    let raw = fs.readFileSync(abs, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return raw.trim();
  } catch {
    return '';
  }
}

export function buildSystemPrompt(rootDir: string, cfg: CompanionConfig): {
  prompt: string;
  coreBytes: number;
  roleBytes: number;
  roleName: string;
  coreOverBudget: boolean;
} {
  let core = '';
  try {
    core = fs.readFileSync(path.join(rootDir, 'prompts', 'core.md'), 'utf8').trim();
  } catch {
    core = '你是下方角色卡所描述的角色，不是编程助手或客服界面。';
  }
  const coreBytes = Buffer.byteLength(core, 'utf8');
  const roleName = cfg.activeRole.trim();
  const roleContent = roleName ? readRoleCard(rootDir, cfg, roleName) : '';
  const roleBytes = Buffer.byteLength(roleContent, 'utf8');
  const prompt = roleContent
    ? `${core}\n\n---\n\n【当前角色卡：${roleName}】\n\n${roleContent}`
    : core;
  return {
    prompt,
    coreBytes,
    roleBytes,
    roleName: roleContent ? roleName : '',
    coreOverBudget: coreBytes > CORE_PROMPT_MAX_BYTES,
  };
}
