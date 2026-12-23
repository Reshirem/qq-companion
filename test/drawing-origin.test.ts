import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { QQChannel, type QQTransportLike } from '../src/qq/channel.ts';
import type { MarketStickerStore } from '../src/qq/market-stickers.ts';
import { QQMediaService } from '../src/qq/media-service.ts';
import type { RawQQMessage, QQSegment } from '../src/qq/model-view.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const key = 'group:12345';
const request = (message_id: string, user_id: string, text: string, time: number): RawQQMessage => ({
  message_id, user_id, group_id: '12345', self_id: '10001', time,
  message: [{type:'text', data:{text}}],
});

async function fixture(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'qq-drawing-'));
  const file = path.join(rootDir, 'a.png');
  fs.writeFileSync(file, png);
  const cfg = loadConfig(rootDir);
  cfg.qq.enabled = true;
  cfg.qq.allow.groups = ['12345', '23456'];
  cfg.qq.allow.private = ['20002'];
  const sent: Array<{peerId:string; segments:QQSegment[]}> = [];
  const transport = Object.assign(new EventEmitter(), {
    account:'10001', history: [] as RawQQMessage[],
    async connect() {}, close() {},
    async getGroupList() { return []; }, async getFriendList() { return []; },
    async getHistory() { return this.history; },
    async sendMessage(item: typeof sent[number]) { sent.push(item); return {message_id:'90001'}; },
  });
  const channel = new QQChannel({ rootDir, getConfig:()=>cfg, getSecrets:()=>['sensitive-example'],
    transport: transport as unknown as QQTransportLike });
  t.after(()=>{ channel.stop(); fs.rmSync(rootDir,{recursive:true,force:true}); });
  await channel.start();
  transport.emit('open');
  const media = new QQMediaService({channel, marketStickers:{} as MarketStickerStore});
  return {transport,channel,media,sent,file};
}

test('a drawing stays with the displayed request when another group member speaks mid-turn', async t => {
  const {transport, channel, media, file, sent} = await fixture(t);
  const a = request('-1234567890123456789','20002','画一只松鼠',1760000001);
  const b = request('52','30003','画一只小鹿',1760000002);
  transport.emit('group', a);
  transport.emit('group', b);
  transport.history = [request('53',transport.account,'自己的回复',1760000003),b,a];
  const page = await channel.prepareHistory({ key, staged: true });
  transport.emit('group',request('54','40004','后来的人',1760000004));
  assert.equal(channel.resolveDrawingRequest(key).requesterId, '30003');
  const first = channel.resolveDrawingRequest(key, 'seq:1');
  assert.deepEqual(first, {account:'10001', requesterId:'20002',
    requestMessageId:'id:-1234567890123456789', requestText:'画一只松鼠'});
  assert.deepEqual(channel.resolveDrawingRequest(key, first.requestMessageId), first);
  for (const id of ['id:53','id:54','id:99999','seq:99']) assert.throws(()=>channel.resolveDrawingRequest(key,id));
  assert.throws(()=>channel.resolveDrawingRequest('group:23456',first.requestMessageId));
  assert.equal(channel.getUnreadCount(key),3);
  page.confirm();
  channel.clearRecallViews();
  transport.emit('open');
  assert.equal(sent.length,0);
  await media.sendImage({key,path:file,replyToMessageId:first.requestMessageId});
  assert.equal(sent[0].peerId,'12345');
  assert.deepEqual(sent[0].segments[0], {type:'reply',data:{id:a.message_id}});
  assert.equal(sent[0].segments[1].data?.file,'base64://' + png.toString('base64'));
});

test('only actual visible request messages survive selection, recall, and account changes', async t => {
  const {channel,transport} = await fixture(t);
  transport.history = [request('113','20002','老消息',1760000100)];
  const page = await channel.prepareHistory({ key, staged:true });
  assert.equal(channel.resolveDrawingRequest(key,'id:113').requestText,'老消息');
  transport.emit('notice:group_recall',{group_id:'12345',message_id:'113',post_type:'notice',notice_type:'group_recall'});
  assert.throws(()=>channel.resolveDrawingRequest(key,'id:113'), /撤回/);
  assert.throws(()=>channel.resolveDrawingRequest(key));
  page.close();
  channel.clearRecallViews();
  transport.history = [request('114','30003','档案',1760000200)];
  await channel.getHistory({key,recall:true});
  assert.throws(()=>channel.resolveDrawingRequest(key,'id:114'));
  await channel.getHistory({key});
  assert.equal(channel.resolveDrawingRequest(key).requesterId,'30003');
  transport.account = '22222';
  assert.throws(()=>channel.resolveDrawingRequest(key,'id:114'));
  transport.emit('open');
  assert.throws(()=>channel.resolveDrawingRequest(key,'id:114'));
  transport.emit('private',{message_id:'120',user_id:'20002',message:[{type:'text',data:{text:'画个花瓶'}}]});
  assert.equal(channel.resolveDrawingRequest('private:20002').requestMessageId,'id:120');
});

