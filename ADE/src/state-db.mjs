// ADE의 관제 상태와 실행 이력을 담는 단일 저장소(ade.sqlite, WAL).
// 대화 JSONL, 요청 원문, 디버그 로그, 브리지 영수증은 역할이 달라 파일로 둔다.
import {DatabaseSync} from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const activeTaskStates=['queued','starting','running','intervening','cancelling'];
export const DB_FILE='ade.sqlite';
export const LEGACY_BACKUP=path.join('backups','pre-sqlite-unify');
const LEGACY_FILES=['state.json','history.sqlite','history.sqlite-wal','history.sqlite-shm','history.sqlite-journal','events.jsonl','sessions.json','session-seen.json'];
const activeSql="status IN ('queued','starting','running','intervening','cancelling')";
const liveRunSql="status IN ('running','waiting')";
const runColumns="id,kind,conversation_id,json_extract(body_json,'$.parentConversationId') AS parent_conversation_id,json_extract(body_json,'$.waitUntil') AS wait_until,json_extract(body_json,'$.commandKeys') AS command_keys_json,project_id,worker_id,run_id,task_id,parent_id,purpose,status,provider,model,thinking_level,last_response,error,started_at,ended_at,updated_at";
const quietRunEventsSql="'output','session','worker_status','worker_launch_settled','stale_worker_event','copy_mark'";
const conversationColumns='id,store,owner,project_id,native_session_id,transcript_path,provider,cwd,title,size,mtime,started_at,updated_at';

const SCHEMA=`
 CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT);
 CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT,path TEXT,created_at TEXT,body_json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,project_id TEXT,role TEXT,provider TEXT,model TEXT,status TEXT,external INTEGER,session_file TEXT,native_session_id TEXT,inbox_json TEXT,updated_at TEXT,body_json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,store TEXT NOT NULL,owner TEXT NOT NULL,project_id TEXT,native_session_id TEXT,transcript_path TEXT NOT NULL,provider TEXT,cwd TEXT,title TEXT,size INTEGER,mtime REAL,started_at REAL,updated_at REAL);
 CREATE INDEX IF NOT EXISTS conversations_store ON conversations(store,updated_at);
 CREATE INDEX IF NOT EXISTS conversations_native ON conversations(native_session_id,store);
 CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,conversation_id TEXT,project_id TEXT,worker_id TEXT,run_id TEXT,task_id TEXT,parent_id TEXT,purpose TEXT,status TEXT,provider TEXT,model TEXT,thinking_level TEXT,last_response TEXT,error TEXT,started_at TEXT,ended_at TEXT,updated_at TEXT,body_json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS runs_list ON runs(kind,started_at);
 CREATE INDEX IF NOT EXISTS runs_project ON runs(project_id,started_at);
 CREATE INDEX IF NOT EXISTS runs_parent ON runs(parent_id);
 CREATE INDEX IF NOT EXISTS runs_conversation ON runs(conversation_id,started_at);
 CREATE TABLE IF NOT EXISTS tasks(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,owner_id TEXT,parent_run_id TEXT,conversation_id TEXT,project_id TEXT,worker_id TEXT,kind TEXT,title TEXT,attention TEXT,triad_json TEXT,instruction TEXT,output TEXT,error TEXT,status TEXT,provider TEXT,model TEXT,thinking_level TEXT,created_at TEXT,finished_at TEXT,body_json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner_id,seq);
 CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id,seq);
 CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status,seq);
 CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,project_id TEXT,worker_id TEXT,body_json TEXT NOT NULL,created_at TEXT);
 CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,project_id TEXT,run_id TEXT,task_id TEXT,worker_id TEXT,type TEXT,timestamp TEXT,payload_json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS events_worker ON events(worker_id,seq);
 CREATE INDEX IF NOT EXISTS events_project ON events(project_id,seq);
 CREATE INDEX IF NOT EXISTS events_run ON events(run_id,seq);
 CREATE TABLE IF NOT EXISTS read_marks(entity_id TEXT PRIMARY KEY,opened_at REAL);
 CREATE TABLE IF NOT EXISTS copy_marks(run_id TEXT NOT NULL,block_key TEXT NOT NULL,copied_at REAL,PRIMARY KEY(run_id,block_key));
 CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,worker_id TEXT,name TEXT,path TEXT,kind TEXT,mime TEXT,version REAL,updated_at TEXT,body_json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS artifacts_run ON artifacts(run_id);
 CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL);
`;

