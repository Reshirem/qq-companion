import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { serializeModelData } from './model-view.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.QQ_COMPANION_ROOT
  ? path.resolve(process.env.QQ_COMPANION_ROOT)
  : path.resolve(__dirname, '..', '..');
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

type McpContentBlock = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string };

const TOOLS: readonly McpToolDef[] = [
  {
    name: 'qq_status',
    description: '查询当前桌面 QQ 通道与只读历史库状态。本机登录号只属于角色；ownerQQ 是号主自己的另一个 QQ（仅用于 isOwner 认人，不是本登录号，也不是群主）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'qq_list_conversations',
    description: '列出当前 QQ 会话及未读/提醒数量。默认仅返回有未读或提醒的会话（onlyUnread=true），传 false 查看全部已允许会话。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'group', 'private'] },
        onlyUnread: { type: 'boolean' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_conversation_history',
    description:
      '按需读取目标 QQ 会话的消息历史（返回 at/ago、isOwner〔号主自己的另一个 QQ，即 ownerQQ，不是本登录号，也不是群主〕、isSelf、cards、forwardIds、replyTo、id:/seq: 及出场/提及人物的 people 画像字典）。推荐默认省略 count，系统会按未读量自动增量拉取并省略近期刚看过的重复消息与未变更人物画像；需要翻更早上下文时再传 count 或 messageId 或 includeSeen=true。读取最新页时自动标记已读。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '目标会话 key，格式 group:群号 或 private:QQ号' },
        messageId: { type: ['string', 'number'], description: '可选历史锚点：id:<QQ消息ID> 或 seq:<本地序号>' },
        count: { type: 'integer', minimum: 1, maximum: 500, description: '可选拉取条数；日常追新建议省略以走自动增量窗口' },
        reverseOrder: { type: 'boolean' },
        includeSeen: { type: 'boolean', description: '默认 false；传 true 可强制返回近期已读过的重复消息与完整 people 画像' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_message',
    description:
      '向指定 QQ 群或好友发送纯文本消息（禁止 Markdown）。群聊使用 replyToMessageId 时会自动 @ 被回复者并补空格，无需再重复填 atUserIds；仅在主动点名某人或引用甲同时想圈乙时传 atUserIds（最多 3 人，不支持 @全体，私聊不可用）；只发纯 @ 时 messages 可省略或留空。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '目标会话 key，格式 group:群号 或 private:QQ号' },
        messages: {
          description: '纯文本字符串，或多气泡数组（项可为字符串或 {text?, replyToMessageId?, atUserIds?, autoAtReply?}）；群聊传了 atUserIds 或 replyToMessageId 时可省略表示纯 @',
          oneOf: [
            { type: 'string' },
            {
              type: 'array',
              minItems: 1,
              items: {
                oneOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                      replyToMessageId: { type: ['string', 'number'] },
                      atUserIds: { type: 'array', items: { type: ['string', 'number'] }, maxItems: 3 },
                      atUserId: { type: ['string', 'number'] },
                      autoAtReply: { type: 'boolean' },
                    },
                    additionalProperties: false,
                  },
                ],
              },
            },
          ],
        },
        replyToMessageId: { type: ['string', 'number'], description: '可选回复引用定位（id: 或 seq:）；仅用于回复普通消息（群聊会自动引用并 @ 对方），不要对戳一戳等系统灰条使用' },
        atUserIds: {
          type: 'array',
          items: { type: ['string', 'number'] },
          maxItems: 3,
          description: '可选，仅群聊有效：要显式 @ 的群成员 QQ 号数组（1~3 人，禁 @全体）；与 replyToMessageId 同用时只按此列表 @',
        },
        atUserId: { type: ['string', 'number'], description: 'atUserIds 的单人简写别名（仅群聊有效）' },
        autoAtReply: { type: 'boolean', description: '群聊回复时是否自动 @ 被回复者，默认 true；传 false 可仅引用不 @' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_poke',
    description: '在指定 QQ 群或私聊中使用「戳一戳」（可自然反戳回应对方或当作小提醒，避免频繁连戳）。群聊必须传 targetUserId，私聊可省略。',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, targetUserId: { type: ['string', 'number'] } },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_group_members',
    description: '查询指定 QQ 群的成员列表（只读：userId、昵称、群名片），便于认人或 @ 某人。',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_message_images',
    description: '按需获取指定 QQ 消息里的图片、表情、动图拼图、卡片封面图或视频预览。返回图像与 imageRef；预览看不清小字时可用 qq_get_image_detail 读原图或局部裁剪。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        messageId: { type: ['string', 'number'], description: 'id:<QQ消息ID> 或 seq:<本地序号>' },
      },
      required: ['key', 'messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_image_detail',
    description: '按 imageRef 读取同一 QQ 会话中单张图片的校验原图（quality=original）或归一化 crop {x,y,width,height} 局部裁剪，不隐式降清。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        imageRef: { type: 'string', minLength: 1 },
        quality: { type: 'string', enum: ['preview', 'original'] },
        crop: {
          type: 'object',
          properties: {
            x: { type: 'number', minimum: 0, maximum: 1 },
            y: { type: 'number', minimum: 0, maximum: 1 },
            width: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
            height: { type: 'number', exclusiveMinimum: 0, maximum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
        },
      },
      required: ['key', 'imageRef'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_message_video',
    description: '按需抽帧查看指定 QQ 消息或转发中的视频画面拼图（仅画面不含音频）。支持传 startSec/endSec/frames 细看局部片段。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        messageId: { type: ['string', 'number'] },
        videoRef: { type: 'string' },
        startSec: { type: 'number', minimum: 0 },
        endSec: { type: 'number', exclusiveMinimum: 0 },
        frames: { type: 'integer', minimum: 1, maximum: 36 },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_forward_msg',
    description: '展开当前会话中的合并转发消息（原样传 forwardIds 里的 native:...），返回消息列表、内嵌卡片与最多 5 张转发内图片预览。',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, id: { type: 'string', minLength: 1 } },
      required: ['key', 'id'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_list_stickers',
    description: '按想表达的情绪/关键词检索已安装的商城表情包候选（返回 id、名称、描述与标签）；可先用 qq_get_sticker_image 看图再用 qq_send_sticker 发送。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '想表达的情绪或关键词，留空列出已安装表情' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_sticker_image',
    description: '查看指定商城表情（stickerId）的实际画面（动图自动抽帧拼图）。',
    inputSchema: {
      type: 'object',
      properties: { stickerId: { type: 'string', minLength: 1 } },
      required: ['stickerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_send_sticker',
    description: '向指定 QQ 会话单独发送一张已安装的商城表情（原样传 qq_list_stickers 返回的 stickerId），原生商城大表情优先，不附带 @ 或额外正文。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        stickerId: { type: 'string', minLength: 1 },
        replyToMessageId: { type: ['string', 'number'] },
      },
      required: ['key', 'stickerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'qq_get_person',
    description: '按 QQ 号（userId）或关键词（常用称呼、外号、群名片、关系、印象）查询本地人物画像库；都不传时列出已建档熟人。读历史时已自动在响应外层附带 people 字典，本工具用于主动反查某人或按外号找人。',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: ['string', 'number'], description: '精确查询的 QQ 号' },
        query: { type: 'string', description: '按称呼、外号、群名片、关系或印象模糊查找' },
        key: { type: 'string', description: '可选，限定在某个群出现过的人物（group:群号）' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'qq_update_person',
    description: '按稳定 QQ 号（userId）记录或补充某人的人物画像：常用称呼（name）、外号（addAliases/removeAliases）、关系定位（relation）与一两句稳定印象（impression）。仅记录跨场合可识别的「他是谁」（不写具体私聊隐私）；号主已锁定的字段不会被覆盖。',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: ['string', 'number'], description: '目标人物的 QQ 号' },
        name: { type: 'string', maxLength: 40, description: '常用称呼（留空串可清空未锁定称呼）' },
        addAliases: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '要追加的外号或常被大家喊的名字',
        },
        removeAliases: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: '要移除的过时或误记外号（未锁定时生效）',
        },
        relation: { type: 'string', maxLength: 120, description: '简短关系定位（如“哥哥的好友”“群里画师”）' },
        impression: { type: 'string', maxLength: 300, description: '一两句稳定人物印象（爱好、设定、说话风格等；勿塞私聊秘密）' },
      },
      required: ['userId'],
      additionalProperties: false,
    },
  },
];

