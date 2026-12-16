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
    description:
      '联网搜索最新资料、新闻、攻略、梗或百科信息（后台已按配置自动优先 Tavily → DeepSeek → Bing 路由并控制返回精简度，直接调用即可）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 300, description: '搜索关键词或自然语言问题' },
        maxResults: { type: 'integer', minimum: 1, maximum: 10, description: '可选，默认 5 条' },
        topic: { type: 'string', enum: ['general', 'news'], description: '默认 general；查近期新闻时可传 news' },
        timeRange: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: '可选时效过滤（Tavily 支持）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'web_fetch',
    description:
      '读取指定公网网页链接（http/https）的精简正文，适合打开群友分享的链接或搜索结果里的具体页面；遇到动态渲染或反爬页会自动走 Tavily 提取。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 8, description: '目标公网网页 URL（http:// 或 https://）' },
        maxChars: { type: 'integer', minimum: 500, maximum: 12000, description: '可选最大返回字数，默认 5000' },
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
      timeoutMs: 45_000,
    });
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
