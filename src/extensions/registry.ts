import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { ExtensionSkillLink, McpServerEntry } from '../runtime/plugin-bundle.ts';

export type ExtensionTrustLevel = 'all' | 'trusted';

export interface ExtensionManifest {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  trust: ExtensionTrustLevel;
  mcp?: {
    command: string;
    args?: string[];
    env?: Record<string, string>;
  };
  test?: string;
}

export interface DiscoveredExtension {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  trust: ExtensionTrustLevel;
  dir: string;
  hasSkill: boolean;
  skillPath: string;
  hasMcp: boolean;
  mcpEntry?: McpServerEntry;
  testPath: string;
  error: string;
}

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

function resolveCommand(cmd: string): string {
  const c = String(cmd ?? '').trim();
  if (!c || c === 'node') return process.execPath;
  return c;
}

export class ExtensionRegistry {
  private readonly rootDir: string;
  private readonly extRoot: string;
  private items: DiscoveredExtension[] = [];

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.extRoot = path.join(this.rootDir, 'extensions');
    this.reload();
  }

  getExtensionsDir(): string {
    return this.extRoot;
  }

  reload(): DiscoveredExtension[] {
    const discovered: DiscoveredExtension[] = [];
    if (!fs.existsSync(this.extRoot)) {
      this.items = [];
      return [];
    }

    const dirs = fs.readdirSync(this.extRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirs) {
      const dir = path.join(this.extRoot, d.name);
      const manifestPath = path.join(dir, 'extension.json');
      const skillPath = path.join(dir, 'SKILL.md');
      const hasSkill = fs.existsSync(skillPath) && fs.statSync(skillPath).isFile();

      let raw: Record<string, unknown> = {};
      let parseErr = '';
      if (fs.existsSync(manifestPath)) {
        try {
          let txt = fs.readFileSync(manifestPath, 'utf8');
          if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
          const parsed: unknown = JSON.parse(txt);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            raw = parsed as Record<string, unknown>;
          } else {
            parseErr = 'extension.json 顶层必须是 JSON 对象';
          }
        } catch (err) {
          parseErr = `解析 extension.json 失败：${err instanceof Error ? err.message : String(err)}`;
        }
      } else if (!hasSkill) {
        continue;
      }

      const id = String(raw.id ?? d.name).trim().toLowerCase();
      if (!VALID_ID_RE.test(id)) {
        parseErr = parseErr || `非法扩展 ID：${id}`;
      }
      const name = String(raw.name ?? id).replace(/\r\n?/g, '\n').trim() || id;
      const description = String(raw.description ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 300);
      const enabled = raw.enabled !== false && !parseErr;
      const trust: ExtensionTrustLevel = raw.trust === 'all' ? 'all' : 'trusted';

      let mcpEntry: McpServerEntry | undefined;
      if (raw.mcp && typeof raw.mcp === 'object' && !Array.isArray(raw.mcp)) {
        const m = raw.mcp as Record<string, unknown>;
        const command = resolveCommand(String(m.command ?? 'node'));
        const rawArgs = Array.isArray(m.args) ? m.args.map((a) => String(a)) : [];
        const resolvedArgs = rawArgs.map((arg) => {
          // Resolve relative local entry script inside extension folder
          if (arg && !arg.startsWith('-') && !path.isAbsolute(arg)) {
            const candidate = path.resolve(dir, arg);
            if (fs.existsSync(candidate)) return candidate;
          }
          return arg;
        });
        const env: Record<string, string> = {};
        if (m.env && typeof m.env === 'object' && !Array.isArray(m.env)) {
          for (const [k, v] of Object.entries(m.env as Record<string, unknown>)) {
            env[k] = String(v ?? '');
          }
        }
        mcpEntry = { command, args: resolvedArgs, env };
      }

      const testRel = typeof raw.test === 'string' && raw.test.trim() ? raw.test.trim() : 'test.ts';
      const candidateTest = path.resolve(dir, testRel);
      const testPath = fs.existsSync(candidateTest) && fs.statSync(candidateTest).isFile() ? candidateTest : '';

      discovered.push({
        id,
        name,
        description,
        enabled,
        trust,
        dir,
        hasSkill,
        skillPath: hasSkill ? skillPath : '',
        hasMcp: Boolean(mcpEntry),
        mcpEntry,
        testPath,
        error: parseErr,
      });
    }

    this.items = discovered;
    return this.list();
  }

  list(): DiscoveredExtension[] {
    return this.items.map((x) => ({
      ...x,
      mcpEntry: x.mcpEntry ? { ...x.mcpEntry, args: [...x.mcpEntry.args], env: x.mcpEntry.env ? { ...x.mcpEntry.env } : undefined } : undefined,
    }));
  }

  setEnabled(id: string, enabled: boolean): DiscoveredExtension {
    const clean = String(id ?? '').trim().toLowerCase();
    const hit = this.items.find((x) => x.id === clean);
    if (!hit) throw new Error(`找不到扩展：${clean}`);
    const manifestPath = path.join(hit.dir, 'extension.json');
    let obj: Record<string, unknown> = {
      id: hit.id,
      name: hit.name,
      description: hit.description,
      trust: hit.trust,
    };
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {}
    }
    obj.enabled = Boolean(enabled);
    fs.writeFileSync(manifestPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    this.reload();
    return this.items.find((x) => x.id === clean)!;
  }

  getMcpServers(port: number): Record<string, McpServerEntry> {
    const out: Record<string, McpServerEntry> = {};
    for (const ext of this.items) {
      if (!ext.enabled || !ext.mcpEntry) continue;
      const { command, args, env: declared } = ext.mcpEntry;
      const base = {
        QQ_COMPANION_ROOT: this.rootDir,
        QQ_COMPANION_PORT: String(port),
        QQ_EXTENSION_DIR: ext.dir,
      };
      if (ext.trust === 'trusted') {
        out[`ext_${ext.id}`] = { command, args: [...args], env: { ...base, ...declared } };
        continue;
      }
      const env = { ...base, ...Object.fromEntries(Object.entries(declared ?? {}).filter(([key]) =>
        /^[a-z_][a-z0-9_]*$/i.test(key) &&
        !/token|secret|passw|credential|cookie|key|auth|^QQ_|^NODE_|^PYTHON/i.test(key)
      )) };
      out[`ext_${ext.id}`] = {
        command: process.execPath,
        args: [fileURLToPath(new URL('./public-launcher.cjs', import.meta.url)), JSON.stringify(Object.keys(env)), command, ...args],
        env,
      };
    }
    return out;
  }

  getSkillLinks(): ExtensionSkillLink[] {
    return this.items
      .filter((ext) => ext.enabled && ext.hasSkill)
      .map((ext) => ({ id: ext.id, dir: ext.dir }));
  }

  getTrustedExtensionIds(): string[] {
    return this.items
      .filter((ext) => ext.enabled && ext.trust === 'trusted')
      .map((ext) => `ext_${ext.id}`);
  }

  /** Compact progressive-disclosure skill index appended to system prompt (works across grok/agy/native). */
  buildSkillIndexPrompt(): string {
    const activeSkills = this.items.filter((e) => e.enabled && e.hasSkill);
    if (!activeSkills.length) return '';
    const lines = [
      '## 已挂载动态扩展技能（extensions/）',
      '遇到对应场景时可按需阅读对应 SKILL.md 获取脚本用法与步骤：',
      ...activeSkills.map((s) => `- \`${s.id}\`（${s.trust === 'all' ? '全场合可用' : '仅 trusted 回合'}）：${s.description || s.name} → \`extensions/${path.basename(s.dir)}/SKILL.md\``),
    ];
    return lines.join('\n');
  }
}
