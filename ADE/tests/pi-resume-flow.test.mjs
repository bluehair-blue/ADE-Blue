import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {chromium} from 'playwright';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {createApp,sanitizeSurfaceLabel} from '../src/server.mjs';
import {conversationKey} from '../src/state-db.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {parsePiArgs,openLocalUrl} from '../src/pi-cli.mjs';
import {sameFilePath} from '../src/pi-resume-guard.mjs';
import {createPiRuntimeSwitch} from '../src/pi-runtime-switch.mjs';
import {createProjectRouter} from '../src/pi-project-router.mjs';
import {summarizeSessionFile,loadLocalProjectSessions} from '../src/pi-resume-preview.mjs';
import {PiResumeSelector} from '../src/pi-resume-selector.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

function writePiSession(runtimeDir,workerId,projectPath,id,{title='이전 지시 '+id,sessionName='',turns=1,time='2026-11-01T00:00:00.000Z',extraEntries=[]}={}){
 const dir=path.join(runtimeDir,'pi',workerId,'sessions');
 fs.mkdirSync(dir,{recursive:true});
 const file=path.join(dir,id+'.jsonl');
 const lines=[{type:'session',version:3,id,cwd:projectPath,timestamp:time}];
 let prev=null;
 for(let i=0;i<turns;i++){
  const uId='u'+i,aId='a'+i,ts=new Date(Date.parse(time)+i*60000).toISOString();
  const userText=i===0?title:`추가 지시 ${i+1}\n둘째 줄 내용\n셋째 줄 내용\n넷째 줄은 잘려야 함`;
  lines.push({type:'message',id:uId,parentId:prev,timestamp:ts,message:{role:'user',content:[{type:'text',text:userText}],timestamp:Date.parse(ts)}});
  lines.push({type:'message',id:aId,parentId:uId,timestamp:ts,message:{role:'assistant',content:[{type:'text',text:`응답 ${i+1} 본문입니다.`},{type:'toolCall',id:'tc'+i,name:'read',arguments:{path:'a.js'}}],api:'openai-responses',provider:'openai-codex',model:'gpt-6-astra',stopReason:'stop',usage:{input:1,output:1,totalTokens:2,cost:{input:0,output:0,total:0}},timestamp:Date.parse(ts)}});
  prev=aId;
 }
 if(sessionName)lines.push({type:'session_info',id:'info1',parentId:prev,timestamp:time,name:sessionName});
 for(const entry of extraEntries)lines.push(entry);
 fs.writeFileSync(file,lines.map(item=>JSON.stringify(item)).join('\n')+'\n');
 return {file,key:conversationKey(file)};
}

async function postJson(url,body){
 const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 return {status:res.status,body:await res.json()};
}

