import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const ACTOR = process.env.LIFE_MCP_ACTOR || 'foreground';
const origin = process.env.LIFE_ORIGIN || ACTOR;
const callCompanionApi = createCompanionApiClient(ROOT);

const readScopes = {
  scope: { type: 'string', description: 'QQ 默认本场合，外部跨场合用 recallScope' },
  ...(origin === 'foreground' ? {
    recallScope: { type: 'string', description: '主动回想指定会话 group:群号 或 private:QQ号' },
  } : {}),
};

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'memory_index',
    description: '列出长期记忆目录。',
    inputSchema: {
      type: 'object',
      properties: readScopes,
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: '读取会话、人物笔记或月记。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'self / group:<群号> / private:<QQ号> / person:<QQ号> / diary:<YYYY-MM>' },
        ...readScopes,
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description: '检索长期记忆与月记。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 400, description: '关键词（空格分词）' },
        ...readScopes,
        kind: { type: 'string', enum: ['self', 'scope', 'person', 'diary'] },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_note',
    description: '向指定活页纸追加一条带日期短记（重要约定或明确要求记住时用；禁写凭据）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'self / group:<群号> / private:<QQ号> / person:<QQ号> / diary:<YYYY-MM>' },
        text: { type: 'string', minLength: 1, maxLength: 1200, description: '精炼事实/约定/偏好' },
        scope: { type: 'string', description: '写 person/diary 时必填当前来源 scope' },
      },
      required: ['target', 'text'],
      additionalProperties: false,
    },
  },
];

async function callApi(apiPath: string, opts: { method?: string; body?: unknown } = {}): Promise<unknown> {
  const body = await callCompanionApi<Record<string, unknown>>(apiPath, {
    method: opts.method,
    body: opts.body,
    headers: {
      'x-mcp-actor': origin,
      'x-life-task': process.env.LIFE_TASK_ID || '',
      'x-life-target': process.env.LIFE_TARGET || '',
    },
    timeoutMs: 20_000,
  });
  if (body.ok === false) {
    throw new Error(typeof body.error === 'string' && body.error ? body.error : '操作失败');
  }
  return Object.hasOwn(body, 'result') ? body.result : body;
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'memory_index') {
    const qs = new URLSearchParams();
    if (args.scope) qs.set('scope', String(args.scope));
    if (args.recallScope !== undefined) {
      if (typeof args.recallScope !== 'string') throw new Error('请指定单个回想场合');
      qs.set('recallScope', args.recallScope);
    }
    return await callApi(`/api/memory/index?${qs}`);
  }
  if (name === 'memory_read') {
    return await callApi('/api/memory/read', { method: 'POST', body: args });
  }
  if (name === 'memory_search') {
    return await callApi('/api/memory/search', { method: 'POST', body: args });
  }
  if (name === 'memory_note') {
    return await callApi('/api/memory/note', { method: 'POST', body: args });
  }
  throw new Error(`未知记忆工具：${name}`);
}

startStdioMcpServer({
  name: 'memory',
  version: '0.2.0',
  tools: TOOLS,
  executeTool,
  errorPrefix: '长期记忆操作失败：',
});
