import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { speechRanges, joinTranscript } from '../src/qq/speech.ts';

const root = process.argv[2];
const local = createRequire(path.join(root, 'package.json'));
const silk = local('silk-wasm');
const sherpa = local('sherpa-onnx-node');
const input = fs.readFileSync(0);
if (!silk.isSilk(input)) throw Error('Expected QQ SILK audio');
const { data } = await silk.decode(input, 16000);
const samples = Float32Array.from(new Int16Array(data.buffer, data.byteOffset, data.byteLength / 2), v => v / 32768);
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: {sampleRate: 16000, featureDim: 80},
  modelConfig: {
    paraformer: {model: path.join(root, 'model.int8.onnx')},
    tokens: path.join(root, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: 0,
  },
});
let text = '';
for (const {start, end, overlap} of speechRanges(samples)) {
  const stream = recognizer.createStream();
  stream.acceptWaveform({sampleRate: 16000, samples: samples.slice(start, end)});
  recognizer.decode(stream);
  text = joinTranscript(text, recognizer.getResult(stream).text.trim(), overlap);
}
process.stdout.write(text);