test('POST /api/pi/resume launches a new tab surface, focuses occupied sessions, propagates launch errors, and never runs a prompt',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-api-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 fs.mkdirSync(path.join(root,'projects','beta'),{recursive:true});
 const launches=[];let failNextLaunch=false,focusResult;
 const app=await createApp({
  projects:fixtureProjects(root),runtime,port:0,
  surfaceOptions:{
   isAlive:async r=>r.pid===777&&r.startedAt==='alive-ts',
   launch:async call=>{
    launches.push(call);
    if(failNextLaunch)throw Error('wt failed');
    if(call.action==='focus')return focusResult;
   },
  },
 });
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});

 const [alpha,beta]=app.library.list();
 const mainAlpha=await app.team.main(alpha.id,'gpt');
 const older=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-old',{title:'오래된 작업',time:'2026-11-01T00:00:00.000Z'});
 const newer=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-new',{title:'최신 작업',sessionName:'이름 붙인 최신 세션',time:'2026-11-02T00:00:00.000Z'});
 // mtime 순서를 분명히 구분한다.
 fs.utimesSync(older.file,new Date('2026-11-01T00:00:00.000Z'),new Date('2026-11-01T00:00:00.000Z'));
 fs.utimesSync(newer.file,new Date('2026-11-02T00:00:00.000Z'),new Date('2026-11-02T00:00:00.000Z'));

 // 1) 카탈로그: session_info 이름 우선 + 메시지 수 + 프로젝트 정렬
 const cat1=await (await fetch(app.url+'/api/pi/resume-catalog')).json();
 assert.equal(cat1.projects[0].id,alpha.id);
 assert.equal(cat1.projects[0].sessionCount,2);
 assert.equal(cat1.projects[0].sessions[0].key,newer.key);
 assert.equal(cat1.projects[0].sessions[0].title,'이름 붙인 최신 세션');
 assert.equal(cat1.projects[0].sessions[0].messageCount,2);
 assert.equal(cat1.projects[1].id,beta.id);
 assert.equal(cat1.projects[1].sessionCount,0);

 // 2) 프로젝트만 선택 → 가장 최근 Pi 세션으로 새 tab surface 실행
 const resProj=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id});
 assert.equal(resProj.status,200);
 assert.equal(resProj.body.action,'launched');
 assert.equal(resProj.body.conversationKey,newer.key);
 assert.equal(resProj.body.freshSession,false);
 assert.ok(launches[0].args.includes('-ResumeKey'));
 assert.ok(launches[0].args.includes(newer.key));

 // 같은 세션이 막 launching 중이면 중복 실행 차단
 const resDup=await postJson(app.url+'/api/pi/resume',{conversationKey:newer.key});
 assert.equal(resDup.status,409);

 // 3) 이전 Pi 세션이 없는 프로젝트(beta) → 새 세션으로 Pi 콘솔 실행
 const resBeta=await postJson(app.url+'/api/pi/resume',{projectId:beta.id});
 assert.equal(resBeta.status,200);
 assert.equal(resBeta.body.action,'launched');
 assert.equal(resBeta.body.conversationKey,null);
 assert.equal(resBeta.body.freshSession,true);
 assert.ok(!launches[1].args.includes('-ResumeKey'));

 // 4) 실행 실패(status:'error')는 200이 아니라 502 오류로 전달
 failNextLaunch=true;
 const resErr=await postJson(app.url+'/api/pi/resume',{conversationKey:older.key});
 assert.equal(resErr.status,502);
 failNextLaunch=false;

 // 5) 이미 살아있는 Pi 창이 점유한 세션을 요청하면 중복 실행 대신 focus
 const conn=await app.externalBridge.connect({projectId:alpha.id,surfaceId:'surf-live',resumeKey:older.key});
 assert.equal(conn.workerId,mainAlpha.id,'idle owner worker is reused to preserve AGY promptHash and avoid worker proliferation');
 assert.equal(conn.sessionFile,fs.realpathSync(older.file));
 fs.mkdirSync(path.join(runtime,'pi-surfaces'),{recursive:true});
 fs.writeFileSync(path.join(runtime,'pi-surfaces','surf-live.json'),JSON.stringify({id:'surf-live',pid:777,startedAt:'alive-ts',status:'ready',projectId:alpha.id}));

 const beforeLaunchCount=launches.length;
 const resFocus=await postJson(app.url+'/api/pi/resume',{conversationKey:older.key});
 assert.equal(resFocus.status,200);
 assert.equal(resFocus.body.action,'focused');
 assert.equal(launches.length,beforeLaunchCount+1);
 assert.equal(launches.at(-1).action,'focus');
 assert.match(resFocus.body.message,/앞으로 가져왔습니다/);
 // Windows가 전환을 거부한 창을 가져왔다고 말하지 않는다.
 focusResult={focused:false};
 const resBehind=await postJson(app.url+'/api/pi/resume',{conversationKey:older.key});
 assert.deepEqual([resBehind.status,resBehind.body.action,resBehind.body.surface.focused],[200,'focused',false]);
 assert.match(resBehind.body.message,/작업 표시줄에서 깜빡이는 창을 누르세요/);assert.doesNotMatch(resBehind.body.message,/가져왔습니다/);
 focusResult={focused:true};
 const resFront=await postJson(app.url+'/api/pi/resume',{conversationKey:older.key});
 assert.deepEqual([resFront.body.surface.focused,resFront.body.message],[true,'이미 열려 있는 Pi 콘솔 창을 앞으로 가져왔습니다.']);

 // 6) /new 대기(awaitingInstruction:true)로 session_ready가 오면 점유가 풀린다.
 app.externalBridge.ingest(conn.connectionId,{event:{type:'session_ready',awaitingInstruction:true,sourceEventId:'ev-await',sourceEventSeq:1}});
 assert.equal(app.workers.get(mainAlpha.id).sessionFile,null);

 // 7) 점유 중인 세션에 다른 연결이 session_ready로 덮어쓰려 하면 409 거절, reserve_session도 409 거절,
 //    그리고 기존에 같은 sessionFile을 가리키던 유휴 워커가 새로 attach할 때는 sessionFile이 비워져 이중 점유를 막는다.
 app.externalBridge.ingest(conn.connectionId,{event:{type:'session_ready',sessionFile:older.file,sourceEventId:'ev-rehold',sourceEventSeq:2}});
 const preExisting=await app.workers.create({projectId:alpha.id,provider:'gpt',model:'gpt-6-astra',role:'main',name:'Main surf-other'});
 app.workers.update(preExisting,{surfaceId:'surf-other',sessionFile:older.file});
 const conn2=await app.externalBridge.connect({projectId:alpha.id,surfaceId:'surf-other'});
 assert.equal(conn2.workerId,preExisting.id);
 assert.equal(conn2.sessionFile,null,'existing worker pointing at occupied session clears sessionFile on attach');
 assert.throws(()=>app.externalBridge.ingest(conn2.connectionId,{event:{type:'session_ready',sessionFile:older.file,sourceEventId:'ev-steal',sourceEventSeq:1}}),error=>error.status===409&&error.code==='SESSION_ACTIVE');
 await assert.rejects(()=>app.externalBridge.request(conn2.connectionId,{id:'req-rsv-fail',name:'reserve_session',args:{sessionFile:older.file}}),error=>error.status===409&&error.code==='SESSION_ACTIVE');

 // 7b) 원 소유 워커(project.mainWorkerId)가 resume surface에 재사용 중이어도 기본 메인 Pi 창(surfaceId 없음) 연결이 막히지 않는다.
 const mainWin=await app.externalBridge.connect({projectId:alpha.id});
 assert.notEqual(mainWin.workerId,mainAlpha.id);
 assert.equal(mainWin.sessionFile,undefined);
 // reserve_session으로 비점유 세션(newer)을 원자적으로 예약하면 다른 연결의 attach가 즉시 거절된다.
 const reserved=await app.externalBridge.request(mainWin.connectionId,{id:'req-rsv-ok',name:'reserve_session',args:{sessionFile:newer.file}});
 assert.equal(reserved.reserved,true);
 await assert.rejects(()=>app.externalBridge.connect({projectId:alpha.id,surfaceId:'surf-race',resumeKey:newer.key}),error=>error.status===409&&error.code==='SESSION_ACTIVE');

 // 7c) 프로젝트 불일치 conversationKey는 400 거절
 const resMismatch=await postJson(app.url+'/api/pi/resume',{projectId:beta.id,conversationKey:older.key});
 assert.equal(resMismatch.status,400);

 // 7d) 동시 POST /api/pi/resume 레이스: 하나만 실행되고 나머지 하나는 409 거절
 const third=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-race',{title:'레이스 테스트',time:'2026-11-03T00:00:00.000Z'});
 const [raceA,raceB]=await Promise.all([
  postJson(app.url+'/api/pi/resume',{conversationKey:third.key}),
  postJson(app.url+'/api/pi/resume',{conversationKey:third.key}),
 ]);
 assert.deepEqual([raceA.status,raceB.status].sort(),[200,409]);

 // 8) /api/pi/resume은 모델 실행(run_started)을 절대 일으키지 않는다.
 assert.equal(app.store.history({}).filter(e=>e.type==='run_started').length,0);
 await app.externalBridge.disconnect(mainWin.connectionId);
 await app.externalBridge.disconnect(conn.connectionId);
 await app.externalBridge.disconnect(conn2.connectionId);
});

