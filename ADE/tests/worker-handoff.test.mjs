import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {handoffMessage,createWorkerHandoff,namesAdeTool,runSubscriptionStages} from '../src/worker-handoff.mjs';
import {handoffMessage as reexported,createAgyFirst} from '../src/agy-worker.mjs';
import {createClaudeCliFirst} from '../src/claude-worker.mjs';
import {tryAgy3pFirst,agy3pModelId,isAgy3pModel,recordAgyUsage} from '../src/agy-cli.mjs';

function tempDir(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-handoff-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
const count=(text,pattern)=>(text.match(pattern)??[]).length;

test('the hand-off instruction takes several stopped attempts in order, and the single-attempt form still works',()=>{
 assert.equal(reexported,handoffMessage,'agy-worker.mjs hands out the same function');
 assert.equal(handoffMessage('지시'),'지시');
 assert.equal(handoffMessage('지시',{attempts:[{result:{status:'exhausted',message:'한도'},toolSteps:0}]}),'지시','attempts that did nothing add no note');
 const single=handoffMessage('지시',{attempt:{result:{status:'timeout',message:'늦음'},toolSteps:2}});
 assert.equal(handoffMessage('지시',{attempts:[{result:{status:'timeout',message:'늦음'},toolSteps:2}]}),single);
 const both=handoffMessage('지시',{missed:[{instruction:'앞 지시',answer:'앞 답'}],attempts:[{result:{status:'timeout',message:'AGY가 늦음'},toolSteps:2},{result:{status:'denied',message:'거절',text:'여기까지 했습니다.'},toolSteps:0}],attempt:{result:{status:'failed',message:'CLI가 멈춤'},toolSteps:1}});
 assert.equal(count(both,/An earlier attempt at the instruction below/g),3);
 assert.ok(both.indexOf('앞 지시')<both.indexOf('AGY가 늦음')&&both.indexOf('AGY가 늦음')<both.indexOf('여기까지 했습니다.')&&both.indexOf('여기까지 했습니다.')<both.indexOf('CLI가 멈춤'),'earlier runs first, then the attempts in the order they happened');
 assert.ok(both.endsWith('Instruction:\n지시'));assert.equal(count(both,/Instruction:\n/g),1);
});

test('three runs pass from AGY to Claude CLI to the Pi session, and each receiver is told only what it could not see, until it finishes a run',()=>{
 const handoff=createWorkerHandoff();
 handoff.begin();handoff.answered('agy','첫 지시','AGY의 답');
 // Claude CLI는 AGY가 답한 실행을 모른다.
 handoff.begin();
 const forCli=handoff.messageFor('claudeCli','둘째 지시');
 assert.match(forCli,/Its instruction was:\n첫 지시\n\nIts final answer was:\nAGY의 답/);assert.ok(forCli.endsWith('Instruction:\n둘째 지시'));
 // 실패한 실행은 전한 것으로 치지 않는다.
 assert.deepEqual(handoff.missedFor('claudeCli').map(turn=>turn.instruction),['첫 지시']);
 handoff.answered('claudeCli','둘째 지시','CLI의 답');handoff.delivered('claudeCli');
 assert.deepEqual(handoff.missedFor('claudeCli'),[],'what Claude CLI was told, and its own answer, are not repeated to it');
 // Pi 세션은 둘 다 모른다. 지시를 받고도 실행을 마치지 못하면 다음에 다시 붙는다.
 handoff.begin();
 assert.equal(handoff.messageFor('claudeCli','셋째 지시'),'셋째 지시');
 const forPi=handoff.messageFor('pi','셋째 지시');
 assert.deepEqual(handoff.missedFor('pi').map(turn=>[turn.seq,turn.stage,turn.instruction,turn.answer]),[[1,'agy','첫 지시','AGY의 답'],[2,'claudeCli','둘째 지시','CLI의 답']]);
 assert.ok(forPi.indexOf('AGY의 답')<forPi.indexOf('CLI의 답'));assert.ok(forPi.endsWith('Instruction:\n셋째 지시'));
 assert.equal(handoff.piTookOver,false);
 handoff.begin();assert.match(handoff.messageFor('pi','셋째 지시 다시'),/첫 지시[\s\S]+둘째 지시/);
 handoff.delivered('pi');assert.equal(handoff.piTookOver,true);
 handoff.begin();assert.equal(handoff.messageFor('pi','넷째 지시'),'넷째 지시');
 // 그 뒤에 구독 단계가 답한 실행만 다시 전한다.
 handoff.answered('agy','다섯째 지시','AGY의 둘째 답');
 assert.deepEqual(handoff.missedFor('pi').map(turn=>turn.instruction),['다섯째 지시']);assert.deepEqual(handoff.missedFor('claudeCli').map(turn=>turn.instruction),['다섯째 지시']);
});

test('a receiver is told at most the last three runs it missed, and enough is kept for both receivers',()=>{
 const handoff=createWorkerHandoff();
 for(let n=1;n<=5;n++)handoff.answered('agy',`지시 ${n}`,`답 ${n}`);
 assert.deepEqual(handoff.missedFor('pi').map(turn=>turn.instruction),['지시 3','지시 4','지시 5']);
 assert.deepEqual(handoff.missedFor('claudeCli').map(turn=>turn.instruction),['지시 3','지시 4','지시 5']);
 const told=handoff.messageFor('pi','다음');assert.equal(count(told,/An earlier run on this worker/g),3);assert.doesNotMatch(told,/지시 2/);
 // Claude CLI가 받은 뒤에 답한 것까지 Pi 세션에는 남아 있다(여섯 개까지 둔다).
 handoff.delivered('claudeCli');
 for(let n=6;n<=8;n++)handoff.answered('claudeCli',`지시 ${n}`,`답 ${n}`);
 assert.deepEqual(handoff.missedFor('claudeCli'),[]);
 assert.deepEqual(handoff.missedFor('pi').map(turn=>turn.instruction),['지시 6','지시 7','지시 8']);
 const two=createWorkerHandoff({limit:2});for(let n=1;n<=4;n++)two.answered('agy',`지시 ${n}`,`답 ${n}`);
 assert.deepEqual(two.missedFor('pi').map(turn=>turn.instruction),['지시 3','지시 4']);
});

test('attempts stopped in this run reach the later stages in order, and a new run starts without them but keeps what lasts',()=>{
 const handoff=createWorkerHandoff();
 handoff.begin();handoff.answered('agy','앞 지시','앞 답');
 handoff.begin();
 handoff.stopped('agy',{status:'timeout',message:'AGY가 늦음'},{toolSteps:2,label:'AGY 응답 지연 · Claude CLI로 넘김'});
 const forCli=handoff.messageFor('claudeCli','지시');
 assert.equal(count(forCli,/An earlier attempt/g),1);assert.match(forCli,/stopped before it was finished \(AGY가 늦음\)/);
 handoff.stopped('claudeCli',{status:'exhausted',message:'CLI 한도'},{toolSteps:1,label:'Claude CLI 한도 소진 · 기존 연결 사용'});
 assert.equal(count(handoff.messageFor('claudeCli','지시'),/An earlier attempt/g),1,'Claude CLI is not told about its own attempt');
 const forPi=handoff.messageFor('pi','지시');
 assert.equal(count(forPi,/An earlier attempt/g),2);assert.ok(forPi.indexOf('AGY가 늦음')<forPi.indexOf('CLI 한도'));assert.match(forPi,/Its instruction was:\n앞 지시/);
 assert.deepEqual(handoff.trail,['AGY 응답 지연 · Claude CLI로 넘김','Claude CLI 한도 소진 · 기존 연결 사용']);
 assert.deepEqual([handoff.last.stage,handoff.last.result.status],['claudeCli','exhausted']);
 assert.equal(handoff.routeLabel('Claude 연결'),'AGY 응답 지연 · Claude CLI로 넘김 → Claude CLI 한도 소진 · 기존 연결 사용 → Claude 연결');
 handoff.delivered('pi');
 // 새 실행: 멈춘 시도, 사유, 넘긴 단계는 비고, 답한 실행들, 전한 자리, Pi 세션이 이어받았다는 것은 남는다.
 handoff.begin();
 assert.deepEqual(handoff.trail,[]);assert.equal(handoff.last,undefined);assert.equal(handoff.routeLabel('Claude 연결'),'Claude 연결');assert.equal(handoff.routeLabel(),'');
 assert.equal(handoff.piTookOver,true);
 // 그 뒤 구독 단계가 새 지시에 답하면 최신 대화 주체가 구독으로 돌아오므로 piTookOver는 풀리고, seen.pi는 유지되어 새 지시만 Pi에 남는다.
 handoff.answered('agy','새 지시','새 답');
 handoff.begin();
 assert.equal(handoff.piTookOver,false);
 const next=handoff.messageFor('pi','다음 지시');
 assert.equal(count(next,/An earlier attempt/g),0);assert.match(next,/Its instruction was:\n새 지시/);assert.doesNotMatch(next,/앞 지시/);
});

test('the route the Pi session reports is appended after the reasons of this run, once per route, and never over a blocked run',()=>{
 const handoff=createWorkerHandoff(),routes=[],report=data=>routes.push(data);
 handoff.begin();
 handoff.servedBy('Copilot 경유',report);assert.deepEqual(routes,[],'nothing was handed on in this run');
 handoff.stopped('agy',{status:'five_hour_low',remaining:0.04},{label:'AGY 5시간 잔여 4% · Claude CLI로 넘김'});
 handoff.stopped('claudeCli',{status:'failed',message:'boom'},{label:'Claude CLI 오류 · 기존 연결 사용'});
 handoff.servedBy(undefined,report);
 handoff.servedBy('Copilot 경유',report);handoff.servedBy('Copilot 경유',report);handoff.servedBy('Copilot 응답 지연 · 이 요청만 기존 연결 사용',report);handoff.servedBy('Copilot 경유',report);
 assert.deepEqual(routes,[
  {via:'connection',label:'AGY 5시간 잔여 4% · Claude CLI로 넘김 → Claude CLI 오류 · 기존 연결 사용 → Copilot 경유'},
  {via:'connection',label:'AGY 5시간 잔여 4% · Claude CLI로 넘김 → Claude CLI 오류 · 기존 연결 사용 → Copilot 응답 지연 · 이 요청만 기존 연결 사용'},
  {via:'connection',label:'AGY 5시간 잔여 4% · Claude CLI로 넘김 → Claude CLI 오류 · 기존 연결 사용 → Copilot 경유'},
 ]);
 // 뒤 단계가 답해 끝난 실행: 넘김이 끝났으므로 경로를 잇지 않는다. 앞 단계의 사유는 답한 길에 남는다.
 const answered=createWorkerHandoff(),late=[];
 answered.begin();answered.stopped('agy',{status:'timeout'},{label:'AGY 응답 지연 · Claude CLI로 넘김'});answered.answered('claudeCli','지시','답');
 assert.equal(answered.last,undefined);answered.servedBy('Copilot 경유',data=>late.push(data));assert.deepEqual(late,[]);
 assert.equal(answered.routeLabel('Claude CLI 구독 · claude-opus-5-5'),'AGY 응답 지연 · Claude CLI로 넘김 → Claude CLI 구독 · claude-opus-5-5');
 // 막은 실행: 넘긴 것이 없으므로 뒤늦게 온 경로가 "막았다"는 표시를 덮어쓰지 못하고, Pi 세션이 이어받은 것으로 치지도 않는다.
 const blocked=createWorkerHandoff(),after=[];
 blocked.begin();blocked.stopped('claudeCli',{status:'exhausted'},{label:'Claude CLI 한도 소진 · 기존 연결 사용'});blocked.blocked();
 assert.equal(blocked.last,undefined);blocked.servedBy('Claude 연결',data=>after.push(data));assert.deepEqual(after,[]);assert.equal(blocked.piTookOver,false);
});

test('an instruction that names a tool only ADE has is recognised',()=>{
 for(const text of ['결과는 preview로 보여 주세요','Use the Preview tool at the end','mcp_tool로 서버를 부르세요','image_info로 메타데이터를 읽고','image_region(0,0,512,512)','동료에게 send_message로 알리세요','call mcp__ade__browser to open the page','MCP__ADE__terminal'])assert.equal(namesAdeTool(text),true,text);
 for(const text of ['파일을 고치고 테스트를 돌리세요','previews of the change','the previewer window','mcp tool list','image info and region','send a message to the user','my_preview_helper()','',undefined,null])assert.equal(namesAdeTool(text),false,String(text));
});

test('subscription stages run in order: AGY alone for other providers, Claude CLI then AGY(3p) with the original instruction for Anthropic',async()=>{
 const stage=(name,result,calls)=>({run:async input=>{calls.push([name,input]);return result;}});
 const run={runId:'r1',taskId:'t1',continuation:false,message:'원래 지시'};
 let calls=[];
 assert.deepEqual(await runSubscriptionStages({anthropic:false,agy:stage('agy',{message:'Pi에 보낼 지시'},calls),claudeCli:stage('cli',{completion:{type:'run_finished',data:{}}},calls)},run),{message:'Pi에 보낼 지시'});
 assert.deepEqual(calls.map(([name])=>name),['agy'],'a Gemini worker never reaches the Claude CLI stage');
 calls=[];const done={completion:{type:'run_finished',data:{text:'CLI 답'}}};
 assert.equal(await runSubscriptionStages({anthropic:true,agy:stage('agy',{message:'x'},calls),claudeCli:stage('cli',done,calls)},run),done);
 assert.deepEqual(calls.map(([name])=>name),['cli'],'an answer from Claude CLI ends the run');
 calls=[];const cancelled={completion:{type:'cancelled',data:{}}};
 assert.equal(await runSubscriptionStages({anthropic:true,agy:stage('agy',{message:'x'},calls),claudeCli:stage('cli',cancelled,calls)},run),cancelled);
 assert.equal(calls.length,1,'a cancelled Claude CLI run is not handed on');
 calls=[];const fromAgy={message:'Pi에 보낼 지시'};
 assert.equal(await runSubscriptionStages({anthropic:true,agy:stage('agy',fromAgy,calls),claudeCli:stage('cli',{message:'앞 단계의 것이 붙은 지시\n\nInstruction:\n원래 지시'},calls)},run),fromAgy);
 assert.deepEqual(calls.map(([name,input])=>[name,input]),[['cli',run],['agy',run]],'AGY gets the original run, not the instruction Claude CLI wrapped');
});

// 진짜 단계 둘(Claude CLI 1차 → AGY 3p 2차, 3p 판정은 tryAgy3pFirst 그대로)을 한 기억에 물린다. AGY와 Claude CLI의 실행만 가짜다. /usage는 신선한 3p 실측을 미리 적어 두어 재지 않는다.
const tool=(index,state,name)=>({step_index:index,state,step_type:'tool',tool_name:name,tool_info:{name,parameters:{Path:'C:\\p\\a.txt'}}});
function anthropicWorker(t,{model='claude-opus-5-5',thinking='xhigh',readOnly=false,agyTurns=[],cliTurns=[]}={}){
 const runtimeDir=tempDir(t),events=[],agyRuns=[],cliRuns=[],refreshes=[],probes=[];
 recordAgyUsage(runtimeDir,{groups:{'3p':{weekly:{remaining:0.9,resetAt:null},fiveHour:{remaining:0.8,resetAt:null}}}},{now:Date.now(),reserveRatio:0.05});
 const handoff=createWorkerHandoff(),emit=(type,data)=>events.push({type,...data});
 const agy3pEligible=isAgy3pModel(model);
 const canHandOffToAgy=({taskId,continuation,message})=>Boolean(agy3pModelId({provider:'anthropic',model,thinking,taskId,cwd:'C:\\p',readOnly,continuation}))&&!namesAdeTool(message);
 const agy=createAgyFirst({enabled:true,exe:()=>'agy.exe',runtimeDir,provider:'anthropic',model,thinking,cwd:'C:\\p',readOnly,connectionLabel:'Claude 연결',emit,reserveRatio:0.05,handoff,nextStage:'pi',skip:namesAdeTool,forceRefresh:true,usageGroup:'3p',
  tryFirst:input=>tryAgy3pFirst({...input,probe:async()=>{probes.push(1);return {ok:false,reason:'failed',message:'검사에서는 재지 않는다'};}}),
  runTurn:async input=>{agyRuns.push(input);const next=agyTurns.shift()??{status:'ok',text:'AGY의 답'};return typeof next==='function'?next(input):next;},
  refreshUsage:input=>{refreshes.push(input);}});
 const claudeCli=createClaudeCliFirst({enabled:true,exe:()=>'claude.exe',runtimeDir,provider:'anthropic',worker:{id:'w1',model,thinkingLevel:thinking,readOnly},project:{id:'p1',path:runtimeDir},tools:[],getPromptText:()=>'prompt',connectionLabel:'Claude 연결',emit,reserveRatio:0.05,handoff,nextStage:agy3pEligible?'agy':'pi',...(agy3pEligible?{canHandOffToNext:canHandOffToAgy}:{}),
  runImpl:async input=>{cliRuns.push(input);const next=cliTurns.shift()??{text:'CLI의 답',sessionId:'11111111-1111-1111-1111-111111111111'};return typeof next==='function'?next(input):next;}});
 // worker.mjs의 실행 하나와 같은 순서다.
 const run=input=>{handoff.begin();return runSubscriptionStages({anthropic:true,agy,claudeCli},input);};
 return {runtimeDir,handoff,events,agyRuns,cliRuns,refreshes,probes,run,routes:()=>events.filter(event=>event.type==='route').map(event=>[event.via,event.label])};
}

test('a new Anthropic task goes to Claude CLI 1st, then AGY 3p 2nd (xhigh mapped to high), then the Pi session, each told what the stage before left',async t=>{
 const w=anthropicWorker(t,{
  cliTurns:[
   input=>{input.onEvent({type:'tool_start',name:'Edit',args:{file_path:'a.txt'}});throw new Error('unexpected CLI crash');},
   ()=>{throw new Error('second CLI failure');},
   {text:'CLI 후속 답',sessionId:'11111111-1111-1111-1111-111111111111'},
  ],
  agyTurns:[
   input=>{input.onStep(tool(1,'ACTIVE','write_file'));input.onStep(tool(1,'DONE','write_file'));return {status:'timeout',message:'1200초 안에 답하지 않았습니다.'};},
   {status:'ok',text:'AGY의 답'},
  ],
 });
 const outcome=await w.run({runId:'r1',taskId:'t1',message:'파일을 고쳐 주세요'});
 assert.equal(w.cliRuns.length,1);assert.equal(w.cliRuns[0].message,'파일을 고쳐 주세요');
 assert.equal(w.agyRuns.length,1);assert.equal(w.agyRuns[0].model,'claude-opus-5-5-high');assert.equal(w.agyRuns[0].cwd,'C:\\p');
 assert.match(w.agyRuns[0].prompt,/stopped before it was finished \(unexpected CLI crash\)/);assert.ok(w.agyRuns[0].prompt.endsWith('Instruction:\n파일을 고쳐 주세요'));
 assert.equal(count(w.agyRuns[0].prompt,/Instruction:\n/g),1,'the instruction is wrapped once');
 assert.equal(outcome.completion,undefined);
 assert.equal(count(outcome.message,/An earlier attempt/g),2);assert.ok(outcome.message.indexOf('unexpected CLI crash')<outcome.message.indexOf('1200초'));
 assert.equal(count(outcome.message,/Instruction:\n/g),1);assert.ok(outcome.message.endsWith('Instruction:\n파일을 고쳐 주세요'));
 assert.deepEqual(w.routes(),[['agy','Claude CLI 오류 · AGY(3p)로 넘김'],['connection','Claude CLI 오류 · AGY(3p)로 넘김 → AGY 응답 지연 · 기존 연결 사용 → Claude 연결']]);
 assert.deepEqual(w.refreshes,[{exe:'agy.exe',runtimeDir:w.runtimeDir,reserveRatio:0.05,force:true,group:'3p'}],'usage is measured again after AGY really ran, whatever the result');assert.equal(w.probes.length,0);
 // worker.mjs는 Pi 세션이 알려 온 경로를 같은 기억으로 잇고, Pi 세션이 실행을 마치면 그렇게 적는다.
 const served=[];w.handoff.servedBy('Copilot 경유',data=>served.push(data.label));
 assert.deepEqual(served,['Claude CLI 오류 · AGY(3p)로 넘김 → AGY 응답 지연 · 기존 연결 사용 → Copilot 경유']);
 w.handoff.delivered('pi');assert.equal(w.handoff.piTookOver,true);
 // Pi가 직전 실행을 이어받은 직후의 continuation은 Pi 세션에 그대로 둔다.
 const piFollowUp=await w.run({runId:'r2a',taskId:'t1',continuation:true,message:'Pi 이어서'});
 assert.equal(piFollowUp.completion,undefined);assert.equal(piFollowUp.message,'Pi 이어서');assert.equal(w.agyRuns.length,1);assert.equal(w.cliRuns.length,1);
 // 새 위임(r2)을 Claude CLI가 실패하고 AGY 3p가 처리하면 piTookOver가 풀려, 그 직후 continuation(r3)은 Pi로 새지 않고 Claude CLI에 고정되며 AGY 답을 전달받는다.
 const r2=await w.run({runId:'r2',taskId:'t2',message:'다른 일'});
 assert.equal(r2.completion.data.text,'AGY의 답');
 assert.equal(w.agyRuns.length,2);assert.equal(w.cliRuns.length,2);
 assert.equal(w.handoff.piTookOver,false);
 const followUp=await w.run({runId:'r3',taskId:'t2',continuation:true,message:'이어서'});
 assert.equal(w.agyRuns.length,2);assert.equal(w.cliRuns.length,3);
 assert.equal(followUp.completion.data.text,'CLI 후속 답');
 assert.match(w.cliRuns[2].message,/Its instruction was:\n다른 일\n\nIts final answer was:\nAGY의 답/);assert.ok(w.cliRuns[2].message.endsWith('Instruction:\n이어서'));
});

test('when Claude CLI fails on a new Opus task, AGY 3p takes over (including readOnly and xhigh->high) and later Claude CLI continuations see what AGY answered',async t=>{
 const w=anthropicWorker(t,{
  model:'claude-opus-5-5',thinking:'xhigh',readOnly:true,
  cliTurns:[()=>{throw new Error('unexpected CLI crash');},{text:'CLI 후속 답',sessionId:'11111111-1111-1111-1111-111111111111'}],
 });
 const first=await w.run({runId:'r1',taskId:'t1',message:'설계 검토해 줘'});
 assert.equal(first.completion.data.text,'AGY의 답');
 assert.equal(w.cliRuns.length,1);assert.equal(w.agyRuns.length,1);assert.equal(w.agyRuns[0].model,'claude-opus-5-5-high');assert.equal(w.agyRuns[0].readOnly,true);
 assert.deepEqual(w.routes(),[['agy','Claude CLI 오류 · AGY(3p)로 넘김'],['agy','Claude CLI 오류 · AGY(3p)로 넘김 → AGY 구독 · claude-opus-5-5-high']]);
 // 이어지는 대화(continuation)는 Claude CLI로 가며, AGY가 답한 직전 턴을 넘겨받는다.
 const followUp=await w.run({runId:'r2',taskId:'t1',continuation:true,message:'표를 더해 주세요'});
 assert.equal(w.agyRuns.length,1,'the follow-up did not go to AGY');assert.equal(w.cliRuns.length,2);
 assert.match(w.cliRuns[1].message,/Its instruction was:\n설계 검토해 줘\n\nIts final answer was:\nAGY의 답/);assert.ok(w.cliRuns[1].message.endsWith('Instruction:\n표를 더해 주세요'));
 assert.equal(followUp.completion.data.text,'CLI 후속 답');
 // 한 번 전한 것은 Claude CLI에 다시 붙이지 않는다.
 await w.run({runId:'r3',taskId:'t1',continuation:true,message:'한 번 더'});
 assert.equal(w.cliRuns[2].message,'한 번 더');assert.equal(w.agyRuns.length,1);
});

test('an instruction that names an ADE tool or is a continuation skips AGY 3p when Claude CLI fails and goes straight to Pi',async t=>{
 const w=anthropicWorker(t,{cliTurns:[()=>{throw new Error('unexpected CLI crash');},()=>{throw new Error('second CLI crash');}]});
 const withTool=await w.run({runId:'r1',taskId:'t1',message:'고친 뒤 preview로 보여 주세요'});
 assert.equal(withTool.completion,undefined);assert.equal(w.cliRuns.length,1);assert.equal(w.agyRuns.length,0);
 assert.deepEqual(w.routes(),[['connection','Claude CLI 오류 · 기존 연결 사용 → Claude 연결']]);assert.deepEqual(w.refreshes,[]);
 const cont=await w.run({runId:'r2',taskId:'t1',continuation:true,message:'이어서 고쳐 주세요'});
 assert.equal(cont.completion,undefined);assert.equal(w.cliRuns.length,2);assert.equal(w.agyRuns.length,0);
 assert.equal(w.routes().at(-1)[1],'Claude CLI 오류 · 기존 연결 사용 → Claude 연결');
});

test('Opus and Sonnet 5.6 answer from Claude CLI first and, when it fails, go straight to the Pi session without an AGY stage',async t=>{
 for(const [model,thinking] of [['claude-sonnet-5-6','medium'],['claude-opus-5-6','high'],['claude-opus-5-6','xhigh']]){
  const w=anthropicWorker(t,{model,thinking,cliTurns:[{text:'CLI의 답',sessionId:'11111111-1111-1111-1111-111111111111'},()=>{throw new Error('Hit your usage limit (429)');}]});
  assert.equal((await w.run({runId:'r1',taskId:'t1',message:'작업'})).completion.data.text,'CLI의 답');
  assert.deepEqual(w.routes(),[['claude-cli',`Claude CLI 구독 · ${model}`]]);
  const handedOff=await w.run({runId:'r2',taskId:'t2',message:'다음 작업'});
  assert.equal(handedOff.completion,undefined,'paid API fallback is allowed');assert.ok(handedOff.message.endsWith('다음 작업'));
  assert.equal(w.cliRuns.length,2);assert.equal(w.agyRuns.length,0);assert.equal(w.probes.length,0);assert.deepEqual(w.refreshes,[]);
  const [via,label]=w.routes().at(-1);assert.equal(via,'connection');assert.match(label,/^Claude CLI 한도 소진 · 기존 연결 사용 · .+에 다시 확인 → Claude 연결$/);
 }
});

test('Fable at xhigh never goes to AGY 3p and blocks paid API, while Opus/Sonnet 5.5 use Claude CLI first and fall back to AGY 3p on failure',async t=>{
 const w=anthropicWorker(t,{model:'claude-fable-5-2',thinking:'xhigh',cliTurns:[()=>{throw new Error('Hit your usage limit (429)');}]});
 const outcome=await w.run({runId:'r1',taskId:'t1',message:'고난도 설계 검토'});
 assert.equal(w.agyRuns.length,0);assert.equal(w.probes.length,0);assert.equal(w.cliRuns.length,1);assert.equal(w.cliRuns[0].message,'고난도 설계 검토');
 assert.equal(outcome.completion.type,'run_failed');assert.match(outcome.completion.data.error,/Claude CLI 한도 소진 · 유료 API 폴백 차단/);
 assert.deepEqual(w.routes().map(([via])=>via),['blocked']);
 const served=[];w.handoff.servedBy('Claude 연결',data=>served.push(data));assert.deepEqual(served,[]);assert.equal(w.handoff.piTookOver,false);
 // max와 구버전 모델(sonnet-4-6)은 CLI 실패 시에도 AGY 3p로 가지 않고 Pi로 넘어간다.
 for(const options of [{thinking:'max'},{model:'claude-sonnet-4-6'}]){
  const other=anthropicWorker(t,{...options,cliTurns:[()=>{throw new Error('CLI crash');}]});
  const res=await other.run({runId:'r1',taskId:'t1',message:'작업'});
  assert.equal(res.completion,undefined,JSON.stringify(options));
  assert.equal(other.cliRuns.length,1,JSON.stringify(options));assert.equal(other.agyRuns.length,0,JSON.stringify(options));
 }
 // 정상 상태의 Opus·Sonnet 5.5는 Claude CLI가 1차로 답하고, CLI 실패 시 Sonnet 5.5도 AGY 3p로 넘어간다.
 const opusPrimary=anthropicWorker(t,{model:'claude-opus-5-5',thinking:'xhigh'});
 assert.equal((await opusPrimary.run({runId:'r1',taskId:'t1',message:'주 경로 작업'})).completion.data.text,'CLI의 답');
 assert.deepEqual(opusPrimary.routes(),[['claude-cli','Claude CLI 구독 · claude-opus-5-5']]);
 assert.equal(opusPrimary.agyRuns.length,0);
 const sonnet=anthropicWorker(t,{model:'claude-sonnet-5-5',thinking:'low',cliTurns:[()=>{throw new Error('CLI crash');}]});
 const sonnetFallback=await sonnet.run({runId:'r1',taskId:'t1',message:'작업'});
 assert.equal(sonnetFallback.completion.data.text,'AGY의 답');assert.equal(sonnet.cliRuns.length,1);assert.equal(sonnet.agyRuns[0].model,'claude-sonnet-5-5-low');
});
