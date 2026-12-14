import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createTriad,defaultSeats,planSeats,seatProblem,opinionInstruction,MAX_ROUNDS,TRIAD_STATUS_ON,TRIAD_ENTRY,SEAT_AUTO,createTriadSettings,bindTriadSession,installTriadCommand,triadStatusLabel,readTriadFile,triadFile,seatLabel} from '../src/pi-triad.mjs';

const catalog=(overrides={})=>({providers:[
 {id:'gpt',label:'GPT',available:true,reason:'',defaultModel:'gpt-6-astra',models:[{id:'gpt-6-astra',thinkingLevels:['low','medium','high']},{id:'gpt-6-mini',thinkingLevels:['low','medium']}]},
 {id:'gemini',label:'Gemini',available:true,reason:'',defaultModel:'gemini-4-argon',models:[{id:'gemini-4-argon',thinkingLevels:['low','medium','high']},{id:'gemini-3.8-flash',thinkingLevels:['low','medium','high']}]},
 {id:'claude',label:'Claude',available:true,reason:'',defaultModel:'claude-opus-5-5',models:[{id:'claude-opus-5-5',thinkingLevels:['low','medium','high']}]},
].map(provider=>({...provider,...overrides[provider.id]}))});

// ADE 서버의 팀 요청을 흉내 낸다. 실제 서버처럼 워커가 쓴 모델과 추론 수준을 결과에 담는다.
function harness({director={provider:'gpt',model:'gpt-6-astra',thinkingLevel:'high'},providers=catalog(),preset=[],enabled=true,outcome}={}){
 const calls=[],events=[],status=[];let taskSeq=0;
 const request=async(name,args,signal,onUpdate)=>{
  calls.push({name,args:structuredClone(args)});
  if(name==='team_models')return providers;
  if(name!=='delegate_tasks')throw Error('unexpected request '+name);
  const custom=await outcome?.({args,signal,onUpdate,calls});if(custom)return custom;
  return {tasks:args.tasks.map(task=>{const group=providers.providers.find(p=>p.id===task.provider);return {id:'task-'+(++taskSeq),title:task.title,provider:task.provider,model:task.model||group.defaultModel,thinkingLevel:task.thinkingLevel||'medium',attention:task.attention,status:'completed',output:`${task.provider} opinion`,error:null};})};
 };
 const triad=createTriad({request,emit:(type,data)=>{events.push({type,...data});},getDirector:()=>director,getPreset:()=>preset,isEnabled:()=>enabled,setStatus:text=>status.push(text)});
 const [consult,conclude]=triad.tools;
 const call=async(tool,args,signal)=>(await tool.execute('call',args,signal)).details;
 const phases=()=>events.filter(e=>e.type==='triad').map(e=>e.phase);
 return {triad,calls,events,status,phases,tools:{consult,conclude},consult:(args,signal)=>call(consult,args,signal),conclude:args=>call(conclude,args),delegations:()=>calls.filter(c=>c.name==='delegate_tasks')};
}

test('default seats follow the director and never include the director itself',()=>{
 assert.deepEqual(defaultSeats('gpt'),['gemini','claude']);
 assert.deepEqual(defaultSeats('gemini'),['gpt','claude']);
 assert.deepEqual(planSeats({director:'gpt'}).map(seat=>[seat.provider,seat.source]),[['gemini','default'],['claude','default']]);
});

test('seat choice order is user, then director, then default',()=>{
 const seats=planSeats({director:'gpt',preset:[{provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'low'},null],requested:[{provider:'claude',thinkingLevel:'high',focus:'security'},{provider:'gpt',model:'gpt-6-mini'}]});
 assert.deepEqual(seats[0],{provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'low',focus:'security',source:'user'});
 assert.deepEqual(seats[1],{provider:'gpt',model:'gpt-6-mini',source:'director'});
 // 한 자리만 고르면 남은 자리는 겹치지 않는 기본 공급자로 채운다. 같은 공급자 둘도 고를 수 있다.
 assert.deepEqual(planSeats({director:'gpt',requested:[{provider:'gemini'}]}).map(seat=>seat.provider),['gemini','claude']);
 assert.deepEqual(planSeats({director:'gpt',requested:[{provider:'claude'}]}).map(seat=>seat.provider),['claude','gemini']);
 assert.deepEqual(planSeats({director:'gpt',requested:[{provider:'gemini',model:'gemini-4-argon'},{provider:'gemini',model:'gemini-3.8-flash'}]}).map(seat=>seat.model),['gemini-4-argon','gemini-3.8-flash']);
});