test('parsePiArgs validates --resume-key and createPiHost throws when requireSessionFile target is missing',async t=>{
 const validKey='a'.repeat(64);
 assert.equal(parsePiArgs(['--resume-key',validKey]).resumeKey,validKey);
 assert.throws(()=>parsePiArgs(['--resume-key','not-hex']),/Invalid resume key/);

 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-req-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','one'),{recursive:true});
 const app=await createApp({projects:fixtureProjects(root),runtime,port:0});
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const project=app.library.list()[0];
 const monitor=await connectPiMonitor({runtimeDir:runtime,server:app.url,projectId:project.id});
 t.after(()=>monitor.close());
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 await assert.rejects(
  ()=>createPiHost({monitor,runtimeDir:runtime,requireSessionFile:true,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')})}),
  /요청한 Pi 세션 파일을 찾을 수 없어/
 );
});

test('createProjectRouter.resumeSession switches project & session via facade.replace and rolls back on error',async()=>{
 const calls=[];let current={
  monitor:{project:{id:'p1',name:'Alpha'},workerId:'w1',worker:{provider:'gpt',model:'gpt-6-astra'},surfaceId:'s1',flush:async()=>calls.push('flush1'),close:async()=>calls.push('closeMon1')},
  host:{runtime:{id:'rt1',session:{model:{provider:'openai-codex',id:'gpt-6-astra'},thinkingLevel:'high'},setRebindSession(){},setBeforeSessionInvalidate(){},dispose:async()=>calls.push('dispose1')},close:async()=>calls.push('closeHost1'),notify:m=>calls.push('notify1:'+m)},
 };
 const facade=createPiRuntimeSwitch(current.host.runtime);
 const rebinds=[];facade.setRebindSession(async s=>rebinds.push(s));facade.setBeforeSessionInvalidate(()=>calls.push('invalidate'));
 const surfaceUpdates=[],titles=[];
 const router=createProjectRouter({
  getCurrent:()=>current,
  setCurrent:next=>{current=next;},
  facade,
  connect:async args=>{calls.push(['connect',args.projectId,args.resumeKey]);return {project:{id:args.projectId,name:'Beta'},workerId:'w2',worker:{provider:'gpt',model:'gpt-6-astra'},sessionFile:'/tmp/s2.jsonl',surfaceId:'s1',flush:async()=>{},close:async()=>calls.push('closeMon2')};},
  createHost:async args=>{calls.push(['createHost',args.requireSessionFile,args.freshSession]);return {runtime:{id:'rt2',session:{id:'s2',thinkingLevel:'high'},setRebindSession(){},setBeforeSessionInvalidate(){},dispose:async()=>calls.push('dispose2')},activate:async()=>calls.push('activate2'),close:async()=>calls.push('closeHost2'),notify:m=>calls.push('notify2:'+m)};},
  surface:(st,ch)=>surfaceUpdates.push([st,ch]),
  terminal:{projectName:'Alpha',setTitle:t=>titles.push(t)},
 });

 let drained=false;
 await router.resumeSession({project:{id:'p2',name:'Beta'},session:{key:'b'.repeat(64),title:'베타 세션'},isBusy:()=>false,onAfterSwitch:()=>{drained=true;}});
 assert.equal(current.monitor.project.id,'p2');
 assert.equal(drained,true);
 assert.deepEqual(titles,['Beta']);
 assert.equal(surfaceUpdates.at(-1)[1].awaitingNewInstruction,false);
 assert.ok(calls.includes('closeHost1')&&calls.includes('dispose1')&&calls.includes('activate2'));
 assert.equal(rebinds.at(-1).id,'s2');
 assert.equal(router.busy,false);

 // 전환 중 activate 실패 시 이전 런타임으로 안전 복원 + finally에서 onAfterSwitch 드레인
 let drainedOnFail=false;
 const rollbackRouter=createProjectRouter({
  getCurrent:()=>current,
  setCurrent:next=>{current=next;},
  facade,
  connect:async args=>({project:{id:args.projectId,name:'Gamma'},workerId:'w3',worker:{provider:'gpt',model:'gpt-6-astra'},sessionFile:'/tmp/s3.jsonl',surfaceId:'s1',flush:async()=>{},close:async()=>calls.push('closeMon3')}),
  createHost:async()=>({runtime:{id:'rt3',session:{id:'s3',thinkingLevel:'high'},setRebindSession(){},setBeforeSessionInvalidate(){},dispose:async()=>calls.push('dispose3')},activate:async()=>{throw Error('activate failed');},close:async()=>calls.push('closeHost3'),notify(){}}),
  surface(){},
  terminal:{projectName:'Beta',setTitle(){}},
 });
 await assert.rejects(()=>rollbackRouter.resumeSession({project:{id:'p3',name:'Gamma'},session:{key:'c'.repeat(64),title:'감마'},isBusy:()=>false,onAfterSwitch:()=>{drainedOnFail=true;}}),/activate failed/);
 assert.equal(current.monitor.project.id,'p2');
 assert.equal(rebinds.at(-1).id,'s2');
 assert.equal(drainedOnFail,true);
 assert.ok(calls.includes('closeHost3')&&calls.includes('dispose3'));
 assert.equal(rollbackRouter.busy,false);

 // connect/createHost 이후 replace 직전에 작업이 시작됐으면 전환하지 않고 롤백
 let busyCalls=0;
 const busyMidRouter=createProjectRouter({
  getCurrent:()=>current,
  setCurrent:next=>{current=next;},
  facade,
  connect:async args=>({project:{id:args.projectId,name:'Delta'},workerId:'w4',worker:{provider:'gpt',model:'gpt-6-astra'},sessionFile:'/tmp/s4.jsonl',surfaceId:'s1',flush:async()=>{},close:async()=>calls.push('closeMon4')}),
  createHost:async()=>({runtime:{id:'rt4',session:{id:'s4',thinkingLevel:'high'},setRebindSession(){},setBeforeSessionInvalidate(){},dispose:async()=>calls.push('dispose4')},activate:async()=>calls.push('activate4'),close:async()=>calls.push('closeHost4'),notify(){}}),
  surface(){},
  terminal:{projectName:'Beta',setTitle(){}},
 });
 await assert.rejects(()=>busyMidRouter.resumeSession({project:{id:'p4',name:'Delta'},session:{key:'d'.repeat(64),title:'델타'},isBusy:()=>++busyCalls>1}),/작업이 진행 중/);
 assert.equal(current.monitor.project.id,'p2');
 assert.ok(!calls.includes('activate4'));
 assert.ok(calls.includes('closeHost4')&&calls.includes('dispose4'));
});

test('real createPiHost + createProjectRouter.resumeSession switches across projects without self-blocking on router.busy',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-cross-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 fs.mkdirSync(path.join(root,'projects','beta'),{recursive:true});
 const app=await createApp({projects:fixtureProjects(root),runtime,port:0});
 let current;
 t.after(async()=>{
  await current?.host?.runtime.dispose().catch(()=>{});
  await current?.host?.close().catch(()=>{});
  await current?.monitor?.close().catch(()=>{});
  await app.close();
  fs.rmSync(root,{recursive:true,force:true});
 });

 const [alpha,beta]=app.library.list();
 const mainBeta=await app.team.main(beta.id,'gpt');
 const betaSess=writePiSession(runtime,mainBeta.id,beta.path,'beta-resume-1',{title:'베타 이전 작업'});

 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 const modelRuntimeFactory=async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')});

 let router;
 const connect=selection=>connectPiMonitor({runtimeDir:runtime,server:app.url,...selection});
 const monAlpha=await connect({projectId:alpha.id});
 const hostAlpha=await createPiHost({monitor:monAlpha,runtimeDir:runtime,isRouting:()=>Boolean(router?.busy),modelRuntimeFactory});
 current={host:hostAlpha,monitor:monAlpha};
 const facade=createPiRuntimeSwitch(hostAlpha.runtime);
 facade.setRebindSession(async session=>{await session.bindExtensions({});});
 await hostAlpha.runtime.session.bindExtensions({});

 router=createProjectRouter({
  getCurrent:()=>current,
  setCurrent:next=>{current=next;},
  facade,
  connect,
  createHost:args=>createPiHost({...args,runtimeDir:runtime,isRouting:()=>Boolean(router?.busy),modelRuntimeFactory}),
  surface(){},
  terminal:{projectName:alpha.name,setTitle(){}},
 });

 // closeReason({includeRouting:false})를 넘겨야 전환 중 router.busy 스스로에 막히지 않고 타 프로젝트 세션을 복원한다.
 await router.resumeSession({
  project:beta,
  session:{key:betaSess.key,title:'베타 이전 작업'},
  isBusy:()=>Boolean(current.host.closeReason({includeRouting:false})),
 });

 assert.equal(current.monitor.project.id,beta.id);
 assert.equal(current.host.runtime.session.sessionManager.getSessionId(),'beta-resume-1');
 assert.equal(current.host.closeReason(),'');
 assert.equal(router.busy,false);
});

test('helpers sanitize labels, strip terminal control sequences, handle missing sameFilePath, and preserve & in Windows URLs',()=>{
 // sanitizeSurfaceLabel: 제어문자·따옴표·세미콜론·선두 대시 제거 + 서로게이트 쌍 안전 절단
 assert.equal(sanitizeSurfaceLabel('---"hello";`world`\n'), 'hello world');
 const emojiLabel=sanitizeSurfaceLabel('🎉'.repeat(90));
 assert.equal([...emojiLabel].length,80);
 assert.ok(!/[\uD800-\uDFFF]/.test(emojiLabel.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g,'')),'no broken surrogate pair');

 // sameFilePath: 존재하지 않는 경로에서도 예외 없이 비교
 assert.equal(sameFilePath('C:/nonexistent/dir/a.jsonl','C:\\nonexistent\\dir\\a.jsonl'),true);
 assert.equal(sameFilePath('C:/nonexistent/a.jsonl','C:/nonexistent/b.jsonl'),false);

 // openLocalUrl: Windows에서 cmd /c start 대신 rundll32 FileProtocolHandler로 '&' 포함 쿼리 보존
 const spawned=[];
 const targetUrl='http://127.0.0.1:47950/monitor.html?project=p1&session='+'a'.repeat(64)+'&tab=conversation';
 openLocalUrl(targetUrl,{platform:'win32',spawnProcess:(cmd,args)=>{spawned.push({cmd,args});return {unref(){}};}});
 assert.equal(spawned[0].cmd,'rundll32.exe');
 assert.deepEqual(spawned[0].args,['url.dll,FileProtocolHandler',targetUrl]);
 assert.throws(()=>openLocalUrl('https://evil.example/a',{spawnProcess(){}}),/로컬 ADE 주소/);
});

