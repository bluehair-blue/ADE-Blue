// 바탕화면 위젯(AdeBlue.exe)은 ADE와 따로 배포되므로, 위젯이 읽는 HTTP 응답, DOM 신호, 런타임 파일을 여기서 고정한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {chromium} from 'playwright';
import {appRoot} from '../src/config.mjs';
import {createApp} from '../src/server.mjs';
import {isBlockedPort} from './fixtures/safe-listen.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const run=promisify(execFile);
const powershell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const PROJECT_NAME='계약 프로젝트';

function sandbox(){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-widget-contract-')));
 const project=path.join(root,'projects',PROJECT_NAME),runtime=path.join(root,'runtime');
 fs.mkdirSync(project,{recursive:true});fs.mkdirSync(runtime,{recursive:true});
 return {root,project,runtime,remove:()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:150})};
}
function seedConversation({runtime,project},owner='pi-contract',file='conversation.jsonl',sessionId='session-contract'){
 const dir=path.join(runtime,'pi',owner,'sessions'),at=new Date(Date.now()-60000).toISOString();
 fs.mkdirSync(dir,{recursive:true});
 const lines=[{type:'session',id:sessionId,cwd:project,timestamp:at},{type:'message',timestamp:at,message:{role:'user',content:'계약 확인 지시'}},{type:'message',timestamp:at,message:{role:'assistant',content:[{type:'text',text:'계약 확인 응답'}]}}];
 fs.writeFileSync(path.join(dir,file),lines.map(line=>JSON.stringify(line)).join('\n')+'\n');
 return {key:createHash('sha256').update(['pi',owner,file].join('/')).digest('hex'),sessionId};
}
async function openApp(t,options={}){
 const box=sandbox(),conversation=seedConversation(box),app=await createApp({projects:fixtureProjects(box.root),runtime:box.runtime,port:0,...options});
 t.after(async()=>{await app.close();box.remove();});
 return {...box,conversation,app,read:async route=>{const response=await fetch(app.url+route);assert.equal(response.status,200,route);return response.json();}};
}
const freePort=()=>new Promise((resolve,reject)=>{const probe=net.createServer();probe.once('error',reject);probe.listen(0,'127.0.0.1',()=>{const {port}=probe.address();probe.close(()=>isBlockedPort(port)?freePort().then(resolve,reject):resolve(port));});});
async function waitForHealth(port,child){
 const deadline=Date.now()+30000;
 while(Date.now()<deadline){
  assert.equal(child.exitCode,null,'server exited during startup');
  try{return await (await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1000)})).json();}catch{await new Promise(resolve=>setTimeout(resolve,100));}
 }
 throw Error('server did not answer /api/health');
}

test('GET /api/health identifies the service the widget and Restart-Ade expect',async t=>{
 const {read}=await openApp(t),health=await read('/api/health');
 assert.equal(health.service,'project-ade');assert.equal(health.standaloneRuntime,1);
 assert.equal(health.idleStop,true,'Restart-Ade refuses a server without normal stop');
 assert.equal(health.externalBridge,1,'Start-PiSurface refuses a server without the Pi bridge');
});

