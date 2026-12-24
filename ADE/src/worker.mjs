import {AUTO_RETRY_SETTINGS,createRetryReporter,retrySettingsFor} from './auto-retry.mjs';
import {settledProviderRun} from './provider-operation-policy.mjs';
import fs from 'node:fs';
import os from 'node:os';
import {createSessionRecall,auditCompactionRequests} from './conversation-context.mjs';
import {createDebugLogger} from './debug-log.mjs';
let debug;
const trace=(name,data={},level='info')=>debug?.write(name,data,{level,context:{runId:data.runId??activeRunId,requestId:data.requestId??data.id,toolCallId:data.toolCallId,taskId:data.taskId,sessionId:nativeSessionId,sessionFile:sessionManager?.getSessionFile()}});
import path from 'node:path';
import crypto from 'node:crypto';
import {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {createRuntime,geminiCompactionSettings} from './model-runtime.mjs';
import {createTools} from './tools.mjs';
import {createImageTools,installImageContext} from './image-context.mjs';
import {installPiCompletionGuard} from './completion-guard.mjs';
import {buildPrompt,createDateNotice,createPromptSnapshot,redact} from './prompt.mjs';
import {writeRequestRecord,debugRequestRecord} from './request-records.mjs';
import {runClaude} from './claude-runtime.mjs';
import {createTeamTools} from './team-tools.mjs';
import {findConnection,transportOf,CLAUDE_CLI_TRANSPORT,isGeminiProvider,providerOf,claudeExecutable} from './connections.mjs';
import {routing,agyExe,claudeExe} from './config.mjs';
import {routeLabel} from './copilot-route.mjs';
import {agyExecutable,agy3pModelId,isAgy3pModel,tryAgyFirst,tryAgy3pFirst} from './agy-cli.mjs';
import {createAgyFirst} from './agy-worker.mjs';
import {createClaudeCliFirst} from './claude-worker.mjs';
import {createWorkerHandoff,namesAdeTool,runSubscriptionStages} from './worker-handoff.mjs';
import {recordClaudeRateLimit} from './claude-quota.mjs';
let session,sessionManager,tools,options,busy=false,promptText='',requestSeq=0,runtime,agy,claudeCli,handoff;
let runCancelled=false;
const retryReporter=createRetryReporter({emit:data=>{if(data.retry.status==='waiting')clearWaiting();event('progress',data);}});
let ready=false,nativeSessionId,nativeController,nativeRun,useNativeClaude=false,waiting,cancelledEmitted=false,activeRunId,teamTools;
const pending=new Map();
function send(value){if(value.type!=='event')trace('ipc.send',value);if(process.connected)process.send(redact(value));}
function clearWaiting(){if(waiting){clearInterval(waiting.timer);waiting=undefined;}}
function event(type,data={}){if(!(useNativeClaude&&type==='output'))trace('event.'+type,data);if(type==='run_started')cancelledEmitted=false;if(type==='cancelled'){if(cancelledEmitted)return;cancelledEmitted=true;}if(type==='request'){clearWaiting();const start=Date.now(),runId=activeRunId;waiting={timer:setInterval(()=>send({type:'event',event:{type:'provider_waiting',runId,requestId:data.id,elapsedMs:Date.now()-start,state:'awaiting_provider_response'}}),15000)};waiting.timer.unref();}else if(['output','tool_start','run_finished','run_failed','cancelled'].includes(type))clearWaiting();send({type:'event',event:{type,...data,runId:activeRunId}});}
async function peerMessage(data){const id=crypto.randomUUID();return new Promise((resolve,reject)=>{pending.set(id,x=>x.error?reject(new Error(x.error)):resolve(x.result));send({type:'peer_message',id,data});});}
async function init(config){options=config;debug=createDebugLogger({runtimeDir:config.runtimeDir,component:'worker',context:{workerId:config.worker.id,projectId:config.project.id}});trace('initialize',{worker:config.worker,project:config.project});const dir=path.join(config.runtimeDir,'workers',config.worker.id);fs.mkdirSync(dir,{recursive:true});
 const readOnly=Boolean(config.worker.readOnly);
 tools=createTools({projectRoot:config.project.path,runtimeDir:config.runtimeDir,workerId:config.worker.id,readOnly,getDebugContext:()=>({runId:activeRunId,projectId:config.project.id,workerId:config.worker.id,sessionId:nativeSessionId??sessionManager?.getSessionId()}),onEvent:e=>event(e.type,e),sendMessage:peerMessage});
 teamTools=createTeamTools({role:config.worker.role,send});tools.push(...teamTools);tools.push(...createImageTools({cwd:config.project.path}));
 // 폴더 목록과 동료 목록은 워커가 시작할 때의 값으로 고정한다(바뀌면 프롬프트 캐시가 대화 처음부터 깨진다). 달라진 것은 다음 실행의 알림으로 전한다.
 config.snapshot=createPromptSnapshot({project:config.project,peers:config.peers});
 useNativeClaude=transportOf(findConnection(config.worker.provider))===CLAUDE_CLI_TRANSPORT;
 config.imageGuide=!useNativeClaude;
 promptText=buildPrompt(config);
 const nativeRoot=path.join(process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude'),'projects',config.project.path.replace(/[^a-zA-Z0-9]/g,'-'));
 tools.push(createSessionRecall({allowedRoot:useNativeClaude?nativeRoot:config.runtimeDir,getSessionFile:()=>useNativeClaude?nativeSessionId&&/^[a-f0-9-]{36}$/i.test(nativeSessionId)?path.join(nativeRoot,nativeSessionId+'.jsonl'):undefined:sessionManager?.getSessionFile()}));
 if(useNativeClaude){nativeSessionId=config.worker.nativeSessionId;ready=true;send({type:'ready',nativeSessionId,systemPrompt:promptText,provider:{id:config.worker.provider,transport:'official-claude-cli',label:'Claude 공식 CLI'}});return;}
 const connectionLabel=(findConnection(config.worker.provider)?.label||config.worker.provider)+' 연결';
 // 구독 단계들과 Pi 세션이 함께 쓰는 기억이다. Anthropic 워커는 Claude Code CLI 1차 → AGY(3p) 2차 → Pi 세션 3차 순서다.
 // AGY 3p 대상은 Opus·Sonnet 5.5(low~xhigh, AGY는 high 상한)의 새 위임이며 ADE 도구를 짚은 지시는 건너뛴다. Opus·Sonnet 5.6은 AGY에 없어 Claude Code CLI 다음이 바로 Pi 세션이다.
 handoff=createWorkerHandoff();
 const workerProvider=providerOf(config.worker.provider),isAnthropic=workerProvider==='anthropic';
 const agy3pEligible=isAnthropic&&routing.agyFirst&&isAgy3pModel(config.worker.model);
 const canHandOffToAgy=({taskId,continuation,message})=>Boolean(agy3pModelId({provider:workerProvider,model:config.worker.model,thinking:config.worker.thinkingLevel||'medium',taskId,cwd:config.project.path,readOnly,continuation}))&&!namesAdeTool(message);
 const agyStage=isAnthropic?{tryFirst:tryAgy3pFirst,nextStage:'pi',skip:namesAdeTool,forceRefresh:true,usageGroup:'3p'}:{tryFirst:tryAgyFirst,nextStage:'pi'};
 agy=createAgyFirst({enabled:routing.agyFirst,exe:()=>agyExecutable({configured:agyExe}),runtimeDir:config.runtimeDir,provider:workerProvider,model:config.worker.model,thinking:config.worker.thinkingLevel||'medium',cwd:config.project.path,readOnly,connectionLabel,reserveRatio:routing.quotaReserveRatio,emit:event,isCancelled:()=>runCancelled,trace,handoff,...agyStage,
  // AGY를 실제로 띄울 때만 요청 기록을 남긴다. AGY 자체의 시스템 입력과 도구 선언은 가로채지 못한다.
  record:input=>{const id=String(++requestSeq)+'-'+Date.now(),at=new Date().toISOString(),record=redact({id,at,workerId:config.worker.id,provider:config.worker.provider,model:input.model,transport:'agy-acp',auditScope:'Input given to the AGY CLI (agy acp). Its own system prompt, tool declarations and transport are not intercepted.',payload:{user:input.prompt}});trace('provider.request',debugRequestRecord(record,writeRequestRecord(path.join(dir,'requests'),id,record,{parts:!!config.requestParts})));event('request',{id,at});}});
 claudeCli=createClaudeCliFirst({enabled:routing.claudeCliFirst,exe:()=>claudeExecutable({configured:claudeExe}),runtimeDir:config.runtimeDir,provider:workerProvider,worker:config.worker,project:config.project,tools,getPromptText:()=>promptText,getNotice:()=>options.snapshot.changes({peers:options.peers}),connectionLabel,emit:event,isCancelled:()=>runCancelled,requestParts:!!config.requestParts,trace,reserveRatio:routing.quotaReserveRatio,handoff,nextStage:agy3pEligible?'agy':'pi',...(agy3pEligible?{canHandOffToNext:canHandOffToAgy}:{})});
 runtime=await createRuntime({runtimeDir:dir,pacingRoot:config.runtimeDir,onEvent:e=>{trace(e.type==='provider_transport'?'provider.transport':e.type==='provider_pacing'?'provider.pacing':e.type==='provider_route'?'provider.route':e.type==='provider_connection'?'provider.connection':'provider.status',e);if(e.type==='provider_pacing'){if(e.status==='waiting')clearWaiting();event('progress',{phase:'pacing',pacing:e});}if(e.type==='provider_route'&&busy)handoff.servedBy(routeLabel(e),data=>event('route',data));}});
 auditCompactionRequests(runtime.modelRuntime,{isCompacting:()=>!!session?.isCompacting,onRequest:record=>{const written=writeRequestRecord(path.join(dir,'requests'),record.id,redact(record),{parts:!!config.requestParts});trace('provider.compaction_request',debugRequestRecord(record,written));}});
 const provider=runtime.providers.find(p=>p.id===config.worker.provider);
 const baseTools=readOnly?['read','grep','find','ls']:['read','write','edit','grep','find','ls'];
 // cacheWarming: Pi 1.5.1부터 기본값이 'idle'(쉬는 동안에도 요청)이라, 끝난 세션이 요청을 더 보내지 않도록 이전 동작을 유지한다.
 const settingsManager=SettingsManager.inMemory({cacheWarming:'streaming',compaction:geminiCompactionSettings(runtime.modelRuntime),httpIdleTimeoutMs:0,retry:retrySettingsFor(config.worker.provider),defaultTools:baseTools});
 promptText=buildPrompt(config);
 const dateNotice=createDateNotice();
 const loader=new DefaultResourceLoader({cwd:config.project.path,agentDir:dir,settingsManager,noContextFiles:true,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:promptText,appendSystemPromptOverride:()=>[],agentsFilesOverride:()=>({agentsFiles:[]}),extensionFactories:[pi=>{
  installImageContext(pi,{cwd:config.project.path,acceptsLargeBody:runtime.acceptsLargeBody});
  // 완료 검사. 읽기 전용 위임(검토·협의)은 고치지 않으므로 걸지 않는다.
  installPiCompletionGuard(pi,{libraryRoot:readOnly?'':config.libraryRoot,cwd:config.project.path});
  pi.on('before_agent_start',()=>{promptText=buildPrompt(options);const notice=options.snapshot.changes({peers:options.peers});return {systemPrompt:promptText,...(notice?{message:{customType:'ade_workspace',content:notice,display:false}}:{})};});
  pi.on('before_agent_start',()=>{const text=dateNotice.next();return text?{message:{customType:'ade_date',content:text,display:false}}:undefined;});
  pi.on('before_provider_request',e=>{retryReporter.requestStarted();const id=String(++requestSeq)+'-'+Date.now(),at=new Date().toISOString();const record=redact({id,at,workerId:config.worker.id,systemPrompt:promptText,provider:config.worker.provider,model:config.worker.model,transport:'pi-provider-api',auditScope:'Provider request body after Pi serialization, before transport. Authentication headers excluded. Tool declarations can appear in transcript updates as well as top-level tools.',retryPolicy:{providerRetries:0,sdkAttempts:isGeminiProvider(providerOf(config.worker.provider))?1:undefined},providerPromptAdditions:provider?.providerPromptAdditions??[],payload:e.payload});const written=writeRequestRecord(path.join(dir,'requests'),id,record,{parts:!!config.requestParts});trace('provider.request',debugRequestRecord(record,written));event('request',{id,at,systemPrompt:promptText});});
 }]});
 await loader.reload();
 sessionManager=config.worker.sessionFile&&fs.existsSync(config.worker.sessionFile)?SessionManager.open(config.worker.sessionFile,path.join(dir,'sessions'),config.project.path):SessionManager.create(config.project.path,path.join(dir,'sessions'));
 ({session}=await createAgentSession({cwd:config.project.path,agentDir:dir,modelRuntime:runtime.modelRuntime,model:runtime.getModel(config.worker.provider,config.worker.model),thinkingLevel:config.worker.thinkingLevel||'medium',resourceLoader:loader,settingsManager,sessionManager,tools:[...baseTools,...tools.map(t=>t.name)],customTools:tools}));
 session.subscribe(e=>{retryReporter.handle(e);
  if(e.type==='compaction_end'&&e.result&&!e.aborted)dateNotice.reset();
  if(e.type==='compaction_start'||e.type==='compaction_end')event('progress',{phase:e.type,reason:e.reason,tokensBefore:e.result?.tokensBefore,aborted:e.aborted,error:e.errorMessage,sessionFile:sessionManager.getSessionFile(),originalsPreserved:true});
  if(e.type==='message_update'){const d=e.assistantMessageEvent;if(d&&waiting){clearWaiting();event('provider_activity',{phase:d.type});}if(d?.type==='text_delta')event('output',{delta:d.delta});}
  if(e.type==='tool_execution_start')event('tool_start',{toolCallId:e.toolCallId,name:e.toolName,args:e.args});
  if(e.type==='tool_execution_update')event('tool_update',{toolCallId:e.toolCallId,name:e.toolName,result:e.partialResult});
  if(e.type==='tool_execution_end'){event('tool_end',{toolCallId:e.toolCallId,name:e.toolName,result:e.result,isError:e.isError});if(['write','edit'].includes(e.toolName))event('files_changed',{});}
  if(e.type==='message_end'&&e.message?.role==='assistant')event('usage',{usage:e.message.usage,stopReason:e.message.stopReason,error:e.message.errorMessage});
 });
 ready=true;send({type:'ready',sessionFile:sessionManager.getSessionFile(),systemPrompt:promptText,provider});
}
async function stop(){if(busy)runCancelled=true;for(const reply of pending.values())reply({error:'Message routing cancelled'});pending.clear();trace('cancel.begin',{busy});clearWaiting();teamTools?.dispose();nativeController?.abort();await agy?.abort();await claudeCli?.abort();await session?.abort();await nativeRun?.catch(()=>{});}
async function shutdown(){await stop();await tools?.dispose();session?.dispose();runtime?.close();trace('shutdown.complete');await debug?.close();process.exit(0);}
process.on('message',async msg=>{try{if(msg.type!=='init')trace('ipc.receive',msg);
 if(msg.type==='team_response'||msg.type==='team_progress'){teamTools?.handleMessage(msg);return;}
 if(msg.type==='peer_response'){pending.get(msg.id)?.(msg);pending.delete(msg.id);return;}
 if(msg.type==='init'){await init(msg.config);return;}
 if(msg.type==='shutdown'){await shutdown();return;}
 if(!ready)throw new Error('Worker is not ready');
 if(msg.type==='context'){options.peers=msg.peers;promptText=buildPrompt(options);return;}
 // 멈추는 사이에 다음 실행이 시작됐으면 그 실행을 취소로 알리지 않는다.
 if(msg.type==='cancel'){if(msg.runId&&msg.runId!==activeRunId)return;const target=activeRunId;await stop();if(activeRunId===target)event('cancelled');return;}
 if(msg.type==='run'){
  if(busy)throw new Error('Worker is already running');
  // Refresh before marking a run active: Claude CLI and API workers both fail
  // before dispatch if their mandatory policy was removed or damaged.
  activeRunId=msg.runId;promptText=buildPrompt(options);busy=true;runCancelled=false;retryReporter.reset();event('run_started');
  if(useNativeClaude){
   nativeController=new AbortController();const notice=options.snapshot.changes({peers:options.peers});
   nativeRun=runClaude({worker:options.worker,project:options.project,promptText,message:notice?notice+'\n\n'+msg.message:msg.message,runtimeDir:options.runtimeDir,requestParts:!!options.requestParts,runId:activeRunId,tools,readOnly:Boolean(options.worker.readOnly),sessionId:nativeSessionId,signal:nativeController.signal,onRateLimit:info=>{try{recordClaudeRateLimit(options.runtimeDir,info,{reserveRatio:routing.quotaReserveRatio,model:options.worker?.model});}catch{}},onEvent:e=>{if(e.type==='native_session')nativeSessionId=e.nativeSessionId;const name=e.name==='Write'?'write':e.name==='Edit'?'edit':e.name;event(e.type,{...e,...(name?{name}:{}),...(e.args?.file_path?{args:{...e.args,path:e.args.file_path}}:{})});if(e.type==='tool_end'&&['write','edit'].includes(name)&&!e.isError)event('files_changed');}});
   const currentRun=nativeRun;let completion;try{const result=await currentRun;nativeSessionId=result.sessionId;completion={type:'run_finished',data:{text:result.text,nativeSessionId,usage:result.usage}};}catch(error){trace('run.error',{error},'error');completion={type:error.name==='AbortError'?'cancelled':'run_failed',data:{error:error.message}};}finally{if(nativeRun===currentRun){nativeController=undefined;nativeRun=undefined;}busy=false;}event(completion.type,completion.data);return;
  }
  // 위임받은 실행은 구독으로 먼저 보낸다: Gemini는 AGY, Anthropic은 Claude Code CLI 1차 → AGY(3p) 2차. 한도가 모자라거나 실패하면 Pi 세션(Copilot → 원래 연결)이 맡는다.
  handoff.begin();
  let completion;
  try{const first=await runSubscriptionStages({anthropic:providerOf(options.worker.provider)==='anthropic',agy,claudeCli},{runId:msg.runId,taskId:msg.taskId,continuation:msg.continuation,message:msg.message});
   if(first.completion)completion=first.completion;
   else{clearWaiting();await session.prompt(first.message);const last=session.messages.filter(m=>m.role==='assistant').at(-1);completion=runCancelled?{type:'cancelled',data:{sessionFile:sessionManager.getSessionFile()}}:settledProviderRun(last,{text:session.getLastAssistantText()||'',sessionFile:sessionManager.getSessionFile()});if(completion.type==='run_finished')handoff.delivered('pi');}}
  catch(e){trace('run.error',{error:e},'error');completion={type:runCancelled?'cancelled':'run_failed',data:{error:e.message,text:session.getLastAssistantText()||'',sessionFile:sessionManager.getSessionFile()}};}finally{busy=false;}event(completion.type,completion.data);return;
 }
 // AGY나 Claude CLI가 도는 동안 온 메시지도 다음 턴으로 미룬다. Pi 세션에 넣으면 이번 실행과 상관없는 대화가 된다.
 if(msg.type==='message'){if(useNativeClaude||!busy||agy?.active||claudeCli?.active){event('message_queued',{messageId:msg.messageId,text:msg.message,delivery:'next_turn'});}else{await session.steer(msg.message);event('message_received',{messageId:msg.messageId,text:msg.message});}}
 }catch(e){trace('ipc.error',{error:e,messageType:msg.type},'error');event('run_failed',{error:e.message});if(msg.type==='init'){await tools?.dispose();session?.dispose();await debug?.close();process.exit(1);}}});
process.on('disconnect',shutdown);
process.on('uncaughtExceptionMonitor',(error,origin)=>debug?.emergency('process.fatal',{error,origin},{level:'error',context:{runId:activeRunId,sessionId:nativeSessionId}}));