test('summarizeSessionFile produces concise previews, omits middle of long sessions, and offline loader reads local sessions',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-preview-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const runtime=path.join(root,'runtime'),projDir=path.join(root,'proj');
 fs.mkdirSync(projDir,{recursive:true});
 const {file}=writePiSession(runtime,'w-main',projDir,'long-sess',{
  title:'첫 번째 질문입니다',
  sessionName:'긴 작업 세션',
  turns:22,
  extraEntries:[{type:'compaction',timestamp:'2026-11-01T01:00:00.000Z'}],
 });
 const summary=summarizeSessionFile(file,{headTurns:2,tailTurns:6,maxLinesPerTurn:2,maxCharsPerTurn:60});
 assert.equal(summary.title,'긴 작업 세션');
 assert.equal(summary.totalTurns,44);
 assert.ok(summary.items.some(i=>i.kind==='omitted'&&i.count>0));
 assert.ok(summary.items.some(i=>i.kind==='compaction'));
 const userItem=summary.items.find(i=>i.kind==='turn'&&i.role==='user');
 assert.ok(userItem.lines.length<=2);
 const asstItem=summary.items.find(i=>i.kind==='turn'&&i.role==='assistant');
 assert.ok(asstItem.badges.includes('도구 1건'));

 // 제어문자(ESC/OSC)가 제목·본문에 있어도 TUI 출력에서 제거된다.
 const evil=writePiSession(runtime,'w-main',projDir,'evil-ctrl',{title:'정상\x1b]0;악성제목\x07제목\x1b[31m끝',turns:1});
 const evilSummary=summarizeSessionFile(evil.file);
 assert.equal(evilSummary.title.includes('\x1b'),false);
 assert.match(evilSummary.title,/정상제목끝/);

 const local=loadLocalProjectSessions({runtimeDir:runtime,project:{id:'p1',name:'Proj',path:projDir},workerId:'w-main'});
 assert.equal(local.offline,true);
 assert.equal(local.projects[0].sessionCount,2);
 assert.ok(local.projects[0].sessions.some(s=>s.title==='긴 작업 세션'));
});

