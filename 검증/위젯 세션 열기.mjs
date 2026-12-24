// 위젯이 ADE 관제와 저장된 세션을 한 창으로 열고, 작업방 요청은 거절하는지 실제 프로세스로 검사한다 (Pi 중심 협의 통합 7단계).
// 실행: 프로젝트 루트에서 dotnet build src/AdeBlue.csproj -c Release 뒤 node "검증/위젯 세션 열기.mjs"
// 임시 폴더에 위젯 실행 파일을 복사해 따로 띄운다(--data-directory로 운영 위젯과 파이프·뮤텍스가 분리된다).
// 위젯은 지인의 설치처럼 settings/settings.json의 포트·런타임과 <루트>/ADE로 관제를 찾는다(data/ade-integration.json 없음).
// 화면에 위젯 관제 창이 실제로 뜬다. 끝나면 임시 복사본의 프로세스만 종료한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chromium} from '../ADE/node_modules/playwright/index.mjs';
import {createApp} from '../ADE/src/server.mjs';

const exec=promisify(execFile),repo=path.resolve(import.meta.dirname,'..');
const tmp=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(tmp,'codex-session-'));
const data=path.join(root,'data'),app=path.join(root,'app'),exe=path.join(app,'AdeBlue.exe'),adeRoot=path.join(root,'ADE'),started=path.join(adeRoot,'server-started.txt');
const write=(name,value)=>fs.writeFileSync(path.join(root,name),JSON.stringify(value));
const ps=script=>exec('powershell.exe',['-NoProfile','-Command',script],{windowsHide:true});
// 임시 복사본을 실행 중인 프로세스만 센다.
const hosts=async()=>[JSON.parse((await ps("ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | Where-Object ExecutablePath -eq '"+exe.replaceAll("'","''")+"' | ForEach-Object { [int]$_.ProcessId })")).stdout||'[]')].flat();
// 위젯이 다시 켠 검사용 서버를 끝낸다. 이 임시 폴더에서 뜬 프로세스일 때만 끝낸다.
async function stopRestartedServer(){
  if(!fs.existsSync(started))return;
  const pid=Number(fs.readFileSync(started,'utf8'));
  if(pid)await ps("Get-CimInstance Win32_Process -Filter 'ProcessId = "+pid+"' | Where-Object { $_.CommandLine -like '*"+root.replaceAll("'","''")+"*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }").catch(()=>{});
  fs.rmSync(started,{force:true});
}
let ade,cdp;
try{
  fs.mkdirSync(data);fs.cpSync(path.join(repo,'src/bin/Release/net10.0-windows'),app,{recursive:true});
  fs.copyFileSync(path.join(repo,'theme.json'),path.join(root,'theme.json'));
  const resumeLaunches=[];
  ade=await createApp({root,runtime:path.join(root,'ade-runtime'),port:0,surfaceOptions:{isAlive:async()=>false,launch:async call=>{resumeLaunches.push(call);}}});
  const project=ade.library.add({name:'위젯 세션 검증',relative:'projects/sample'});
  ade.store.state.workers.push({id:'test',projectId:project.id,role:'main',provider:'gemini',status:'idle'});
  ade.store.save();
  const saved=path.join(root,'ade-runtime/pi/test/sessions');fs.mkdirSync(saved,{recursive:true});
  fs.writeFileSync(path.join(saved,'sample.jsonl'),[{type:'session',id:'original-pi-id',cwd:project.path},{type:'message',message:{role:'user',content:'저장된 세션 내용'}}].map(JSON.stringify).join('\n'));
  // Pi 콘솔을 여는 요청은 표시 파일만 남기는 가짜 실행기로 받는다.
  const marker=path.join(adeRoot,'pi-launch.txt');fs.mkdirSync(adeRoot);
  fs.writeFileSync(path.join(adeRoot,'start-pi.cmd'),'@echo off\r\necho launch>>"%~dp0pi-launch.txt"\r\n');
  fs.mkdirSync(path.join(root,'settings'));write('settings/settings.json',{port:Number(new URL(ade.url).port),runtimeDir:'ade-runtime'});
  const socket=net.createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
  const env={...process.env,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port};
  for(const name of ['ADE_PORT','ADE_RUNTIME_DIR','ADE_SETTINGS_DIR'])delete env[name];
  async function send(type,id,requestId,projectId=project.id){
    const args=['--data-directory',data,'--target-type',type,'--request-id',requestId];
    if(projectId)args.push('--project-id',projectId);
    if(id)args.push('--session-id',id);
    let output;
    try{output=(await exec(exe,args,{env,windowsHide:true,timeout:80000})).stdout;}
    catch(error){if(!error.stdout?.trim())throw error;output=error.stdout;}
    const ack=JSON.parse(output.trim());assert.equal(ack.requestId,requestId);return ack;
  }
  assert.deepEqual(await hosts(),[]);
  // 처음 요청이 위젯을 띄우고 저장된 세션을 보기에 연다(본 화면을 연 적 없는 상태에서 세션 우선 요청). 같은 요청 ID를 다시 보내면 같은 응답이 온다.
  const [cold,replay]=await Promise.all([send('session','original-pi-id','cold'),send('session','original-pi-id','cold')]);
  assert.ok(cold.ok,JSON.stringify(cold));assert.deepEqual(replay,cold);
  cdp=await chromium.connectOverCDP('http://127.0.0.1:'+port);
  const pages=()=>cdp.contexts().flatMap(context=>context.pages());
  const search=async()=>new URLSearchParams(await pages()[0].evaluate(()=>location.search));
  const session=pages().find(page=>page.url().includes('session='));
  assert.ok(await session.locator('.session-reader[open]').getByText('저장된 세션 내용').count(),'the saved conversation is open in the reader');
  // 위젯은 보기의 loadedKey가 요청한 세션과 같을 때만 그대로 둔다. 주소가 같아도 보기가 그 세션이 아니면 화면을 다시 읽는다.
  await session.evaluate(()=>{window.keptAcrossReopen=true;delete document.querySelector('.session-reader').dataset.loadedKey;});
  assert.ok((await send('session','original-pi-id','reopen-same')).ok);
  const reopened=pages().find(page=>page.url().includes('session='));
  assert.notEqual(await reopened.evaluate(()=>window.keptAcrossReopen),true,'the monitor was read again');
  assert.ok(await reopened.locator('.session-reader[open]').getByText('저장된 세션 내용').count(),'asking for the same session again reopens it');
  assert.equal(pages().length,1,'single WebView page after reopening session');
  // 작업방 요청은 지원하지 않는 화면 요청으로 거절한다.
  const room=await send('room','any-room','room');
  assert.equal(room.ok,false);assert.match(room.error,/지원하지 않는 화면 요청입니다/);assert.equal(room.processId,cold.processId);
  // 잘못된 대상은 거절한다.
  for(const [type,id,p] of [['session','missing',project.id],['session','original-pi-id','unknown-project'],['monitor','unexpected',project.id]]){
    const bad=await send(type,id,'bad-'+type+'-'+id+'-'+p,p);assert.equal(bad.ok,false);assert.ok(bad.error);
  }
  // 관제 화면 열기(본 화면으로 복귀)와 Pi 콘솔 열기. Pi 콘솔은 명시해서 요청했을 때만 뜬다.
  assert.ok((await send('monitor',null,'home',null)).ok);assert.equal(fs.existsSync(marker),false);
  assert.equal(pages().length,1,'single WebView page after returning to monitor home');
  assert.equal(new URL(pages()[0].url()).searchParams.has('session'),false,'monitor home leaves session URL');
  // 관제 화면은 프로젝트를 고르거나 Pi를 따라갈 때 주소를 스스로 고쳐 쓴다(monitor.js의 selectProject). 그 상태에서 관제 열기를 다시 눌러도 화면을 다시 읽지 않는다.
  await pages()[0].evaluate(id=>{history.replaceState(null,'','?project='+encodeURIComponent(id)+'&follow=pi');window.keptSinceHome=true;},project.id);
  assert.ok((await send('monitor',null,'home-stay',null)).ok);
  assert.equal(await pages()[0].evaluate(()=>window.keptSinceHome===true),true,'monitor home is not read again while it is already showing');
  assert.ok((await send('session','original-pi-id','reopen-after-home')).ok);
  assert.equal(pages().length,1,'single WebView page after opening session three times');
  assert.ok((await send('monitor',null,'home-again',null)).ok);
  assert.equal((await search()).has('session'),false,'monitor home leaves the session again');
  // 프로젝트를 지정해 연 화면(follow=off)에서도 관제 열기는 Pi를 따라가는 본 화면으로 되돌린다.
  assert.ok((await send('monitor',null,'project-view')).ok);
  assert.equal((await search()).get('follow'),'off');
  assert.ok((await send('monitor',null,'home-from-project',null)).ok);
  assert.notEqual((await search()).get('follow'),'off','monitor home leaves the pinned project view');
  assert.ok((await send('pi',null,'explicit-pi',null)).ok);assert.equal(fs.readFileSync(marker,'utf8').trim(),'launch');
  // pi-resume: Pi 세션 UUID(native_session_id)는 해당 세션으로 -ResumeKey 실행 + 관제 세션 이동.
  const piResumeOk=await send('pi-resume','original-pi-id','widget-pi-resume-hit');
  assert.ok(piResumeOk.ok,JSON.stringify(piResumeOk));
  assert.equal(resumeLaunches.length,1);
  assert.ok(resumeLaunches[0].args.includes('-ResumeKey'),'Pi task resume launches with -ResumeKey');
  assert.equal((await search()).get('project'),project.id,'monitor navigates to resumed project');
  assert.ok((await search()).get('session'),'monitor navigates to resumed conversation key');
  assert.match((await search()).get('surface')||'',/^resume-/,'monitor URL carries launched surface id');
  // pi-resume: 비-Pi 세션(Claude 등) UUID는 기존 최신 Pi 대화를 섞지 않고 해당 프로젝트의 새 Pi 세션으로 실행.
  const piResumeFresh=await send('pi-resume','claude-only-uuid-0001','widget-pi-resume-fresh');
  assert.ok(piResumeFresh.ok,JSON.stringify(piResumeFresh));
  assert.equal(resumeLaunches.length,2);
  assert.ok(!resumeLaunches[1].args.includes('-ResumeKey'),'Non-Pi task falls back to a fresh Pi session without -ResumeKey');
  assert.equal((await search()).get('project'),project.id,'monitor navigates to project for fresh session');
  assert.equal((await search()).has('session'),false,'fresh session monitor URL does not open an unrelated session');
  assert.equal((await search()).get('fresh'),'1','fresh session monitor URL suppresses unrelated thread auto-selection');
  // 위젯은 하나, 관제 창도 하나다.
  assert.deepEqual(await hosts(),[cold.processId]);
  const windows=await ps("Add-Type -AssemblyName UIAutomationClient; $root=[System.Windows.Automation.AutomationElement]::RootElement; $cond=New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ProcessIdProperty),"+cold.processId+"; @($root.FindAll([System.Windows.Automation.TreeScope]::Children,$cond) | Where-Object { $_.Current.Name -like 'ADE Blue ·*' }).Count");
  assert.equal(Number(windows.stdout.trim()),1);
  // 세션을 보고 있을 때 서버가 정상 종료돼 있어도, 관제를 열어 달라고 하면 위젯이 서버를 다시 켜고 본 화면으로 돌아온다.
  // 위젯이 켜는 것은 <서버 폴더>/src/server.mjs라서, 같은 포트에서 상태 확인과 표시용 화면만 내주는 작은 서버를 그 자리에 둔다.
  const address=ade.url;
  fs.mkdirSync(path.join(adeRoot,'src'),{recursive:true});
  fs.writeFileSync(path.join(adeRoot,'src/server.mjs'),[
    "import http from 'node:http';import fs from 'node:fs';import path from 'node:path';",
    "http.createServer((req,res)=>{const route=new URL(req.url,'http://local').pathname;",
    " if(route.startsWith('/api/')){res.setHeader('content-type','application/json');return res.end(JSON.stringify(route==='/api/health'?{service:'project-ade'}:{projects:[]}));}",
    " res.setHeader('content-type','text/html; charset=utf-8');res.end('<!doctype html><title>다시 켠 서버</title><p>다시 켠 서버</p>');",
    "}).listen(Number(process.env.ADE_PORT),'127.0.0.1',()=>fs.writeFileSync(path.join(import.meta.dirname,'..','server-started.txt'),String(process.pid)));",
    "setTimeout(()=>process.exit(0),180000);",
  ].join('\n'));
  assert.ok((await send('session','original-pi-id','before-stop')).ok);
  await ade.close();ade=null;
  await assert.rejects(fetch(address+'/api/health'),'the server is stopped');
  const afterStop=await send('monitor',null,'after-stop',null);assert.ok(afterStop.ok,JSON.stringify(afterStop));
  assert.equal(fs.existsSync(started),true,'the widget started the server again');
  assert.equal((await (await fetch(address+'/api/health')).json()).service,'project-ade');
  assert.equal(await pages()[0].title(),'다시 켠 서버','the monitor is read from the restarted server');
  assert.equal((await search()).has('session'),false,'the monitor returns home from a session after the server restart');
  // 본 화면에 있을 때 서버가 멈췄으면, 관제 화면이 이미 떠 있어도 다시 켠 서버에서 화면을 새로 읽는다.
  await pages()[0].evaluate(()=>{window.readBeforeRestart=true;});
  await stopRestartedServer();
  await assert.rejects(fetch(address+'/api/health'),'the restarted server is stopped');
  assert.ok((await send('monitor',null,'after-second-stop',null)).ok);
  assert.equal(fs.existsSync(started),true,'the widget started the server a second time');
  const deadline=Date.now()+15000;let reloaded=false;
  while(!reloaded&&Date.now()<deadline){reloaded=await pages()[0].evaluate(()=>window.readBeforeRestart!==true).catch(()=>false);if(!reloaded)await new Promise(resolve=>setTimeout(resolve,200));}
  assert.ok(reloaded,'the monitor that was already open is read again from the restarted server');
  // 구버전 서버(/api/health에 piResumeFresh 없음)는 pi-resume 요청 시 엉뚱한 세션을 열지 않고 안내 오류로 거절한다.
  const oldServerReject=await send('pi-resume','original-pi-id','old-server-pi-resume');
  assert.equal(oldServerReject.ok,false);assert.match(oldServerReject.error,/이전 버전/);
  assert.deepEqual(await hosts(),[cold.processId]);
  console.log('PASS: one widget and one monitor window, saved session opens in the reader, the monitor home is kept while showing and restored after a target, room requests are refused, invalid targets are refused, Pi opens only on request, a stopped server is started again when the monitor is asked for.');
}finally{
  if(cdp)await cdp.close();
  await stopRestartedServer();
  for(const pid of await hosts().catch(()=>[])){
    await ps("Get-Process -Id "+pid+" -ErrorAction SilentlyContinue|Where-Object Path -eq '"+exe.replaceAll("'","''")+"'|Stop-Process -Force");
  }
  if(ade)await ade.close();
  if(path.dirname(root)===tmp&&path.basename(root).startsWith('codex-session-'))fs.rmSync(root,{recursive:true,force:true,maxRetries:40,retryDelay:200});
}
