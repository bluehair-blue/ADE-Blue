// Claude Code CLI를 도구 없는 비대화 모드로 한 번 실행해 구독 로그인의 할당량으로 Claude를 쓴다(검토 비서처럼 넘긴 글만 보고 답하는 호출).
// 답을 받지 못하면 사유만 돌려준다. 다른 연결(Copilot, Anthropic API)로 넘기는 일은 부르는 쪽이 한다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {
 DEFAULT_CLAUDE_RESERVE_RATIO,
 classifyClaudeError,
 claudeQuotaBlock,
 forgetClaudeExhausted,
 recordClaudeRateLimit,
 rememberClaudeExhausted,
} from './claude-quota.mjs';

const EFFORTS=['low','medium','high','xhigh','max'];
export const claudeEffort=thinking=>EFFORTS.includes(thinking)?thinking:'low';

// .env에서 읽은 API 키·주소나 다른 백엔드 전환 값이 남아 있으면 CLI가 구독 로그인 대신 그쪽 요금으로 돈다. Windows의 변수 이름은 대소문자를 가리지 않는다.
// DISABLE_AUTOUPDATER=1: 비대화·백그라운드 호출이 자동 업데이트 서브프로세스를 띄우는 것을 예방한다.
const WITHHELD=/^(?:ANTHROPIC_|CLAUDECODE$|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)$|DISABLE_AUTOUPDATER$)/i;
export function claudeSubscriptionEnvironment(base=process.env){
 return {...Object.fromEntries(Object.entries(base).filter(([name])=>!WITHHELD.test(name))),CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',ENABLE_CLAUDEAI_MCP_SERVERS:'false',DISABLE_AUTOUPDATER:'1'};
}

export function claudeTurnArgs({model,thinking,systemPrompt}){
 return ['--print','--safe-mode','--setting-sources=','--strict-mcp-config','--tools','','--disable-slash-commands','--no-chrome','--no-session-persistence',
  '--settings',JSON.stringify({disableAllHooks:true,autoMemoryEnabled:false,disableClaudeAiConnectors:true}),
  '--system-prompt',systemPrompt,'--model',model,'--effort',claudeEffort(thinking),'--output-format','stream-json','--verbose'];
}

/** CLI의 stream-json 출력과 종료 코드를 읽는다. {status:'ok',text,usage,truncated} 또는 {status:사유,message}. */
export function readClaudeResult(stdout,stderr='',code=0){
 let result;const plain=[];
 for(const line of stdout.split('\n')){if(!line.trim())continue;try{const event=JSON.parse(line);if(event.type==='result')result=event;}catch{plain.push(line.trim());}}
 // 출력 한도에 걸린 오류 결과(error_max_output_tokens)에 무엇이 실리는지는 확인하지 못해 답으로 쓰지 않는다.
 if(result&&!result.is_error){
  if(typeof result.result!=='string'||!result.result.trim())return {status:'empty',message:'빈 답을 냈습니다.'};
  return {status:'ok',text:result.result,usage:result.usage,truncated:result.stop_reason==='max_tokens'};
 }
 const reported=result?(result.errors?.length?result.errors.join('\n'):result.result):'';
 const message=String(reported||stderr.trim()||plain.join('\n')||`결과 없이 끝났습니다(종료 코드 ${code}).`).slice(0,2000);
 return {status:classifyClaudeError(message),message};
}

export const CLAUDE_TURN_TIMEOUT_MS=480_000;
// 끊은 뒤 프로세스가 실제로 끝나기를 기다리는 시간.
const EXIT_WAIT_MS=5_000;

/**
 * CLI에 지시 하나를 보내고 답을 받는다. 지시는 명령줄 길이 제한이 없는 표준 입력으로 보낸다.
 * 빈 임시 폴더에서 도구·MCP·훅·CLAUDE.md 없이 돌린다. onRateLimit은 rate_limit_event의 rate_limit_info를 받는다.
 * 실패도 값으로 돌려주며 거절(reject)하지 않는다.
 */
export function runClaudeTurn({exe,model,thinking,systemPrompt,prompt,onRateLimit,timeoutMs=CLAUDE_TURN_TIMEOUT_MS,exitWaitMs=EXIT_WAIT_MS,env=process.env,signal,spawnImpl=spawn}){
 return new Promise(resolve=>{
  if(signal?.aborted)return resolve({status:'failed',message:'취소했습니다.'});
  let isolated,child,done=false,stopped,stdout='',stderr='',unread='',timer;
  const readEvents=chunk=>{
   const lines=(unread+chunk).split('\n');unread=lines.pop();
   for(const line of lines){if(!line.trim())continue;let event;try{event=JSON.parse(line);}catch{continue;}if(event.type==='rate_limit_event'&&event.rate_limit_info)try{onRateLimit?.(event.rate_limit_info);}catch{}}
  };
  const finish=value=>{
   if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);
   if(!isolated)return resolve(value);
   // 막 끝낸 프로세스가 폴더를 놓기 전에는 Windows가 삭제를 거절한다. 몇 번 다시 해 보고, 그래도 안 되면 임시 폴더에 남긴다.
   fs.rm(isolated,{recursive:true,force:true,maxRetries:5,retryDelay:200},()=>resolve(value));
  };
  const stop=()=>{
   if(process.platform!=='win32'||!child?.pid)return child?.kill();
   try{spawnImpl('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on?.('error',()=>child.kill());}catch{child.kill();}
  };
  const stopWith=value=>{if(done||stopped)return;stopped=value;clearTimeout(timer);stop();timer=setTimeout(()=>finish(value),exitWaitMs);};
  const abort=()=>stopWith({status:'failed',message:'취소했습니다.'});
  try{
   isolated=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-'));
   child=spawnImpl(exe,claudeTurnArgs({model,thinking,systemPrompt}),{cwd:isolated,env:claudeSubscriptionEnvironment(env),windowsHide:true});
  }catch(error){return finish({status:classifyClaudeError(error),message:error.message});}
  signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>stopWith({status:'timeout',message:`${Math.round(timeoutMs/1000)}초 안에 답하지 않았습니다.`}),timeoutMs);
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',chunk=>{stdout+=chunk;if(!done&&!stopped)readEvents(chunk);});child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.on('error',error=>finish(stopped??{status:classifyClaudeError(error),message:error.message}));
  child.on('close',code=>finish(stopped??readClaudeResult(stdout,stderr,code)));
  child.stdin.on('error',()=>{});
  child.stdin.end(prompt);
 });
}

/**
 * 설정이 켜져 있고 Anthropic 연결의 모델이면 Claude CLI 구독으로 먼저 보낸다. provider는 고른 연결의 Pi 공급자 ID다.
 * 'ok'가 아니면 부르는 쪽이 기존 연결로 보낸다. 'skipped'는 CLI 대상이 아니라는 뜻이고 알릴 것이 없다.
 * 주간 잔여가 reserveRatio 미만이거나 한도 소진으로 기록돼 있으면 CLI를 띄우지 않는다(위임 워커와 같은 claude-quota.json).
 */
export async function tryClaudeCliFirst({enabled,exe,runtimeDir,provider,model,thinking,systemPrompt,prompt,timeoutMs,signal,reserveRatio=DEFAULT_CLAUDE_RESERVE_RATIO,now=Date.now,run=runClaudeTurn}){
 if(!enabled||provider!=='anthropic')return {status:'skipped'};
 if(!exe)return {status:'missing',model,message:'실행 파일을 찾지 못했습니다.'};
 try{
  const blocked=claudeQuotaBlock(runtimeDir,{now:now(),reserveRatio,model});
  if(blocked)return {...blocked,model};
  let resetAt=null,weeklyRemaining=null;
  const onRateLimit=info=>{
   try{
    const saved=recordClaudeRateLimit(runtimeDir,info,{now:now(),reserveRatio,model});
    if(typeof saved?.weekly?.remaining==='number')weeklyRemaining=saved.weekly.remaining;
    if(saved?.modelExhaustedUntil||saved?.exhaustedUntil)resetAt=saved.modelExhaustedUntil??saved.exhaustedUntil;
   }catch{}
  };
  const result=await run({exe,model,thinking,systemPrompt,prompt,onRateLimit,timeoutMs,signal});
  // 한도 기록을 적지 못해도 이번 답이나 넘김은 그대로 간다.
  try{if(result.status==='exhausted')result.recheckAt=rememberClaudeExhausted(runtimeDir,{now:now(),resetAt,message:result.message,model});else if(result.status==='ok')forgetClaudeExhausted(runtimeDir,{model});}catch{}
  return {...result,model,...(weeklyRemaining===null?{}:{weeklyRemaining})};
 }catch(error){return {status:'failed',model,message:error.message};}
}
