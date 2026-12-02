import fs from 'node:fs';
import path from 'node:path';

export interface McpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface PluginBundleOptions {
  rootDir: string;
  readOnlyGuard: boolean;
  mcpServers?: Record<string, McpServerEntry>;
}

export interface PluginBundlePaths {
  pluginDir: string;
  workspaceDir: string;
}

const READ_ONLY_HOOK_SCRIPT = `// PreToolUse hook for Grok CLI: blocks write/shell tools in companion read-only mode.
import fs from 'node:fs';

const BLOCKED = new Set([
  'run_terminal_command',
  'bash',
  'pwsh',
  'shell',
  'search_replace',
  'write_file',
  'write_to_file',
  'edit_file',
  'create_file',
  'delete_file',
  'apply_patch',
  'multi_replace_file_content',
]);

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch {}
let payload = {};
try { payload = JSON.parse(raw || '{}'); } catch {}
const toolName = String(payload?.tool_name ?? payload?.toolName ?? payload?.tool?.name ?? '').trim().toLowerCase();

if (BLOCKED.has(toolName)) {
  process.stdout.write(JSON.stringify({
    decision: 'deny',
    reason: '主会话处于只读保护模式，不直接修改文件或执行终端命令。',
  }) + '\\n');
} else {
  process.stdout.write('{}\\n');
}
`;

export function ensureGrokPluginBundle(options: PluginBundleOptions): PluginBundlePaths {
  const stateDir = path.join(options.rootDir, 'state');
  const pluginDir = path.join(stateDir, 'grok-plugin');
  const workspaceDir = path.join(stateDir, 'grok-workspace');

  fs.mkdirSync(path.join(pluginDir, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const mcpServers = options.mcpServers ?? {};
  const manifest: Record<string, unknown> = {
    name: 'qq-companion-runtime',
    version: '0.1.0',
    description: 'Isolated MCP and read-only guard plugin for qq-companion',
    mcpServers: './.mcp.json',
  };

  if (options.readOnlyGuard) {
    const hooksDir = path.join(pluginDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const guardScript = path.join(hooksDir, 'read-only-guard.mjs');
    fs.writeFileSync(guardScript, READ_ONLY_HOOK_SCRIPT, 'utf8');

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
