import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { NativeQQ } from '../src/qq/native-qq.ts';
import { openNativeReminders } from '../src/qq/native-reminders.ts';

function sandbox(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'qq-recovery-'));
  t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true}));
  return rootDir;
}

test('reminder store tolerates a short lock, reports persistent contention and can retry safely',async t=>{
  const file = path.join(sandbox(t),'reminders.db');
  const store = openNativeReminders(file);
  const other = new DatabaseSync(file);
  try {
    store.replace('test');
    const worker = new Worker(`
      const { parentPort,workerData }=require('node:worker_threads');
      const db=new (require('node:sqlite').DatabaseSync)(workerData);
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      setTimeout(()=>{db.exec('COMMIT');db.close()},40);
    `,{eval:true,workerData:file});
    const exit = once(worker,'exit');
    await once(worker,'message');
    const key='group:10001';
    try {store.add(key,{messageId:'77',seq:1,reason:'at',time:1,userId:'20001'});}
    finally {await exit;}
    other.exec('BEGIN IMMEDIATE');
    assert.throws(()=>store.acknowledge(key,{unreadCount:0},[1]),/locked|busy/);
    other.exec('ROLLBACK');
    assert.equal(store.load()?.conversations[key].unread.length,1);
    store.acknowledge(key,{unreadCount:0},[1]);
    assert.equal(store.load()?.conversations[key].unread.length,0);
  } finally {other.close();store.close();}
});

test('missing NTQQ environments have separate, actionable diagnostics and honor fallback state',t=>{
  const rootDir=sandbox(t);
  const qq=new NativeQQ({rootDir,ntqqStateDir:'fallback'});
  assert.match(qq.health.hint,/ntqq-probe/);
  assert.match(qq.health.readerError,/ntqq-reader/);
  const dir=path.join(rootDir,'fallback','ntqq-reader','venv','Scripts');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'python.exe'),'');
  const partial=new NativeQQ({rootDir,ntqqStateDir:'fallback'});
  assert.match(partial.health.readerError,/ntqq_vfs.dll/);
});

test('reader reconnects at 2/5/15/30 s, resets after stable operation, stops with channel',t=>{
  const rootDir=sandbox(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1});
  const qq=new NativeQQ({rootDir});
  const socket=new PassThrough();
  const calls: Array<ReturnType<typeof child>>=[];
  function child(){return Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){},
  });}
  // Stub process creation only. Drive the actual stream parser, health events and timers.
  const fake=qq as unknown as {spawnPython:()=>unknown;accept:(s:PassThrough)=>void;token:string};
  fake.spawnPython=()=>{const p=child();calls.push(p);return p;};
  fake.accept(socket);
  socket.write(JSON.stringify({hello:fake.token,account:'10001',pid:1,uid:'self'})+'\n');
  try {
    assert.equal(calls.length,1);
    for (const seconds of [2,5,15,30,30,2]) {
      const current=calls.at(-1)!;
      const n: number = calls.length;
      current.stdout.write('{"ready":true}\n');
      assert.ok(qq.health.readerReady);
      if (n === 6) t.mock.timers.tick(60_000);
      current.emit('close');
      assert.equal(qq.health.readerReady,false);
      t.mock.timers.tick(seconds*1000-1);
      assert.equal(calls.length,n);
      t.mock.timers.tick(1);
      assert.equal(calls.length,n+1);
    }
    calls.at(-1)!.emit('close');
  } finally {qq.close();}
  const n=calls.length;
  t.mock.timers.tick(60_000);
  assert.equal(calls.length,n);
});
