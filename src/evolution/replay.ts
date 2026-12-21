import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface AnonymousReplayCase {
  scenarioId: string;
  baseline: string;
  candidate: string;
  passed: boolean;
  details: string;
}
export const scenarios = ['relationship','memory_access','continuity','external_state','mock_model','no_contact','proactive','observation'];

function exercise(target: string, commit?: string, failModel = false): Record<string,string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqc-replay-'));
  try {
    if (commit) {
      if (!/^[a-f0-9]{7,40}$/i.test(commit)) throw Error('无效基线');
      const archive = spawnSync('git',['archive',commit,'src'],{cwd:target,windowsHide:true,maxBuffer:33554432});
      if (archive.status || !archive.stdout?.length || spawnSync('tar',['-xf','-'],{input:archive.stdout,cwd:dir,windowsHide:true}).status !== 0)
        throw Error('无法提取 Git 基线');
    } else {
      fs.cpSync(path.join(target,'src'),path.join(dir,'src'),{recursive:true,filter:file=>{
        const stat = fs.lstatSync(file);
        return stat.isDirectory() || (stat.isFile() && file.endsWith('.ts'));
      }});
    }
    fs.copyFileSync(new URL('./replay-fixture.mjs',import.meta.url),path.join(dir,'fixture.mjs'));
    fs.writeFileSync(path.join(dir,'package.json'),'{"type":"module"}');
    const child = spawnSync(process.execPath,['--permission','--allow-fs-read='+dir,'--allow-fs-write='+dir,
      'fixture.mjs',failModel?'fail':'ok'],{cwd:dir,encoding:'utf8',windowsHide:true,timeout:20000,
      env:{SystemRoot:process.env.SystemRoot,TEMP:dir,TMP:dir,HOME:dir,USERPROFILE:dir}});
    if (child.status !== 0) throw Error(child.error?.message || child.stderr.replaceAll(dir,'<fixture>').slice(0,600));
    return JSON.parse(child.stdout.trim());
  } finally { fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}); }
}

export function runAnonymousReplay(target: string, baseCommit: string, failModel = false): AnonymousReplayCase[] {
  try {
    if (!baseCommit) throw Error('缺少基线提交');
    const baseline = exercise(target,baseCommit);
    const candidate = exercise(target,undefined,failModel);
    return scenarios.map(scenarioId => {
      const result = candidate[scenarioId] || '缺少结果';
      return {scenarioId,baseline:baseline[scenarioId] || '缺少结果',candidate:result,
        passed:result==='ok',details:result==='ok'?'':result};
    });
  } catch (err) {
    return [{scenarioId:'offline_runner',baseline:'未完成',candidate:'未完成',passed:false,details:String(err)}];
  }
}
