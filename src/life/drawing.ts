import path from 'node:path';
import type { DelegateTaskRow, Drawing, LifeStore } from './store.ts';
import type { QQChannel } from '../qq/channel.ts';
import { checkKnownSecretLeak } from '../runtime/outbound-guard.ts';
import type { TrustTier } from '../runtime/brain.ts';
import { publicImageUrl } from '../media/public-image.ts';

type Origin = Pick<Drawing, 'account' | 'requesterId' | 'requestMessageId' | 'requestText'>;

// Failed revisions have no artifact of their own. Only replace the nearest
// successful version in the chain, leaving unrelated style references intact.
function supersededImage(store: LifeStore, base: DelegateTaskRow) {
  let current = base;
  while (current.drawing?.previousId && current.drawing.previousId < current.id) {
    const prior = store.getDelegateTask(current.drawing.previousId);
    if (!prior?.drawing || prior.sourceScope !== base.sourceScope || prior.trustOrigin !== base.trustOrigin ||
        prior.drawing.account !== base.drawing?.account) break;
    if (prior.drawing.outputPath) return prior.drawing.outputPath;
    if (prior.status !== 'failed') break;
    current = prior;
  }
}

export function checkDrawingOrigin(channel: QQChannel, source: string, origin: Origin) {
  if (!origin.account || channel.getStatus().account !== origin.account ||
      channel.isRecalled(source, origin.requestMessageId.slice(3))) {
    throw Error('绘图请求已撤回或 QQ 账号已切换');
  }
}

export function prepareDrawing(body: Record<string, unknown>, context: {
  source: string;
  foreground: boolean;
  channel?: QQChannel;
  handoff?: Origin;
  wakeMessageId?: string;
  store: LifeStore;
  secrets: readonly string[];
  webEnabled?: boolean;
  trustTier: TrustTier;
}): Drawing {
  const { source, foreground, channel, handoff, store, secrets } = context;
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 24_000) {
    throw Error('请提供 1 到 24000 字的绘图描述');
  }
  if (!checkKnownSecretLeak(body.prompt, secrets).ok) throw Error('请从绘图描述中移除敏感凭据');
  let aspectRatio = typeof body.aspectRatio === 'string' ? body.aspectRatio.trim() : undefined;
  if (body.aspectRatio != null && (!aspectRatio || !/^[1-9]\d{0,2}:[1-9]\d{0,2}$/.test(aspectRatio))) {
    throw Error('请使用宽:高描述期望比例，例如 4:3');
  }

  const qq = /^(group|private):/.test(source);
  let origin: Origin = { account:'', requesterId:'', requestMessageId:'', requestText:'' };
  if (qq) {
    if (!channel) throw Error('QQ 通道未就绪');
    if (foreground) {
      const id = body.requestMessageId;
      if (id != null && typeof id !== 'string' && typeof id !== 'number') throw Error('请提供绘图请求消息号');
      const request = handoff && (!id || id === handoff.requestMessageId)
        ? handoff : channel.resolveDrawingRequest(source, id || context.wakeMessageId);
      checkDrawingOrigin(channel, source, request);
      const { account, requesterId, requestMessageId, requestText } = request;
      origin = { account, requesterId, requestMessageId, requestText };
    } else {
      // A child returns its file to its parent. It cannot select a QQ recipient.
      origin.account = String(channel.getStatus().account || '');
    }
  }
  const base = body.baseId != null
    ? store.getDelegateTask(Number(body.baseId))
    : origin.requestMessageId ? store.failedDrawing(source,origin.account,origin.requesterId,context.trustTier,origin.requestMessageId,body.prompt) : null;
  if (body.baseId != null && (!Number.isSafeInteger(body.baseId) || !base?.drawing || base.sourceScope !== source ||
      base.trustOrigin !== context.trustTier || base.drawing.account !== origin.account ||
      !['failed','completed'].includes(base.status) || base.drawing.requestRecalled || base.drawing.deliveryStatus === 'withdrawn' ||
      (qq && (base.replyTarget !== source || !base.drawing.requestMessageId || channel!.isRecalled(source,base.drawing.requestMessageId.slice(3)))))) {
    throw Error('未找到本会话可续画的任务');
  }
  const old = base?.drawing;
  aspectRatio ??= old?.aspectRatio;
  // An omitted list keeps the previous inputs. An explicit [] deliberately starts without them.
  const replaced = base && old?.outputPath && body.referencePaths == null ? supersededImage(store,base) : undefined;
  const raw = body.referencePaths == null ? [
    ...(old?.outputPath ? [old.outputPath] : []),
    ...(old?.referencePaths.filter(p => p !== replaced) ?? []),
  ] : body.referencePaths;
  if (!Array.isArray(raw) || !raw.every(ref => typeof ref === 'string' && ref.trim())) {
    throw Error('referencePaths 应为图片引用或成品路径数组');
  }
  let previousId = base?.id;
  const referencePaths = raw.map(value => {
    const ref = value.trim();
    if (/^https?:\/\//i.test(ref)) {
      if (context.webEnabled === false) throw Error('联网查资料未启用，无法获取网络参考图');
      return publicImageUrl(ref,secrets);
    }
    if (origin.account && /^qqimg:[0-9a-f-]{36}$/.test(ref)) return ref;
    const prior = path.isAbsolute(ref) && store.findDrawing('outputPath', path.resolve(ref));
    if (!prior || prior.sourceScope !== source || prior.drawing?.account !== origin.account || !prior.drawing.outputPath ||
        prior.drawing.requestRecalled || prior.drawing.deliveryStatus === 'withdrawn' || prior.trustOrigin !== context.trustTier) {
      throw Error('请使用公网图片直链、本会话的 qqimg: 引用或已有绘图成品路径');
    }
    previousId ??= prior.id;
    return prior.drawing.outputPath;
  });
  return { ...origin, previousId, aspectRatio, referencePaths, deliveryStatus: origin.requestMessageId ? 'pending' : 'private' };
}
