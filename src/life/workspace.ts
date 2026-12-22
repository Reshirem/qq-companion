import fs from 'node:fs/promises';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';

const pageSize = 8000;

function position(value: unknown, fallback: number) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw Error('行号和起始项从 1 开始');
  return value;
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep) || rel.includes(':')) {
    throw Error('请查阅工作区内的文件，其他路径可委派后台核查');
  }
  return rel.split(path.sep).join('/') || '.';
}

async function textFile(file: string) {
  const handle = await fs.open(file,'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null;
    const bytes = await handle.readFile();
    if (bytes.includes(0) || !isUtf8(bytes)) return null;
    return bytes.toString('utf8').split(/\r?\n/);
  } finally { await handle.close(); }
}

async function* entries(dir: string, recursive: boolean): AsyncGenerator<{file:string; directory:boolean}> {
  const names = await fs.readdir(dir, {withFileTypes:true});
  for (const item of names.sort((a,b)=>a.name.localeCompare(b.name))) {
    if (!item.isFile() && !item.isDirectory()) continue;
    const file = path.join(dir,item.name);
    yield {file,directory:item.isDirectory()};
    if (recursive && item.isDirectory()) yield* entries(file,true);
  }
}

export async function inspectWorkspace(workspace: string, args: Record<string,unknown>) {
  const root = await fs.realpath(workspace);
  const name = String(args.path || '.');
  if (/^[\\/]{2}/.test(name)) throw Error('仅支持本地工作区');
  const requested = path.resolve(workspace,name);
  inside(workspace,requested);
  const file = await fs.realpath(requested);
  const rel = inside(root,file);
  const stat = await fs.stat(file);
  if (args.action === 'stat') return {path:rel,directory:stat.isDirectory(),bytes:stat.size,modified:stat.mtime};
  const start = position(args.start,1);
  if (args.action === 'read') {
    if (!stat.isFile()) throw Error('请指定文本文件');
    const lines = await textFile(file);
    if (!lines) throw Error('仅直接读取 4 MiB 以内的 UTF-8 文本，其他内容请委派');
    const end = Math.min(lines.length,position(args.end,lines.length));
    if (start > end) throw Error('行范围为空，文件行数 ' + lines.length);
    const result: string[] = [];
    let used = 0;
    for (let i=start-1; i<end; i++) {
      const line = lines[i];
      if (used + line.length > pageSize) {
        if (!result.length) throw Error('单行过长，请委派后台提取');
        break;
      }
      result.push(line);
      used += line.length + 1;
    }
    const last = start + result.length - 1;
    return {path:rel,start,last,lines:lines.length,content:result.join('\n'),next:last < end ? last+1 : undefined};
  }
  const search = args.action === 'search';
  if (!search && args.action !== 'list') throw Error('请选择 list、stat、read 或 search');
  const query = String(args.query || '').trim().toLowerCase();
  if (search && !query) throw Error('请指定搜索词');
  if (!search && !stat.isDirectory()) throw Error('请指定目录');
  const items: Array<{path:string; directory?:boolean; line?:number; text?:string}> = [];
  let count = 0, skipped = 0, used = 0;
  const files = stat.isDirectory() ? entries(file,search) : [{file,directory:false}];
  for await (const entry of files) {
    const relative = inside(root,entry.file);
    if (!search) {
      if (++count < start) continue;
      if (used + relative.length > pageSize || items.length >= 60) return {items,next:count};
      items.push({path:relative,directory:entry.directory});
      used += relative.length;
      continue;
    }
    if (entry.directory) continue;
    const source = await fs.realpath(entry.file);
    inside(root,source);
    const lines = await textFile(source);
    if (!lines) { skipped++; continue; }
    for (const [idx,line] of lines.entries()) {
      const at = line.toLowerCase().indexOf(query);
      if (at < 0 || ++count < start) continue;
      const text = line.slice(Math.max(0,at-60),at+180).toWellFormed();
      if (used + relative.length + text.length > pageSize || items.length >= 40) return {items,next:count,skipped};
      used += relative.length + text.length;
      items.push({path:relative,line:idx+1,text});
    }
  }
  return {items,skipped};
}