const text=value=>value===undefined||value===null?null:typeof value==='string'?value:JSON.stringify(value);
const real=value=>Number.isFinite(value)?value:null;
const ms=value=>{const at=typeof value==='number'?value:Date.parse(value);return Number.isFinite(at)?at:null;};
const flat=value=>String(value??'').replace(/\s+/g,' ').trim();
const cut=(value,limit)=>{const chars=[...value];return chars.length>limit?chars.slice(0,limit-1).join('')+'…':value;};
const tail=(value,limit)=>{const chars=[...String(value??'')];return chars.length>limit?'…'+chars.slice(-limit+1).join(''):chars.join('');};
const headline=value=>cut(flat((String(value??'').split(/\r?\n/).find(row=>row.replace(/^[\s#>*\-`]+/,'').trim())??'').replace(/^[\s#>*\-]+/,'')),200);
const legacyPurpose=value=>{const body=String(value??'').split('\n\n[사용자 추가 설명]')[0],line=flat(body.split(/\r?\n/).find(row=>row.trim())??'');return cut(line.match(/^.+?[.!?。](?=\s|$)/)?.[0]??line,120);};
const legacyStatus=status=>status==='completed'||status==='exited_ok'?'completed':status==='cancelled'?'cancelled':'failed';
const readJson=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8').replace(/^﻿/,''));}catch(error){if(error.code==='ENOENT')return null;throw error;}};

/** 대화 파일의 위젯용 키. <store>/<owner>/sessions/<file> 꼴만 키를 갖고, 런타임 폴더의 위치와는 무관하다. */
export function conversationKey(file){
 if(typeof file!=='string'||!file)return null;
 const parts=file.split(/[\\/]/).slice(-4);
 if(parts.length!==4||!['pi','workers'].includes(parts[0])||parts[2]!=='sessions'||!parts[3].endsWith('.jsonl'))return null;
 return crypto.createHash('sha256').update([parts[0],parts[1],parts[3]].join('/')).digest('hex');
}

const writers={
 project:db=>{const s=db.prepare('INSERT INTO projects(id,name,path,created_at,body_json) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,path=excluded.path,created_at=excluded.created_at,body_json=excluded.body_json');return p=>s.run(p.id,text(p.name),text(p.path),text(p.createdAt),JSON.stringify(p));},
 worker:db=>{const s=db.prepare('INSERT INTO workers(id,project_id,role,provider,model,status,external,session_file,native_session_id,inbox_json,updated_at,body_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,role=excluded.role,provider=excluded.provider,model=excluded.model,status=excluded.status,external=excluded.external,session_file=excluded.session_file,native_session_id=excluded.native_session_id,inbox_json=excluded.inbox_json,updated_at=excluded.updated_at,body_json=excluded.body_json');return w=>s.run(w.id,text(w.projectId),text(w.role),text(w.provider),text(w.model),text(w.status),w.external?1:0,text(w.sessionFile),text(w.nativeSessionId),JSON.stringify(w.inbox||[]),text(w.updatedAt),JSON.stringify(w));},
 artifact:db=>{const s=db.prepare('INSERT INTO artifacts(id,project_id,run_id,worker_id,name,path,kind,mime,version,updated_at,body_json) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,run_id=excluded.run_id,worker_id=excluded.worker_id,name=excluded.name,path=excluded.path,kind=excluded.kind,mime=excluded.mime,version=excluded.version,updated_at=excluded.updated_at,body_json=excluded.body_json');return a=>s.run(a.id,text(a.projectId),text(a.runId),text(a.workerId),text(a.name),text(a.path),text(a.kind),text(a.mime),real(a.version),text(a.updatedAt),JSON.stringify(a));},
 // 지시와 출력은 길어서 열에만 두고 본문 JSON에서는 뺀다.
 task:db=>{const s=db.prepare('INSERT INTO tasks(id,owner_id,parent_run_id,conversation_id,project_id,worker_id,kind,title,attention,triad_json,instruction,output,error,status,provider,model,thinking_level,created_at,finished_at,body_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner_id=excluded.owner_id,parent_run_id=excluded.parent_run_id,conversation_id=excluded.conversation_id,project_id=excluded.project_id,worker_id=excluded.worker_id,kind=excluded.kind,title=excluded.title,attention=excluded.attention,triad_json=excluded.triad_json,instruction=excluded.instruction,output=excluded.output,error=excluded.error,status=excluded.status,provider=excluded.provider,model=excluded.model,thinking_level=excluded.thinking_level,created_at=excluded.created_at,finished_at=excluded.finished_at,body_json=excluded.body_json');return t=>{const {instruction,output,...rest}=t,body={...rest,...(instruction!==undefined&&typeof instruction!=='string'?{instruction}:{}),...(output!==undefined&&typeof output!=='string'?{output}:{})};s.run(t.id,text(t.ownerId),text(t.parentRunId),text(t.conversationId),text(t.projectId),text(t.workerId),text(t.kind),text(t.title),text(t.attention),t.triad?JSON.stringify(t.triad):null,typeof instruction==='string'?instruction:null,typeof output==='string'?output:null,text(t.error),text(t.status),text(t.provider),text(t.model),text(t.thinkingLevel),text(t.createdAt),text(t.finishedAt),JSON.stringify(body));};},
 message:db=>{const s=db.prepare('INSERT INTO messages(id,project_id,worker_id,body_json,created_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body_json=excluded.body_json');return m=>s.run(m.id,text(m.projectId),text(m.workerId),JSON.stringify(m),text(m.at??m.createdAt));},
 run:db=>{const s=db.prepare('INSERT INTO runs(id,kind,conversation_id,project_id,worker_id,run_id,task_id,parent_id,purpose,status,provider,model,thinking_level,last_response,error,started_at,ended_at,updated_at,body_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,conversation_id=excluded.conversation_id,project_id=excluded.project_id,worker_id=excluded.worker_id,run_id=excluded.run_id,task_id=excluded.task_id,parent_id=excluded.parent_id,purpose=excluded.purpose,status=excluded.status,provider=excluded.provider,model=excluded.model,thinking_level=excluded.thinking_level,last_response=excluded.last_response,error=excluded.error,started_at=excluded.started_at,ended_at=excluded.ended_at,updated_at=excluded.updated_at,body_json=excluded.body_json');return r=>s.run(r.id,r.kind||'task',text(r.conversationId),text(r.projectId),text(r.workerId),text(r.runId),text(r.taskId),text(r.parentId),text(r.purpose),text(r.status),text(r.provider),text(r.model),text(r.thinkingLevel),text(r.lastResponse),text(r.error),text(r.startedAt),text(r.endedAt),text(r.updatedAt),JSON.stringify(r));},
 event:db=>{const s=db.prepare('INSERT OR IGNORE INTO events(seq,project_id,run_id,task_id,worker_id,type,timestamp,payload_json) VALUES(?,?,?,?,?,?,?,?)');return (e,line)=>s.run(e.seq,text(e.projectId),text(e.runId??e.worker?.runId),text(e.taskId??e.task?.id),text(e.workerId??e.worker?.id),text(e.type),text(e.at),line);},
 conversation:db=>{const s=db.prepare('INSERT INTO conversations(id,store,owner,project_id,native_session_id,transcript_path,provider,cwd,title,size,mtime,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,native_session_id=excluded.native_session_id,transcript_path=excluded.transcript_path,provider=excluded.provider,cwd=excluded.cwd,title=excluded.title,size=excluded.size,mtime=excluded.mtime,started_at=excluded.started_at,updated_at=excluded.updated_at');return c=>s.run(c.id,c.store,c.owner,text(c.projectId),text(c.sessionId),c.file,text(c.provider),text(c.cwd),text(c.title),real(c.size),real(c.mtime),real(c.started),real(c.updated));},
};

/** 대화 파일의 머리 기록과 첫 사용자 지시를 읽는다. 줄 단위로 읽고 제목을 찾으면 멈춘다. */
export function readConversationHeader(file){
 let header,title;
 for(const line of jsonLines(file)){
  if(!line.trim())continue;let row;try{row=JSON.parse(line);}catch{continue;}
  if(!header){if(row.type!=='session'||!row.id)return null;header=row;continue;}
  if(row.message?.role==='user'){const content=row.message.content,value=(typeof content==='string'?content:(Array.isArray(content)?content:[]).filter(part=>part?.type==='text').map(part=>part.text).join('\n')).trim();if(value){title=value;break;}}
 }
 if(!header)return null;
 return {sessionId:header.id,cwd:header.cwd,title:title?.replace(/\s+/g,' ').slice(0,140)||'제목 없는 세션',began:Date.parse(header.timestamp)};
}

// 큰 파일을 메모리에 올리지 않고 줄 단위로 읽는다. UTF-8이 조각에 걸려도 바이트에서 줄을 나눠 깨지지 않는다.
function* jsonLines(file){
 const fd=fs.openSync(file,'r'),chunk=Buffer.allocUnsafe(1024*1024);let carry=[];
 try{for(let read=fs.readSync(fd,chunk,0,chunk.length,null);read>0;read=fs.readSync(fd,chunk,0,chunk.length,null)){
  let start=0;
  for(let index=chunk.indexOf(10,start);index>=0&&index<read;index=chunk.indexOf(10,start)){
   const part=chunk.subarray(start,index);yield (carry.length?Buffer.concat([...carry,part]):part).toString('utf8');carry=[];start=index+1;
  }
  if(start<read)carry.push(Buffer.from(chunk.subarray(start,read)));
 }if(carry.length)yield Buffer.concat(carry).toString('utf8');}finally{fs.closeSync(fd);}
}

function registerConversations(db,root,state){
 const put=writers.conversation(db),workers=new Map((state?.workers||[]).map(worker=>[worker.id,worker])),known=new Set();
 for(const [store] of [['pi'],['workers']]){
  const base=path.join(root,store);if(!fs.existsSync(base))continue;
  for(const owner of fs.readdirSync(base,{withFileTypes:true})){
   if(!owner.isDirectory())continue;const dir=path.join(base,owner.name,'sessions');
   let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')continue;throw error;}
   for(const entry of entries){
    if(!entry.isFile()||!entry.name.endsWith('.jsonl'))continue;
    const file=path.join(dir,entry.name),stat=fs.statSync(file),header=readConversationHeader(file);if(!header)continue;
    const id=crypto.createHash('sha256').update([store,owner.name,entry.name].join('/')).digest('hex');
    put({id,store,owner:owner.name,projectId:workers.get(owner.name)?.projectId,sessionId:header.sessionId,file,provider:workers.get(owner.name)?.provider,cwd:header.cwd,title:header.title,size:stat.size,mtime:stat.mtimeMs,started:Number.isFinite(header.began)?header.began:Math.min(stat.birthtimeMs||stat.mtimeMs,stat.mtimeMs),updated:stat.mtimeMs});known.add(id);
   }
  }
 }
 return known;
}

function hasCompletedMigration(file){
 let db;try{db=new DatabaseSync(file,{readOnly:true});return Boolean(db.prepare("SELECT value FROM schema_meta WHERE key='migration_v1_completed_at'").get()?.value);}catch{return false;}finally{try{db?.close();}catch{}}
}

// 예전 파일들을 임시 DB에 옮기고, 건수가 맞을 때만 백업 사본을 확보한 뒤 ade.sqlite로 이름을 바꾼다. 실패하면 임시 DB만 지워 원본은 그대로다.
function migrateRuntime(root,{debug}={}){
 const target=path.join(root,DB_FILE);
 if(fs.existsSync(target)){if(hasCompletedMigration(target))moveLegacyFiles(root,debug);return;}
 const legacy=['state.json','history.sqlite','events.jsonl','sessions.json','session-seen.json'].some(name=>fs.existsSync(path.join(root,name)));
 const temp=target+'.migrating',clear=()=>{for(const suffix of ['','-wal','-shm','-journal'])fs.rmSync(temp+suffix,{force:true});};clear();
 const started=performance.now();let db,report;
 try{
  db=new DatabaseSync(temp);db.exec('PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-32768;');db.exec(SCHEMA);
  const nowIso=new Date().toISOString();
  db.exec('BEGIN');report=legacy?importLegacy(db,root):{};
  db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)').run('migration_v1_completed_at',nowIso);
  db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)').run('migration_v2_threads_backfill',nowIso);
  db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)').run('last_event_seq',String(report.lastSeq||0));
  db.exec('COMMIT');db.exec('PRAGMA journal_mode=WAL;PRAGMA wal_checkpoint(TRUNCATE);');db.close();db=null;
  const fd=fs.openSync(temp,'r+');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  for(const suffix of ['-wal','-shm'])fs.rmSync(temp+suffix,{force:true});
  if(legacy)stageLegacyBackup(root);
  fs.renameSync(temp,target);
 }catch(error){try{db?.close();}catch{}clear();throw error;}
 debug?.write('store.migrated',{...report,durationMs:performance.now()-started});
 if(legacy)moveLegacyFiles(root,debug);
}

function importLegacy(db,root){
 const stateFile=path.join(root,'state.json'),historyFile=path.join(root,'history.sqlite'),state=readJson(stateFile)||{workers:[],projects:[],artifacts:[]};
 if(state.historyStorage&&!fs.existsSync(historyFile))throw Error('History archive is missing; restore history.sqlite with state.json from the same backup.');
 const put=Object.fromEntries(Object.entries(writers).map(([name,make])=>[name,make(db)])),workerById=new Map((state.workers||[]).map(worker=>[worker.id,worker]));
 for(const project of state.projects||[])put.project(project);for(const worker of state.workers||[])put.worker(worker);
 const archived=new Map(),archivedMessages=new Map(),allTasks=[];
 if(fs.existsSync(historyFile)){
  const old=new DatabaseSync(historyFile);
  try{
   const identity=old.prepare('SELECT id FROM archive_identity').get()?.id;
   if(state.historyStorage?.archiveId&&state.historyStorage.archiveId!==identity)throw Error('History archive identity differs from state.json; restore the matching backup.');
   for(const row of old.prepare('SELECT id,body FROM tasks ORDER BY seq').all()){const parsed=JSON.parse(row.body);archived.set(row.id,row.body);allTasks.push(parsed);put.task(parsed);}
   for(const row of old.prepare('SELECT id,body FROM messages ORDER BY seq').all()){archivedMessages.set(row.id,row.body);put.message(JSON.parse(row.body));}
  }finally{old.close();}
 }
 // history 저장 이전 버전의 state.json은 작업과 메시지를 품고 있다. 보관본과 다르면 어느 쪽이 맞는지 알 수 없어 멈춘다.
 for(const [records,known,write,keep] of [[state.tasks||[],archived,put.task,allTasks],[state.messages||[],archivedMessages,put.message,null]])for(const record of records){
  if(known.has(record.id)){if(!state.historyStorage&&known.get(record.id)!==JSON.stringify(record))throw Error('Legacy state conflicts with newer history archive; original backup and archive are preserved. Restore a matching pair.');continue;}
  write(record);known.set(record.id,JSON.stringify(record));keep?.push(record);
 }
 // 실행 이력에서 지시가 어느 대화 파일에서, 결과물이 어느 지시에서 나왔는지 그대로 읽고, sessions.json에서 밀려난 옛 지시도 복원한다.
 const eventsFile=path.join(root,'events.jsonl'),currentFile=new Map(),runFile=new Map(),activeRun=new Map(),artifactRun=new Map(),eventInstructions=new Map();let events=0,lastSeq=0,skipped=0,duplicates=0;
 if(fs.existsSync(eventsFile))for(const line of jsonLines(eventsFile)){
  if(!line.trim())continue;let event;try{event=JSON.parse(line);}catch{skipped++;continue;}
  if(!Number.isSafeInteger(event.seq)||event.seq<1){skipped++;continue;}
  if(put.event(event,line).changes)events++;else{duplicates++;continue;}
  lastSeq=Math.max(lastSeq,event.seq);
  collectEventRunMeta(event,{workerById,currentFile,runFile,activeRun,artifactRun,eventInstructions});
 }
 const artifacts=(state.artifacts||[]).map(artifact=>{const runId=artifactRun.get(artifact.id);return runId?{...artifact,runId}:artifact;});
 for(const artifact of artifacts)put.artifact(artifact);
 const knownConversations=registerConversations(db,root,state),conversations=knownConversations.size,taskById=new Map(allTasks.filter(t=>t?.id).map(t=>[t.id,t]));
 const parentConvOf=task=>{if(!task)return undefined;const viaSession=task.ownerId&&task.parentSession?conversationKey(path.join(root,'pi',task.ownerId,'sessions',task.parentSession)):null;return [task.conversationId,viaSession].find(key=>key&&knownConversations.has(key));};
 // 세션 기록이 깨져 있어도 서버는 뜬다. 원본은 백업 폴더에 남는다.
 let saved=null;try{saved=readJson(path.join(root,'sessions.json'));}catch{}
 const version=Number(saved?.version)||1,sessions=Array.isArray(saved?.sessions)?saved.sessions.filter(session=>session&&typeof session.id==='string'):[],marks=new Map(),writtenRuns=new Set(),coveredTasks=new Set();
 for(const session of sessions){
  if(version<2&&!['running','waiting'].includes(session.status))session.openedAt??=session.endedAt||new Date().toISOString();
  const file=runFile.get(session.workerId+'\0'+session.runId),conversationId=conversationKey(file),parentConversationId=session.parentConversationId??(session.taskId?parentConvOf(taskById.get(session.taskId)):undefined);
  put.run({...session,...(conversationId?{conversationId}:{}),...(parentConversationId?{parentConversationId}:{})});writtenRuns.add(session.id);if(session.taskId)coveredTasks.add(session.taskId);
  if(session.openedAt)marks.set(session.id,ms(session.openedAt));
 }
 // sessions.json은 최근 끝난 항목만 남기므로, 거기서 밀려난 옛 지시와 보조 작업(tasks)을 runs에 보충해 새 목록에서 빠지지 않게 한다.
 for(const [id,entry] of eventInstructions){
  if(writtenRuns.has(id)||!entry.purpose&&entry.status==='failed'&&!entry.lastResponse)continue;
  const conversationId=conversationKey(runFile.get(entry.workerId+'\0'+entry.runId));
  put.run(conversationId?{...entry,conversationId}:entry);writtenRuns.add(id);
  if(entry.status!=='failed')marks.set(id,ms(entry.endedAt));
 }
 for(const task of allTasks){
  const id='task:'+task.id;if(!task?.id||writtenRuns.has(id)||coveredTasks.has(task.id))continue;
  const worker=workerById.get(task.workerId),status=legacyStatus(task.status);
  const startedAt=task.createdAt||task.updatedAt||task.finishedAt||new Date(0).toISOString(),endedAt=task.finishedAt||task.updatedAt||startedAt;
  const ownConversation=task.workerId&&task.runId?conversationKey(runFile.get(task.workerId+'\0'+task.runId)):null,parentConversationId=parentConvOf(task);
  const session={id,kind:task.kind==='opinion'?'opinion':'task',projectId:task.projectId??null,workerId:task.workerId??null,runId:task.runId??null,taskId:task.id,parentId:task.parentRunId&&task.ownerId?`run:${task.ownerId}:${task.parentRunId}`:null,title:flat(task.title),purpose:cut(flat(task.title||task.instruction),200),purposeSource:'title',attention:task.attention||'normal',status,provider:task.provider||worker?.provider||null,model:task.model||worker?.model||null,thinkingLevel:task.thinkingLevel||worker?.thinkingLevel||'medium',lastResponse:task.output?tail(task.output,600):'',...(task.output?{summary:headline(task.output)}:{}),error:task.error?flat(task.error):null,startedAt,endedAt,updatedAt:task.updatedAt||endedAt,seq:1,...(task.triad?{triad:task.triad}:{}),...(ownConversation?{conversationId:ownConversation}:{}),...(parentConversationId?{parentConversationId}:{})};
  put.run(session);writtenRuns.add(id);coveredTasks.add(task.id);
  if(status!=='failed')marks.set(id,ms(endedAt));
 }
 let seen=null;try{seen=readJson(path.join(root,'session-seen.json'));}catch{}
 if(seen&&typeof seen==='object'&&Number(seen.since)>0){
  db.prepare('INSERT INTO settings(key,value_json) VALUES(?,?)').run('seen_since',JSON.stringify(Number(seen.since)));
  for(const [id,at] of Object.entries(seen.seen||{}))marks.set(id,Math.max(marks.get(id)||0,Number(at)||0)||null);
 }
 const mark=db.prepare('INSERT INTO read_marks(entity_id,opened_at) VALUES(?,?)');for(const [id,opened] of marks)mark.run(id,opened);
 const count=table=>db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,expected={projects:new Set((state.projects||[]).map(p=>p.id)).size,workers:new Set((state.workers||[]).map(w=>w.id)).size,artifacts:new Set(artifacts.map(a=>a.id)).size,tasks:archived.size,messages:archivedMessages.size,runs:writtenRuns.size,events};
 for(const [table,value] of Object.entries(expected))if(count(table)!==value)throw Error(`Migration count mismatch for ${table}: expected ${value}, wrote ${count(table)}. Original files are unchanged.`);
 return {...expected,conversations,skippedEvents:skipped,duplicateEvents:duplicates,lastSeq};
}

function collectEventRunMeta(event,{workerById,currentFile,runFile,activeRun,artifactRun,eventInstructions}){
 const worker=event.workerId??event.worker?.id;if(!worker)return;
 // 끝날 때 적힌 파일이 가장 확실하다. worker_status의 파일은 그 실행에서 처음 본 값만 쓴다(/new 뒤의 상태 변경이 끝난 실행을 옮기지 않게).
 const nested=event.worker?.sessionFile,named=typeof event.sessionFile==='string'?event.sessionFile:undefined,runId=event.runId??event.worker?.runId;
 if(named||typeof nested==='string')currentFile.set(worker,named||nested);
 if(runId){const key=worker+'\0'+runId;if(named)runFile.set(key,named);else if(!runFile.has(key)&&currentFile.has(worker))runFile.set(key,currentFile.get(worker));}
 if(activeRun&&artifactRun){
  if(event.type==='run_started'&&event.runId)activeRun.set(worker,event.runId);
  if(event.type==='artifact'&&event.artifact?.id&&activeRun.has(worker))artifactRun.set(event.artifact.id,activeRun.get(worker));
  if(['run_finished','run_failed','cancelled'].includes(event.type))activeRun.delete(worker);
 }
 if(runId&&!event.taskId&&['user_message','run_started','purpose','run_finished','run_failed','cancelled'].includes(event.type)){
  const meta=workerById.get(worker),file=runFile.get(worker+'\0'+runId),isPiFile=typeof file==='string'&&/[\\/]pi[\\/]/.test(file);
  if(meta?.role==='main'||isPiFile){
   const id=`run:${worker}:${runId}`,at=event.at||new Date(0).toISOString();
   let entry=eventInstructions.get(id);
   if(!entry){entry={id,kind:'instruction',projectId:event.projectId??meta?.projectId??null,workerId:worker,runId,parentId:null,purpose:'',purposeSource:'none',attention:'normal',status:'failed',provider:event.provider??meta?.provider??null,model:event.model??meta?.model??null,thinkingLevel:meta?.thinkingLevel||'medium',lastResponse:'',error:null,startedAt:at,endedAt:at,updatedAt:at,seq:1};eventInstructions.set(id,entry);}
   entry.updatedAt=at;entry.projectId??=event.projectId??meta?.projectId??null;
   if(event.provider)entry.provider=event.provider;if(event.model)entry.model=event.model;
   if(event.type==='user_message'&&entry.purposeSource!=='director'){entry.purpose=legacyPurpose(event.text??event.message);entry.purposeSource='instruction';}
   if(event.type==='purpose'&&flat(event.purpose)){entry.purpose=cut(flat(event.purpose),200);entry.purposeSource='director';}
   if(event.type==='run_finished'){entry.status='completed';entry.endedAt=at;entry.error=null;if(event.text){entry.lastResponse=tail(event.text,600);entry.summary=headline(event.text);}}
   if(event.type==='run_failed'){entry.status='failed';entry.endedAt=at;entry.error=flat(event.error)||'실행 실패';if(event.text)entry.lastResponse=tail(event.text,600);}
   if(event.type==='cancelled'){entry.status='cancelled';entry.endedAt=at;}
  }
 }
}
function sameFile(a,b){try{const sa=fs.statSync(a),sb=fs.statSync(b);return sa.size===sb.size&&fs.readFileSync(a).equals(fs.readFileSync(b));}catch{return false;}}
function stageLegacyBackup(root){
 const dir=path.join(root,LEGACY_BACKUP);let made=false;
 for(const name of LEGACY_FILES){
  const from=path.join(root,name),to=path.join(dir,name);if(!fs.existsSync(from)||fs.existsSync(to))continue;
  if(!made){fs.mkdirSync(dir,{recursive:true});made=true;}
  fs.copyFileSync(from,to);
 }
}
function moveLegacyFiles(root,debug){
 const dir=path.join(root,LEGACY_BACKUP);
 for(const name of LEGACY_FILES){
  const from=path.join(root,name),to=path.join(dir,name);if(!fs.existsSync(from))continue;
  if(fs.existsSync(to)){
   // 이관 때 미리 복사해 둔 원본 사본이면 루트 파일만 치우고, 옛 서버가 새로 덮어쓴 다른 파일이면 어느 쪽도 덮어쓰지 않는다.
   if(sameFile(from,to)){try{fs.rmSync(from,{force:true});}catch(error){debug?.write('store.legacy_move_failed',{name,error},{level:'warn'});}}
   else debug?.write('store.legacy_file_conflict',{name},{level:'warn'});
   continue;
  }
  fs.mkdirSync(dir,{recursive:true});
  try{fs.renameSync(from,to);}catch(error){debug?.write('store.legacy_move_failed',{name,error},{level:'warn'});}
 }
}

const taskFromRow=row=>({...JSON.parse(row.body_json),...(row.instruction!==null&&row.instruction!==undefined?{instruction:row.instruction}:{}),...(row.output!==null&&row.output!==undefined?{output:row.output}:{})});
const taskMeta=(body,outputChars)=>{const t=JSON.parse(body);return {id:t.id,projectId:t.projectId,ownerId:t.ownerId,workerId:t.workerId,title:t.title,status:t.status,runId:t.runId,error:t.error,createdAt:t.createdAt,updatedAt:t.updatedAt,finishedAt:t.finishedAt,outputChars,attention:t.attention,model:t.model??undefined,thinkingLevel:t.thinkingLevel,kind:t.kind,parentRunId:t.parentRunId??undefined,parentSession:t.parentSession??undefined,conversationId:t.conversationId??undefined,provider:t.provider??undefined,triad:t.triad};};

export class StateDb{
 constructor(root,{debug}={}){
  this.root=root;this.debug=debug;this.file=path.join(root,DB_FILE);migrateRuntime(root,{debug});
  this.db=new DatabaseSync(this.file);this.db.exec('PRAGMA journal_mode=WAL;PRAGMA busy_timeout=5000;PRAGMA synchronous=NORMAL;PRAGMA cache_size=-2048;PRAGMA mmap_size=0;');this.db.exec(SCHEMA);
  this.statements=new Map();this.put=Object.fromEntries(Object.entries(writers).map(([name,make])=>[name,make(this.db)]));this.depth=0;
  if(!this.meta('migration_v2_threads_backfill'))this.backfillLegacyRuns();
 }
 backfillLegacyRuns(){
  this.transaction(()=>{
   const knownConv=new Set(this.sql("SELECT id FROM conversations WHERE store='pi'").all().map(r=>r.id));
   const workers=new Map(this.rows('workers').map(w=>[w.id,w]));
   const currentFile=new Map(),runFile=new Map(),eventInstructions=new Map();
   for(const {payload_json:raw} of this.sql("SELECT payload_json FROM events WHERE type IN ('user_message','run_started','purpose','run_finished','run_failed','cancelled','worker_status') ORDER BY seq ASC").iterate()){
    let event;try{event=JSON.parse(raw);}catch{continue;}
    collectEventRunMeta(event,{workerById:workers,currentFile,runFile,eventInstructions});
   }
   const existingIds=new Set(),coveredTaskIds=new Set(),existingByTask=new Map();
   for(const {id,task_id:taskId,body_json:raw} of this.sql('SELECT id,task_id,body_json FROM runs').all()){existingIds.add(id);if(taskId){coveredTaskIds.add(taskId);existingByTask.set(taskId,JSON.parse(raw));}}
   const parentConvOf=t=>{const via=t.ownerId&&t.parentSession?conversationKey(path.join(this.root,'pi',t.ownerId,'sessions',t.parentSession)):null;return [t.conversationId,via].find(k=>k&&knownConv.has(k));};
   const markStmt=this.sql('INSERT OR IGNORE INTO read_marks(entity_id,opened_at) VALUES(?,?)');
   for(const [id,entry] of eventInstructions){
    if(existingIds.has(id)||!entry.purpose&&entry.status==='failed'&&!entry.lastResponse)continue;
    const conversationId=conversationKey(runFile.get(entry.workerId+'\0'+entry.runId));
    this.put.run(conversationId?{...entry,conversationId}:entry);existingIds.add(id);
    if(entry.status!=='failed')markStmt.run(id,ms(entry.endedAt));
   }
   for(const row of this.sql('SELECT instruction,output,body_json FROM tasks ORDER BY seq').all()){
    const t=taskFromRow(row);if(!t?.id)continue;
    const ownConversation=t.workerId&&t.runId?conversationKey(runFile.get(t.workerId+'\0'+t.runId)):null,parentConversationId=parentConvOf(t),existing=existingByTask.get(t.id);
    if(existing){
     const patch={...(ownConversation&&!existing.conversationId?{conversationId:ownConversation}:{}),...(parentConversationId&&!existing.parentConversationId?{parentConversationId}:{})};
     if(Object.keys(patch).length)this.put.run({...existing,...patch});
     continue;
    }
    const id='task:'+t.id;if(existingIds.has(id)||coveredTaskIds.has(t.id))continue;
    const worker=workers.get(t.workerId),status=legacyStatus(t.status);
    const startedAt=t.createdAt||t.updatedAt||t.finishedAt||new Date(0).toISOString(),endedAt=t.finishedAt||t.updatedAt||startedAt;
    this.put.run({id,kind:t.kind==='opinion'?'opinion':'task',projectId:t.projectId??null,workerId:t.workerId??null,runId:t.runId??null,taskId:t.id,parentId:t.parentRunId&&t.ownerId?`run:${t.ownerId}:${t.parentRunId}`:null,title:flat(t.title),purpose:cut(flat(t.title||t.instruction),200),purposeSource:'title',attention:t.attention||'normal',status,provider:t.provider||worker?.provider||null,model:t.model||worker?.model||null,thinkingLevel:t.thinkingLevel||worker?.thinkingLevel||'medium',lastResponse:t.output?tail(t.output,600):'',...(t.output?{summary:headline(t.output)}:{}),error:t.error?flat(t.error):null,startedAt,endedAt,updatedAt:t.updatedAt||endedAt,seq:1,...(t.triad?{triad:t.triad}:{}),...(ownConversation?{conversationId:ownConversation}:{}),...(parentConversationId?{parentConversationId}:{})});
    existingIds.add(id);coveredTaskIds.add(t.id);
    if(status!=='failed')markStmt.run(id,ms(endedAt));
   }
   this.sql('INSERT OR REPLACE INTO schema_meta(key,value) VALUES(?,?)').run('migration_v2_threads_backfill',new Date().toISOString());
  });
 }
 sql(query){let statement=this.statements.get(query);if(!statement){statement=this.db.prepare(query);this.statements.set(query,statement);}return statement;}
 transaction(work){
  const point=this.depth?`ade_sp_${this.depth}`:null;
  this.db.exec(point?`SAVEPOINT ${point}`:'BEGIN IMMEDIATE');this.depth++;
  try{const result=work();this.db.exec(point?`RELEASE SAVEPOINT ${point}`:'COMMIT');return result;}
  catch(error){try{this.db.exec(point?`ROLLBACK TO SAVEPOINT ${point};RELEASE SAVEPOINT ${point}`:'ROLLBACK');}catch{}throw error;}
  finally{this.depth--;}
 }
 close(){if(!this.db)return;this.put=null;this.statements.clear();this.db.close();this.db=null;}
 meta(key){return this.sql('SELECT value FROM schema_meta WHERE key=?').get(key)?.value;}
 setting(key,fallback=null){const row=this.sql('SELECT value_json FROM settings WHERE key=?').get(key);return row?JSON.parse(row.value_json):fallback;}
 setSetting(key,value){this.sql('INSERT INTO settings(key,value_json) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json').run(key,JSON.stringify(value));}

 rows(table){return this.sql(`SELECT body_json FROM ${table}`).all().map(row=>JSON.parse(row.body_json));}
 /** 메모리의 목록과 표를 맞춘다. 목록에서 빠진 행은 표에서도 지운다(프로젝트 폴더 삭제, 결과물 중복 합치기). */
 sync(table,put,records){
  const keep=new Set(records.map(record=>record.id));for(const record of records)put(record);
  const remove=this.sql(`DELETE FROM ${table} WHERE id=?`);for(const {id} of this.sql(`SELECT id FROM ${table}`).all())if(!keep.has(id))remove.run(id);
 }
 saveAll(state){this.transaction(()=>{this.sync('projects',this.put.project,state.projects||[]);this.sync('workers',this.put.worker,state.workers||[]);this.sync('artifacts',this.put.artifact,state.artifacts||[]);for(const task of state.tasks||[])this.put.task(task);for(const message of state.messages||[])this.put.message(message);});}
 saveChanged({worker,workers,task,tasks,project,artifact,message}){this.transaction(()=>{for(const value of [...(workers||[]),...(worker?[worker]:[])])this.put.worker(value);for(const value of [...(tasks||[]),...(task?[task]:[])])this.put.task(value);if(project)this.put.project(project);if(artifact)this.put.artifact(artifact);if(message)this.put.message(message);});}

 getTask(id){const row=this.sql('SELECT instruction,output,body_json FROM tasks WHERE id=?').get(id);return row?taskFromRow(row):undefined;}
 taskPage({ownerId,projectId,before,limit=50,ui=false}={}){
  if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('Task history limit must be 1–100.');
  const where=[],args=[];if(ownerId){where.push('owner_id=?');args.push(ownerId);}if(projectId){where.push('project_id=?');args.push(projectId);}
  if(before){const row=this.sql('SELECT seq,owner_id,project_id FROM tasks WHERE id=?').get(before);if(!row||ownerId&&row.owner_id!==ownerId||projectId&&row.project_id!==projectId)throw Error('Unknown task history cursor.');where.push('seq<?');args.push(row.seq);}
  const rows=this.sql(`SELECT body_json,length(output) AS chars${ui?',substr(output,-16000) AS tail':''} FROM tasks ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY seq DESC LIMIT ?`).all(...args,limit+1);
  const hasMore=rows.length>limit,tasks=rows.slice(0,limit).map(row=>{const meta=taskMeta(row.body_json,row.chars||0);return ui?{...meta,output:row.tail||'',outputTruncated:(row.chars||0)>16000}:meta;});
  return {tasks,hasMore,nextBefore:hasMore?tasks.at(-1).id:null};
 }
 taskMetas({limit=2000}={}){return this.sql('SELECT body_json,length(output) AS chars FROM tasks ORDER BY seq DESC LIMIT ?').all(limit).map(row=>taskMeta(row.body_json,row.chars||0));}
 workingTasks({limit=50,maxBytes=2*1024*1024}={}){
  const pick='SELECT seq,instruction,output,body_json FROM tasks',tasks=this.sql(`${pick} WHERE ${activeSql} ORDER BY seq`).all();let bytes=0;
  for(const row of this.sql(`${pick} WHERE NOT (${activeSql}) OR status IS NULL ORDER BY seq DESC LIMIT ?`).all(limit)){const size=Buffer.byteLength(row.body_json)+Buffer.byteLength(row.output||'')+Buffer.byteLength(row.instruction||'');if(bytes+size>maxBytes)continue;bytes+=size;tasks.push(row);}
  return tasks.sort((a,b)=>a.seq-b.seq).map(taskFromRow);
 }
 recentMessages({limit=50,maxBytes=2*1024*1024}={}){const values=[];let bytes=0;for(const row of this.sql('SELECT body_json FROM messages ORDER BY seq DESC LIMIT ?').all(limit)){const size=Buffer.byteLength(row.body_json);if(bytes+size>maxBytes)continue;bytes+=size;values.push(JSON.parse(row.body_json));}return values.reverse();}
 stats(){const count=table=>this.sql(`SELECT count(*) AS n FROM ${table}`).get().n;return {tasks:count('tasks'),messages:count('messages'),events:count('events'),runs:count('runs'),conversations:count('conversations')};}

 lastEventSeq(){return Math.max(Number(this.meta('last_event_seq'))||0,this.sql('SELECT max(seq) AS seq FROM events').get().seq||0);}
 appendEvent(event,line){this.put.event(event,line);}
 eventsPage({workerId,projectId,runId,after=0,beforeSeq=Infinity,limit=1000,maxBytes=4*1024*1024}={}){
  limit=Math.min(2500,Math.max(1,Math.floor(Number(limit)||1000)));
  const where=['seq>?'],args=[after];if(Number.isFinite(beforeSeq)){where.push('seq<?');args.push(beforeSeq);}
  for(const [column,value] of [['worker_id',workerId],['project_id',projectId],['run_id',runId]])if(value){where.push(column+'=?');args.push(value);}
  const rows=this.sql(`SELECT seq,payload_json FROM events WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...args,limit+1),events=[];let bytes=0,hasMore=false,byteLimited=false;
  for(const row of rows){const size=Buffer.byteLength(row.payload_json);if(events.length>=limit||events.length&&bytes+size>maxBytes){hasMore=true;byteLimited=bytes+size>maxBytes;break;}events.push(JSON.parse(row.payload_json));bytes+=size;}
  events.reverse();return {events,hasMore,nextBeforeSeq:hasMore?events[0]?.seq:null,nextAfterSeq:events.at(-1)?.seq??after,bytes,byteLimited};
 }
 /** 전체 이력 내려받기: 메모리에 쌓지 않고 순번 순서로 조금씩 읽는다. */
 eventBatch(after,limit=500){return this.sql('SELECT seq,payload_json FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(after,limit);}

 workingSessions({keepEnded=100}={}){
  const pick='SELECT id,body_json,started_at FROM runs',kept=this.sql(`${pick} WHERE ${liveRunSql} OR id IN (SELECT parent_id FROM runs WHERE ${liveRunSql} AND parent_id IS NOT NULL)`).all(),ended=this.sql(`${pick} WHERE NOT (${liveRunSql}) ORDER BY ended_at DESC LIMIT ?`).all(keepEnded);
  return [...new Map([...kept,...ended].map(row=>[row.id,row])).values()].sort((a,b)=>String(a.started_at).localeCompare(String(b.started_at))).map(row=>JSON.parse(row.body_json));
 }
 putRun(session){this.put.run(session);}
 getRun(id){const row=this.sql('SELECT body_json FROM runs WHERE id=?').get(id);return row?JSON.parse(row.body_json):undefined;}
 runRow(id){return this.sql(`SELECT ${runColumns} FROM runs WHERE id=?`).get(id);}
 childRunRows(parentId){return this.sql(`SELECT ${runColumns} FROM runs WHERE parent_id=? ORDER BY started_at ASC`).all(parentId);}
 orphanChildrenOfConversation(conversationId){return this.sql(`SELECT ${runColumns} FROM runs WHERE kind<>'instruction' AND json_extract(body_json,'$.parentConversationId')=? AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM runs)) ORDER BY started_at ASC`).all(conversationId);}
 threadRows({projectId}={}){
  if(projectId)return this.sql(`SELECT ${runColumns} FROM runs WHERE project_id=? OR parent_id IN (SELECT id FROM runs WHERE project_id=?) OR id IN (SELECT parent_id FROM runs WHERE project_id=? AND parent_id IS NOT NULL)`).all(projectId,projectId,projectId);
  return this.sql(`SELECT ${runColumns} FROM runs`).all();
 }
 latestRunOf(conversationId){return this.sql("SELECT id FROM runs WHERE conversation_id=? AND kind='instruction' ORDER BY started_at DESC LIMIT 1").get(conversationId)?.id;}
 linkedConversationIds(){return new Set(this.sql("SELECT DISTINCT conversation_id FROM runs WHERE kind='instruction' AND conversation_id IS NOT NULL").all().map(row=>row.conversation_id));}
 // 실행 중에 흘러나온 출력(최근 250,000자)과, 그것을 어시스턴트 메시지 단위로 나눈 응답들.
 // 메시지가 끝날 때마다 usage가 오므로 그 자리가 경계다. 끝에 usage가 없는 마지막 조각은 아직 쓰는 중이다(open).
 runStream(runId){
  const parts=[];let part=null,closed=false,chars=0,clipped=false;
  for(const {type,payload_json:raw} of this.sql("SELECT type,payload_json FROM events WHERE run_id=? AND type IN ('output','usage') ORDER BY seq DESC").iterate(runId)){
   if(type==='usage'){part=null;closed=true;continue;}
   try{const e=JSON.parse(raw),delta=String(e.delta??e.text??'');if(!part)parts.push(part={chunks:[],closed});part.chunks.push(delta);part.at=e.at;chars+=delta.length;}catch{}
   if(chars>=250000){clipped=true;break;}
  }
  const texts=parts.reverse().map(item=>({...item,text:item.chunks.reverse().join('')}));
  const responses=texts.map(({text,at,closed},index)=>({...(closed?{text:text.trim(),at}:{text:text.trimStart(),at,open:true}),cut:clipped&&index===0})).filter(item=>item.text);
  // 상한에 걸려 앞이 잘린 조각은 온전한 조각이 따로 있으면 응답으로 내지 않는다.
  if(responses.length>1&&responses[0].cut)responses.shift();
  for(const item of responses)delete item.cut;
  return {found:parts.length>0,text:texts.map(item=>item.text).join('').slice(-250000),responses,clipped};
 }
 // responses: 응답을 메시지 단위로도 돌려준다. 끝날 때 오는 글(run_finished의 text)은 마지막 메시지 하나뿐이다.
 runRecord(runId,{limit=300,responses=false}={}){
  if(!runId)return {instruction:'',output:'',hasOutput:false,responses:[],toolCount:0,events:[],truncated:false};
  let instruction='',finishedText=null,failedText=null,endedAt;
  const firstMsg=this.sql("SELECT payload_json FROM events WHERE run_id=? AND type='user_message' ORDER BY seq ASC LIMIT 1").get(runId);
  if(firstMsg){try{const e=JSON.parse(firstMsg.payload_json);instruction=String(e.text??e.message??'');}catch{}}
  for(const {payload_json:raw} of this.sql("SELECT payload_json FROM events WHERE run_id=? AND type IN ('run_finished','run_failed') ORDER BY seq DESC LIMIT 4").all(runId).reverse()){
   try{const e=JSON.parse(raw);endedAt=e.at;if(e.type==='run_finished'&&typeof e.text==='string')finishedText=e.text;else if(e.type==='run_failed'&&typeof e.text==='string')failedText=e.text;}catch{}
  }
  const stream=responses||finishedText===null&&failedText===null?this.runStream(runId):{found:false,text:'',responses:[]};
  if(responses&&(finishedText??failedText)!==null){
   const last=stream.responses.at(-1),final=(finishedText??failedText).trim();
   if(last?.open){delete last.open;last.text=last.text.trimEnd();}
   // 흘러나오지 않고 끝에만 실린 글(명령 차단 안내처럼 델타 없이 닫힌 메시지)도 응답이다.
   if(final&&!(last&&(last.text===final||stream.clipped&&final.endsWith(last.text))))stream.responses.push({text:final,at:endedAt});
  }
  const toolCount=this.sql("SELECT count(*) AS n FROM events WHERE run_id=? AND type='tool_start'").get(runId)?.n||0;
  const rows=this.sql(`SELECT payload_json FROM events WHERE run_id=? AND type NOT IN (${quietRunEventsSql}) ORDER BY seq DESC LIMIT ?`).all(runId,limit+1);
  const truncated=rows.length>limit,events=rows.slice(0,limit).reverse().flatMap(({payload_json:raw})=>{try{return [JSON.parse(raw)];}catch{return [];}});
  const hasOutput=finishedText!==null||failedText!==null||stream.found;
  return {instruction,output:finishedText??failedText??stream.text,hasOutput,responses:responses?stream.responses:[],toolCount,events,truncated};
 }
 artifactsOf(runIds){if(!runIds.length)return [];const marks=runIds.map(()=>'?').join(',');return this.db.prepare(`SELECT body_json FROM artifacts WHERE run_id IN (${marks}) ORDER BY updated_at DESC`).all(...runIds).map(row=>JSON.parse(row.body_json));}
 artifactCounts({projectId,runIds}={}){
  const counts=new Map();
  if(Array.isArray(runIds)){if(!runIds.length)return counts;const marks=runIds.map(()=>'?').join(',');for(const row of this.db.prepare(`SELECT run_id,count(*) AS n FROM artifacts WHERE run_id IN (${marks}) GROUP BY run_id`).all(...runIds))counts.set(row.run_id,row.n);return counts;}
  const rows=projectId?this.sql('SELECT run_id,count(*) AS n FROM artifacts WHERE project_id=? AND run_id IS NOT NULL GROUP BY run_id').all(projectId):this.sql('SELECT run_id,count(*) AS n FROM artifacts WHERE run_id IS NOT NULL GROUP BY run_id').all();
  for(const row of rows)counts.set(row.run_id,row.n);return counts;
 }
 artifactNames({projectId}={}){return projectId?this.sql('SELECT run_id,name FROM artifacts WHERE project_id=? AND run_id IS NOT NULL').all(projectId):this.sql('SELECT run_id,name FROM artifacts WHERE run_id IS NOT NULL').all();}

 conversation(id){return this.sql(`SELECT ${conversationColumns} FROM conversations WHERE id=?`).get(id);}
 conversationsByNativeSessionId(sessionId,{store}={}){return store?this.sql(`SELECT ${conversationColumns} FROM conversations WHERE native_session_id=? AND store=? ORDER BY updated_at DESC`).all(sessionId,store):this.sql(`SELECT ${conversationColumns} FROM conversations WHERE native_session_id=? ORDER BY updated_at DESC`).all(sessionId);}
 conversations({store}={}){return store?this.sql(`SELECT ${conversationColumns} FROM conversations WHERE store=?`).all(store):this.sql(`SELECT ${conversationColumns} FROM conversations`).all();}
 putConversation(conversation){this.put.conversation(conversation);}
 deleteConversation(id){this.sql('DELETE FROM conversations WHERE id=?').run(id);}
 readMark(id){return this.sql('SELECT opened_at FROM read_marks WHERE entity_id=?').get(id);}
 readMarks(ids){
  if(Array.isArray(ids)){if(!ids.length)return new Map();const marks=ids.map(()=>'?').join(',');return new Map(this.db.prepare(`SELECT entity_id,opened_at FROM read_marks WHERE entity_id IN (${marks})`).all(...ids).map(row=>[row.entity_id,row.opened_at||0]));}
  return new Map(this.sql('SELECT entity_id,opened_at FROM read_marks').all().map(row=>[row.entity_id,row.opened_at||0]));
 }
 markRead(ids,at=Date.now()){this.transaction(()=>{const mark=this.sql('INSERT INTO read_marks(entity_id,opened_at) VALUES(?,?) ON CONFLICT(entity_id) DO UPDATE SET opened_at=excluded.opened_at');for(const id of ids)mark.run(id,at);});return at;}
 copyMarks(runIds){
  const map=new Map();
  let rows;
  if(Array.isArray(runIds)){
   if(!runIds.length)return map;
   const marks=runIds.map(()=>'?').join(',');
   rows=this.db.prepare(`SELECT run_id,block_key FROM copy_marks WHERE run_id IN (${marks}) ORDER BY copied_at ASC,block_key ASC`).all(...runIds);
  }else{
   rows=this.sql('SELECT run_id,block_key FROM copy_marks ORDER BY copied_at ASC,block_key ASC').all();
  }
  for(const row of rows){
   if(!map.has(row.run_id))map.set(row.run_id,[]);
   map.get(row.run_id).push(row.block_key);
  }
  return map;
 }
 copyMarkCount(runId){return this.sql('SELECT count(*) AS n FROM copy_marks WHERE run_id=?').get(runId)?.n||0;}
 markCopied(runId,blockKey,at=Date.now()){
  const res=this.sql('INSERT OR IGNORE INTO copy_marks(run_id,block_key,copied_at) VALUES(?,?,?)').run(runId,blockKey,at);
  const copiedKeys=this.sql('SELECT block_key FROM copy_marks WHERE run_id=? ORDER BY copied_at ASC,block_key ASC').all(runId).map(row=>row.block_key);
  return {copiedKeys,inserted:res.changes>0};
 }
}
