import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { CompanionConfig } from '../config.ts';
import type { NormalizedCropRect } from '../media/detail.ts';
import type { MarketStickerStore } from '../qq/market-stickers.ts';
import type { QQCardService, SendQQCardParams } from '../qq/card-service.ts';
import type { QQMediaService } from '../qq/media-service.ts';

import { resolveRequestTrust } from './mcp-context.ts';

export interface MediaRouteContext {
  scheduler?: Parameters<typeof resolveRequestTrust>[1];
  getConfig: () => CompanionConfig;
  mediaService?: QQMediaService;
  cardService?: QQCardService;
  marketStickers?: MarketStickerStore;
  getMediaRoot?: () => string;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
}

export async function handleMediaRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: MediaRouteContext,
): Promise<boolean> {
  const { pathname } = url;

  if (pathname.startsWith('/api/market-stickers/')) {
    if (!ctx.marketStickers) {
      ctx.sendJson(res, 503, { error: '商城表情库未初始化' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/market-stickers/packs') {
      const mediaRoot = ctx.getMediaRoot?.() || '';
      const extraDirs = mediaRoot ? [path.join(mediaRoot, 'Emoji', 'marketface')] : [];
      ctx.sendJson(res, 200, {
        packs: ctx.marketStickers.listInstalledPacks(),
        localCandidateIds: ctx.marketStickers.listLocalCandidateIds(extraDirs),
      });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/market-stickers/lookup') {
      const q = url.searchParams.get('q') || '';
      const pack = await ctx.marketStickers.lookupPack(q);
      ctx.sendJson(res, 200, { ok: true, pack });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/market-stickers/preview') {
      const packId = url.searchParams.get('packId') || '';
      const faceId = url.searchParams.get('faceId') || '';
      const { buffer, mimeType } = await ctx.marketStickers.readPreviewBytes(packId, faceId);
      res.writeHead(200, { 'Content-Type': mimeType, 'Cache-Control': 'private, max-age=3600' });
      res.end(buffer);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/market-stickers/install') {
      const body = await ctx.readJsonBody(req);
      const pack = await ctx.marketStickers.installPack(String(body.packId ?? body.q ?? ''));
      ctx.sendJson(res, 200, { ok: true, pack });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/market-stickers/remove') {
      const body = await ctx.readJsonBody(req);
      const removed = ctx.marketStickers.removePack(String(body.packId ?? ''));
      ctx.sendJson(res, 200, { ok: true, removed });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/market-stickers/edit') {
      const body = await ctx.readJsonBody(req);
      const tags = Array.isArray(body.tags)
        ? body.tags.map(String)
        : typeof body.tags === 'string'
          ? body.tags.split(/[,，、\s]+/).filter(Boolean)
          : undefined;
      const item = ctx.marketStickers.updateStickerMeta(String(body.stickerId ?? ''), {
        desc: typeof body.desc === 'string' ? body.desc : undefined,
        usage: typeof body.usage === 'string' ? body.usage : undefined,
        tags,
      });
      ctx.sendJson(res, 200, { ok: true, item });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/market-stickers/annotate') {
      const body = await ctx.readJsonBody(req);
      const cfg = ctx.getConfig();
      const providerId = String(body.providerId ?? cfg.decisionGate.providerId).trim().toLowerCase();
      const model = String(body.model ?? 'gemini-4-argon').trim();
      const provider = cfg.llmProviders.providers.find((p) => p.id === providerId);
      if (!provider) {
        ctx.sendJson(res, 400, { error: `找不到供应商：${providerId}` });
        return true;
      }
      if (!model) {
        ctx.sendJson(res, 400, { error: '请指定支持视觉的模型 ID（例如 gemini-4-argon）' });
        return true;
      }
      const result = await ctx.marketStickers.annotatePackWithVision(String(body.packId ?? ''), provider, model);
      ctx.sendJson(res, 200, { ok: true, ...result });
      return true;
    }
    return false;
  }

  if (pathname.startsWith('/api/qq/cards/')) {
    if (!ctx.cardService) {
      ctx.sendJson(res, 503, { error: 'QQ 卡片服务未初始化' });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/cards/detail') {
      const cardIndexParam = url.searchParams.get('cardIndex');
      const includeRawParam = url.searchParams.get('includeRaw');
      const data = await ctx.cardService.getCardDetail({
        key: url.searchParams.get('key') || '',
        messageId: url.searchParams.get('messageId') || '',
        ...(cardIndexParam !== null && cardIndexParam !== '' ? { cardIndex: Number(cardIndexParam) } : {}),
        ...(includeRawParam !== null ? { includeRaw: includeRawParam !== 'false' } : {}),
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/cards/templates') {
      const includeSkeletonParam = url.searchParams.get('includeSkeleton');
      const scanHistoryParam = url.searchParams.get('scanHistory');
      const scanDaysParam = url.searchParams.get('scanDays');
      const limitParam = url.searchParams.get('limit');
      const data = await ctx.cardService.listCardTemplates({
        category: url.searchParams.get('category') || undefined,
        query: url.searchParams.get('query') || undefined,
        templateKey: url.searchParams.get('templateKey') || undefined,
        includeSkeleton: includeSkeletonParam === 'true',
        limit: limitParam ? Number(limitParam) : undefined,
        scanHistory: scanHistoryParam === 'true',
        scanDays: scanDaysParam ? Number(scanDaysParam) : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/cards/scan') {
      const body = await ctx.readJsonBody(req);
      const result = await ctx.cardService.scanHistoryCards({
        days: body.days != null ? Number(body.days) : undefined,
        limit: body.limit != null ? Number(body.limit) : undefined,
      });
      ctx.sendJson(res, 200, { ok: true, ...result });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/cards/send') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.cardService.sendCard(body as unknown as SendQQCardParams);
      ctx.sendJson(res, 200, data);
      return true;
    }
    return false;
  }

  if (
    pathname === '/api/qq/send-image' ||
    pathname.startsWith('/api/qq/media/') ||
    pathname === '/api/qq/forward' ||
    pathname === '/api/qq/members' ||
    pathname.startsWith('/api/qq/stickers/')
  ) {
    if (!ctx.mediaService || !ctx.marketStickers) {
      ctx.sendJson(res, 503, { error: 'QQ 媒体服务未初始化' });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/send-image') {
      const body = await ctx.readJsonBody(req);
      if (Object.keys(body).some(k => !['key', 'path', 'imageRef', 'quality', 'replyToMessageId'].includes(k))) {
        ctx.sendJson(res, 400, { error: '不支持的图片发送参数' });
        return true;
      }
      ctx.sendJson(res, 200, await ctx.mediaService.sendImage({
        key: String(body.key ?? ''), path: String(body.path ?? ''), imageRef: String(body.imageRef ?? ''),
        quality: String(body.quality ?? ''),
        replyToMessageId: body.replyToMessageId != null ? (body.replyToMessageId as string | number) : undefined,
      }));
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/media/local') {
      const body = await ctx.readJsonBody(req);
      ctx.sendJson(res, 200, await ctx.mediaService.viewLocalImage(String(body.path ?? '')));
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/media/images') {
      const data = await ctx.mediaService.getMessageImages({
        key: url.searchParams.get('key') || '',
        messageId: url.searchParams.get('messageId') || '',
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/media/detail') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.mediaService.getImageDetail({
        key: String(body.key ?? ''),
        imageRef: String(body.imageRef ?? ''),
        quality: body.quality === 'preview' ? 'preview' : 'original',
        crop: body.crop && typeof body.crop === 'object' ? (body.crop as NormalizedCropRect) : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/media/audio') {
      const { actor, sourceScope, trustTier } = resolveRequestTrust(req,ctx.scheduler);
      const body = await ctx.readJsonBody(req);
      const key = String(body.key ?? '');
      if (!['foreground','webui'].includes(actor) || (trustTier === 'external' && key !== sourceScope)) {
        ctx.sendJson(res,403,{error:'仅可听取来源会话语音'});
        return true;
      }
      ctx.sendJson(res,200,await ctx.mediaService.getMessageAudio({key,messageId:String(body.messageId ?? '')}));
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/media/video') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.mediaService.getMessageVideo({
        key: String(body.key ?? ''),
        messageId: body.messageId != null ? (body.messageId as string | number) : undefined,
        videoRef: typeof body.videoRef === 'string' ? body.videoRef : undefined,
        startSec: body.startSec != null ? Number(body.startSec) : undefined,
        endSec: body.endSec != null ? Number(body.endSec) : undefined,
        frames: body.frames != null ? Number(body.frames) : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/forward') {
      const data = await ctx.mediaService.getForwardMessage({
        key: url.searchParams.get('key') || '',
        id: url.searchParams.get('id') || '',
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/members') {
      const data = await ctx.mediaService.getGroupMembers({
        key: url.searchParams.get('key') || '',
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/stickers/search') {
      const query = url.searchParams.get('query') || '';
      const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 8;
      const stickers = ctx.marketStickers.searchStickers(query, limit);
      ctx.sendJson(res, 200, { total: stickers.length, stickers });
      return true;
    }
    if (req.method === 'GET' && pathname === '/api/qq/stickers/image') {
      const data = await ctx.mediaService.getStickerImage({
        stickerId: url.searchParams.get('stickerId') || '',
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/qq/stickers/send') {
      const body = await ctx.readJsonBody(req);
      const data = await ctx.mediaService.sendMarketSticker({
        key: String(body.key ?? ''),
        stickerId: String(body.stickerId ?? ''),
        replyToMessageId: body.replyToMessageId != null ? (body.replyToMessageId as string | number) : undefined,
      });
      ctx.sendJson(res, 200, data);
      return true;
    }
  }

  return false;
}
