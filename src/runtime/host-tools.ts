import fs from 'node:fs';
import path from 'node:path';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { TrustTier } from './brain.ts';
import { evaluateToolTrust } from './trust-gate.ts';
import { runPowerShell } from './drivers/powershell.ts';

interface HostToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
}

export const HOST_TOOL_DEFS: readonly HostToolDef[] = [
  {
    name: 'shell_pwsh',
    label: 'PowerShell',
    description: '在本机执行 PowerShell 命令并返回输出与退出码。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'PowerShell 命令' },
        cwd: { type: 'string', description: '可选工作目录' },
        timeoutSec: { type: 'number', description: '超时秒数，默认 60' },
      },
      required: ['command'],
    },
  },
  {
    name: 'file_read',
    label: '读取文件',
    description: '读取本机文本文件（支持按行切片）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        startLine: { type: 'integer', description: '起始行(1-based)' },
        endLine: { type: 'integer', description: '结束行' },
      },
      required: ['path'],
    },
  },
  {
    name: 'file_write',
    label: '写入文件',
    description: '创建或覆写文本文件。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        content: { type: 'string', description: '完整内容' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'file_edit',
    label: '编辑文件',
    description: '对文件执行唯一匹配文本替换。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径' },
        target: { type: 'string', description: '唯一匹配的旧文本' },
        replacement: { type: 'string', description: '替换后的新文本' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
];

export async function executeHostTool(
  opts: { rootDir: string; workspaceDir?: string; slot: string },
  name: string,
  args: Record<string, unknown>,
  trustTier: TrustTier,
  signal?: AbortSignal,
): Promise<AgentToolResult<{ tool: string }>> {
  const workspaceRoot = opts.workspaceDir || opts.rootDir;
  const scratchDir = path.join(opts.rootDir, 'state', 'workspace');
  const decision = evaluateToolTrust({
    rootDir: opts.rootDir,
    workspaceDir: scratchDir,
    cwd: workspaceRoot,
    trustTier,
    slot: opts.slot,
    toolName: name,
    toolInput: args,
  });
  if (!decision.allowed) {
    throw new Error(decision.reason);
  }

  if (name === 'shell_pwsh') {
    const cmd = String(args.command ?? '').trim();
    if (!cmd) throw new Error('command 不能为空');
    const cwd = args.cwd ? path.resolve(workspaceRoot, String(args.cwd)) : workspaceRoot;
    const timeoutMs = Math.min(300_000, Math.max(5_000, (Number(args.timeoutSec) || 60) * 1000));
    const result = await runPowerShell(cmd, cwd, timeoutMs, signal);
    return {
      isError: result.code !== 0,
      content: [{ type: 'text', text: JSON.stringify(result) }],
      details: { tool: name },
    };
  }
  if (name === 'file_read') {
    const target = path.resolve(workspaceRoot, String(args.path ?? ''));
    const raw = fs.readFileSync(target, 'utf8');
    const lines = raw.split(/\r?\n/);
    const start = Math.max(1, Number(args.startLine) || 1);
    const end = Math.min(lines.length, Number(args.endLine) || start + 400);
    const sliced = lines
      .slice(start - 1, end)
      .map((l, i) => `${start + i}: ${l}`)
      .join('\n')
      .slice(0, 32_000);
    return { content: [{ type: 'text', text: sliced }], details: { tool: name } };
  }
  if (name === 'file_write') {
    const target = path.resolve(workspaceRoot, String(args.path ?? ''));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const text = String(args.content ?? '');
    fs.writeFileSync(target, text, 'utf8');
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, path: target, bytes: Buffer.byteLength(text, 'utf8') }) }],
      details: { tool: name },
    };
  }
  if (name === 'file_edit') {
    const target = path.resolve(workspaceRoot, String(args.path ?? ''));
    const old = fs.readFileSync(target, 'utf8');
    const needle = String(args.target ?? '');
    const rep = String(args.replacement ?? '');
    const parts = old.split(needle);
    if (parts.length !== 2) throw new Error(`target 命中 ${parts.length - 1} 次（要求唯一命中 1 次）`);
    fs.writeFileSync(target, parts[0] + rep + parts[1], 'utf8');
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, path: target }) }], details: { tool: name } };
  }
  throw new Error(`未知宿主机工具：${name}`);
}
