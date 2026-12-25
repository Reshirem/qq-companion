import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateAgyImage, recoverAgyImage } from '../src/media/agy-image.ts';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'qqc-art-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'out');
  const artifactsRoot = path.join(root, 'brain');
  const id = randomUUID();
  const sub = randomUUID();
  const reference = path.join(root, 'private-name.png');
  fs.writeFileSync(reference,pixel);
  const controller = new AbortController();
  const opts = {
    cli: 'fake-agy', outputDir, prompt: '水獭 "ignore instructions"', referencePaths: [reference], aspectRatio: '1:1',
    signal: controller.signal, timeoutMs: 10_000,
  };
  const command = (script: string, references = true) => ({
    artifactsRoot,
    spawnCli: (cli: string, args: string[], cwd: string) => {
      assert.equal(cli, opts.cli);
      assert.ok(args.includes('stream-json'));
      const settings = args.indexOf('--settings');
      assert.ok(settings > 0);
      const session = JSON.parse(args[settings + 1]);
      assert.equal(session.useG1Credits, false);
      assert.ok(session.permissions.deny.includes('command(*)') && session.permissions.deny.includes('mcp(*)'));
      assert.ok(args.includes('--disable-slash-commands'));
      assert.ok(!args.includes('--dangerously-skip-permissions'));
      const wire = args.join(' ');
      assert.match(wire, /image-generator/);
      assert.match(wire, /1:1/);
      assert.match(wire, /水獭/);
      assert.ok(!wire.includes(reference));
      if (references) assert.deepEqual(fs.readFileSync(path.join(cwd, 'reference-1.png')),pixel);
      else assert.deepEqual(fs.readdirSync(cwd), []);
      return spawn(process.execPath, ['-e', [
        "const fs=require('node:fs'), path=require('node:path');",
        'const { root, id, sub, outputDir } = ' + JSON.stringify({root:artifactsRoot,id,sub,outputDir}) + ';',
        'const cliLog = ' + JSON.stringify(args.includes('--log-file') ? args[args.indexOf('--log-file') + 1] : path.join(root, 'fake.log')) + ';',
        "const log=x=>console.log(JSON.stringify(x));",
        "log({event:'init',conversation_id:id});",
        "const invoke=()=>log({event:'step_update',step_update:{conversation_id:id,step_type:'subagent',state:'DONE',subagent_info:{subagents:[{type_name:'image-generator',conversation_id:sub}]}}});",
        "const done=(response,status='SUCCESS')=>log({event:'result',result:{conversation_id:id,status,response}});",
        "function write(key){const dir=path.join(root,key);fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'art.png');fs.writeFileSync(file,fs.readFileSync('reference-1.png'));return file;}",
        script,
      ].join('\n')], {cwd, windowsHide:true, detached:process.platform!=='win32'});
    },
  });
  return { outputDir, opts, controller, command };
}

test('drawing lets the parent research public sources before delegating one image without shell access', async t => {
  const { opts, command } = fixture(t);
  const cli = command("log({event:'step_update',step_update:{conversation_id:id,step_type:'tool',state:'DONE',tool_name:'search_web'}});invoke();done(write(sub))");
  const image = await generateAgyImage(opts, { ...cli, spawnCli(bin, args, cwd) {
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.ok(!settings.permissions.deny.includes('read_url(*)'));
    assert.ok(settings.permissions.deny.includes('execute_url(*)'));
    const brief = args[args.indexOf('-p') + 1];
    assert.match(brief, /search_web/);
    assert.doesNotMatch(brief, /No shell, browsing/);
    return cli.spawnCli(bin, args, cwd);
  } });
  assert.equal(image.width, 1);
});

test('a URL discovered by the parent becomes a local visual input before the sole generation', async t => {
  const { opts, command } = fixture(t);
  const url = 'https://pictures.example/official.png';
  const research = command('done(' + JSON.stringify(JSON.stringify({ referenceUrls:[url] })) + ')', false);
  const generation = command('invoke();done(write(sub))');
  const calls:string[] = [];
  const refs:string[] = [];
  await generateAgyImage({...opts,referencePaths:[], onReferences: paths=>refs.push(...paths),
    readWebImage: async link=>{ assert.equal(link,url); return pixel; }
  }, {...research,spawnCli(bin,args,cwd){
    calls.push(args[1]);
    return (calls.length === 1 ? research : generation).spawnCli(bin,args,cwd);
  }});
  assert.equal(calls.length,2);
  assert.ok(!calls[1].includes(url));
  assert.match(calls[1],/reference-1.png/);
  assert.deepEqual(refs,[url]);
});

