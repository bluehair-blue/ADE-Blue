import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fork,spawn} from 'node:child_process';
import {discoverProviders,listProviderModels,ownedAuthStamp} from './model-runtime.mjs';
import {redact} from './prompt.mjs';
import {readRequestRecord} from './request-records.mjs';
import {uiPayload} from './ui-payload.mjs';
import {requireSelection,CLAUDE_CLI_TRANSPORT} from './connections.mjs';
// 워커와 주고받는 길. 포크한 자식 프로세스와 외부 Pi 콘솔이 같은 모양(send, isAlive, close, forceStop)을 갖는다.
function forkTransport(child){
 return {
  send:message=>child.send(message),
  isAlive:()=>child.connected!==false&&child.exitCode===null,
  forceStop(){if(child.exitCode!==null||child.signalCode)return;const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});killer.on('error',()=>child.kill());},
  close:()=>new Promise(resolve=>{let timer;const done=()=>{clearTimeout(timer);child.off('exit',done);resolve();};if(child.exitCode!==null||child.signalCode)return done();child.once('exit',done);timer=setTimeout(()=>{if(child.exitCode===null)child.kill();done();},4000);timer.unref();if(child.connected===false)child.kill();else child.send({type:'shutdown'});}),
 };
}
// worker_status에는 상태만 싣는다. 응답 전문과 시스템 프롬프트는 output 이벤트와 /api/threads/:id가 준다. sessionFile은 대화 등록(server.mjs의 noteConversation, state-db.mjs의 collectEventRunMeta)이 읽는다.
// 동료 목록에 넣는 워커. Pi 콘솔(외부)은 연결돼 있는 동안, 포크한 워커는 끝나기 전까지다. 끝난 Pi 콘솔도 run_finished로 completed가 되므로 연결 여부로만 본다.
const finishedStatuses=new Set(['completed','failed','cancelled','interrupted','not_configured']);
export const activePeer=w=>w.external?w.externalConnected===true:!finishedStatuses.has(w.status);
const workerStatus=w=>({id:w.id,status:w.status,error:w.error??null,runId:w.runId,taskId:w.taskId,retry:w.retry??null,pacing:w.pacing??null,updatedAt:w.updatedAt,...(w.sessionFile?{sessionFile:w.sessionFile}:{})});
// 연결이 꺼져 있을 때 관제 화면에 보이는 고치는 법 한 줄.
export function providerReason(p){
 if(p.available)return '';
 if(p.status==='missing_executable')return 'Claude Code 실행 파일을 찾지 못했습니다. settings.json의 claudeExe에 경로를 적거나 PATH에 두세요.';
 if(p.status==='no_models')return '로그인은 있으나 이 연결로 쓸 수 있는 모델이 없습니다. 연결의 provider와 model을 확인하세요.';
 if(p.provider==='google-vertex')return 'Vertex 자격이 없습니다. settings/.env에 GOOGLE_APPLICATION_CREDENTIALS(서비스 계정 키 파일의 경로)와 GOOGLE_CLOUD_PROJECT를 적고 서버를 다시 켜세요.';
 return `로그인이 없습니다. ADE 폴더에서 npm run login -- ${p.provider}로 구독에 로그인하거나 settings/.env에 그 공급자의 API 키를 넣고 서버를 다시 켜세요.`;
}
export class Workers{
 constructor({store,library,artifacts,runtimeDir,loadModels=listProviderModels}){Object.assign(this,{store,library,artifacts,runtimeDir,loadModels});this.children=new Map();this.launching=new Set();this.cancelledLaunches=new Set();this.providers=[];this.debug=store.debug;let changed=false;for(const worker of store.state.workers)if(worker.externalConnected||worker.activeSurfaceId){worker.externalConnected=false;worker.activeSurfaceId=null;changed=true;}if(changed)store.save();}
 trace(event,w,data={},level='info'){this.debug?.write(event,data,{level,context:{workerId:w?.id,projectId:w?.projectId,runId:w?.runId,taskId:w?.taskId,provider:w?.provider}});}
 async refresh(){this.providers=(await discoverProviders()).map(p=>({...p,name:p.label,reason:providerReason(p),models:[{id:p.model,name:p.model}]}));this.debug?.write('providers.refreshed',{providers:this.providers});return this.providers;}
 // 연결 상태는 부를 때마다 다시 읽고, 모델 목록은 읽어 두었다가 Copilot 로그인이 바뀌면(계정마다 열린 모델이 다르다) 다시 읽는다. 목록을 읽지 못하면 models는 null이다.
 async catalog(){const providers=await this.refresh(),stamp=ownedAuthStamp();if(!this.modelLists||this.modelStamp!==stamp){this.modelStamp=stamp;this.modelLists=await Promise.resolve().then(()=>this.loadModels()).then(groups=>new Map(groups.map(group=>[group.id,group.models])),error=>{this.debug?.write('providers.catalog_failed',{error},{level:'warn'});return null;});}return providers.map(p=>({id:p.id,label:p.name||p.label||p.id,available:!!p.available,reason:p.reason||'',defaultModel:p.model,models:this.modelLists?.get(p.id)??null}));}
 get(id){const w=this.store.state.workers.find(x=>x.id===id);if(!w)throw new Error('워커를 찾을 수 없습니다.');return w;}
 inTransaction(work){return this.store.transaction?this.store.transaction(work):work();}
 update(w,changes){const wasPeer=activePeer(w);this.inTransaction(()=>{Object.assign(w,changes,{updatedAt:new Date().toISOString()});this.store.save({worker:w});this.store.event('worker_status',{workerId:w.id,projectId:w.projectId,worker:workerStatus(w)});});if(activePeer(w)!==wasPeer)this.updatePeers(w.projectId);}
 async create({projectId,provider,model,name,thinkingLevel,role='worker',readOnly=false}){const fallback=provider?null:requireSelection('worker',this.providers);provider=provider||fallback.connection;model=model||fallback?.model;thinkingLevel=thinkingLevel||fallback?.thinkingLevel||'medium';const p=this.library.get(projectId);const d=this.providers.find(p=>p.id===provider);if(!d)throw new Error('지원하지 않는 공급자입니다.');const w={id:crypto.randomUUID(),projectId,name:name?.trim()||d.label+' '+(this.store.state.workers.filter(w=>w.projectId===projectId&&w.provider===provider).length+1),provider,model:model||d.model,thinkingLevel,role:role==='main'?'main':'worker',...(role!=='main'&&readOnly===true?{readOnly:true}:{}),status:d.available?'idle':'not_configured',output:'',createdAt:new Date().toISOString()};this.store.state.workers.push(w);this.store.save({worker:w});this.store.event('worker_created',{workerId:w.id,projectId,worker:w});this.updatePeers(projectId);return w;}
 // 한 워커에게 넘기는 동료 목록. 자기 자신과 끝났거나 연결이 끊긴 워커는 뺀다.
 peers(projectId,selfId){return this.store.state.workers.filter(w=>w.projectId===projectId&&w.id!==selfId&&activePeer(w)).map(({id,name,provider})=>({id,name,provider}));}
 // 상태 변경(트랜잭션 안일 수도 있다)에서 불리므로 받는 쪽 하나의 실패가 상태 저장을 깨지 않게 한다.
 updatePeers(projectId){for(const w of this.store.state.workers){if(w.projectId!==projectId)continue;const child=this.children.get(w.id);if(!child||child.transport.isAlive?.()===false)continue;try{child.transport.send({type:'context',peers:this.peers(projectId,w.id)});}catch(error){this.trace('worker.peers_send_error',w,{error},'warn');}}}
 async ensure(w){if(this.children.has(w.id))return this.children.get(w.id).ready;if(!this.providers.some(p=>p.id===w.provider))throw Error(`설정의 연결 목록에 ${w.provider} 연결이 없습니다. settings/settings.json의 connections에 같은 id로 다시 적거나 다른 연결로 새 워커를 쓰세요.`);if(w.external)throw Error('Pi 지시 창이 연결되어 있지 않습니다. Agent Monitor에서 다시 여세요.');const project=this.library.get(w.projectId);const child=fork(path.join(import.meta.dirname,'worker.mjs'),[],{cwd:project.path,windowsHide:true,stdio:['ignore','pipe','pipe','ipc']});this.trace('worker.spawn',w,{pid:child.pid,cwd:project.path,entry:'worker.mjs'});const state={transport:forkTransport(child),teamControllers:new Map()};state.ready=new Promise((resolve,reject)=>{state.resolve=resolve;state.reject=reject;});this.children.set(w.id,state);
  let stderrTail='';child.stderr.on('data',b=>{const text=redact(b.toString());stderrTail=(stderrTail+text).slice(-8192);this.store.event('runtime_log',{workerId:w.id,projectId:w.projectId,text});});
  child.stdout.on('data',b=>this.store.event('runtime_log',{workerId:w.id,projectId:w.projectId,text:redact(b.toString())}));
  child.on('message',msg=>{
   if(msg.type!=='event')this.trace('worker.ipc',w,{message:msg});
   if(msg.type==='ready'){if(msg.sessionFile)w.sessionFile=msg.sessionFile;w.systemPrompt=msg.systemPrompt;this.store.save({worker:w});state.resolve(state);return;}
   if(msg.type==='team_request_cancel'){state.teamControllers.get(msg.id)?.abort();return;}
   if(msg.type==='team_request'){const controller=new AbortController();state.teamControllers.set(msg.id,controller);Promise.resolve().then(()=>{if(!this.team)throw Error('팀 연결이 없습니다.');return this.team.request(w.id,msg.name,msg.args,{signal:controller.signal,onUpdate:result=>{if(child.connected)child.send({type:'team_progress',id:msg.id,result});}});}).then(result=>{if(child.connected)child.send({type:'team_response',id:msg.id,result});},error=>{if(child.connected)child.send({type:'team_response',id:msg.id,error:error.message,...(error.status?{status:error.status}:{})});}).finally(()=>state.teamControllers.delete(msg.id));return;}
   if(msg.type==='peer_message'){try{const r=this.message({from:w.id,to:msg.data.recipient,text:msg.data.message});child.send({type:'peer_response',id:msg.id,result:r});}catch(e){child.send({type:'peer_response',id:msg.id,error:e.message});}return;}
   if(msg.type==='event')this.applyExecutionEvent(w,state,msg.event);
  });
  child.on('error',e=>{this.trace('worker.process_error',w,{error:e},'error');state.reject(e);this.update(w,{status:'failed',error:e.message});});
  child.on('exit',(code,signal)=>{clearTimeout(state.cancelTimer);state.toolPaths?.clear();this.trace('worker.exit',w,{pid:child.pid,code,signal,stopping:!!state.stopping},code&&!state.stopping?'error':'info');for(const controller of state.teamControllers.values())controller.abort();if(this.children.get(w.id)===state)this.children.delete(w.id);state.reject(new Error('워커 프로세스 종료: '+code));if(['running','starting','cancelling','waiting_tool'].includes(w.status))this.update(w,{status:state.stopping?'cancelled':'failed',error:state.stopping?null:stderrTail.slice(-1000)||'워커 프로세스가 중단되었습니다.'});});
  // requestParts: 이 서버는 조각으로 나눠 쓴 요청 기록을 읽을 수 있다(예전 서버가 띄운 워커는 이 값이 없어 통째로 쓴다).
  child.send({type:'init',config:{runtimeDir:this.runtimeDir,libraryRoot:this.library.root,project,requestParts:true,worker:w,peers:this.peers(w.projectId,w.id)}});return state.ready;
 }
 applyExecutionEvent(w,state,e){
// Full source events are persisted by worker/Pi logs; Store owns the UI event history.
if(e.runId&&w.runId&&e.runId!==w.runId){this.store.event('stale_worker_event',{workerId:w.id,projectId:w.projectId,runId:e.runId,eventType:e.type,currentRunId:w.runId});return;}
this.trace('worker.event_received',w,{type:e.type,toolCallId:e.toolCallId,requestId:e.id,isError:e.isError});
this.inTransaction(()=>{
const event={...redact(uiPayload(e,w.preview)),workerId:w.id,projectId:w.projectId};
if(['run_finished','run_failed','cancelled'].includes(e.type)){clearTimeout(state.cancelTimer);state.cancelTimer=undefined;state.toolPaths?.clear();delete w.editingFile;w.retry=null;w.pacing=null;}
   if(e.type==='output')w.output=((w.output||'')+(e.delta||e.text||'')).slice(-250000);
   if(e.type==='run_started')this.update(w,{status:'running',error:null,retry:null,pacing:null,startedAt:new Date().toISOString()});
   
  if(e.type==='progress'&&e.phase==='pacing'&&e.pacing){
    const pacing=e.pacing,standalone=!!e.standalone,terminal=['finished','cancelled'].includes(pacing.status);
    state.closedPacing??=new Set();
    if(standalone&&(!pacing.operationId||state.closedPacing.has(pacing.operationId)))return;
    if(standalone&&w.pacing?.standalone&&w.pacing.operationId!==pacing.operationId&&pacing.status!=='waiting')return;
    if(!standalone&&!['starting','running','waiting_tool','cancelling'].includes(w.status))return;
    if(standalone&&terminal){state.closedPacing.add(pacing.operationId);if(state.closedPacing.size>100)state.closedPacing.delete(state.closedPacing.values().next().value);}
    if(!standalone||!terminal||w.pacing?.operationId===pacing.operationId)this.update(w,{pacing:terminal?null:{...pacing,standalone,runId:standalone?undefined:e.runId||w.runId}});
   }
  if(e.type==='progress'&&e.phase==='retry'&&e.retry){
    const terminal=['succeeded','exhausted','cancelled'].includes(e.retry.status);
    if(!e.standalone||!terminal||w.retry?.operationId===e.retry.operationId)this.update(w,{retry:e.standalone&&terminal?null:{...e.retry,standalone:!!e.standalone,runId:e.standalone?undefined:e.runId||w.runId}});
   }
   if(e.type==='run_finished')this.update(w,{status:'completed',output:e.text||w.output,...(e.sessionFile?{sessionFile:e.sessionFile}:{}),...(e.nativeSessionId?{nativeSessionId:e.nativeSessionId}:{}),finishedAt:new Date().toISOString()});
   if(e.type==='run_failed'){this.update(w,{status:'failed',error:e.error});state.reject(new Error(e.error));}
   if(e.type==='cancelled')this.update(w,{status:'cancelled'});
   if(e.type==='usage'){w.usage=e.usage;this.store.save({worker:w});}
   // Pi 콘솔의 협의 켜짐 상태. ADE 머리말이 디렉터 모델 옆에 보여 준다.
   if(e.type==='triad_mode'&&['on','off','once'].includes(e.mode)){w.triad={mode:e.mode,models:!!e.models};this.store.save({worker:w});}
   if(e.type==='native_session'&&e.nativeSessionId){w.nativeSessionId=e.nativeSessionId;this.store.save({worker:w});}
   if(e.type==='message_received'&&e.messageId){w.inbox=(w.inbox||[]).filter(message=>message.id!==e.messageId);this.store.save({worker:w});}
   if(e.type==='tool_start'&&['write','edit'].includes(e.name?.toLowerCase())&&(e.args?.path||e.args?.file_path)){const file=e.args.path||e.args.file_path;w.editingFile=file;this.store.event('editing',{workerId:w.id,projectId:w.projectId,path:file});state.toolPaths??=new Map();state.toolPaths.set(e.toolCallId,e.args.file_path||file);}
   if(e.type==='tool_end'){const file=state.toolPaths?.get(e.toolCallId);if(file){if(!e.isError)try{this.artifacts.register(w.projectId,file,w.id,w.runId);}catch{}state.toolPaths.delete(e.toolCallId);delete w.editingFile;}}
   if(e.type==='preview'){w.preview=e.preview;if(e.preview?.path)try{const a=this.artifacts.register(w.projectId,e.preview.path,w.id,w.runId);if(a)w.preview.artifactId=a.id;}catch{}this.store.save({worker:w});}
   this.store.event(e.type,event);
});
 }
 async run(id,message,{runId=crypto.randomUUID(),taskId,continuation,externalConnection}={}){
  const w=this.get(id);if(typeof message!=='string'||!message.trim())throw Error('지시를 입력하세요.');if(this.launching.has(id)||['running','starting','cancelling','waiting_tool'].includes(w.status))throw Error('이미 실행 중입니다. 메시지 전달 또는 중지를 사용하세요.');this.launching.add(id);
  const checkCancelled=()=>{if(this.cancelledLaunches.has(id))throw Object.assign(Error('실행 시작이 취소되었습니다.'),{name:'AbortError'});};
  try{this.update(w,{status:'starting',output:'',error:null,retry:null,pacing:null,runId,taskId});if(!externalConnection)await this.refresh();checkCancelled();const d=this.providers.find(p=>p.id===w.provider);if(!externalConnection&&!d?.available){this.update(w,{status:'not_configured',error:d?.reason});throw Error(d?.reason||'공급자 연결을 확인하세요.');}this.store.event('user_message',{workerId:w.id,projectId:w.projectId,runId,taskId,text:message});
   if(externalConnection && (this.children.get(id)!==externalConnection||!externalConnection.transport.isAlive()))throw Error('Pi 연결이 변경되었습니다.');
   const c=externalConnection??await this.ensure(w);checkCancelled();c.stopping=false;const inbox=(w.inbox||[]).map(x=>'['+x.from+'] '+x.text).join('\n');w.inbox=[];this.store.save({worker:w});c.transport.send({type:'run',runId,taskId,...(continuation?{continuation:true}:{}),message:inbox?inbox+'\n\n'+message:message});return w;
  }catch(error){this.trace('worker.launch_failed',w,{error},'error');checkCancelled();if(w.status!=='not_configured')this.update(w,{status:'failed',error:error.message});throw error;}
  finally{this.launching.delete(id);this.cancelledLaunches.delete(id);this.store.event('worker_launch_settled',{workerId:id,projectId:w.projectId,runId,taskId});}
 }
 async cancel(id,{runId,retryId}={}){const w=this.get(id);if(retryId&&![w.retry,w.pacing].some(operation=>operation?.standalone&&operation.operationId===retryId&&['waiting','requesting'].includes(operation.status)))throw Object.assign(Error('이미 종료되었거나 다른 압축 작업입니다.'),{status:409});if(runId&&runId!==w.runId)throw Object.assign(Error('이미 다른 실행으로 전환되었습니다. 화면을 새로고침하세요.'),{status:409});this.trace('worker.cancel_requested',w,{});const launchPending=this.launching.has(id);if(launchPending){this.cancelledLaunches.add(id);this.update(w,{status:'cancelled',error:null});}if(!retryId&&w.role==='main'&&this.team)await this.team.cancelOwner(id);if(launchPending)return w;const c=this.children.get(id);if(!c)return w;if(!c.external&&!retryId)c.stopping=true;if(!retryId)this.update(w,{status:'cancelling'});c.transport.send({type:'cancel',...(retryId?{retryId}:w.runId?{runId:w.runId}:{})});if(c.external||retryId)return w;clearTimeout(c.cancelTimer);c.cancelTimer=setTimeout(()=>{if(w.status==='cancelling')c.transport.forceStop();},5000).unref();return w;}
 message({from='user',to,text}){const target=this.get(to);if(typeof text!=='string'||!text.trim())throw new Error('전달할 메시지를 입력하세요.');if(from!=='user'&&this.get(from).projectId!==target.projectId)throw new Error('같은 프로젝트의 워커에게 전달할 수 있습니다.');const e=this.store.event('shared_message',{projectId:target.projectId,workerId:to,from,to,text});this.store.state.messages.push(e);target.inbox=[...(target.inbox||[]),{id:e.id,from,text}];this.store.save({worker:target,message:e});const c=this.children.get(to),deliver=!!c&&target.status==='running'&&this.providers.find(p=>p.id===target.provider)?.transport!==CLAUDE_CLI_TRANSPORT;if(deliver)c.transport.send({type:'message',messageId:e.id,message:`[${from}] ${text}`});return {submitted:deliver,delivered:false,queued:!deliver,id:e.id};}
 requests(id,{summary=false,id:requestId}={}){this.get(id);const dir=path.join(this.runtimeDir,'workers',id,'requests');if(!fs.existsSync(dir))return requestId?null:[];
  const owned=name=>{const file=path.join(dir,name);const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw Error('Request audit must be an owned regular file');return {file,stat};};
  // 기록은 큰 조각을 따로 둔 형식일 수 있다. readRequestRecord가 원래 모양으로 되돌린다(통째로 쓴 예전 기록은 그대로).
  if(requestId!==undefined){if(typeof requestId!=='string'||!/^[a-zA-Z0-9_-]+$/.test(requestId))throw Error('Invalid request id');return readRequestRecord(owned(requestId+'.json').file);}
  return fs.readdirSync(dir).filter(x=>x.endsWith('.json')).map(name=>{const {file,stat}=owned(name);return summary?{id:name.slice(0,-5),at:stat.mtime.toISOString(),bytes:stat.size}:readRequestRecord(file);}).sort((a,b)=>a.at.localeCompare(b.at));}
 async close(){const states=[...this.children.values()];for(const c of states){clearTimeout(c.cancelTimer);c.stopping=true;}await Promise.all(states.map(c=>c.transport.close()));}
}
