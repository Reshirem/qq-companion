import fs from 'node:fs';
import path from 'node:path';
import { ensureTrustGuardScript } from './trust-gate.ts';

export interface McpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface ExtensionSkillLink {
  id: string;
  dir: string;
}

export type PluginGuardMode = 'trust' | 'no_tools';

export interface PluginBundleOptions {
  rootDir: string;
  slot?: string;
  /** Legacy compatibility option ignored unless guardMode === 'no_tools' */
  readOnlyGuard?: boolean;
  guardMode?: PluginGuardMode;
  pluginDirName?: string;
  mcpServers?: Record<string, McpServerEntry>;
  skills?: readonly ExtensionSkillLink[];
  trustedExtensionIds?: readonly string[];
}

export interface PluginBundlePaths {
  pluginDir: string;
  workspaceDir: string;
}

function buildNoToolsGuardScript(): string {
  return `// PreToolUse hook: denies all tool invocations for pure text-output routines.
process.stdout.write(JSON.stringify({
  decision: 'deny',
  reason: '当前为无工具例行后台任务，禁止调用任何工具，请直接输出要求的正文。',
}) + '\\n');
`;
}

function syncSkillLinks(targetSkillsDir: string, skills: readonly ExtensionSkillLink[] | undefined): void {
  try { fs.rmSync(targetSkillsDir, { recursive: true, force: true }); } catch {}
  if (!skills?.length) return;
  fs.mkdirSync(targetSkillsDir, { recursive: true });
  for (const sk of skills) {
    if (!sk.id || !sk.dir || !fs.existsSync(sk.dir)) continue;
    const safeName = sk.id.replace(/[^A-Za-z0-9._-]/g, '_');
    const dst = path.join(targetSkillsDir, safeName);
    try {
      fs.symlinkSync(sk.dir, dst, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Fallback copy if symlink fails
      try { fs.cpSync(sk.dir, dst, { recursive: true }); } catch {}
    }
  }
}

export function ensureGrokPluginBundle(options: PluginBundleOptions): PluginBundlePaths {
  const stateDir = path.join(options.rootDir, 'state');
  const rawDirName = String(options.pluginDirName ?? 'grok-plugin').trim();
  const safeDirName = /^[A-Za-z0-9._-]+$/.test(rawDirName) && rawDirName !== '.' && rawDirName !== '..'
    ? rawDirName
    : 'grok-plugin';
  const pluginDir = path.join(stateDir, safeDirName);
  const workspaceDir = path.join(stateDir, 'workspace');

  fs.mkdirSync(path.join(pluginDir, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const noTools = options.guardMode === 'no_tools';
  const mcpServers = noTools ? {} : (options.mcpServers ?? {});
  const manifest: Record<string, unknown> = {
    name: 'qq-companion-runtime',
    version: '0.2.0',
    description: 'Dynamic MCP, cross-engine skills, and per-turn TrustTier hook for qq-companion',
    mcpServers: './.mcp.json',
  };

  const hooksDir = path.join(pluginDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });

  let guardScriptPath: string;
  if (noTools) {
    guardScriptPath = path.join(hooksDir, 'no-tools-guard.mjs');
    fs.writeFileSync(guardScriptPath, buildNoToolsGuardScript(), 'utf8');
  } else {
    guardScriptPath = ensureTrustGuardScript({
      rootDir: options.rootDir,
      slot: options.slot || 'foreground',
      workspaceDir,
      trustedExtensionIds: options.trustedExtensionIds,
    });
  }

  const hooksConfig = {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${guardScriptPath}"`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  fs.writeFileSync(path.join(hooksDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n', 'utf8');
  manifest.hooks = './hooks/hooks.json';

  if (!noTools && options.skills?.length) {
    syncSkillLinks(path.join(pluginDir, 'skills'), options.skills);
  } else {
    try { fs.rmSync(path.join(pluginDir, 'skills'), { recursive: true, force: true }); } catch {}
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

export interface AgyBrainBundleOptions {
  rootDir: string;
  slot: string;
  systemPrompt: string;
  mcpServers: Record<string, McpServerEntry>;
  skills?: readonly ExtensionSkillLink[];
  trustedExtensionIds?: readonly string[];
  guardMode?: PluginGuardMode;
}

/**
 * Generates an isolated Antigravity CLI (`agy`) home directory under `state/agy-brain-<slot>/`
 * containing the active character prompt (`GEMINI.md`) and native plugin bundle
 * (`.agents/plugins/qq-companion/{plugin.json, mcp_config.json, hooks.json, skills/}`)
 * without polluting repository root `AGENTS.md` or user global `~/.gemini`.
 */
export function ensureAgyBrainBundle(options: AgyBrainBundleOptions): {
  brainHomeDir: string;
  pluginDir: string;
  workspaceDir: string;
} {
  const safeSlot = String(options.slot || 'foreground').replace(/[^A-Za-z0-9._-]/g, '_');
  const brainHomeDir = path.join(options.rootDir, 'state', `agy-brain-${safeSlot}`);
  const pluginDir = path.join(brainHomeDir, '.agents', 'plugins', 'qq-companion');
  const workspaceDir = path.join(options.rootDir, 'state', 'workspace');

  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  // Character persona & runtime rules injected via isolated workspace GEMINI.md
  fs.writeFileSync(
    path.join(brainHomeDir, 'GEMINI.md'),
    String(options.systemPrompt ?? '').trim() + '\n',
    'utf8',
  );

  const noTools = options.guardMode === 'no_tools';
  const mcpServers = noTools ? {} : options.mcpServers;

  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'qq-companion' }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(pluginDir, 'mcp_config.json'),
    JSON.stringify({ mcpServers }, null, 2) + '\n',
    'utf8',
  );

  let guardScriptPath: string;
  if (noTools) {
    guardScriptPath = path.join(pluginDir, 'no-tools-guard.mjs');
    fs.writeFileSync(guardScriptPath, buildNoToolsGuardScript(), 'utf8');
  } else {
    guardScriptPath = ensureTrustGuardScript({
      rootDir: options.rootDir,
      slot: safeSlot,
      workspaceDir,
      trustedExtensionIds: options.trustedExtensionIds,
    });
  }

  // Native Antigravity plugins place hooks.json directly at the plugin root.
  const hooksConfig = {
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${guardScriptPath}"`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  fs.writeFileSync(path.join(pluginDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n', 'utf8');

  if (!noTools && options.skills?.length) {
    syncSkillLinks(path.join(pluginDir, 'skills'), options.skills);
  } else {
    try { fs.rmSync(path.join(pluginDir, 'skills'), { recursive: true, force: true }); } catch {}
  }

  return { brainHomeDir, pluginDir, workspaceDir };
}