test('PiResumeSelector navigates projects -> sessions -> short log preview -> resume with search and guards',async()=>{
 const selected=[],opened=[],cancelled=[];
 const projects=[
  {id:'p1',name:'ADE-Blue',path:'/p/ade',sessionCount:2,lastUpdatedAt:Date.now()-60000,sessions:[
   {key:'1'.repeat(64),file:'/p/ade/cur.jsonl',title:'현재 대화',updatedAt:Date.now()-60000,messageCount:4,active:true},
   {key:'2'.repeat(64),file:'/p/ade/other.jsonl',title:'다른 창 대화',updatedAt:Date.now()-120000,messageCount:6,active:true},
  ]},
  {id:'p2',name:'SampleApp',path:'/p/sample',sessionCount:1,lastUpdatedAt:Date.now()-300000,sessions:[
   {key:'3'.repeat(64),file:'/p/sample/s1.jsonl',title:'샘플 이미지 생성 작업',updatedAt:Date.now()-300000,messageCount:10,active:false},
  ]},
  {id:'p3',name:'EmptyProj',path:'/p/empty',sessionCount:0,lastUpdatedAt:0,sessions:[]},
 ];
 const selector=new PiResumeSelector({
  loadCatalog:async()=>({projects}),
  loadPreview:async()=>({title:'샘플 이미지 생성 작업',totalTurns:2,shownTurns:2,updatedAt:Date.now(),items:[{kind:'turn',role:'user',at:Date.now(),lines:['샘플 이미지 12장 생성'],badges:[]},{kind:'turn',role:'assistant',at:Date.now(),lines:['생성을 시작합니다.'],badges:['도구 1건']}]}),
  currentProjectId:'p1',
  currentSessionFile:'/p/ade/cur.jsonl',
  onSelect:item=>selected.push(item),
  onOpenInAde:item=>opened.push(item),
  onCancel:reason=>cancelled.push(reason),
 });
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(selector.view,'projects');
 assert.equal(selector.projectIndex,0);
 assert.match(selector.render(100).join('\n'),/ADE-Blue/);

 // 빈 프로젝트 선택 시 경고만 띄우고 목록 유지
 selector.projectIndex=2;
 selector.handleInput('\r');
 assert.equal(selector.view,'projects');
 assert.match(selector.statusMessage,/저장된 Pi 세션이 없습니다/);

 // 검색어로 SampleApp 필터링 후 Enter → 세션 목록 진입
 for(const ch of 'Sample')selector.handleInput(ch);
 assert.equal(selector.filteredProjects.length,1);
 selector.handleInput('\r');
 assert.equal(selector.view,'sessions');
 assert.equal(selector.selectedProject.id,'p2');

 // Tab으로 짧은 로그 미리보기 진입
 selector.handleInput('\t');
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(selector.view,'preview');
 const previewOut=selector.render(100).join('\n');
 assert.match(previewOut,/샘플 이미지 12장 생성/);
 assert.match(previewOut,/도구 1건/);

 // o 키로 ADE 브라우저 열기
 selector.handleInput('o');
 assert.equal(opened.length,1);
 assert.equal(opened[0].session.key,'3'.repeat(64));

 // Esc로 세션 목록 복귀 후 다시 Esc로 프로젝트 목록 복귀
 selector.handleInput('\x1b');
 assert.equal(selector.view,'sessions');
 selector.handleInput('\x1b');
 assert.equal(selector.view,'projects');

 // ADE-Blue 진입 → 다른 창 사용 중인 세션은 Enter 시 경고 후 유지
 selector.projectIndex=0;
 selector.handleInput('\r');
 selector.handleInput('\x1b[B'); // down -> other.jsonl (active)
 selector.handleInput('\r');
 assert.equal(selected.length,0);
 assert.match(selector.statusMessage,/다른 Pi 창에서 사용 중/);

 // 현재 세션 Enter 시 안내와 함께 닫기
 selector.handleInput('\x1b[A'); // up -> cur.jsonl (current)
 selector.handleInput('\r');
 assert.equal(cancelled.length,1);
 assert.match(cancelled[0],/현재 세션/);

 // Photobooth 세션 Enter 시 onSelect 호출
 selector.backToProjects();
 selector.projectIndex=1;
 selector.handleInput('\r');
 selector.handleInput('\r');
 assert.equal(selected.length,1);
 assert.equal(selected[0].project.id,'p2');
 assert.equal(selected[0].session.key,'3'.repeat(64));
});

