// 위임 워커의 실행 하나를 AGY로 먼저 보내는 일: 지시 앞 안내, AGY 단계를 관제 이벤트로 옮기기, 넘김 판정, 넘길 때의 지시, 답한 길 표시.
// 한도 기억과 대상 판정은 agy-cli.mjs가, AGY를 실제로 띄우는 일은 agy-acp-client.mjs의 runAgyAcpTurn이 맡는다. worker.mjs는 여기서 만든 것을 실행 순서에 끼운다.
// 비대화 실행(agy --print)으로 띄우면 AGY가 셸 명령을 허가 없이 돌려 ADE의 명령 차단이 걸리지 않는다. ACP는 명령마다 허가를 물어 온다.
// 넘길 때의 지시와 단계 사이의 기억은 worker-handoff.mjs에 있다. Anthropic 워커는 Claude Code CLI가 답하지 못했을 때 이 단계를 3p 묶음(tryAgy3pFirst)으로 써서 Pi 세션으로 넘긴다.
import {tryAgyFirst,agyFallbackLabel,agyFailureHead,agyPaidFallbackBlocked,agyFallbackBlockedLabel,agyFallbackBlockedError,refreshAgyUsageInBackground,DEFAULT_RESERVE_RATIO} from './agy-cli.mjs';
import {runAgyAcpTurn} from './agy-acp-client.mjs';
import {createWorkerHandoff} from './worker-handoff.mjs';
export {handoffMessage} from './worker-handoff.mjs';

// 파일을 고치고 명령을 돌리는 일까지 맡기므로 검토 비서(8분)보다 길게 둔다.
export const AGY_TASK_TIMEOUT_MS=1_200_000;

