import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';

export function voiceCommand(root?: string): string[] {
  if (!process.env.QQ_VOICE_COMMAND && root) {
    const dir = path.resolve(root, 'state/voice');
    for (const name of ['model.int8.onnx','tokens.txt','node_modules/silk-wasm','node_modules/sherpa-onnx-node']) {
      if (!existsSync(path.join(dir,name))) throw Error('缺少 ' + name + '，请运行 scripts/setup-voice.ps1 或配置 QQ_VOICE_COMMAND');
    }
    return [process.execPath, fileURLToPath(new URL('../../scripts/voice-worker.mjs',import.meta.url)), dir];
  }
  let args: unknown;
  try { args = JSON.parse(process.env.QQ_VOICE_COMMAND || 'null'); } catch {}
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string') || !args[0] ||
      !path.isAbsolute(args[0]) || /^[\\/]{2}/.test(args[0])) {
    throw Error('未配置本机转写程序 QQ_VOICE_COMMAND（绝对路径和参数的 JSON 数组）');
  }
  return args;
}

export async function readVoice(root: string, item: { file?: string; md5?: string }) {
  const file = item?.file;
  if (!root || !file || !path.isAbsolute(file) || /^[\\/]{2}/.test(file)) throw Error('本机未缓存语音，请先在 QQ 中加载');
  function check(base: string, target: string) {
    const rel = path.relative(base,target).split(path.sep).join('/');
    if (!/^(?:ptt|voice|audio)\/(?:[^/:]+\/)*[^/:]+$/i.test(rel)) throw Error('语音缓存路径不属于当前账号');
  }
  check(root,file);
  const resolved = await fs.realpath(file).catch(() => '');
  if (!resolved) throw Error('语音缓存已失效，请先在 QQ 中加载');
  check(await fs.realpath(root),resolved);
  const handle = await fs.open(resolved,'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > 8 * 1024 * 1024) throw Error('语音为空或超过 8 MiB');
    const bytes = await handle.readFile();
    if (item.md5 && createHash('md5').update(bytes).digest('hex') !== item.md5.toLowerCase()) {
      throw Error('语音缓存校验失败');
    }
    if (!/^(?:\x02?#\!SILK_V3|#!AMR|RIFF|OggS|fLaC)/.test(bytes.toString('latin1',0,16))) throw Error('无法识别语音编码');
    return bytes;
  } finally { await handle.close(); }
}

export function transcribeVoice([command,...args]: string[], bytes: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<string>((resolve,reject) => {
    const child = execFile(command,args,{windowsHide:true,signal,timeout:90_000,maxBuffer:64*1024,encoding:'utf8'},(error,out)=>{
      if (error || !out.trim()) reject(Error('本机语音转写失败，请检查命令、模型及音频格式'));
      else resolve(out.trim());
    });
    child.stdin?.on('error',()=>reject(Error('转写程序未接收语音')));
    child.stdin?.end(bytes);
  });
}

export async function cachedVoice(root:string, data:Record<string,unknown>) {
  const md5 = String(data.md5 ?? '').toLowerCase();
  if (!root || !/^[a-f0-9]{32}$/.test(md5)) return null;
  const name = String(data.name ?? '');
  const names = new Set([md5+'.amr', md5+'.silk']);
  if (/^[a-f0-9]{32}\.(amr|silk)$/i.test(name)) names.add(name);
  const base = path.join(root,'Ptt');
  const months = await fs.readdir(base,{withFileTypes:true}).catch(() => []);
  for (const month of months.reverse()) {
    if (!month.isDirectory() || !/^\d{4}-\d{2}$/.test(month.name)) continue;
    for (const sub of ['Ori','']) {
      for (const file of names) {
        try { return await readVoice(root,{file:path.join(base,month.name,sub,file),md5}); }
        catch { /* QQ may keep multiple copies or evict files during lookup. */ }
      }
    }
  }
  return null;
}
