import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {connectMcpServer} from '../src/runtime/mcp-client.ts';

test('foreground workspace MCP reads delivered files, searches, pages and stays inside workspace', async t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'qqc-read-'));
  const ws = path.join(root,'state','workspace');
  fs.mkdirSync(path.join(ws,'projects'),{recursive:true});
  fs.writeFileSync(path.join(ws,'projects','test.md'),'alpha\nBeta 中文\nend');
  fs.writeFileSync(path.join(root,'other.txt'),'outside');
  fs.symlinkSync(root,path.join(ws,'link'),'junction');
  const client = await connectMcpServer('life',{command:process.execPath,args:[path.resolve('src/life/mcp-server.ts')],
    env:{QQ_COMPANION_ROOT:root,LIFE_MCP_ACTOR:'foreground',LIFE_ORIGIN:'foreground'}});
  t.after(()=>{client?.close();fs.rmSync(root,{recursive:true,force:true})});
  assert.ok(client);
  const call=async(args:Record<string,unknown>)=> {
    const r=await client.callTool('self_workspace',args);
    assert.ok(!r.isError,JSON.stringify(r.content));
    return JSON.stringify(r.content);
  };
  assert.match(await call({action:'list'}),/projects/);
  assert.match(await call({action:'stat',path:'projects/test.md'}),/bytes/);
  const page=await call({action:'read',path:path.join(ws,'projects/test.md'),start:2,end:2});
  assert.match(page,/Beta 中文/);
  assert.doesNotMatch(page,/alpha|end"/);
  assert.match(await call({action:'search',query:'beta'}),/test.md/);
  for(const name of ['../../other.txt','link/other.txt',path.join(root,'other.txt')]){
    const result=await client.callTool('self_workspace',{action:'read',path:name});
    assert.ok(result.isError);
    assert.doesNotMatch(JSON.stringify(result.content),/outside/);
  }
});