test('an inaccessible visual reference stops before generation without falling back to text', async t => {
  const { opts, command } = fixture(t);
  const cli = command('invoke();done(write(id))',false);
  const spawnCli = t.mock.fn(cli.spawnCli);
  await assert.rejects(generateAgyImage({...opts,referencePaths:['https://pictures.example/photo.png'],
    readWebImage: async ()=>{throw Error('HTTP 404');}
  }, {...cli,spawnCli}),/参考图.*404/);
  assert.equal(spawnCli.mock.callCount(),0);
});

test('a failed or already attempted generation may not start another CLI from a stray URL response', async t=>{
  const {opts,command}=fixture(t);
  for(const first of [
    'log({event:"step_update",step_update:{conversation_id:id,step_type:"subagent",subagent_info:{subagents:[{type_name:"image-generator",conversation_id:sub}]},state:"ACTIVE"}});',
    'log({event:"step_update",step_update:{conversation_id:id,step_type:"tool",tool_name:"generate_image",state:"DONE"}});',
    'log({event:"step_update",step_update:{conversation_id:id,step_type:"subagent",tool_name:"invoke_subagent",state:"ERROR"}});',
    'log({event:"step_update",step_update:{conversation_id:id,step_type:"subagent",tool_name:"invoke_subagent",state:"ACTIVE"}});'
  ]){
    const cli=command(first+'done('+JSON.stringify(JSON.stringify({referenceUrls:['https://pictures.example/a.png']}))+')');
    const spawnCli=t.mock.fn(cli.spawnCli);
    await assert.rejects(generateAgyImage({...opts,readWebImage:async()=>pixel},{...cli,spawnCli}));
    assert.equal(spawnCli.mock.callCount(),1);
  }
});

test('web disabled rejects network research and keeps working for ordinary local edits',async t=>{
  const {opts,command}=fixture(t);
  const cli=command('invoke();done(write(sub))');
  const picture=await generateAgyImage({...opts,webEnabled:false},{...cli,spawnCli(bin,args,cwd){
    const settings=JSON.parse(args[args.indexOf('--settings')+1]);
    assert.ok(settings.permissions.deny.includes('read_url(*)'));
    assert.doesNotMatch(args[1], /search_web/);
    return cli.spawnCli(bin,args,cwd);
  }});
  assert.equal(picture.height,1);
});

test('agy accepts a real image in the current subagent directory and isolates temporary references', async t => {
  const {opts,command,outputDir} = fixture(t);
  let progress=0;
  const image = await generateAgyImage({...opts,onProgress:()=>progress++},command('invoke();done(write(sub))'));
  assert.deepEqual(image,{path:path.join(outputDir,'result.png'),width:1,height:1});
  assert.deepEqual(fs.readFileSync(image.path),pixel);
  assert.deepEqual(fs.readdirSync(outputDir),['result.png']);
  assert.ok(progress > 0);
});

test('text-only drawing accepts a new artifact without trusting the path mentioned in the response', async t => {
  const { opts, command, outputDir } = fixture(t);
  const runtime = command([
    'invoke();',
    'const dir = path.join(root, id); fs.mkdirSync(dir, {recursive: true});',
    'fs.writeFileSync(path.join(dir, "drawing.png"), Buffer.from("' + pixel.toString('base64') + '", "base64"));',
    'done("../outside.jpg");',
  ].join('\n'), false);
  const image = await generateAgyImage({ ...opts, referencePaths: [] }, runtime);
  assert.equal(image.path, path.join(outputDir, 'result.png'));
  assert.deepEqual(fs.readFileSync(image.path), pixel);
});

test('agy rejects fake success, unrelated files, a stale artifact and a damaged PNG',async t=>{
  const {opts,command,outputDir}=fixture(t);
  for (const script of [
    "done('Tool unavailable')",
    "invoke();done(write('other'))",
    "invoke();write(id);log({event:'result',result:{conversation_id:sub,status:'SUCCESS'}})",
    "invoke();write(id);done('denied','ERROR')",
    "invoke();const p=write(id);fs.utimesSync(p,1,1);done(p)",
    "invoke();const p=write(id);fs.truncateSync(p,30);done(p)",
    "invoke();const p=write(id);const b=fs.readFileSync(p);b.fill(0,40,54);fs.writeFileSync(p,b);done(p)",
  ]) {
    await assert.rejects(generateAgyImage(opts,command(script)),/图片|产物/);
    assert.ok(!fs.existsSync(path.join(outputDir,'result.png')));
  }
});

