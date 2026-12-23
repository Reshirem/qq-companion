import assert from 'node:assert/strict';
import test from 'node:test';
import * as life from '../src/web/public/panels/life.js';

const task = {
  id: 37, title: '灯下水獭', status: 'completed', sourceScope: 'group:60001', replyTarget: 'task:24',
  prompt: '月夜水彩', finishedAt: new Date(2026, 5, 4).getTime(), startedAt: new Date(2026, 5, 3).getTime(),
  drawing: {
    requesterId: '60002', requestMessageId: 'id:916', requestText: '帮忙画一只小水獭',
    width: 1024, height: 768, outputPath: 'art/37/result.jpg', deliveryStatus: 'pending',
  },
};

function render(item: unknown, preview?: object) {
  const actions: unknown[] = [];
  const images: string[] = [];
  const buttons = new Map<string, () => void>();
  function walk(node: any): string {
    if (Array.isArray(node)) return node.map(walk).join('');
    if (!node?.props) return String(node ?? '');
    if (typeof node.type === 'function') return walk(node.type(node.props));
    const text = walk(node.props.children);
    if (node.type === 'button') buttons.set(text, node.props.onClick);
    if (node.type === 'img') images.push(node.props.src);
    return text;
  }
  const props = {
    delegates: [item], runner: {}, busy: false,
    drawingView: { preview, selectDrawing: (id: number | null) => actions.push(id) },
    cancelDelegate: (id: number) => actions.push(['cancel', id]),
  };
  const text = walk(life.DelegateTree(props));
  return { text, images, buttons, actions };
}

test('绘图任务区分生成、交付和来源，预览只在选中对应作品后显示', () => {
  const pending = render(task);
  for (const part of ['group:60001', '60002', 'id:916', '生成于', '2026', '1024 × 768', '待发送', task.drawing.outputPath]) {
    assert.ok(pending.text.includes(part), part);
  }
  assert.deepEqual(pending.images, []);
  assert.deepEqual([...pending.buttons.keys()], ['预览作品']);
  pending.buttons.get('预览作品')!();
  assert.deepEqual(pending.actions, [37]);
  const url = 'data:image/jpeg;base64,ZmFrZQ==';
  assert.deepEqual(render(task, { id: 38, url }).images, []);
  const opened = render(task, { id: 37, url });
  assert.deepEqual(opened.images, [url]);
  opened.buttons.get('收起预览')!();
  assert.deepEqual(opened.actions, [null]);
  assert.match(render(task, { id: 37, error: '图片不存在' }).text, /图片不存在/);
});

test('续画详情保留上一版、参考图核对结果，页面不会自行加载外部图片', () => {
  const drawing={...task.drawing,previousId:26,originalId:8,referencePaths:['https://image.example/portrait.png?q=private'],referenceCheck:'missing'};
  const preview=render({...task,drawing});
  assert.match(preview.text,/续画自 #26/);
  assert.match(preview.text,/初稿 #8/);
  assert.match(preview.text,/参考图.*遗漏/);
  assert.ok(!preview.text.includes('private'));
  assert.deepEqual(preview.images,[]);
});

test('绘图生成失败、发送失败、未确认投递和私人创作分别显示', () => {
  const delivery = (deliveryStatus: string, extra = {}) =>
    render({ ...task, drawing: { ...task.drawing, deliveryStatus, ...extra } });
  assert.match(delivery('unknown').text, /核对原会话/);
  assert.match(delivery('sent', { sentMessageId: '647' }).text, /已发送.*647/);
  assert.match(delivery('sent', { sentMessageId:'647', requestRecalled:true }).text, /原请求已撤回.*已发送.*647/);
  assert.match(delivery('failed', { deliveryError: '连接已切换' }).text, /发送失败.*连接已切换/);
  assert.match(delivery('sending').text, /发送中/);
  assert.match(delivery('private').text, /私人作品/);
  const drawing = { deliveryStatus: 'pending' };
  const failed = render({ ...task, drawing, status: 'failed', errorText: '生成异常' });
  assert.match(failed.text, /生成异常/);
  assert.doesNotMatch(failed.text, /待发送|预览作品|生成于/);
  const busy=render({...task,status:'failed',errorText:'绘图服务容量不足',
    drawing:{...drawing,referencePaths:['https://example.org/ref.jpg'],referenceCheck:'passed'}});
  assert.match(busy.text,/容量不足.*已传给绘图工具/);
  assert.doesNotMatch(busy.text,/待发送|预览作品|生成于/);
  const running = render({ ...task, drawing, status: 'running', finishedAt: 0 });
  running.buttons.get('中止')!();
  assert.deepEqual(running.actions, [['cancel',37]]);
});

test('预览按任务编号请求，令牌只进请求头，缺图和拒绝授权都有可见错误', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => 'demo-token' } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const responses = [
    Response.json({images:[{mimeType:'image/png', data:'ZmFrZQ=='}]}),
    Response.json({images:[]}),
    Response.json({error:'请重新登录'}, {status:401}),
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/api/life/drawings/preview?id=37');
    assert.equal(new Headers(options.headers).get('x-console-token'), 'demo-token');
    return responses.shift()!;
  });
  assert.equal(await life.loadDrawingPreview(37), 'data:image/png;base64,ZmFrZQ==');
  await assert.rejects(life.loadDrawingPreview(37), /预览图片不可用/);
  await assert.rejects(life.loadDrawingPreview(37), /请重新登录/);
});
