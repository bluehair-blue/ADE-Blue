import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PiSurfaces} from '../src/pi-surfaces.mjs';
async function fixture(t,overrides={}){const runtime=await fs.mkdtemp(path.join(os.tmpdir(),'ade-surfaces-'));t.after(()=>fs.rm(runtime,{recursive:true,force:true}));const calls=[];return {runtime,calls,manager:new PiSurfaces({runtime,appRoot:process.cwd(),server:'http://127.0.0.1:47950',isAlive:async r=>r.pid===123&&r.startedAt==='identity',launch:async call=>calls.push(call),...overrides})};}
test('concurrent repeated create reserves one launch and keeps legacy untouched',async t=>{const {runtime,manager,calls}=await fixture(t);const legacy={pid:123,startedAt:'identity',status:'ready',projectId:'old'};await fs.writeFile(path.join(runtime,'pi-surface.json'),JSON.stringify(legacy));const results=await Promise.all(Array.from({length:8},()=>manager.create({id:'pane-1',layout:'right',projectId:'project-1'})));assert.equal(calls.length,1);assert.ok(results.every(r=>r.id==='pane-1'));assert.equal(results[0].status,'launching');assert.equal(results[0].launchToken,undefined);assert.deepEqual(JSON.parse(await fs.readFile(path.join(runtime,'pi-surface.json'))),legacy);assert.deepEqual((await manager.list()).map(r=>r.id),['main','pane-1']);assert.ok(calls[0].args.includes('-SurfaceId'));assert.ok(!calls[0].args.includes('-Command'));});
test('validates ids, layout and command-shaped values before persistence',async t=>{const {manager,calls}=await fixture(t);for(const id of ['../escape','main','a/b','a;cmd','a'.repeat(65),''])await assert.rejects(()=>manager.create({id,layout:'right'}));for(const spec of [{layout:'bad'},{projectId:'../x'},{model:'x; calc'},{label:'x"y'},{label:'-Command'},{thinkingLevel:'unsafe'},{provider:'not an id'}])await assert.rejects(()=>manager.create({id:'pane',layout:'tab',...spec}));assert.equal(calls.length,0);assert.deepEqual(await manager.list(),[]);});
test('unknown outcome is retained, never replayed, and cannot be focused',async t=>{let count=0;const {manager}=await fixture(t,{launch:async()=>{count++;throw Error('timeout');}});assert.equal((await manager.create({id:'unknown',layout:'down'})).status,'error');await manager.create({id:'unknown',layout:'down'});assert.equal(count,1);await assert.rejects(()=>manager.focus('unknown'),/unconfirmed/);});
test('liveness requires identity and closed surfaces need explicit new ID',async t=>{const {manager,runtime,calls}=await fixture(t);await manager.create({id:'live',layout:'tab'});const file=path.join(runtime,'pi-surfaces/live.json');const record=JSON.parse(await fs.readFile(file));await fs.writeFile(file,JSON.stringify({...record,pid:123,startedAt:'identity',status:'ready'}));assert.equal((await manager.focus('live')).status,'ready');assert.equal(calls[1].action,'focus');assert.ok(calls[1].args.includes('-Focus'));await fs.writeFile(file,JSON.stringify({...record,pid:123,startedAt:'reused',status:'ready'}));assert.equal((await manager.list())[0].status,'closed');await assert.rejects(()=>manager.focus('live'),/closed/);await manager.create({id:'live',layout:'tab'});assert.equal(calls.length,2);});

