import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {agyModelId,agyPaidFallbackBlocked,agyFallbackBlockedLabel,agyFallbackBlockedError,agyQuotaGroup,agyEnvironment,clearStaleAgyAuthState,agyExecutable,readAgyResult,runAgyTurn,tryAgyFirst,agyBlockedUntil,agyFallbackLabel,AGY_RETRY_MS,AGY_RECHECK_MS,AGY_USAGE_TTL_MS,parseAgyUsage,probeAgyUsage,recordAgyUsage,readAgyWeeklyQuota,agyWeeklyReserveBlock,agyFiveHourExhaustedBlock,refreshAgyUsageInBackground,agy3pModelId,agy3pReviewModelId,isAgy3pModel,tryAgy3pFirst,tryAgy3pReview,agy3pUsageGate,ensureAgyUsage,agyFailureHead,AGY_3P_FIVE_HOUR_FLOOR,AGY_USAGE_WAIT_MS} from '../src/agy-cli.mjs';
import {withSyncFileLock} from '../src/file-lock.mjs';
import {buildAgyUsageReceipt,readAgyUsageToFile,EXIT_OK,EXIT_ERROR,EXIT_NEEDS_LOGIN,EXIT_MISSING} from '../../cli-usage/read-agy.mjs';

function tempDir(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-agy-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
const resultLine=result=>JSON.stringify({event:'result',result})+'\n';
const usage={input_tokens:12471,output_tokens:31,thinking_tokens:29,cache_read_tokens:0,total_tokens:12502};
// 아래 출력은 AGY 1.5.20이 실제로 낸 것에서 옮겼다(2026-12-01).
const INIT='{"event":"init","conversation_id":"c1","init":{"model":"gemini-4-hydrogen-low","cwd":"C:\\\\tmp","tools":["view_file"],"permission_mode":"request-review"}}\n';
const ANSWERED=INIT+'{"event":"step_update","step_update":{"conversation_id":"c1","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"결론: 문제 없음"}}\n'+resultLine({conversation_id:'c1',status:'SUCCESS',response:'결론: 문제 없음\n',duration_seconds:2.6375082,num_turns:1,usage});
const UNKNOWN_MODEL=resultLine({conversation_id:'',status:'ERROR',response:'',error:'invalid model selection (--model "gemini-4-carbon-xhigh" --effort ""): model gemini-4-carbon-xhigh is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Neon (High)',duration_seconds:0,num_turns:0,finished_reason:'error'});
const DENIED=resultLine({conversation_id:'c2',status:'SUCCESS',response:'',duration_seconds:3.1,num_turns:1,usage,denied_actions:[{action:'read_file',display_name:'ReadFile'}]});
// 구독 로그인 세션의 로그에 남은 한도 소진 글. 비대화 모드의 결과에 실리는 모양은 실제 소진으로 확인하지 못했다.
const EXHAUSTED_TEXT='generating and executing: transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).';

// stdin이 닫히면 정해 둔 출력을 내고 끝나는 가짜 AGY. hang이면 끝나지 않는다.
function fakeAgy({stdout='',stderr='',code=0,hang=false}={}){
 const calls=[],kills=[],children=[];
 const spawnImpl=(exe,args,options)=>{
  if(exe==='taskkill.exe'){kills.push(args);return new EventEmitter();}
  const child=Object.assign(new EventEmitter(),{pid:4242,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:()=>{kills.push('kill');}});
  const call={exe,args,options,input:'',cwdEntries:fs.readdirSync(options.cwd)};calls.push(call);children.push(child);
  child.stdin.setEncoding('utf8');child.stdin.on('data',chunk=>{call.input+=chunk;});
  child.stdin.on('end',()=>{if(hang)return;child.stderr.end(stderr);child.stdout.on('end',()=>setImmediate(()=>child.emit('close',code)));child.stdout.end(stdout);});
  return child;
 };
 return {spawnImpl,calls,kills,children};
}

test('only Gemini models at the four levels AGY sells become an AGY model id',()=>{
 assert.equal(agyModelId('gemini-4-neon','high'),'gemini-4-neon-high');assert.equal(agyModelId('gemini-4-hydrogen','xhigh'),'gemini-4-hydrogen-xhigh');
 for(const [model,thinking] of [['claude-fable-5-2','high'],['gemini-4-neon','off'],['gemini-4-neon','minimal'],['gemini-4-neon','max'],[undefined,'high'],['gemini-4-neon',undefined]])assert.equal(agyModelId(model,thinking),null,`${model} ${thinking}`);
});

test('Gemini Helium goes to AGY from low to xhigh in the Gemini quota group, and its minimal is stopped before paid Vertex or Google',async t=>{
 for(const thinking of ['low','medium','high','xhigh']){
  assert.equal(agyModelId('gemini-helium',thinking),`gemini-helium-${thinking}`);
  for(const provider of ['google-vertex','google'])assert.equal(agyPaidFallbackBlocked({enabled:true,provider,model:'gemini-helium',thinking}),false,`${provider} ${thinking}`);
 }
 assert.equal(agyModelId('gemini-helium','minimal'),null);assert.equal(agyQuotaGroup('gemini-helium-high'),'gemini');
 const runtimeDir=tempDir(t),models=[],run=async input=>{models.push(input.model);return {status:'ok',text:'답',usage};};
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-helium',prompt:'p',run};
 const answered=await tryAgyFirst({...base,thinking:'high'});
 assert.deepEqual([answered.status,answered.model],['ok','gemini-helium-high']);
 const blocked=await tryAgyFirst({...base,thinking:'minimal'});
 assert.deepEqual([blocked.status,blocked.model,blocked.thinking],['blocked','gemini-helium','minimal']);
 assert.deepEqual(models,['gemini-helium-high']);
});

test('the AGY process does not inherit Google credentials, AGY_ACP_* overrides, or other providers\' keys',()=>{
 const kept=agyEnvironment({GOOGLE_APPLICATION_CREDENTIALS:'key.json',GOOGLE_CLOUD_PROJECT:'p',google_cloud_location:'global',CLOUDSDK_CONFIG:'c',GEMINI_API_KEY:'k',ANTHROPIC_API_KEY:'a',ANTHROPIC_WORKSPACE_ID:'w',OPENAI_API_KEY:'o',AGY_ACP_AUTH_METHOD:'gemini-api-key',agy_acp_storage:'file',agy_cli_disable_auto_update:'false',ADE_AGY_ACP:'1',PATH:'bin',USERPROFILE:'home',GEMINI_PROMPT_PRIMARYWORKFLOWS:'x'});
 assert.deepEqual(kept,{ADE_AGY_ACP:'1',PATH:'bin',USERPROFILE:'home',GEMINI_PROMPT_PRIMARYWORKFLOWS:'x',AGY_CLI_DISABLE_AUTO_UPDATE:'true'});
});

test('clearStaleAgyAuthState backs up stale key/platform ACP auth overrides and preserves other auth states',t=>{
 const home=tempDir(t);
 const authFile=path.join(home,'.gemini','antigravity-cli','cache','acp-auth-state.json');
 fs.mkdirSync(path.dirname(authFile),{recursive:true});
 // 없는 파일·synthetic 빈 env는 건드리지 않는다.
 assert.equal(clearStaleAgyAuthState({env:{}}),false);
 assert.equal(clearStaleAgyAuthState({env:{USERPROFILE:home}}),false);
 // Google 구독 인증 상태는 유지한다.
 fs.writeFileSync(authFile,JSON.stringify({methodId:'google-oauth'}));
 assert.equal(clearStaleAgyAuthState({env:{USERPROFILE:home}}),false);
 assert.equal(fs.existsSync(authFile),true);
 // gemini-api-key 오버라이드는 .bak으로 비파괴 백업한다.
 fs.writeFileSync(authFile,JSON.stringify({methodId:'gemini-api-key'}));
 assert.equal(clearStaleAgyAuthState({env:{USERPROFILE:home}}),true);
 assert.equal(fs.existsSync(authFile),false);
 assert.equal(fs.existsSync(`${authFile}.bak`),true);
 // 4096B 초과 파일은 건드리지 않는다.
 fs.writeFileSync(authFile,JSON.stringify({methodId:'agent-platform',pad:'x'.repeat(5000)}));
 assert.equal(clearStaleAgyAuthState({env:{USERPROFILE:home}}),false);
 assert.equal(fs.existsSync(authFile),true);
});

test('withSyncFileLock cleans up lock file and recovers stale locks without failing on contention timeout',t=>{
 const dir=tempDir(t),target=path.join(dir,'quota.json'),lock=`${target}.lock`;
 const value=withSyncFileLock(target,()=>{
  assert.equal(fs.existsSync(lock),true);
  return 42;
 });
 assert.equal(value,42);
 assert.equal(fs.existsSync(lock),false);
 // 오래된 방치 잠금은 회수하고 진행한다.
 fs.writeFileSync(lock,'stale-pid:1:abc\n');
 const oldTime=new Date(Date.now()-10_000);
 fs.utimesSync(lock,oldTime,oldTime);
 assert.equal(withSyncFileLock(target,()=>'recovered',{staleMs:1000,timeoutMs:500}),'recovered');
 assert.equal(fs.existsSync(lock),false);
 // 신선한 잠금이 timeoutMs 안에 안 풀려도 에러를 던지지 않고 콜백을 실행한다(잠금 파일은 보존).
 fs.writeFileSync(lock,'live-holder:999:def\n');
 assert.equal(withSyncFileLock(target,()=>'best-effort',{staleMs:60_000,timeoutMs:40}),'best-effort');
 assert.equal(fs.readFileSync(lock,'utf8'),'live-holder:999:def\n');
});

test('the executable is found from the environment, the setting, the installer folder, then PATH',t=>{
 const root=tempDir(t),name=process.platform==='win32'?'agy.exe':'agy',make=(...parts)=>{const file=path.join(root,...parts);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'');return file;};
 const chosen=make('chosen',name),installed=make('local','agy','bin',name),onPath=make('pathdir',name);
 assert.equal(agyExecutable({env:{ADE_AGY_EXE:chosen,LOCALAPPDATA:path.join(root,'local')}}),chosen);
 assert.equal(agyExecutable({env:{LOCALAPPDATA:path.join(root,'local')},configured:chosen}),chosen);
 assert.equal(agyExecutable({env:{LOCALAPPDATA:path.join(root,'local'),PATH:path.join(root,'pathdir')}}),installed);
 assert.equal(agyExecutable({env:{PATH:['nowhere',path.join(root,'pathdir')].join(path.delimiter)}}),onPath);
 assert.equal(agyExecutable({env:{PATH:path.join(root,'pathdir')},configured:path.join(root,'missing',name)}),null,'a written path that is missing does not fall through to PATH');
 fs.mkdirSync(path.join(root,'folder','agy','bin',name),{recursive:true});assert.equal(agyExecutable({env:{LOCALAPPDATA:path.join(root,'folder')}}),null,'a folder with the same name is not an executable');
 assert.equal(agyExecutable({env:{}}),null);
});