test('only connected models pass the seat check',()=>{
 assert.equal(seatProblem({provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'high'},catalog()),'');
 assert.match(seatProblem({provider:'claude'},catalog({claude:{available:false,reason:'공식 클라이언트에서 로그인을 갱신해 주세요.'}})),/Claude 연결이 확인되지 않았습니다 · 공식 클라이언트/);
 assert.match(seatProblem({provider:'gpt',model:'gpt-unknown'},catalog()),/연결된 모델이 아닙니다: gpt-unknown/);
 assert.match(seatProblem({provider:'gpt',model:'gpt-6-mini',thinkingLevel:'high'},catalog()),/gpt-6-mini의 추론 수준: low, medium/);
 assert.match(seatProblem({provider:'other'},catalog()),/알 수 없는 공급자/);
});

test('progress while opinions are collected reaches Pi in the shape its terminal can draw',async()=>{
 // 실제 서버는 의견 작업이 하나 끝날 때마다 진행 상황을 보낸다. 운영에서 이 값이 그대로 Pi에 넘어가 터미널 화면이 꺼졌다(9단계에서 발견).
 const h=harness({outcome:async({onUpdate})=>{onUpdate({finished:1,total:2});return null;}}),updates=[];
 h.triad.runStarted({runId:'run-1',instruction:'캐시 구조를 정해 줘'});
 const result=await h.tools.consult.execute('call',{agenda:'안건'},undefined,update=>updates.push(update));
 assert.equal(result.details.dispatched,true);assert.equal(updates.length,1);
 assert.deepEqual(updates[0].details,{finished:1,total:2});assert.deepEqual(JSON.parse(updates[0].content[0].text),{finished:1,total:2});
 // Pi가 진행 중인 도구 결과를 그릴 때 쓰는 함수로 직접 확인한다.
 const {getTextOutput}=await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/render-utils.js');
 assert.match(getTextOutput(updates[0],false),/"finished":1/);
 // 진행 상황을 받지 않는 호출도 그대로 된다.
 const quiet=harness({outcome:async({onUpdate})=>{assert.equal(onUpdate,undefined);return null;}});quiet.triad.runStarted({runId:'run-2',instruction:'지시'});
 assert.equal((await quiet.tools.consult.execute('call',{agenda:'안건'})).details.dispatched,true);
});

test('one instruction runs agenda, two opinions, decision and finish in order',async()=>{
 const h=harness();h.triad.runStarted({runId:'run-1',instruction:'캐시 구조를 정해 줘'});
 const result=await h.consult({agenda:'캐시를 메모리에 둘지 디스크에 둘지',purpose:'캐시 저장 위치를 정한다',context:'src/cache.mjs'});
 assert.equal(result.dispatched,true);assert.equal(result.round,1);assert.equal(result.roundsLeft,1);
 assert.deepEqual(result.opinions.map(o=>[o.provider,o.model,o.thinkingLevel,o.status,o.opinion]),[['gemini','gemini-4-argon','medium','completed','gemini opinion'],['claude','claude-opus-5-5','medium','completed','claude opinion']]);
 const [delegation]=h.delegations();assert.equal(delegation.args.tasks.length,2);assert.equal(delegation.args.triad.round,1);
 assert.ok(delegation.args.tasks.every(task=>task.attention==='normal'&&task.readOnly===true&&/read-only/.test(task.instruction)&&task.instruction.includes('캐시를 메모리에 둘지')&&task.instruction.includes('src/cache.mjs')));
 assert.deepEqual(await h.conclude({decision:'디스크에 둔다',basis:'두 의견이 일치'}),{recorded:true,guidance:'Continue the work or give the final answer. Report which models contributed and any that failed or were unavailable.'});
 h.triad.runSettled({text:'디스크 캐시로 구현했습니다.'});
 assert.deepEqual(h.phases(),['started','agenda','round_started','round_finished','decided','finished']);
 const triadIds=new Set(h.events.filter(e=>e.type==='triad').map(e=>e.triadId));assert.equal(triadIds.size,1);assert.equal(delegation.args.triad.id,[...triadIds][0]);
 assert.deepEqual(h.events.find(e=>e.type==='purpose'),{type:'purpose',purpose:'캐시 저장 위치를 정한다'});
 assert.deepEqual(h.events.find(e=>e.phase==='started').director,{provider:'gpt',model:'gpt-6-astra',thinkingLevel:'high'});
 // 실제로 쓰인 모델과 추론 수준이 이벤트에 기록된다.
 assert.deepEqual(h.events.find(e=>e.phase==='round_finished').opinions.map(o=>[o.taskId,o.provider,o.model,o.thinkingLevel,o.status]),[['task-1','gemini','gemini-4-argon','medium','completed'],['task-2','claude','claude-opus-5-5','medium','completed']]);
 const finished=h.events.find(e=>e.phase==='finished');assert.equal(finished.consulted,true);assert.equal(finished.opinionsUsed,2);assert.equal(finished.opinionsFailed,0);assert.equal(finished.decided,true);
 assert.equal(h.triad.active,false);
});

