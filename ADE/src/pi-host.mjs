import {createPiFileLinks,withPiFileLinks} from './pi-file-links.mjs';
import {AUTO_RETRY_SETTINGS,createRetryReporter,retrySettingsFor} from './auto-retry.mjs';
import {settledProviderRun} from './provider-operation-policy.mjs';
import fs from 'node:fs';
import {createSessionRecall,auditCompactionRequests} from './conversation-context.mjs';
import {createDebugLogger} from './debug-log.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import {VERSION,InteractiveMode,createAgentSessionRuntime,createAgentSessionServices,createAgentSessionFromServices,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {createRuntime,geminiCompactionSettings,workerSelection,piCanUseAnthropic} from './model-runtime.mjs';
import {routeLabel} from './copilot-route.mjs';
import {vertexRouteLabel} from './vertex-routes.mjs';
import {connectionLabel} from './connection-fallback.mjs';
import {createTools} from './tools.mjs';
import {createImageTools,installImageContext} from './image-context.mjs';
import {installPiCompletionGuard} from './completion-guard.mjs';
import {createTeamTools} from './team-tools.mjs';
import {buildPrompt,createDateNotice,createPromptSnapshot,redact} from './prompt.mjs';
import {writeRequestRecord,debugRequestRecord} from './request-records.mjs';
import {activePiWork,withCloseGuard} from './pi-close-guard.mjs';
import {attachTurnController,installSteerCommand,withTurnControl} from './pi-steering.mjs';
import {AdePiTerminal} from './pi-terminal.mjs';
import {installNativeArgumentCompletion,createNativeReasoningSelection} from './pi-native-completion.mjs';
import {installRetryCommand} from './pi-retry.mjs';
import {installPaceCommand} from './request-pacing.mjs';
import {installNewSessionRouting} from './pi-new-input.mjs';
import {createStatusLine} from './pi-status-line.mjs';
import {installSplitCommand} from './pi-split.mjs';
import {skillsDir,routing as routingConfig,agyExe,claudeExe,projectsConfig} from './config.mjs';
import {agyExecutable} from './agy-cli.mjs';
import {installAgyMain} from './agy-main.mjs';
import {installClaudeMain} from './claude-main.mjs';
import {rawUsageOfCliMessage,resetCliMainSessions} from './cli-main-policy.mjs';
import {createTriad,createTriadSettings,bindTriadSession,installTriadCommand,triadFile,triadStatusLabel,MAX_ROUNDS,TRIAD_MODES} from './pi-triad.mjs';
import {findConnection,transportOf,CLAUDE_CLI_TRANSPORT,configuredConnections,claudeExecutable} from './connections.mjs';

const GuardedMode=withTurnControl(withCloseGuard(process.platform==='win32'?withPiFileLinks(InteractiveMode):InteractiveMode));

// 공용 스킬은 설정의 skillsDir에서 한 벌만 읽는다. Pi 기본 위치와 프로젝트의 스킬은 싣지 않는다.
export const sharedSkillPaths=(dir=skillsDir)=>dir&&fs.existsSync(dir)?[dir]:[];
export function createInboxTracker(){
 const accepted=new Set(),pending=new Set();return {
  select(messages){const fresh=messages.filter(message=>!accepted.has(message.id));for(const message of fresh)pending.add(message.id);return fresh;},
  begin(){const ids=[...pending];for(const id of ids)accepted.add(id);return ids;},
  acknowledge(ids){for(const id of ids){accepted.delete(id);pending.delete(id);}},
  clear(){accepted.clear();pending.clear();},
  ids(){return [...pending];},
  size(){return {accepted:accepted.size,pending:pending.size};},
 };
}