test('results are read from the stream: answer, unknown model, denied tool, empty answer, exhaustion, logged out',()=>{
 assert.deepEqual(readAgyResult(ANSWERED),{status:'ok',text:'결론: 문제 없음\n',usage,durationMs:2638,conversationId:'c1'});
 assert.equal(readAgyResult(UNKNOWN_MODEL,'',1).status,'unsupported');
 const denied=readAgyResult(DENIED);assert.equal(denied.status,'denied');assert.match(denied.message,/ReadFile/);
 assert.equal(readAgyResult(resultLine({status:'SUCCESS',response:' \n'})).status,'empty');
 const exhausted=readAgyResult(resultLine({status:'ERROR',response:'',error:EXHAUSTED_TEXT}),'',1);assert.equal(exhausted.status,'exhausted');assert.equal(exhausted.message,EXHAUSTED_TEXT);
 assert.equal(readAgyResult('',`error: ${EXHAUSTED_TEXT}`,1).status,'exhausted','the error is read from stderr when no result line came');
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:'error getting token source: You are not logged into Antigravity.'}),'',1).status,'logged_out');
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:'print timed out after 480s'}),'',1).status,'timeout');
 const crashed=readAgyResult('not json\n','',3);assert.equal(crashed.status,'failed');assert.match(crashed.message,/종료 코드 3/);
 for(const noise of ['unrelated port 4290 is busy','disk quota exceeded while writing agy-quota.json at line 429','rate limit hint'])assert.equal(readAgyResult(resultLine({status:'ERROR',error:noise}),'',1).status,'failed',noise);
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:EXHAUSTED_TEXT,denied_actions:[{action:'read_file'}]}),'',1).status,'exhausted','a denied tool does not hide the error that ended the turn');
 assert.equal(readAgyResult(resultLine({status:'ERROR',error:`You are not logged into Antigravity. ${EXHAUSTED_TEXT}`}),'',1).status,'logged_out');
 assert.deepEqual(readAgyResult(resultLine({status:'SUCCESS',response:'답',denied_actions:[{action:'read_file',display_name:'ReadFile'}]})).deniedActions,['ReadFile'],'an answer given after a denied tool is kept and the tool is named');
});

test('a material-only turn runs in an empty folder with outside access and slash commands off, and the prompt goes through stdin',async()=>{
 const agy=fakeAgy({stdout:ANSWERED}),prompt='지침\n\n검토 요청:\n'+'가'.repeat(70_000);
 const result=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt,timeoutMs:480_000,env:{PATH:'bin',GOOGLE_APPLICATION_CREDENTIALS:'key.json'},spawnImpl:agy.spawnImpl});
 assert.equal(result.status,'ok');assert.equal(result.text,'결론: 문제 없음\n');
 const [call]=agy.calls;
 assert.deepEqual(call.args,['--model','gemini-4-neon-high','--input-format','stream-json','--output-format','stream-json','--print-timeout','480s','--disable-slash-commands','--settings','{"allowNonWorkspaceAccess":false}','--print','']);
 assert.deepEqual(JSON.parse(call.input),{event:'user',message:{content:prompt}});assert.ok(call.input.endsWith('\n'));
 assert.deepEqual(call.cwdEntries,[]);assert.ok(call.options.cwd.startsWith(os.tmpdir()));assert.equal(fs.existsSync(call.options.cwd),false,'the empty folder is removed afterwards');
 assert.deepEqual(call.options.env,{PATH:'bin',AGY_CLI_DISABLE_AUTO_UPDATE:'true'});
});

test('a turn given a working folder runs there without the isolation flags and leaves the folder alone',async t=>{
 const cwd=tempDir(t),agy=fakeAgy({stdout:ANSWERED});
 assert.equal((await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'작업',cwd,timeoutMs:60_000,env:{},spawnImpl:agy.spawnImpl})).status,'ok');
 assert.deepEqual(agy.calls[0].args,['--model','gemini-4-neon-medium','--input-format','stream-json','--output-format','stream-json','--print-timeout','60s','--print','']);
 assert.equal(agy.calls[0].options.cwd,cwd);assert.equal(fs.existsSync(cwd),true);
});

test('steps are handed over one by one as they arrive, whole lines only, and a listener that throws does not stop the turn',async()=>{
 const step=(index,extra)=>JSON.stringify({event:'step_update',step_update:{conversation_id:'c1',step_index:index,...extra}});
 const lines=[INIT.trim(),step(1,{state:'ACTIVE',step_type:'tool',tool_name:'read_file'}),'not json',step(1,{state:'DONE',step_type:'tool',tool_name:'read_file'}),step(2,{state:'ACTIVE',step_type:'agent_response',text_delta:'답'}),resultLine({conversation_id:'c1',status:'SUCCESS',response:'답\n',duration_seconds:1,usage}).trim()];
 const stdout=lines.join('\n')+'\n',seen=[];
 // 줄 중간에서 끊긴 조각으로 온다.
 const spawnImpl=()=>{const child=Object.assign(new EventEmitter(),{pid:1,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill(){}});child.stdin.on('end',async()=>{for(let at=0;at<stdout.length;at+=37){child.stdout.write(stdout.slice(at,at+37));await new Promise(resolve=>setImmediate(resolve));}child.stderr.end();child.stdout.on('end',()=>setImmediate(()=>child.emit('close',0)));child.stdout.end();});child.stdin.resume();return child;};
 const result=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'작업',cwd:os.tmpdir(),env:{},spawnImpl,onStep:value=>{seen.push([value.step_index,value.state,value.step_type]);if(seen.length===1)throw new Error('listener failed');}});
 assert.equal(result.status,'ok');assert.equal(result.text,'답\n');
 assert.deepEqual(seen,[[1,'ACTIVE','tool'],[1,'DONE','tool'],[2,'ACTIVE','agent_response']]);
});

test('a turn that never ends is stopped at the limit, and a cancelled one is stopped at once',async()=>{
 const stuck=fakeAgy({hang:true});
 const late=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',timeoutMs:20,graceMs:0,exitWaitMs:10,env:{},spawnImpl:stuck.spawnImpl});
 assert.equal(late.status,'timeout');assert.equal(stuck.kills.length,1);assert.equal(fs.existsSync(stuck.calls[0].options.cwd),false);
 const cancelled=fakeAgy({hang:true}),controller=new AbortController();
 const pending=runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',exitWaitMs:10,env:{},signal:controller.signal,spawnImpl:cancelled.spawnImpl});
 controller.abort();assert.equal((await pending).status,'failed');assert.equal(cancelled.kills.length,1);
 // 끊은 프로세스가 끝나면 그때 답한다. 끊긴 뒤에 나온 단계는 넘기지 않는다.
 const order=[],dying=fakeAgy({hang:true}),stopping=new AbortController(),seen=[];
 const spawnImpl=(exe,args,options)=>{if(exe!=='taskkill.exe')return dying.spawnImpl(exe,args,options);const child=dying.children.at(-1);setTimeout(()=>{child.stdout.write(JSON.stringify({event:'step_update',step_update:{step_index:9,state:'ACTIVE',step_type:'tool'}})+'\n');setImmediate(()=>{order.push('closed');child.emit('close',1);});},20);return new EventEmitter();};
 const killed=runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',cwd:os.tmpdir(),exitWaitMs:5_000,env:{},signal:stopping.signal,spawnImpl,onStep:step=>seen.push(step.step_index)}).then(result=>{order.push('answered');return result;});
 stopping.abort();assert.deepEqual(await killed,{status:'failed',message:'취소했습니다.'});assert.deepEqual(order,['closed','answered']);assert.deepEqual(seen,[]);
 const refused=await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',env:{},spawnImpl:()=>{throw new Error('spawn ENOENT');}});
 assert.deepEqual(refused,{status:'failed',message:'spawn ENOENT'});
 const already=new AbortController();already.abort();let spawned=0;
 assert.equal((await runAgyTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'x',env:{},signal:already.signal,spawnImpl:()=>{spawned++;}})).status,'failed');assert.equal(spawned,0,'a turn cancelled before it starts runs nothing');
});

