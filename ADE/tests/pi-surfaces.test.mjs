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

// Start-PiSurface.ps1의 함수를 그대로 떼어 창 API만 가짜로 바꿔 돌린다. 창은 뜨지 않는다.
const windowsOnly={skip:process.platform!=='win32'};
const launcher=new URL('../scripts/Start-PiSurface.ps1',import.meta.url);
const literal=s=>"'"+s.replaceAll("'","''")+"'";
async function runScript(t,body){
 const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ade-launcher-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'fixture.ps1');await fs.writeFile(file,body(dir));
 const {stdout}=await promisify(execFile)(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoProfile','-ExecutionPolicy','Bypass','-File',file],{windowsHide:true});
 return JSON.parse(stdout);
}
async function launcherPart(from,to){const source=(await fs.readFile(launcher,'utf8')).replaceAll('\r\n','\n'),start=source.indexOf(from),end=source.indexOf(to,start);assert.ok(start>=0&&end>start,from);return source.slice(start,end);}

test('split goes to the current Terminal window only when the caller is confirmed there, and never to a named window',windowsOnly,async t=>{
 const quote=await launcherPart('function Quote-Argument','\n'),title=await launcherPart('function Test-PiWindowTitle','# SW_RESTORE'),launch=await launcherPart('function Get-CallerProblem','if ($Terminal) {');
 const terminal='CASCADIA_HOSTING_WINDOW_CLASS',main='ADE Pi [100]',pane='ADE Pi [200]';
 const cases=[
  {name:'main',caller:'main',className:terminal,title:main+' · 프로젝트 · 작업',ok:true},
  {name:'main, title without a session',caller:'main',className:terminal,title:main,ok:true},
  {name:'managed pane',caller:'pane-1',className:terminal,title:pane+' · 프로젝트',ok:true},
  {name:'older server',caller:'',className:terminal,title:main+' · 프로젝트',reason:'caller-unspecified'},
  {name:'no record',caller:'missing',className:terminal,title:main+' · 프로젝트',reason:'caller-not-running'},
  {name:'closed caller',caller:'closed',className:terminal,title:'ADE Pi [300] · 프로젝트',reason:'caller-not-running'},
  {name:'starting caller',caller:'untitled',className:terminal,title:'ADE Pi',reason:'caller-title-unknown'},
  {name:'browser in front',caller:'main',className:'Chrome_WidgetWin_1',title:main+' · 프로젝트',reason:'foreground-not-terminal'},
  {name:'close dialog in front',caller:'main',className:'#32770',title:main+' · 프로젝트 · Pi 종료',reason:'foreground-not-terminal'},
  {name:'another tab in front',caller:'main',className:terminal,title:pane+' · 프로젝트',reason:'foreground-other-window'},
  {name:'plain shell in front',caller:'main',className:terminal,title:'Windows PowerShell',reason:'foreground-other-window'},
  {name:'pid that only starts the same',caller:'main',className:terminal,title:'ADE Pi [1001] · 프로젝트',reason:'foreground-other-window'},
  {name:'title that only contains the prefix',caller:'main',className:terminal,title:'vim '+main+' · 메모',reason:'foreground-other-window'},
  {name:'nothing in front',caller:'main',className:'',title:'',reason:'foreground-not-terminal'},
 ].flatMap(item=>['right','down','tab'].map(layout=>({...item,layout})));
 const encoded=Buffer.from(JSON.stringify(cases)).toString('base64');
 const results=await runScript(t,dir=>[
  "$ErrorActionPreference='Stop'","$Runtime="+literal(dir),'$AppRoot=$Runtime',"$SurfaceId='new-pane'","$surfaceFile=Join-Path (Join-Path $Runtime 'pi-surfaces') 'new-pane.json'",
  "$windowName='ADEWorkspace-test'","New-Item -ItemType Directory (Split-Path $surfaceFile) | Out-Null",
  "function Save($path,$value){ [IO.File]::WriteAllText((Join-Path $Runtime $path),($value | ConvertTo-Json)) }",
  "Save 'pi-surface.json' @{pid=100;live=$true;windowTitlePrefix='ADE Pi [100]'}",
  "Save 'pi-surfaces/pane-1.json' @{id='pane-1';pid=200;live=$true;windowTitlePrefix='ADE Pi [200]'}",
  "Save 'pi-surfaces/closed.json' @{id='closed';pid=300;live=$false;windowTitlePrefix='ADE Pi [300]'}",
  "Save 'pi-surfaces/untitled.json' @{id='untitled';pid=400;live=$true}",
  'function Get-Command { @{Source="fake-wt.exe"} }','function Is-SurfaceAlive($value) { return [bool]$value.live }',
  'function Read-Surface { $script:receipt }','function Write-Surface($value) { $script:saved=$value; $script:order+="record;" }',
  'function Get-ForegroundSurfaceWindow { [pscustomobject]@{className=$case.className;title=$case.title} }',
  'function Start-Process { param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle,[switch]$PassThru) $script:order+="launch"; @{file=$FilePath;args=$ArgumentList;style=$WindowStyle} }',
  quote,title,launch,
  "$cases=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+encoded+"')))",
  '$out=foreach($case in $cases){',
  " $runtimeHash='test-'+[Guid]::NewGuid().ToString('N'); $Layout=$case.layout; $CallerSurfaceId=$case.caller; $receipt=[pscustomobject]@{id='new-pane'}; $order=''",
  " $started=Start-ManagedTerminal @('-NoProfile','-File','fake.ps1'); $windowMutex.ReleaseMutex(); $windowMutex.Dispose()",
  ' @{file=$started.file;args=$started.args;style=$started.style;placement=$saved.placement;reason=$saved.placementReason;order=$order}','}','ConvertTo-Json @($out) -Depth 5 -Compress',
 ].join('\n'));
 assert.equal(results.length,cases.length);
 for(const [index,item] of cases.entries()){
  const result=results[index],label=item.name+' / '+item.layout,command=result.args.slice(0,4);
  assert.equal(result.file,'fake-wt.exe',label);assert.equal(result.style,'Normal',label);assert.ok(result.args.includes('-SurfaceId'),label);
  assert.equal(result.order,'record;launch',label+': the receipt must be complete before the terminal can take it over');
  if(item.ok){
   assert.deepEqual(command,item.layout==='tab'?['-w','0','new-tab','--title']:['-w','0','split-pane',item.layout==='right'?'-V':'-H'],label);
   assert.equal(result.placement,item.layout==='tab'?'tab-current':'split-current',label);assert.equal(result.reason,'',label);
  }else{
   assert.deepEqual(command,['-w','"ADEWorkspace-test"','new-tab','--title'],label);
   assert.equal(result.placement,'fallback-new-tab',label);assert.equal(result.reason,item.reason,label);
  }
 }
 assert.deepEqual(results.filter(result=>result.args.includes('split-pane')&&result.args.some(arg=>String(arg).includes('ADEWorkspace-'))),[]);
});

