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
    name: 'web_search',
    description: '联网搜索最新资料、新闻、攻略或百科信息。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 300, description: '搜索词或问题' },
        maxResults: { type: 'integer', minimum: 1, maximum: 10 },
        topic: { type: 'string', enum: ['general', 'news'] },
        timeRange: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'web_fetch',
    description: '读取公网正文和图片链接。看图片直链设 image=true。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 8, description: '网页 URL' },
        image: { type: 'boolean' },
        maxChars: { type: 'integer', minimum: 500, maximum: 12000 },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
];

async function executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'web_search') {
    const data = await callCompanionApi<Record<string, unknown>>('/api/web/search', {
      method: 'POST',
      body: args,
      timeoutMs: 45_000,
    });
    return data.result ?? data;
  }
  if (name === 'web_fetch') {
    const data = await callCompanionApi<Record<string, unknown>>('/api/web/fetch', {
      method: 'POST',
      body: args,
      timeoutMs: args.image ? 90_000 : 45_000,
    });
    if (args.image && data.image) return { content:[{type:'image', ...data.image}] };
    return data.result ?? data;
  }
  throw new Error(`未知联网工具：${name}`);
}

startStdioMcpServer({
  name: 'qq-companion-web',
  version: '0.2.0',
  tools: TOOLS,
  executeTool,
  errorPrefix: '联网工具失败：',
});
