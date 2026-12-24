// AGY(Antigravity) CLI를 비대화 모드로 한 번 실행해 구독 로그인의 할당량으로 Gemini를 쓴다.
// 답을 받지 못하면 사유만 돌려준다. 다른 연결(Copilot, Vertex)로 넘기는 일은 부르는 쪽이 한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {withSyncFileLock} from './file-lock.mjs';

// AGY의 모델 이름은 '모델-추론수준'이고 수준은 이 넷이다(agy models, 1.6.1. gemini-helium도 같다). 없는 조합은 AGY가 바로 거절한다.
const AGY_LEVELS=['low','medium','high','xhigh'];
export const agyModelId=(model,thinking)=>/^gemini-/.test(model??'')&&AGY_LEVELS.includes(thinking)?`${model}-${thinking}`:null;
const baseModel=id=>id.replace(/-(?:low|medium|high|xhigh)$/,'');
// AGY로 먼저 보내는 연결은 Google의 연결과 Copilot이다. 다른 게이트웨이로 고른 Gemini는 그 연결의 것으로 둔다.
const AGY_FIRST_PROVIDERS=['google-vertex','google','github-copilot'];
// routing.agyFirst가 켜져 있을 때 AGY 미지원 추론 수준(minimal)이 무음으로 유료 종량제 Google/Vertex API로 이탈하지 않도록 차단한다.
const AGY_PAID_GEMINI_PROVIDERS=new Set(['google-vertex','google']);
const AGY_BLOCKED_PAID_THINKING=new Set(['minimal']);
function splitModelSpec(model){
 const raw=String(model??'').trim();
 const slash=raw.lastIndexOf('/');
 if(slash>0)return {prefix:raw.slice(0,slash).trim().toLowerCase(),id:raw.slice(slash+1).trim().toLowerCase()};
 return {prefix:'',id:raw.toLowerCase()};
}
export function agyPaidFallbackBlocked({enabled=false,provider,model,thinking}={}){
 if(!enabled)return false;
 const {prefix,id}=splitModelSpec(model);
 const effectiveProvider=String(provider??'').trim().toLowerCase()||prefix;
 if(!AGY_PAID_GEMINI_PROVIDERS.has(effectiveProvider))return false;
 if(!/^gemini-/.test(id))return false;
 return AGY_BLOCKED_PAID_THINKING.has(String(thinking??'').trim().toLowerCase());
}
export function agyFallbackBlockedLabel({thinking='minimal'}={}){
 const level=String(thinking||'minimal').trim().toLowerCase();
 return `AGY 미지원 추론 수준(${level}) · 유료 Vertex/Google 폴백 차단 (low 이상 권장 · routing.agyFirst: false)`;
}
export function agyFallbackBlockedError({model,thinking='minimal'}={}){
 const level=String(thinking||'minimal').trim().toLowerCase();
 const {id}=splitModelSpec(model);
 const target=[id||model,level].filter(Boolean).join(' ');
 return `AGY 미지원 추론 수준(${level}) · 유료 Vertex/Google 폴백 차단${target?` [${target}]`:''} — AGY 구독이 켜진 상태(routing.agyFirst)에서는 ${level} 추론 수준을 유료 Vertex/Google API로 자동 폴백하지 않습니다. 추론 수준을 low 이상으로 올리세요(routing.agyFirst: false는 모든 Gemini 호출을 유료 API로 전환하므로 주의).`;
}
// AGY 구독의 3p 묶음(Claude·GPT) 대상은 Anthropic 연결의 Opus·Sonnet 5.5 새 위임 실행(읽기 전용 포함)이다.
// 2026-12-11 실측(agy 1.5.28): agy acp의 claude-opus-5-5-high는 readOnly(mode:'plan'+default-deny)에서 run_command를 거절하고 작업 폴더 파일을 건드리지 않았다(AGY 무확인 계획 파일 등 AGY 자체 제한은 Gemini readOnly와 동일).
// AGY CLI(1.5.28 실측)는 Opus·Sonnet 5.5에 low·medium·high만 제공하므로, Claude Code CLI가 불가해 AGY 3p로 넘어올 때 xhigh는 high로 매핑한다(max는 제외).
// 앞 대화에 기대는 실행(continuation)과 Fable은 대상이 아니다. Opus·Sonnet 5.6은 agy 1.6.1이 'invalid model selection'으로 거절해(2026-12-22 실측) 넣지 않는다.
const AGY_3P_MODEL=/^claude-(?:opus|sonnet)-5-5$/;
const AGY_3P_LEVELS={low:'low',medium:'medium',high:'high',xhigh:'high'};
export const isAgy3pModel=model=>AGY_3P_MODEL.test(model??'');
export const agy3pThinking=thinking=>AGY_3P_LEVELS[thinking]??null;
export const agy3pModelId=({provider,model,thinking,taskId,cwd,continuation}={})=>{
 const level=agy3pThinking(thinking);
 return provider==='anthropic'&&AGY_3P_MODEL.test(model??'')&&level&&Boolean(taskId)&&Boolean(cwd)&&!continuation?`${model}-${level}`:null;
};
export const agy3pReviewModelId=({provider,model,thinking}={})=>{
 const level=agy3pThinking(thinking);
 return provider==='anthropic'&&AGY_3P_MODEL.test(model??'')&&level?`${model}-${level}`:null;
};