// AGY는 ADE의 시스템 입력과 도구를 받지 않는다. 개인 지침은 AGY가 ~/.gemini/GEMINI.md에서 스스로 읽으므로(2026-12-01 실측, 3p 모델도 같다: 2026-12-11) 여기 싣지 않는다.
// 그 지침에는 사용자가 직접 지시하는 세션의 일(로드맵, 검토 맡기기)이 들어 있어, 위임 실행은 그 세션이 아니라는 것을 둘째 줄로 알린다.
export const HANDBACK_MARK='ADE_HANDBACK:';
export const AGY_PREFACE=[
 'You are running as a delegated worker of the ADE director, without a person at the keyboard. Work in the current folder and return the result as your final answer.',
 'For delegated work you are not the session the user instructs directly: return the result to the director, who handles roadmap updates and having the work reviewed.',
 "ADE's own tools are not available in this run: preview, send_message to peer workers, MCP servers connected to ADE (mcp_tool), image_info and image_region.",
 `If the task cannot be completed without one of them, or a permission you need is refused, do not work around it: stop and reply with one plain line that starts with ${HANDBACK_MARK} followed by the reason. The task is then rerun by a worker that has those tools.`,
].join('\n');
// 모델이 표시를 따옴표나 백틱, 강조로 감싸 답해도 알아본다.
const unwrapped=text=>text.replace(/^[\s"'`*]+/,'');

/**
 * tryAgyFirst의 결과를 위임 실행의 기준으로 다시 가른다.
 * 답이 있어도 스스로 넘기겠다고 했거나(답의 첫 줄이나 끝 줄) 거절된 도구가 있으면 넘긴다: 거절된 뒤의 답은 "하지 못했다"일 수 있다.
 */
export function settleAgyRun(result){
 if(result.status!=='ok')return result;
 const lines=result.text.split(/\r?\n/).map(unwrapped).filter(Boolean),marked=[lines[0],lines.at(-1)].find(line=>line?.startsWith(HANDBACK_MARK));
 if(marked)return {status:'handback',model:result.model,message:marked.slice(HANDBACK_MARK.length).replace(/["'`*\s]+$/,'').trim()||'이유를 적지 않았습니다.'};
 if(result.deniedActions?.length)return {status:'denied',model:result.model,text:result.text,message:`허가가 필요한 도구(${result.deniedActions.join(', ')})가 거절됐습니다.`};
 return result;
}

// AGY가 단계에 적는 도구 이름(1.5.20 실측: run_command, read_file, write_file, edit_file. 도구 목록에는 view_file, write_to_file, replace_file_content로 나온다)을 ADE의 이름으로 옮긴다.
// write와 edit은 관제 화면이 결과물로 등록하는 이름이다. 모르는 이름은 그대로 보인다.
const adeToolName=name=>/^(?:write_file|write_to_file|create_file)$/.test(name)?'write'
 :/^(?:edit_file|replace_file_content|multi_replace_file_content|sed_file)$/.test(name)?'edit'
 :/^(?:read_file|view_file)$/.test(name)?'read'
 :name==='grep_search'?'grep':name==='find_by_name'?'find':name==='list_dir'?'ls':name;
function adeToolArgs(parameters){
 const given=parameters&&typeof parameters==='object'?parameters:{};
 return {...given,...(typeof given.Path==='string'?{path:given.Path}:{}),...(typeof given.CommandLine==='string'?{command:given.CommandLine}:{})};
}
// 도구 단계의 상태는 ACTIVE와 DONE만 실제로 보았다. 실패로 읽히는 이름은 실패로 끝내고, 모르는 상태는 진행 중으로 둔다.
const FAILED_STATE=/ERROR|FAIL|CANCEL|DENIED|REJECT/i;

/**
 * AGY의 step_update를 워커 이벤트(output, tool_start, tool_end, files_changed, usage)로 옮긴다. emit(type,data)은 워커의 event와 같은 모양이다.
 * toolSteps: 지금까지 시작한 도구 단계 수. wrote: 화면에 내보낸 답 글이 있는지. close(): 끝나지 않은 도구를 닫고, 붙들어 둔 글이 넘김 표시가 아니면 내보낸다.
 */
export function createAgyStepReader({runId,emit}){
 const calls=new Map(),counted=new Set();let answerStep=null,wrote=false,held='',holding=false;
 const start=step=>{
  const call={toolCallId:`agy-${runId}-${step.step_index}`,name:adeToolName(step.tool_name||step.tool_info?.name||'tool')},args=adeToolArgs(step.tool_info?.parameters);
  calls.set(step.step_index,call);emit('tool_start',{toolCallId:call.toolCallId,name:call.name,args});return call;
 };
 const end=(call,text,isError)=>{
  call.ended=true;emit('tool_end',{toolCallId:call.toolCallId,name:call.name,result:{content:[{type:'text',text}]},isError});
  if(!isError&&['write','edit'].includes(call.name))emit('files_changed',{});
 };
 // 답 글의 단계마다 첫머리를 붙들어 둔다: 넘기겠다는 표시로 시작하는 답은 화면에 내보내지 않는다.
 // 도구 사이에 낸 글과 마지막 답이 한 덩어리로 붙지 않게, 단계가 바뀌면 문단을 나눈다.
 const release=()=>{if(held){emit('output',{delta:(wrote?'\n\n':'')+held});wrote=true;}held='';holding=false;};
 const settleHeld=()=>{if(unwrapped(held).startsWith(HANDBACK_MARK)){held='';holding=false;}else release();};
 const write=(index,delta)=>{
  if(answerStep!==index){settleHeld();answerStep=index;holding=true;}
  if(!holding){emit('output',{delta});return;}
  held+=delta;const text=unwrapped(held);
  if(!text.startsWith(HANDBACK_MARK)&&!HANDBACK_MARK.startsWith(text))release();
 };
 return {
  get toolSteps(){return calls.size;},
  get wrote(){return wrote;},
  step(step){
   if(step.step_type==='agent_response'){
    if(typeof step.text_delta==='string'&&step.text_delta)write(step.step_index,step.text_delta);
    // 사용량은 단계가 끝날 때 한 번 실린다(실측). 세션의 토큰 수에 더해지는 값이라 같은 단계를 두 번 세지 않는다.
    if(step.usage&&!counted.has(step.step_index)){counted.add(step.step_index);emit('usage',{usage:step.usage});}
    return;
   }
   if(step.step_type!=='tool')return;
   const call=calls.get(step.step_index)??start(step),failed=FAILED_STATE.test(step.state??'');
   if(!call.ended&&(step.state==='DONE'||failed))end(call,String(step.tool_info?.output??''),failed);
  },
  close(){for(const call of calls.values())if(!call.ended)end(call,'끝나기 전에 AGY 실행이 멈췄습니다.',true);settleHeld();},
 };
}

/** 관제 화면의 그 작업에 보이는 한 줄. served는 AGY 대신 실제로 답한 연결(예: 'Gemini 연결', 'Copilot 경유'). */
export const agyRouteLabel=(result,served)=>result.status==='ok'?`AGY 구독 · ${result.model}`:agyFallbackLabel(result)+(served?` → ${served}`:'');

/**
 * 워커 하나의 "AGY 먼저". 실행 사이에 이어지는 것(AGY가 답해서 뒤 단계가 보지 못한 실행들, 이번 실행을 넘긴 사유)은 handoff가 기억한다.
 * exe(): AGY 실행 파일 경로(없으면 null). emit(type,data): 워커 이벤트. isCancelled(): 이번 실행이 취소됐는지.
 * record(input): AGY를 실제로 띄우기 직전에 불린다(요청 기록). trace(name,data,level): 디버그 기록.
 * handoff: 다른 단계와 함께 쓰는 기억(createWorkerHandoff). 주면 실행을 시작할 때 begin()은 부르는 쪽이 한다. 안 주면 이 단계 혼자 쓰는 것을 만든다.
 * nextStage: 답하지 못했을 때 넘겨받는 단계. 'pi'는 Pi 세션, 'claudeCli'는 Claude CLI 단계다. skip(message): 참이면 그 지시는 표시 없이 다음 단계로 간다.
 * forceRefresh: AGY를 실제로 띄운 실행 뒤에는 결과와 TTL에 상관없이 /usage를 다시 잰다(다음 실행의 사전 판정이 이 실측에 기댄다). usageGroup: 그때 볼 묶음.
 */
export function createAgyFirst({enabled,exe,runtimeDir,provider,model,thinking,cwd,readOnly=false,connectionLabel,emit,isCancelled=()=>false,record=()=>{},trace=()=>{},timeoutMs=AGY_TASK_TIMEOUT_MS,reserveRatio=DEFAULT_RESERVE_RATIO,tryFirst=tryAgyFirst,runTurn=runAgyAcpTurn,refreshUsage=refreshAgyUsageInBackground,handoff,nextStage='pi',skip,forceRefresh=false,usageGroup}){
 const shared=Boolean(handoff),memory=handoff??createWorkerHandoff(),toClaudeCli=nextStage==='claudeCli';
 let controller,running,shown;
 // 같은 글은 한 실행에 한 번만 알린다(Pi 세션은 모델 요청마다 경로를 알려 온다).
 const report=data=>{if(data.label===shown)return;shown=data.label;emit('route',data);};
 // 앞 실행들은 받는 단계가 실제로 실행을 마친 뒤(delivered)에 잊는다. 그 전에 실패하면 다음 지시에 다시 붙는다.
 const toNext=message=>({message:memory.messageFor(nextStage,message)});
 const blockPaidFallback=(reason={})=>{
  memory.blocked();
  const level=reason.thinking??thinking;
  const label=agyFallbackBlockedLabel({thinking:level});
  const errorMessage=reason.message||agyFallbackBlockedError({model:reason.model??model,thinking:level});
  trace('agy.fallback_blocked',{status:'blocked',provider,model:reason.model??model,thinking:level,message:errorMessage},'warn');
  report({via:'blocked',label,reason:errorMessage.replace(/\s+/g,' ').slice(0,300)});
  return {completion:{type:'run_failed',data:{error:errorMessage}}};
 };
 async function attempt({runId,taskId,continuation,message}){
  const instruction=memory.messageFor('agy',message);
  const reader=createAgyStepReader({runId,emit}),preface=readOnly?`${AGY_PREFACE}\nThis run is read-only: inspect files only; do not create, edit, delete files or run shell commands.`:AGY_PREFACE,prompt=preface+'\n\n'+instruction;controller=new AbortController();
  const executable=exe();
  let result,launched=false;
  try{result=settleAgyRun(await tryFirst({enabled,exe:executable,runtimeDir,provider,model,thinking,taskId,cwd,readOnly,continuation,prompt,timeoutMs,reserveRatio,onStep:reader.step,signal:controller.signal,run:input=>{launched=true;record({...input,prompt});return runTurn({...input,...(readOnly?{readOnly:true}:{})});}}));}
  catch(error){result={status:'failed',message:error.message};}
  finally{controller=undefined;reader.close();}
  if(result.status==='blocked')return blockPaidFallback(result);
  if(result.status==='skipped')return toNext(message);
  // 실제 AGY 호출이 일어났을 때만 백그라운드로 잔여량을 갱신한다(단위 테스트의 가짜 tryFirst는 exe가 없으면 건너뛴다).
  const refresh=forceRefresh?launched:executable&&['ok','exhausted','denied','handback'].includes(result.status);
  if(refresh)try{refreshUsage?.({exe:executable,runtimeDir,reserveRatio,...(forceRefresh?{force:true}:{}),...(usageGroup?{group:usageGroup}:{})});}catch{}
  trace('agy.result',{status:result.status,model:result.model,message:result.message,toolSteps:reader.toolSteps,durationMs:result.durationMs,usage:result.usage},result.status==='ok'?'info':'warn');
  if(isCancelled())return {completion:{type:'cancelled',data:{}}};
  if(result.status==='ok'){
   memory.answered('agy',message,result.text);
   memory.delivered('agy');
   report({via:'agy',label:memory.routeLabel(agyRouteLabel(result))});
   return {completion:{type:'run_finished',data:{text:result.text}}};
  }
  memory.stopped('agy',result,{toolSteps:reader.toolSteps,label:toClaudeCli?`${agyFailureHead(result)} · Claude CLI로 넘김`:agyFallbackLabel(result)});
  const label=memory.routeLabel(toClaudeCli?undefined:connectionLabel);
  report({via:toClaudeCli?'claude-cli':'connection',label,...(result.message?{reason:result.message.replace(/\s+/g,' ').slice(0,300)}:{})});
  // 화면에 이미 흘린 AGY의 글과 이어서 나올 다음 단계의 글을 가른다. 끝난 뒤의 답은 다음 단계의 것만 남는다.
  if(reader.wrote)emit('output',{delta:`\n\n---\n${label}\n\n`});
  return toNext(message);
 }
 return {
  get active(){return !!controller;},
  /** 도는 AGY를 멈추고 그 실행이 정리될 때까지 기다린다. */
  async abort(){controller?.abort();await running?.catch(()=>{});},
  /** 넘겨받은 실행에서 Pi 세션이 알려 온 경로(예: 'Copilot 경유')를 답한 길에 덧붙인다. */
  servedBy(label){memory.servedBy(label,report);},
  /** Pi 세션이 run이 돌려준 지시를 받아 실행을 마쳤다. 지시 앞에 붙였던 앞 실행들을 잊는다. */
  delivered(){memory.delivered('pi');},
  /**
   * 실행 하나. AGY가 답했으면 {completion:{type,data}}를, 아니면 다음 단계에 보낼 {message}를 돌려준다.
   * 위임받지 않은 실행(taskId 없음)과 앞 대화에 기대는 실행(continuation), skip이 고른 지시는 AGY를 거치지 않는다.
   */
  run({runId,taskId,continuation,message}){
   if(!shared)memory.begin();
   shown=undefined;
   if(isCancelled())return Promise.resolve({completion:{type:'cancelled',data:{}}});
   // routing.agyFirst 활성 시 minimal은 continuation·!taskId·skip 경로를 포함해 유료 Vertex로 이탈하지 못하게 즉시 차단한다.
   if(agyPaidFallbackBlocked({enabled,provider,model,thinking}))return Promise.resolve(blockPaidFallback());
   if(!taskId||continuation||skip?.(message))return Promise.resolve(toNext(message));
   return running=attempt({runId,taskId,continuation,message}).finally(()=>{running=undefined;});
  },
 };
}