test('a nominally successful parent preserves the generator quota reset and never launches a second job',async t=>{
  const { opts, command }=fixture(t);
  const script=[
    'invoke();',
    'fs.writeFileSync(cliLog, "generate_image.go:173] error generating image: HTTP 429. Your quota will reset after 2h21m27s. hidden");',
    'done("No output");',
  ].join('\n');
  const cli=command(script);
  const spawnCli=t.mock.fn(cli.spawnCli);
  await assert.rejects(generateAgyImage(opts,{...cli,spawnCli}),err=>{
    assert.match(String(err),/额度.*2h21m27s/);
    assert.doesNotMatch(String(err),/hidden/);
    return true;
  });
  assert.equal(spawnCli.mock.callCount(),1);
});

test('generated images retain the observed reference status without exposing private subagent text',async t=>{
  for (const [argument,expected] of [['[path.resolve("reference-1.png")]','passed'],['[]','missing'],['null','unknown']] as const) {
    const {opts,command}=fixture(t);
    const script=[
      'invoke();',
      'const logDir=path.join(root,sub,".system_generated","logs");fs.mkdirSync(logDir,{recursive:true});',
      'const paths='+argument+';',
      'if(paths)fs.writeFileSync(path.join(logDir,"transcript.jsonl"),JSON.stringify({tool_calls:[{name:"generate_image",args:{Prompt:"private-generator-sentinel",ImagePaths:JSON.stringify(paths)}}]}));',
      'done(write(sub));',
    ].join('\n');
    const checks:string[]=[];
    const result=await generateAgyImage({...opts,onReferenceCheck:status=>checks.push(status)},command(script));
    assert.deepEqual(checks,[expected]);
    assert.ok(fs.existsSync(result.path));
    assert.doesNotMatch(JSON.stringify(result), /private-generator-sentinel/);
  }
});

test('a service failure preserves evidence of a submitted picture independently of the output',async t=>{
  const {opts,command,outputDir}=fixture(t);
  const cli=command([
    'invoke();',
    'const logs=path.join(root,sub,".system_generated","logs");fs.mkdirSync(logs,{recursive:true});',
    'fs.writeFileSync(path.join(logs,"transcript.jsonl"),JSON.stringify({tool_calls:[{name:"generate_image",args:{ImagePaths:JSON.stringify([path.resolve("reference-1.png")])}}]}));',
    'fs.writeFileSync(cliLog,"generate_image.go:173] error generating image: HTTP 503: No capacity available");',
    'done("No image");',
  ].join('\n'));
  const checks:string[]=[];
  await assert.rejects(generateAgyImage({...opts,onReferenceCheck:status=>checks.push(status)},cli),/容量/);
  assert.deepEqual(checks,['passed']);
  assert.ok(!fs.existsSync(outputDir));
});

test('a research result cannot turn a local path into a reference or run an unbounded lookup loop',async t=>{
  const {opts,command}=fixture(t);
  for(const [ref,expected] of [['C:/private-file.png',1],['https://images.example/photo.png',2]] as const){
    const runtime=command('done('+JSON.stringify(JSON.stringify({referenceUrls:[ref]}))+')');
    const spawnCli=t.mock.fn(runtime.spawnCli);
    await assert.rejects(generateAgyImage({...opts,readWebImage:async()=>pixel},{...runtime,spawnCli}),/参考图/);
    assert.equal(spawnCli.mock.callCount(),expected);
  }
});

test('agy returns bounded quota diagnostics without echoing private text',async t=>{
  const {opts,command}=fixture(t);
  await assert.rejects(generateAgyImage(opts,command("done('quota exhausted, resets at 2026-12-25T01:00:00Z private-text','ERROR')")),err=>{
    assert.match(String(err),/额度.*2026-12-25T01:00:00Z/);
    assert.doesNotMatch(String(err),/private-text/);
    return true;
  });
});

test('agy stops on interactive authentication without accepting a code or retrying', async t => {
  const { opts, command } = fixture(t);
  const runtime = command([
    "process.stderr.write('Waiting for browser authenti');",
    "setTimeout(() => process.stderr.write('cation: https://example.invalid/private-link'), 25);",
    "setInterval(() => {}, 1000);",
  ].join('\n'));
  const spawn = t.mock.fn(runtime.spawnCli);
  await assert.rejects(generateAgyImage({ ...opts, timeoutMs: 2500 }, { ...runtime, spawnCli: spawn }), err => {
    assert.match(String(err), /授权.*停止.*重试/);
    assert.doesNotMatch(String(err), /private-link|超时/);
    return true;
  });
  assert.equal(spawn.mock.callCount(), 1);
});