test('AGY goes first only when it is on, the connection is Google\'s or Copilot\'s, and it can serve the model',async t=>{
 const runtimeDir=tempDir(t),calls=[];
 const run=async input=>{calls.push(input);return {status:'ok',text:'답',usage};};
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',run};
 for(const change of [{enabled:false},{model:'claude-fable-5-2'},{thinking:'max'},{provider:'openrouter'},{provider:undefined}])assert.deepEqual(await tryAgyFirst({...base,...change}),{status:'skipped'},JSON.stringify(change));
 assert.equal((await tryAgyFirst({...base,exe:null})).status,'missing');
 assert.equal(calls.length,0);
 assert.deepEqual(await tryAgyFirst(base),{status:'ok',text:'답',usage,model:'gemini-4-neon-high'});assert.equal(calls[0].model,'gemini-4-neon-high');assert.equal(calls[0].exe,'agy.exe');
 assert.equal((await tryAgyFirst({...base,provider:'github-copilot',model:'gemini-4-carbon',thinking:'medium'})).model,'gemini-4-carbon-medium');
 assert.deepEqual(await tryAgyFirst({...base,run:()=>{throw new Error('boom');}}),{status:'failed',model:'gemini-4-neon-high',message:'boom'});
});

test('exhaustion is rechecked after five minutes, then hourly while it lasts, and forgotten once AGY answers',async t=>{
 const runtimeDir=tempDir(t),file=path.join(runtimeDir,'agy-quota.json'),calls=[];let clock=1_000_000,next;
 const run=async input=>{calls.push(input);return {...next};};
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',now:()=>clock,run};
 next={status:'failed',message:'boom'};assert.equal((await tryAgyFirst(base)).status,'failed');assert.equal(fs.existsSync(file),false,'other failures are not remembered');
 next={status:'exhausted',message:EXHAUSTED_TEXT};
 const first=await tryAgyFirst(base);assert.equal(first.status,'exhausted');assert.equal(first.recheckAt,clock+AGY_RETRY_MS);
 // 같은 모델은 추론 수준이 달라도 한도를 함께 쓴다고 보고 건너뛴다. 다른 모델은 따로 본다.
 const before=calls.length;
 assert.deepEqual(await tryAgyFirst({...base,thinking:'medium'}),{status:'exhausted',model:'gemini-4-neon-medium',recheckAt:clock+AGY_RETRY_MS});assert.equal(calls.length,before);
 next={status:'ok',text:'답',usage};assert.equal((await tryAgyFirst({...base,model:'gemini-4-carbon',thinking:'medium'})).status,'ok');
 next={status:'exhausted',message:EXHAUSTED_TEXT};clock+=AGY_RETRY_MS+1;
 const second=await tryAgyFirst(base);assert.equal(second.recheckAt,clock+AGY_RECHECK_MS,'a recheck that is refused again waits an hour');assert.equal(calls.length,before+2);
 assert.equal(agyBlockedUntil(runtimeDir,'gemini-4-neon-xhigh',clock),clock+AGY_RECHECK_MS);
 next={status:'ok',text:'답',usage};clock+=AGY_RECHECK_MS+1;
 assert.equal((await tryAgyFirst(base)).status,'ok');assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{},'the record is removed once AGY answers');
 assert.deepEqual(fs.readdirSync(runtimeDir),['agy-quota.json'],'no draft files are left behind');
 assert.match(agyFallbackLabel(second),/^AGY 한도 소진 · 기존 연결 사용 · .+에 다시 확인$/);assert.equal(agyFallbackLabel({status:'denied'}),'AGY 도구 거절 · 기존 연결 사용');assert.equal(agyFallbackLabel({status:'failed'}),'AGY 오류 · 기존 연결 사용');
});

test('a broken or unwritable quota record never stops the request',async t=>{
 const runtimeDir=tempDir(t),file=path.join(runtimeDir,'agy-quota.json');
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',run:async()=>({status:'ok',text:'답',usage})};
 for(const broken of ['null','[1]','{"gemini-4-neon":','"text"']){fs.writeFileSync(file,broken);assert.equal(agyBlockedUntil(runtimeDir,'gemini-4-neon-high'),null,broken);assert.equal((await tryAgyFirst(base)).status,'ok',broken);}
 // 런타임 폴더 자리에 파일이 있어 기록을 쓸 수 없는 경우.
 const blocked=path.join(runtimeDir,'not-a-folder');fs.writeFileSync(blocked,'');
 const result=await tryAgyFirst({...base,runtimeDir:blocked,run:async()=>({status:'exhausted',message:EXHAUSTED_TEXT})});
 assert.equal(result.status,'exhausted');assert.equal(result.recheckAt,undefined);
});


test('AGY weekly quota parser and 20% reserve guard ignore 5h drops and block only when gemini-weekly < 20% until reset_time',async t=>{
 const runtimeDir=tempDir(t);
 const now=Date.parse('2026-12-01T05:00:00Z');
 const weeklyReset='2026-12-07T04:23:35Z';
 const sample=JSON.stringify({
  status:'SUCCESS',
  command:{name:'usage',data:{groups:[
   {name:'Gemini Models',buckets:[
    {id:'gemini-weekly',window:'weekly',remaining_fraction:0.18,reset_time:weeklyReset},
    {id:'gemini-5h',window:'5h',remaining_fraction:0.95,reset_time:'2026-12-01T06:24:32Z'},
   ]},
  ]}},
 });
 const parsed=parseAgyUsage(sample);
 assert.equal(parsed.weekly.remaining,0.18);
 assert.equal(parsed.weekly.resetAt,Date.parse(weeklyReset));
 assert.equal(parsed.fiveHour.remaining,0.95);

 // 5시간 한도가 10% 남아도 주간이 75%면 차단하지 않는다.
 recordAgyUsage(runtimeDir,{weekly:{remaining:0.75,resetAt:Date.parse(weeklyReset)},fiveHour:{remaining:0.10,resetAt:now+3_600_000}},{now,reserveRatio:0.2});
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2}),null);
 assert.equal(readAgyWeeklyQuota(runtimeDir,{now,reserveRatio:0.2}).remaining,0.75);

 // 주간이 18%로 떨어지면 tryAgyFirst가 실행 없이 reserve_low로 인계한다.
 recordAgyUsage(runtimeDir,parsed,{now,reserveRatio:0.2});
 let ran=0;
 const blocked=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',reserveRatio:0.2,now:()=>now,run:async()=>{ran++;return {status:'ok',text:'x'};}});
 assert.equal(blocked.status,'reserve_low');
 assert.equal(blocked.remaining,0.18);
 assert.equal(blocked.recheckAt,Date.parse(weeklyReset));
 assert.equal(ran,0);
 assert.match(agyFallbackLabel(blocked),/^AGY 주간 잔여 18% · 기존 연결 사용/);

 // 리셋 시각이 지나면 다시 AGY를 시도한다.
 const afterReset=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',reserveRatio:0.2,now:()=>Date.parse(weeklyReset)+1,run:async()=>{ran++;return {status:'ok',text:'답',usage};}});
 assert.equal(afterReset.status,'ok');
 assert.equal(ran,1);

 // 백그라운드 갱신은 TTL 안에서는 중복 호출하지 않는다.
 let probes=0;
 await refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir,reserveRatio:0.2,force:true,now:()=>now,probe:async()=>{probes++;return {ok:true,usage:parsed};}});
 await refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir,reserveRatio:0.2,now:()=>now+10_000,probe:async()=>{probes++;return {ok:true,usage:parsed};}});
 assert.equal(probes,1);
});

