import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import fs from 'node:fs/promises';
import path from 'node:path';
import { checkKnownSecretLeak } from '../runtime/outbound-guard.ts';
import { cleanupWorkspace, makeTempWorkspace, resolveFfmpeg, runFfmpeg } from './ffmpeg.ts';
import { sniffImage } from './normalize.ts';

const MAX_BYTES = 12 * 1024 * 1024;
const nonPublic = new BlockList();
for (const range of [
  '0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15',
  '198.51.100.0/24','203.0.113.0/24','224.0.0.0/3','2001::/23','2001:db8::/32','2002::/16','3fff::/20',
]) {
  const [ip, bits] = range.split('/');
  nonPublic.addSubnet(ip, Number(bits), isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(ip: string) {
  return isIP(ip) === 4 ? !nonPublic.check(ip)
    : isIP(ip) === 6 && globalV6.check(ip, 'ipv6') && !nonPublic.check(ip, 'ipv6');
}

const invalid = '网络参考图须使用公网 HTTP(S) 图片直链';
const credential = '参考图链接含凭据，请提供公开直链';

export function publicImageUrl(raw: string, secrets: readonly string[] = []) {
  if (!/^https?:\/\//i.test(raw) || raw.length > 4096 || !URL.canParse(raw)) throw Error(invalid);
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
  if (url.port || (isIP(host) ? !publicAddress(host) : !host.includes('.') || /(?:^|\.)(?:local|localhost|internal|lan|home|arpa)$/.test(host))) {
    throw Error(invalid);
  }
  if (url.username || url.password || [...url.searchParams.keys()].some(k =>
    /^(?:auth(?:orization)?|(?:access[_-]?)?token|api[_-]?key|rkey|password|cookie|signature|sig|x-amz-.+|x-goog-.+)$/i.test(k))) {
    throw Error(credential);
  }
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw Error(invalid); }
  if (!checkKnownSecretLeak(raw + '\n' + decoded, secrets).ok) throw Error(credential);
  url.hash = '';
  return url.href;
}

// Connect to the exact checked IP. Keep the original Host and TLS identity, use no shared agent or cookies.
function openImage(url: URL, address: string, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve,reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(url, {
      agent: false, signal, hostname: address,
      servername: isIP(url.hostname.replace(/^\[|\]$/g, '')) ? undefined : url.hostname,
      headers: { host: url.host, accept: 'image/png,image/jpeg,image/webp,image/gif', 'accept-encoding': 'identity' },
    }, res => {
      const status = res.statusCode || 500;
      const headers = new Headers();
      for (const key of ['location','content-length','content-type']) {
        const value = res.headers[key];
        if (typeof value === 'string') headers.set(key,value);
      }
      if (status !== 200) res.destroy();
      resolve(new Response(status === 200 ? Readable.toWeb(res) as ReadableStream<Uint8Array> : null,{status,headers}));
    });
    req.once('error',reject);
  });
}

interface ImageOptions {
  secrets?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  lookup?: (host:string) => Promise<string[]>;
  open?: typeof openImage;
}

async function resolvePublicHost(host: string, signal: AbortSignal, resolve?: ImageOptions['lookup']) {
  if (isIP(host)) return host; // Already validated by publicImageUrl.
  const cancel = Promise.withResolvers<never>();
  const abort = () => cancel.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  try {
    const addresses = await Promise.race([cancel.promise, resolve ? resolve(host)
      : lookup(host,{all:true,order:'ipv4first'}).then(rows=>rows.map(r=>r.address))]);
    const chosen = addresses.find(publicAddress);
    if (!chosen) throw Error(invalid);
    return chosen;
  } finally { signal.removeEventListener('abort',abort); }
}

// Decode just the first frame with a fixed image demuxer. Never hand arbitrary web bytes to the model.
async function decodeImage(bytes: Buffer, signal: AbortSignal) {
  const info = sniffImage(bytes);
  if (!info || Math.max(info.width,info.height) > 16384 || info.width * info.height > 40_000_000) {
    throw Error('参考图格式或尺寸无效');
  }
  const dir = makeTempWorkspace('qqc-public-image-');
  try {
    const source = path.join(dir, 'source');
    const out = path.join(dir, 'image.png');
    await fs.writeFile(source,bytes,{signal});
    const demux = {png:'png_pipe',jpeg:'jpeg_pipe',webp:'webp_pipe',gif:'gif'}[info.format];
    const result = await runFfmpeg(resolveFfmpeg(),[
      '-v','error','-xerror','-protocol_whitelist','file','-f',demux,'-i',source,
      '-frames:v','1','-vf','scale=min(2048\\,iw):min(2048\\,ih):force_original_aspect_ratio=decrease',
      '-map_metadata','-1','-pix_fmt','rgba',out,
    ], 12_000, signal);
    signal.throwIfAborted();
    if (!result.ok) throw Error(result.error.includes('找不到 ffmpeg') ? '网络参考图解码需要 ffmpeg' : '网络参考图无法解码');
    return await fs.readFile(out, {signal});
  } finally { cleanupWorkspace(dir); }
}

export async function readPublicImage(raw: string, options: ImageOptions = {}): Promise<Buffer> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 25_000);
  const signal = options.signal ? AbortSignal.any([options.signal,timeout]) : timeout;
  let target = raw;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      signal.throwIfAborted();
      const url = new URL(publicImageUrl(target,options.secrets));
      const address = await resolvePublicHost(url.hostname.replace(/^\[|\]$/g,''),signal,options.lookup);
      signal.throwIfAborted();
      const res = await (options.open ?? openImage)(url,address,signal);
      try {
        if ([301,302,303,307,308].includes(res.status)) {
          const next = res.headers.get('location');
          if (!next || !URL.canParse(next,url)) throw Error(invalid);
          target = new URL(next,url).href;
          continue;
        }
        if (res.status !== 200 || !res.body) throw Error('参考图获取失败 HTTP ' + res.status);
        const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (type && !/^(?:image\/(?:jpeg|jpg|png|gif|webp)|application\/octet-stream)$/.test(type)) {
          throw Error('参考图链接没有返回支持的图片');
        }
        if (Number(res.headers.get('content-length')) > MAX_BYTES) throw Error('网络参考图超过 12 MiB');
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of res.body) {
          signal.throwIfAborted();
          size += chunk.byteLength;
          if (size > MAX_BYTES) throw Error('网络参考图超过 12 MiB');
          chunks.push(chunk);
        }
        return await decodeImage(Buffer.concat(chunks),signal);
      } finally { await res.body?.cancel().catch(()=>{}); }
    }
    throw Error('网络参考图重定向过多');
  } catch (err) {
    options.signal?.throwIfAborted();
    if (timeout.aborted) throw Error('网络参考图获取超时');
    if (err instanceof Error && /^(?:网络)?参考图/.test(err.message)) throw err;
    throw Error('网络参考图连接或解码失败');
  }
}
