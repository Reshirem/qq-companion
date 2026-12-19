import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TrustTier } from './brain.ts';

export interface TurnTrustState {
  noTools?: boolean;
  actor: string;
  trustTier: TrustTier;
  turnId: string;
  updatedAt: number;
}

export interface ToolTrustDecision {
  allowed: boolean;
  reason: string;
}

export const BLOCKED_SHELL_TOOLS = new Set([
  'run_terminal_command',
  'run_command',
  'bash',
  'pwsh',
  'powershell',
  'shell',
  'shell_pwsh',
  'execute_command',
  'monitor',
]);

export const BLOCKED_SCHEDULER_TOOLS = new Set([
  'scheduler_create',
  'scheduler_list',
  'scheduler_delete',
  'schedule',
]);

export const BLOCKED_EXTERNAL_AGENT_TOOLS = new Set([
  'run_workflow',
  'manage_task',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'swarm',
]);

export const WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'file_write',
  'search_replace',
  'edit_file',
  'file_edit',
  'create_file',
  'delete_file',
  'apply_patch',
  'multi_replace_file_content',
]);

export const ALWAYS_TRUSTED_MCP_TOOLS = new Set([
  'sys_verify',
  'sys_reload',
  'sys_deploy',
  'sys_rollback',
  'evo_begin_run',
  'evo_checkpoint',
  'evo_review',
]);

export function turnTrustStatePath(rootDir: string, slot = 'foreground'): string {
  const safeSlot = String(slot || 'foreground').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(rootDir, 'state', `turn-trust-${safeSlot}.json`);
}

export function writeTurnTrustState(
  rootDir: string,
  state: TurnTrustState,
  slot = 'foreground',
): void {
  const target = turnTrustStatePath(rootDir, slot);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state) + '\n', 'utf8');
    fs.renameSync(tmp, target);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    // Fallback direct write on Windows transient rename contention
    try { fs.writeFileSync(target, JSON.stringify(state) + '\n', 'utf8'); } catch {}
  }
}

export function readTurnTrustState(rootDir: string, slot = 'foreground'): TurnTrustState {
  try {
    const raw = fs.readFileSync(turnTrustStatePath(rootDir, slot), 'utf8');
    const parsed = JSON.parse(raw) as Partial<TurnTrustState>;
    return {
      ...(parsed.noTools ? { noTools: true } : {}),
      actor: String(parsed.actor ?? slot),
      trustTier: parsed.trustTier === 'external' ? 'external' : 'trusted',
      turnId: String(parsed.turnId ?? ''),
      updatedAt: Number(parsed.updatedAt ?? 0),
    };
  } catch {
    return { actor: slot, trustTier: 'trusted', turnId: '', updatedAt: 0 };
  }
}

function resolveRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  let realBase = cursor;
  try { realBase = fs.realpathSync(cursor); } catch {}
  return tail.length ? path.join(realBase, ...tail) : realBase;
}