test('probeAgyUsage classifies success, missing executable, timeout, logged-out stderr/stdout JSON, and parse failure',async()=>{
 const makeProbeSpawn=({stdout='',stderr='',code=0,hang=false,throwError=null,emitError=null}={})=>{
  const kills=[],calls=[];
  const spawnImpl=(exe,args,options)=>{
   if(exe==='taskkill.exe'){kills.push(args);return new EventEmitter();}
   calls.push({exe,args,options});
   if(throwError)throw throwError;
   const child=Object.assign(new EventEmitter(),{pid:4343,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:()=>{kills.push('kill');}});
   child.stdin.on('finish',()=>{
    if(emitError){setImmediate(()=>child.emit('error',emitError));return;}
    if(hang)return;child.stderr.end(stderr);child.stdout.on('end',()=>setImmediate(()=>child.emit('close',code)));child.stdout.end(stdout);
   });
   return child;
  };
  return {spawnImpl,kills,calls};
 };
 assert.deepEqual(await probeAgyUsage({exe:null}),{ok:false,reason:'missing',message:'AGY 실행 파일이 없습니다.'});
 const okPayload=JSON.stringify({status:'SUCCESS',command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets:[
  {id:'gemini-weekly',window:'weekly',remaining_fraction:0.8706,reset_time:'2026-12-12T23:26:55Z'},
  {id:'gemini-5h',window:'5h',remaining_fraction:0.8328,reset_time:'2026-12-07T05:40:12Z'},
 ]}]}}});
 const okSpawn=makeProbeSpawn({stdout:okPayload});
 const okRes=await probeAgyUsage({exe:'agy.exe',env:{PATH:'bin',agy_cli_disable_auto_update:'false'},spawnImpl:okSpawn.spawnImpl});
 assert.equal(okRes.ok,true);
 assert.equal(okSpawn.calls[0].options.windowsHide,true);
 assert.equal(okSpawn.calls[0].options.env.AGY_CLI_DISABLE_AUTO_UPDATE,'true');
 assert.equal(okSpawn.calls[0].options.env.agy_cli_disable_auto_update,undefined);
 assert.equal(okRes.usage.weekly.remaining,0.8706);
 assert.equal(okRes.usage.fiveHour.remaining,0.8328);

 const loggedOutStderr=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stderr:'Error: user is not logged in. Run agy login.',code:1}).spawnImpl});
 assert.equal(loggedOutStderr.ok,false);assert.equal(loggedOutStderr.reason,'logged_out');

 const loggedOutJson=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:JSON.stringify({status:'ERROR',error:'Not logged in to Antigravity'}),code:1}).spawnImpl});
 assert.equal(loggedOutJson.ok,false);assert.equal(loggedOutJson.reason,'logged_out');

 const loggedOutNested=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:JSON.stringify({result:{error:'Not logged in'}}),code:1}).spawnImpl});
 assert.equal(loggedOutNested.ok,false);assert.equal(loggedOutNested.reason,'logged_out');

 const loggedOutMixed=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:JSON.stringify({error:'command failed'}),stderr:'Not logged in',code:1}).spawnImpl});
 assert.equal(loggedOutMixed.ok,false);assert.equal(loggedOutMixed.reason,'logged_out');

 const badRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({stdout:'not-json',stderr:'network error',code:1}).spawnImpl});
 assert.equal(badRes.ok,false);assert.equal(badRes.reason,'failed');assert.match(badRes.message,/network error/);

 const enoent=Object.assign(new Error('spawn ENOENT'),{code:'ENOENT'});
 const missingRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({throwError:enoent}).spawnImpl});
 assert.equal(missingRes.ok,false);assert.equal(missingRes.reason,'missing');
 const asyncMissingRes=await probeAgyUsage({exe:'agy.exe',spawnImpl:makeProbeSpawn({emitError:enoent}).spawnImpl});
 assert.equal(asyncMissingRes.ok,false);assert.equal(asyncMissingRes.reason,'missing');

 const hanging=makeProbeSpawn({hang:true});
 const timedOut=await probeAgyUsage({exe:'agy.exe',timeoutMs:40,spawnImpl:hanging.spawnImpl});
 assert.equal(timedOut.ok,false);assert.equal(timedOut.reason,'timeout');assert.ok(hanging.kills.length>0);
});

test('read-agy builds widget usage receipts for 5h/weekly, epoch 0, missing reset, partial windows, and maps failure exit codes',async t=>{
 const dir=tempDir(t);
 const fixedNow=new Date('2026-12-07T03:00:00.000Z');
 const full=buildAgyUsageReceipt({
  fiveHour:{remaining:0.832836,resetAt:Date.parse('2026-12-07T05:40:12Z'),resetTime:'2026-12-07T05:40:12Z'},
  weekly:{remaining:0.870655,resetAt:Date.parse('2026-12-12T23:26:55Z'),resetTime:'2026-12-12T23:26:55Z'},
 },{now:fixedNow});
 assert.deepEqual(full,{
  schemaVersion:1,provider:'agy',kind:'subscription',status:'ok',observedAt:'2026-12-07T03:00:00.000Z',
  windows:[
   {label:'5시간',usedPercent:17,resetAt:'2026-12-07T05:40:12.000Z',resetLabel:null},
   {label:'주간',usedPercent:13,resetAt:'2026-12-12T23:26:55.000Z',resetLabel:null},
  ],
  detail:'5시간 17% · 주간 13%',source:'agy_cli_usage',
 });

 // epoch 0(1970-01-01)은 '첫 사용부터 시작', reset_time 누락은 resetLabel=null, 단일 창은 partial.
 const partial=buildAgyUsageReceipt({
  fiveHour:{remaining:1,resetAt:null,resetTime:'1970-01-01T00:00:00Z'},
  weekly:null,
 },{now:fixedNow});
 assert.equal(partial.status,'partial');
 assert.equal(partial.detail,'5시간 0%');
 assert.deepEqual(partial.windows,[{label:'5시간',usedPercent:0,resetAt:null,resetLabel:'첫 사용부터 시작'}]);

 const noReset=buildAgyUsageReceipt({
  fiveHour:{remaining:0.5,resetAt:null,resetTime:null},
  weekly:{remaining:0.2,resetAt:null,resetTime:'invalid'},
 },{now:fixedNow});
 assert.equal(noReset.status,'ok');
 assert.equal(noReset.windows[0].resetLabel,null);
 assert.equal(noReset.windows[1].resetLabel,null);

 const dest=path.join(dir,'usage-agy.json');
 const wrote=await readAgyUsageToFile(dest,{exe:'agy.exe',now:()=>fixedNow,probe:async()=>({ok:true,usage:{
  fiveHour:{remaining:0.832836,resetAt:Date.parse('2026-12-07T05:40:12Z'),resetTime:'2026-12-07T05:40:12Z'},
  weekly:{remaining:0.870655,resetAt:Date.parse('2026-12-12T23:26:55Z'),resetTime:'2026-12-12T23:26:55Z'},
 }})});
 assert.equal(wrote.ok,true);assert.equal(wrote.exitCode,EXIT_OK);
 assert.deepEqual(JSON.parse(fs.readFileSync(dest,'utf8')),full);
 assert.deepEqual(fs.readdirSync(dir),['usage-agy.json'],'no temp files left behind');

 assert.equal((await readAgyUsageToFile(dest,{exe:null})).exitCode,EXIT_MISSING);
 assert.equal((await readAgyUsageToFile(dest,{exe:'agy.exe',probe:async()=>({ok:false,reason:'logged_out',message:'not logged in'})})).exitCode,EXIT_NEEDS_LOGIN);
 assert.equal((await readAgyUsageToFile(dest,{exe:'agy.exe',probe:async()=>({ok:false,reason:'failed',message:'boom'})})).exitCode,EXIT_ERROR);
 await assert.rejects(()=>readAgyUsageToFile('relative.json',{exe:'agy.exe'}));

 // CLI 진입점(isMain) 실행 시 ADE_AGY_EXE가 없는 경로면 실제 agy.exe로 넘어가지 않고 EXIT_MISSING(3)으로 끝난다.
 const script=path.resolve(import.meta.dirname,'..','..','cli-usage','read-agy.mjs');
 const missingExe=path.join(dir,'no-such-agy.exe');
 const cliOut=path.join(dir,'cli-out.json');
 await assert.rejects(
  promisify(execFile)(process.execPath,[script,cliOut],{env:{...process.env,ADE_AGY_EXE:missingExe},windowsHide:true}),
  error=>error.code===EXIT_MISSING&&/AGY usage unavailable/.test(error.stderr)
 );
 assert.equal(fs.existsSync(cliOut),false);
});

