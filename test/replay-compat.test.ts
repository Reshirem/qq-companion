import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAnonymousReplay, scenarios } from '../src/evolution/replay.ts';

test('anonymous replay isolates absent baseline APIs, broken candidates, and unavailable baselines', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qqc-replay-compat-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const git = (...args:string[]) => execFileSync('git',args,{cwd:dir,encoding:'utf8',windowsHide:true}).trim();
  git('init','--quiet');
  git('config','core.autocrlf','false');
  fs.cpSync(path.resolve(import.meta.dirname,'../src'),path.join(dir,'src'),{
    recursive:true,filter:item => fs.statSync(item).isDirectory() || item.endsWith('.ts'),
  });
  const file = path.join(dir,'src/web/memory-routes.ts');
  const original = fs.readFileSync(file,'utf8');
  fs.rmSync(file);
  git('add','--','src');
  const noModule = git('write-tree');
  fs.writeFileSync(file,'export const legacy = true;');
  git('add','--','src');
  const evalFile = path.join(dir,'src/runtime/eval-store.ts');
  const evalSource = fs.readFileSync(evalFile,'utf8');
  fs.writeFileSync(evalFile,'export class EvalStore {}');
  git('add','--','src');
  fs.writeFileSync(evalFile,evalSource);
  const noExport = git('write-tree');
  fs.writeFileSync(file,original);
  for (const baseline of [noModule,noExport]) {
    const rows = runAnonymousReplay(dir,baseline);
    if (baseline === noExport) assert.match(rows.find(row=>row.scenarioId==='observation')!.baseline,/不支持：countObservationSamples/);
    assert.deepEqual(rows.map(row=>row.scenarioId),scenarios);
    assert.ok(rows.every(row=>row.passed && row.candidate === 'ok'));
    assert.match(rows.find(row=>row.scenarioId==='memory_access')!.baseline,/不支持/);
    assert.equal(rows.find(row=>row.scenarioId==='relationship')!.baseline,'ok');
  }
  const absent = runAnonymousReplay(dir,'');
  assert.equal(absent.length,scenarios.length);
  assert.ok(absent.every(row=>!row.passed && row.candidate==='ok' && row.details.includes('基线')));
  fs.writeFileSync(file,'throw new Error("broken module");');
  const bad = runAnonymousReplay(dir,noModule);
  const failed = bad.filter(row=>!row.passed);
  assert.equal(failed.length,1);
  assert.equal(failed[0].scenarioId,'memory_access');
  assert.match(failed[0].details,/broken module/);
});