test('QQ drawing references bind the source and account and keep outbound checks', async t => {
  const {channel,media,transport,file,sent} = await fixture(t);
  const message = request('43','20002','',1760000002);
  message.message = [{type:'image',data:{file:'a'.repeat(32)}}];
  transport.history = [message];
  const bridge = {account:transport.account,closed:false,call:async()=>({}),
    read:async()=>({file,representation:'preview',originalAvailable:false})};
  const host = channel.getMediaHost();
  t.mock.method(channel,'getMediaHost',()=>({...host,getNativeQQ:()=>({getMediaBridge:()=>bridge})}));
  const ref = (await media.getMessageImages({key,messageId:'id:43'})).images[0].imageRef!;
  assert.ok(ref);
  assert.deepEqual(await media.drawingReference(key,ref,'10001'),png);
  await assert.rejects(media.drawingReference('group:23456',ref,'10001'),/引用/);
  await assert.rejects(media.drawingReference(key,ref,'22222'),/账号/);
  await assert.rejects(media.drawingReference(key,file,'10001'),/引用/);
  fs.writeFileSync(file, Buffer.concat([png, Buffer.from('sensitive-example')]));
  await assert.rejects(media.drawingReference(key,ref,'10001'),/凭据/);
  transport.emit('notice:group_recall',{group_id:'12345',message_id:'43',post_type:'notice',notice_type:'group_recall'});
  await assert.rejects(media.drawingReference(key,ref,'10001'),/撤回/);
  assert.equal(sent.length,0);
});

test('a reference cannot be issued from an adjacent message, another peer, or a replaced account', async t => {
  const {media,transport} = await fixture(t);
  const message = request('42','20002','',1760000002);
  message.message = [{type:'image',data:{file:'a'.repeat(32)}}];
  const load = () => media.getMessageImages({key,messageId:'id:43'});
  transport.history = [message];
  await assert.rejects(load(), /找不到消息/);
  transport.history = [{...message,message_id:'43',group_id:'23456'}];
  await assert.rejects(load(), /找不到消息/);
  transport.history = [{...message,message_id:'43'}];
  const result = load();
  transport.account = '10002';
  await assert.rejects(result, /账号/);
});

test('reading older pages does not replace the latest drawing request or allow another source', async t => {
  const {channel,transport} = await fixture(t);
  transport.history = [request('92','30003','新',1760000002)];
  const page = await channel.prepareHistory({key,staged:true});
  transport.history = [request('91','20002','旧',1760000001),{...request('90','40004','别群',1760000000),group_id:'23456'}];
  await channel.getHistory({key,messageId:'id:91'});
  assert.equal(channel.resolveDrawingRequest(key,'id:91').requesterId,'20002');
  assert.equal(channel.resolveDrawingRequest(key).requesterId,'30003');
  assert.throws(()=>channel.resolveDrawingRequest(key,'id:90'));
  page.close();
});

test('live requests and image replies do not cross account changes or a recall during file access', async t => {
  const {channel,media,transport,sent,file} = await fixture(t);
  const a = request('44','20002','一棵大树',1760000001);
  transport.emit('group',a);
  assert.equal(channel.resolveDrawingRequest(key).requesterId,'20002');
  transport.account = '10002';
  assert.throws(()=>channel.resolveDrawingRequest(key));
  transport.account = '10001';
  const pending = media.sendImage({key,path:file,replyToMessageId:'id:44'});
  transport.emit('notice:group_recall',{group_id:'12345',message_id:'44',post_type:'notice',notice_type:'group_recall'});
  await assert.rejects(pending,/撤回/);
  assert.equal(sent.length,0);
});