test('the second round may use different models and reasoning levels, and a third is refused',async()=>{
 const h=harness();h.triad.runStarted({runId:'run-1',instruction:'설계 검토'});
 await h.consult({agenda:'안 A와 안 B',opinions:[{provider:'gemini',thinkingLevel:'low'},{provider:'claude',thinkingLevel:'low'}]});
 const second=await h.consult({agenda:'안 A의 이관 위험',previous:'둘 다 A를 골랐으나 이관 위험이 미정',opinions:[{provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'high',attention:'high'},{provider:'gpt',model:'gpt-6-mini',thinkingLevel:'medium'}]});
 assert.equal(second.round,2);assert.equal(second.roundsLeft,0);
 const [first,again]=h.delegations();
 assert.deepEqual(first.args.tasks.map(t=>[t.provider,t.model,t.thinkingLevel]),[['gemini',undefined,'low'],['claude',undefined,'low']]);
 assert.deepEqual(again.args.tasks.map(t=>[t.provider,t.model,t.thinkingLevel,t.attention]),[['gemini','gemini-3.8-flash','high','high'],['gpt','gpt-6-mini','medium','normal']]);
 assert.equal(again.args.triad.id,first.args.triad.id);assert.equal(again.args.triad.round,2);assert.ok(again.args.tasks[0].instruction.includes('이관 위험이 미정'));
 assert.deepEqual(second.opinions.map(o=>[o.model,o.thinkingLevel]),[['gemini-3.8-flash','high'],['gpt-6-mini','medium']]);
 const third=await h.consult({agenda:'한 번 더'});assert.equal(third.dispatched,false);assert.match(third.reason,new RegExp(`${MAX_ROUNDS}회까지`));
 assert.equal(h.delegations().length,2);
 // 목적은 첫 안건에서 한 번만 정한다.
 assert.equal(h.events.filter(e=>e.type==='purpose').length,1);
});

test('choosing an unconnected model stops before dispatch, creates nothing and uses no round',async()=>{
 const h=harness({providers:catalog({claude:{available:false,reason:'공식 클라이언트에서 로그인을 갱신해 주세요.'}})});h.triad.runStarted({runId:'run-1'});
 const blocked=await h.consult({agenda:'결정할 일',opinions:[{provider:'gemini'},{provider:'claude'}]});
 assert.equal(blocked.dispatched,false);assert.equal(blocked.chosenBy,'director');assert.match(blocked.reason,/Claude 연결이 확인되지 않았습니다/);assert.deepEqual(blocked.connected.map(p=>p.provider),['gpt','gemini']);
 const unknown=await h.consult({agenda:'결정할 일',opinions:[{provider:'gemini',model:'gemini-none'}]});
 assert.equal(unknown.dispatched,false);assert.match(unknown.reason,/연결된 모델이 아닙니다: gemini-none/);
 assert.equal(h.delegations().length,0,'no worker request was sent');
 assert.deepEqual(h.phases(),['started','agenda','blocked','blocked']);
 // 거절은 차수를 쓰지 않으므로 연결된 모델로 다시 고르면 1차로 진행된다.
 const retry=await h.consult({agenda:'결정할 일',opinions:[{provider:'gemini'},{provider:'gpt',model:'gpt-6-mini'}]});
 assert.equal(retry.dispatched,true);assert.equal(retry.round,1);assert.equal(h.delegations().length,1);
});

test('a user-fixed seat that is not connected also stops with the reason',async()=>{
 const h=harness({preset:[{provider:'claude',model:'claude-opus-5-5',thinkingLevel:'high'}],providers:catalog({claude:{available:false,reason:'로그인 필요'}})});h.triad.runStarted({runId:'run-1'});
 const blocked=await h.consult({agenda:'결정할 일',opinions:[{provider:'gemini'}]});
 assert.equal(blocked.dispatched,false);assert.equal(blocked.chosenBy,'user');assert.equal(h.delegations().length,0);
});

test('an unconnected default seat is dropped with its reason and the remaining opinion finishes the run',async()=>{
 const h=harness({providers:catalog({claude:{available:false,reason:'공식 클라이언트에서 로그인을 갱신해 주세요.'}})});h.triad.runStarted({runId:'run-1'});
 const result=await h.consult({agenda:'결정할 일'});
 assert.equal(result.dispatched,true);assert.deepEqual(result.opinions.map(o=>o.provider),['gemini']);
 assert.deepEqual(result.unavailable.map(u=>u.provider),['claude']);assert.match(result.unavailable[0].reason,/로그인을 갱신/);assert.match(result.guidance,/Some opinions are missing/);
 assert.equal(h.delegations()[0].args.tasks.length,1);
 h.triad.runSettled({text:'Gemini 의견만으로 결정했습니다. Claude는 로그인이 필요해 참여하지 못했습니다.'});
 const finished=h.events.find(e=>e.phase==='finished');assert.equal(finished.opinionsUsed,1);assert.equal(finished.opinionsFailed,1);
 // 결정을 따로 기록하지 않아도 최종 답의 앞부분이 결정으로 남는다.
 const decided=h.events.find(e=>e.phase==='decided');assert.equal(decided.implicit,true);assert.match(decided.decision,/Gemini 의견만으로/);
});

