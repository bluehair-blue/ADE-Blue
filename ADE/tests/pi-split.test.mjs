import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {installSplitCommand} from '../src/pi-split.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {listenSafe} from './fixtures/safe-listen.mjs';

test('split forwards live selection without old conversation or project, prevents concurrent duplicate launch',async()=>{
 let command,release;const calls=[],notes=[];
 installSplitCommand({registerCommand:(name,c)=>{assert.equal(name,'split');command=c;}},{getSession:()=>({thinkingLevel:'high'}),openSplit:async spec=>{calls.push(spec);await new Promise(r=>release=r);return {status:'ready'};}});
 const ctx={model:{provider:'google-vertex',id:'gemini-4-argon'},ui:{notify:(...args)=>notes.push(args)}};
 assert.deepEqual(command.getArgumentCompletions('d').map(i=>i.value),['down']);
 const launching=command.handler('down',ctx);await command.handler('right',ctx);assert.equal(calls.length,1);release();await launching;
 assert.equal(calls[0].provider,'gemini');assert.equal(calls[0].model,'gemini-4-argon');assert.equal(calls[0].thinkingLevel,'high');assert.equal(calls[0].layout,'down');assert.equal(calls[0].projectId,undefined);assert.equal(calls[0].instruction,undefined);assert.ok(notes.some(([n])=>n.includes('중복')));
});

test('split selector cancellation, invalid argument and uncertain launch never retry',async()=>{
 let command,calls=0;const notes=[];
 installSplitCommand({registerCommand:(_,c)=>command=c},{getSession:()=>({}),openSplit:async()=>{calls++;throw Error('network');}});
 const ctx={ui:{select:async()=>undefined,notify:text=>notes.push(text)}};
 await command.handler('',ctx);await command.handler('wrong',ctx);assert.equal(calls,0);await command.handler('tab',ctx);assert.equal(calls,1);assert.match(notes.at(-1),/자동 재실행하지 않았습니다/);
});

test('split says when it fell back to a new tab, and a failed split points to /split tab without retrying',async()=>{
 let command,result;const calls=[],notes=[];
 installSplitCommand({registerCommand:(_,c)=>command=c},{getSession:()=>({}),openSplit:async spec=>{calls.push(spec);if(result instanceof Error)throw result;return result;}});
 const ctx={ui:{notify:(...note)=>notes.push(note)}};
 const run=async(layout,next)=>{result=next;await command.handler(layout,ctx);return notes.at(-1);};
 let note=await run('right',{status:'launching',placement:'fallback-new-tab',placementReason:'foreground-other-window'});
 assert.match(note[0],/현재 창을 확인하지 못해 새 탭으로 열었습니다\(맨 앞 터미널 탭이 이 콘솔이 아님\)/);assert.equal(note[1],'warning');
 note=await run('down',{status:'launching',placement:'fallback-new-tab',placementReason:'something-new'});assert.match(note[0],/새 탭으로 열었습니다\(something-new\)/);
 for(const [layout,placement] of [['right','split-current'],['tab','tab-current'],['right',undefined]]){note=await run(layout,{status:'launching',placement});assert.match(note[0],/^새 Pi 콘솔을 열었습니다/);assert.equal(note[1],'info');}
 assert.equal(calls.length,5);
 note=await run('right',{status:'error',error:'Launch was not confirmed.',placement:'split-current'});
 assert.match(note[0],/Launch was not confirmed.*창이 좁으면 분할되지 않을 수 있으니 \/split tab을 쓰세요/);
 note=await run('down',Error('network'));assert.match(note[0],/자동 재실행하지 않았습니다.*\/split tab을 쓰세요/);
 note=await run('tab',Error('network'));assert.doesNotMatch(note[0],/창이 좁으면/);
 assert.equal(calls.length,8,'one request per command');
});

test('connectPiMonitor.openSplit always sends callerSurfaceId (main by default or explicit surfaceId)',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-split-client-'));
 t.after(()=>fs.rmSync(runtimeDir,{recursive:true,force:true}));
 const received=[];
 const server=http.createServer((req,res)=>{
  let body='';req.on('data',c=>body+=c);req.on('end',()=>{
   const url=req.url.split('?')[0];
   if(url==='/api/external/connect'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({connectionId:'c1',projectId:'p1',workerId:'w1',runtimeDir,monitorUrl:'http://127.0.0.1/monitor.html'}));return;}
   if(url==='/api/external/c1/commands'){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': ok\n\n');return;}
   if(url==='/api/pi/surfaces'){received.push(JSON.parse(body));res.setHeader('Content-Type','application/json');res.end(JSON.stringify({status:'launching',placement:'split-current'}));return;}
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true}));
  });
 });
 await listenSafe(server);
 t.after(()=>{server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${server.address().port}`;
 const mainClient=await connectPiMonitor({server:base,projectId:'p1',runtimeDir});
 t.after(()=>mainClient.close());
 await mainClient.openSplit({id:'s1',layout:'right'});
 const paneClient=await connectPiMonitor({server:base,projectId:'p1',surfaceId:'pane-7',runtimeDir});
 t.after(()=>paneClient.close());
 await paneClient.openSplit({id:'s2',layout:'down'});
 assert.deepEqual(received.map(r=>({id:r.id,layout:r.layout,callerSurfaceId:r.callerSurfaceId})),[
  {id:'s1',layout:'right',callerSurfaceId:'main'},
  {id:'s2',layout:'down',callerSurfaceId:'pane-7'},
 ]);
});
