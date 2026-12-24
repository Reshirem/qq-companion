import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from './ffmpeg.ts';

export const MAX_VOICE_WAV_BYTES = 8 * 1024 * 1024;
const MAX_PCM_BYTES = MAX_VOICE_WAV_BYTES - 44;
const RATE = 16_000;
const TOO_LONG = '语音解码后超过 8 MiB';

export function pcmToWav(pcm: Buffer): Buffer {
  if (!pcm.length) throw Error('语音样本为空');
  if (pcm.length > MAX_PCM_BYTES) throw Error(TOO_LONG);
  if (pcm.length % 2) throw Error('PCM16 样本不完整');
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

// Rebuild the header to discard optional metadata before handing the audio to a model.
function readWav(bytes: Buffer): Buffer | null {
  const invalid = 'WAV 语音损坏或不完整';
  if (bytes.toString('latin1', 8, 12) !== 'WAVE' || bytes.readUInt32LE(4) !== bytes.length - 8) throw Error(invalid);
  let fmt: Buffer | undefined;
  let data: Buffer | undefined;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw Error(invalid);
    const key = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end + (size % 2) > bytes.length) throw Error(invalid);
    if (key === 'fmt ') {
      if (fmt || size < 16) throw Error(invalid);
      fmt = bytes.subarray(offset + 8, end);
    } else if (key === 'data') {
      if (data) throw Error(invalid);
      data = bytes.subarray(offset + 8, end);
    }
    offset = end + (size % 2);
  }
  if (!fmt || !data) throw Error(invalid);
  if (!data.length) throw Error('语音样本为空');
  if (fmt.readUInt16LE(0) !== 1) return null;
  const channels = fmt.readUInt16LE(2);
  const rate = fmt.readUInt32LE(4);
  const frameSize = fmt.readUInt16LE(12);
  const bits = fmt.readUInt16LE(14);
  if (!channels || !rate || !frameSize || frameSize !== channels * Math.ceil(bits / 8) ||
      fmt.readUInt32LE(8) !== rate * frameSize || data.length % frameSize) throw Error(invalid);
  if (data.length / frameSize * RATE * 2 > MAX_PCM_BYTES * rate) throw Error(TOO_LONG);
  return channels === 1 && rate === RATE && bits === 16 ? data : null;
}

function silkDirectory(rootDir: string): string {
  return path.resolve(rootDir, 'state/voice/node_modules/silk-wasm/lib');
}

export function hasSilkDecoder(rootDir: string): boolean {
  return ['index.cjs', 'silk.wasm'].every(file => existsSync(path.join(silkDirectory(rootDir), file)));
}

function normalizeSilk(bytes: Buffer) {
  // A packet holds at least 20 ms of audio. Check packet boundaries before the
  // WASM decoder allocates output. Its reported duration can include padding.
  let offset = bytes[0] === 2 ? 10 : 9;
  let count = 0;
  while (offset < bytes.length) {
    if (offset + 2 > bytes.length) throw Error('SILK 语音不完整');
    const size = bytes.readUInt16LE(offset);
    offset += 2;
    if (size === 0xffff && offset === bytes.length) {
      bytes = bytes.subarray(0, -2);
      break;
    }
    if (!size || offset + size > bytes.length) throw Error('SILK 语音损坏');
    if (++count * (RATE / 50) * 2 > MAX_PCM_BYTES) throw Error(TOO_LONG);
    offset += size;
  }
  if (!count) throw Error('SILK 语音为空');
  // silk-wasm 3.7.1 recognizes both headers but decodes the QQ framing.
  return bytes[0] === 2 ? bytes : Buffer.concat([Buffer.from([2]), bytes]);
}

function decodePcm(command: string, args: string[], bytes: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const deadline = AbortSignal.timeout(15_000);
  return new Promise((resolve, reject) => {
    const worker = execFile(command, args, {
      windowsHide: true, encoding: 'buffer', maxBuffer: MAX_PCM_BYTES, killSignal: 'SIGKILL',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    }, (error, pcm) => {
      if (signal?.aborted) return reject(Error('语音解码已取消'));
      if (deadline.aborted) return reject(Error('语音解码超时'));
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(Error(TOO_LONG));
      if (error?.code === 'ENOENT') return reject(Error('缺少 ffmpeg，请设置 FFMPEG_PATH'));
      if (error) return reject(Error('语音解码失败，请检查音频是否损坏或缺少解码组件'));
      resolve(pcm);
    });
    // Early decoder failures can close stdin before the write finishes.
    worker.stdin?.on('error', () => {}).end(bytes);
  });
}

export async function decodeQQVoice(rootDir: string, bytes: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) throw Error('语音解码已取消');
  if (!bytes.length) throw Error('语音为空');
  if (bytes.length > MAX_VOICE_WAV_BYTES) throw Error('语音源文件超过 8 MiB');
  const header = bytes.toString('latin1', 0, 16);
  if (/^\x02?#!SILK_V3/.test(header)) {
    const input = normalizeSilk(bytes);
    if (!hasSilkDecoder(rootDir)) throw Error('缺少 SILK 解码器，请运行 scripts/setup-voice.ps1 -DecoderOnly');
    const script = fileURLToPath(new URL('../../scripts/voice-decode.mjs', import.meta.url));
    const decoder = path.join(silkDirectory(rootDir), 'index.cjs');
    return pcmToWav(await decodePcm(process.execPath, ['--max-old-space-size=64', script, decoder], input, signal));
  }
  const format = header.startsWith('RIFF') ? 'wav' : header.startsWith('OggS') ? 'ogg' :
    header.startsWith('fLaC') ? 'flac' : /^#!AMR(?:-WB)?\n/.test(header) ? 'amr' : '';
  if (!format) throw Error('无法识别语音编码');
  if (format === 'wav') {
    const pcm = readWav(bytes);
    if (pcm) return pcmToWav(pcm);
  }
  return pcmToWav(await decodePcm(resolveFfmpeg(), [
    '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'pipe', '-f', format, '-i', 'pipe:0',
    '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1',
  ], bytes, signal));
}