test('agyQuotaGroup isolates gemini and 3p quota groups and enforces fresh 5h 0% veto without cross-group bleed',async t=>{
 const runtimeDir=tempDir(t);
 assert.equal(agyQuotaGroup('gemini-4-neon-high'),'gemini');
 assert.equal(agyQuotaGroup('google/gemma-3'),'gemini');
 assert.equal(agyQuotaGroup('claude-opus-5-5-high'),'3p');
 assert.equal(agyQuotaGroup('openai/gpt-6-astra'),'3p');
 assert.equal(agyQuotaGroup('o3-mini'),'3p');
 assert.equal(agyQuotaGroup('unknown-model'),'all');
 assert.equal(agyQuotaGroup(''),'all');

 const now=Date.parse('2026-12-10T05:00:00Z');
 const geminiWeeklyReset='2026-12-12T23:26:55Z';
 const gemini5hReset='2026-12-10T05:38:18Z';
 const sample=JSON.stringify({
  status:'SUCCESS',
  command:{name:'usage',data:{groups:[
   {name:'Gemini Models',buckets:[
    {id:'gemini-weekly',window:'weekly',remaining_fraction:0.15,reset_time:geminiWeeklyReset},
    {id:'gemini-5h',window:'5h',remaining_fraction:0.88,reset_time:gemini5hReset},
   ]},
   {name:'Claude and GPT models',buckets:[
    {id:'3p-weekly',window:'weekly',remaining_fraction:0.92},
    {id:'3p-5h',window:'5h',remaining_fraction:1},
   ]},
  ]}},
 });
 const parsed=parseAgyUsage(sample);
 assert.equal(parsed.weekly.remaining,0.15);
 assert.equal(parsed.groups.gemini.weekly.remaining,0.15);
 assert.equal(parsed.groups['3p'].weekly.remaining,0.92);
 assert.equal(parsed.groups['3p'].fiveHour.remaining,1);

 recordAgyUsage(runtimeDir,parsed,{now,reserveRatio:0.2});
 // gemini 주간 < 20%여도 3p 그룹은 막히지 않고, unknown('all')은 막힌다.
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2,model:'gemini-4-neon-high'})?.group,'gemini');
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2,model:'claude-opus-5-5-high'}),null);
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2,model:'unknown-model'})?.group,'all');
 assert.equal(readAgyWeeklyQuota(runtimeDir,{now,reserveRatio:0.2,model:'claude-opus-5-5-high'}).remaining,0.92);

 // 반대로 gemini 주간이 넉넉하고 5시간 창이 신선한 실측에서 0%이면 gemini만 즉시 exhausted로 차단된다.
 const freshZero=JSON.stringify({
  status:'SUCCESS',
  command:{name:'usage',data:{groups:[
   {name:'Gemini Models',buckets:[
    {id:'gemini-weekly',window:'weekly',remaining_fraction:0.65,reset_time:geminiWeeklyReset},
    {id:'gemini-5h',window:'5h',remaining_fraction:0,reset_time:gemini5hReset},
   ]},
   {name:'Claude and GPT models',buckets:[
    {id:'3p-weekly',window:'weekly',remaining_fraction:0.10,reset_time:geminiWeeklyReset},
    {id:'3p-5h',window:'5h',remaining_fraction:0.50},
   ]},
  ]}},
 });
 recordAgyUsage(runtimeDir,parseAgyUsage(freshZero),{now,reserveRatio:0.2});
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2,model:'gemini-4-neon-high'}),null);
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio:0.2,model:'claude-opus-5-5-high'})?.group,'3p');
 assert.equal(agyFiveHourExhaustedBlock(runtimeDir,{now,model:'gemini-4-neon-high'})?.recheckAt,Date.parse(gemini5hReset));
 assert.equal(agyFiveHourExhaustedBlock(runtimeDir,{now,model:'claude-opus-5-5-high'}),null);
 assert.equal(agyBlockedUntil(runtimeDir,'gemini-4-neon-high',now,0.2),Date.parse(gemini5hReset));

 let ran=0;
 const vetoed=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',prompt:'p',reserveRatio:0.2,now:()=>now,run:async()=>{ran++;return {status:'ok',text:'x'};}});
 assert.equal(vetoed.status,'exhausted');
 assert.equal(vetoed.recheckAt,Date.parse(gemini5hReset));
 assert.equal(ran,0);

 // resetAt을 알면 5분 TTL이 지나도 리셋 시각까지 차단을 유지하고, 리셋 시각이 지나면 해제한다.
 assert.equal(agyFiveHourExhaustedBlock(runtimeDir,{now:now+AGY_USAGE_TTL_MS,model:'gemini-4-neon-high'})?.recheckAt,Date.parse(gemini5hReset));
 assert.equal(agyFiveHourExhaustedBlock(runtimeDir,{now:Date.parse(gemini5hReset)+1,model:'gemini-4-neon-high'}),null);

 // resetAt이 없는 5시간 0% 측정은 TTL(5분) 안에서만 Veto하고 TTL 이후 해제한다.
 const noResetZero=JSON.stringify({
  status:'SUCCESS',
  command:{name:'usage',data:{groups:[
   {name:'Gemini Models',buckets:[
    {id:'gemini-weekly',window:'weekly',remaining_fraction:0.70,reset_time:geminiWeeklyReset},
    {id:'gemini-5h',window:'5h',remaining_fraction:0},
   ]},
  ]}},
 });
 recordAgyUsage(runtimeDir,parseAgyUsage(noResetZero),{now,reserveRatio:0.2});
 assert.equal(agyFiveHourExhaustedBlock(runtimeDir,{now:now+60_000,model:'gemini-4-neon-high'})?.recheckAt,now+AGY_RETRY_MS);
 assert.equal(agyFiveHourExhaustedBlock(runtimeDir,{now:now+AGY_USAGE_TTL_MS,model:'gemini-4-neon-high'}),null);

 // 구형 프로세스가 _weekly만 최신으로 덮어쓴 경우 checkedAt이 더 최근인 쪽을 읽는다.
 const quotaPath=path.join(runtimeDir,'agy-quota.json');
 const mixed=JSON.parse(fs.readFileSync(quotaPath,'utf8'));
 mixed._weekly={remaining:0.12,fiveHourRemaining:0.8,resetAt:Date.parse(geminiWeeklyReset),checkedAt:now+10_000,reserveRatio:0.2,belowReserve:true,recheckAt:Date.parse(geminiWeeklyReset)};
 fs.writeFileSync(quotaPath,JSON.stringify(mixed));
 assert.equal(readAgyWeeklyQuota(runtimeDir,{now:now+10_000,reserveRatio:0.2,model:'gemini-4-neon-high'}).remaining,0.12);
 assert.equal(agyWeeklyReserveBlock(runtimeDir,{now:now+10_000,reserveRatio:0.2,model:'gemini-4-neon-high'})?.remaining,0.12);
});

// 아래는 AGY 구독의 3p 묶음(Claude Opus·Sonnet 5.5)으로 먼저 보내는 길이다. /usage의 묶음 모양은 2026-12-11의 실제 출력과 같다(gemini와 3p에 주간·5시간 통이 하나씩).
// 묶음 하나의 실측: weekly와 fiveHour는 [잔여, 리셋 시각]이고 없으면 null이다.
const measuredGroup=(weekly,fiveHour)=>({weekly:weekly?{remaining:weekly[0],resetAt:weekly[1]??null}:null,fiveHour:fiveHour?{remaining:fiveHour[0],resetAt:fiveHour[1]??null}:null});
const usageOf=({gemini,threeP})=>({groups:{...(gemini?{gemini:measuredGroup(...gemini)}:{}),...(threeP?{'3p':measuredGroup(...threeP)}:{})}});
const NOW_3P=Date.parse('2026-12-11T03:00:00Z'),WEEKLY_RESET_3P=Date.parse('2026-12-17T13:33:03Z'),FIVE_HOUR_RESET_3P=Date.parse('2026-12-11T05:24:47Z');

test('new delegated Opus or Sonnet 5.5 runs (including readOnly, mapping xhigh to high) on Anthropic become an AGY 3p model id',()=>{
 const base={provider:'anthropic',model:'claude-opus-5-5',thinking:'high',taskId:'t1',cwd:'C:\\p'};
 assert.equal(isAgy3pModel('claude-opus-5-5'),true);assert.equal(isAgy3pModel('claude-sonnet-5-5'),true);assert.equal(isAgy3pModel('claude-fable-5-2'),false);
 assert.equal(agy3pModelId(base),'claude-opus-5-5-high');assert.equal(agy3pModelId({...base,readOnly:false,continuation:false}),'claude-opus-5-5-high');
 assert.equal(agy3pModelId({...base,readOnly:true}),'claude-opus-5-5-high');
 assert.equal(agy3pModelId({...base,thinking:'xhigh'}),'claude-opus-5-5-high','AGY CLI caps Opus 5.5 at high');
 assert.equal(agy3pModelId({...base,model:'claude-sonnet-5-5',thinking:'xhigh',readOnly:true}),'claude-sonnet-5-5-high');
 for(const model of ['claude-opus-5-5','claude-sonnet-5-5'])for(const thinking of ['low','medium','high'])assert.equal(agy3pModelId({...base,model,thinking}),`${model}-${thinking}`);
 for(const change of [{taskId:undefined},{taskId:''},{cwd:undefined},{cwd:''},{continuation:true},
  // max·off·minimal 및 Fable은 대상이 아니다.
  {thinking:'max'},{thinking:'off'},{thinking:'minimal'},{thinking:undefined},
  {model:'claude-fable-5-2'},{model:'anthropic/claude-opus-5-5'},{model:'claude/claude-opus-5-5'},{model:'claude-opus-5-5-high'},{model:'claude-opus-5.5'},{model:'CLAUDE-OPUS-5-5'},{model:'claude-opus-5-6'},{model:'claude-sonnet-4-6'},{model:'claude-haiku-5-5'},{model:'gemini-4-neon'},{model:undefined},
  {provider:'github-copilot'},{provider:'google-vertex'},{provider:'claude'},{provider:undefined}])assert.equal(agy3pModelId({...base,...change}),null,`${Object.keys(change)}=${Object.values(change)}`);
 assert.equal(agy3pModelId(),null);
 assert.equal(agy3pReviewModelId({provider:'anthropic',model:'claude-opus-5-5',thinking:'xhigh'}),'claude-opus-5-5-high');
 assert.equal(agy3pReviewModelId({provider:'anthropic',model:'claude-fable-5-2',thinking:'xhigh'}),null);
 assert.equal(agy3pReviewModelId({provider:'google-vertex',model:'gemini-4-neon',thinking:'high'}),null);
});