function normalizeCmpPath(p: string): string {
  const resolved = resolveRealPath(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const MCP_PLUGIN_NAMESPACES = ['qq-companion', 'qq-companion-runtime'] as const;

function isProtectedPath(rootDir: string, rawPath: string, fallbackCwd?: string): boolean {
  if (!rawPath || typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const candidates = path.isAbsolute(trimmed)
    ? [trimmed]
    : [
        path.resolve(fallbackCwd || rootDir, trimmed),
        path.resolve(rootDir, trimmed),
      ];
  const protectedAbs = [
    path.join(rootDir, 'src', 'supervisor.ts'),
    path.join(rootDir, 'state', 'identity-anchor.json'),
  ].map((p) => normalizeCmpPath(p));
  return candidates.some((cand) => {
    const normCandidate = normalizeCmpPath(cand);
    return protectedAbs.includes(normCandidate);
  });
}

function isInsideDir(baseDir: string, rawPath: string, fallbackCwd: string): boolean {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes(' [truncated]')) return false;
  const candidate = path.isAbsolute(rawPath.trim())
    ? rawPath.trim()
    : path.resolve(fallbackCwd, rawPath.trim());
  const normRoot = normalizeCmpPath(baseDir);
  const normTarget = normalizeCmpPath(candidate);
  const rel = path.relative(normRoot, normTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function extractFilePathArg(toolInput: Record<string, unknown>): string {
  return String(
    toolInput.file_path ??
    toolInput.path ??
    toolInput.target_file ??
    toolInput.filePath ??
    toolInput.targetFile ??
    toolInput.Path ??
    toolInput.filename ??
    '',
  ).trim();
}

function stripMcpToolPrefix(rawName: string): string {
  const low = String(rawName ?? '').trim().toLowerCase();
  // Support mcp__server__tool, server__tool, server:tool, or server/tool naming conventions
  const parts = low.split(/__|[:/]/);
  return parts[parts.length - 1] || low;
}

function matchesTrustedServerName(serverName: string, prefix: string): boolean {
  const s = String(serverName ?? '').trim().toLowerCase();
  const p = String(prefix ?? '').trim().toLowerCase();
  if (!s || !p) return false;
  if (s === p) return true;
  return MCP_PLUGIN_NAMESPACES.some((ns) => s === `${ns}_${p}` || s === `${ns}-${p}` || s === `${ns}__${p}`);
}

function matchesTrustedToolPrefix(rawTool: string, prefix: string): boolean {
  const t = String(rawTool ?? '').trim().toLowerCase();
  const p = String(prefix ?? '').trim().toLowerCase();
  if (!t || !p) return false;
  const candidates = [p, ...MCP_PLUGIN_NAMESPACES.flatMap((ns) => [`${ns}_${p}`, `${ns}-${p}`, `${ns}__${p}`])];
  return candidates.some(
    (c) =>
      t.startsWith(`mcp__${c}__`) ||
      t.startsWith(`${c}__`) ||
      t.startsWith(`${c}:`) ||
      t.startsWith(`${c}/`),
  );
}

export function evaluateToolTrust(params: {
  rootDir: string;
  workspaceDir: string;
  cwd?: string;
  trustTier: TrustTier;
  toolName: string;
  toolInput?: Record<string, unknown>;
  extraTrustedToolNames?: ReadonlySet<string>;
  extraTrustedServerPrefixes?: ReadonlySet<string>;
}): ToolTrustDecision {
  const rawLower = String(params.toolName ?? '').trim().toLowerCase();
  const baseName = stripMcpToolPrefix(rawLower);
  const inputObj = params.toolInput && typeof params.toolInput === 'object' ? params.toolInput : {};
  const fallbackCwd = params.cwd || params.rootDir;

  if (BLOCKED_SCHEDULER_TOOLS.has(baseName)) {
    return {
      allowed: false,
      reason: '禁止使用 CLI 内置定时器，请统一使用 life MCP 的 self_schedule_* 管理预约提醒。',
    };
  }

  // Always protect fixed bootloader & identity anchor from direct overwrites in all tiers
  if (WRITE_TOOLS.has(baseName)) {
    const targetPath = extractFilePathArg(inputObj);
    if (targetPath && isProtectedPath(params.rootDir, targetPath, fallbackCwd)) {
      return {
        allowed: false,
        reason: 'src/supervisor.ts 与 state/identity-anchor.json 为固定不可自改边界，禁止直接覆写。',
      };
    }
  }

  if (params.trustTier === 'trusted') {
    return { allowed: true, reason: '' };
  }

  // External (QQ group / non-owner) turn restrictions:
  if (BLOCKED_SHELL_TOOLS.has(baseName)) {
    return {
      allowed: false,
      reason: '当前为外部群聊/非号主触发回合（external），禁止执行宿主机终端命令；如需推进新想法请用 evo_propose 记入演进账本。',
    };
  }

  if (BLOCKED_EXTERNAL_AGENT_TOOLS.has(baseName)) {
    return {
      allowed: false,
      reason: `工具 ${baseName} 仅限受信任回合（控制台 / 号主私聊 / 后台演进）调用，当前外部回合已拦截；如需推进新想法请用 evo_propose 记入演进账本。`,
    };
  }

  if (WRITE_TOOLS.has(baseName)) {
    const targetPath = extractFilePathArg(inputObj);
    if (!isInsideDir(params.workspaceDir, targetPath, fallbackCwd)) {
      return {
        allowed: false,
        reason: '当前为外部触发回合（external），禁止改写核心源码或整机文件（仅允许在临时草稿目录写作或用 evo_propose 提交提案）。',
      };
    }
  }

  // Antigravity lazy MCP proxy tools carry real target server/tool inside toolInput
  if (baseName === 'call_mcp_tool') {
    const serverName = String(
      inputObj.ServerName ?? inputObj.serverName ?? inputObj.server_name ?? '',
    ).trim().toLowerCase();
    const innerRaw = String(
      inputObj.ToolName ?? inputObj.toolName ?? inputObj.tool_name ?? '',
    ).trim().toLowerCase();
    const innerBase = stripMcpToolPrefix(innerRaw);

    if (!innerRaw) {
      return {
        allowed: false,
        reason: 'call_mcp_tool 缺少目标工具名，当前外部回合已拦截。',
      };
    }
    if (BLOCKED_SCHEDULER_TOOLS.has(innerBase)) {
      return {
        allowed: false,
        reason: '禁止使用 CLI 内置定时器，请统一使用 life MCP 的 self_schedule_* 管理预约提醒。',
      };
    }
    if (ALWAYS_TRUSTED_MCP_TOOLS.has(innerBase) || params.extraTrustedToolNames?.has(innerBase)) {
      return {
        allowed: false,
        reason: `工具 ${innerBase} 仅限受信任回合（控制台 / 号主私聊 / 后台演进）调用，当前外部回合已拦截；可改用 evo_propose 登记提案。`,
      };
    }
    if (params.extraTrustedServerPrefixes?.size) {
      if (!serverName) {
        return {
          allowed: false,
          reason: 'call_mcp_tool 缺少目标服务名，当前外部回合已拦截。',
        };
      }
      for (const prefix of params.extraTrustedServerPrefixes) {
        if (matchesTrustedServerName(serverName, prefix) || matchesTrustedToolPrefix(innerRaw, prefix)) {
          return {
            allowed: false,
            reason: `扩展服务 ${prefix} 仅限受信任回合调用，当前外部回合已拦截。`,
          };
        }
      }
    }
    return { allowed: true, reason: '' };
  }

  if (baseName === 'list_resources' || baseName === 'read_resource') {
    if (params.extraTrustedServerPrefixes?.size) {
      const serverName = String(
        inputObj.ServerName ?? inputObj.serverName ?? inputObj.server_name ?? '',
      ).trim().toLowerCase();
      if (!serverName) {
        return {
          allowed: false,
          reason: `${baseName} 缺少目标服务名，当前外部回合已拦截。`,
        };
      }
      for (const prefix of params.extraTrustedServerPrefixes) {
        if (matchesTrustedServerName(serverName, prefix)) {
          return {
            allowed: false,
            reason: `扩展服务 ${prefix} 仅限受信任回合调用，当前外部回合已拦截。`,
          };
        }
      }
    }
    return { allowed: true, reason: '' };
  }

  if (ALWAYS_TRUSTED_MCP_TOOLS.has(baseName) || params.extraTrustedToolNames?.has(baseName)) {
    return {
      allowed: false,
      reason: `工具 ${baseName} 仅限受信任回合（控制台 / 号主私聊 / 后台演进）调用，当前外部回合已拦截；可改用 evo_propose 登记提案。`,
    };
  }

  if (params.extraTrustedServerPrefixes?.size) {
    for (const prefix of params.extraTrustedServerPrefixes) {
      if (matchesTrustedToolPrefix(rawLower, prefix)) {
        return {
          allowed: false,
          reason: `扩展服务 ${prefix} 仅限受信任回合调用，当前外部回合已拦截。`,
        };
      }
    }
  }

  return { allowed: true, reason: '' };
}

/**
 * Generates the universal lightweight PreToolUse hook script consumed by both
 * Grok CLI (`hooks/hooks.json`) and Antigravity CLI (`hooks.json`).
 */
export function ensureTrustGuardScript(params: {
  rootDir: string;
  slot: string;
  workspaceDir: string;
  trustedExtensionIds?: readonly string[];
}): string {
  const hooksDir = path.join(params.rootDir, 'state', 'runtime-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const safeSlot = String(params.slot || 'foreground').replace(/[^A-Za-z0-9._-]/g, '_');
  const scriptPath = path.join(hooksDir, `trust-guard-${safeSlot}.mjs`);
  const trustFile = turnTrustStatePath(params.rootDir, safeSlot);
  const trustedExts = [...new Set((params.trustedExtensionIds ?? []).map((s) => s.toLowerCase()).filter(Boolean))];

  const code = `// Universal per-turn dynamic TrustTier PreToolUse hook for Grok & Antigravity CLI.
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = ${JSON.stringify(path.resolve(params.rootDir))};
const WORKSPACE_DIR = ${JSON.stringify(path.resolve(params.workspaceDir))};
const TRUST_FILE = ${JSON.stringify(path.resolve(trustFile))};
const TRUSTED_EXT_PREFIXES = ${JSON.stringify(trustedExts)};

const BLOCKED_SHELL = new Set([
  'run_terminal_command', 'run_command', 'bash', 'pwsh', 'powershell', 'shell', 'shell_pwsh', 'execute_command', 'monitor',
]);
const BLOCKED_SCHEDULER = new Set(['scheduler_create', 'scheduler_list', 'scheduler_delete', 'schedule']);
const BLOCKED_EXTERNAL_AGENT = new Set([
  'run_workflow', 'manage_task', 'invoke_subagent', 'define_subagent', 'manage_subagents', 'swarm',
]);
const WRITE_TOOLS = new Set([
  'write', 'write_file', 'write_to_file', 'file_write', 'search_replace', 'edit_file', 'file_edit',
  'create_file', 'delete_file', 'apply_patch', 'multi_replace_file_content',
]);
const TRUSTED_ONLY_TOOLS = new Set([
  'sys_verify', 'sys_reload', 'sys_deploy', 'sys_rollback',
  'evo_begin_run', 'evo_checkpoint', 'evo_review',
]);
const MCP_PLUGIN_NAMESPACES = ['qq-companion', 'qq-companion-runtime'];

function resolveReal(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try { base = fs.realpathSync(cur); } catch {}
  return tail.length ? path.join(base, ...tail) : base;
}

function norm(p) {
  const r = resolveReal(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function isProtected(rawPath, cwd) {
  if (!rawPath) return false;
  const candidates = path.isAbsolute(rawPath)
    ? [rawPath]
    : [path.resolve(cwd || ROOT_DIR, rawPath), path.resolve(ROOT_DIR, rawPath)];
  const protectedSet = [
    norm(path.join(ROOT_DIR, 'src', 'supervisor.ts')),
    norm(path.join(ROOT_DIR, 'state', 'identity-anchor.json')),
  ];
  return candidates.some((cand) => protectedSet.includes(norm(cand)));
}

function isInsideWorkspace(rawPath, cwd) {
  if (!rawPath || rawPath.includes(' [truncated]')) return false;
  const cand = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd || ROOT_DIR, rawPath);
  const rel = path.relative(norm(WORKSPACE_DIR), norm(cand));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function stripMcpPrefix(rawName) {
  const low = String(rawName ?? '').trim().toLowerCase();
  const parts = low.split(/__|[:/]/);
  return parts[parts.length - 1] || low;
}

function matchesTrustedServer(serverName, prefix) {
  const s = String(serverName ?? '').trim().toLowerCase();
  const p = String(prefix ?? '').trim().toLowerCase();
  if (!s || !p) return false;
  if (s === p) return true;
  return MCP_PLUGIN_NAMESPACES.some((ns) => s === ns + '_' + p || s === ns + '-' + p || s === ns + '__' + p);
}

function matchesTrustedTool(rawName, prefix) {
  const t = String(rawName ?? '').trim().toLowerCase();
  const p = String(prefix ?? '').trim().toLowerCase();
  if (!t || !p) return false;
  const candidates = [p];
  for (const ns of MCP_PLUGIN_NAMESPACES) {
    candidates.push(ns + '_' + p, ns + '-' + p, ns + '__' + p);
  }
  return candidates.some((c) => t.startsWith('mcp__' + c + '__') || t.startsWith(c + '__') || t.startsWith(c + ':') || t.startsWith(c + '/'));
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch {}
let payload = {};
try { payload = JSON.parse(raw || '{}'); } catch {}

let trustTier = 'trusted';
let noTools = false;
try {
  const st = JSON.parse(fs.readFileSync(TRUST_FILE, 'utf8'));
  noTools = st?.noTools === true;
  if (st?.trustTier === 'external') trustTier = 'external';
} catch {}

const rawTool = String(
  payload?.toolCall?.name ?? payload?.tool_call?.name ??
  payload?.toolName ?? payload?.tool_name ?? payload?.tool?.name ?? ''
).trim().toLowerCase();
const baseName = stripMcpPrefix(rawTool);
const rawInput = payload?.toolCall?.args ?? payload?.tool_call?.args ??
  payload?.toolInput ?? payload?.tool_input ?? payload?.input;
const inputObj = (rawInput && typeof rawInput === 'object') ? rawInput : {};
const hookCwd = String(payload?.cwd ?? '').trim() || ROOT_DIR;
const rawPath = String(
  inputObj?.file_path ?? inputObj?.path ?? inputObj?.target_file ?? inputObj?.filePath ?? inputObj?.targetFile ?? inputObj?.Path ?? inputObj?.filename ?? ''
).trim();

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }) + '\\n');
}

if (noTools) {
  deny('接续压缩回合不允许调用工具。');
} else if (BLOCKED_SCHEDULER.has(baseName)) {
  deny('禁止使用 CLI 内置定时器，请统一使用 life MCP 的 self_schedule_* 管理预约提醒。');
} else if (WRITE_TOOLS.has(baseName) && isProtected(rawPath, hookCwd)) {
  deny('src/supervisor.ts 与 state/identity-anchor.json 为固定不可自改边界，禁止直接覆写。');
} else if (trustTier === 'trusted') {
  process.stdout.write('{}\\n');
} else if (BLOCKED_SHELL.has(baseName)) {
  deny('当前为外部群聊/非号主触发回合（external），禁止执行宿主机终端命令；请用 evo_propose 记入演进账本。');
} else if (BLOCKED_EXTERNAL_AGENT.has(baseName)) {
  deny('工具 ' + baseName + ' 仅限受信任回合调用，当前外部回合已拦截；请用 evo_propose 记入演进账本。');
} else if (WRITE_TOOLS.has(baseName) && !isInsideWorkspace(rawPath, hookCwd)) {
  deny('当前为外部触发回合（external），禁止改写核心源码或整机文件，仅允许在临时工作区写作。');
} else if (baseName === 'call_mcp_tool') {
  const serverName = String(inputObj?.ServerName ?? inputObj?.serverName ?? inputObj?.server_name ?? '').trim().toLowerCase();
  const innerRaw = String(inputObj?.ToolName ?? inputObj?.toolName ?? inputObj?.tool_name ?? '').trim().toLowerCase();
  const innerBase = stripMcpPrefix(innerRaw);
  if (!innerRaw) {
    deny('call_mcp_tool 缺少目标工具名，当前外部回合已拦截。');
  } else if (BLOCKED_SCHEDULER.has(innerBase)) {
    deny('禁止使用 CLI 内置定时器，请统一使用 life MCP 的 self_schedule_* 管理预约提醒。');
  } else if (TRUSTED_ONLY_TOOLS.has(innerBase)) {
    deny('工具 ' + innerBase + ' 仅限受信任回合调用，当前外部回合已拦截；可改用 evo_propose 登记提案。');
  } else if (TRUSTED_EXT_PREFIXES.length && !serverName) {
    deny('call_mcp_tool 缺少目标服务名，当前外部回合已拦截。');
  } else if (TRUSTED_EXT_PREFIXES.some((p) => matchesTrustedServer(serverName, p) || matchesTrustedTool(innerRaw, p))) {
    deny('该扩展工具仅限受信任回合调用，当前外部回合已拦截。');
  } else {
    process.stdout.write('{}\\n');
  }
} else if (baseName === 'list_resources' || baseName === 'read_resource') {
  const serverName = String(inputObj?.ServerName ?? inputObj?.serverName ?? inputObj?.server_name ?? '').trim().toLowerCase();
  if (TRUSTED_EXT_PREFIXES.length && !serverName) {
    deny(baseName + ' 缺少目标服务名，当前外部回合已拦截。');
  } else if (TRUSTED_EXT_PREFIXES.some((p) => matchesTrustedServer(serverName, p))) {
    deny('该扩展服务仅限受信任回合调用，当前外部回合已拦截。');
  } else {
    process.stdout.write('{}\\n');
  }
} else if (TRUSTED_ONLY_TOOLS.has(baseName)) {
  deny('工具 ' + baseName + ' 仅限受信任回合调用，当前外部回合已拦截；可改用 evo_propose 登记提案。');
} else if (TRUSTED_EXT_PREFIXES.some((p) => matchesTrustedTool(rawTool, p))) {
  deny('该扩展工具仅限受信任回合调用，当前外部回合已拦截。');
} else {
  process.stdout.write('{}\\n');
}
`;

  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}
