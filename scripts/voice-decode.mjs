import fs from 'node:fs';
import { createRequire } from 'node:module';

// Separate from voice-worker.mjs so raw audio never loads a recognizer or splits speech.
const { decode } = createRequire(import.meta.url)(process.argv[2]);
const { data } = await decode(fs.readFileSync(0), 16000);
process.stdout.write(data);
