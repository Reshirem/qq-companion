import { defaultPolicy, scenes, sceneConfig, withRouting } from '../runtime/routing-config.ts';
import { resolveRequestTrust } from './mcp-context.ts';
import { MAX_TOOL_TEXT_CHARS } from '../runtime/mcp-client.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  normalizeProviderWireApi,
  saveConfig,
  type CompanionConfig,
  type LlmProviderConfig,
  type LlmProviderPreset,
  type QQRemindersConfig,
} from '../config.ts';
import type { QQChannel } from '../qq/channel.ts';
import { syncManagedGrokModelConfig } from '../runtime/grok-acp.ts';
import {
  clearProviderModelsCache,
  listProviderModels,
  resolveProviderModelMeta,
  resolveProviderKeyInfo,
} from '../runtime/llm-providers.ts';
import type { AttentionScheduler } from '../scheduler/attention.ts';
import type { DecisionGate } from '../scheduler/decision-gate.ts';

export interface QQRouteContext {
  rootDir: string;
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  qqChannel?: QQChannel;
  scheduler?: AttentionScheduler;
  decisionGate?: DecisionGate;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const VALID_PRESETS = new Set<LlmProviderPreset>(['opencode-go', 'opencode-console', 'custom']);

function parseQQIdList(input: unknown): string[] {
  const parts = Array.isArray(input)
    ? input.map((v) => String(v ?? ''))
    : typeof input === 'string'
      ? input.split(/[\s,，;；]+/)
      : [];
  const out: string[] = [];
  for (const raw of parts) {
    const id = raw.trim();
    if (!id) continue;
    if (!/^[1-9]\d{4,19}$/.test(id)) throw new Error(`无效的 QQ/群号：${id}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function parseKeywords(input: unknown): string[] {
  const parts = Array.isArray(input)
    ? input.map((v) => String(v ?? ''))
    : typeof input === 'string'
      ? input.split(/[\r\n,，]+/)
      : [];
  const out: string[] = [];
  for (const raw of parts) {
    const w = raw.trim().normalize('NFKC');
    if (!w) continue;
    if (w.length < 2 || w.length > 64) throw new Error(`关键词长度需在 2～64 字符之间：${w}`);
    if (!out.includes(w)) out.push(w);
    if (out.length >= 50) break;
  }
  return out;
}

function validateUrlOrEmpty(raw: unknown, label: string): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${label}不是有效的 URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${label}仅支持 http/https`);
  if (u.username || u.password) throw new Error(`${label}不允许嵌入账号密码`);
  return s;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}


/** Safe provider view for WebUI: never echoes raw apiKey. */
export function serializeSafeProviders(cfg: CompanionConfig): Array<Record<string, unknown>> {
  return cfg.llmProviders.providers.map((p) => {
    const info = resolveProviderKeyInfo(p);
    return {
      id: p.id,
      enabled: p.enabled !== false,
      name: p.name,
      preset: p.preset,
      wireApi: normalizeProviderWireApi(p.wireApi, 'openai-completions'),
      baseUrl: p.baseUrl,
      systemOneUrl: p.systemOneUrl,
      apiKeyEnv: p.apiKeyEnv,
      hasApiKey: Boolean(info.key),
      keySource: info.source,
      matchedEnv: info.matchedEnv,
      hasSavedConfigKey: Boolean(p.apiKey.trim()),
    };
  });
}

export async function handleQQRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: QQRouteContext,
): Promise<boolean> {
  const { pathname } = url;

  if (pathname.startsWith('/api/qq/')) {
    const { actor, trustTier, sourceScope } = resolveRequestTrust(req, ctx.scheduler);
    const delegateAudio = actor === 'delegate' && req.method === 'POST' && pathname === '/api/qq/media/audio';
    if (!['foreground', 'webui'].includes(actor) && pathname !== '/api/qq/history-readonly' && !delegateAudio) {
      ctx.sendJson(res, 403, { error: '后台只可无痕查阅 QQ' });
      return true;
    }
    if (!ctx.qqChannel) {
      ctx.sendJson(res, 503, { error: 'QQ 通道未初始化' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/status') {
      ctx.sendJson(res, 200, ctx.qqChannel.getStatus());
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/config') {
      const body = await ctx.readJsonBody(req);
      const cfg = ctx.getConfig();
      const prevQQ = cfg.qq;
      let voiceMode = prevQQ.voiceMode;
      if (body.voiceMode !== undefined) {
        if (actor !== 'webui') {
          ctx.sendJson(res, 403, { error: '仅控制台可设置语音模式' });
          return true;
        }
        if (body.voiceMode !== 'local' && body.voiceMode !== 'auto' && body.voiceMode !== 'direct') {
          ctx.sendJson(res, 400, { error: 'voiceMode 仅支持 local、auto 或 direct' });
          return true;
        }
        voiceMode = body.voiceMode;
      }
      const ownerRaw = body.ownerQQ !== undefined ? String(body.ownerQQ ?? '').trim() : prevQQ.ownerQQ;
      if (ownerRaw && !/^[1-9]\d{4,19}$/.test(ownerRaw)) {
        ctx.sendJson(res, 400, { error: `ownerQQ 格式无效：${ownerRaw}` });
        return true;
      }
      const allowObj = (body.allow && typeof body.allow === 'object' ? body.allow : {}) as Record<string, unknown>;
      const denyObj = (body.deny && typeof body.deny === 'object' ? body.deny : {}) as Record<string, unknown>;
      const remObj = (body.reminders && typeof body.reminders === 'object' ? body.reminders : {}) as Record<string, unknown>;

      const nextReminders: QQRemindersConfig = { ...prevQQ.reminders };
      for (const k of Object.keys(nextReminders) as Array<keyof QQRemindersConfig>) {
        if (typeof remObj[k] === 'boolean') nextReminders[k] = remObj[k] as boolean;
      }

      const nextQQ = {
        ...prevQQ,
        voiceMode,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : prevQQ.enabled,
        ntqqStateDir: typeof body.ntqqStateDir === 'string' && body.ntqqStateDir.trim()
          ? body.ntqqStateDir.trim()
          : prevQQ.ntqqStateDir,
        ownerQQ: ownerRaw,
        allow: {
          groups: allowObj.groups !== undefined ? parseQQIdList(allowObj.groups) : prevQQ.allow.groups,
          private: allowObj.private !== undefined ? parseQQIdList(allowObj.private) : prevQQ.allow.private,
        },
        deny: {
          groups: denyObj.groups !== undefined ? parseQQIdList(denyObj.groups) : prevQQ.deny.groups,
          private: denyObj.private !== undefined ? parseQQIdList(denyObj.private) : prevQQ.deny.private,
        },
        allowAllWhenEmpty: typeof body.allowAllWhenEmpty === 'boolean'
          ? body.allowAllWhenEmpty
          : prevQQ.allowAllWhenEmpty,
        attentionKeywords: body.attentionKeywords !== undefined
          ? parseKeywords(body.attentionKeywords)
          : prevQQ.attentionKeywords,
        sendDelayPerCharMs: body.sendDelayPerCharMs !== undefined
          ? clampInt(body.sendDelayPerCharMs, prevQQ.sendDelayPerCharMs, 0, 500)
          : prevQQ.sendDelayPerCharMs,
        cardSignUrl: body.cardSignUrl !== undefined
          ? validateUrlOrEmpty(body.cardSignUrl, '卡片签名服务地址')
          : prevQQ.cardSignUrl,
        reminders: nextReminders,
      };

      const nextCfg: CompanionConfig = { ...cfg, qq: nextQQ };
      ctx.setConfig(nextCfg);
      saveConfig(ctx.rootDir, nextCfg);

      const dirChanged = nextQQ.ntqqStateDir !== prevQQ.ntqqStateDir;
      let lifecycleError = '';
      try {
        await ctx.qqChannel.syncLifecycle(dirChanged);
      } catch (err) {
        lifecycleError = err instanceof Error ? err.message : String(err);
      }
      ctx.sendJson(res, 200, {
        ok: true,
        qq: ctx.qqChannel.getStatus(),
        qqConfig: nextQQ,
        ...(lifecycleError ? { warning: lifecycleError } : {}),
      });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/history-readonly') {
      const body = await ctx.readJsonBody(req);
      if (trustTier === 'external' && (!sourceScope || body.key !== sourceScope)) {
        ctx.sendJson(res, 403, { error: '仅能查阅来源会话' });
        return true;
      }
      const data = await ctx.qqChannel.inspectHistoryReadonly({
        key: String(body.key ?? ''),
        afterUnixSec: body.afterUnixSec != null ? Number(body.afterUnixSec) : undefined,
        anchorMessageId: body.anchorMessageId != null ? String(body.anchorMessageId) : undefined,
        count: body.count != null ? Number(body.count) : undefined,
        reverseOrder: body.reverseOrder == null ? undefined : Boolean(body.reverseOrder),
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/reconnect') {
      await ctx.qqChannel.syncLifecycle(true);
      ctx.sendJson(res, 200, { ok: true, qq: ctx.qqChannel.getStatus() });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/conversations') {
      const onlyUnreadParam = url.searchParams.get('onlyUnread');
      ctx.sendJson(
        res,
        200,
        ctx.qqChannel.listConversations({
          kind: url.searchParams.get('kind') || undefined,
          onlyUnread: onlyUnreadParam === null ? true : onlyUnreadParam !== 'false',
          offset: url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined,
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
        }),
      );
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/history') {
      const key = (url.searchParams.get('key') || '').trim();
      const reverseParam = url.searchParams.get('reverseOrder');
      const includeSeenParam = url.searchParams.get('includeSeen');
      const query = {
        key,
        messageId: url.searchParams.get('messageId') || undefined,
        count: url.searchParams.get('count') ? Number(url.searchParams.get('count')) : undefined,
        reverseOrder: reverseParam === null ? true : reverseParam !== 'false',
        includeSeen: includeSeenParam === 'true',
      };
      const recall = actor === 'foreground' && key !== sourceScope;
      const turn = actor === 'foreground' && !recall && !query.messageId ? ctx.scheduler?.getSendTurn?.() : undefined;
      const page = await ctx.qqChannel.getHistory({ ...query, recall });
      const explicit = Number.isFinite(query.count) && Number(query.count) > 0;
      const current = turn && ctx.scheduler?.withDrawingContext?.(key, turn, page, explicit ? MAX_TOOL_TEXT_CHARS : undefined);
      ctx.sendJson(res, 200, current ?? page);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/send') {
      const body = await ctx.readJsonBody(req);
      const allowedKeys = new Set(['key', 'messages', 'replyToMessageId', 'atUserIds', 'atUserId', 'autoAtReply', 'retryId']);
      const unknownKeys = Object.keys(body).filter((k) => !allowedKeys.has(k));
      if (unknownKeys.length) {
        ctx.sendJson(res, 400, { error: `不支持的发送参数：${unknownKeys.join(', ')}` });
        return true;
      }
      const confirm = actor === 'foreground' ? ctx.scheduler?.textReceipt?.(String(body.key ?? '')) : undefined;
      const data = await ctx.qqChannel.sendMessage({
        sendTurn: actor === 'foreground' ? ctx.scheduler?.getSendTurn?.() : undefined,
        retryId: body.retryId == null ? undefined : String(body.retryId),
        onFirstReceipt: confirm,
        key: String(body.key ?? ''),
        messages: body.messages,
        replyToMessageId: body.replyToMessageId != null ? (body.replyToMessageId as string | number) : undefined,
        atUserIds: body.atUserIds,
        atUserId: body.atUserId as string | number | null | undefined,
        autoAtReply: typeof body.autoAtReply === 'boolean' ? body.autoAtReply : undefined,
      });
      confirm?.();
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/friend-requests') {
      const data = await ctx.qqChannel.listFriendRequests();
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/friend-request/handle') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.qqChannel.handleFriendRequest({
        flag: typeof body.flag === 'string' ? body.flag : undefined,
        userId: body.userId != null ? String(body.userId) : undefined,
        approve: typeof body.approve === 'boolean' ? body.approve : undefined,
        remark: typeof body.remark === 'string' ? body.remark : undefined,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/group-invites') {
      const data = await ctx.qqChannel.listGroupInvites();
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/group-invite/handle') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.qqChannel.handleGroupInvite({
        flag: typeof body.flag === 'string' ? body.flag : undefined,
        groupId: body.groupId != null ? String(body.groupId) : undefined,
        approve: typeof body.approve === 'boolean' ? body.approve : undefined,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/poke') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.qqChannel.sendPoke({
        key: String(body.key ?? ''),
        targetUserId: body.targetUserId as string | number | undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    return false;
  }

  if (pathname === '/api/providers/models' && req.method === 'GET') {
    const cfg = ctx.getConfig();
    const id = String(url.searchParams.get('id') ?? '').trim().toLowerCase();
    if (!id) {
      ctx.sendJson(res, 400, { error: '请指定供应商 id' });
      return true;
    }
    const provider = cfg.llmProviders.providers.find((p) => p.id === id);
    if (!provider) {
      ctx.sendJson(res, 404, { error: `未找到供应商「${id}」` });
      return true;
    }
    if (provider.enabled === false) {
      ctx.sendJson(res, 400, { error: '供应商已停用' });
      return true;
    }
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const result = await listProviderModels(provider, forceRefresh);
    ctx.sendJson(res, 200, { ...result, providerId: provider.id });
    return true;
  }

  if (pathname === '/api/providers' && req.method === 'POST') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const id = String(body.id ?? '').trim().toLowerCase();
    if (!id || !SLUG_RE.test(id)) {
      ctx.sendJson(res, 400, { error: '供应商 ID 仅允许小写字母/数字开头，含字母数字点下划线横线（≤64位）' });
      return true;
    }
    const presetRaw = String(body.preset ?? 'custom').trim() as LlmProviderPreset;
    if (!VALID_PRESETS.has(presetRaw)) {
      ctx.sendJson(res, 400, { error: `不支持的供应商预设：${presetRaw}` });
      return true;
    }
    const name = String(body.name ?? '').trim().slice(0, 80) || id;
    const baseUrl = presetRaw === 'custom' ? validateUrlOrEmpty(body.baseUrl, 'OpenAI 兼容地址') : '';
    const systemOneUrl = presetRaw === 'custom' ? validateUrlOrEmpty(body.systemOneUrl, 'System One 地址') : '';
    if (presetRaw === 'custom' && !baseUrl && !systemOneUrl) {
      ctx.sendJson(res, 400, { error: '自定义供应商至少需要填写 OpenAI 兼容地址或 System One 地址之一' });
      return true;
    }
    const apiKeyEnv = String(body.apiKeyEnv ?? '').trim();
    if (apiKeyEnv && !ENV_RE.test(apiKeyEnv)) {
      ctx.sendJson(res, 400, { error: `环境变量名无效：${apiKeyEnv}` });
      return true;
    }

    const existing = cfg.llmProviders.providers.find((p) => p.id === id);
    if (existing && body.createOnly === true) {
      ctx.sendJson(res, 409, { error: '供应商 ID 已存在，请更换 ID 或选择已有供应商进行编辑' });
      return true;
    }
    const newApiKey = String(body.apiKey ?? '').trim();
    const clearApiKey = body.clearApiKey === true;
    const finalKey = clearApiKey ? '' : (newApiKey || existing?.apiKey || '');

    const nextEntry: LlmProviderConfig = {
      id,
      enabled:typeof body.enabled === 'boolean' ? body.enabled : existing?.enabled !== false,
      name,
      preset: presetRaw,
      wireApi: presetRaw === 'custom'
        ? normalizeProviderWireApi(body.wireApi, existing?.wireApi ?? 'openai-completions')
        : 'openai-completions',
      baseUrl,
      systemOneUrl,
      apiKey: finalKey,
      apiKeyEnv: apiKeyEnv || (presetRaw === 'custom' ? '' : 'OPENCODE_API_KEY'),
    };
    const nextList = existing
      ? cfg.llmProviders.providers.map((p) => (p.id === id ? nextEntry : p))
      : [...cfg.llmProviders.providers, nextEntry];

    const nextCfg: CompanionConfig = { ...cfg, llmProviders: { providers: nextList } };
    saveConfig(ctx.rootDir, nextCfg);
    ctx.setConfig(nextCfg);
    clearProviderModelsCache(id);
    const foreground = nextCfg.brain.foreground;
    if (nextEntry.enabled && foreground.engine === 'grok' && foreground.providerId === id && foreground.model) {
      try {
        const meta = await resolveProviderModelMeta(nextEntry, foreground.model);
        if (ctx.getConfig().brain.foreground === foreground) {
          syncManagedGrokModelConfig({ provider: nextEntry, modelId: foreground.model, meta });
        }
      } catch (err) {
        console.warn(`[providers] 同步主会话 ~/.grok/config.toml 模型块失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    ctx.sendJson(res, 200, { ok: true, providers: serializeSafeProviders(nextCfg) });
    return true;
  }

  if (pathname === '/api/providers/delete' && req.method === 'POST') {
    const body = await ctx.readJsonBody(req);
    const cfg = ctx.getConfig();
    const id = String(body.id ?? '').trim().toLowerCase();
    if (!id) {
      ctx.sendJson(res, 400, { error: '请指定要删除的供应商 ID' });
      return true;
    }
    if (cfg.llmProviders.providers.length <= 1) {
      ctx.sendJson(res, 400, { error: '至少保留一个供应商配置' });
      return true;
    }
    if (scenes.some(scene => {
      const route = sceneConfig(cfg,scene);
      return route.resolved.providerId === id || route.fallbacks.some(item=>item.profile.providerId === id);
    })) {
      ctx.sendJson(res, 400, { error: `供应商「${id}」仍被场景的主选或备用引用，请先切换后再删除` });
      return true;
    }
    const nextList = cfg.llmProviders.providers.filter((p) => p.id !== id);
    const nextCfg: CompanionConfig = { ...cfg, llmProviders: { providers: nextList } };
    saveConfig(ctx.rootDir, nextCfg);
    ctx.setConfig(nextCfg);
    clearProviderModelsCache(id);
    ctx.sendJson(res, 200, { ok: true, providers: serializeSafeProviders(nextCfg) });
    return true;
  }

  if (pathname.startsWith('/api/scheduler/')) {
    if (!ctx.scheduler) {
      ctx.sendJson(res, 503, { error: '注意调度器未初始化' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/scheduler/status') {
      ctx.sendJson(res, 200, ctx.scheduler.getStatus());
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/scheduler/sleep') {
      const body = await ctx.readJsonBody(req);
      const status = ctx.scheduler.setSleeping(Boolean(body.sleeping));
      ctx.sendJson(res, 200, { ok: true, scheduler: status });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/scheduler/retry') {
      const status = ctx.scheduler.clearBackoff({ flushNow: true });
      ctx.sendJson(res, 200, { ok: true, scheduler: status });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/scheduler/gate/test') {
      if (!ctx.decisionGate) {
        ctx.sendJson(res, 503, { error: '决策守门员未初始化' });
        return true;
      }
      const body = await ctx.readJsonBody(req);
      const result = await ctx.decisionGate.testConnectivity({
        providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : undefined,
      });
      ctx.sendJson(res, 200, result);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/scheduler/gate') {
      const body = await ctx.readJsonBody(req);
      const cfg = ctx.getConfig();
      const gate = { ...cfg.decisionGate };
      if (typeof body.enabled === 'boolean') gate.enabled = body.enabled;
      if (typeof body.dryRun === 'boolean') gate.dryRun = body.dryRun;
      if (typeof body.providerId === 'string' && body.providerId.trim()) {
        gate.providerId = body.providerId.trim().toLowerCase();
      }
      if (typeof body.model === 'string' && body.model.trim()) gate.model = body.model.trim().slice(0, 120);
      if (typeof body.fallbackModel === 'string') gate.fallbackModel = body.fallbackModel.trim().slice(0, 120);
      if (body.ignoreConfidence !== undefined) {
        const n = Number(body.ignoreConfidence);
        if (Number.isFinite(n)) gate.ignoreConfidence = Math.max(0.4, Math.min(0.99, n));
      }
      if (body.contextMessages !== undefined) gate.contextMessages = clampInt(body.contextMessages, gate.contextMessages, 3, 30);
      if (body.timeoutMs !== undefined) gate.timeoutMs = clampInt(body.timeoutMs, gate.timeoutMs, 1000, 30_000);
      if (typeof body.includeImages === 'boolean') gate.includeImages = body.includeImages;
      if (typeof body.ignoreIdleLoneSticker === 'boolean') gate.ignoreIdleLoneSticker = body.ignoreIdleLoneSticker;
      if (typeof body.useBaseRoleCard === 'boolean') gate.useBaseRoleCard = body.useBaseRoleCard;
      if (typeof body.roleWakeHint === 'string') gate.roleWakeHint = body.roleWakeHint.trim().slice(0, 600);

      const reminders = { ...cfg.qq.reminders };
      if (typeof body.groupActivity === 'boolean') reminders.groupActivity = body.groupActivity;

      const sched = { ...cfg.scheduler };
      if (body.hotWindowMs !== undefined) sched.hotWindowMs = clampInt(body.hotWindowMs, sched.hotWindowMs, 30_000, 1_800_000);
      if (body.hotDebounceMs !== undefined) sched.hotDebounceMs = clampInt(body.hotDebounceMs, sched.hotDebounceMs, 1_000, 60_000);
      if (body.hotExtendMs !== undefined) sched.hotExtendMs = clampInt(body.hotExtendMs, sched.hotExtendMs, 0, 30_000);
      if (body.hotMaxDebounceMs !== undefined) {
        sched.hotMaxDebounceMs = clampInt(body.hotMaxDebounceMs, sched.hotMaxDebounceMs, sched.hotDebounceMs, 120_000);
      }

      const sleepSchedule = { ...sched.sleepSchedule };
      if (body.sleepSchedule && typeof body.sleepSchedule === 'object') {
        const ss = body.sleepSchedule as Record<string, unknown>;
        const st = typeof ss.sleepTime === 'string' ? ss.sleepTime.trim() : sleepSchedule.sleepTime;
        const wt = typeof ss.wakeTime === 'string' ? ss.wakeTime.trim() : sleepSchedule.wakeTime;
        sleepSchedule.sleepTime = HHMM_RE.test(st) ? st : '';
        sleepSchedule.wakeTime = HHMM_RE.test(wt) ? wt : '';
        sleepSchedule.enabled =
          ss.enabled === true &&
          Boolean(sleepSchedule.sleepTime && sleepSchedule.wakeTime && sleepSchedule.sleepTime !== sleepSchedule.wakeTime);
      }
      sched.sleepSchedule = sleepSchedule;

      let nextCfg: CompanionConfig = {
        ...cfg,
        qq: { ...cfg.qq, reminders },
        scheduler: sched,
        decisionGate: gate,
      };
      const chain = cfg.brain.routes?.gate;
      if (chain && !chain.configError && (gate.providerId !== cfg.decisionGate.providerId ||
        gate.model !== cfg.decisionGate.model || typeof body.fallbackModel === 'string')) {
        const primary = sceneConfig(nextCfg, 'gate').resolved;
        const fallbacks = [...chain.fallbacks];
        // A legacy client can edit only its own same-provider shortcut.
        if (typeof body.fallbackModel === 'string') {
          const previous = fallbacks[0]?.profile.providerId === primary.providerId ? fallbacks.shift() : undefined;
          if (gate.fallbackModel && gate.fallbackModel !== primary.model) {
            fallbacks.unshift({
              profile: { ...primary, model: gate.fallbackModel },
              policy: previous?.policy ?? defaultPolicy,
            });
          }
        }
        try {
          nextCfg = withRouting(nextCfg, { scenes: { gate: { primary, fallbacks } } });
        } catch (error) {
          ctx.sendJson(res, 400, { error:(error as Error).message });
          return true;
        }
      }
      saveConfig(ctx.rootDir, nextCfg);
      ctx.setConfig(nextCfg);
      ctx.sendJson(res, 200, {
        ok: true,
        decisionGate: nextCfg.decisionGate,
        decisionBaseRole: ctx.decisionGate?.getBaseRoleSnapshot() ?? null,
        schedulerConfig: sched,
        scheduler: ctx.scheduler.getStatus(),
      });
      return true;
    }
    return false;
  }

  return false;
}