for(const entry of ['server.mjs','start.mjs'])test(`${entry} starts on ADE_PORT, records its process and stops when idle`,async t=>{
 const box=sandbox(),port=await freePort();
 const child=spawn(process.execPath,[path.join(appRoot,'src',entry)],{cwd:appRoot,windowsHide:true,stdio:'ignore',env:{...process.env,ADE_PORT:String(port),ADE_LIBRARY_ROOT:box.root,ADE_RUNTIME_DIR:box.runtime,ADE_ENV_FILE:path.join(box.root,'absent.env')}});
 const exited=new Promise(resolve=>child.once('exit',resolve));
 t.after(async()=>{if(child.exitCode===null){child.kill();await exited;}box.remove();});
 const health=await waitForHealth(port,child);
 assert.equal(health.service,'project-ade');assert.equal(health.standaloneRuntime,1);
 const record=JSON.parse(fs.readFileSync(path.join(box.runtime,'server-process.json'),'utf8'));
 assert.equal(record.pid,child.pid);assert.equal(record.root,appRoot);assert.equal(record.url,`http://127.0.0.1:${port}`);assert.ok(Number.isFinite(Date.parse(record.startedAt)));
 const stop=await fetch(`http://127.0.0.1:${port}/api/service/stop`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
 assert.equal(stop.status,200);assert.equal((await stop.json()).stopping,true);
 let timer;const timeout=new Promise(resolve=>{timer=setTimeout(resolve,20000,'timeout');});
 const outcome=await Promise.race([exited,timeout]);clearTimeout(timer);
 assert.notEqual(outcome,'timeout','Restart-Ade waits 20 seconds for the old server to exit');
});

test('GET /api/state lists projects by id, name and full path',async t=>{
 const {read,project}=await openApp(t),state=await read('/api/state');
 assert.ok(state.projects.length>0);
 for(const item of state.projects)for(const key of ['id','name','path'])assert.equal(typeof item[key],'string',key);
 const own=state.projects.find(item=>item.path===project);
 assert.ok(own,'the widget maps a folder to a project by exact path');assert.equal(own.name,PROJECT_NAME);
 assert.ok(Array.isArray(state.workers));assert.ok(Array.isArray(state.tasks),'Assert-AdeIdle reads workers and tasks');
});

test('GET /api/sessions keeps the key, session ID, matched project and title, and /api/threads opens by both run ID and legacy key',async t=>{
 const {app,read,project,conversation}=await openApp(t),[{sessions},{projects}]=await Promise.all([read('/api/sessions'),read('/api/state')]);
 const own=projects.find(item=>item.path===project),matches=sessions.filter(item=>item.key===conversation.key||item.sessionId===conversation.sessionId);
 assert.equal(matches.length,1,'the widget refuses anything but one match');
 assert.equal(matches[0].key,conversation.key,'key is sha256 of store/owner/file');assert.equal(matches[0].sessionId,conversation.sessionId);
 assert.equal(matches[0].matchedProjectId,own.id);assert.equal(matches[0].title,'계약 확인 지시');
 app.store.db.putRun({id:'run:pi-contract:r-contract',kind:'instruction',projectId:own.id,workerId:'pi-contract',runId:'r-contract',conversationId:conversation.key,purpose:'계약 확인 지시',status:'completed',lastResponse:'계약 확인 응답',startedAt:new Date().toISOString(),endedAt:new Date().toISOString()});
 const byRun=await read('/api/threads/'+encodeURIComponent('run:pi-contract:r-contract'));
 const byLegacyKey=await read('/api/threads/'+encodeURIComponent(conversation.key));
 assert.equal(byRun.thread.id,'run:pi-contract:r-contract');assert.equal(byRun.requestedId,'run:pi-contract:r-contract');
 assert.equal(byLegacyKey.thread.id,'run:pi-contract:r-contract');assert.equal(byLegacyKey.requestedId,conversation.key);
 assert.equal(byLegacyKey.participants[0].output,'계약 확인 응답');
});

test('the monitor URL the widget builds raises its readiness signals',async t=>{
 const {app,read,project,conversation}=await openApp(t),own=(await read('/api/state')).projects.find(item=>item.path===project);
 const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:1424,height:901}});
 await page.goto(`${app.url}/monitor.html?follow=off&project=${encodeURIComponent(own.id)}`);
 await page.waitForFunction(id=>Boolean(document.querySelector('#project-name')&&new URLSearchParams(location.search).get('project')===id),own.id,{timeout:12000});
 await page.waitForFunction(name=>document.querySelector('#project-name')?.textContent===name,PROJECT_NAME,{timeout:12000});
 await page.goto(`${app.url}/monitor.html?follow=off&project=${encodeURIComponent(own.id)}&session=${encodeURIComponent(conversation.key)}`);
 await page.waitForFunction(key=>document.querySelector('.session-reader[open]')?.dataset.loadedKey===key,conversation.key,{timeout:12000});
 assert.equal(await page.locator('#project-name').textContent(),PROJECT_NAME);
});