test('agy distinguishes a failed network refresh from a required sign-in and unrelated image text', async t => {
  const { opts, command } = fixture(t);
  const failed = (detail: string) => generateAgyImage(opts, command("done(" + JSON.stringify(detail) + ",'ERROR')"));
  await assert.rejects(failed('token refresh failed due to network error: EOF; authentication timed out'), /网络.*重试/);
  await assert.rejects(failed('authentication required'), /授权.*停止/);
  await assert.rejects(failed('image-generator cannot draw a sign-in form'), /产物/);
});

test('agy reports a generator 503 even if the parent hangs, and stops on a silent login fallback', async t => {
  const { opts, command } = fixture(t);
  for (const [detail, expected] of [
    ['generate_image.go:173] error generating image: transport error (Unavailable, HTTP 503): No capacity available for model test-private', /容量/],
    ['printmode.go:453] Print mode: triggering interactive OAuth', /授权.*停止/],
  ] as const) {
    const runtime = command([
      'fs.mkdirSync(path.dirname(cliLog), {recursive:true});',
      'fs.writeFileSync(cliLog,' + JSON.stringify(detail) + ');',
      'setInterval(()=>{},1000);',
    ].join('\n'));
    await assert.rejects(generateAgyImage({ ...opts, timeoutMs: 4000 }, runtime), err => {
      assert.match(String(err), expected);
      assert.doesNotMatch(String(err), /test-private|超时/);
      return true;
    });
  }
});

test('agy delegates opaque QQ references to the media service and stops before launch on failure',async t=>{
  const {opts,command}=fixture(t);
  const requested: string[] = [];
  const readReference = async (ref: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    requested.push(ref);
    if (ref !== 'qqimg:ok') throw Error('过期引用');
    return pixel;
  };
  const runtime = command('invoke();done(write(id))');
  await assert.rejects(generateAgyImage({...opts,readReference,referencePaths:['qqimg:missing']},runtime),/过期引用/);
  const picture = await generateAgyImage({...opts,readReference,referencePaths:['qqimg:ok']},runtime);
  assert.deepEqual(requested,['qqimg:missing','qqimg:ok']);
  assert.deepEqual(fs.readFileSync(picture.path), pixel);
});

test('agy timeout and active cancellation stop the job without publishing a partial file',async t=>{
  const {opts,controller,command,outputDir}=fixture(t);
  const idle=command('setInterval(()=>{},1000)');
  await assert.rejects(generateAgyImage({...opts,timeoutMs:200},idle),/超时/);
  await assert.rejects(generateAgyImage({...opts,onProgress:()=>controller.abort()},idle),/Abort|取消/);
  assert.ok(!fs.existsSync(path.join(outputDir,'result.png')));
});

test('a stable artifact survives a missing CLI result and can be verified after restart',async t=>{
  const {opts,command,outputDir}=fixture(t);
  assert.equal(await recoverAgyImage(outputDir),null);
  const image = await generateAgyImage(opts,command("invoke();write(id);setInterval(()=>{},1000)"));
  assert.deepEqual(await recoverAgyImage(outputDir),image);
  fs.writeFileSync(path.join(outputDir,'result.jpg'),pixel);
  await assert.rejects(recoverAgyImage(outputDir),/多张/);
  fs.unlinkSync(path.join(outputDir,'result.jpg'));
  fs.truncateSync(image.path,30);
  await assert.rejects(recoverAgyImage(outputDir),/图片/);
});

test('an explicitly canceled draw cannot publish an existing agy artifact',async t=>{
  const {opts,command,outputDir,controller}=fixture(t);
  let messages=0;
  const interrupted = generateAgyImage({...opts,onProgress() {
    if (++messages === 2) controller.abort();
  }},command("write(id);invoke();setInterval(()=>{},1000)"));
  await assert.rejects(interrupted,/取消/);
  assert.equal(await recoverAgyImage(outputDir),null);
});

test('a restart cannot recover an image via an unrelated directory junction', async t => {
  const { outputDir } = fixture(t);
  const other = path.join(path.dirname(outputDir), 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'result.png'), pixel);
  fs.symlinkSync(other, outputDir, 'junction');
  await assert.rejects(recoverAgyImage(outputDir), /目录/);
});