test('one failed worker is reported with its reason and does not stop the consultation',async()=>{
 const h=harness({outcome:({args})=>({tasks:args.tasks.map((task,i)=>i===0?{id:'t1',provider:task.provider,model:'gemini-4-argon',thinkingLevel:'medium',status:'failed',output:'',error:'429 Too Many Requests'}:{id:'t2',provider:task.provider,model:'claude-opus-5-5',thinkingLevel:'medium',status:'completed',output:'남은 의견',error:null})})});
 h.triad.runStarted({runId:'run-1'});
 const result=await h.consult({agenda:'결정할 일'});
 assert.equal(result.dispatched,true);assert.deepEqual(result.opinions.map(o=>[o.status,o.error]),[['failed','429 Too Many Requests'],['completed',null]]);assert.match(result.guidance,/state which model failed/);
 assert.equal(h.events.find(e=>e.phase==='round_finished').failed,1);
 await h.conclude({decision:'남은 의견으로 진행'});h.triad.runSettled({text:'끝'});
 const decided=h.events.find(e=>e.phase==='decided');assert.equal(decided.opinionsUsed,1);assert.equal(decided.opinionsFailed,1);assert.equal(h.phases().at(-1),'finished');
});

test('the same round is never sent twice: concurrent, rejected and unknown outcomes',async()=>{
 let release;const gate=new Promise(resolve=>{release=resolve;});
 const h=harness({outcome:async({calls})=>{if(calls.filter(c=>c.name==='delegate_tasks').length===1)await gate;}});h.triad.runStarted({runId:'run-1'});
 const first=h.consult({agenda:'결정할 일'});
 const duplicate=await h.consult({agenda:'결정할 일'});
 assert.equal(duplicate.dispatched,false);assert.match(duplicate.reason,/이미 의견을 모으는 중/);assert.equal(h.triad.collecting,true);
 release();assert.equal((await first).dispatched,true);assert.equal(h.delegations().length,1);assert.equal(h.triad.collecting,false);

 // 서버가 워커를 만들기 전에 거절(422)하면 차수를 쓰지 않는다.
 const rejected=harness({outcome:()=>{throw Object.assign(Error('GPT에 연결된 모델이 아닙니다: x'),{status:422});}});rejected.triad.runStarted({runId:'run-2'});
 const refusal=await rejected.consult({agenda:'결정할 일'});assert.equal(refusal.dispatched,false);assert.match(refusal.reason,/연결된 모델이 아닙니다/);assert.equal(rejected.triad.state.rounds.length,0);assert.deepEqual(rejected.phases(),['started','agenda','round_started','blocked']);

 // 전달 결과를 알 수 없으면 차수를 쓴 것으로 보고 다시 보내지 않는다.
 const unknown=harness({outcome:()=>{throw Object.assign(Error('ADE response incomplete'),{code:'RESPONSE_INCOMPLETE'});}});unknown.triad.runStarted({runId:'run-3'});
 const lost=await unknown.consult({agenda:'결정할 일'});assert.equal(lost.dispatched,'unknown');assert.match(lost.guidance,/Do not resend/);assert.equal(unknown.triad.state.rounds.length,1);assert.equal(lost.roundsLeft,1);
 assert.deepEqual(unknown.phases(),['started','agenda','round_started','round_failed']);
});

test('cancelling while opinions are collected rejects with AbortError and records the cancellation',async()=>{
 const controller=new AbortController();
 const h=harness({outcome:({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(Error('cancelled'),{name:'AbortError'})),{once:true}))});h.triad.runStarted({runId:'run-1'});
 const pending=h.consult({agenda:'결정할 일'},controller.signal);await new Promise(resolve=>setImmediate(resolve));assert.equal(h.triad.collecting,true);
 controller.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal(h.triad.collecting,false);
 h.triad.runSettled({aborted:true});assert.deepEqual(h.phases(),['started','agenda','round_started','round_cancelled','cancelled']);
});

test('a director that tries to finish without consulting is reminded exactly once',async()=>{
 const h=harness();h.triad.runStarted({runId:'run-1'});
 const nudge=h.triad.beforeSettle({outcome:'completed'});
 assert.equal(nudge.continue,true);assert.equal(nudge.entries[0].type,'custom_message');assert.equal(nudge.entries[0].display,false);assert.match(nudge.entries[0].content,/consult_models/);
 assert.equal(h.triad.beforeSettle({outcome:'completed'}),undefined);
 // 의견을 모았거나, 연결 문제로 멈췄거나, 중단된 실행은 다시 이어 붙이지 않는다.
 const consulted=harness();consulted.triad.runStarted({runId:'r'});await consulted.consult({agenda:'결정할 일'});assert.equal(consulted.triad.beforeSettle({outcome:'completed'}),undefined);
 const aborted=harness();aborted.triad.runStarted({runId:'r'});assert.equal(aborted.triad.beforeSettle({outcome:'aborted'}),undefined);
 const blocked=harness({providers:catalog({gemini:{available:false},claude:{available:false}})});blocked.triad.runStarted({runId:'r'});
 const none=await blocked.consult({agenda:'결정할 일'});assert.equal(none.dispatched,false);assert.match(none.reason,/연결된 모델이 없습니다/);assert.equal(blocked.triad.beforeSettle({outcome:'completed'}),undefined);
});