const isFile=file=>fs.statSync(file,{throwIfNoEntry:false})?.isFile()===true;
// AGY 실행 파일. 환경변수, 설정의 agyExe, 설치기가 두는 자리, PATH 순서로 찾는다.
// 직접 적은 경로가 없으면 PATH로 넘어가지 않고 없음으로 본다. 적은 것과 다른 프로그램이 조용히 실행되지 않게.
export function agyExecutable({env=process.env,configured}={}){
 const explicit=env.ADE_AGY_EXE||configured;
 if(explicit)return isFile(explicit)?explicit:null;
 const name=process.platform==='win32'?'agy.exe':'agy';
 const installed=env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'agy','bin',name);
 if(installed&&isFile(installed))return installed;
 for(const dir of String(env.PATH??env.Path??'').split(path.delimiter).filter(Boolean)){const candidate=path.join(dir,name);if(isFile(candidate))return candidate;}
 return null;
}

// AGY는 구독 로그인이 없으면 Google 기본 자격(서비스 계정)으로 넘어가 Vertex 요금으로 돈다(2026-11-24·26 로그의 "authenticated via adc").
// ADE의 .env가 실은 그 자격과 다른 공급자의 키, AGY_ACP_* 오버라이드(키링 로그인 은폐 방지, Orca 참고)를 빼고 띄워
// 로그인이 풀렸을 때는 실패해서 다음 연결로 넘어가게 한다.
// gcloud가 사용자 폴더에 둔 기본 자격 파일은 이것으로 막지 못한다(doctor가 알린다).
// AGY_CLI_DISABLE_AUTO_UPDATE=true: 비대화·백그라운드 호출이 주기적 자동 업데이트 데몬을 띄우며 Windows Terminal 창을 깜빡이는 것을 막는다.
const WITHHELD=/^(?:GOOGLE_|GCLOUD_|CLOUDSDK_|GEMINI_API_KEY$|ANTHROPIC_|OPENAI_|ADE_MCP_TOOL_|AGY_ACP_|AGY_CLI_DISABLE_AUTO_UPDATE$)/i;
export const agyEnvironment=(base=process.env)=>({...Object.fromEntries(Object.entries(base).filter(([name])=>!WITHHELD.test(name))),AGY_CLI_DISABLE_AUTO_UPDATE:'true'});

// AGY가 한 번 저장한 gemini-api-key·agent-platform 인증 방식을 cache/acp-auth-state.json에 남겨
// 이후 Google 구독 세션까지 덮어쓰는 사례(Orca #56912)를 막기 위해, 해당 오버라이드만 비파괴 백업으로 비운다.
const ACP_AUTH_STATE_MAX_BYTES=4096;
const STALE_ACP_AUTH_METHODS=new Set(['gemini-api-key','agent-platform']);
export function clearStaleAgyAuthState({env=process.env,filePath}={}){
 let target=filePath;
 if(!target){
  const home=env.USERPROFILE||env.HOME||(env===process.env?os.homedir():'');
  if(!home)return false;
  target=path.join(home,'.gemini','antigravity-cli','cache','acp-auth-state.json');
 }
 try{
  const stat=fs.lstatSync(target);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>ACP_AUTH_STATE_MAX_BYTES)return false;
  const parsed=JSON.parse(fs.readFileSync(target,'utf8').replace(/^\uFEFF/,''));
  if(typeof parsed?.methodId!=='string'||!STALE_ACP_AUTH_METHODS.has(parsed.methodId))return false;
  const backup=`${target}.bak`;
  fs.renameSync(target,backup);
  return true;
 }catch{return false;}
}

// 한도 소진은 "transport error (ResourceExhausted, HTTP 429): Resource has been exhausted (e.g. check quota).: RESOURCE_EXHAUSTED (code 429)" 꼴이다(2026-11-26 구독 로그인 세션의 로그).
// 비대화 모드의 결과에 같은 글이 실리는지는 실제 소진으로 확인하지 못했다. 숫자 429나 quota 같은 낱말은 다른 오류에도 나와서 상태 이름만 본다.
const EXHAUSTED=/RESOURCE_EXHAUSTED|ResourceExhausted/;
const UNSUPPORTED=/invalid model selection/i;
const LOGGED_OUT=/not logged in/i;
const TIMED_OUT=/timed? ?out|deadline exceeded/i;

/** AGY의 stream-json 출력과 종료 코드를 읽는다. {status:'ok',text,usage,durationMs,conversationId} 또는 {status:사유,message}. */
export function readAgyResult(stdout,stderr='',code=0){
 let result;
 for(const line of stdout.split('\n')){if(!line.trim())continue;try{const event=JSON.parse(line);if(event.event==='result')result=event.result;}catch{}}
 const succeeded=result?.status==='SUCCESS',denied=(result?.denied_actions??[]).map(action=>action.display_name||action.action);
 if(succeeded&&result.response?.trim())return {status:'ok',text:result.response,usage:result.usage,durationMs:Math.round((result.duration_seconds??0)*1000),conversationId:result.conversation_id,...(denied.length?{deniedActions:denied}:{})};
 // 비대화 모드는 허가를 물을 수 없어 허가가 필요한 도구를 거절하고, 모델이 그 뒤에 답을 내지 않으면 SUCCESS에 빈 답으로 끝난다.
 if(succeeded&&denied.length)return {status:'denied',message:`허가가 필요한 도구(${denied.join(', ')})를 쓰려다 거절돼 답을 내지 못했습니다.`};
 if(succeeded)return {status:'empty',message:'빈 답을 냈습니다.'};
 const message=String(result?.error||stderr.trim()||`결과 없이 끝났습니다(종료 코드 ${code}).`).slice(0,2000);
 return {status:UNSUPPORTED.test(message)?'unsupported':LOGGED_OUT.test(message)?'logged_out':EXHAUSTED.test(message)?'exhausted':TIMED_OUT.test(message)?'timeout':'failed',message};
}

