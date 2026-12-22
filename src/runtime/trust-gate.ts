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
  'run_shell_command',
  'command_status',
  'send_command_input',
  'read_terminal',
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

const READ_TOOLS = new Set([
  'read', 'file_read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'list_dir', 'list_directory', 'find_by_name', 'grep', 'grep_search', 'glob',
]);

export const WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'file_write',
  'search_replace',
  'edit_file',
  'file_edit',
  'edit',
  'replace_file_content',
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
      ...(parsed.noTools || !parsed.actor || !['trusted', 'external'].includes(parsed.trustTier ?? '') ? { noTools: true } : {}),
      actor: String(parsed.actor ?? slot),
      trustTier: parsed.trustTier === 'trusted' ? 'trusted' : 'external',
      turnId: String(parsed.turnId ?? ''),
      updatedAt: Number(parsed.updatedAt ?? 0),
    };
  } catch {
    return { actor: slot, trustTier: 'external', noTools: true, turnId: '', updatedAt: 0 };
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
    toolInput.FilePath ??
    toolInput.TargetFile ??
    toolInput.filename ??
    '',
  ).trim();
}

export function stripMcpToolPrefix(rawName: string): string {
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

export function canUseHostTools(slot: string, trustTier: TrustTier): boolean {
  return slot !== 'foreground' && (trustTier === 'trusted' || /^delegate-[1-9]\d*$/.test(slot));
}

export function evaluateToolTrust(params: {
  slot?: string;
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

  // A delegate's host access never changes the original trust of MCP tools, extensions or agents.
  const slot = params.slot ?? 'foreground';
  if (rawLower === baseName) {
    const host = BLOCKED_SHELL_TOOLS.has(baseName) || READ_TOOLS.has(baseName) || WRITE_TOOLS.has(baseName);
    if (slot === 'foreground' && (host || BLOCKED_EXTERNAL_AGENT_TOOLS.has(baseName))) {
      return { allowed: false, reason: '前台使用 self_delegate 委派本机操作。' };
    }
    if (host && canUseHostTools(slot, params.trustTier) && !params.extraTrustedToolNames?.has(baseName)) {
      const target = extractFilePathArg(inputObj);
      if (params.trustTier === 'external' && WRITE_TOOLS.has(baseName) && (!target || target.includes(' [truncated]'))) {
        return { allowed: false, reason: '请使用带明确目标路径的文件写入工具。' };
      }
      return { allowed: true, reason: '' };
    }
  }

  if (params.trustTier === 'trusted') {
    return { allowed: true, reason: '' };
  }

  // External (QQ group / non-owner) turn restrictions:
  if (BLOCKED_SHELL_TOOLS.has(baseName)) {
    return {
      allowed: false,
      reason: '本次操作请使用 self_delegate 委派后台执行。',
    };
  }

  if (BLOCKED_EXTERNAL_AGENT_TOOLS.has(baseName)) {
    return {
      allowed: false,
      reason: `工具 ${baseName} 不适用于当前来源，请使用 self_delegate 委派后台执行。`,
    };
  }

  if (WRITE_TOOLS.has(baseName)) {
    const targetPath = extractFilePathArg(inputObj);
    if (!isInsideDir(params.workspaceDir, targetPath, fallbackCwd)) {
      return {
        allowed: false,
        reason: '当前来源仅能直接写入草稿目录，其他本机操作可用 self_delegate 委派。',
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
  const relative = path.relative(hooksDir, import.meta.filename);
  const modulePath = path.isAbsolute(relative) ? import.meta.url : './' + relative.split(path.sep).map(encodeURIComponent).join('/');
  const options = {
    rootDir: path.resolve(params.rootDir),
    workspaceDir: path.resolve(params.workspaceDir),
    slot: safeSlot,
  };
  const code = `import fs from 'node:fs';
import { evaluateToolTrust, readTurnTrustState } from ${JSON.stringify(modulePath)};

const options = ${JSON.stringify(options)};
const state = readTurnTrustState(options.rootDir, options.slot);
let payload;
try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {}
const call = payload?.toolCall ?? payload?.tool_call;
const toolName = call?.name ?? payload?.toolName ?? payload?.tool_name ?? payload?.tool?.name;
const toolInput = call?.args ?? payload?.toolInput ?? payload?.tool_input ?? payload?.input;
const decision = state.noTools || !state.turnId || state.actor !== options.slot || typeof toolName !== 'string' || !toolName.trim()
  ? { allowed: false, reason: '当前回合不可调用工具。' }
  : evaluateToolTrust({
      ...options,
      trustTier: state.trustTier,
      cwd: String(payload.cwd ?? '').trim() || options.rootDir,
      toolName, toolInput,
      extraTrustedServerPrefixes: new Set(${JSON.stringify(params.trustedExtensionIds ?? [])}),
    });
process.stdout.write(JSON.stringify(decision.allowed ? {} : { decision: 'deny', reason: decision.reason }) + '\\n');
`;

  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}
