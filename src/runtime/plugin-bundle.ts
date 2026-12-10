import fs from 'node:fs';
import path from 'node:path';

export interface McpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export type PluginGuardMode = 'workspace' | 'no_tools';

export interface PluginBundleOptions {
  rootDir: string;
  readOnlyGuard: boolean;
  guardMode?: PluginGuardMode;
  pluginDirName?: string;
  mcpServers?: Record<string, McpServerEntry>;
}

export interface PluginBundlePaths {
  pluginDir: string;
  workspaceDir: string;
}

function buildWorkspaceGuardScript(workspaceDir: string): string {
  const rootLiteral = JSON.stringify(path.resolve(workspaceDir));
  return `// PreToolUse hook for Grok CLI: blocks shell tools and confines file writes to the isolated workspace.
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_ROOT = ${rootLiteral};

const BLOCKED_SHELL = new Set([
  'run_terminal_command',
  'bash',
  'pwsh',
  'shell',
  'monitor',
]);

const BLOCKED_SCHEDULER = new Set([
  'scheduler_create',
  'scheduler_list',
  'scheduler_delete',
]);

const WORKSPACE_WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'search_replace',
  'edit_file',
  'create_file',
  'delete_file',
  'apply_patch',
  'multi_replace_file_content',
]);

function resolveRealPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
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

function isInsideWorkspace(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes(' [truncated]')) return false;
  const realRoot = resolveRealPath(WORKSPACE_ROOT);
  const candidate = path.resolve(WORKSPACE_ROOT, rawPath.trim());
  const realTarget = resolveRealPath(candidate);
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch {}
let payload = {};
try { payload = JSON.parse(raw || '{}'); } catch {}

const toolName = String(payload?.toolName ?? payload?.tool_name ?? payload?.tool?.name ?? '').trim().toLowerCase();
const toolInput = (payload?.toolInput ?? payload?.tool_input ?? payload?.input ?? {});

if (BLOCKED_SHELL.has(toolName)) {
  process.stdout.write(JSON.stringify({
    decision: 'deny',
    reason: '主会话禁止执行终端或后台脚本命令。',
  }) + '\\n');
} else if (BLOCKED_SCHEDULER.has(toolName)) {
  process.stdout.write(JSON.stringify({
    decision: 'deny',
    reason: '禁止使用 CLI 内置定时器，请统一使用 life MCP 的 self_schedule_* 管理预约提醒。',
  }) + '\\n');
} else if (WORKSPACE_WRITE_TOOLS.has(toolName)) {
  const inputObj = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const rawPath =
    inputObj.file_path ??
    inputObj.path ??
    inputObj.target_file ??
    inputObj.filePath ??
    inputObj.targetFile ??
    inputObj.filename ??
    '';
  if (isInsideWorkspace(rawPath)) {
    process.stdout.write('{}\\n');
  } else {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: '主会话仅允许在隔离工作目录（' + WORKSPACE_ROOT + '）内写入或修改文件，禁止改写项目源码或外部文件。',
    }) + '\\n');
  }
} else {
  process.stdout.write('{}\\n');
}
`;
}

function buildNoToolsGuardScript(): string {
  return `// PreToolUse hook for Grok CLI: denies all tool invocations so fixed routines return pure JSON text.
process.stdout.write(JSON.stringify({
  decision: 'deny',
  reason: '当前为无工具例行后台任务，禁止调用任何工具，请直接输出严格 JSON。',
}) + '\\n');
`;
}

export function ensureGrokPluginBundle(options: PluginBundleOptions): PluginBundlePaths {
  const stateDir = path.join(options.rootDir, 'state');
  const rawDirName = String(options.pluginDirName ?? 'grok-plugin').trim();
  const safeDirName = /^[A-Za-z0-9._-]+$/.test(rawDirName) && rawDirName !== '.' && rawDirName !== '..'
    ? rawDirName
    : 'grok-plugin';
  const pluginDir = path.join(stateDir, safeDirName);
  const workspaceDir = path.join(stateDir, 'grok-workspace');

  fs.mkdirSync(path.join(pluginDir, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const guardMode: PluginGuardMode = options.guardMode === 'no_tools' ? 'no_tools' : 'workspace';
  const mcpServers = guardMode === 'no_tools' ? {} : (options.mcpServers ?? {});
  const manifest: Record<string, unknown> = {
    name: 'qq-companion-runtime',
    version: '0.1.0',
    description: 'Isolated MCP and workspace-write guard plugin for qq-companion',
    mcpServers: './.mcp.json',
  };

  if (options.readOnlyGuard || guardMode === 'no_tools') {
    const hooksDir = path.join(pluginDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const guardScript = path.join(hooksDir, 'read-only-guard.mjs');
    fs.writeFileSync(
      guardScript,
      guardMode === 'no_tools' ? buildNoToolsGuardScript() : buildWorkspaceGuardScript(workspaceDir),
      'utf8',
    );

    const hooksConfig = {
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath}" "${guardScript}"`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    fs.writeFileSync(path.join(hooksDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n', 'utf8');
    manifest.hooks = './hooks/hooks.json';
  } else {
    try { fs.rmSync(path.join(pluginDir, 'hooks'), { recursive: true, force: true }); } catch {}
  }

  fs.writeFileSync(
    path.join(pluginDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(pluginDir, '.mcp.json'),
    JSON.stringify({ mcpServers }, null, 2) + '\n',
    'utf8',
  );

  return { pluginDir, workspaceDir };
}