test('focusing restores only minimized windows and reports whether the window really came to the front',windowsOnly,async t=>{
 const show=await launcherPart('function Show-SurfaceWindow','# Returns whether');
 const results=await runScript(t,()=>[
  "$ErrorActionPreference='Stop'","Add-Type -TypeDefinition @'",'using System;',
  'public static class AdePiWindow { public static bool Iconic,Allowed; public static int Command; static IntPtr front=IntPtr.Zero;',
  ' public static bool IsIconic(IntPtr w){return Iconic;} public static bool ShowWindowAsync(IntPtr w,int c){Command=c;return true;}',
  ' public static bool SetForegroundWindow(IntPtr w){front=Allowed?w:new IntPtr(1);return true;} public static IntPtr GetForegroundWindow(){return front;} }',"'@",show,
  '$out=foreach($iconic in $false,$true){ foreach($allowed in $true,$false){ [AdePiWindow]::Iconic=$iconic; [AdePiWindow]::Allowed=$allowed; $focused=Show-SurfaceWindow ([IntPtr]7); @{iconic=$iconic;allowed=$allowed;command=[AdePiWindow]::Command;focused=$focused} } }',
  'ConvertTo-Json @($out) -Compress',
 ].join('\n'));
 for(const result of results){assert.equal(result.command,result.iconic?9:5,JSON.stringify(result));assert.strictEqual(result.focused,result.allowed,JSON.stringify(result));}
 assert.equal(results.length,4);
 const source=await fs.readFile(launcher,'utf8');
 assert.equal(source.match(/\[AdePiWindow\]::ShowWindowAsync\(/g).length,1,'every window is shown through Show-SurfaceWindow');
});

test('create passes the caller to the launcher and exposes where the console was placed',async t=>{
 let seen;const {manager,runtime}=await fixture(t,{launch:async call=>{
  seen=call;const file=path.join(runtime,'pi-surfaces',call.record.id+'.json');
  await fs.writeFile(file,JSON.stringify({...JSON.parse(await fs.readFile(file)),placement:'fallback-new-tab',placementReason:'caller-not-running'}));
 }});
 const created=await manager.create({id:'pane',layout:'right',callerSurfaceId:'main'});
 assert.equal(seen.args[seen.args.indexOf('-CallerSurfaceId')+1],'main');
 assert.deepEqual([created.placement,created.placementReason,created.callerSurfaceId],['fallback-new-tab','caller-not-running',undefined]);
 await manager.create({id:'no-caller',layout:'tab'});assert.equal(seen.args.includes('-CallerSurfaceId'),false);
 for(const callerSurfaceId of ['../x','a b','x;calc','',null,7,'a'.repeat(65)])await assert.rejects(()=>manager.create({id:'bad',layout:'right',callerSurfaceId}),/Invalid caller surface ID/);
 assert.deepEqual((await manager.list()).map(item=>item.id),['no-caller','pane']);
});

test('focus reports the launcher result and stays silent when it is unknown',async t=>{
 let reply;const {manager,runtime}=await fixture(t,{launch:async()=>reply});
 await fs.mkdir(path.join(runtime,'pi-surfaces'));await fs.writeFile(path.join(runtime,'pi-surfaces','live.json'),JSON.stringify({id:'live',pid:123,startedAt:'identity',status:'ready'}));
 for(const [value,expected] of [[{focused:true},true],[{focused:false},false],[undefined,undefined],[{focused:'yes'},undefined]]){reply=value;assert.strictEqual((await manager.focus('live')).focused,expected);}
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