test('native Terminal command chooses first tab, vertical/right and horizontal/down without launching processes',{skip:process.platform!=='win32'},async t=>{
 const {runtime}=await fixture(t);const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');const run=promisify(execFile);
 const source=await fs.readFile(new URL('../scripts/Start-PiSurface.ps1',import.meta.url),'utf8');const quote=source.split(/\r?\n/).find(line=>line.startsWith('function Quote-Argument'));const fn=source.slice(source.indexOf('function Start-ManagedTerminal'),source.indexOf('if ($Terminal) {'));const literal=s=>"'"+s.replaceAll("'","''")+"'";
 const dir=path.join(runtime,'pi-surfaces');await fs.mkdir(dir);const file=path.join(runtime,'fixture.ps1');
 await fs.writeFile(file,`param([string]$Layout,[switch]$Peer)\n$ErrorActionPreference='Stop'\n$Runtime=${literal(runtime)}\n$AppRoot=$Runtime\n$SurfaceId='new-pane'\n$surfaceFile=Join-Path (Join-Path $Runtime 'pi-surfaces') 'new-pane.json'\n$runtimeHash='test-'+[Guid]::NewGuid().ToString('N')\n$windowName='ADEWorkspace-test'\n${quote}\nfunction Get-Command { @{Source='fake-wt.exe'} }\nfunction Is-SurfaceAlive { return $true }\nfunction Start-Process { param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle,[switch]$PassThru) @{file=$FilePath;args=$ArgumentList;style=$WindowStyle} }\n${fn}\nStart-ManagedTerminal @('-NoProfile','-File','fake.ps1') | ConvertTo-Json -Depth 5 -Compress\n`);
 const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');const invoke=async layout=>JSON.parse((await run(ps,['-NoProfile','-File',file,'-Layout',layout],{windowsHide:true})).stdout);
 const first=await invoke('right');assert.ok(first.args.includes('new-tab'),JSON.stringify(first));assert.ok(!first.args.includes('split-pane'));assert.equal(first.file,'fake-wt.exe');assert.equal(first.style,'Normal');
 await fs.writeFile(path.join(dir,'peer.json'),JSON.stringify({id:'peer',pid:123}));const right=await invoke('right');assert.ok(right.args.includes('split-pane'));assert.ok(right.args.includes('-V'));const down=await invoke('down');assert.ok(down.args.includes('-H'));const tab=await invoke('tab');assert.ok(tab.args.includes('new-tab'));assert.ok(tab.args.includes('-SurfaceId'));
});

test('create invalidates stale process snapshot so newly spawned surface is reported alive immediately',{skip:process.platform!=='win32'},async t=>{
 const runtime=await fs.mkdtemp(path.join(os.tmpdir(),'ade-surfaces-live-'));
 t.after(()=>fs.rm(runtime,{recursive:true,force:true}));
 const {spawn,execFile}=await import('node:child_process');
 const {promisify}=await import('node:util');
 const run=promisify(execFile);
 const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
 // 기존 표면 목록 조회로 3초 processSnapshot 캐시를 먼저 채운다.
 await fs.mkdir(path.join(runtime,'pi-surfaces'),{recursive:true});
 await fs.writeFile(path.join(runtime,'pi-surfaces','old.json'),JSON.stringify({id:'old',pid:process.pid,startedAt:'1999-01-01T00:00:00.0000000Z',status:'ready'}));
 let child;
 t.after(()=>{if(child&&!child.killed)try{child.kill();}catch{}});
 const manager=new PiSurfaces({
  runtime,appRoot:process.cwd(),server:'http://127.0.0.1:47950',
  launch:async({record})=>{
   child=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{windowsHide:true,stdio:'ignore'});
   const {stdout}=await run(ps,['-NoProfile','-Command',`(Get-Process -Id ${child.pid}).StartTime.ToUniversalTime().ToString('o')`],{windowsHide:true});
   const file=path.join(runtime,'pi-surfaces',record.id+'.json');
   const saved=JSON.parse(await fs.readFile(file,'utf8'));
   await fs.writeFile(file,JSON.stringify({...saved,pid:child.pid,startedAt:stdout.trim(),status:'starting'}));
  },
 });
 await manager.list();
 const created=await manager.create({id:'fresh-live',layout:'tab'});
 assert.equal(created.alive,true,'newly spawned process must not be masked as closed by stale snapshot cache');
 assert.equal(created.status,'launching');
});