test('with consultation off nothing is sent, and the status line shows the state only while on',async()=>{
 const off=harness({enabled:false});off.triad.runStarted({runId:'run-1',instruction:'혼자 처리'});
 assert.equal(off.triad.active,false);assert.equal((await off.consult({agenda:'결정할 일'})).dispatched,false);assert.equal((await off.conclude({decision:'x'})).recorded,false);
 assert.equal(off.triad.beforeSettle({outcome:'completed'}),undefined);off.triad.runSettled({text:'끝'});
 assert.equal(off.calls.length,0);assert.equal(off.events.length,0);assert.deepEqual(new Set(off.status),new Set([undefined]));
 const on=harness();on.triad.runStarted({runId:'run-1'});await on.consult({agenda:'결정할 일'});
 assert.equal(on.status[0],TRIAD_STATUS_ON);assert.ok(on.status.includes('협의 · 의견 수집 1/2'));assert.equal(on.status.at(-1),TRIAD_STATUS_ON);
});

test('a decision is recorded once and a new instruction starts a new consultation',async()=>{
 const h=harness();h.triad.runStarted({runId:'run-1'});await h.consult({agenda:'첫 안건'});
 assert.equal((await h.conclude({decision:'A'})).recorded,true);assert.equal((await h.conclude({decision:'B'})).recorded,false);
 assert.equal((await h.consult({agenda:'결정 뒤 다시'})).dispatched,false);
 h.triad.runSettled({text:'끝'});h.triad.runStarted({runId:'run-2'});
 const next=await h.consult({agenda:'둘째 안건'});assert.equal(next.round,1);
 const ids=h.delegations().map(d=>d.args.triad.id);assert.equal(ids.length,2);assert.notEqual(ids[0],ids[1]);
 assert.equal(h.events.filter(e=>e.phase==='decided').length,1);
});

test('opinion instructions carry everything an adviser needs and forbid edits',()=>{
 const instruction=opinionInstruction({agenda:'안건',context:'배경',focus:'보안',previous:'지난 의견',round:2});
 for(const part of ['round 2','안건','배경','보안','지난 의견','read-only','do not create, edit or delete'])assert.ok(instruction.includes(part),part);
 assert.doesNotMatch(opinionInstruction({agenda:'안건'}),/Context from the director|Focus for you|Earlier round/);
});