export const AGY_TIMEOUT_MS=480_000;
// AGY의 자체 시간 제한(--print-timeout)이 듣지 않을 때 바깥에서 끊기까지 더 기다리는 시간.
const KILL_GRACE_MS=15_000;
// 끊은 뒤 프로세스가 실제로 끝나기를 기다리는 시간. 부르는 쪽이 곧바로 같은 폴더에서 다음 일을 시작하기 때문이다.
const EXIT_WAIT_MS=5_000;

/**
 * AGY에 지시 하나를 보내고 답을 받는다. 지시는 명령줄 길이 제한이 없는 표준 입력(stream-json)으로 보낸다.
 * cwd를 주지 않으면 넘긴 글만 보고 답하는 호출로 보고, 빈 임시 폴더에서 폴더 밖 접근과 슬래시 명령 해석을 끄고 돌린다.
 * onStep은 진행 중에 나오는 단계(step_update)를 하나씩 받는다.
 * 실패도 값으로 돌려주며 거절(reject)하지 않는다.
 */
export function runAgyTurn({exe,model,prompt,cwd,onStep,timeoutMs=AGY_TIMEOUT_MS,graceMs=KILL_GRACE_MS,exitWaitMs=EXIT_WAIT_MS,env=process.env,signal,spawnImpl=spawn}){
 return new Promise(resolve=>{
  if(signal?.aborted)return resolve({status:'failed',message:'취소했습니다.'});
  let isolated,child,done=false,stopped,stdout='',stderr='',unread='',timer;
  const readSteps=chunk=>{
   const lines=(unread+chunk).split('\n');unread=lines.pop();
   for(const line of lines){if(!line.trim())continue;let event;try{event=JSON.parse(line);}catch{continue;}if(event.event==='step_update'&&event.step_update)try{onStep(event.step_update);}catch{}}
  };
  const finish=value=>{
   if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
   if(!isolated)return resolve(value);
   // 막 끝낸 프로세스가 폴더를 놓기 전에는 Windows가 삭제를 거절한다. 몇 번 다시 해 보고, 그래도 안 되면 임시 폴더에 남긴다.
   fs.rm(isolated,{recursive:true,force:true,maxRetries:5,retryDelay:200},()=>resolve(value));
  };
  // AGY는 언어 서버를 자식으로 띄우므로 Windows에서는 프로세스 트리째 끝낸다.
  const stop=()=>{
   if(process.platform!=='win32'||!child?.pid)return child?.kill();
   try{spawnImpl('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on?.('error',()=>child.kill());}catch{child.kill();}
  };
  // 취소와 시간 제한: 프로세스 트리를 끊고, 끝난 것을 확인하거나 exitWaitMs가 지나면 정해 둔 값으로 끝낸다.
  const stopWith=value=>{if(done||stopped)return;stopped=value;clearTimeout(timer);stop();timer=setTimeout(()=>finish(value),exitWaitMs);};
  const abort=()=>stopWith({status:'failed',message:'취소했습니다.'});
  try{
   clearStaleAgyAuthState({env});
   isolated=cwd?null:fs.mkdtempSync(path.join(os.tmpdir(),'ade-agy-'));
   const args=['--model',model,'--input-format','stream-json','--output-format','stream-json','--print-timeout',`${Math.ceil(timeoutMs/1000)}s`,
    ...(isolated?['--disable-slash-commands','--settings',JSON.stringify({allowNonWorkspaceAccess:false})]:[]),'--print',''];
   child=spawnImpl(exe,args,{cwd:cwd??isolated,env:agyEnvironment(env),windowsHide:true});
  }catch(error){return finish({status:'failed',message:error.message});}
  signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>stopWith({status:'timeout',message:`${Math.round(timeoutMs/1000)}초 안에 답하지 않았습니다.`}),timeoutMs+graceMs);
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',chunk=>{stdout+=chunk;if(onStep&&!done&&!stopped)readSteps(chunk);});child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.on('error',error=>finish(stopped??{status:'failed',message:error.message}));
  child.on('close',code=>finish(stopped??readAgyResult(stdout,stderr,code)));
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify({event:'user',message:{content:prompt}})+'\n');
 });
}