test('Opus and Sonnet 5.6, which AGY does not serve, never become an AGY 3p target and are skipped without measuring',async t=>{
 const runtimeDir=tempDir(t);let probes=0,ran=0;
 for(const model of ['claude-opus-5-6','claude-sonnet-5-6'])for(const thinking of ['low','medium','high','xhigh']){
  const spec={provider:'anthropic',model,thinking,taskId:'t1',cwd:'C:\\p'},input={...spec,enabled:true,exe:'agy.exe',runtimeDir,prompt:'p',probe:async()=>{probes++;return {ok:false};},run:async()=>{ran++;return {status:'ok',text:'x'};}};
  assert.equal(isAgy3pModel(model),false);assert.equal(agy3pModelId(spec),null);assert.equal(agy3pReviewModelId(spec),null);
  assert.deepEqual(await tryAgy3pFirst(input),{status:'skipped'},`${model} ${thinking}`);
  assert.deepEqual(await tryAgy3pReview(input),{status:'skipped'},`${model} ${thinking}`);
 }
 assert.deepEqual([probes,ran],[0,0]);
});

test('the Gemini path does not change: tryAgyFirst still skips Anthropic models and is not held back by the 3p group',async t=>{
 const runtimeDir=tempDir(t);let ran=0;
 const run=async()=>{ran++;return {status:'ok',text:'답'};};
 assert.equal(agyModelId('claude-opus-5-5','high'),null);assert.equal(agyModelId('claude-sonnet-5-5','low'),null);
 for(const provider of ['anthropic','github-copilot','google-vertex'])assert.deepEqual(await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider,model:'claude-opus-5-5',thinking:'high',taskId:'t1',cwd:'C:\\p',prompt:'p',run}),{status:'skipped'},provider);
 assert.equal(ran,0);
 // 3p가 바닥이어도 Gemini는 간다. 위임 워커가 함께 넘기는 값(taskId, readOnly, continuation)은 읽지 않는다.
 recordAgyUsage(runtimeDir,usageOf({gemini:[[0.9],[0.9]],threeP:[[0.01,WEEKLY_RESET_3P],[0,FIVE_HOUR_RESET_3P]]}),{now:NOW_3P,reserveRatio:0.2});
 for(const extra of [{},{taskId:'t1',readOnly:true,continuation:true}])assert.equal((await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-4-neon',thinking:'high',cwd:'C:\\p',prompt:'p',reserveRatio:0.2,now:()=>NOW_3P,run,...extra})).status,'ok');
 assert.equal(ran,2);
});

