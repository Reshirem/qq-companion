import assert from 'node:assert/strict';
import test from 'node:test';
import { readPublicImage, publicImageUrl } from '../src/media/public-image.ts';
import { sniffImage } from '../src/media/normalize.ts';
import { isFfmpegAvailable } from '../src/media/ffmpeg.ts';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const url = 'https://static.example/portrait.png';
const lookup = async () => ['93.184.216.34'];
const reply = (data=pixel, headers={}) => new Response(new Uint8Array(data),{headers:{'content-type':'image/png',...headers}});

test('public pictures validate DNS and pin the chosen address at every redirect', async () => {
  const hits: string[] = [];
  const image = readPublicImage(url, {lookup, open:async (target,address)=>{
    hits.push(target.host + '/' + address);
    return hits.length === 1 ? Response.redirect('https://cdn.example/file') : reply();
  }});
  if (isFfmpegAvailable()) assert.equal(sniffImage(await image)?.width,1);
  else await assert.rejects(image,/解码需要 ffmpeg/);
  assert.deepEqual(hits,['static.example/93.184.216.34','cdn.example/93.184.216.34']);
  for (const forbidden of ['127.0.0.1','10.0.0.1','169.254.169.254','172.16.1.1','192.168.1.1','198.18.5.1',
    '::1','::ffff:192.168.0.12','fd00::7','fe80::8','2001:db8::a','ff02::1']) {
    const open = async()=>assert.fail('must stop before network');
    await assert.rejects(readPublicImage(url,{lookup:async()=>[forbidden], open}),/公网/);
  }
  for (const target of ['http://127.0.0.1','https://private.example/x','https://cdn.example/?token=private']) {
    const seen:string[]=[];
    await assert.rejects(readPublicImage(url,{lookup:async host=>host==='private.example'?['192.168.0.1']:lookup(),
      open:async targetUrl=>{seen.push(targetUrl.host); return Response.redirect(target);}
    }), /公网|凭据/);
    assert.deepEqual(seen,['static.example']);
  }
});

test('public images are bounded, decoded, cancelable and never expose a query in diagnostics', async () => {
  const bad = Buffer.from(pixel); bad.fill(0,40,54);
  const oversized = Buffer.from(pixel); oversized.writeUInt32BE(99_999, 16);
  for(const res of [reply(bad),reply(oversized),reply(pixel,{'content-length':'90000000'}),
    reply(Buffer.from('<html>error</html>')),reply(pixel,{'content-type':'text/html'}),new Response(null,{status:403})]) {
    await assert.rejects(readPublicImage(url+'?q=private',{lookup,open:async()=>res}),e=> {
      assert.match(String(e),/图片|参考图|HTTP 403/);
      assert.doesNotMatch(String(e),/private/);
      return true;
    });
  }
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(readPublicImage(url,{signal:ctrl.signal,open:async()=>assert.fail('canceled')}),/Abort/);
  assert.throws(()=>publicImageUrl('https://image.example/%73ensitive-example',['sensitive-example']),/凭据/);
});

test('stream size, redirect count and a stalled DNS lookup share one bounded download',async () => {
  let reads=0;
  const open=async()=>new Response(new ReadableStream<Uint8Array>({pull(ctrl) {
    reads++;
    ctrl.enqueue(new Uint8Array(1024*1024));
    if(reads>18)ctrl.close();
  }}));
  await assert.rejects(readPublicImage(url,{lookup,open}),/12 MiB/);
  assert.ok(reads<18);
  let hops=0;
  await assert.rejects(readPublicImage(url,{lookup,open:async()=>{hops++;return Response.redirect(url);}}),/重定向/);
  assert.equal(hops,4);
  const ctrl=new AbortController();
  const pending=readPublicImage(url,{signal:ctrl.signal,lookup:()=>new Promise(()=>{}),open:async()=>assert.fail('aborted')});
  ctrl.abort();
  await assert.rejects(pending,/Abort/);
});