// RESOURCE_EXHAUSTED는 잠깐의 요청 제한과 구독 한도를 가리지 않는다. 처음에는 5분 뒤에 실제 요청 하나로 다시 확인하고,
// 그 확인도 막히면 구독 한도로 보고 한 시간씩 건너뛴다. 답을 받으면 기록을 지운다. AGY는 풀리는 시각을 알려 주지 않는다.
// 주간 잔여 한도(_weekly)는 `agy -p /usage --output-format json`으로 실측해 reserveRatio(기본 0.2) 미만이면 reset_time까지 인계한다.
export const AGY_RETRY_MS=300_000,AGY_RECHECK_MS=3_600_000,AGY_USAGE_TTL_MS=300_000,DEFAULT_RESERVE_RATIO=0.2;
const quotaFile=runtimeDir=>path.join(runtimeDir,'agy-quota.json');
function readQuota(runtimeDir){
 try{const value=JSON.parse(fs.readFileSync(quotaFile(runtimeDir),'utf8'));return value&&typeof value==='object'&&!Array.isArray(value)?value:{};}catch{return {};}
}
// 검토 비서와 워커가 함께 쓰는 파일이라, 읽는 쪽이 쓰다 만 내용을 보지 않도록 임시 파일에 쓰고 바꿔치기한다.
function writeQuota(runtimeDir,quota){
 fs.mkdirSync(runtimeDir,{recursive:true});
 const file=quotaFile(runtimeDir),draft=`${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
 fs.writeFileSync(draft,JSON.stringify(quota,null,1));
 try{fs.renameSync(draft,file);}catch(error){fs.rmSync(draft,{force:true});throw error;}
}
export function agyQuotaGroup(model){
 const id=String(model??'').trim();
 if(!id)return 'all';
 if(/^(?:google\/)?(?:gemini|gemma)-|^tab_/i.test(id))return 'gemini';
 if(/^(?:anthropic\/|openai\/)?(?:claude-|gpt-|o[134](?:-|$))/i.test(id))return '3p';
 return 'all';
}

function extractGroupBuckets(group){
 const buckets=Array.isArray(group?.buckets)?group.buckets:[];
 const pick=matcher=>{
  const bucket=buckets.find(matcher);
  if(!bucket||typeof bucket.remaining_fraction!=='number'||!Number.isFinite(bucket.remaining_fraction))return null;
  const resetAt=bucket.reset_time?Date.parse(bucket.reset_time):NaN;
  return {remaining:Math.max(0,Math.min(1,bucket.remaining_fraction)),resetAt:Number.isFinite(resetAt)&&resetAt>0?resetAt:null,resetTime:bucket.reset_time||null};
 };
 const weekly=pick(bucket=>bucket?.window==='weekly'||/-weekly$/i.test(bucket?.id??''));
 const fiveHour=pick(bucket=>bucket?.window==='5h'||/-5h$/i.test(bucket?.id??''));
 return weekly||fiveHour?{weekly,fiveHour}:null;
}

export function parseAgyUsage(stdout){
 let data;
 try{data=JSON.parse(String(stdout??''));}catch{return null;}
 const groupsList=data?.command?.data?.groups;
 if(!Array.isArray(groupsList))return null;
 const groups={};
 for(const group of groupsList){
  const parsed=extractGroupBuckets(group);
  if(!parsed)continue;
  const buckets=Array.isArray(group?.buckets)?group.buckets:[];
  const isGemini=/^gemini/i.test(group?.name??'')||buckets.some(bucket=>/^gemini-/i.test(bucket?.id??''));
  const is3p=/(?:claude|gpt|3p)/i.test(group?.name??'')||buckets.some(bucket=>/^3p-/i.test(bucket?.id??''));
  if(isGemini&&!groups.gemini)groups.gemini=parsed;
  else if(is3p&&!groups['3p'])groups['3p']=parsed;
 }
 if(!groups.gemini&&!groups['3p'])return null;
 return {weekly:groups.gemini?.weekly??null,fiveHour:groups.gemini?.fiveHour??null,groups};
}
export function probeAgyUsage({exe,env=process.env,timeoutMs=60_000,spawnImpl=spawn}){
 return new Promise(resolve=>{
  if(!exe)return resolve({ok:false,reason:'missing',message:'AGY 실행 파일이 없습니다.'});
  let child,stdout='',stderr='',done=false,timer;
  const finish=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};
  const stop=()=>{
   if(process.platform!=='win32'||!child?.pid)return child?.kill();
   try{spawnImpl('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on?.('error',()=>child.kill());}catch{child.kill();}
  };
  try{child=spawnImpl(exe,['-p','/usage','--output-format','json'],{env:agyEnvironment(env),windowsHide:true});}
  catch(error){return finish({ok:false,reason:error?.code==='ENOENT'?'missing':'failed',message:error.message});}
  timer=setTimeout(()=>{stop();finish({ok:false,reason:'timeout',message:'AGY /usage 조회 시간 초과'});},timeoutMs);
  child.stdout?.setEncoding('utf8');child.stderr?.setEncoding('utf8');
  child.stdout?.on('data',chunk=>{stdout+=chunk;});child.stderr?.on('data',chunk=>{stderr+=chunk;});
  child.on('error',error=>finish({ok:false,reason:error?.code==='ENOENT'?'missing':'failed',message:error.message}));
  child.on('close',code=>{
   const usage=parseAgyUsage(stdout);
   if(usage)return finish({ok:true,usage});
   let jsonError='';
   try{const parsed=JSON.parse(String(stdout??''));const raw=parsed?.error||parsed?.result?.error;if(typeof raw==='string')jsonError=raw.trim();}catch{}
   const stderrText=stderr.trim();
   const rawMessage=String(jsonError||stderrText||`AGY /usage 파싱 실패(종료 코드 ${code})`);
   const reason=(LOGGED_OUT.test(jsonError)||LOGGED_OUT.test(stderrText))?'logged_out':'failed';
   finish({ok:false,reason,message:rawMessage.slice(0,500)});
  });
  child.stdin?.end?.();
 });
}
function buildGroupEntry(groupUsage,{now,reserveRatio}){
 const weekly=groupUsage?.weekly,fiveHour=groupUsage?.fiveHour;
 if(!weekly&&!fiveHour)return null;
 const remaining=typeof weekly?.remaining==='number'&&Number.isFinite(weekly.remaining)?weekly.remaining:null;
 const fiveHourRemaining=typeof fiveHour?.remaining==='number'&&Number.isFinite(fiveHour.remaining)?fiveHour.remaining:null;
 if(remaining===null&&fiveHourRemaining===null)return null;
 const belowReserve=remaining!==null&&reserveRatio>0&&remaining<reserveRatio;
 const recheckAt=belowReserve?(weekly.resetAt&&weekly.resetAt>now?weekly.resetAt:now+AGY_RECHECK_MS):null;
 return {
  remaining,
  fiveHourRemaining,
  resetAt:weekly?.resetAt??null,
  fiveHourResetAt:fiveHour?.resetAt??null,
  checkedAt:now,
  reserveRatio,
  belowReserve,
  ...(recheckAt?{recheckAt}:{}),
 };
}

export function recordAgyUsage(runtimeDir,usage,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO}={}){
 if(!usage||typeof usage!=='object')return null;
 const incoming=usage.groups&&typeof usage.groups==='object'?usage.groups:(usage.weekly||usage.fiveHour?{gemini:{weekly:usage.weekly??null,fiveHour:usage.fiveHour??null}}:null);
 if(!incoming)return null;
 const entries={};
 for(const groupKey of ['gemini','3p']){
  const built=buildGroupEntry(incoming[groupKey],{now,reserveRatio});
  if(built)entries[groupKey]=built;
 }
 if(!Object.keys(entries).length)return null;
 return withSyncFileLock(quotaFile(runtimeDir),()=>{
  const quota=readQuota(runtimeDir);
  const existingGroups=quota._groups&&typeof quota._groups==='object'&&!Array.isArray(quota._groups)?quota._groups:{};
  quota._groups={...existingGroups,...entries};
  if(entries.gemini&&typeof entries.gemini.remaining==='number')quota._weekly=entries.gemini;
  writeQuota(runtimeDir,quota);
  return entries.gemini??entries['3p']??null;
 });
}

function rawGroupEntry(quota,group){
 const fromGroups=quota._groups&&typeof quota._groups==='object'&&!Array.isArray(quota._groups)?quota._groups[group]:null;
 const grouped=fromGroups&&typeof fromGroups==='object'?fromGroups:null;
 if(group!=='gemini')return grouped;
 const legacy=quota._weekly&&typeof quota._weekly==='object'?quota._weekly:null;
 if(!grouped)return legacy;
 if(!legacy)return grouped;
 return (legacy.checkedAt??0)>(grouped.checkedAt??0)?legacy:grouped;
}

function evaluateGroupWeekly(entry,group,{now,reserveRatio}){
 if(!entry||typeof entry!=='object'||typeof entry.remaining!=='number')return {known:false,blocked:false,stale:true,group};
 const below=reserveRatio>0&&entry.remaining<reserveRatio;
 const recheckAt=entry.recheckAt||(below?(entry.resetAt&&entry.resetAt>now?entry.resetAt:entry.checkedAt+AGY_RECHECK_MS):null);
 const blocked=below&&recheckAt>now;
 const expired=below&&recheckAt<=now;
 const stale=expired||!entry.checkedAt||(now-entry.checkedAt>=AGY_USAGE_TTL_MS);
 return {known:true,blocked,stale,group,remaining:entry.remaining,fiveHourRemaining:entry.fiveHourRemaining??null,resetAt:entry.resetAt??null,fiveHourResetAt:entry.fiveHourResetAt??null,checkedAt:entry.checkedAt??0,recheckAt:blocked?recheckAt:null};
}

export function readAgyWeeklyQuota(runtimeDir,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO,model,group}={}){
 const target=group??(model?agyQuotaGroup(model):'gemini');
 const quota=readQuota(runtimeDir);
 if(target==='all'){
  const states=['gemini','3p'].map(key=>evaluateGroupWeekly(rawGroupEntry(quota,key),key,{now,reserveRatio})).filter(s=>s.known);
  if(!states.length)return {known:false,blocked:false,stale:true,group:'all'};
  const blockedStates=states.filter(s=>s.blocked);
  if(blockedStates.length){
   const worst=blockedStates.reduce((a,b)=>a.remaining<=b.remaining?a:b);
   return {...worst,group:'all',recheckAt:Math.max(...blockedStates.map(s=>s.recheckAt??0))};
  }
  const tightest=states.reduce((a,b)=>a.remaining<=b.remaining?a:b);
  return {...tightest,group:'all',stale:states.some(s=>s.stale)};
 }
 return evaluateGroupWeekly(rawGroupEntry(quota,target),target,{now,reserveRatio});
}

export function agyWeeklyReserveBlock(runtimeDir,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO,model,group}={}){
 const state=readAgyWeeklyQuota(runtimeDir,{now,reserveRatio,model,group});
 return state.blocked?{status:'reserve_low',group:state.group,remaining:state.remaining,recheckAt:state.recheckAt}:null;
}

// 5시간 한도가 실측 0%이면 리셋 시각을 알 때는 그 시각까지, 모를 때는 최근 TTL(기본 5분) 동안 헛된 AGY 호출을 막는다.
export function agyFiveHourExhaustedBlock(runtimeDir,{now=Date.now(),model,group,staleMs=AGY_USAGE_TTL_MS}={}){
 const target=group??(model?agyQuotaGroup(model):'gemini');
 const quota=readQuota(runtimeDir);
 const keys=target==='all'?['gemini','3p']:[target];
 let veto=null;
 for(const key of keys){
  const entry=rawGroupEntry(quota,key);
  if(!entry||typeof entry.fiveHourRemaining!=='number'||entry.fiveHourRemaining>0)continue;
  if(!entry.checkedAt)continue;
  const resetAt=typeof entry.fiveHourResetAt==='number'&&entry.fiveHourResetAt>0?entry.fiveHourResetAt:null;
  if(resetAt!==null){
   if(resetAt<=now)continue;
  }else if(now-entry.checkedAt>=staleMs){
   continue;
  }
  const recheckAt=resetAt??(entry.checkedAt+AGY_RETRY_MS);
  if(recheckAt<=now)continue;
  if(!veto||recheckAt>veto.recheckAt)veto={status:'exhausted',group:key,recheckAt};
 }
 return veto;
}
const usageInFlight=new Map(),usageProbedAt=new Map();
/**
 * /usage를 백그라운드로 재서 기록한다. 잴 까닭이 없으면 null을, 재는 중이면 그 약속을 돌려준다.
 * group: 신선한지 볼 묶음. 'all'은 기록이 있는 묶음들로 판단한다. 'gemini'나 '3p'로 짚으면 그 묶음의 기록이 없을 때 다른 묶음이 신선해도 잰다.
 */
export function refreshAgyUsageInBackground({exe,runtimeDir,env=process.env,group='all',reserveRatio=DEFAULT_RESERVE_RATIO,minIntervalMs=AGY_USAGE_TTL_MS,force=false,timeoutMs,now=Date.now,probe=probeAgyUsage}={}){
 if(!exe||!runtimeDir)return null;
 const key=path.resolve(runtimeDir),probeKey=`${key}\n${group}`;
 if(usageInFlight.has(key))return usageInFlight.get(key);
 if(!force){
  const current=readAgyWeeklyQuota(runtimeDir,{now:now(),reserveRatio,group});
  if(current.known&&!current.stale&&now()-current.checkedAt<minIntervalMs)return null;
  // 요금제에 없는 묶음은 재어도 기록이 생기지 않아 위 판정을 늘 지나친다. 묶음을 짚어 물었을 때는 이 프로세스가 마지막으로 잰 시각으로도 걸러, 호출마다 다시 재지 않는다.
  if(group!=='all'&&now()-(usageProbedAt.get(probeKey)??-Infinity)<minIntervalMs)return null;
 }
 usageProbedAt.set(probeKey,now());
 const task=Promise.resolve().then(async()=>{
  const res=await probe({exe,env,...(timeoutMs?{timeoutMs}:{})});
  if(res?.ok&&res.usage)try{return recordAgyUsage(runtimeDir,res.usage,{now:now(),reserveRatio});}catch{return null;}
  return null;
 }).catch(()=>null).finally(()=>{usageInFlight.delete(key);});
 usageInFlight.set(key,task);
 return task;
}
// 위임 실행이 이 조회가 끝나기를 기다리므로 probeAgyUsage의 기본(60초)보다 짧게 둔다. 조회 한 번은 5초쯤 걸린다(2026-12-11 실측 4.6초).
export const AGY_USAGE_WAIT_MS=30_000;
/**
 * 묶음(group)의 /usage 실측이 신선하지 않으면 지금 재서 기록이 끝나기를 기다린다. 잰 뒤의 그 묶음 상태(readAgyWeeklyQuota와 같은 모양)를 돌려준다.
 * 방금 쟀는데도 기록이 없는 묶음은 간격이 지나기 전에는 다시 재지 않는다. 재지 못해도 던지지 않는다.
 */
export async function ensureAgyUsage({exe,runtimeDir,env=process.env,group='all',reserveRatio=DEFAULT_RESERVE_RATIO,timeoutMs=AGY_USAGE_WAIT_MS,now=Date.now,probe=probeAgyUsage}={}){
 await refreshAgyUsageInBackground({exe,runtimeDir,env,group,reserveRatio,timeoutMs,now,probe});
 return readAgyWeeklyQuota(runtimeDir,{now:now(),reserveRatio,group});
}

export const AGY_3P_FIVE_HOUR_FLOOR=0.1;
const measured=value=>typeof value==='number'&&Number.isFinite(value);
/**
 * 3p 묶음의 /usage 실측으로 지금 AGY에 보내도 되는지 본다.
 * {known:false}: 주간·5시간 잔여 중 빠진 것이 있거나 잰 지 AGY_USAGE_TTL_MS가 넘었다. {known:true,block}: block이 null이면 보낸다.
 * block은 주간 잔여가 reserveRatio 미만이면 reserve_low, 5시간 잔여가 0이면 exhausted, fiveHourFloor 미만이면 five_hour_low다.
 */
export function agy3pUsageGate(runtimeDir,{now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO,fiveHourFloor=AGY_3P_FIVE_HOUR_FLOOR}={}){
 const entry=rawGroupEntry(readQuota(runtimeDir),'3p');
 if(!entry||!measured(entry.remaining)||!measured(entry.fiveHourRemaining)||!entry.checkedAt||now-entry.checkedAt>=AGY_USAGE_TTL_MS)return {known:false};
 const block=agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio,group:'3p'})
  ??(entry.remaining<=0?{status:'exhausted',group:'3p',recheckAt:entry.resetAt>now?entry.resetAt:entry.checkedAt+AGY_RETRY_MS}:null)
  ??(entry.fiveHourRemaining===0?agyFiveHourExhaustedBlock(runtimeDir,{now,group:'3p'}):null)
  // 잔여가 낮은 실측은 TTL이 지나 다시 잴 때까지 유효하다. 리셋 시각을 알면 그 시각을 알린다.
  ??(entry.fiveHourRemaining<fiveHourFloor?{status:'five_hour_low',group:'3p',remaining:entry.fiveHourRemaining,recheckAt:entry.fiveHourResetAt>now?entry.fiveHourResetAt:entry.checkedAt+AGY_USAGE_TTL_MS}:null);
 return {known:true,block};
}
export function agyBlockedUntil(runtimeDir,model,now=Date.now(),reserveRatio=DEFAULT_RESERVE_RATIO){
 const quota=readQuota(runtimeDir);
 const modelUntil=quota[baseModel(model)]?.recheckAt;
 const weekly=agyWeeklyReserveBlock(runtimeDir,{now,reserveRatio,model});
 const fiveHour=agyFiveHourExhaustedBlock(runtimeDir,{now,model});
 const until=Math.max(modelUntil>now?modelUntil:0,weekly?.recheckAt>now?weekly.recheckAt:0,fiveHour?.recheckAt>now?fiveHour.recheckAt:0);
 return until>now?until:null;
}
export function rememberAgyExhausted(runtimeDir,model,{now=Date.now(),message}={}){
 return withSyncFileLock(quotaFile(runtimeDir),()=>{
  const quota=readQuota(runtimeDir),key=baseModel(model),strikes=(quota[key]?.strikes??0)+1,recheckAt=now+(strikes>1?AGY_RECHECK_MS:AGY_RETRY_MS);
  quota[key]={recheckAt,strikes,at:new Date(now).toISOString(),...(message?{message}:{})};
  writeQuota(runtimeDir,quota);
  return recheckAt;
 });
}
export function forgetAgyExhausted(runtimeDir,model){
 withSyncFileLock(quotaFile(runtimeDir),()=>{
  const quota=readQuota(runtimeDir),key=baseModel(model);
  if(key in quota){delete quota[key];writeQuota(runtimeDir,quota);}
 });
}

/**
 * 설정이 켜져 있고 AGY가 가질 수 있는 Gemini 모델이면 AGY로 먼저 보낸다. provider는 고른 연결의 Pi 공급자 ID다.
 * 'ok'가 아니면 부르는 쪽이 기존 연결로 보낸다. 'skipped'는 AGY 대상이 아니라는 뜻이고 알릴 것이 없다.
 * 'blocked'는 AGY 미지원 추론 수준(minimal)의 유료 Vertex/Google 자동 폴백 차단이다.
 */
export async function tryAgyFirst({enabled,exe,runtimeDir,provider,model,thinking,prompt,cwd,onStep,timeoutMs,signal,reserveRatio=DEFAULT_RESERVE_RATIO,now=Date.now,run=runAgyTurn}){
 if(agyPaidFallbackBlocked({enabled,provider,model,thinking})){
  return {status:'blocked',model:splitModelSpec(model).id||model,thinking:String(thinking).trim().toLowerCase(),message:agyFallbackBlockedError({model,thinking})};
 }
 const id=agyModelId(model,thinking);
 if(!enabled||!id||!AGY_FIRST_PROVIDERS.includes(provider))return {status:'skipped'};
 if(!exe)return {status:'missing',model:id,message:'실행 파일을 찾지 못했습니다.'};
 try{
  const reserve=agyWeeklyReserveBlock(runtimeDir,{now:now(),reserveRatio,model:id});
  if(reserve)return {...reserve,model:id};
  const fiveHour=agyFiveHourExhaustedBlock(runtimeDir,{now:now(),model:id});
  if(fiveHour)return {...fiveHour,model:id};
  const modelUntil=readQuota(runtimeDir)[baseModel(id)]?.recheckAt;
  if(modelUntil>now())return {status:'exhausted',model:id,recheckAt:modelUntil};
  const result=await run({exe,model:id,prompt,cwd,timeoutMs,signal,...(onStep?{onStep}:{})});
  // 한도 기록을 적지 못해도 이번 답이나 넘김은 그대로 간다.
  try{if(result.status==='exhausted')result.recheckAt=rememberAgyExhausted(runtimeDir,id,{now:now(),message:result.message});else if(result.status==='ok')forgetAgyExhausted(runtimeDir,id);}catch{}
  return {...result,model:id};
 }catch(error){return {status:'failed',model:id,message:error.message};}
}

/**
 * Anthropic 위임 실행을 AGY 구독의 3p 묶음으로 보낸다(Claude Code CLI 1차 실패 후 2차 폴백). 대상이 아니면 'skipped'다(agy3pModelId).
 * 3p가 한도를 다 썼을 때 내는 오류 글은 아직 보지 못했다(2026-12-11). 그래서 보내기 전에 /usage의 3p-weekly·3p-5h 실측으로 막는다:
 * 실측이 없거나 낡았으면 한 번 재 보고, 그래도 없으면 AGY를 띄우지 않고 'usage_unknown'으로 넘긴다.
 * run은 꼭 받는다. runAgyTurn(agy --print)은 명령 허가를 묻지 않아 command-guard가 걸리지 않으므로 기본값으로 두지 않는다.
 */
export async function tryAgy3pFirst({enabled,exe,runtimeDir,provider,model,thinking,taskId,readOnly,continuation,prompt,cwd,onStep,timeoutMs,signal,reserveRatio=DEFAULT_RESERVE_RATIO,fiveHourFloor=AGY_3P_FIVE_HOUR_FLOOR,now=Date.now,run,probe=probeAgyUsage}){
 const id=agy3pModelId({provider,model,thinking,taskId,cwd,readOnly,continuation});
 if(!enabled||!id)return {status:'skipped'};
 if(typeof run!=='function')return {status:'failed',model:id,message:'AGY를 띄울 실행 함수(run)를 받지 못했습니다.'};
 if(!exe)return {status:'missing',model:id,message:'실행 파일을 찾지 못했습니다.'};
 try{
  if(signal?.aborted)return {status:'failed',model:id,message:'취소했습니다.'};
  const gate=()=>agy3pUsageGate(runtimeDir,{now:now(),reserveRatio,fiveHourFloor});
  let usage=gate();
  if(!usage.known){await ensureAgyUsage({exe,runtimeDir,group:'3p',reserveRatio,now,probe});if(signal?.aborted)return {status:'failed',model:id,message:'취소했습니다.'};usage=gate();}
  if(!usage.known)return {status:'usage_unknown',group:'3p',model:id,message:'AGY /usage에서 3p 묶음의 주간·5시간 잔여를 확인하지 못했습니다.'};
  if(usage.block)return {...usage.block,model:id};
  const modelUntil=readQuota(runtimeDir)[baseModel(id)]?.recheckAt;
  if(modelUntil>now())return {status:'exhausted',model:id,recheckAt:modelUntil};
  const result=await run({exe,model:id,prompt,cwd,timeoutMs,signal,...(onStep?{onStep}:{})});
  try{if(result.status==='exhausted')result.recheckAt=rememberAgyExhausted(runtimeDir,id,{now:now(),message:result.message});else if(result.status==='ok')forgetAgyExhausted(runtimeDir,id);}catch{}
  return {...result,model:id};
 }catch(error){return {status:'failed',model:id,message:error.message};}
}

/**
 * 단발 검토 비서처럼 도구가 필요 없는 Anthropic 호출(Opus·Sonnet 5.5)을 AGY 3p 묶음으로 보낸다.
 * run은 꼭 받는다(review-secretary는 격리 임시 폴더에서 ACP readOnly:true로 띄운다. runAgyTurn은 셸 허가를 묻지 않아 기본값으로 두지 않는다).
 */
export async function tryAgy3pReview({enabled,exe,runtimeDir,provider,model,thinking,prompt,timeoutMs,signal,reserveRatio=DEFAULT_RESERVE_RATIO,fiveHourFloor=AGY_3P_FIVE_HOUR_FLOOR,now=Date.now,run,probe=probeAgyUsage}){
 const id=agy3pReviewModelId({provider,model,thinking}),effectiveThinking=agy3pThinking(thinking);
 if(!enabled||!id)return {status:'skipped'};
 if(typeof run!=='function')return {status:'failed',model:id,message:'AGY를 띄울 실행 함수(run)를 받지 못했습니다.'};
 if(!exe)return {status:'missing',model:id,message:'실행 파일을 찾지 못했습니다.'};
 try{
  if(signal?.aborted)return {status:'failed',model:id,message:'취소했습니다.'};
  const gate=()=>agy3pUsageGate(runtimeDir,{now:now(),reserveRatio,fiveHourFloor});
  let usage=gate();
  if(!usage.known){await ensureAgyUsage({exe,runtimeDir,group:'3p',reserveRatio,now,probe});if(signal?.aborted)return {status:'failed',model:id,message:'취소했습니다.'};usage=gate();}
  if(!usage.known)return {status:'usage_unknown',group:'3p',model:id,message:'AGY /usage에서 3p 묶음의 주간·5시간 잔여를 확인하지 못했습니다.'};
  if(usage.block)return {...usage.block,model:id};
  const modelUntil=readQuota(runtimeDir)[baseModel(id)]?.recheckAt;
  if(modelUntil>now())return {status:'exhausted',model:id,recheckAt:modelUntil};
  const result=await run({exe,model:id,prompt,timeoutMs,signal});
  try{if(result.status==='exhausted')result.recheckAt=rememberAgyExhausted(runtimeDir,id,{now:now(),message:result.message});else if(result.status==='ok')forgetAgyExhausted(runtimeDir,id);}catch{}
  return {...result,model:id,thinking:effectiveThinking};
 }catch(error){return {status:'failed',model:id,message:error.message};}
}

const REASON={exhausted:'AGY 한도 소진',reserve_low:'AGY 주간 예비 한도 미만',five_hour_low:'AGY 5시간 한도 부족',usage_unknown:'AGY 사용량 미확인',unsupported:'AGY에 없는 모델',blocked:'AGY 미지원 추론 수준 · 유료 Vertex 폴백 차단',logged_out:'AGY 로그인 없음',denied:'AGY 도구 거절',empty:'AGY 빈 응답',timeout:'AGY 응답 지연',missing:'AGY 실행 파일 없음',handback:'AGY가 넘김'};
const recheckText=recheckAt=>{
 const d=new Date(recheckAt),sameDay=d.toDateString()===new Date().toDateString();
 return sameDay?d.toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'}):d.toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
};
/** AGY로 답을 받지 못한 사유 한마디. 주간 예비 한도와 5시간 한도는 잔여 퍼센트로 가려 적는다. */
export const agyFailureHead=result=>{
 const percent=typeof result.remaining==='number'?`${Math.round(result.remaining*100)}%`:null;
 return percent&&result.status==='reserve_low'?`AGY 주간 잔여 ${percent}`:percent&&result.status==='five_hour_low'?`AGY 5시간 잔여 ${percent}`:(REASON[result.status]??'AGY 오류');
};
/** AGY로 답을 받지 못해 기존 연결로 넘길 때 보이는 글. */
export const agyFallbackLabel=result=>`${agyFailureHead(result)} · 기존 연결 사용${result.recheckAt?` · ${recheckText(result.recheckAt)}에 다시 확인`:''}`;