test('monitor.html shows project & session resume buttons and posts to /api/pi/resume',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-ui-')));
 const runtime=path.join(root,'runtime');
 const projDir=path.join(root,'projects','AdeUi');
 fs.mkdirSync(projDir,{recursive:true});
 fs.writeFileSync(path.join(projDir,'readme.md'),'# Hello\n');
 const launches=[];
 const app=await createApp({
  projects:fixtureProjects(root),runtime,port:0,
  surfaceOptions:{isAlive:async()=>false,launch:async call=>{launches.push(call);}},
 });
 const browser=await chromium.launch({headless:true});
 t.after(async()=>{await browser.close();await app.close();fs.rmSync(root,{recursive:true,force:true});});

 const project=app.library.list()[0];
 const mainW=await app.team.main(project.id,'gpt');
 const sess=writePiSession(runtime,mainW.id,project.path,'ui-sess-1',{title:'UI 이어가기 확인'});
 app.store.db.putRun({
  id:'run:'+mainW.id+':r1',kind:'instruction',projectId:project.id,workerId:mainW.id,runId:'r1',
  conversationId:sess.key,purpose:'UI 이어가기 확인',status:'completed',provider:'gpt',model:'gpt-6-astra',
  thinkingLevel:'high',lastResponse:'완료했습니다.',startedAt:new Date().toISOString(),
 });

 const page=await browser.newPage({viewport:{width:1424,height:901}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
 await page.locator('#project-resume').waitFor({state:'visible'});
 await page.locator('#session-resume').waitFor({state:'visible'});

 // 세션 이어가기 클릭 → POST /api/pi/resume 호출 및 토스트 표시
 const [req1]=await Promise.all([
  page.waitForRequest(req=>req.url().endsWith('/api/pi/resume')&&req.method()==='POST'),
  page.locator('#session-resume').click(),
 ]);
 assert.deepEqual(JSON.parse(req1.postData()),{projectId:project.id,conversationKey:sess.key});
 await page.locator('#notice').waitFor({state:'visible'});
 assert.match(await page.locator('#notice').textContent(),/새 Pi 콘솔/);

 // 단독 파일 보기로 전환하면 세션 이어가기 버튼 숨김
 await page.locator('#mode-files').click();
 await page.locator('[data-file="readme.md"]').click();
 await page.locator('#preview').waitFor({state:'visible'});
 assert.equal(await page.locator('#session-resume').isVisible(),false);
 assert.equal(await page.locator('#project-resume').isVisible(),true);

 // fresh=1로 열면 데스크톱에서 무관한 기존 스레드를 자동 선택하지 않고, 사용자가 스레드를 선택하면 fresh 파라미터를 제거한다
 await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}&fresh=1`);
 await page.locator('.session-row').first().waitFor({state:'visible'});
 assert.equal((await page.locator('#session-reader').getAttribute('data-loaded-key')) || '','','fresh=1 must not auto-load an unrelated thread');
 assert.match(await page.locator('#reader-title').textContent(),/지시를 선택하면/);
 assert.equal(await page.locator('#session-resume').isVisible(),false);
 await page.locator('.session-row').first().click();
 await page.locator('.thread-item').first().waitFor({state:'visible'});
 await page.locator('.thread-item').first().click();
 await page.locator('#session-resume').waitFor({state:'visible'});
 assert.equal(new URL(page.url()).searchParams.has('fresh'),false,'manual thread selection clears fresh=1 from URL');
 assert.deepEqual(errors,[]);
});

test('POST /api/pi/resume resolves native_session_id, supports onMissing=fresh, blocks cross-project ambiguity, and deduplicates live fresh/starting surfaces',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-widget-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 fs.mkdirSync(path.join(root,'projects','beta'),{recursive:true});
 const launches=[];
 const alivePids=new Set();
 const app=await createApp({
  projects:fixtureProjects(root),runtime,port:0,
  surfaceOptions:{
   isAlive:async r=>alivePids.has(r.pid)&&r.startedAt==='alive-ts',
   launch:async call=>{launches.push(call);return call.action==='focus'?{focused:false}:undefined;},
  },
 });
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});

 const health=await (await fetch(app.url+'/api/health')).json();
 assert.equal(health.piResumeFresh,1);

 const [alpha,beta]=app.library.list();
 const mainAlpha=await app.team.main(alpha.id,'gpt');
 const mainBeta=await app.team.main(beta.id,'gpt');
 const piUuid='01a25a60-3e8b-72f5-b489-f5d0260ca105';
 const alphaSess=writePiSession(runtime,mainAlpha.id,alpha.path,piUuid,{title:'알파 Pi 작업'});
 const alphaOlder=writePiSession(runtime,mainAlpha.id,alpha.path,'01a25a60-0000-0000-0000-000000000001',{title:'알파 이전 작업',time:'2026-10-01T00:00:00.000Z'});
 fs.utimesSync(alphaOlder.file,new Date('2026-10-01T00:00:00.000Z'),new Date('2026-10-01T00:00:00.000Z'));

 // 1) native_session_id(threadId)로 정확한 Pi 세션 이어가기
 const resNative=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:piUuid,onMissing:'fresh'});
 assert.equal(resNative.status,200);
 assert.equal(resNative.body.action,'launched');
 assert.equal(resNative.body.conversationKey,alphaSess.key);
 assert.equal(resNative.body.freshSession,false);
 assert.ok(launches.at(-1).args.includes('-ResumeKey'));
 assert.ok(launches.at(-1).args.includes(alphaSess.key));

 // 1b) 시작 중인 살아있는 표면(resumeKey 일치, sessionFile 미바인딩 상태)은 중복 생성 대신 포커스
 const startingId=resNative.body.surface.id;
 alivePids.add(801);
 fs.writeFileSync(path.join(runtime,'pi-surfaces',startingId+'.json'),JSON.stringify({id:startingId,pid:801,startedAt:'alive-ts',status:'starting',projectId:alpha.id,resumeKey:alphaSess.key}));
 const resFocusStarting=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:piUuid,onMissing:'fresh'});
 assert.equal(resFocusStarting.status,200);
 assert.equal(resFocusStarting.body.action,'focused');
 assert.equal(resFocusStarting.body.conversationKey,alphaSess.key);
 assert.match(resFocusStarting.body.message,/작업 표시줄에서 깜빡이는 창을 누르세요/);
 assert.equal(launches.at(-1).action,'focus');

 // 2) 비-Pi 세션(Claude 등) threadId + onMissing:'fresh' → 기존 최신 Pi 대화가 아니라 새 세션으로 실행
 const resClaude=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:'c7aa8ed9-c6e9-42ef-aac8-b0536f907f58',onMissing:'fresh'});
 assert.equal(resClaude.status,200);
 assert.equal(resClaude.body.action,'launched');
 assert.equal(resClaude.body.conversationKey,null);
 assert.equal(resClaude.body.freshSession,true);
 assert.ok(!launches.at(-1).args.includes('-ResumeKey'));
 assert.match(resClaude.body.message,/연결된 Pi 세션이 없어/);

 // 3) 살아있고 대화가 아직 시작되지 않은 새 Pi 콘솔이 있으면 중복 생성 대신 포커스
 const freshSurfaceId=resClaude.body.surface.id;
 const freshConn=await app.externalBridge.connect({projectId:alpha.id,surfaceId:freshSurfaceId});
 alivePids.add(802);
 fs.writeFileSync(path.join(runtime,'pi-surfaces',freshSurfaceId+'.json'),JSON.stringify({id:freshSurfaceId,pid:802,startedAt:'alive-ts',status:'ready',projectId:alpha.id,workerId:freshConn.workerId}));
 const resFocusFresh=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,onMissing:'fresh'});
 assert.equal(resFocusFresh.status,200);
 assert.equal(resFocusFresh.body.action,'focused');
 assert.equal(resFocusFresh.body.freshSession,true);
 assert.match(resFocusFresh.body.message,/새 Pi 콘솔 창을 앞으로 가져오지 못했습니다.*작업 표시줄에서 깜빡이는 창을 누르세요/);
 assert.equal(launches.at(-1).action,'focus');

 // 3b) 해당 새 콘솔에 실제 대화 파일이 생기면 다음 새 세션 요청은 새 탭을 연다
 const activeFile=writePiSession(runtime,freshConn.workerId,alpha.path,'active-fresh-1',{title:'대화 시작됨'}).file;
 app.workers.update(app.workers.get(freshConn.workerId),{sessionFile:activeFile});
 const resSecondFresh=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,onMissing:'fresh'});
 assert.equal(resSecondFresh.status,200);
 assert.equal(resSecondFresh.body.action,'launched');
 assert.equal(resSecondFresh.body.freshSession,true);
 assert.notEqual(resSecondFresh.body.surface.id,freshSurfaceId);
 await app.externalBridge.disconnect(freshConn.connectionId);

 // 4) 타 프로젝트의 threadId: 엄격 모드는 400, onMissing:'fresh'는 요청 프로젝트의 새 세션으로 폴백
 const resStrictMismatch=await postJson(app.url+'/api/pi/resume',{projectId:beta.id,threadId:piUuid});
 assert.equal(resStrictMismatch.status,400);
 const resFallbackMismatch=await postJson(app.url+'/api/pi/resume',{projectId:beta.id,threadId:piUuid,onMissing:'fresh'});
 assert.equal(resFallbackMismatch.status,200);
 assert.equal(resFallbackMismatch.body.projectId,beta.id);
 assert.equal(resFallbackMismatch.body.conversationKey,null);
 assert.equal(resFallbackMismatch.body.freshSession,true);

 // 5) 같은 native_session_id가 두 프로젝트에 걸쳐 있을 때 projectId 없으면 409, 있으면 정확히 선택
 const dupUuid='01a25dup-0000-0000-0000-000000000009';
 const dupAlpha=writePiSession(runtime,mainAlpha.id,alpha.path,dupUuid,{title:'중복 알파'});
 const dupBeta=writePiSession(runtime,mainBeta.id,beta.path,dupUuid,{title:'중복 베타'});
 const resAmb=await postJson(app.url+'/api/pi/resume',{threadId:dupUuid});
 assert.equal(resAmb.status,409);
 const resDisamb=await postJson(app.url+'/api/pi/resume',{projectId:beta.id,threadId:dupUuid});
 assert.equal(resDisamb.status,200);
 assert.equal(resDisamb.body.projectId,beta.id);
 assert.equal(resDisamb.body.conversationKey,dupBeta.key);
 assert.notEqual(dupAlpha.key,dupBeta.key);

 // 6) 잘못된 onMissing 값 거절
 const resBad=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,onMissing:'invalid'});
 assert.equal(resBad.status,400);
});

test('POST /api/pi/resume launches previous session after /new even when live surface had stale resumeKey or launching status',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-after-new-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 const launches=[];
 const alivePids=new Set([901,902]);
 const app=await createApp({
  projects:fixtureProjects(root),runtime,port:0,
  surfaceOptions:{
   isAlive:async r=>alivePids.has(r.pid)&&r.startedAt==='alive-ts',
   launch:async call=>{launches.push(call);},
  },
 });
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});

 const [alpha]=app.library.list();
 const mainAlpha=await app.team.main(alpha.id,'gpt');
 const prev=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-before-new',{title:'이전 작업'});

 // 1) 작업 이어가기로 연 표면이 연결돼 세션을 점유한 뒤 /new를 실행한다.
 const firstResume=await postJson(app.url+'/api/pi/resume',{conversationKey:prev.key});
 assert.equal(firstResume.status,200);
 assert.equal(firstResume.body.action,'launched');
 const surfId=firstResume.body.surface.id;
 const conn=await app.externalBridge.connect({projectId:alpha.id,surfaceId:surfId,resumeKey:prev.key});
 t.after(()=>app.externalBridge.disconnect(conn.connectionId).catch(()=>{}));

 // 구버전/스테일 상태 파일처럼 resumeKey가 남아 있고 status:'ready', awaitingNewInstruction:true인 경우
 fs.mkdirSync(path.join(runtime,'pi-surfaces'),{recursive:true});
 fs.writeFileSync(path.join(runtime,'pi-surfaces',surfId+'.json'),JSON.stringify({
  id:surfId,pid:901,startedAt:'alive-ts',status:'ready',projectId:alpha.id,workerId:conn.workerId,
  resumeKey:prev.key,freshConsole:false,awaitingNewInstruction:true,
 }));
 // /new에 의해 session_ready({ awaitingInstruction: true })가 서버로 들어와 점유가 해제된다.
 app.externalBridge.ingest(conn.connectionId,{event:{type:'session_ready',awaitingInstruction:true,sourceEventId:'ev-new-1',sourceEventSeq:1}});
 assert.equal(app.workers.get(conn.workerId).sessionFile,null);

 // 2) 이제 관제 표면에서 다시 같은 세션 '작업 이어가기'를 누르면 /new 창을 포커스하지 않고 새 콘솔을 열어야 한다.
 const secondResume=await postJson(app.url+'/api/pi/resume',{conversationKey:prev.key});
 assert.equal(secondResume.status,200);
 assert.equal(secondResume.body.action,'launched');
 assert.equal(secondResume.body.conversationKey,prev.key);
 assert.notEqual(secondResume.body.surface.id,surfId);

 // 3) 연결된 표면의 파일 상태가 아직 'starting'(launching)으로 보일 때도 connectedSurfaces 가드로 409 오차단이 나지 않아야 한다.
 const thirdKey=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-before-new-2',{title:'둘째 이전 작업'}).key;
 const conn2=await app.externalBridge.connect({projectId:alpha.id,surfaceId:'surf-stale-start',resumeKey:thirdKey});
 t.after(()=>app.externalBridge.disconnect(conn2.connectionId).catch(()=>{}));
 app.externalBridge.ingest(conn2.connectionId,{event:{type:'session_ready',awaitingInstruction:true,sourceEventId:'ev-new-2',sourceEventSeq:1}});
 fs.writeFileSync(path.join(runtime,'pi-surfaces','surf-stale-start.json'),JSON.stringify({
  id:'surf-stale-start',pid:902,startedAt:'alive-ts',status:'starting',projectId:alpha.id,workerId:conn2.workerId,
  resumeKey:thirdKey,freshConsole:false,createdAt:new Date().toISOString(),
 }));
 const relaunched=await postJson(app.url+'/api/pi/resume',{conversationKey:thirdKey});
 assert.equal(relaunched.status,200);
 assert.equal(relaunched.body.action,'launched');

 // 4) resumeKey로 시작해 freshConsole:false인 표면이 이후 /fork 등으로 아직 저장 안 된 빈 sessionFile을 가리켜도 idleFresh에 납치되지 않는다.
 fs.writeFileSync(path.join(runtime,'pi-surfaces',surfId+'.json'),JSON.stringify({
  id:surfId,pid:901,startedAt:'alive-ts',status:'ready',projectId:alpha.id,workerId:conn.workerId,
  resumeKey:null,freshConsole:false,awaitingNewInstruction:false,
 }));
 const freshReq=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,onMissing:'fresh'});
 assert.equal(freshReq.status,200);
 assert.equal(freshReq.body.action,'launched');
 assert.notEqual(freshReq.body.surface.id,surfId);
});

test('createPiHost clears monitor.sessionFile on /new and keeps routing armed across /reload',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-host-new-reload-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 const app=await createApp({projects:fixtureProjects(root),runtime,port:0});
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});
 const [alpha]=app.library.list();
 const monitor=await connectPiMonitor({runtimeDir:runtime,server:app.url,projectId:alpha.id});
 t.after(()=>monitor.close().catch(()=>{}));
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 modelRuntime.getAvailable=async()=>[];
 const host=await createPiHost({
  monitor,runtimeDir:runtime,
  modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('openai-codex','gpt-6-astra')}),
  onNewInstruction:async()=>{},
 });
 t.after(async()=>{await host.close().catch(()=>{});await host.runtime.dispose().catch(()=>{});});
 const ui={
  notify(){},setStatus(){},setWorkingMessage(){},setEditorText(){},
  addAutocompleteProvider(){},setEditorComponent(){},
 };
 const facade=createPiRuntimeSwitch(host.runtime);
 facade.setRebindSession(()=>facade.session.bindExtensions({uiContext:ui}));
 await facade.session.bindExtensions({uiContext:ui});
 await monitor.flush();
 assert.ok(monitor.sessionFile);
 // /new 실행 → monitor.sessionFile과 서버 worker.sessionFile 모두 해제
 await facade.newSession();
 await monitor.flush();
 assert.equal(host.routing.armed,true);
 assert.equal(monitor.sessionFile,null);
 assert.equal(app.workers.get(monitor.workerId).sessionFile,null);
 // /new 직후 /reload 실행 → 무장 상태(routing.armed)가 풀리지 않아야 한다.
 await facade.session.reload();
 await monitor.flush();
 assert.equal(host.routing.armed,true);
 assert.equal(app.workers.get(monitor.workerId).sessionFile,null);
});

test('POST /api/pi/resume resolves bare ADE task UUID to its parent Pi conversation',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-task-id-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 const launches=[];
 const app=await createApp({
  projects:fixtureProjects(root),runtime,port:0,
  surfaceOptions:{isAlive:async()=>false,launch:async call=>{launches.push(call);}},
 });
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});

 const [alpha]=app.library.list();
 const mainAlpha=await app.team.main(alpha.id,'gpt');
 const parent=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-parent-pi',{title:'부모 Pi 대화'});
 // 위임 작업 레코드를 DB에 기록한다(todo-sync digest.tasks의 bare task UUID와 동일한 id 형태).
 const bareTaskId='22222222-3333-4444-8555-666666666666';
 app.store.db.putRun({
  id:'task:'+bareTaskId,
  kind:'task',
  projectId:alpha.id,
  workerId:'sub-worker-1',
  taskId:bareTaskId,
  parentConversationId:parent.key,
  purpose:'하위 위임 작업',
  status:'completed',
  startedAt:'2026-12-10T01:00:00.000Z',
  updatedAt:'2026-12-10T01:05:00.000Z',
 });

 const res=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:bareTaskId,onMissing:'fresh'});
 assert.equal(res.status,200);
 assert.equal(res.body.action,'launched');
 assert.equal(res.body.freshSession,false);
 assert.equal(res.body.conversationKey,parent.key);
 assert.ok(launches[0].args.includes('-ResumeKey'));
 assert.ok(launches[0].args.includes(parent.key));

 // 부모 대화에 이미 지시 실행이 있어 resolveOnce가 지시 행을 반환하는 경우에도 bare task UUID의 parentConversationId 대체 경로가 동작해야 한다.
 const parent2=writePiSession(runtime,mainAlpha.id,alpha.path,'sess-parent-pi-2',{title:'지시 포함 부모 Pi 대화'});
 app.store.db.putRun({
  id:'run:'+mainAlpha.id+':inst-1',
  kind:'instruction',
  projectId:alpha.id,
  workerId:mainAlpha.id,
  runId:'inst-1',
  conversationId:parent2.key,
  purpose:'부모 지시',
  status:'completed',
  startedAt:'2026-12-10T02:00:00.000Z',
  updatedAt:'2026-12-10T02:01:00.000Z',
 });
 const bareTaskId2='33333333-4444-5555-8666-777777777777';
 app.store.db.putRun({
  id:'task:'+bareTaskId2,
  kind:'task',
  projectId:alpha.id,
  workerId:'sub-worker-2',
  taskId:bareTaskId2,
  parentConversationId:parent2.key,
  purpose:'지시 있는 부모 아래 위임 작업',
  status:'completed',
  startedAt:'2026-12-10T02:02:00.000Z',
  updatedAt:'2026-12-10T02:03:00.000Z',
 });
 const res2=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:bareTaskId2,onMissing:'fresh'});
 assert.equal(res2.status,200);
 assert.equal(res2.body.action,'launched');
 assert.equal(res2.body.freshSession,false);
 assert.equal(res2.body.conversationKey,parent2.key);
 assert.ok(launches[1].args.includes(parent2.key));
});

test('POST /api/pi/resume recovers mistyped Pi UUID and unambiguous prefix within requested project without cross-project leaks',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ade-resume-typo-')));
 const runtime=path.join(root,'runtime');
 fs.mkdirSync(path.join(root,'projects','alpha'),{recursive:true});
 fs.mkdirSync(path.join(root,'projects','beta'),{recursive:true});
 const launches=[];
 const app=await createApp({
  projects:fixtureProjects(root),runtime,port:0,
  surfaceOptions:{isAlive:async()=>false,launch:async call=>{launches.push(call);}},
 });
 t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true});});

 const [alpha,beta]=app.library.list();
 const mainAlpha=await app.team.main(alpha.id,'gpt');
 const mainBeta=await app.team.main(beta.id,'gpt');
 const targetId='01a2777f-7c4d-7499-abe4-df083348f6a2';
 const target=writePiSession(runtime,mainAlpha.id,alpha.path,targetId,{title:'알파 대상 세션'});
 writePiSession(runtime,mainBeta.id,beta.path,'01a28888-aaaa-7111-8111-111111111111',{title:'베타 세션'});

 // 1) 전치 오타(7499↔4799) → 같은 프로젝트의 실제 Pi 세션으로 복구
 const resTypo=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:'01a2777f-7c4d-4799-abe4-df083348f6a2',onMissing:'fresh'});
 assert.equal(resTypo.status,200);
 assert.equal(resTypo.body.freshSession,false);
 assert.equal(resTypo.body.conversationKey,target.key);
 assert.ok(launches.at(-1).args.includes(target.key));

 // 2) 다른 프로젝트(beta)에 알파의 오타 ID를 넘기면 타 프로젝트 후보를 고르지 않고 베타 새 세션으로 폴백
 const resCross=await postJson(app.url+'/api/pi/resume',{projectId:beta.id,threadId:'01a2777f-7c4d-4799-abe4-df083348f6a2',onMissing:'fresh'});
 assert.equal(resCross.status,200);
 assert.equal(resCross.body.projectId,beta.id);
 assert.equal(resCross.body.freshSession,true);
 assert.equal(resCross.body.conversationKey,null);

 // 3) 8자 접두사 유일 일치 → 원래 세션으로 복구
 const uniqueAlphaId='01a29991-1234-7567-89ab-cdef01234567';
 const uniqueAlpha=writePiSession(runtime,mainAlpha.id,alpha.path,uniqueAlphaId,{title:'접두사 유일'});
 const resPrefix=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:'01a29991',onMissing:'fresh'});
 assert.equal(resPrefix.status,200);
 assert.equal(resPrefix.body.freshSession,false);
 assert.equal(resPrefix.body.conversationKey,uniqueAlpha.key);

 // 4) 같은 프로젝트 안에서 접두사가 모호하면 409가 아니라 새 세션으로 안전 폴백
 writePiSession(runtime,mainAlpha.id,alpha.path,'01a2aaaa-1111-7111-8111-000000000001',{title:'모호1'});
 writePiSession(runtime,mainAlpha.id,alpha.path,'01a2aaaa-2222-7222-8222-000000000002',{title:'모호2'});
 const resAmbSame=await postJson(app.url+'/api/pi/resume',{projectId:alpha.id,threadId:'01a2aaaa',onMissing:'fresh'});
 assert.equal(resAmbSame.status,200);
 assert.equal(resAmbSame.body.freshSession,true);
 assert.equal(resAmbSame.body.conversationKey,null);

 // 5) projectId 생략 시: 복수 프로젝트에 걸친 접두사 모호성은 409 거절, 전역 유일 오타는 원래 대화로 복구
 writePiSession(runtime,mainAlpha.id,alpha.path,'01a2bbbb-1111-7111-8111-000000000001',{title:'크로스 알파'});
 writePiSession(runtime,mainBeta.id,beta.path,'01a2bbbb-2222-7222-8222-000000000002',{title:'크로스 베타'});
 const resAmbCross=await postJson(app.url+'/api/pi/resume',{threadId:'01a2bbbb'});
 assert.equal(resAmbCross.status,409);
 const globalTarget=writePiSession(runtime,mainAlpha.id,alpha.path,'01a2cccc-7c4d-7499-abe4-df083348f6a2',{title:'전역 유일 오타 대상'});
 const resGlobalTypo=await postJson(app.url+'/api/pi/resume',{threadId:'01a2cccc-7c4d-4799-abe4-df083348f6a2'});
 assert.equal(resGlobalTypo.status,200);
 assert.equal(resGlobalTypo.body.projectId,alpha.id);
 assert.equal(resGlobalTypo.body.conversationKey,globalTarget.key);
});
