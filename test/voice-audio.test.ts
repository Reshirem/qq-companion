import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { decodeQQVoice, hasSilkDecoder, MAX_VOICE_WAV_BYTES, pcmToWav } from '../src/media/voice-audio.ts';

function emptyRoot(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-decode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fakeDecoder(root: string, body: string) {
  const dir = path.join(root, 'state/voice/node_modules/silk-wasm');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ main: 'lib/index.cjs' }));
  fs.writeFileSync(path.join(dir, 'lib/silk.wasm'), '');
  fs.writeFileSync(path.join(dir, 'lib/index.cjs'), 'exports.decode = async (audio, rate) => { ' + body + ' };');
}

const packet = Buffer.from('#!SILK_V3\x03\x00abc');

test('direct audio keeps PCM samples and pauses intact in a canonical mono 16 kHz WAV', async t => {
  const root = emptyRoot(t);
  const samples = Buffer.alloc(64_000);
  samples.writeInt16LE(-2048);
  samples.writeInt16LE(2304, samples.length - 2);
  const wav = pcmToWav(samples);
  assert.equal(wav.length, 64_044);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16_000);
  assert.equal(wav.readUInt32LE(28), 32_000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), samples.length);
  assert.deepEqual(wav.subarray(44), samples);
  const metadata = Buffer.from('JUNK\x03\x00\x00\x00abc\x00');
  const withMetadata = Buffer.concat([wav.subarray(0, 36), metadata, wav.subarray(36)]);
  withMetadata.writeUInt32LE(withMetadata.length - 8, 4);
  assert.deepEqual(await decodeQQVoice(root, withMetadata), wav);
  const silence = pcmToWav(Buffer.alloc(32000));
  assert.deepEqual(await decodeQQVoice(root, silence), silence);
});

test('direct audio rejects empty, malformed, cancelled and oversized input without returning partial samples', async t => {
  const root = emptyRoot(t);
  assert.equal(MAX_VOICE_WAV_BYTES, 8 * 1024 * 1024);
  assert.throws(() => pcmToWav(Buffer.alloc(0)), /空/);
  assert.throws(() => pcmToWav(Buffer.alloc(1)), /损坏|不完整/);
  assert.equal(pcmToWav(Buffer.alloc(MAX_VOICE_WAV_BYTES - 44)).length, MAX_VOICE_WAV_BYTES);
  assert.throws(() => pcmToWav(Buffer.alloc(MAX_VOICE_WAV_BYTES - 42)), /8 MiB/);
  await assert.rejects(decodeQQVoice(root, Buffer.alloc(0)), /空/);
  await assert.rejects(decodeQQVoice(root, Buffer.alloc(MAX_VOICE_WAV_BYTES + 1)), /8 MiB/);
  await assert.rejects(decodeQQVoice(root, Buffer.from('not audio')), /编码|格式/);
  const wav = pcmToWav(Buffer.alloc(320));
  await assert.rejects(decodeQQVoice(root, wav, AbortSignal.abort()), /取消/);
  await assert.rejects(decodeQQVoice(root, wav.subarray(0, -1)), /损坏|不完整/);
  for (const [offset, value] of [[8, 0], [16, 12], [28, 24], [40, 999], [40, 319]]) {
    const broken = Buffer.from(wav);
    broken.writeUInt32LE(value, offset);
    await assert.rejects(decodeQQVoice(root, broken), /损坏|不完整/);
  }
});

test('QQ and standard SILK run with just the independent decoder and never rely on ASR duration', async t => {
  const root = emptyRoot(t);
  assert.equal(hasSilkDecoder(root), false);
  await assert.rejects(decodeQQVoice(root, packet), /setup-voice\.ps1 -DecoderOnly/);
  fakeDecoder(root, 'if (rate !== 16000 || audio[0] !== 2 || !audio.toString().endsWith("abc")) throw Error(); return { data: Buffer.alloc(640, 5), duration: 60 };');
  assert.equal(hasSilkDecoder(root), true);
  for (const bytes of [packet, Buffer.concat([Buffer.from([2]), packet]), Buffer.concat([packet, Buffer.from([255, 255])])]) {
    assert.deepEqual(await decodeQQVoice(root, bytes), pcmToWav(Buffer.alloc(640, 5)));
  }
  await assert.rejects(decodeQQVoice(root, packet.subarray(0, -1)), /损坏|不完整/);
  await assert.rejects(decodeQQVoice(root, Buffer.from('#!SILK_V3' + '\x01\x00x'.repeat(14000))), /8 MiB/);
});

test('bound SILK worker output and suppress decoder diagnostics that can include private data', async t => {
  const root = emptyRoot(t);
  fakeDecoder(root, 'throw Error("private-marker");');
  await assert.rejects(decodeQQVoice(root, packet), error => {
    assert.match(String(error), /解码失败|损坏/);
    assert.doesNotMatch(String(error), /private-marker|node_modules|voice-decode-/);
    return true;
  });
  fakeDecoder(root, 'return { data: Buffer.alloc(8 * 1024 * 1024) };');
  await assert.rejects(decodeQQVoice(root, packet), /8 MiB/);
  fakeDecoder(root, 'return { data: Buffer.alloc(0) };');
  await assert.rejects(decodeQQVoice(root, packet), /空/);
});

test('SILK worker can be cancelled and reports timeout separately', async t => {
  const root = emptyRoot(t);
  fakeDecoder(root, 'setInterval(() => {}, 60000); return new Promise(() => {});');
  const controller = new AbortController();
  const listening = decodeQQVoice(root, packet, controller.signal);
  controller.abort();
  await assert.rejects(listening, /取消/);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const waiting = decodeQQVoice(root, packet);
  deadline.abort();
  await assert.rejects(waiting, /超时/);
});

test('compressed formats report missing ffmpeg while ordinary WAV still works', async t => {
  const root = emptyRoot(t);
  const saved = { PATH: process.env.PATH, FFMPEG_PATH: process.env.FFMPEG_PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.PATH = root;
  delete process.env.FFMPEG_PATH;
  for (const label of ['#!AMR\n', '#!AMR-WB\n', 'OggS', 'fLaC']) {
    await assert.rejects(decodeQQVoice(root, Buffer.from(label + 'audio')), /FFMPEG_PATH/);
  }
  const wav = pcmToWav(Buffer.alloc(32000));
  assert.deepEqual(await decodeQQVoice(root, wav), wav);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  await assert.rejects(decodeQQVoice(root, wav), /FFMPEG_PATH/);
  wav.writeUInt32LE(1, 24);
  wav.writeUInt32LE(2, 28);
  await assert.rejects(decodeQQVoice(root, wav), /8 MiB/);
});