function readConfigRaw(): Record<string, unknown> {
  try {
    let raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function getApiBase(): string {
  const envPort = Number(process.env.QQ_COMPANION_PORT);
  const cfgPort = Number(readConfigRaw().port);
  const port = Number.isInteger(envPort) && envPort > 0 ? envPort : (Number.isInteger(cfgPort) && cfgPort > 0 ? cfgPort : 3200);
  return `http://127.0.0.1:${port}`;
}

function getConsoleToken(): string {
  const configured = String(readConfigRaw().consoleToken ?? '').trim();
  if (TOKEN_RE.test(configured)) return configured;
  try {
    const token = fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
    if (TOKEN_RE.test(token)) return token;
  } catch {}
  return '';
}

async function callApi(apiPath: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const token = getConsoleToken();
  const res = await fetch(`${getApiBase()}${apiPath}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof body.error === 'string' && body.error ? body.error : `HTTP ${res.status}`);
  return body;
}

function formatImageBlocks(images: Array<Record<string, unknown>>, header: string): McpContentBlock[] {
  const blocks: McpContentBlock[] = [];
  const lines: string[] = [header];
  for (const img of images) {
    const meta: Record<string, unknown> = {};
    for (const k of ['kind', 'imageRef', 'videoRef', 'representation', 'width', 'height', 'originalWidth', 'originalHeight', 'originalAvailable', 'canFetchOriginal', 'duration', 'frameCount', 'sheetCount', 'fallbackCover']) {
      if (img[k] !== undefined && img[k] !== null) meta[k] = img[k];
    }
    const sheets = Array.isArray(img.sheets) ? (img.sheets as Array<Record<string, unknown>>) : [];
    lines.push(`[#${img.index ?? ''} ${img.text ?? ''}] ${serializeModelData(meta)}`.trim());
    if (sheets.length > 1) {
      for (const s of sheets) {
        if (s.text) lines.push(String(s.text));
        if (typeof s.data === 'string' && typeof s.mimeType === 'string') {
          blocks.push({ type: 'image', mimeType: s.mimeType, data: s.data });
        }
      }
    } else if (typeof img.data === 'string' && typeof img.mimeType === 'string') {
      blocks.push({ type: 'image', mimeType: img.mimeType, data: img.data });
    }
  }
  blocks.unshift({ type: 'text', text: lines.join('\n') });
  return blocks;
}

async function executeTool(name: string, args: Record<string, unknown>): Promise<{ content: McpContentBlock[]; isError?: boolean }> {
  if (name === 'qq_status') {
    return { content: [{ type: 'text', text: serializeModelData(await callApi('/api/qq/status')) }] };
  }
  if (name === 'qq_list_conversations') {
    const qs = new URLSearchParams();
    if (args.kind) qs.set('kind', String(args.kind));
    if (args.onlyUnread !== undefined) qs.set('onlyUnread', args.onlyUnread ? 'true' : 'false');
    if (args.offset != null) qs.set('offset', String(args.offset));
    if (args.limit != null) qs.set('limit', String(args.limit));
    return { content: [{ type: 'text', text: serializeModelData(await callApi(`/api/qq/conversations${qs.size ? `?${qs}` : ''}`)) }] };
  }
  if (name === 'qq_get_conversation_history') {
    const qs = new URLSearchParams({ key: String(args.key ?? '') });
    if (args.messageId != null && String(args.messageId).trim() !== '') qs.set('messageId', String(args.messageId));
    if (args.count != null) qs.set('count', String(args.count));
    if (args.reverseOrder !== undefined) qs.set('reverseOrder', args.reverseOrder ? 'true' : 'false');
    if (args.includeSeen === true) qs.set('includeSeen', 'true');
    return { content: [{ type: 'text', text: serializeModelData(await callApi(`/api/qq/history?${qs}`)) }] };
  }
  if (name === 'qq_send_message') {
    const data = await callApi('/api/qq/send', { method: 'POST', body: JSON.stringify(args) }, 60_000);
    return { content: [{ type: 'text', text: serializeModelData(data) }] };
  }
  if (name === 'qq_send_poke') {
    const data = await callApi('/api/qq/poke', { method: 'POST', body: JSON.stringify(args) });
    return { content: [{ type: 'text', text: serializeModelData(data) }] };
  }
  if (name === 'qq_get_group_members') {
    const qs = new URLSearchParams({ key: String(args.key ?? '') });
    if (args.limit != null) qs.set('limit', String(args.limit));
    return { content: [{ type: 'text', text: serializeModelData(await callApi(`/api/qq/members?${qs}`)) }] };
  }
  if (name === 'qq_get_message_images') {
    const qs = new URLSearchParams({ key: String(args.key ?? ''), messageId: String(args.messageId ?? '') });
    const data = await callApi(`/api/qq/media/images?${qs}`, {}, 120_000);
    const images = Array.isArray(data.images) ? (data.images as Array<Record<string, unknown>>) : [];
    if (!images.length) return { content: [{ type: 'text', text: `消息 ${args.messageId} 无可返回媒体：${data.note ?? ''}` }] };
    return { content: formatImageBlocks(images, `消息 ${args.messageId} 媒体内容（${images.length} 项）：`) };
  }
  if (name === 'qq_get_image_detail') {
    const data = await callApi('/api/qq/media/detail', { method: 'POST', body: JSON.stringify(args) }, 120_000);
    const images = Array.isArray(data.images) ? (data.images as Array<Record<string, unknown>>) : [];
    return { content: formatImageBlocks(images, '图片原图/裁剪详情：') };
  }
  if (name === 'qq_get_message_video') {
    const data = await callApi('/api/qq/media/video', { method: 'POST', body: JSON.stringify(args) }, 180_000);
    const vid = (data.video ?? {}) as Record<string, unknown>;
    return { content: formatImageBlocks([vid], '视频抽帧结果：') };
  }
  if (name === 'qq_get_forward_msg') {
    const qs = new URLSearchParams({ key: String(args.key ?? ''), id: String(args.id ?? '') });
    const data = await callApi(`/api/qq/forward?${qs}`, {}, 120_000);
    const inlineImages = Array.isArray(data.inlineImages) ? (data.inlineImages as Array<Record<string, unknown>>) : [];
    const textPayload = { key: data.key, id: data.id, total: data.total, truncated: data.truncated, messages: data.messages };
    const blocks: McpContentBlock[] = [{ type: 'text', text: serializeModelData(textPayload) }];
    if (inlineImages.length) blocks.push(...formatImageBlocks(inlineImages, `合并转发内图预览（${inlineImages.length} 张）：`));
    return { content: blocks };
  }
  if (name === 'qq_list_stickers') {
    const qs = new URLSearchParams();
    if (args.query) qs.set('query', String(args.query));
    if (args.limit != null) qs.set('limit', String(args.limit));
    return { content: [{ type: 'text', text: serializeModelData(await callApi(`/api/qq/stickers/search${qs.size ? `?${qs}` : ''}`)) }] };
  }
  if (name === 'qq_get_sticker_image') {
    const qs = new URLSearchParams({ stickerId: String(args.stickerId ?? '') });
    const data = await callApi(`/api/qq/stickers/image?${qs}`, {}, 60_000);
    const st = (data.sticker ?? {}) as Record<string, unknown>;
    const blocks: McpContentBlock[] = [
      { type: 'text', text: `商城表情 ${st.id ?? args.stickerId}（${st.packName ?? ''} / ${st.desc ?? ''}）${data.note ? `：${data.note}` : ''}` },
    ];
    if (typeof data.data === 'string' && typeof data.mimeType === 'string') {
      blocks.push({ type: 'image', mimeType: data.mimeType, data: data.data });
    }
    return { content: blocks };
  }
  if (name === 'qq_send_sticker') {
    const data = await callApi('/api/qq/stickers/send', { method: 'POST', body: JSON.stringify(args) }, 60_000);
    return { content: [{ type: 'text', text: serializeModelData(data) }] };
  }
  if (name === 'qq_get_person') {
    const qs = new URLSearchParams({ mode: 'agent' });
    if (args.userId != null && String(args.userId).trim() !== '') qs.set('userId', String(args.userId).trim());
    if (typeof args.query === 'string' && args.query.trim()) qs.set('q', args.query.trim());
    if (typeof args.key === 'string' && args.key.trim()) qs.set('key', args.key.trim());
    if (args.limit != null) qs.set('limit', String(args.limit));
    return { content: [{ type: 'text', text: serializeModelData(await callApi(`/api/people?${qs}`)) }] };
  }
  if (name === 'qq_update_person') {
    const data = await callApi('/api/people/agent-upsert', { method: 'POST', body: JSON.stringify(args) });
    return { content: [{ type: 'text', text: serializeModelData(data) }] };
  }
  throw new Error(`未知 QQ 工具：${name}`);
}

function sendFrame(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

async function handleRequest(msg: Record<string, unknown>): Promise<void> {
  const id = msg.id;
  const method = String(msg.method ?? '');
  const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
  if (id === undefined || id === null) return;

  if (method === 'initialize') {
    sendFrame({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'qq', version: '0.2.0' },
      },
    });
    return;
  }
  if (method === 'ping') { sendFrame({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') {
    sendFrame({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    const toolName = String(params.name ?? '');
    const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    try {
      const result = await executeTool(toolName, toolArgs);
      sendFrame({ jsonrpc: '2.0', id, result });
    } catch (err) {
      sendFrame({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `调用失败：${err instanceof Error ? err.message : String(err)}` }], isError: true },
      });
    }
    return;
  }
  sendFrame({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    void handleRequest(JSON.parse(trimmed) as Record<string, unknown>);
  } catch {}
});