test('the engine does not use the old TriadFlow: no MCP client, no chat server port, no old modules',()=>{
 for(const file of ['pi-triad.mjs','team-tools.mjs','team.mjs']){
  const source=fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8');
  assert.equal(/47839|47831|modelcontextprotocol|triad-workspace|triad-catalog|triad-start|mcp-server|TriadFlow\//.test(source),false,file+' must not reach the old engine');
 }
 const host=fs.readFileSync(new URL('../src/pi-host.mjs',import.meta.url),'utf8');
 assert.equal(/47839|modelcontextprotocol|triad-workspace/.test(host),false,'pi-host must not reach the old engine');assert.ok(host.includes('createTriad'));
});

// ── 2단계: 협의 전환 명령과 모델 고르기 ─────────────────────────────────────

const flash={provider:'gemini',model:'gemini-3.8-flash',thinkingLevel:'high'};
function tempFile(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-triad-settings-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return triadFile(dir);}
// Pi 세션 파일을 흉내 낸다. 기록은 덧붙이기만 한다.
function sessionLog(entries=[]){return {entries,sessionEntries:()=>entries,appendEntry:(customType,data)=>entries.push({type:'custom',customType,data:structuredClone(data)})};}
// Pi 확장 API 가운데 명령과 도구 목록만 흉내 낸다.
function fakePi(active=['read','delegate_tasks']){const commands=new Map();return {commands,active,registerCommand:(name,options)=>commands.set(name,options),getActiveTools:()=>[...active],setActiveTools:names=>{active.splice(0,active.length,...names);}};}
function commandHarness(t,{providers=catalog(),answers=[],busy=false,capable=true,settingsOptions={}}={}){
 const log=sessionLog([{type:'message'}]),settings=createTriadSettings({file:tempFile(t),...log,...settingsOptions}),pi=fakePi(),notes=[],asked=[];let changes=0,loads=0;
 installTriadCommand(pi,{settings,capable,loadCatalog:async()=>{loads++;return providers;},isBusy:()=>busy,onChange:()=>{changes++;}});
 const ctx={ui:{notify:(text,level)=>notes.push({text,level}),select:async(title,options)=>{asked.push({title,options});const answer=answers.shift();return typeof answer==='function'?answer(options):answer;}}};
 return {settings,pi,notes,asked,log,run:args=>pi.commands.get('triad').handler(args,ctx),last:()=>notes.at(-1),get changes(){return changes;},get loads(){return loads;}};
}

test('the status line uses the four agreed phrases',()=>{
 assert.equal(triadStatusLabel({mode:'on'}),'협의 켜짐');assert.equal(triadStatusLabel({mode:'off'}),'협의 꺼짐');assert.equal(triadStatusLabel({mode:'once'}),'다음 지시만 협의');
 assert.equal(triadStatusLabel({mode:'on',seats:[flash,null]}),'협의 켜짐 · 모델 지정');assert.equal(triadStatusLabel({mode:'off',seats:[flash,null]}),'협의 꺼짐','a chosen model is not mentioned while off');
 assert.equal(triadStatusLabel(),'협의 꺼짐');
 assert.equal(seatLabel(null),SEAT_AUTO);assert.equal(seatLabel(flash,catalog()),'Gemini · gemini-3.8-flash · high');assert.equal(seatLabel({provider:'claude'},catalog()),'Claude · claude-opus-5-5 · medium');
});

test('/triad with no argument switches at once; on, off and once set the state from the next instruction',async t=>{
 const h=commandHarness(t);assert.equal(h.settings.mode,'off');
 await h.run('');assert.equal(h.settings.mode,'on');assert.equal(h.asked.length,0,'no selection step');assert.match(h.last().text,/^협의 켜짐 · 다음 지시부터 두 모델의 의견을 받습니다$/);
 await h.run('');assert.equal(h.settings.mode,'off');assert.match(h.last().text,/^협의 꺼짐 · 다음 지시부터 디렉터 혼자 처리합니다$/);
 await h.run('once');assert.equal(h.settings.mode,'once');assert.match(h.last().text,/^다음 지시만 협의 · 그 뒤에는 꺼집니다$/);
 await h.run('');assert.equal(h.settings.mode,'off','toggling while armed for one instruction turns it off');
 await h.run(' on ');assert.equal(h.settings.mode,'on');await h.run('off');assert.equal(h.settings.mode,'off');
 assert.equal(h.changes,6);
 await h.run('maybe');assert.equal(h.settings.mode,'off');assert.equal(h.last().level,'warning');assert.match(h.last().text,/\/triad on/);
 await h.run('on now');assert.equal(h.settings.mode,'off');assert.equal(h.changes,6);
 const busy=commandHarness(t,{busy:true});await busy.run('on');assert.match(busy.last().text,/지금 진행 중인 지시에는 적용되지 않습니다/);
 const old=commandHarness(t,{capable:false});await old.run('on');assert.equal(old.settings.mode,'off');assert.match(old.last().text,/ADE 서버를 다시 시작/);
 const complete=h.pi.commands.get('triad').getArgumentCompletions;
 assert.deepEqual(complete('o').map(item=>item.value),['on','off','once']);assert.deepEqual(complete('').map(item=>item.value),['on','off','once','models']);assert.equal(complete('models 1'),null);
});

test('/triad models picks seat, model and reasoning level from lists of connected models only',async t=>{
 const providers=catalog({claude:{available:false,reason:'로그인 필요'}});
 const h=commandHarness(t,{providers,answers:[options=>options[1],'Gemini · gemini-3.8-flash','high']});
 await h.run('models');
 assert.deepEqual(h.asked.map(step=>step.title),['의견을 낼 모델 · 바꿀 자리','자리 2 · 모델','자리 2 · gemini-3.8-flash · 추론 수준']);
 assert.deepEqual(h.asked[0].options,['자리 1 · 디렉터가 정함','자리 2 · 디렉터가 정함','두 자리 모두 디렉터가 정함'],'both seats start as chosen by the director');
 assert.equal(h.asked[1].options[0],SEAT_AUTO);assert.ok(h.asked[1].options.includes('GPT · gpt-6-mini'));assert.equal(h.asked[1].options.some(option=>/claude/i.test(option)),false,'unconnected models are not listed');
 assert.deepEqual(h.asked[2].options,['low','medium','high']);
 assert.deepEqual(h.settings.seats,[null,flash]);assert.match(h.last().text,/^자리 2: Gemini · gemini-3.8-flash · high · 다음 의견 수집부터 적용 · 지금은 협의 꺼짐$/);
 // 다시 열면 고른 값이 보인다. 목록을 닫으면 아무것도 바뀌지 않는다.
 const again=commandHarness(t,{providers,answers:[undefined],settingsOptions:{fallback:h.settings.snapshot()}});await again.run('models');
 assert.equal(again.asked[0].options[1],'자리 2 · Gemini · gemini-3.8-flash · high');assert.deepEqual(again.settings.seats,[null,flash]);
 const cancelled=commandHarness(t,{providers,answers:[options=>options[0],'GPT · gpt-6-mini',undefined]});await cancelled.run('models');assert.deepEqual(cancelled.settings.seats,[null,null]);assert.equal(cancelled.notes.length,0);
});

test('/triad models also takes the choice on the command line and can hand a seat back to the director',async t=>{
 const h=commandHarness(t,{providers:catalog({claude:{available:false,reason:'로그인 필요'}})});await h.run('on');
 await h.run('models 1 gemini/gemini-3.8-flash:high');assert.deepEqual(h.settings.seats,[flash,null]);assert.equal(h.asked.length,0);assert.match(h.last().text,/^자리 1: Gemini · gemini-3.8-flash · high · 다음 의견 수집부터 적용$/);
 await h.run('models 2 gpt-6-mini:low');assert.deepEqual(h.settings.seats[1],{provider:'gpt',model:'gpt-6-mini',thinkingLevel:'low'},'a bare model id is enough when it is unique');
 assert.equal(triadStatusLabel(h.settings),'협의 켜짐 · 모델 지정');
 // 추론 수준을 적지 않으면 그것만 목록에서 고른다. 공급자만 적으면 기본 모델이다.
 const partial=commandHarness(t,{answers:['medium']});await partial.run('models 2 gemini');
 assert.deepEqual(partial.asked.map(step=>step.title),['자리 2 · gemini-4-argon · 추론 수준']);assert.deepEqual(partial.settings.seats[1],{provider:'gemini',model:'gemini-4-argon',thinkingLevel:'medium'});
 for(const [input,reason] of [['models 1 claude',/Claude 연결이 확인되지 않았습니다 · 로그인 필요/],['models 1 gemini/gemini-none',/Gemini에 연결된 모델이 아닙니다: gemini-none/],['models 1 nothing',/연결된 모델 목록에 없습니다/],['models 1 gpt/gpt-6-mini:high',/gpt-6-mini의 추론 수준: low, medium/],['models 3 gemini',/형식으로 입력/],['models 1 gemini extra',/형식으로 입력/]]){await h.run(input);assert.match(h.last().text,reason,input);assert.equal(h.last().level,'warning',input);}
 assert.deepEqual(h.settings.seats[0],flash,'a refused choice keeps the previous one');
 await h.run('models 1 auto');assert.deepEqual(h.settings.seats,[null,{provider:'gpt',model:'gpt-6-mini',thinkingLevel:'low'}]);assert.match(h.last().text,/^자리 1: 디렉터가 정함/);
 await h.run('models reset');assert.deepEqual(h.settings.seats,[null,null]);assert.equal(triadStatusLabel(h.settings),'협의 켜짐');
});

test('the model the user chose is used for the next collection, and handing it back restores the director choice',async()=>{
 let preset=[flash,null];const sent=[];
 const triad=createTriad({request:async(name,args)=>{if(name==='team_models')return catalog();sent.push(structuredClone(args));return {tasks:args.tasks.map((task,i)=>({id:'t'+i,provider:task.provider,model:task.model||'default',thinkingLevel:task.thinkingLevel||'medium',status:'completed',output:'o'}))};},getDirector:()=>({provider:'gpt'}),getPreset:()=>preset});
 const consult=args=>triad.tools[0].execute('c',args).then(result=>result.details),asked={agenda:'안건',opinions:[{provider:'claude',thinkingLevel:'low'},{provider:'gpt',model:'gpt-6-mini'}]};
 triad.runStarted({runId:'r1'});await consult(asked);
 assert.deepEqual(sent[0].tasks.map(task=>[task.provider,task.model,task.thinkingLevel]),[['gemini','gemini-3.8-flash','high'],['gpt','gpt-6-mini',undefined]],'seat 1 follows the user, seat 2 the director');
 triad.runSettled({text:'끝'});preset=[null,null];
 triad.runStarted({runId:'r2'});await consult(asked);
 assert.deepEqual(sent[1].tasks.map(task=>[task.provider,task.model,task.thinkingLevel]),[['claude',undefined,'low'],['gpt','gpt-6-mini',undefined]]);
});

test('settings survive resume and restart: launch choice, session record, previous session, file, then off',t=>{
 const file=tempFile(t);
 assert.deepEqual(createTriadSettings({file}).snapshot(),{mode:'off',seats:[null,null]});assert.equal(createTriadSettings({file}).source,'default');
 // 대화가 있는 세션에서 바꾸면 파일과 세션 기록에 함께 남는다.
 const first=sessionLog([{type:'message'}]),a=createTriadSettings({file,...first});a.setMode('on');a.setSeat(0,flash);
 assert.deepEqual(readTriadFile(file),{mode:'on',seats:[flash,null]});assert.deepEqual(first.entries.filter(e=>e.customType===TRIAD_ENTRY).at(-1).data,{mode:'on',seats:[flash,null]});
 // Pi를 다시 열어 새 세션을 시작하면 파일의 값으로 시작한다.
 const restarted=createTriadSettings({file,...sessionLog()});assert.equal(restarted.source,'file');assert.deepEqual(restarted.snapshot(),{mode:'on',seats:[flash,null]});
 // 그 뒤 다른 곳에서 껐더라도, 이어 여는 세션은 자기 기록을 따른다.
 createTriadSettings({file,...sessionLog([{type:'message'}])}).setMode('off');assert.equal(readTriadFile(file).mode,'off');
 const resumed=createTriadSettings({file,...first});assert.equal(resumed.source,'session');assert.deepEqual(resumed.snapshot(),{mode:'on',seats:[flash,null]});
 // 이번에 Pi를 열며 정한 상태가 가장 앞선다. 고른 모델은 그대로 둔다.
 const launched=createTriadSettings({file,initial:'once',...first});assert.equal(launched.source,'launch');assert.deepEqual(launched.snapshot(),{mode:'once',seats:[flash,null]});
 // 같은 Pi 창에서 새 대화를 열면 앞 대화의 값을 잇는다.
 const next=createTriadSettings({file,fallback:{mode:'on',seats:[null,flash]},...sessionLog()});assert.equal(next.source,'previous');assert.deepEqual(next.snapshot(),{mode:'on',seats:[null,flash]});
 assert.throws(()=>a.setMode('sometimes'),RangeError);assert.throws(()=>a.setSeat(2,flash),RangeError);assert.throws(()=>a.setSeat(0,{provider:'other'}),RangeError);
 fs.writeFileSync(file,'{broken');assert.equal(readTriadFile(file),null);assert.equal(createTriadSettings({file}).mode,'off','a damaged file falls back to off');
});

test('session records are written only when needed',t=>{
 const empty=sessionLog(),fresh=createTriadSettings({file:tempFile(t),...empty});
 assert.equal(fresh.remember(),false);assert.equal(empty.entries.length,0,'a default session gets no record');
 fresh.setMode('on');assert.equal(empty.entries.length,0,'no record before the conversation starts, so no empty session file appears');
 assert.equal(fresh.remember(),true);assert.equal(empty.entries.length,1);assert.equal(fresh.remember(),false);assert.equal(empty.entries.length,1,'the same value is recorded once');
 fresh.setMode('off');assert.equal(empty.entries.length,2);assert.equal(empty.entries.at(-1).data.mode,'off');
});

test('a run keeps the state it started with, the tools follow it, and "once" switches off after that run',t=>{
 const settings=createTriadSettings({file:tempFile(t),...sessionLog([{type:'message'}])}),pi=fakePi(['read','delegate_tasks']),status=[];
 const triad=createTriad({request:async()=>catalog(),isEnabled:()=>settings.mode!=='off',idleLabel:()=>triadStatusLabel(settings),setStatus:text=>status.push(text)}),run=bindTriadSession({pi,triad,settings});
 run.sessionStarted();assert.deepEqual(pi.active,['read','delegate_tasks']);assert.equal(status.at(-1),'협의 꺼짐');
 // 꺼진 상태로 시작한 지시는 도중에 켜도 협의하지 않는다.
 run.runStarted({runId:'r1'});assert.equal(triad.active,false);settings.setMode('on');assert.equal(triad.active,false);assert.deepEqual(pi.active,['read','delegate_tasks']);run.runSettled({text:'끝'});assert.equal(status.at(-1),'협의 켜짐');
 run.runStarted({runId:'r2'});assert.equal(triad.active,true);assert.deepEqual(pi.active,['read','delegate_tasks','consult_models','conclude_consultation']);
 // 켜진 상태로 시작한 지시는 도중에 꺼도 끝까지 협의한다.
 settings.setMode('off');assert.equal(triad.active,true);run.runSettled({text:'끝'});
 run.runStarted({runId:'r3'});assert.equal(triad.active,false);assert.deepEqual(pi.active,['read','delegate_tasks']);run.runSettled({text:'끝'});
 settings.setMode('once');run.runStarted({runId:'r4'});assert.equal(triad.active,true);assert.equal(settings.mode,'once');run.runSettled({text:'끝'});
 assert.equal(settings.mode,'off');assert.equal(status.at(-1),'협의 꺼짐');
 run.runStarted({runId:'r5'});assert.equal(triad.active,false);run.runSettled({text:'끝'});
 // "다음 지시만" 도중에 사용자가 켜 두면 그 값을 둔다.
 settings.setMode('once');run.runStarted({runId:'r6'});settings.setMode('on');run.runSettled({text:'끝'});assert.equal(settings.mode,'on');
});
