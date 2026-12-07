import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AMemorixServiceManager } from '../src/memory/service.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const action = (process.argv[2] || 'status').trim().toLowerCase();
const manager = new AMemorixServiceManager({ rootDir: ROOT });

if (action === 'start') {
  console.log(JSON.stringify(await manager.start(), null, 2));
} else if (action === 'stop') {
  console.log(JSON.stringify(await manager.stop(), null, 2));
} else if (action === 'restart') {
  console.log(JSON.stringify(await manager.restart(), null, 2));
} else if (action === 'status') {
  console.log(JSON.stringify(await manager.getStatus(), null, 2));
} else {
  console.error('用法：npm run memory -- start | stop | restart | status');
  process.exit(1);
}