test('launch-pi --check reports a ready ADE server',{skip:process.platform!=='win32'},async t=>{
 const {app,runtime}=await openApp(t);
 const {stdout}=await run(process.execPath,[path.join(appRoot,'src','launch-pi.mjs'),'--check','--server',app.url,'--runtime',runtime],{windowsHide:true,timeout:30000,env:{...process.env,ADE_RUNTIME_DIR:runtime}});
 const result=JSON.parse(stdout);assert.equal(result.ready,true);assert.equal(result.server,app.url);
});

test('Start-PiSurface writes the pi-surface.json fields the widget reads',{skip:process.platform!=='win32'},async t=>{
 const box=sandbox();t.after(box.remove);
 const source=fs.readFileSync(path.join(appRoot,'scripts','Start-PiSurface.ps1'),'utf8');
 const functions=source.slice(source.indexOf('function Read-Surface'),source.indexOf('function Is-SurfaceAlive'));
 const record=source.split(/\r?\n/).find(line=>line.trim().startsWith('$record = [ordered]@{pid=$PID'));
 const failure=source.match(/\$record\.status='error';.*?Write-Surface \$record/)?.[0];
 assert.ok(record&&failure,'surface record lines exist');
 const surfaceFile=path.join(box.runtime,'pi-surface.json'),script=path.join(box.root,'surface.ps1');
 const body=(after)=>`$ErrorActionPreference='Stop'\n$surfaceFile=$env:CONTRACT_SURFACE\n$utf8=New-Object System.Text.UTF8Encoding($false)\n$Server='http://127.0.0.1:47950'\n$Project='contract'\n$pendingNewInstruction=$false\n${functions}\nAdd-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AdePiConsole { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'\n${record}\nWrite-Surface $record\n${after}`;
 const write=async after=>{fs.writeFileSync(script,body(after));await run(powershell,['-NoLogo','-NoProfile','-File',script],{windowsHide:true,timeout:30000,env:{...process.env,CONTRACT_SURFACE:surfaceFile}});return JSON.parse(fs.readFileSync(surfaceFile,'utf8'));};
 const started=await write('');
 assert.ok(Number.isInteger(started.pid));assert.ok(Number.isFinite(Date.parse(started.startedAt)));assert.equal(started.status,'starting');
 const url=new URL(started.monitorUrl);assert.equal(url.protocol,'http:');assert.equal(url.hostname,'127.0.0.1');assert.equal(url.pathname,'/monitor.html');
 const failed=await write(`try{throw 'contract failure'}catch{$record=Read-Surface;${failure}}`);
 assert.equal(failed.status,'error');assert.equal(failed.error,'contract failure');
});

test('open Pi windows are visible to Restart-Ade and block a normal stop',async t=>{
 let live=true;
 const {app,read,runtime}=await openApp(t,{surfaceOptions:{isAlive:async()=>live}});
 fs.writeFileSync(path.join(runtime,'pi-surface.json'),JSON.stringify({pid:4242,startedAt:new Date().toISOString(),status:'ready',monitorUrl:app.url+'/monitor.html',projectId:'contract'}));
 let [surface]=(await read('/api/pi/surfaces')).surfaces;
 assert.equal(surface.id,'main');assert.equal(surface.alive,true);assert.equal(surface.status,'ready');
 const refused=await fetch(app.url+'/api/service/stop',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
 assert.equal(refused.status,409);
 live=false;[surface]=(await read('/api/pi/surfaces')).surfaces;
 assert.equal(surface.alive,false);assert.equal(surface.status,'closed');
});