export async function createPiHost({monitor,runtimeDir,skillsDir:skillsDirOption=skillsDir,modelRuntimeFactory=createRuntime,initialMessage,intakeId,onInitialAccepted=async()=>{},freshSession=false,requireSessionFile=false,onNewInstruction,isRouting,onRoutingArmed,awaitingInstruction=false,deferReady=false,selection={},validateResume,triad:triadRequested=process.env.ADE_TRIAD,agyMainOptions,claudeMainOptions}){
 const worker={...monitor.worker,...selection,id:monitor.workerId,role:'main'},project=monitor.project;
 // 협의는 /triad로 켜고 끈다. triad 인자나 ADE_TRIAD(on, off, once)는 이 Pi 창의 첫 세션이 시작할 상태만 정한다. 서버가 협의 이벤트를 받을 때만 동작한다.
 // 요청 기록을 조각으로 나눠 쓰는 형식은 그것을 읽을 줄 아는 서버에 붙었을 때만 쓴다. 예전 서버에는 전처럼 통째로 쓴다.
 const requestParts=!!monitor.capabilities?.requestParts;
 const triadCapable=!!monitor.capabilities?.triad,triadInitial=typeof triadRequested==='boolean'?(triadRequested?'on':'off'):TRIAD_MODES.includes(triadRequested)?triadRequested:undefined;let triad,triadSettings,triadCarry,triadFirst=true,piApi;
 const debug=createDebugLogger({runtimeDir,component:'pi-host',context:{workerId:worker.id,projectId:project?.id}});debug.write('host.initialize',{worker,project});try{
 if(!project?.path)throw Error('ADE connect response did not include a project path.');
 if(transportOf(findConnection(worker.provider))===CLAUDE_CLI_TRANSPORT)throw Error('Claude Code를 실행하는 연결은 위임 워커에서만 씁니다. Pi 메인은 다른 연결을 고르세요.');
 const status=createStatusLine();
 const dir=path.join(runtimeDir,'pi',worker.id);fs.mkdirSync(dir,{recursive:true});const model=await modelRuntimeFactory({runtimeDir:dir,pacingRoot:runtimeDir,onEvent:e=>{debug.write(e.type==='provider_transport'?'provider.transport':e.type==='provider_pacing'?'provider.pacing':e.type==='provider_route'?'provider.route':e.type==='provider_connection'?'provider.connection':'provider.status',e);if(e.type==='provider_connection'){status.progress('connection',e.switched?connectionLabel(e):undefined);if(e.via!=='google-vertex')status.progress('vertex',undefined);}if(e.type==='provider_route'){status.progress('route',routeLabel(e));if(e.via!=='google-vertex')status.progress('vertex',undefined);}if(e.type==='provider_transport'&&e.provider==='google-vertex'&&e.phase==='request')status.progress('vertex',e.switched?vertexRouteLabel(e):undefined);if(e.type==='provider_pacing'){const standalone=!runActive;if(standalone)standaloneRetryId??=crypto.randomUUID();void emit('progress',{phase:'pacing',standalone,pacing:{...e,...(standalone?{operationId:standaloneRetryId}:{})}});status.progress('pacing',e.status==='waiting'?`호출 간격 조절 · ${Math.ceil(e.delayMs/1000)}초 대기 · Esc로 중단`:undefined);}}});
 auditCompactionRequests(model.modelRuntime,{isCompacting:()=>!!host?.session?.isCompacting,onRequest:record=>{const written=writeRequestRecord(path.join(runtimeDir,'workers',worker.id,'requests'),record.id,redact(record),{parts:requestParts});debug.write('provider.compaction_request',debugRequestRecord(record,written),{context:{runId}});}});
 let receiptScheduled=false,armFirstSession=awaitingInstruction;let host,runId,standaloneRetryId,runActive=false,peers=monitor.peers??[],currentTools,teamTools,inboxTracker,closed=false,ui,routing,pendingReady,agyMain,claudeMain,turnController;
 const emit=(type,data={})=>{debug.write('event.'+type,data,{context:{runId:data.runId??runId,requestId:data.requestId??data.id,toolCallId:data.toolCallId,taskId:data.taskId,sessionId:host?.session?.sessionManager?.getSessionId?.()}});return monitor.event({type,...data,runId:data.runId??runId,workerId:worker.id,projectId:project.id});};
 const factory=async({cwd,agentDir,sessionManager,sessionStartEvent})=>{
  if(path.resolve(cwd)!==path.resolve(project.path))throw Error('이 Pi 메인은 연결된 프로젝트에서 세션을 복원해야 합니다. 다른 프로젝트는 별도로 연결하세요.');
  turnController?.dispose();turnController=undefined;
  await claudeMain?.dispose();claudeMain=undefined;
  await agyMain?.dispose();agyMain=undefined;
  await currentTools?.dispose();teamTools?.dispose();inboxTracker?.clear();
  currentTools=createTools({projectRoot:cwd,runtimeDir,workerId:worker.id,getDebugContext:()=>({runId,projectId:project.id,workerId:worker.id,sessionId:sessionManager.getSessionId()}),onEvent:e=>void emit(e.type,e),sendMessage:data=>monitor.request('peer_message',data)});
  teamTools=createTeamTools({role:'main',send:message=>{if(message.type==='team_request_cancel'){pendingTeams.get(message.id)?.abort();return;}if(triadCapable&&message.name==='delegate_tasks'&&typeof message.args?.purpose==='string'&&message.args.purpose.trim())void emit('purpose',{purpose:message.args.purpose.trim()});const controller=new AbortController();pendingTeams.set(message.id,controller);void monitor.request(message.name,message.args,{id:message.id,signal:controller.signal,onUpdate:result=>teamTools.handleMessage({type:'team_progress',id:message.id,result})}).then(result=>teamTools.handleMessage({type:'team_response',id:message.id,result}),error=>teamTools.handleMessage({type:'team_response',id:message.id,error:error.message,status:error.status})).finally(()=>pendingTeams.delete(message.id));}});
  const requests=teamTools,settings=createTriadSettings({file:triadFile(runtimeDir),initial:triadFirst?triadInitial:undefined,fallback:triadCarry,sessionEntries:()=>sessionManager.getEntries(),appendEntry:(type,data)=>piApi?.appendEntry(type,data),onChange:value=>{triadCarry=value;},onError:error=>debug.write('triad.settings_error',{error},{level:'warn'})});triadSettings=settings;triadFirst=false;triadCarry=settings.snapshot();
  const conductor=createTriad({request:(name,args,signal,onUpdate)=>requests.request(name,args,signal,onUpdate),emit:(type,data)=>triadCapable?emit(type,data):undefined,getDirector:()=>({provider:worker.provider,model:worker.model,thinkingLevel:worker.thinkingLevel||'medium'}),getPreset:()=>settings.seats,isEnabled:()=>triadCapable&&settings.mode!=='off',idleLabel:()=>triadCapable?triadStatusLabel(settings):undefined,setStatus:text=>status.triad(text)});triad=conductor;
  currentTools.push(...teamTools,...(triadCapable?conductor.tools:[]),createSessionRecall({allowedRoot:runtimeDir,getSessionFile:()=>sessionManager.getSessionFile()}),...createImageTools({cwd}));
  // 진행 중인 지시는 시작할 때의 상태를 따르고, 새 지시는 지금의 설정을 따른다.
  // 폴더 목록과 동료 목록은 이 세션이 시작할 때의 값으로 고정한다. 바뀌면 캐시가 대화 처음부터 깨진다.
  const snapshot=createPromptSnapshot({project,peers});
  const dateNotice=createDateNotice();
  const prompt=()=>buildPrompt({libraryRoot:monitor.libraryRoot,project,worker,peers,snapshot,imageGuide:true,triad:{enabled:runActive?conductor.active:triadCapable&&settings.mode!=='off',maxRounds:MAX_ROUNDS}});let activePrompt=prompt();let session;const tracker=createInboxTracker();inboxTracker=tracker;
  const retryReporter=createRetryReporter({emit:data=>{const standalone=!runActive;if(standalone)standaloneRetryId??=crypto.randomUUID();void emit('progress',{...data,standalone,...(standalone?{retry:{...data.retry,operationId:standaloneRetryId}}:{})});}});
  const settingsManager=SettingsManager.inMemory({
   // Nested Windows consoles can translate wheels in the alternate buffer into arrow keys.
   // Let Windows Terminal scroll its own transcript while Pi handles keyboard history.
   ...(process.platform === 'win32' ? {tuiMode:'regular'} : {}),
   // Pi 1.5.1부터 기본값이 'idle'이라 쉬는 동안에도 공급자에 요청을 보낸다. ADE는 요청 간격과 유휴 종료를 직접 관리하므로 이전 동작(실행 중에만)을 유지한다.
   cacheWarming:'streaming',
   // Gemini는 창이 다 차기 전에 압축한다(캐시가 빗나갈 때 새로 청구되는 입력을 줄인다).
   compaction:geminiCompactionSettings(model.modelRuntime),
   httpIdleTimeoutMs:0,retry:retrySettingsFor(worker.provider),
   defaultTools:['read','write','edit','grep','find','ls'],
  });
  const services=await createAgentSessionServices({cwd,agentDir,settingsManager,modelRuntime:model.modelRuntime,resourceLoaderOptions:{noContextFiles:true,noExtensions:true,noSkills:true,additionalSkillPaths:sharedSkillPaths(skillsDirOption),noPromptTemplates:true,noThemes:true,systemPrompt:prompt(),appendSystemPromptOverride:()=>[],agentsFilesOverride:()=>({agentsFiles:[]}),extensionFactories:[pi=>{
   if (process.platform === 'win32') pi.registerMarkdownTransformer(createPiFileLinks(cwd));
   installImageContext(pi,{cwd,acceptsLargeBody:model.acceptsLargeBody});
   // 완료 검사: 테스트 약화·근거 없는 완료 보고·증거 없는 화면 수정을 막는다. 라이브러리 루트가 없는 설치에서는 아무것도 하지 않는다.
   installPiCompletionGuard(pi,{libraryRoot:projectsConfig.workspaceRoot,cwd});
   piApi=pi;const run=bindTriadSession({pi,triad:conductor,settings,capable:triadCapable,onMode:value=>{if(triadCapable)void emit('triad_mode',{mode:value.mode,models:value.seats.some(Boolean)});}});
   installTriadCommand(pi,{settings,capable:triadCapable,loadCatalog:()=>requests.request('team_models',{}),isBusy:()=>runActive,onChange:()=>conductor.refreshStatus()});
   // Pi는 세션을 바꿀 때 확장의 상태줄을 지운다. 우리 쪽 문구도 함께 비우고, 아래의 처리들이 이 세션의 문구를 다시 쓴다.
   pi.on('session_start',(_event,ctx)=>status.session(ctx.ui));
   // 첫 지시 대기는 이 창이 처음 여는 세션에만 건다. /resume이나 갈래 나누기로 세션이 다시 만들어질 때 되살아나면 이어 가던 대화의 입력이 프로젝트 분류로 간다.
   // 단, /new 직후 /reload로 확장만 재초기화될 때는 무장 상태를 유지한다.
   const keepArmed=(sessionStartEvent?.reason==='resume'||sessionStartEvent?.reason==='fork')?false:(routing?.armed??armFirstSession);
   routing=installNewSessionRouting(pi,{onInstruction:onNewInstruction,isRouting,onArmed:onRoutingArmed,initiallyArmed:keepArmed,setStatus:text=>status.progress('routing',text)});armFirstSession=false;
   // 다른 프로젝트의 대화나 다른 Pi 창이 쓰는 대화는 /resume으로 열지 않는다.
   if(validateResume)pi.on('session_before_switch',async(e,ctx)=>{if(e.reason!=='resume'||!e.targetSessionFile)return;try{await validateResume(e.targetSessionFile);}catch(error){try{ctx.ui.notify('대화를 열 수 없습니다: '+error.message,'error');}catch{}return {cancel:true};}});
   const reasoningSelection=createNativeReasoningSelection(pi);
   installRetryCommand(pi,{getSession:()=>session,setStatus:text=>status.progress('retry',text)});
   installSteerCommand(pi,{getController:()=>turnController,getSession:()=>session});
   if(monitor.openSplit)installSplitCommand(pi,{getSession:()=>session,openSplit:spec=>monitor.openSplit(spec)});
   if(model.pacer)installPaceCommand(pi,{pacer:model.pacer});
   pi.on('turn_start',(_event,ctx)=>{turnController?.onTurnStart(ctx.ui);});
   pi.on('model_select',(event,ctx)=>{Object.assign(worker,workerSelection(event.model,worker.provider));settingsManager.applyOverrides({retry:retrySettingsFor(event.model.provider)});status.progress('route',undefined);return reasoningSelection.modelSelected(event,ctx);});
   pi.on('thinking_level_select',event=>{worker.thinkingLevel=event.level;});
   // 고정한 뒤에 달라진 폴더 목록과 동료 목록은 대화 끝에 알림으로 붙인다.
   pi.on('before_agent_start',()=>{const text=snapshot.changes({peers});return text?{message:{customType:'ade_workspace',content:text,display:false}}:undefined;});
   // 현재 날짜는 시스템 프롬프트에 고정하지 않고 첫 턴·날짜 변경·압축 뒤에만 대화 꼬리 알림으로 전한다(AGY 폴백 턴에도 날짜가 남는다).
   pi.on('before_agent_start',()=>{const text=dateNotice.next();return text?{message:{customType:'ade_date',content:text,display:false}}:undefined;});
   pi.on('before_agent_start',async(e,ctx)=>{activePrompt=prompt();if(ctx.model?.provider==='anthropic'&&!piCanUseAnthropic({runtimeDir}))throw Error('Claude를 Pi 메인으로 쓰려면 Anthropic API 키(settings/.env의 ANTHROPIC_API_KEY)나 Pi 콘솔의 /login anthropic 로그인이 필요합니다. Claude Code를 실행하는 연결은 위임 워커로 쓰세요.');if(ctx.model){settingsManager.applyOverrides({retry:retrySettingsFor(ctx.model.provider)});Object.assign(worker,workerSelection(ctx.model,worker.provider));}const fresh=!runActive;if(fresh){standaloneRetryId=undefined;retryReporter.reset();runId=runId||crypto.randomUUID();runActive=true;await emit('run_started',{model:worker.model,provider:worker.provider});}if(e.messageType==='user')await emit('user_message',{text:e.prompt,...(intakeId&&e.prompt===initialMessage?{intakeId}:{})});if(e.messageType==='custom'&&e.message.customType==='ade_retry')await emit('user_message',{text:'/retry · 실패한 지점에서 이어서 진행',manualRetry:true});if(fresh)run.runStarted({runId,instruction:e.messageType==='user'?e.prompt:''});const inbox=await monitor.request('inbox',{},{signal:AbortSignal.timeout(5000)}).then(inbox=>{status.link('inbox',undefined);return inbox;}).catch(()=>{status.link('inbox','추가 지시 확인 대기 · 지시는 서버에 보존됨');return {messages:[]};});const messages=tracker.select(inbox.messages??[]);return {systemPrompt:activePrompt,...(messages.length?{message:{customType:'ade_inbox',content:messages.map(m=>`[${m.from}] ${m.text}`).join('\n\n'),display:true,details:{messageIds:tracker.ids()}}}:{})};});
   pi.on('agent_start',async()=>{const ids=tracker.begin();if(ids.length){try{await monitor.request('inbox_ack',{ids},{signal:AbortSignal.timeout(5000)});tracker.acknowledge(ids);}catch{status.link('inbox','ADE 수신 확인 대기 · 지시는 현재 대화에 포함됨');}}});
   pi.on('before_provider_request',async e=>{retryReporter.requestStarted();const id=crypto.randomUUID(),record=redact({id,at:new Date().toISOString(),workerId:worker.id,runId,transport:'pi-tui',systemPrompt:activePrompt,payload:e.payload,auditScope:'Pi serialized provider body; authentication headers excluded.'});const written=writeRequestRecord(path.join(runtimeDir,'workers',worker.id,'requests'),id,record,{parts:requestParts});debug.write('provider.request',debugRequestRecord(record,written),{context:{runId,requestId:id}});await emit('request',{id,at:record.at,systemPrompt:record.systemPrompt});});
   if(triadCapable)pi.on('agent_before_settle',e=>conductor.beforeSettle(e));
   pi.on('agent_settled',async e=>{retryReporter.handle(e);const last=session.messages.filter(m=>m.role==='assistant').at(-1);const data={text:session.getLastAssistantText()||'',sessionFile:sessionManager.getSessionFile(),error:last?.errorMessage,runId};const completion=settledProviderRun(last,data);run.runSettled({aborted:e.aborted,error:completion.type==='run_failed'?completion.data?.error||data.error||'실행 실패':undefined,text:data.text});runActive=false;runId=undefined;await emit(e.aborted?'cancelled':completion.type,completion.data);});
   pi.on('session_start',async(_event,ctx)=>{ui=ctx.ui;turnController?.setUi(ctx.ui);setMonitorStatus(monitor.connectionStatus);run.sessionStarted();settingsManager.applyOverrides({retry:retrySettingsFor(ctx.model?.provider||worker.provider)});await installNativeArgumentCompletion(ctx,{modelRuntime:model.modelRuntime,allowProvider:provider=>provider!=='anthropic'||piCanUseAnthropic({runtimeDir}),onUserSubmit:text=>reasoningSelection.submitted(text,ctx)});pendingReady={capabilities:{newSessionRouting:!!onNewInstruction,manualRetry:true,vertexTransportAudit:true,requestPacing:!!model.pacer,vertexLocation:model.getVertexLocation?.(),autoRetry:settingsManager.getRetrySettings(),piVersion:VERSION},sessionFile:sessionManager.getSessionFile(),systemPrompt:prompt(),sessionId:sessionManager.getSessionId()};if(routing.armed){const capabilities=pendingReady.capabilities;pendingReady=undefined;monitor.sessionFile=null;return emit('session_ready',{capabilities,awaitingInstruction:true});}if(!deferReady)await activate();});
   pi.on('session_tree',()=>{if(session)resetCliMainSessions(session,'tree');});
   pi.on('session_shutdown',async e=>{if(e.reason==='quit')await close();});
  }]}});
  const result=await createAgentSessionFromServices({services,sessionManager,sessionStartEvent,model:model.getModel(worker.provider,worker.model),thinkingLevel:worker.thinkingLevel||'medium',tools:['read','write','edit','grep','find','ls',...currentTools.map(t=>t.name)],customTools:currentTools});session=result.session;
  agyMain=installAgyMain({
   session,runtimeDir,cwd,
   enabled:agyMainOptions?.enabled??routingConfig.agyFirst,
   exe:agyMainOptions?.exe??(()=>agyExecutable({configured:agyExe})),
   reserveRatio:agyMainOptions?.reserveRatio??routingConfig.quotaReserveRatio,
   getTools:()=>currentTools,
   // AGY는 ~/.gemini/GEMINI.md를 스스로 읽으므로 개인 지침은 빼고 프로젝트·조율·ADE MCP 안내만 덧붙인다.
   getSystemPromptAppend:()=>buildPrompt({libraryRoot:monitor.libraryRoot,project,worker,peers,snapshot,folderPolicyFile:'',imageGuide:false,triad:{enabled:false}})+'\n\nADE coordination and project tools (delegate_tasks, wait_for_ade_task, consult_models, conclude_consultation, team_status, set_task_attention, send_message, preview, image_info, image_region, recall_session) are exposed via the connected "ade" MCP server.',
   getTurnPreface:()=>triadCapable&&conductor.active?`Consultation mode is ON for this instruction (max ${MAX_ROUNDS} rounds). Define the agenda and call the ADE MCP tool consult_models before giving your final answer, then record your decision with conclude_consultation.`:'',
   onStatus:text=>{status.progress('route',text);if(text?.startsWith('AGY 구독'))status.progress('vertex',undefined);},
   onGuardBlock:({verdict})=>{if(verdict?.message)ui?.notify(verdict.message,'warning');},
   onFilesChanged:()=>void emit('files_changed',{}),
   onTrailingUsage:({usage,stopReason})=>void emit('usage',{usage,stopReason}),
   onToolMetadata:meta=>{turnController?.updateToolMetadata(meta);},
   onDetachedChange:waiting=>{turnController?.setDetachedWaiting(waiting);},
   trace:(name,data,level)=>debug.write(name,data,{level,context:{runId}}),
   ...(agyMainOptions??{}),
  });
  claudeMain=installClaudeMain({
   session,runtimeDir,workerId:worker.id,workerProvider:worker.provider,project,cwd,
   enabled:claudeMainOptions?.enabled??routingConfig.claudeCliFirst,
   exe:claudeMainOptions?.exe??(()=>claudeExecutable({configured:claudeExe})),
   reserveRatio:claudeMainOptions?.reserveRatio??routingConfig.quotaReserveRatio,
   getTools:()=>currentTools,
   // Claude CLI는 --setting-sources=로 CLAUDE.md를 읽지 않으므로 개인 지침을 포함하고 triad는 고정 false로 캐시를 유지한다.
   getSystemPrompt:()=>buildPrompt({libraryRoot:monitor.libraryRoot,project,worker,peers,snapshot,imageGuide:true,triad:{enabled:false}}),
   getTurnPreface:()=>triadCapable&&conductor.active?`Consultation mode is ON for this instruction (max ${MAX_ROUNDS} rounds). Define the agenda and call the ADE tool consult_models before giving your final answer, then record your decision with conclude_consultation.`:'',
   getRunId:()=>runId,
   requestParts,
   handoffToAgy:(turnMessages,opts)=>agyMain?.runHandoff?.(turnMessages,opts),
   onStatus:text=>{status.progress('route',text);if(text?.startsWith('Claude CLI 구독'))status.progress('vertex',undefined);},
   onFilesChanged:()=>void emit('files_changed',{}),
   onTrailingUsage:({usage,stopReason})=>void emit('usage',{usage,stopReason}),
   onRequest:e=>void emit(e.type,e),
   onToolMetadata:meta=>{turnController?.updateToolMetadata(meta);},
   trace:(name,data,level)=>debug.write(name,data,{level,context:{runId}}),
   ...(claudeMainOptions??{}),
  });
  const cliMainFacade={
   get active(){return Boolean(claudeMain?.active||agyMain?.active);},
   hasPendingDetached:()=>Boolean(agyMain?.hasPendingDetached?.()),
   hasActiveTools:()=>Boolean(claudeMain?.hasActiveTools?.()||agyMain?.hasActiveTools?.()),
   requestSteer:opts=>(claudeMain?.active?claudeMain.requestSteer(opts):agyMain?.active?agyMain.requestSteer(opts):{applied:false,reason:'inactive'}),
   clearSteerPending:()=>{claudeMain?.clearSteerPending?.();agyMain?.clearSteerPending?.();},
  };
  turnController=attachTurnController(session,{getAgyMain:()=>cliMainFacade,getUi:()=>ui});
  session.subscribe(e=>{if(e.type==='compaction_start'&&!runActive){standaloneRetryId=crypto.randomUUID();retryReporter.reset();}retryReporter.handle(e);if(e.type==='compaction_end'){if(e.result&&!e.aborted)dateNotice.reset();if(standaloneRetryId)void emit('progress',{phase:'pacing',standalone:true,pacing:{status:e.aborted?'cancelled':'finished',operationId:standaloneRetryId,nextAttemptAt:null}});standaloneRetryId=undefined;status.progress('pacing',undefined);}if(!receiptScheduled&&initialMessage&&e.type==='message_end'&&e.message?.role==='user'&&(typeof e.message.content==='string'?e.message.content:(e.message.content||[]).filter(part=>part.type==='text').map(part=>part.text).join(''))===initialMessage){receiptScheduled=true;setImmediate(()=>{const saved=sessionManager.getBranch().some(entry=>entry.type==='message'&&entry.message?.role==='user'&&(typeof entry.message.content==='string'?entry.message.content:(entry.message.content||[]).filter(part=>part.type==='text').map(part=>part.text).join(''))===initialMessage);if(!saved){debug.write('intake.delivery_unconfirmed',{intakeId},{level:'error'});return;}void onInitialAccepted({sessionFile:sessionManager.getSessionFile(),sessionId:sessionManager.getSessionId()}).catch(error=>{debug.write('intake.receipt_error',{intakeId,error},{level:'error'});status.link('intake','첫 지시는 대화에 저장됨 · 전달 확인 응답 대기 (자동 재전송 없음)');});});}if(e.type==='compaction_start'||e.type==='compaction_end')void emit('progress',{phase:e.type,reason:e.reason,tokensBefore:e.result?.tokensBefore,aborted:e.aborted,error:e.errorMessage,sessionFile:sessionManager.getSessionFile(),originalsPreserved:true});if(e.type==='message_update'&&e.assistantMessageEvent?.type==='text_delta')void emit('output',{delta:e.assistantMessageEvent.delta});if(e.type==='tool_execution_start')void emit('tool_start',{toolCallId:e.toolCallId,name:e.toolName,args:e.args});if(e.type==='tool_execution_update')void emit('tool_update',{toolCallId:e.toolCallId,name:e.toolName,result:e.partialResult});if(e.type==='tool_execution_end')void emit('tool_end',{toolCallId:e.toolCallId,name:e.toolName,result:e.result,isError:e.isError});if(e.type==='message_end'&&e.message?.role==='assistant')void emit('usage',{usage:rawUsageOfCliMessage(session,e.message)??e.message.usage,stopReason:e.message.stopReason});});
  return {...result,services,diagnostics:services.diagnostics};
 };
 // 이어져 있을 때는 칸을 비운다. 이상이 있을 때만 문구가 나온다.
 function setMonitorStatus(connection) {
  if (!connection) return;
  let label;
  if (connection.reconnectRequired) label = 'ADE 연결 만료 · Pi를 다시 여세요';
  else if (!connection.connected) {
   if (connection.receivingCommands) label = 'ADE 실행 기록 전송 재시도 중';
   else if (connection.sendingEvents) label = 'ADE 지시 수신 재연결 중';
   else label = 'ADE 연결 끊김 · 로컬 Pi 유지';
  } else if (connection.rejectedEvent) label = 'ADE 일부 이벤트 거절 · 격리 기록 저장됨';
  status.link('monitor',label);
 }
 const pendingTeams=new Map();const sessions=path.join(dir,'sessions');const previous=freshSession?undefined:monitor.sessionFile||worker.sessionFile;
 if(requireSessionFile&&(!previous||!fs.existsSync(previous)))throw Error('요청한 Pi 세션 파일을 찾을 수 없어 작업을 이어가지 못했습니다.');
 const manager=previous&&fs.existsSync(previous)?SessionManager.open(previous,sessions,project.path):SessionManager.create(project.path,sessions);
 host=await createAgentSessionRuntime(factory,{cwd:project.path,agentDir:dir,sessionManager:manager});
 async function activate(){setMonitorStatus(monitor.connectionStatus);deferReady=false;if(pendingReady){await emit('session_ready',pendingReady);monitor.sessionFile=pendingReady.sessionFile;pendingReady=undefined;}}
 async function close({disconnect=true}={}){if(closed)return;closed=true;inboxTracker?.clear();debug.write('host.close',{runId,runActive});turnController?.dispose();turnController=undefined;await claudeMain?.dispose();claudeMain=undefined;await agyMain?.dispose();agyMain=undefined;for(const c of pendingTeams.values())c.abort();teamTools?.dispose();await currentTools?.dispose();if(disconnect)await monitor.close();model.close?.();await debug.close();}
 async function command(message){debug.write('command.receive',message,{context:{runId:message.runId??runId}});if(message.type==='context'){peers=message.peers;return;}if(message.type==='cancel'){if(message.runId&&message.runId!==runId)return;if(message.retryId&&message.retryId!==standaloneRetryId)return;await host.session.abort();return;}if(message.type==='message'){if(runActive){await host.session.steer(message.message);await emit('message_received',{messageId:message.messageId,text:message.message});}else await emit('message_queued',{messageId:message.messageId,text:message.message,delivery:'next_turn'});return;}if(message.type==='run'){if(runActive||runId)throw Error('Pi main already running');runId=message.runId;try{await host.session.prompt(message.message);}catch(error){debug.write('command.error',{error},{level:'error',context:{runId}});const failedRun=runId;runActive=false;runId=undefined;await emit('run_failed',{runId:failedRun,error:error.message});throw error;}} }
 const closeReason=({includeRouting=true}={})=>activePiWork(host.session,{running:runActive,pendingCommand:!!runId,team:pendingTeams.size,triad:triad?.collecting,routing:includeRouting?isRouting?.():false});
 return {runtime:host,command,close,activate,closeReason,get routing(){return routing;},get triadSettings(){return {...triadSettings.snapshot(),source:triadSettings.source};},notify:(text,level='info')=>ui?.notify(text,level),setMonitorStatus,run:({runtime=host,getCloseReason=closeReason,openResumeSelector,onMode,terminal=new AdePiTerminal({projectName:project.name})}={})=>{const mode=new GuardedMode(runtime,{verbose:false,terminal});mode.getCloseReason=getCloseReason;if(openResumeSelector)mode.openResumeSelector=openResumeSelector;onMode?.(mode);return mode.run();}};
}catch(error){debug.write('host.error',{error},{level:'error'});await debug.close();throw error;}
}
