// 지시(Thread)와 거기 딸린 협의 의견·보조 작업, 저장된 대화 파일을 한 곳에서 다룬다.
// 실행 기록 이벤트를 받아 세션을 만들고 고치며, 바뀔 때마다 session 이벤트를 내보낸다.
// 기록(지시, 응답, 도구 실행의 순서)은 복사하지 않는다. 세션의 workerId와 runId로 실행 기록에서 찾는다.
import fs from 'node:fs';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {activeTaskStates,conversationKey,readConversationHeader} from './state-db.mjs';
import {attachResumeWorkers,findSessionOccupant,sameFilePath} from './pi-resume-guard.mjs';
import {extractCommandKeys,isValidCommandKey} from '../public/command-blocks.js';


export const SESSION_KINDS=['instruction','opinion','task'];
export const SESSION_STATUSES=['running','waiting','completed','failed','cancelled'];
const ATTENTION=['high','normal','low'];
const live=new Set(['running','waiting']);
const flat=value=>String(value??'').replace(/\s+/g,' ').trim();
const cut=(value,limit)=>{const chars=[...value];return chars.length>limit?chars.slice(0,limit-1).join('')+'…':value;};
const tail=(value,limit)=>{const chars=[...String(value??'')];return chars.length>limit?'…'+chars.slice(-limit+1).join(''):chars.join('');};
// 끝난 세션의 한 줄 미리보기: 응답의 첫 줄(제목·목록 기호는 뗀다).
const headline=value=>cut(flat((String(value??'').split(/\r?\n/).find(row=>row.replace(/^[\s#>*\-`]+/,'').trim())??'').replace(/^[\s#>*\-]+/,'')),200);

/** 지시 원문에서 임시 목적을 만든다: 사용자가 덧붙인 설명을 빼고, 첫 줄의 첫 문장. */
export function purposeFrom(text,limit=120){
 const body=String(text??'').split('\n\n[사용자 추가 설명]')[0];
 const line=flat(body.split(/\r?\n/).find(row=>row.trim())??'');
 const sentence=line.match(/^.+?[.!?。](?=\s|$)/)?.[0]??line;
 return cut(sentence,limit);
}

// 작업과 워커의 상태를 세션의 다섯 상태로 옮긴다. 중단(interrupted)은 실패로 본다.
export function sessionStatus(status,{waiting=false}={}){
 if(status==='completed'||status==='exited_ok')return 'completed';
 if(status==='cancelled')return 'cancelled';
 if(['failed','error','interrupted','not_configured'].includes(status))return 'failed';
 return waiting?'waiting':'running';
}
const conversationOf=file=>{const conversationId=conversationKey(file);return conversationId?{conversationId}:{};};
const waitingOperation=worker=>[worker?.pacing,worker?.retry].find(operation=>operation?.status==='waiting'&&!operation.standalone);

export class Sessions{
 constructor({store,keepEnded=100,responseChars=600}){
  Object.assign(this,{store,keepEnded,responseChars});store.sessions??=[];this.byId=new Map(store.sessions.map(session=>[session.id,session]));
  // 서버를 다시 켰을 때 돌고 있던 세션은 끝난 작업·워커의 상태를 따른다. 다시 실행하지 않는다.
  for(const session of store.sessions){
   if(!live.has(session.status))continue;
   const task=session.taskId?this.task(session.taskId):null,worker=this.worker(session.workerId);
   let status=sessionStatus(task?task.status:worker?.status??'interrupted');if(live.has(status))status='failed';
   Object.assign(session,{status,endedAt:task?.finishedAt||new Date().toISOString(),seq:(session.seq||0)+1,updatedAt:new Date().toISOString()});
   if(status==='failed')session.error=session.error||flat(task?.error||worker?.error)||'앱 실행이 중단되었습니다. 기존 결과는 보존됩니다.';
   delete session.waitUntil;this.save(session);
  }
  this.listener=event=>{try{this.onEvent(event);}catch(error){store.debug?.write('sessions.error',{error,eventType:event?.type},{level:'error'});if(store.txDepth)throw error;}};store.on('event',this.listener);
  this.onRollback=()=>{this.byId=new Map((this.store.sessions||[]).map(session=>[session.id,session]));};store.on('rollback',this.onRollback);
 }
 worker(id){return this.store.state.workers?.find(worker=>worker.id===id);}
 task(id){try{return this.store.task?this.store.task(id):this.store.state.tasks?.find(task=>task.id===id);}catch{return undefined;}}
 save(session){try{this.store.saveSessions?.(session);}catch(error){this.store.debug?.write('sessions.save_failed',{error},{level:'error'});if(this.store.txDepth)throw error;}}
 list({projectId,active=false}={}){return this.store.sessions.filter(session=>(!projectId||session.projectId===projectId)&&(!active||live.has(session.status))).map(session=>structuredClone(session));}
 get(id){const session=this.byId.get(id);return session?structuredClone(session):undefined;}
 runId(workerId,runId){return `run:${workerId}:${runId}`;}

 // 값이 실제로 바뀌었을 때만 저장하고 이벤트를 내보낸다. session 이벤트에는 workerId를 최상위에 두지 않는다
 // (실행 기록을 실행 단위로 묶는 화면 코드가 세션 이벤트를 실행의 일부로 읽지 않게 하기 위해서다).
 apply(id,changes,create,change){
  let session=this.byId.get(id),created=false;
  if(!session){if(!create)return undefined;session={id,kind:'task',projectId:null,workerId:null,runId:null,parentId:null,purpose:'',purposeSource:'none',attention:'normal',status:'running',provider:null,model:null,thinkingLevel:null,lastResponse:'',error:null,startedAt:new Date().toISOString(),endedAt:null,seq:0,...create};this.byId.set(id,session);this.store.sessions.push(session);created=true;}
  const before=JSON.stringify(session);
  for(const [key,value] of Object.entries(changes))if(value!==undefined)session[key]=value;
  if(!ATTENTION.includes(session.attention))session.attention='normal';
  if(live.has(session.status))session.endedAt=null;else{session.endedAt||=new Date().toISOString();session.waitUntil=null;}
  if(session.waitUntil==null)delete session.waitUntil;
  if(!created&&JSON.stringify(session)===before)return session;
  session.seq++;session.updatedAt=new Date().toISOString();this.trim();this.save(session);
  this.store.event('session',{projectId:session.projectId,change:change||(created?'created':live.has(session.status)?'updated':'ended'),session:structuredClone(session)});
  return session;
 }
 // 메모리에는 끝난 세션의 최근 것만 남긴다(저장소에는 모두 있다). 진행 중인 보조 작업이 달린 지시는 지우지 않는다.
 trim(){const ended=this.store.sessions.filter(session=>!live.has(session.status));if(ended.length<=this.keepEnded)return;const parents=new Set(this.store.sessions.filter(session=>live.has(session.status)).map(session=>session.parentId));
  const drop=new Set(ended.filter(session=>!parents.has(session.id)).sort((a,b)=>String(a.endedAt).localeCompare(String(b.endedAt))).slice(0,ended.length-this.keepEnded).map(session=>session.id));
  if(!drop.size)return;this.store.sessions=this.store.sessions.filter(session=>!drop.has(session.id));for(const id of drop)this.byId.delete(id);}


 // 디렉터의 지시 세션. 워커가 보낸 값으로 모델을 채우고, 아직 없으면 만든다.
 instruction(workerId,runId,changes={}){const worker=this.worker(workerId);if(!worker||!runId)return undefined;
  return this.apply(this.runId(workerId,runId),changes,{kind:worker.role==='main'?'instruction':'task',projectId:worker.projectId,workerId,runId,provider:worker.provider??null,model:worker.model??null,thinkingLevel:worker.thinkingLevel||'medium',...(worker.surfaceId?{surfaceId:worker.surfaceId}:{}),...conversationOf(worker.sessionFile)});}
 extractRunCommands(runId,fallbackText=''){
  const sources=[];
  if(runId&&typeof this.store.db?.runRecord==='function'){
   try{
    const record=this.store.db.runRecord(runId,{responses:true});
    if(record.responses?.length){for(const part of record.responses)if(part?.text)sources.push(part.text);}
    else if(record.output)sources.push(record.output);
   }catch{}
  }
  if(typeof fallbackText==='string'&&fallbackText&&!sources.includes(fallbackText))sources.push(fallbackText);
  return extractCommandKeys(sources);
 }

 onEvent(event){
  if(!event||event.type==='session')return;
  // task_status는 상태만 싣고 온다. 제목, 지시, 모델, 상위 실행은 저장된 작업에서 읽는다.
  if(event.type==='task_status'&&event.task){const task=this.task(event.task.id);return task?this.onTask(task):undefined;}
  const workerId=event.workerId||event.worker?.id,worker=this.worker(workerId);if(!worker)return;
  if(event.type==='worker_status')return this.onWorker(worker);
  // 모델 응답마다 오는 사용량을 그 세션의 토큰 수에 더한다. 팝업의 기록 탭이 걸린 시간과 함께 보여 준다.
  if(event.type==='usage'){const used=Number(event.usage?.input??event.usage?.inputTokens??event.usage?.input_tokens??0)+Number(event.usage?.output??event.usage?.outputTokens??event.usage?.output_tokens??0),target=this.store.sessions.find(item=>item.workerId===workerId&&item.runId===(event.runId||worker.runId)&&live.has(item.status));if(target&&used>0)this.apply(target.id,{tokens:(target.tokens||0)+used});return;}
  // 실제로 답한 길(AGY 구독, 또는 넘긴 사유와 넘어간 연결). 워커가 그 실행이 끝나기 전에 알려 온다.
  if(event.type==='route'){const label=cut(flat(event.label),200),target=label&&this.store.sessions.find(item=>item.workerId===workerId&&item.runId===(event.runId||worker.runId)&&live.has(item.status));if(target)this.apply(target.id,{route:label});return;}
  // 위임받은 워커의 실행은 작업(task_status)에서 세션이 된다. 여기서는 지시와 손으로 시작한 실행만 다룬다.
  const runId=event.runId||worker.runId;if(!runId||event.taskId||worker.taskId&&worker.runId===runId)return;
  if(event.type==='user_message'){const session=this.instruction(workerId,runId,{status:'running'});if(session&&session.purposeSource!=='director')this.apply(session.id,{purpose:purposeFrom(event.text??event.message),purposeSource:'instruction'});return;}
  if(event.type==='run_started')return this.instruction(workerId,runId,{status:'running',error:null,...(event.provider?{provider:event.provider}:{}),...(event.model?{model:event.model}:{})});
  // 끝날 때 오는 대화 파일이 그 지시의 대화를 확정한다(/new와 /resume으로 도중에 바뀔 수 있다).
  if(event.type==='run_finished'){const text=event.text??worker.output;return this.instruction(workerId,runId,{status:'completed',lastResponse:tail(text,this.responseChars),summary:headline(text),error:null,commandKeys:this.extractRunCommands(runId,text),...conversationOf(event.sessionFile)});}
  if(event.type==='run_failed')return this.instruction(workerId,runId,{status:'failed',error:flat(event.error)||'실행 실패',...(event.text?{lastResponse:tail(event.text,this.responseChars)}:{}),commandKeys:this.extractRunCommands(runId,event.text??''),...conversationOf(event.sessionFile)});
  if(event.type==='cancelled')return this.instruction(workerId,runId,{status:'cancelled',commandKeys:this.extractRunCommands(runId,event.text??''),...conversationOf(event.sessionFile)});
  // 디렉터가 정한 목적이 임시 목적을 대신한다.
  if(event.type==='purpose'&&flat(event.purpose))return this.instruction(workerId,runId,{purpose:cut(flat(event.purpose),200),purposeSource:'director'});
  if(event.type==='triad')return this.onTriad(workerId,runId,event);
 }
 onTriad(workerId,runId,event){
  const session=this.instruction(workerId,runId);if(!session)return;const previous=session.consultation?.id===event.triadId?session.consultation:{id:event.triadId,round:0,opinions:0,decided:false};
  const consultation={...previous,phase:event.phase,...(Number.isInteger(event.round)?{round:Math.max(previous.round,event.round)}:{}),...(event.phase==='agenda'?{agenda:flat(event.agenda)}:{}),...(event.phase==='round_finished'?{opinions:previous.opinions+(event.opinions?.filter(opinion=>opinion.status==='completed').length??0)}:{}),...(event.phase==='decided'?{decided:true,decision:cut(flat(event.decision),300)}:{})};
  this.apply(session.id,{consultation});
  // 안건은 Pi 콘솔에서 따로 전송되므로 의견 작업보다 늦게 도착할 수 있다. 이미 만들어진 의견 세션의 목적도 안건으로 맞춘다.
  if(event.phase==='agenda'&&consultation.agenda)for(const child of this.store.sessions.filter(item=>item.parentId===session.id&&item.kind==='opinion'&&(!item.triad?.id||item.triad.id===event.triadId)))this.apply(child.id,{purpose:cut(consultation.agenda,200),purposeSource:'agenda'});
 }
 onTask(task){
  const worker=this.worker(task.workerId),owner=this.worker(task.ownerId),parentRun=task.parentRunId||null;
  // 상위 지시: 작업에 기록된 디렉터의 실행. 기록이 없는 과거 작업은 상위 없이 둔다.
  // 지금 도는 지시의 세션이 아직 없으면 만든다. 이미 끝나 정리된 지시는 다시 만들지 않고 ID만 남긴다.
  const parentId=parentRun&&owner?this.runId(owner.id,parentRun):null,opinion=task.kind==='opinion';
  const parent=parentId?this.byId.get(parentId)??(owner.runId===parentRun?this.instruction(owner.id,parentRun):undefined):undefined;
  const parentConversationId=task.conversationId||(owner?.sessionFile?conversationKey(owner.sessionFile):undefined)||(owner&&task.parentSession&&this.store.root?conversationKey(path.join(this.store.root,'pi',owner.id,'sessions',task.parentSession)):undefined);
  // 의견의 목적은 그 협의의 안건이다. 안건이 아직 도착하지 않았으면 작업 제목을 쓴다.
  const agenda=opinion&&parent?.consultation?.agenda&&(!task.triad?.id||parent.consultation.id===task.triad.id)?parent.consultation.agenda:'';
  // 답한 길은 실행마다 다르다. 추가 지시로 새 실행이 시작되면 앞 실행의 것을 지운다.
  const known=this.byId.get('task:'+task.id),rerun=!!known?.route&&!!task.runId&&known.runId!==task.runId;
  this.apply('task:'+task.id,{...(rerun?{route:null}:{}),
   purpose:cut(flat(agenda||task.title||task.instruction),200),purposeSource:agenda?'agenda':'title',
   attention:task.attention||'normal',status:sessionStatus(task.status,{waiting:!!waitingOperation(worker)}),waitUntil:waitingOperation(worker)?.nextAttemptAt??null,
   runId:task.runId||null,provider:task.provider||worker?.provider||null,model:task.model||worker?.model||null,thinkingLevel:task.thinkingLevel||worker?.thinkingLevel||'medium',
   ...(task.output?{lastResponse:tail(task.output,this.responseChars),summary:headline(task.output)}:{}),error:task.error?flat(task.error):null,...(task.finishedAt?{endedAt:task.finishedAt}:{}),...conversationOf(worker?.sessionFile),...(parentConversationId?{parentConversationId}:{}),
  },{kind:opinion?'opinion':'task',projectId:task.projectId,workerId:task.workerId,taskId:task.id,parentId,title:flat(task.title),startedAt:task.createdAt||new Date().toISOString(),...(task.triad?{triad:task.triad}:{}),...(parentConversationId?{parentConversationId}:{})});
 }
 // 재시도나 호출 간격을 기다리는 동안은 "대기"로 보인다.
 onWorker(worker){
  if(!worker.runId)return;const waiting=waitingOperation(worker);
  const session=this.store.sessions.find(item=>item.workerId===worker.id&&item.runId===worker.runId&&live.has(item.status));
  if(!session)return;
  // 위임받은 워커의 끝은 작업 상태가 알려 준다. 지시는 워커가 실패·중지·중단되면 여기서 끝낸다.
  if(!worker.taskId&&['failed','cancelled','interrupted'].includes(worker.status))return this.apply(session.id,{status:sessionStatus(worker.status),...(worker.status==='cancelled'?{}:{error:flat(worker.error)||'실행이 중단되었습니다.'})});
  this.apply(session.id,{status:waiting?'waiting':'running',waitUntil:waiting?.nextAttemptAt??null});
 }
 close(){this.store.off('event',this.listener);this.store.off('rollback',this.onRollback);}
}

const liveWorker=new Set([...activeTaskStates,'waiting_tool']);
const stamp=value=>{const at=Date.parse(value);return Number.isFinite(at)?at:0;};
const textOf=m=>typeof m.content==='string'?m.content:(Array.isArray(m.content)?m.content:[]).filter(p=>p?.type==='text').map(p=>p.text).join('\n');
const UNTITLED='제목 없는 세션';
const PI_CHECK_INTERVAL_MS=1500;
const PI_PREFIX_RE=/^[a-f0-9][a-f0-9-]{7,35}$/i;
const PI_UUID_PREFIX8_RE=/^[a-f0-9]{8}-/i;

function damerauLevenshtein(a,b,maxDist=3){
 const m=a.length,n=b.length;
 if(Math.abs(m-n)>maxDist)return maxDist+1;
 if(a===b)return 0;
 let prev2=new Array(n+1),prev1=new Array(n+1),curr=new Array(n+1);
 for(let j=0;j<=n;j++)prev1[j]=j;
 for(let i=1;i<=m;i++){
  curr[0]=i;let rowMin=curr[0];const ai=a.charCodeAt(i-1);
  for(let j=1;j<=n;j++){
   const bj=b.charCodeAt(j-1),cost=ai===bj?0:1;
   let val=Math.min(prev1[j]+1,curr[j-1]+1,prev1[j-1]+cost);
   if(i>1&&j>1&&ai===b.charCodeAt(j-2)&&a.charCodeAt(i-2)===bj)val=Math.min(val,prev2[j-2]+1);
   curr[j]=val;if(val<rowMin)rowMin=val;
  }
  if(rowMin>maxDist)return maxDist+1;
  const tmp=prev2;prev2=prev1;prev1=curr;curr=tmp;
 }
 return prev1[n];
}

/** 저장된 대화(Pi·ADE 워커의 JSONL)와 지시 목록. 파일 경로는 등록할 때 저장소에 적고, 조회 때는 그 파일만 확인한다. */
export function conversationLibrary(runtime,db,{onCopyMark}={}){
 const pending=new Set(),seenFiles=new Set(),piDirStamps=new Map(),resumeMetaCache=new Map();let walked=false,lastPiCheckAt=0;
 if(db.setting('seen_since')===null)db.setSetting('seen_since',Date.now());
 const since=()=>db.setting('seen_since');
 const seenAt=id=>Math.max(since(),db.readMark(id)?.opened_at||0);
 // /resume 카탈로그용 경량 메타(세션 이름 우선 제목 + 메시지 수). 파일 크기·수정 시각이 같으면 재사용한다.
 function readResumeMeta(file,stat,fallbackTitle){
  const cached=resumeMetaCache.get(file);
  if(cached&&cached.size===stat.size&&cached.mtimeMs===stat.mtimeMs)return cached;
  let sessionName='',firstUser='',messageCount=0;
  try{
   const fd=fs.openSync(file,'r'),chunk=Buffer.allocUnsafe(65536);let carry=[];
   const handleLine=raw=>{
    if(!raw.trim())return;let row;try{row=JSON.parse(raw);}catch{return;}
    if(row.type==='session_info'&&typeof row.name==='string'&&row.name.trim())sessionName=row.name.trim();
    else if(row.type==='message'&&['user','assistant'].includes(row.message?.role)){
     messageCount++;
     if(!firstUser&&row.message.role==='user'){const text=flat(textOf(row.message));if(text)firstUser=cut(text,140);}
    }
   };
   try{
    for(let read=fs.readSync(fd,chunk,0,chunk.length,null);read>0;read=fs.readSync(fd,chunk,0,chunk.length,null)){
     let start=0;
     for(let idx=chunk.indexOf(10,start);idx>=0&&idx<read;idx=chunk.indexOf(10,start)){
      const part=chunk.subarray(start,idx);handleLine((carry.length?Buffer.concat([...carry,part]):part).toString('utf8'));carry=[];start=idx+1;
     }
     if(start<read)carry.push(Buffer.from(chunk.subarray(start,read)));
    }
    if(carry.length)handleLine(Buffer.concat(carry).toString('utf8'));
   }finally{fs.closeSync(fd);}
  }catch{}
  const meta={size:stat.size,mtimeMs:stat.mtimeMs,title:cut(flat(sessionName||firstUser||fallbackTitle||UNTITLED),140)||UNTITLED,messageCount};
  resumeMetaCache.set(file,meta);
  if(resumeMetaCache.size>2000){const oldest=resumeMetaCache.keys().next().value;resumeMetaCache.delete(oldest);}
  return meta;
 }
 function register(file,workers,known){
  const key=conversationKey(file);if(!key)return null;
  let stat;try{stat=fs.statSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  if(!stat.isFile())return null;
  const prior=known.get(key),resolved=path.resolve(file);
  if(prior&&prior.size===stat.size&&prior.mtime===stat.mtimeMs&&prior.transcript_path===resolved)return prior;
  const header=!prior||prior.title===UNTITLED?readConversationHeader(file):{sessionId:prior.native_session_id,cwd:prior.cwd,title:prior.title,began:prior.started_at};
  if(!header)return null;
  const [store,owner]=resolved.split(path.sep).slice(-4),worker=workers.find(item=>item.id===owner);
  const row={id:key,store,owner,projectId:worker?.projectId,sessionId:header.sessionId,file:resolved,provider:worker?.provider,cwd:header.cwd,title:header.title,size:stat.size,mtime:stat.mtimeMs,started:Number.isFinite(header.began)?header.began:Math.min(stat.birthtimeMs||stat.mtimeMs,stat.mtimeMs),updated:stat.mtimeMs};
  db.putConversation(row);
  const saved={id:key,store,owner,project_id:row.projectId??null,native_session_id:row.sessionId,transcript_path:resolved,provider:row.provider??null,cwd:row.cwd??null,title:row.title,size:row.size,mtime:row.mtime,started_at:row.started,updated_at:row.updated};known.set(key,saved);return saved;
 }
 // 서버가 꺼진 사이에 생긴 파일을 찾는 전체 훑기는 처음 한 번과, 모르는 키를 요청받았을 때만 한다.
 function walk(workers,known){
  for(const store of ['pi','workers']){
   const base=path.join(runtime,store);let owners;try{owners=fs.readdirSync(base,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')continue;throw error;}
   for(const owner of owners){
    if(!owner.isDirectory())continue;const dir=path.join(base,owner.name,'sessions');
    let entries;try{if(!fs.lstatSync(dir).isDirectory())continue;entries=fs.readdirSync(dir,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')continue;throw error;}
    for(const entry of entries)if(entry.isFile()&&entry.name.endsWith('.jsonl')){const fullPath=path.join(dir,entry.name);seenFiles.add(fullPath);if(!register(fullPath,workers,known))pending.add(fullPath);}
   }
  }
 }
 function mapConversation(current,projects,workers,updated=current.updated_at??current.mtime){
  const matches=projects.filter(p=>p.path&&current.cwd&&path.resolve(p.path).localeCompare(path.resolve(current.cwd),undefined,{sensitivity:'accent'})===0);
  const matchedProjectId=matches.length===1?matches[0].id:null,projectId=matchedProjectId??workers.find(w=>w.id===current.owner)?.projectId;
  return {key:current.id,sessionId:current.native_session_id,matchedProjectId,projectId:projects.some(p=>p.id===projectId)?projectId:null,source:current.store==='pi'?'Pi':'ADE',title:current.title,updated,file:current.transcript_path,owner:current.owner,started:current.started_at};
 }
 function walkPiChangedDirs(workers,known){
  const base=path.join(runtime,'pi');let owners;try{owners=fs.readdirSync(base,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')return;throw error;}
  for(const owner of owners){
   if(!owner.isDirectory())continue;const dir=path.join(base,owner.name,'sessions');
   let stat;try{stat=fs.lstatSync(dir);if(!stat.isDirectory())continue;}catch(error){if(error.code==='ENOENT')continue;throw error;}
   if(piDirStamps.get(dir)===stat.mtimeMs)continue;
   piDirStamps.set(dir,stat.mtimeMs);
   for(const entry of fs.readdirSync(dir,{withFileTypes:true}))if(entry.isFile()&&entry.name.endsWith('.jsonl')){const fullPath=path.join(dir,entry.name);seenFiles.add(fullPath);if(!register(fullPath,workers,known))pending.add(fullPath);}
  }
 }
 function syncPending(workers,known){
  for(const worker of workers)if(worker.sessionFile)pending.add(worker.sessionFile);
  for(const file of [...pending]){
   const key=conversationKey(file);if(!key){pending.delete(file);seenFiles.delete(file);continue;}
   if(!fs.existsSync(file)){if(seenFiles.has(file)){pending.delete(file);seenFiles.delete(file);}continue;}
   seenFiles.add(file);
   if(!known.has(key)){const saved=db.conversation(key);if(saved)known.set(key,saved);}
   if(register(file,workers,known)){pending.delete(file);seenFiles.delete(file);}
  }
  while(pending.size>500){const oldest=pending.values().next().value;pending.delete(oldest);seenFiles.delete(oldest);}
 }
 function refreshOneConversation(conv,workers){
  if(!conv?.transcript_path)return conv;
  const known=new Map([[conv.id,conv]]);
  return register(conv.transcript_path,workers,known)||conv;
 }
 function scan(projects,workers,{full=false,store=null,checkFiles=true}={}){
  const now=Date.now(),duePiCheck=!checkFiles&&store==='pi'&&now-lastPiCheckAt>=PI_CHECK_INTERVAL_MS;
  const shouldStat=checkFiles||full||duePiCheck;
  const needAll=!walked||full||!store,known=new Map(db.conversations(needAll?{}:{store}).map(row=>[row.id,row]));
  if(!walked||full){walked=true;walk(workers,known);walkPiChangedDirs(workers,known);if(store==='pi'||!store)lastPiCheckAt=now;}
  else if(store==='pi'){walkPiChangedDirs(workers,known);if(duePiCheck)lastPiCheckAt=now;}
  syncPending(workers,known);
  const items=[];
  for(const row of [...known.values()]){
   if(store&&row.store!==store)continue;
   let current=row,updated=row.updated_at??row.mtime;
   if(shouldStat){
    let stat;try{stat=fs.statSync(row.transcript_path);}catch(error){if(error.code==='ENOENT'){if(full||duePiCheck)db.deleteConversation(row.id);continue;}throw error;}
    current=stat.size===row.size&&stat.mtimeMs===row.mtime?row:register(row.transcript_path,workers,known)||row;
    updated=stat.mtimeMs;
   }
   items.push(mapConversation(current,projects,workers,updated));
  }
  return items.sort((a,b)=>b.updated-a.updated||a.key.localeCompare(b.key));
 }
 async function readMessages(file,offset=0,{limitMessages=30,limitChars=64000}={}){
  if(!Number.isSafeInteger(offset)||offset<0)throw Error('잘못된 기록 위치입니다.');
  // 줄 경계로 나눠 읽어 진행 중인 큰 세션도 파일 전체를 올리지 않는다.
  const messages=[],stream=createReadStream(file,{start:offset}),end=fs.statSync(file).size;
  let parts=[],cursor=offset,chars=0;
  try{for await(const chunk of stream){
   let pos=0,nl;
   while((nl=chunk.indexOf(10,pos))!==-1){
    parts.push(chunk.subarray(pos,nl));const bytes=parts.length===1?parts[0]:Buffer.concat(parts);parts=[];
    cursor+=bytes.length+1;pos=nl+1;
    let r;try{r=JSON.parse(bytes.toString());}catch{continue;}
    if(r.type==='message'&&['user','assistant'].includes(r.message?.role)){const text=textOf(r.message);if(text){messages.push({role:r.message.role,text,at:r.timestamp});chars+=text.length;}}
    if(messages.length>=limitMessages||chars>=limitChars)return {messages,next:cursor<end?cursor:null};
   }
   if(pos<chunk.length)parts.push(chunk.subarray(pos));
  }
  if(parts.length){try{const r=JSON.parse(Buffer.concat(parts).toString());if(r.type==='message'&&['user','assistant'].includes(r.message?.role)){const text=textOf(r.message);if(text)messages.push({role:r.message.role,text,at:r.timestamp});}}catch{/* 쓰는 중인 마지막 줄 */}}
  }finally{stream.destroy();}
  return {messages,next:null};
 }
 async function readTranscriptTail(file,{maxMessages=2000,maxChars=1000000}={}){
  // 대화 전문에서 사용자·어시스턴트 메시지만 추려 전체 건수를 세고, 너무 길면 최신 꼬리 구간을 유지해 마지막 응답이 잘리지 않게 한다.
  const messages=[],stream=createReadStream(file);
  let parts=[],chars=0,totalMessages=0;
  const push=r=>{
   if(r?.type!=='message'||!['user','assistant'].includes(r.message?.role))return;
   const text=textOf(r.message);if(!text)return;
   totalMessages++;messages.push({role:r.message.role,text,at:r.timestamp});chars+=text.length;
   while(messages.length>1&&(messages.length>maxMessages||chars>maxChars)){const dropped=messages.shift();chars-=dropped.text.length;}
  };
  try{for await(const chunk of stream){
   let pos=0,nl;
   while((nl=chunk.indexOf(10,pos))!==-1){
    parts.push(chunk.subarray(pos,nl));const bytes=parts.length===1?parts[0]:Buffer.concat(parts);parts=[];pos=nl+1;
    let r;try{r=JSON.parse(bytes.toString());}catch{continue;}
    push(r);
   }
   if(pos<chunk.length)parts.push(chunk.subarray(pos));
  }
  if(parts.length){try{push(JSON.parse(Buffer.concat(parts).toString()));}catch{/* 쓰는 중인 마지막 줄 */}}
  }finally{stream.destroy();}
  return {messages,totalMessages,truncatedMessages:totalMessages>messages.length};
 }
 // 메인 대화와 보조 작업은 기록된 대화 키나 대화 파일 이름으로만 잇는다. 근거가 없는 예전 작업은 잇지 않는다.
 function tree(items,workSessions,tasks,workers){
  const byKey=new Map(items.map(item=>[item.key,item])),mains=new Map(),latest=new Map(),used=new Set();
  for(const item of items)if(item.source==='Pi'){if(!mains.has(item.owner))mains.set(item.owner,[]);mains.get(item.owner).push(item);}
  for(const item of items){const id=item.source+'/'+item.owner;if(!latest.has(id)||latest.get(id).updated<item.updated)latest.set(id,item);}
  const extra=new Map(items.map(item=>[item.key,{purposes:[],children:[]}]));
  for(const s of workSessions)if(s.kind==='instruction'&&s.purpose&&s.conversationId&&extra.has(s.conversationId))extra.get(s.conversationId).purposes.push({runId:s.runId,purpose:s.purpose,startedAt:s.startedAt});
  const parentOf=t=>{const direct=t.conversationId&&byKey.get(t.conversationId);if(direct?.source==='Pi')return direct;return t.parentSession?mains.get(t.ownerId)?.find(item=>path.basename(item.file)===t.parentSession):undefined;};
  for(const t of tasks){
   const main=parentOf(t);if(!main)continue;used.add(t.workerId);
   const ended=!activeTaskStates.includes(t.status),at=stamp(t.finishedAt||t.updatedAt||t.createdAt),own=extra.get(main.key);
   own.children.push({id:t.id,kind:t.kind==='opinion'?'opinion':'task',title:t.title||'',status:t.status,provider:t.provider||workers.find(w=>w.id===t.workerId)?.provider,model:t.model,thinkingLevel:t.thinkingLevel,workerId:t.workerId,projectId:t.projectId,parentRunId:t.parentRunId||null,
    purpose:t.parentRunId?own.purposes.find(p=>p.runId===t.parentRunId)?.purpose:undefined,createdAt:t.createdAt,updatedAt:t.updatedAt,finishedAt:t.finishedAt,error:typeof t.error==='string'?t.error:undefined,unread:ended&&at>seenAt('task:'+t.id)});
  }
  // 활성 워커의 sessionFile을 미리 정규화해 항목×워커 반복 realpathSync 비용을 없앤다.
  const normKey=file=>{const resolved=path.resolve(file);return process.platform==='win32'?resolved.toLowerCase():resolved;};
  const activeByFile=new Map();
  for(const w of workers)if(w.sessionFile&&(w.externalConnected||liveWorker.has(w.status)))activeByFile.set(normKey(w.sessionFile),w);
  const workerById=new Map(workers.map(w=>[w.id,w]));
  return items.map(item=>{
   const itemKey=normKey(item.file),activeWorker=activeByFile.get(itemKey);
   const ownerWorker=workerById.get(item.owner),worker=activeWorker||ownerWorker,current=worker?.sessionFile?normKey(worker.sessionFile)===itemKey:latest.get(item.source+'/'+item.owner)===item;
   const running=!!worker&&liveWorker.has(worker.status)&&current,base={role:item.source==='Pi'?'main':'sub',live:running,unread:!running&&item.updated>seenAt(item.key)};
   if(base.role==='sub')return {...base,orphan:!used.has(item.owner)};
   const own=extra.get(item.key);
   return {...base,purposes:own.purposes.sort((a,b)=>stamp(a.startedAt)-stamp(b.startedAt)),children:own.children.sort((a,b)=>stamp(a.createdAt)-stamp(b.createdAt))};
  });
 }
 // 보조 워커의 대화에는 그 작업의 목적을 붙인다. 디렉터의 대화는 지시가 여럿이므로 첫 지시를 제목으로 둔다.
 const purposeOf=(item,workSessions)=>item.source==='ADE'?workSessions.filter(s=>s.conversationId===item.key&&s.kind!=='instruction'&&s.purpose).sort((a,b)=>String(b.startedAt).localeCompare(String(a.startedAt)))[0]?.purpose:undefined;
 const parseCommandKeys=raw=>{
  if(raw===null||raw===undefined)return undefined;
  let parsed=raw;
  if(typeof raw==='string'){try{parsed=JSON.parse(raw);}catch{return undefined;}}
  if(!Array.isArray(parsed))return undefined;
  return parsed.filter(isValidCommandKey);
 };
 const rowView=(row,counts,seen,copiedMap)=>{
  const commandKeys=row.kind==='instruction'&&!live.has(row.status)?parseCommandKeys(row.command_keys_json):undefined;
  const hasCommands=Array.isArray(commandKeys)&&commandKeys.length>0;
  const rawCopied=hasCommands?(copiedMap?.get(row.id)||[]):[];
  const copiedKeys=hasCommands?commandKeys.filter(key=>rawCopied.includes(key)):[];
  const uncopiedCommands=hasCommands?commandKeys.length-copiedKeys.length:0;
  return {id:row.id,kind:row.kind,workerId:row.worker_id,runId:row.run_id,taskId:row.task_id,projectId:row.project_id,conversationId:row.conversation_id,title:row.purpose||'',status:row.status,provider:row.provider,model:row.model,thinkingLevel:row.thinking_level,error:row.error,...(row.wait_until?{waitUntil:row.wait_until}:{}),startedAt:row.started_at,endedAt:row.ended_at,updatedAt:row.updated_at,unread:!live.has(row.status)&&stamp(row.ended_at||row.updated_at)>seen(row.id),artifacts:counts.get(row.run_id)||0,...(hasCommands?{commandKeys,copiedKeys,uncopiedCommands}:{})};
 };
 function assembleRunThread(row,kidRows,counts,seen,copiedMap,conversationTitle){
  const kids=kidRows.map(kid=>rowView(kid,counts,seen)).sort((a,b)=>stamp(a.startedAt)-stamp(b.startedAt)),own=rowView(row,counts,seen,copiedMap);
  return {...own,conversationKey:row.conversation_id,...(conversationTitle?{conversationTitle}:{}),children:kids,opinions:kids.filter(kid=>kid.kind==='opinion').length,tasks:kids.filter(kid=>kid.kind!=='opinion').length,artifacts:own.artifacts+kids.reduce((sum,kid)=>sum+kid.artifacts,0),unread:own.unread||kids.some(kid=>kid.unread),hasFailure:row.status==='failed'||kids.some(kid=>kid.status==='failed')};
 }
 function assembleConversationThread(item,kidRows,counts,seen){
  const kids=kidRows.map(kid=>rowView(kid,counts,seen)).sort((a,b)=>stamp(a.startedAt)-stamp(b.startedAt)),ownUnread=item.updated>seen(item.key);
  return {id:item.key,kind:'conversation',conversationKey:item.key,workerId:item.owner,projectId:item.projectId,title:item.title,status:'completed',startedAt:new Date(item.started||item.updated).toISOString(),endedAt:new Date(item.updated).toISOString(),updatedAt:new Date(item.updated).toISOString(),unread:ownUnread||kids.some(kid=>kid.unread),children:kids,opinions:kids.filter(kid=>kid.kind==='opinion').length,tasks:kids.filter(kid=>kid.kind!=='opinion').length,artifacts:kids.reduce((sum,kid)=>sum+kid.artifacts,0),hasFailure:kids.some(kid=>kid.status==='failed')};
 }
 function threadRows(projects,workers,{project}={}){
  const rows=db.threadRows({projectId:project}),items=scan(projects,workers,{store:'pi',checkFiles:false}),counts=db.artifactCounts({projectId:project}),marks=db.readMarks(),copiedMap=db.copyMarks(),from=since();
  const seen=id=>Math.max(from,marks.get(id)||0),children=new Map(),convChildren=new Map(),linked=db.linkedConversationIds(),piByKey=new Map(items.map(item=>[item.key,item]));
  for(const row of rows)if(row.kind==='instruction'&&row.conversation_id)linked.add(row.conversation_id);
  const ids=new Set(rows.map(row=>row.id));
  for(const row of rows){
   if(row.parent_id&&ids.has(row.parent_id)){if(!children.has(row.parent_id))children.set(row.parent_id,[]);children.get(row.parent_id).push(row);}
   else if(row.kind!=='instruction'&&row.parent_conversation_id&&!linked.has(row.parent_conversation_id)&&piByKey.has(row.parent_conversation_id)){if(!convChildren.has(row.parent_conversation_id))convChildren.set(row.parent_conversation_id,[]);convChildren.get(row.parent_conversation_id).push(row);}
  }
  const threads=[];
  for(const row of rows){
   if(row.kind!=='instruction'&&((row.parent_id&&ids.has(row.parent_id))||(row.parent_conversation_id&&convChildren.has(row.parent_conversation_id))))continue;
   const convTitle=row.conversation_id?piByKey.get(row.conversation_id)?.title:undefined;
   const thread=assembleRunThread(row,children.get(row.id)||[],counts,seen,copiedMap,convTitle);
   if(!project||thread.projectId===project)threads.push(thread);
  }
  // 지시 기록이 없는 예전 Pi 대화만 대화 단위의 한 행으로 보인다(거기서 나간 옛 보조 작업이 있으면 함께 묶는다).
  for(const item of items)if(!linked.has(item.key)&&(!project||item.projectId===project))threads.push(assembleConversationThread(item,convChildren.get(item.key)||[],counts,seen));
  return threads.sort((a,b)=>stamp(b.startedAt)-stamp(a.startedAt)||a.id.localeCompare(b.id));
 }
 function resolveOnce(id,projects,workers){
  const from=since();
  let row=db.runRow(id);
  if(row&&row.kind!=='instruction'){
   const parent=row.parent_id?db.runRow(row.parent_id):null;
   if(parent)row=parent;
   else if(row.parent_conversation_id&&!db.latestRunOf(row.parent_conversation_id)){
    const conv=refreshOneConversation(db.conversation(row.parent_conversation_id),workers);
    if(conv?.store==='pi'){const item=mapConversation(conv,projects,workers),kids=db.orphanChildrenOfConversation(conv.id),counts=db.artifactCounts({runIds:kids.map(k=>k.run_id).filter(Boolean)}),marks=db.readMarks([conv.id,...kids.map(k=>k.id)]);return {thread:assembleConversationThread(item,kids,counts,key=>Math.max(from,marks.get(key)||0)),conversationRow:conv};}
   }
  }
  if(!row){const latest=db.latestRunOf(id);if(latest)row=db.runRow(latest);}
  if(row){
   const kids=db.childRunRows(row.id),runIds=[row,...kids].map(item=>item.run_id).filter(Boolean),counts=db.artifactCounts({runIds}),marks=db.readMarks([row.id,...kids.map(k=>k.id)]),copiedMap=db.copyMarks([row.id]);
   const conv=row.conversation_id?refreshOneConversation(db.conversation(row.conversation_id),workers):undefined;
   return {thread:assembleRunThread(row,kids,counts,key=>Math.max(from,marks.get(key)||0),copiedMap,conv?.title),conversationRow:conv};
  }
  const conv=refreshOneConversation(db.conversation(id),workers);
  if(conv?.store==='pi'){
   const item=mapConversation(conv,projects,workers),kids=db.orphanChildrenOfConversation(conv.id),counts=db.artifactCounts({runIds:kids.map(k=>k.run_id).filter(Boolean)}),marks=db.readMarks([conv.id,...kids.map(k=>k.id)]);
   return {thread:assembleConversationThread(item,kids,counts,key=>Math.max(from,marks.get(key)||0)),conversationRow:conv};
  }
  return null;
 }
 function resolve(id,projects,workers){
  if(!walked)scan(projects,workers,{store:'pi',checkFiles:false});
  else{const known=new Map();syncPending(workers,known);}
  const found=resolveOnce(id,projects,workers);if(found)return found;
  scan(projects,workers,{full:true,store:'pi'});
  const again=resolveOnce(id,projects,workers);
  if(!again)throw Object.assign(Error('이 지시를 찾을 수 없습니다.'),{status:404});return again;
 }
 // pi-resume-guard와 동일한 기준(store==='pi', 파일 존재, 프로젝트 main 워커 소유, cwd 일치)을 한 곳에서 판정한다.
 function isValidPiRow(row,withMains){
  if(!row||row.store!=='pi'||!row.transcript_path||!fs.existsSync(row.transcript_path))return null;
  const project=withMains.find(p=>p.path&&row.cwd&&sameFilePath(row.cwd,p.path)&&p.resumeWorkers.some(w=>w.id===row.owner));
  return project||null;
 }
 return {
  /** 새 대화 파일의 경로를 기억해 둔다. 파일은 첫 메시지가 저장될 때 생기므로 다음 조회에서 등록한다. */
  note(file){if(conversationKey(file))pending.add(file);},
  /** 왼쪽 목록: 지시를 시작 시각 내림차순으로. status는 running·failed·uncopied, q는 지시·대화·참여자·결과물 이름에서 찾는다. */
  listThreads({projects,workers,project,status,q,cursor,limit=200}){
   const size=Math.min(500,Math.max(1,Math.floor(Number(limit)||200))),query=String(q||'').trim().toLocaleLowerCase();
   let scoped=threadRows(projects,workers,{project});
   if(query){const names=new Map();for(const {run_id:runId,name} of db.artifactNames({projectId:project})){if(!names.has(runId))names.set(runId,[]);names.get(runId).push(name);}
    scoped=scoped.filter(thread=>[thread.title,thread.conversationTitle,...thread.children.map(child=>child.title),...[thread,...thread.children].flatMap(item=>names.get(item.runId)||[])].some(value=>String(value||'').toLocaleLowerCase().includes(query)));}
   const running=thread=>live.has(thread.status)||thread.children.some(child=>live.has(child.status));
   const uncopied=thread=>!running(thread)&&(Number(thread.uncopiedCommands)||0)>0;
   const counts={all:scoped.length,running:scoped.filter(running).length,failed:scoped.filter(thread=>thread.hasFailure).length,uncopied:scoped.filter(uncopied).length};
   const filtered=status==='running'?scoped.filter(running):status==='failed'?scoped.filter(thread=>thread.hasFailure):status==='uncopied'?scoped.filter(uncopied):scoped;
   const start=cursor?filtered.findIndex(thread=>thread.id===cursor)+1:0,page=filtered.slice(start,start+size);
   const pageConvKeys=new Set(page.filter(thread=>thread.kind!=='conversation'&&thread.conversationKey).map(thread=>thread.conversationKey));
   const sessions={};
   if(pageConvKeys.size){
    for(const thread of scoped){
     if(thread.kind==='conversation'||!thread.conversationKey||!pageConvKeys.has(thread.conversationKey))continue;
     let summary=sessions[thread.conversationKey];
     if(!summary){
      summary=sessions[thread.conversationKey]={key:thread.conversationKey,title:thread.conversationTitle||'',total:0,running:0,failed:0,uncopied:0,copied:0,latestStartedAt:thread.startedAt||null,earliestTitle:''};
     }
     summary.total++;
     if(running(thread))summary.running++;
     if(thread.hasFailure)summary.failed++;
     if(uncopied(thread))summary.uncopied++;
     else if(Array.isArray(thread.commandKeys)&&thread.commandKeys.length>0)summary.copied++;
     if(stamp(thread.startedAt)>stamp(summary.latestStartedAt))summary.latestStartedAt=thread.startedAt;
     if(thread.title)summary.earliestTitle=thread.title;
    }
    for(const summary of Object.values(sessions)){
     if(!summary.title||summary.title===UNTITLED)summary.title=summary.earliestTitle||UNTITLED;
     delete summary.earliestTitle;
    }
   }
   return {threads:page,counts,sessions,nextCursor:start+size<filtered.length?page.at(-1).id:null};
  },
  /** 지시 하나의 상세. 지시 ID, 참여자 ID, 대화 키를 모두 받으며, 오른쪽 보기 4탭이 쓸 본문과 실행 기록을 함께 돌려준다. */
  async threadDetail(id,{projects,workers,getTask=taskId=>db.getTask(taskId),seq}){
   const {thread:baseThread,conversationRow}=resolve(id,projects,workers),runIdSet=new Set([baseThread,...baseThread.children].map(item=>item.runId).filter(Boolean));
   const headSession=baseThread.kind==='conversation'?null:db.getRun(baseThread.id);
   const thread=headSession?{...baseThread,...(headSession.consultation?{consultation:headSession.consultation}:{}),...(headSession.triad?{triad:headSession.triad}:{}),...(headSession.tokens?{tokens:headSession.tokens}:{})}:baseThread;
   const mappedConversation=conversationRow?mapConversation(conversationRow,projects,workers):null;
   const resumable=Boolean(conversationRow&&isValidPiRow(conversationRow,attachResumeWorkers(projects,workers)));
   const conversation=mappedConversation?{key:mappedConversation.key,sessionId:mappedConversation.sessionId,title:mappedConversation.title,projectId:mappedConversation.projectId,store:conversationRow.store,resumable,startedAt:mappedConversation.started?new Date(mappedConversation.started).toISOString():null,updatedAt:mappedConversation.updated?new Date(mappedConversation.updated).toISOString():null}:null;
   const enrich=item=>{
    const session=db.getRun(item.id)||{},record=db.runRecord(item.runId,{responses:!item.taskId}),worker=workers.find(w=>w.id===item.workerId);
    const isLiveRun=Boolean(live.has(item.status)&&worker?.runId&&worker.runId===item.runId&&typeof worker.output==='string');
    const task=item.taskId?getTask(item.taskId):undefined;
    if(Array.isArray(task?.runIds))for(const rid of task.runIds)if(rid)runIdSet.add(rid);
    const instruction=item.taskId?(task?.instruction!==undefined&&task?.instruction!==null?String(task.instruction):record.instruction):String(record.instruction||item.title||'');
    const savedOutput=item.taskId&&task?.output!==undefined&&task?.output!==null?String(task.output):(record.hasOutput?record.output:String(session.lastResponse??''));
    // 지시의 응답은 그 실행에서 나온 메시지 전부다(도구 사이의 글, 위임 결과가 도착한 뒤의 후속 답). 위임 작업의 응답은 디렉터에게 돌려준 결과 하나다.
    const responses=item.taskId?undefined:record.responses;
    const output=responses?.length?responses.map(part=>part.text).join('\n\n'):isLiveRun?worker.output:savedOutput;
    return {...item,attention:session.attention||task?.attention||'normal',tokens:session.tokens||0,summary:session.summary??null,...(session.route?{route:session.route}:{}),...(session.consultation?{consultation:session.consultation}:{}),...(task?.triad||session.triad?{triad:task?.triad||session.triad}:{}),instruction,output,...(responses?{responses}:{}),files:Array.isArray(task?.files)?task.files:[],interventions:Array.isArray(task?.interventions)?task.interventions:[],toolCount:record.toolCount,events:record.events,eventsTruncated:record.truncated};
   };
   const rawParticipants=thread.kind==='conversation'?thread.children.map(child=>({...child,role:child.kind==='opinion'?'opinion':'task'})):[{...thread,role:thread.kind==='instruction'?'director':thread.kind==='opinion'?'opinion':'task'},...thread.children.map(child=>({...child,role:child.kind==='opinion'?'opinion':'task'}))];
   // 본문과 결과물은 여기까지 한 번에(await 없이) 읽는다. 이때의 이벤트 번호를 함께 돌려줘 화면이 그 뒤에 온 이벤트만 덧붙이게 한다.
   const participants=rawParticipants.map(enrich),artifacts=db.artifactsOf([...runIdSet]),at=seq?.();
   let messagesPage=null;
   if(conversationRow?.transcript_path&&fs.existsSync(conversationRow.transcript_path)){
    messagesPage=await readTranscriptTail(conversationRow.transcript_path);
   }
   return {requestedId:id,...(at===undefined?{}:{seq:at}),thread,conversation,participants,artifacts,...(messagesPage?{messages:messagesPage.messages,totalMessages:messagesPage.totalMessages,truncatedMessages:messagesPage.truncatedMessages,nextMessageOffset:null}:{})};
  },
  markThreadRead(id,{projects,workers}){const {thread}=resolve(id,projects,workers),ids=[thread.id,...thread.children.map(child=>child.id)];return {read:ids,at:db.markRead(ids)};},
  markCommandCopied(id,{key,projects,workers}){
   if(!isValidCommandKey(key))throw Object.assign(Error('유효하지 않은 명령 코드블럭 키입니다.'),{status:400});
   const {thread}=resolve(id,projects,workers);
   if(thread.kind==='conversation')throw Object.assign(Error('실행 기록이 없는 대화는 복사 완료를 기록할 수 없습니다.'),{status:422});
   const runRow=db.runRow(thread.id);
   const commandKeys=parseCommandKeys(runRow?.command_keys_json);
   const isLive=live.has(thread.status);
   if(!isLive){
    if(!Array.isArray(commandKeys)||!commandKeys.includes(key))throw Object.assign(Error('이 지시의 대상 명령 코드블럭이 아닙니다.'),{status:422});
   }else if(db.copyMarkCount(thread.id)>=200){
    throw Object.assign(Error('실행당 복사 기록 상한에 도달했습니다.'),{status:422});
   }
   const {copiedKeys:rawCopied,inserted}=db.markCopied(thread.id,key);
   const copiedKeys=Array.isArray(commandKeys)?commandKeys.filter(item=>rawCopied.includes(item)):rawCopied;
   const uncopiedCommands=Array.isArray(commandKeys)?Math.max(0,commandKeys.length-copiedKeys.length):0;
   const complete=Array.isArray(commandKeys)&&commandKeys.length>0&&uncopiedCommands===0;
   const result={threadId:thread.id,runId:thread.runId??null,key,copiedKeys,commandKeys:commandKeys||[],uncopiedCommands,complete};
   if(inserted)onCopyMark?.({projectId:thread.projectId??null,...result});
   return result;
  },
  // pi-resume-guard와 동일한 기준(등록된 프로젝트의 main 워커 소유 + cwd 일치)으로 Pi 대화를 찾는다.
  findPiConversation(key,{projects,workers}){
   if(typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))return null;
   let row=refreshOneConversation(db.conversation(key),workers);
   if(!row||row.store!=='pi'||!fs.existsSync(row.transcript_path)){
    scan(projects,workers,{full:true,store:'pi'});
    row=refreshOneConversation(db.conversation(key),workers);
   }
   const project=isValidPiRow(row,attachResumeWorkers(projects,workers));
   if(!project)return null;
   const mapped=mapConversation(row,projects,workers);
   let stat;try{stat=fs.statSync(row.transcript_path);}catch{return null;}
   const meta=readResumeMeta(row.transcript_path,stat,mapped.title);
   return {...mapped,projectId:project.id,title:meta.title,messageCount:meta.messageCount,cwd:row.cwd,store:row.store};
  },
  resolvePiConversation(id,{projects,workers,projectId}={}){
   if(typeof id!=='string'||!id)return null;
   const isHexKey=/^[a-f0-9]{64}$/.test(id);
   if(isHexKey){const direct=this.findPiConversation(id,{projects,workers});if(direct)return direct;}
   const withMains=attachResumeWorkers(projects,workers);
   const formatConv=(conv,project)=>{
    const mapped=mapConversation(conv,projects,workers);
    let stat;try{stat=fs.statSync(conv.transcript_path);}catch{return null;}
    const meta=readResumeMeta(conv.transcript_path,stat,mapped.title);
    return {...mapped,projectId:project.id,title:meta.title,messageCount:meta.messageCount,cwd:conv.cwd,store:conv.store};
   };
   const resolveByNative=()=>{
    const candidates=[];
    for(const raw of db.conversationsByNativeSessionId(id,{store:'pi'})){
     const conv=refreshOneConversation(raw,workers);
     const project=isValidPiRow(conv,withMains);
     if(project)candidates.push({conv,project});
    }
    if(!candidates.length)return null;
    if(projectId){
     const matched=candidates.filter(c=>c.project.id===projectId);
     if(matched.length)return formatConv(matched[0].conv,matched[0].project);
     return formatConv(candidates[0].conv,candidates[0].project);
    }
    const projectIds=new Set(candidates.map(c=>c.project.id));
    if(projectIds.size>1)throw Object.assign(Error('같은 세션 ID가 여러 프로젝트에 있습니다. 프로젝트를 함께 지정하세요.'),{status:409});
    return formatConv(candidates[0].conv,candidates[0].project);
   };
   const resolveByRunOrKey=(resolved,lookupId=id)=>{
    let conv=resolved?.conversationRow;
    if(!isValidPiRow(conv,withMains)){
     const runRow=db.runRow(lookupId);
     if(runRow?.parent_conversation_id){
      const parentConv=refreshOneConversation(db.conversation(runRow.parent_conversation_id),workers);
      if(isValidPiRow(parentConv,withMains))conv=parentConv;
     }
    }
    const project=isValidPiRow(conv,withMains);
    return project?formatConv(conv,project):null;
   };
   const resolveOnceOrTask=()=>{
    const direct=resolveOnce(id,projects,workers);
    if(direct){
     const hit=resolveByRunOrKey(direct,id);
     if(hit)return hit;
    }
    if(preferNative){
     const taskKey='task:'+id;
     const asTask=resolveOnce(taskKey,projects,workers);
     if(asTask){
      const hit=resolveByRunOrKey(asTask,taskKey);
      if(hit)return hit;
     }
    }
    return null;
   };
   const resolveByPrefixOrTypo=()=>{
    if(!preferNative)return null;
    const clean=id.trim();
    if(clean.length<8)return null;
    const lower=clean.toLowerCase();
    const validRows=[];
    for(const raw of db.conversations({store:'pi'})){
     if(!raw?.native_session_id)continue;
     const conv=refreshOneConversation(raw,workers);
     const project=isValidPiRow(conv,withMains);
     if(!project)continue;
     if(projectId&&project.id!==projectId)continue;
     validRows.push({conv,project,sidLower:String(conv.native_session_id).toLowerCase()});
    }
    if(!validRows.length)return null;
    if(PI_PREFIX_RE.test(clean)){
     const prefixMatches=validRows.filter(c=>c.sidLower.startsWith(lower));
     if(prefixMatches.length===1)return formatConv(prefixMatches[0].conv,prefixMatches[0].project);
     if(prefixMatches.length>1){
      if(!projectId&&new Set(prefixMatches.map(c=>c.project.id)).size>1)throw Object.assign(Error('같은 세션 ID가 여러 프로젝트에 있습니다. 프로젝트를 함께 지정하세요.'),{status:409});
      return null;
     }
    }
    if(clean.length>=16&&PI_UUID_PREFIX8_RE.test(clean)){
     const prefix8=lower.slice(0,8);
     const scored=validRows
      .filter(c=>c.sidLower.startsWith(prefix8))
      .map(c=>({...c,dist:damerauLevenshtein(lower,c.sidLower,3)}))
      .filter(c=>c.dist<=3)
      .sort((a,b)=>a.dist-b.dist);
     if(scored.length===1||(scored.length>1&&scored[0].dist<scored[1].dist)){
      return formatConv(scored[0].conv,scored[0].project);
     }
    }
    return null;
   };
   if(!walked)scan(projects,workers,{store:'pi',checkFiles:false});
   else{const known=new Map();syncPending(workers,known);}
   const preferNative=!id.startsWith('run:')&&!id.startsWith('task:');
   if(preferNative){
    const hit=resolveByNative();
    if(hit)return hit;
   }
   const firstHit=resolveOnceOrTask();
   if(firstHit)return firstHit;
   if(!preferNative){
    const hit=resolveByNative();
    if(hit)return hit;
   }
   // findPiConversation이 이미 전체 스캔을 끝냈다면 중복 스캔하지 않는다.
   if(isHexKey)return null;
   // 아직 DB에 반영되지 않은 새 Pi 세션 파일이 있을 때만 전체 스캔을 한 번 수행한다.
   scan(projects,workers,{full:true,store:'pi'});
   if(preferNative){
    const hit=resolveByNative();
    if(hit)return hit;
   }
   const secondHit=resolveOnceOrTask();
   if(secondHit)return secondHit;
   if(!preferNative){
    const hit=resolveByNative();
    if(hit)return hit;
   }
   return resolveByPrefixOrTypo();
  },
  resumeCatalog({projects,workers}){
   const items=scan(projects,workers,{store:'pi',checkFiles:true});
   const withMains=attachResumeWorkers(projects,workers);
   const byProject=new Map(withMains.map(project=>[project.id,[]]));
   for(const item of items){
    if(!item.file||!fs.existsSync(item.file))continue;
    let stat;try{stat=fs.statSync(item.file);}catch{continue;}
    const row=db.conversation(item.key);
    const project=isValidPiRow(row,withMains);
    if(!project)continue;
    const meta=readResumeMeta(item.file,stat,item.title);
    const occupant=findSessionOccupant(project.resumeWorkers,item.file);
    byProject.get(project.id).push({
     key:item.key,sessionId:item.sessionId,file:item.file,owner:item.owner,projectId:project.id,
     title:meta.title,startedAt:item.started||item.updated,updatedAt:item.updated,messageCount:meta.messageCount,
     active:Boolean(occupant),activeWorkerId:occupant?.id??null,activeSurfaceId:occupant?(occupant.activeSurfaceId||occupant.surfaceId||'main'):null,
    });
   }
   const catalog=withMains.map(project=>{
    const list=(byProject.get(project.id)||[]).sort((a,b)=>b.updatedAt-a.updatedAt||a.key.localeCompare(b.key));
    return {id:project.id,name:project.name,path:project.path,sessionCount:list.length,lastUpdatedAt:list[0]?.updatedAt??0,sessions:list};
   }).sort((a,b)=>(b.lastUpdatedAt-a.lastUpdatedAt)||a.name.localeCompare(b.name));
   return {projects:catalog};
  },
  latestPiConversation(projectId,{projects,workers}){
   const withMains=attachResumeWorkers(projects,workers);
   const project=withMains.find(p=>p.id===projectId);
   if(!project)return null;
   const items=scan(projects,workers,{store:'pi',checkFiles:true});
   for(const item of items){
    if(item.projectId!==projectId||!project.resumeWorkers.some(w=>w.id===item.owner))continue;
    const row=db.conversation(item.key);
    if(!isValidPiRow(row,[project]))continue;
    let stat;try{stat=fs.statSync(item.file);}catch{continue;}
    const meta=readResumeMeta(item.file,stat,item.title);
    return {key:item.key,sessionId:item.sessionId,file:item.file,owner:item.owner,projectId:project.id,title:meta.title,startedAt:item.started||item.updated,updatedAt:item.updated,messageCount:meta.messageCount};
   }
   return null;
  },
  // tasks(): 작업 메타 목록. 목록을 낼 때만 부른다.
  async handle(url,projects,workers,workSessions=[],{tasks=()=>[]}={}){
   const items=scan(projects,workers);
   if(!url.searchParams.has('key')){
    const extra=tree(items,workSessions,tasks(),workers);
    return {sessions:items.map(({file,owner,...s},index)=>{const purpose=purposeOf({...s,owner},workSessions);return {...s,...extra[index],...(purpose?{purpose}:{})};}).sort((a,b)=>b.updated-a.updated)};
   }
   const requested=url.searchParams.get('key'),item=items.find(i=>i.key===requested)??scan(projects,workers,{full:true}).find(i=>i.key===requested);
   if(!item)throw Object.assign(Error('이 세션을 찾을 수 없습니다.'),{status:404});
   const offset=Number(url.searchParams.get('offset')||0);
   return readMessages(item.file,offset);
  },
 };
}
