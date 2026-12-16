import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanionApiClient, startStdioMcpServer, type McpToolDef } from '../mcp/stdio-server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const callCompanionApi = createCompanionApiClient(ROOT);

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'memory_index',
    description:
      '列出本地长期活页纸记忆目录（self.md、scopes/{group,private}-<id>.md、people/<userId>.md、diary/YYYY-MM.md）及大小/更新时间。传 scope 可仅看当前场合可见的笔记。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: '可选作用域过滤：self、group:<群号> 或 private:<QQ号>' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description:
      '整页读取指定长期活页纸笔记。读取 person:<QQ号> 时强烈建议附带当前 scope（group:<群号> 或 private:<QQ号>），只取基本印象与当前场合小节，避免跨群串台。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '目标：self、group:<群号>、private:<QQ号>、person:<QQ号> 或 diary:<YYYY-MM>',
        },
        scope: { type: 'string', description: '可选作用域过滤：self、group:<群号> 或 private:<QQ号>' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description:
      '按关键词检索本地长期记忆与月度记录。交流涉及跨天旧事、约定、偏好或对方问“还记得吗”时主动调用；建议在群聊/私聊里传 scope 避免跨场合泄漏。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 400, description: '关键词（空格分隔多词）' },
        scope: { type: 'string', description: '可选作用域过滤：self、group:<群号> 或 private:<QQ号>' },
        kind: { type: 'string', enum: ['self', 'scope', 'person', 'diary'], description: '可选文档分类' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '最多返回篇数，默认 10' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_note',
    description:
      '向指定活页纸追加一条带日期的简短笔记。仅用于当下明确要求“记住这个”或立刻需要落盘的重要约定/结论；常规日常对话无需打断节奏，留给后台夜间爬楼统一整理。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '目标：self、group:<群号>、private:<QQ号>、person:<QQ号> 或 diary:<YYYY-MM>',
        },
        text: { type: 'string', minLength: 1, maxLength: 1200, description: '精炼的单条事实/约定/偏好（不含凭据密钥）' },
        scope: { type: 'string', description: '写入 person:<QQ号> 或 diary:<YYYY-MM> 时必填当前来源：self、group:<群号> 或 private:<QQ号>' },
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
    timeoutMs: 20_000,
  });
  if (body.ok === false) {
    throw new Error(typeof body.error === 'string' && body.error ? body.error : '操作失败');
  }
  return Object.hasOwn(body, 'result') ? body.result : body;
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'memory_index') {
    const qs = args.scope ? `?scope=${encodeURIComponent(String(args.scope))}` : '';
    return await callApi(`/api/memory/index${qs}`);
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