test('AGY 3p runs only on a fresh /usage measurement of the 3p group: when there is none it measures once, and never runs blind',async t=>{
 const base=runtimeDir=>({enabled:true,exe:'agy.exe',runtimeDir,provider:'anthropic',model:'claude-opus-5-5',thinking:'high',taskId:'t1',cwd:'C:\\p',prompt:'p',reserveRatio:0.05,now:()=>NOW_3P});
 // 요금제에 3p 묶음이 없다: 한 번 재고, AGY를 띄우지 않고 넘긴다. 바로 뒤의 실행은 다시 재지도 않는다.
 {
  const runtimeDir=tempDir(t);let probes=0,ran=0;
  const input={...base(runtimeDir),probe:async()=>{probes++;return {ok:true,usage:usageOf({gemini:[[0.9],[0.9]]})};},run:async()=>{ran++;return {status:'ok',text:'x'};}};
  assert.deepEqual(agy3pUsageGate(runtimeDir,{now:NOW_3P}),{known:false});
  const result=await tryAgy3pFirst(input);
  assert.deepEqual([result.status,result.group,result.model],['usage_unknown','3p','claude-opus-5-5-high']);assert.match(result.message,/3p/);
  assert.equal(probes,1);assert.equal(ran,0);
  assert.equal((await tryAgy3pFirst(input)).status,'usage_unknown');assert.equal(probes,1,'not measured again within the interval');assert.equal(ran,0);
  assert.equal(agyFallbackLabel(result),'AGY 사용량 미확인 · 기존 연결 사용');
 }
 // 조회가 실패하거나 던져도 같다.
 for(const probe of [async()=>({ok:false,reason:'logged_out',message:'not logged in'}),async()=>{throw new Error('spawn failed');}]){
  const runtimeDir=tempDir(t);let ran=0;
  assert.equal((await tryAgy3pFirst({...base(runtimeDir),probe,run:async()=>{ran++;return {status:'ok',text:'x'};}})).status,'usage_unknown');assert.equal(ran,0);
 }
 // 주간만 있고 5시간이 없는 실측은 모르는 것이다. 방금 잰 것이라 다시 재지 않는다.
 {
  const runtimeDir=tempDir(t);let probes=0,ran=0;
  recordAgyUsage(runtimeDir,usageOf({threeP:[[0.9,WEEKLY_RESET_3P],null]}),{now:NOW_3P,reserveRatio:0.05});
  assert.deepEqual(agy3pUsageGate(runtimeDir,{now:NOW_3P,reserveRatio:0.05}),{known:false});
  assert.equal((await tryAgy3pFirst({...base(runtimeDir),probe:async()=>{probes++;return {ok:false};},run:async()=>{ran++;return {status:'ok',text:'x'};}})).status,'usage_unknown');
  assert.equal(probes,0);assert.equal(ran,0);
 }
 // 재 보니 3p가 넉넉하다: 그 자리에서 보낸다. 신선한 동안은 다시 재지 않고, TTL이 지나면 보내기 전에 다시 잰다.
 {
  const runtimeDir=tempDir(t),calls=[];let probes=0;
  const input={...base(runtimeDir),timeoutMs:1000,probe:async()=>{probes++;return {ok:true,usage:usageOf({gemini:[[0.28],[0.95]],threeP:[[0.94,WEEKLY_RESET_3P],[0.97,FIVE_HOUR_RESET_3P]]})};},run:async given=>{calls.push(given);return {status:'ok',text:'답',usage};}};
  assert.deepEqual(await tryAgy3pFirst(input),{status:'ok',text:'답',usage,model:'claude-opus-5-5-high'});assert.equal(probes,1);
  assert.deepEqual([calls[0].exe,calls[0].model,calls[0].prompt,calls[0].cwd,calls[0].timeoutMs],['agy.exe','claude-opus-5-5-high','p','C:\\p',1000]);
  assert.deepEqual(agy3pUsageGate(runtimeDir,{now:NOW_3P+AGY_USAGE_TTL_MS-1,reserveRatio:0.05}),{known:true,block:null});
  assert.deepEqual(agy3pUsageGate(runtimeDir,{now:NOW_3P+AGY_USAGE_TTL_MS,reserveRatio:0.05}),{known:false});
  assert.equal((await tryAgy3pFirst({...input,now:()=>NOW_3P+AGY_USAGE_TTL_MS-1})).status,'ok');assert.equal(probes,1);
  assert.equal((await tryAgy3pFirst({...input,now:()=>NOW_3P+AGY_USAGE_TTL_MS})).status,'ok');assert.equal(probes,2);assert.equal(calls.length,3);
 }
 // 낡은 실측을 다시 재지 못하면 보내지 않는다.
 {
  const runtimeDir=tempDir(t);let probes=0,ran=0;
  recordAgyUsage(runtimeDir,usageOf({threeP:[[0.9,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]}),{now:NOW_3P,reserveRatio:0.05});
  const result=await tryAgy3pFirst({...base(runtimeDir),now:()=>NOW_3P+AGY_USAGE_TTL_MS,probe:async()=>{probes++;return {ok:false,reason:'timeout'};},run:async()=>{ran++;return {status:'ok',text:'x'};}});
  assert.equal(result.status,'usage_unknown');assert.equal(probes,1);assert.equal(ran,0);
 }
 // 사전 /usage 실측 대기 중에 취소되면 run을 부르지 않고 즉시 실패(취소)로 끝낸다.
 {
  const runtimeDir=tempDir(t),controller=new AbortController();let ran=0;
  const result=await tryAgy3pFirst({...base(runtimeDir),signal:controller.signal,probe:async()=>{controller.abort();return {ok:true,usage:usageOf({threeP:[[0.9,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]})};},run:async()=>{ran++;return {status:'ok',text:'x'};}});
  assert.deepEqual(result,{status:'failed',model:'claude-opus-5-5-high',message:'취소했습니다.'});assert.equal(ran,0);
 }
});

test('AGY 3p is held back by its own weekly reserve and five-hour floor, and not by the Gemini group',async t=>{
 const attempt=async(groups,extra={})=>{
  const runtimeDir=tempDir(t);let ran=0,probes=0;
  recordAgyUsage(runtimeDir,usageOf(groups),{now:NOW_3P,reserveRatio:0.05});
  const result=await tryAgy3pFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'anthropic',model:'claude-sonnet-5-5',thinking:'medium',taskId:'t1',cwd:'C:\\p',prompt:'p',reserveRatio:0.05,now:()=>NOW_3P,probe:async()=>{probes++;return {ok:false};},run:async()=>{ran++;return {status:'ok',text:'답'};},...extra});
  return {result,ran,probes,runtimeDir};
 };
 const model='claude-sonnet-5-5-medium';
 // 주간 잔여가 예비율 미만이면 주간 리셋까지 넘긴다. 예비율과 같으면 보낸다.
 const weekly=await attempt({threeP:[[0.04,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]});
 assert.deepEqual(weekly.result,{status:'reserve_low',group:'3p',remaining:0.04,recheckAt:WEEKLY_RESET_3P,model});assert.equal(weekly.ran,0);assert.equal(weekly.probes,0);
 assert.equal(agyFailureHead(weekly.result),'AGY 주간 잔여 4%');assert.match(agyFallbackLabel(weekly.result),/^AGY 주간 잔여 4% · 기존 연결 사용 · .+에 다시 확인$/);
 assert.equal((await attempt({threeP:[[0.05,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]})).result.status,'ok');
 // 5시간 잔여가 바닥(10%) 미만이면 주간과 다른 이름으로 넘긴다. 바닥과 같으면 보낸다.
 const low=await attempt({threeP:[[0.9,WEEKLY_RESET_3P],[0.06,FIVE_HOUR_RESET_3P]]});
 assert.deepEqual(low.result,{status:'five_hour_low',group:'3p',remaining:0.06,recheckAt:FIVE_HOUR_RESET_3P,model});assert.equal(low.ran,0);assert.equal(low.probes,0);
 assert.equal(agyFailureHead(low.result),'AGY 5시간 잔여 6%');assert.match(agyFallbackLabel(low.result),/^AGY 5시간 잔여 6% · 기존 연결 사용 · .+에 다시 확인$/);
 assert.equal((await attempt({threeP:[[0.9],[0.09]]})).result.recheckAt,NOW_3P+AGY_USAGE_TTL_MS,'without a reset time the next measurement decides');
 assert.equal(AGY_3P_FIVE_HOUR_FLOOR,0.1);assert.equal((await attempt({threeP:[[0.9],[AGY_3P_FIVE_HOUR_FLOOR]]})).result.status,'ok');
 assert.equal((await attempt({threeP:[[0.9],[0.06]]},{fiveHourFloor:0.05})).result.status,'ok');
 // 5시간 0%는 소진이다.
 const zero=await attempt({threeP:[[0.9,WEEKLY_RESET_3P],[0,FIVE_HOUR_RESET_3P]]});
 assert.deepEqual(zero.result,{status:'exhausted',group:'3p',recheckAt:FIVE_HOUR_RESET_3P,model});assert.equal(zero.ran,0);
 assert.deepEqual((await attempt({threeP:[[0.9],[0]]})).result,{status:'exhausted',group:'3p',recheckAt:NOW_3P+AGY_RETRY_MS,model});
 // 리셋 시각이 지났다고 적힌 0%도 띄우지 않는다.
 const stale=await attempt({threeP:[[0.9],[0,NOW_3P-1]]});
 assert.deepEqual(stale.result,{status:'five_hour_low',group:'3p',remaining:0,recheckAt:NOW_3P+AGY_USAGE_TTL_MS,model});assert.equal(stale.ran,0);assert.equal(agyFailureHead(stale.result),'AGY 5시간 잔여 0%');
 // 주간과 5시간이 함께 낮으면 주간을 먼저 알린다.
 assert.equal((await attempt({threeP:[[0.01,WEEKLY_RESET_3P],[0,FIVE_HOUR_RESET_3P]]})).result.status,'reserve_low');
 // 예비율이 0이어도 주간 0%는 소진으로 막는다.
 const weeklyZero=await attempt({threeP:[[0,WEEKLY_RESET_3P],[0.8,FIVE_HOUR_RESET_3P]]},{reserveRatio:0});
 assert.deepEqual(weeklyZero.result,{status:'exhausted',group:'3p',recheckAt:WEEKLY_RESET_3P,model});assert.equal(weeklyZero.ran,0);
 // Gemini 묶음이 바닥이어도 3p는 간다. 같은 기록에서 Gemini 모델은 막힌다.
 const geminiOut=await attempt({gemini:[[0.01,WEEKLY_RESET_3P],[0,FIVE_HOUR_RESET_3P]],threeP:[[0.9,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]});
 assert.equal(geminiOut.result.status,'ok');assert.equal(geminiOut.ran,1);
 assert.equal(agyWeeklyReserveBlock(geminiOut.runtimeDir,{now:NOW_3P,reserveRatio:0.05,model:'gemini-4-neon-high'})?.group,'gemini');
 // 사유 한마디: 잔여를 모르면 이름만, 다른 사유는 잔여가 실려 와도 그 사유대로.
 assert.equal(agyFailureHead({status:'five_hour_low'}),'AGY 5시간 한도 부족');assert.equal(agyFailureHead({status:'reserve_low'}),'AGY 주간 예비 한도 미만');
 assert.equal(agyFailureHead({status:'exhausted',remaining:0.5}),'AGY 한도 소진');assert.equal(agyFailureHead({status:'usage_unknown'}),'AGY 사용량 미확인');assert.equal(agyFailureHead({status:'something-new'}),'AGY 오류');
});

test('AGY 3p refuses to run without a run function, skips what is not its target without measuring, and remembers an exhausted model like Gemini',async t=>{
 const runtimeDir=tempDir(t);let clock=NOW_3P,probes=0,ran=0,next={status:'ok',text:'답'};
 const base={enabled:true,exe:'agy.exe',runtimeDir,provider:'anthropic',model:'claude-opus-5-5',thinking:'high',taskId:'t1',cwd:'C:\\p',prompt:'p',reserveRatio:0.05,now:()=>clock,
  probe:async()=>{probes++;return {ok:true,usage:usageOf({threeP:[[0.9,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]})};},run:async()=>{ran++;return {...next};}};
 for(const change of [{enabled:false},{model:'claude-fable-5-2'},{thinking:'max'},{continuation:true},{taskId:undefined},{cwd:undefined},{provider:'github-copilot'}])assert.deepEqual(await tryAgy3pFirst({...base,...change}),{status:'skipped'},`${Object.keys(change)}=${Object.values(change)}`);
 assert.equal(probes,0);assert.equal(ran,0);
 // run을 받지 못하면 runAgyTurn(agy --print, 명령 허가를 묻지 않는다)으로 내려가지 않고 실패로 돌려준다.
 const {run,...withoutRun}=base;
 const unsafe=await tryAgy3pFirst(withoutRun);
 assert.deepEqual([unsafe.status,unsafe.model],['failed','claude-opus-5-5-high']);assert.match(unsafe.message,/run/);
 assert.equal((await tryAgy3pFirst({...base,run:'runAgyTurn'})).status,'failed');
 assert.deepEqual(await tryAgy3pFirst({...base,exe:null}),{status:'missing',model:'claude-opus-5-5-high',message:'실행 파일을 찾지 못했습니다.'});
 assert.equal(probes,0);assert.equal(ran,0);
 // 실행이 한도 소진으로 끝나면 그 모델을 5분 건너뛰고(수준이 달라도), 답을 받으면 잊는다.
 next={status:'exhausted',message:EXHAUSTED_TEXT};
 const first=await tryAgy3pFirst(base);assert.equal(first.status,'exhausted');assert.equal(first.recheckAt,clock+AGY_RETRY_MS);assert.equal(ran,1);assert.equal(probes,1);
 assert.deepEqual(await tryAgy3pFirst({...base,thinking:'low'}),{status:'exhausted',model:'claude-opus-5-5-low',recheckAt:clock+AGY_RETRY_MS});assert.equal(ran,1);
 next={status:'ok',text:'답'};
 assert.equal((await tryAgy3pFirst({...base,model:'claude-sonnet-5-5'})).status,'ok');assert.equal(ran,2);
 clock+=AGY_RETRY_MS+1;
 assert.equal((await tryAgy3pFirst(base)).status,'ok');assert.equal(ran,3);assert.equal(probes,2,'the measurement had gone stale and was taken again');
 assert.equal(agyBlockedUntil(runtimeDir,'claude-opus-5-5-high',clock,0.05),null);
 assert.deepEqual(await tryAgy3pFirst({...base,run:()=>{throw new Error('boom');}}),{status:'failed',model:'claude-opus-5-5-high',message:'boom'});

 // 단발 검토용 tryAgy3pReview는 run 필수, xhigh->high 매핑, enabled/exe/3p 게이트·소진 기억을 모두 지킨다.
 const reviewDir=tempDir(t),reviewCalls=[];let reviewClock=NOW_3P,reviewNext={status:'ok',text:'결론: 이상 없음',usage};
 const reviewBase={enabled:true,exe:'agy.exe',runtimeDir:reviewDir,provider:'anthropic',model:'claude-opus-5-5',thinking:'xhigh',prompt:'검토',reserveRatio:0.05,now:()=>reviewClock,probe:async()=>({ok:false,reason:'failed'}),run:async input=>{reviewCalls.push(input);return {...reviewNext};}};
 assert.deepEqual(await tryAgy3pReview({...reviewBase,enabled:false}),{status:'skipped'});
 assert.deepEqual(await tryAgy3pReview({...reviewBase,model:'claude-fable-5-2'}),{status:'skipped'});
 assert.equal((await tryAgy3pReview({...reviewBase,run:undefined})).status,'failed','must refuse to run without an explicit runner');
 assert.equal((await tryAgy3pReview({...reviewBase,exe:null})).status,'missing');
 assert.equal((await tryAgy3pReview(reviewBase)).status,'usage_unknown');
 recordAgyUsage(reviewDir,usageOf({threeP:[[0.04,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]}),{now:reviewClock,reserveRatio:0.05});
 assert.equal((await tryAgy3pReview(reviewBase)).status,'reserve_low');
 recordAgyUsage(reviewDir,usageOf({threeP:[[0.9,WEEKLY_RESET_3P],[0.05,FIVE_HOUR_RESET_3P]]}),{now:reviewClock,reserveRatio:0.05});
 assert.equal((await tryAgy3pReview(reviewBase)).status,'five_hour_low');
 recordAgyUsage(reviewDir,usageOf({threeP:[[0.9,WEEKLY_RESET_3P],[0.9,FIVE_HOUR_RESET_3P]]}),{now:reviewClock,reserveRatio:0.05});
 const reviewOk=await tryAgy3pReview(reviewBase);
 assert.equal(reviewOk.status,'ok');assert.equal(reviewOk.model,'claude-opus-5-5-high');assert.equal(reviewOk.thinking,'high');assert.equal(reviewCalls[0].model,'claude-opus-5-5-high');
 reviewNext={status:'exhausted',message:EXHAUSTED_TEXT};
 const reviewEx=await tryAgy3pReview(reviewBase);
 assert.equal(reviewEx.status,'exhausted');assert.equal(reviewEx.recheckAt,reviewClock+AGY_RETRY_MS);
 const callsBefore=reviewCalls.length;
 assert.equal((await tryAgy3pReview({...reviewBase,thinking:'medium'})).status,'exhausted');assert.equal(reviewCalls.length,callsBefore);
});

test('a usage refresh aimed at the 3p group measures even when the Gemini group is fresh, without measuring a plan that has no 3p group on every call',async t=>{
 const runtimeDir=tempDir(t),geminiOnly=usageOf({gemini:[[0.9],[0.9]]});let clock=NOW_3P,probes=0;
 recordAgyUsage(runtimeDir,geminiOnly,{now:NOW_3P,reserveRatio:0.2});
 const refresh=options=>refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir,reserveRatio:0.2,now:()=>clock,probe:async()=>{probes++;return {ok:true,usage:geminiOnly};},...options});
 // 묶음을 짚지 않으면 전과 같다: Gemini가 신선하니 재지 않는다.
 assert.equal(refresh({}),null);assert.equal(refresh({group:'gemini'}),null);assert.equal(probes,0);
 await refresh({group:'3p'});assert.equal(probes,1);
 // 재어도 3p 기록이 생기지 않는 요금제: 간격 안에서는 다시 재지 않고, force는 간격을 넘는다.
 assert.equal(readAgyWeeklyQuota(runtimeDir,{now:clock,group:'3p'}).known,false);
 clock=NOW_3P+10_000;assert.equal(refresh({group:'3p'}),null);assert.equal(probes,1);
 await refresh({group:'3p',force:true});assert.equal(probes,2);
 clock+=AGY_USAGE_TTL_MS-1;assert.equal(refresh({group:'3p'}),null);assert.equal(probes,2);
 clock+=1;await refresh({group:'3p'});assert.equal(probes,3);
 // 3p가 기록되는 요금제는 신선한 동안 짚어 물어도 재지 않는다.
 const withThreeP=tempDir(t);let measured=0;
 const refreshThreeP=options=>refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir:withThreeP,reserveRatio:0.05,now:()=>NOW_3P,probe:async()=>{measured++;return {ok:true,usage:usageOf({gemini:[[0.9],[0.9]],threeP:[[0.92],[1]]})};},...options});
 await refreshThreeP({group:'3p'});assert.equal(measured,1);assert.equal(readAgyWeeklyQuota(withThreeP,{now:NOW_3P,group:'3p'}).remaining,0.92);
 assert.equal(refreshThreeP({group:'3p'}),null);assert.equal(refreshThreeP({}),null);assert.equal(measured,1);
 // 묶음을 짚지 않은 조회는 전처럼 간격으로 거르지 않는다: 기록이 하나도 없으면 부를 때마다 잰다.
 const empty=tempDir(t);let failed=0;
 const refreshEmpty=()=>refreshAgyUsageInBackground({exe:'agy.exe',runtimeDir:empty,now:()=>NOW_3P,probe:async()=>{failed++;return {ok:false,reason:'logged_out'};}});
 await refreshEmpty();await refreshEmpty();assert.equal(failed,2);
 // ensureAgyUsage는 재는 것이 끝나기를 기다려 그 묶음의 상태를 돌려준다. 조회 시간 제한은 위임 실행이 기다릴 만큼만 둔다.
 const waited=tempDir(t),given=[];
 const state=await ensureAgyUsage({exe:'agy.exe',runtimeDir:waited,group:'3p',reserveRatio:0.05,now:()=>NOW_3P,probe:async input=>{given.push(input);return {ok:true,usage:usageOf({threeP:[[0.5,WEEKLY_RESET_3P],[0.4,FIVE_HOUR_RESET_3P]]})};}});
 assert.deepEqual([state.known,state.group,state.remaining,state.fiveHourRemaining,state.stale,state.blocked],[true,'3p',0.5,0.4,false,false]);
 assert.deepEqual([given.length,given[0].exe,given[0].timeoutMs],[1,'agy.exe',AGY_USAGE_WAIT_MS]);assert.equal(AGY_USAGE_WAIT_MS,30_000);
 assert.equal((await ensureAgyUsage({exe:null,runtimeDir:tempDir(t),group:'3p',probe:async()=>{throw new Error('must not run');}})).known,false);
});

test('agyPaidFallbackBlocked and tryAgyFirst block Gemini minimal on paid Google/Vertex providers when agyFirst is enabled',async t=>{
 // 유료 종량제 Google/Vertex + Gemini + minimal 조합은 차단(공급자 미지정 시 model 접두사에서 추출).
 for(const spec of [
  {enabled:true,provider:'google-vertex',model:'gemini-3.5-flash',thinking:'minimal'},
  {enabled:true,provider:'google',model:'gemini-helium',thinking:'minimal'},
  {enabled:true,provider:undefined,model:'google-vertex/gemini-3.5-flash',thinking:'minimal'},
  {enabled:true,provider:'',model:'google/gemini-3.5-flash-lite',thinking:'MINIMAL'},
  {enabled:true,provider:'google-vertex',model:'google-vertex/Gemini-3.6-Flash',thinking:' minimal '},
 ])assert.equal(agyPaidFallbackBlocked(spec),true,JSON.stringify(spec));

 // agyFirst 비활성(또는 생략), 비종량제(Copilot)/외부 게이트웨이, low 이상, max, 비-Gemini 모델은 차단하지 않는다.
 for(const spec of [
  {provider:'google-vertex',model:'gemini-3.5-flash',thinking:'minimal'},
  {enabled:false,provider:'google-vertex',model:'gemini-3.5-flash',thinking:'minimal'},
  {enabled:true,provider:'github-copilot',model:'gemini-3.5-flash',thinking:'minimal'},
  {enabled:true,provider:'openrouter',model:'gemini-3.5-flash',thinking:'minimal'},
  {enabled:true,provider:undefined,model:'gemini-3.5-flash',thinking:'minimal'},
  {enabled:true,provider:'google-vertex',model:'gemini-3.5-flash',thinking:'low'},
  {enabled:true,provider:'google-vertex',model:'gemini-4-neon',thinking:'max'},
  {enabled:true,provider:'anthropic',model:'claude-opus-5-5',thinking:'minimal'},
 ])assert.equal(agyPaidFallbackBlocked(spec),false,JSON.stringify(spec));

 const label=agyFallbackBlockedLabel({thinking:'minimal'});
 const err=agyFallbackBlockedError({model:'google-vertex/gemini-3.5-flash',thinking:'minimal'});
 assert.match(label,/low 이상/);assert.match(label,/routing\.agyFirst/);
 assert.match(err,/gemini-3\.5-flash minimal/);assert.match(err,/low 이상/);assert.match(err,/routing\.agyFirst/);

 const runtimeDir=tempDir(t);let spawned=0;
 const run=async()=>{spawned++;return {status:'ok',text:'never',usage};};
 const blocked=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-3.5-flash',thinking:'minimal',prompt:'p',run});
 assert.equal(blocked.status,'blocked');assert.equal(blocked.model,'gemini-3.5-flash');assert.equal(blocked.thinking,'minimal');
 assert.match(blocked.message,/low 이상/);assert.match(blocked.message,/routing\.agyFirst/);
 const prefixBlocked=await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:undefined,model:'google-vertex/gemini-3.5-flash',thinking:'minimal',prompt:'p',run});
 assert.equal(prefixBlocked.status,'blocked');assert.equal(prefixBlocked.model,'gemini-3.5-flash');
 assert.deepEqual(await tryAgyFirst({enabled:false,exe:'agy.exe',runtimeDir,provider:'google-vertex',model:'gemini-3.5-flash',thinking:'minimal',prompt:'p',run}),{status:'skipped'});
 assert.deepEqual(await tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir,provider:'github-copilot',model:'gemini-3.5-flash',thinking:'minimal',prompt:'p',run}),{status:'skipped'});
 assert.equal(spawned,0);
});
