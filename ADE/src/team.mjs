import path from 'node:path';
import crypto from 'node:crypto';
import {ATTENTION_LEVELS,THINKING_LEVELS} from './team-tools.mjs';
import {conversationKey} from './state-db.mjs';
import {defaultSelection,providerOf,requireSelection} from './connections.mjs';
import {agyPaidFallbackBlocked,agyFallbackBlockedError} from './agy-cli.mjs';
// 워커를 만들기 전에 거절한 요청. 422는 "아무것도 내보내지 않았다"는 뜻으로 Pi 쪽이 구분해 읽는다.
const rejected=message=>Object.assign(Error(message),{status:422,code:'TASK_REJECTED'});
const active=new Set(['queued','starting','running','intervening','cancelling']);
const busy=new Set(['starting','running','waiting_tool','cancelling']);
const abortError=()=>Object.assign(Error('팀 작업 대기가 중지되었습니다.'),{name:'AbortError'});
export class Team{
 constructor({store,workers,library,workerDefault=providers=>defaultSelection('worker',providers),agyFirst=()=>false}){Object.assign(this,{store,workers,library,workerDefault,agyFirst});store.state.tasks??=[];this.mainLocks=new Map();this.allocation=Promise.resolve();this.waiters=new Set();this.closed=false;
  for(const task of store.state.tasks)if(active.has(task.status)){task.status='interrupted';task.error='앱 실행이 중단되었습니다. 기존 결과는 보존되며 자동 재전송하지 않습니다.';}
  store.save();
  this.listener=e=>{try{this.onEvent(e);}catch(error){if(store.txDepth)throw error;store.event('team_error',{projectId:e.projectId,error:error.message});}};
  store.on('event',this.listener);
 }
 get(id){const t=this.store.task?this.store.task(id):this.store.state.tasks.find(t=>t.id===id);if(!t)throw Error('분배된 작업을 찾을 수 없습니다.');return t;}
 update(t,changes){const write=()=>{Object.assign(t,changes,{updatedAt:new Date().toISOString()});this.store.save({task:t});this.store.event('task_status',{projectId:t.projectId,workerId:t.workerId,ownerId:t.ownerId,task:{id:t.id,status:t.status,error:t.error??null,runId:t.runId,attention:t.attention,updatedAt:t.updatedAt}});};return this.store.transaction?this.store.transaction(write):write();}
 async main(projectId,provider){if(this.mainLocks.has(projectId)){await this.mainLocks.get(projectId);return this.main(projectId,provider);}const op=this.ensureMain(projectId,provider);this.mainLocks.set(projectId,op);try{return await op;}finally{this.mainLocks.delete(projectId);}}
 async ensureMain(projectId,provider){const p=this.library.get(projectId);const old=this.store.state.workers.find(w=>w.id===p.mainWorkerId&&!w.surfaceId);if(old&&(!provider||old.provider===provider))return old;if(old&&(old.externalConnected||busy.has(old.status)||this.store.state.tasks.some(t=>t.ownerId===old.id&&active.has(t.status))))throw Error('진행 중인 팀 작업이 끝난 뒤 메인 모델을 변경할 수 있습니다.');const spec=provider?null:requireSelection('main',this.workers.providers),selected=provider||spec.connection;let w=this.store.state.workers.find(w=>w.projectId===projectId&&w.role==='main'&&!w.surfaceId&&w.provider===selected);if(!w)w=await this.workers.create({projectId,provider:selected,...(spec?.model?{model:spec.model}:{}),...(spec?.thinkingLevel?{thinkingLevel:spec.thinkingLevel}:{}),role:'main',name:'메인 · '+selected.toUpperCase()});p.mainWorkerId=w.id;this.store.save({project:p});this.store.event('main_selected',{projectId,workerId:w.id});return w;}
 async request(ownerId,name,args,options={}){const owner=this.workers.get(ownerId);if(owner.role!=='main')throw Error('메인 워커만 작업을 분배할 수 있습니다.');if(name==='team_status')return this.status(ownerId,args);if(name==='team_models')return this.models();if(name==='set_task_attention')return this.attention(ownerId,args);if(name!=='delegate_tasks')throw Error('알 수 없는 팀 도구입니다.');return this.delegate(owner,args.tasks,{...options,triad:args.triad});}
 // 연결이 확인된 공급자와 모델 목록.
 async models(){const providers=this.workers.catalog?await this.workers.catalog():(await this.workers.refresh()).map(p=>({id:p.id,label:p.name||p.label||p.id,available:!!p.available,reason:p.reason||'',defaultModel:p.model,models:null}));return {providers,thinkingLevels:THINKING_LEVELS,attentionLevels:ATTENTION_LEVELS};}
 // 디렉터가 진행 중인 작업의 주목도를 바꾼다. 바뀐 값은 task_status 이벤트로 ADE에 전달된다.
 attention(ownerId,{taskId,attention}={}){if(!ATTENTION_LEVELS.includes(attention))throw Error('주목도는 high, normal, low 중 하나입니다.');const t=this.get(taskId);if(t.ownerId!==ownerId)throw Error('이 메인 워커가 내보낸 작업이 아닙니다.');if(!active.has(t.status))throw Error('끝난 작업의 주목도는 바꿀 수 없습니다.');const previous=t.attention||'normal';if(previous!==attention)this.update(t,{attention,attentionChangedAt:new Date().toISOString()});return {id:t.id,title:t.title,attention,previous,changed:previous!==attention};}
 summary(t){return {id:t.id,title:t.title,provider:this.workers.get(t.workerId).provider,workerId:t.workerId,status:t.status,attention:t.attention||'normal',...(t.model?{model:t.model}:{}),...(t.thinkingLevel?{thinkingLevel:t.thinkingLevel}:{}),...(t.readOnly?{readOnly:true}:{}),error:t.error||null,outputChars:t.outputChars??(t.output||'').length,createdAt:t.createdAt,updatedAt:t.updatedAt};}
 status(ownerId,{limit=50,before,taskIds,includeOutput=false}={}){
  if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('team_status limit must be 1–100.');
  if(taskIds!==undefined&&(!Array.isArray(taskIds)||taskIds.length>20||taskIds.some(id=>typeof id!=='string')))throw Error('taskIds must contain at most 20 task IDs.');
  if(includeOutput&&(!taskIds?.length))throw Error('Full output requires explicit taskIds (at most 20).');
  const page=taskIds?{tasks:taskIds.map(id=>{const t=this.get(id);if(t.ownerId!==ownerId)throw Error('Task is not owned by this main worker.');return t;}),hasMore:false,nextBefore:null}:this.store.db.taskPage({ownerId,limit,before});return {tasks:page.tasks.map(t=>includeOutput?this.result(t):this.summary(t)),hasMore:page.hasMore,nextBefore:page.nextBefore};
 }
 result(t){
  const w=this.workers.get(t.workerId),runIds=new Set(Array.isArray(t.runIds)&&t.runIds.length?t.runIds:t.runId?[t.runId]:[]);
  const ownsArtifact=a=>a.projectId===t.projectId&&(a.runId?runIds.has(a.runId):a.workerId===t.workerId&&a.updatedAt>=t.createdAt&&(!t.finishedAt||a.updatedAt<=t.finishedAt));
  return {id:t.id,title:t.title,provider:w.provider,workerId:t.workerId,status:t.status,attention:t.attention||'normal',...(t.model||w.model?{model:t.model||w.model}:{}),thinkingLevel:t.thinkingLevel||w.thinkingLevel||'medium',...(t.readOnly?{readOnly:true}:{}),...(t.kind&&t.kind!=='task'?{kind:t.kind}:{}),output:t.output||'',error:t.error||null,files:t.files||[],interventions:t.interventions||[],artifacts:this.store.state.artifacts.filter(ownsArtifact).map(a=>({path:a.path,kind:a.kind}))};
 }
 // 협의 묶음 표시. 같은 협의의 같은 차수를 두 번 내보내지 않는다.
 triadMeta(owner,triad){if(triad===undefined||triad===null)return null;if(typeof triad.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(triad.id)||!Number.isInteger(triad.round)||triad.round<1||triad.round>9)throw rejected('협의 묶음 정보가 올바르지 않습니다.');if(this.store.state.tasks.some(t=>t.ownerId===owner.id&&t.triad?.id===triad.id&&t.triad.round===triad.round))throw rejected('이 협의의 같은 차수는 이미 내보냈습니다. 자동으로 다시 보내지 않습니다.');return {id:triad.id,round:triad.round};}
 // 모든 항목을 먼저 검사하고, 통과한 뒤에만 워커를 고르거나 만든다. 하나라도 거절되면 워커를 만들지 않는다.
 async allocate(owner,specs,{triad}={}){if(!Array.isArray(specs)||!specs.length)throw rejected('분배할 작업을 하나 이상 지정하세요.');const meta=this.triadMeta(owner,triad);
  // 디렉터가 고른 값과 설정의 기본 위임 값은 연결된 모델 목록에 비춰 본다. 둘 다 없는 묶음은 목록을 부르지 않는다.
  const configured=this.workerDefault(this.workers.providers),takesConfigured=spec=>configured?.connection===spec?.provider&&(spec.model===undefined&&configured.model!==undefined||spec.thinkingLevel===undefined&&configured.thinkingLevel!==undefined);
  const chosen=specs.some(spec=>spec?.model!==undefined||spec?.thinkingLevel!==undefined||takesConfigured(spec)),catalog=chosen&&this.workers.catalog?await this.workers.catalog():null;if(!catalog)await this.workers.refresh();
  const preset=this.workerDefault(this.workers.providers);
  const planned=specs.map(spec=>{if(!spec||typeof spec.instruction!=='string'||!spec.instruction.trim())throw rejected('각 워커의 작업 지시가 필요합니다.');const d=this.workers.providers.find(p=>p.id===spec.provider);if(!d?.available)throw rejected((d?.name||spec.provider)+' 연결을 확인하세요.');
   const attention=spec.attention??'normal';if(!ATTENTION_LEVELS.includes(attention))throw rejected('주목도는 high, normal, low 중 하나입니다.');
   if(spec.readOnly!==undefined&&typeof spec.readOnly!=='boolean')throw rejected('readOnly는 true 또는 false여야 합니다.');
   const readOnlyExplicit=meta||spec.readOnly!==undefined,readOnly=meta?true:spec.readOnly===true;
   if(spec.model!==undefined&&(typeof spec.model!=='string'||!spec.model.trim()))throw rejected('모델 이름이 올바르지 않습니다.');
   // 설정의 기본 위임 연결에서는 모델을 적지 않으면 거기 적힌 모델로 돌고, 그 모델로 도는 작업은 수준을 적지 않으면 거기 적힌 수준으로 돈다.
   const onPreset=preset?.connection===spec.provider,presetModel=onPreset?preset.model??d.model:undefined,model=spec.model??presetModel??d.model;
   const presetLevel=onPreset&&model===presetModel&&spec.thinkingLevel===undefined?preset.thinkingLevel:undefined,thinkingLevel=spec.thinkingLevel??presetLevel??'medium';
   if(!THINKING_LEVELS.includes(thinkingLevel))throw rejected((presetLevel?'설정의 기본 위임 추론 수준이 올바르지 않습니다. ':'')+'추론 수준은 '+THINKING_LEVELS.join(', ')+' 중 하나입니다.');
   const known=catalog?.find(p=>p.id===spec.provider)?.models;if(known){const entry=known.find(m=>m.id===model);
    if(!entry&&spec.model!==undefined)throw rejected((d.name||spec.provider)+'에 연결된 모델이 아닙니다: '+spec.model);
    if(!entry&&onPreset&&preset.model!==undefined)throw rejected('설정의 기본 위임 모델이 '+(d.name||spec.provider)+'에 연결된 모델이 아닙니다: '+model);
    if((spec.thinkingLevel!==undefined||presetLevel)&&entry?.thinkingLevels?.length&&!entry.thinkingLevels.includes(thinkingLevel))throw rejected((presetLevel?'설정의 기본 위임 추론 수준('+thinkingLevel+')을 쓸 수 없습니다. ':'')+model+'의 추론 수준: '+entry.thinkingLevels.join(', '));}
   return {spec,model,thinkingLevel,attention,readOnly,readOnlyExplicit,explicit:spec.model!==undefined||spec.thinkingLevel!==undefined};});
  const reserved=new Set(),free=w=>!reserved.has(w.id)&&!busy.has(w.status)&&!this.store.state.tasks.some(t=>t.workerId===w.id&&active.has(t.status)),fits=(w,p)=>(p.model===undefined||w.model===p.model)&&(w.thinkingLevel||'medium')===p.thinkingLevel&&Boolean(w.readOnly)===p.readOnly;
  for(const p of planned){const {spec}=p;let worker;
   if(spec.workerId){worker=this.workers.get(spec.workerId);if(worker.projectId!==owner.projectId||worker.role==='main'||worker.provider!==spec.provider)throw rejected('같은 프로젝트의 해당 공급자 작업 워커를 선택하세요.');if(!free(worker))throw rejected('선택한 워커가 이미 작업 중입니다.');if(p.readOnlyExplicit&&Boolean(worker.readOnly)!==p.readOnly)throw rejected('선택한 워커의 읽기 전용 설정이 요청과 다릅니다. workerId를 빼면 맞는 워커를 씁니다.');if(!p.readOnlyExplicit)p.readOnly=Boolean(worker.readOnly);if(p.explicit&&!fits(worker,p))throw rejected('선택한 워커의 모델·추론 수준이 요청과 다릅니다. workerId를 빼면 맞는 워커를 씁니다.');}
   else worker=this.store.state.workers.find(w=>w.projectId===owner.projectId&&w.provider===spec.provider&&w.role!=='main'&&free(w)&&fits(w,p));
   if(worker)reserved.add(worker.id);p.worker=worker;
  }
  // 워커를 하나라도 만들기 전에 전 항목의 실제 (공급자, 모델, 추론 수준)을 검사해 혼합 배치에서도 원자적으로 422 거절한다.
  const agyFirstEnabled=typeof this.agyFirst==='function'?Boolean(this.agyFirst()):Boolean(this.agyFirst);
  if(agyFirstEnabled){
   for(const p of planned){
    const targetProvider=p.worker?.provider??p.spec.provider;
    const desc=this.workers.providers.find(d=>d.id===targetProvider);
    const piProvider=desc?.provider??providerOf(targetProvider);
    const actualModel=p.worker?.model??p.model;
    const actualThinking=p.worker?(p.worker.thinkingLevel||'medium'):p.thinkingLevel;
    if(agyPaidFallbackBlocked({enabled:true,provider:piProvider,model:actualModel,thinking:actualThinking})){
     throw rejected(agyFallbackBlockedError({model:actualModel,thinking:actualThinking}));
    }
   }
  }
  for(const p of planned)if(!p.worker)p.worker=await this.workers.create({projectId:owner.projectId,provider:p.spec.provider,model:p.model,thinkingLevel:p.thinkingLevel,...(p.readOnly?{readOnly:true}:{}),name:p.spec.provider.toUpperCase()+(meta?' · 의견':p.readOnly?' · 읽기 전용':' · 작업')});
  // 기록하는 모델과 추론 수준은 요청값이 아니라 실제로 일할 워커의 값이다.
  const tasks=planned.map(({spec,worker,attention},seat)=>({id:crypto.randomUUID(),...(spec.workerId?{continues:true}:{}),projectId:owner.projectId,ownerId:owner.id,workerId:worker.id,parentRunId:owner.runId||null,...(owner.sessionFile?{parentSession:path.basename(owner.sessionFile)}:{}),...(conversationKey(owner.sessionFile)?{conversationId:conversationKey(owner.sessionFile)}:{}),kind:meta?'opinion':'task',...(meta?{triad:{...meta,seat:seat+1}}:{}),title:spec.title||spec.instruction.slice(0,70),attention,provider:worker.provider,model:worker.model||null,thinkingLevel:worker.thinkingLevel||'medium',...(worker.readOnly?{readOnly:true}:{}),instruction:spec.instruction,files:Array.isArray(spec.files)?spec.files:[],status:'queued',output:'',interventions:[],createdAt:new Date().toISOString()}));this.store.state.tasks.push(...tasks);this.store.save({tasks});for(const t of tasks)this.update(t,{});return tasks;
 }
 async delegate(owner,specs,{signal,onUpdate=()=>{},triad}={}){if(this.closed||signal?.aborted)throw abortError();const allocation=this.allocation.then(()=>{if(signal?.aborted)throw abortError();return this.allocate(owner,specs,{triad});});this.allocation=allocation.then(()=>undefined,()=>undefined);const tasks=await allocation;
  const stopping=()=>{for(const t of tasks)if(active.has(t.status))void this.cancel(t.id).catch(()=>{});};signal?.addEventListener('abort',stopping,{once:true});
  try{if(signal?.aborted){stopping();throw abortError();}await Promise.all(tasks.map(t=>this.launch(t,t.instruction)));return {tasks:await this.wait(tasks,{signal,onUpdate})};}finally{signal?.removeEventListener('abort',stopping);}
 }
 // continuation: 이 실행이 그 워커의 앞 대화에 기대는지(추가 지시로 다시 띄움, 디렉터가 워커를 지정함). 워커가 AGY로 먼저 보낼지 정하는 데 쓴다.
 async launch(t,message,{continuation=!!t.continues}={}){if(this.closed||!['queued','intervening'].includes(t.status)||t.stopRequested)return;const runId=crypto.randomUUID(),runIds=[...new Set([...(Array.isArray(t.runIds)?t.runIds:t.runId?[t.runId]:[]),runId])];this.update(t,{status:'starting',runId,runIds,error:null});try{await this.workers.run(t.workerId,message,{runId,taskId:t.id,...(continuation?{continuation:true}:{})});}catch(error){if(t.runId===runId&&active.has(t.status))this.update(t,{status:'failed',error:error.message});}}
 wait(tasks,{signal,onUpdate}){return new Promise((resolve,reject)=>{let settled=false;const finish=(error)=>{if(settled)return;settled=true;this.waiters.delete(abort);if(signal?.aborted||this.closed)error=abortError();this.store.off('event',changed);signal?.removeEventListener('abort',abort);error?reject(error):resolve(tasks.map(t=>this.result(t)));};const abort=()=>finish(abortError());this.waiters.add(abort);const notify=()=>{if(settled)return;try{onUpdate({tasks:tasks.map(t=>({id:t.id,workerId:t.workerId,title:t.title,status:t.status}))});}catch{}if(tasks.every(t=>!active.has(t.status)))finish();};const defer=fn=>this.store.afterCommit?this.store.afterCommit(fn):fn();const changed=e=>{if(e&&e.type!=='task_status')return;if(e&&!tasks.some(t=>t.id===e.task.id))return;defer(notify);};this.store.on('event',changed);signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted||this.closed)abort();else defer(notify);});}
 onEvent(e){
  if(this.closed)return;
  const defer=fn=>this.store.afterCommit?this.store.afterCommit(fn):fn();
  const report=projectId=>error=>this.store.event('team_error',{projectId,error:error.message});
  if(e.type==='run_finished'){const owner=this.store.state.workers.find(w=>w.id===e.workerId&&w.role==='main');if(owner?.inbox?.length&&!busy.has(owner.status))defer(()=>{if(!this.closed&&owner.inbox?.length&&!busy.has(owner.status))void this.workers.run(owner.id,'Continue the user request using the queued additional instructions and update the combined answer.').catch(report(e.projectId));});}
  const runId=e.runId||e.worker?.runId;if(!runId)return;const t=this.store.state.tasks.find(t=>t.workerId===e.workerId&&t.runId===runId&&active.has(t.status));if(!t)return;
  if(e.type==='run_started'){this.update(t,{status:'running'});return;}
  const terminal=e.type==='run_finished'?'completed':e.type==='run_failed'?'failed':e.type==='cancelled'?'cancelled':e.type==='worker_status'&&['failed','cancelled'].includes(e.worker?.status)?e.worker.status:null;if(!terminal)return;
  const w=this.workers.get(t.workerId);
  if(terminal==='completed'&&w.inbox?.length){this.update(t,{status:'intervening',output:e.text||w.output});defer(()=>{if(!this.closed)void this.launch(t,'Continue the assigned task using the queued additional instructions, then return the updated result.',{continuation:true}).catch(report(e.projectId));});}
  else this.update(t,{status:terminal,output:e.text??w.output??'',error:e.error||w.error||null,finishedAt:new Date().toISOString()});
 }
 async cancel(id){const t=this.get(id);if(!active.has(t.status))return t;t.stopRequested=true;if(t.status==='queued'){this.update(t,{status:'cancelled'});return t;}this.update(t,{status:'cancelling'});await this.workers.cancel(t.workerId);return t;}
 async cancelOwner(ownerId){await Promise.all(this.store.state.tasks.filter(t=>t.ownerId===ownerId&&active.has(t.status)).map(t=>this.cancel(t.id)));}
 close(){this.closed=true;for(const stop of [...this.waiters])stop();this.store.off('event',this.listener);}
}
