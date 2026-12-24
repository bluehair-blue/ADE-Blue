import crypto from 'node:crypto';
import {longOperationFetch} from './long-operation-http.mjs';
import {runtimeDir as defaultRuntimeDir} from './config.mjs';
import {createDebugLogger} from './debug-log.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {redact} from './prompt.mjs';

// 워커 폴더에서 전송이 끝난 저널(체크포인트의 남은 이벤트 0, 저널 크기가 체크포인트와 같음)과 그 체크포인트를 지운다.
// 덜 보낸 저널은 사람이 볼 기록으로 둔다. 다시 보내는 코드는 없다(새 연결은 새 저널에서 시작한다).
export function sentJournals(directory,{except}={}){
 const found=[];let names;try{names=fs.readdirSync(directory);}catch{return found;}
 for(const name of names){
  if(!/^telemetry-[^.]+\.json$/.test(name)||name===except)continue;
  try{
   const checkpoint=path.join(directory,name),saved=JSON.parse(fs.readFileSync(checkpoint,'utf8'));
   if(saved.format!=='ade-telemetry-journal-v1'||saved.pendingEvents!==0||saved.readOffset!==saved.writeOffset)continue;
   const journal=path.join(directory,path.basename(String(saved.journal)));
   const size=fs.statSync(journal,{throwIfNoEntry:false})?.size??0;
   // 체크포인트는 100ms 늦을 수 있다. 저널이 더 길면 보내지 않은 줄이 있을 수 있어 둔다.
   if(size!==saved.writeOffset)continue;
   found.push({checkpoint,journal,bytes:size});
  }catch{}
 }
 return found;
}
// 지우기 바로 전에 크기를 다시 본다. 그사이 줄이 붙었으면 둔다.
export function removeSentJournals(directory,options){const removed=[];for(const item of sentJournals(directory,options)){if((fs.statSync(item.journal,{throwIfNoEntry:false})?.size??0)!==item.bytes)continue;fs.rmSync(item.journal,{force:true});fs.rmSync(item.checkpoint,{force:true});removed.push(item);}return removed;}

// thinkingLevel을 받지 않으면 보내지 않는다. 값을 채워 보내면 서버가 설정의 defaults.main.thinkingLevel 대신 그 값을 쓴다.
export async function connectPiMonitor({server,projectId,surfaceId,resumeKey,provider,model,thinkingLevel,runtimeDir,fetchImpl=longOperationFetch,onCommand=()=>{},onStatus=()=>{}}){
 // 이 연결을 스스로 닫은(close) 뒤에 끊긴 요청과 스트림은 오류가 아니다. closed는 연결을 맺은 뒤에 선언되므로 따로 둔다.
 let closing=false;const selfClosed=error=>closing&&[error?.name,error?.cause?.name].includes('AbortError');
 let debug=createDebugLogger({runtimeDir:runtimeDir||defaultRuntimeDir,component:'pi-monitor',context:{projectId}});
 let lastStatus;
 let receivingCommands = false;
 const status = details => {
  if (closed) return;
  const value = {...details, connected: receivingCommands && online && !reconnectRequired,
   receivingCommands, sendingEvents: online, reconnectRequired};
  lastStatus = value;
  debug.write('connection.status', value);
  onStatus(value);
 };
 const base=new URL(server);if(!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('Pi monitor must use a local ADE server.');
 async function json(route,body,signal){const started=Date.now();debug.write('http.start',{route,requestId:body?.id,eventId:body?.event?.sourceEventId,eventType:body?.event?.type});let response;try{response=await fetchImpl(new URL(route,base),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal});}catch(error){debug.write('http.error',{route,error,elapsedMs:Date.now()-started},{level:selfClosed(error)?'info':'error'});throw error;}debug.write('http.response',{route,status:response.status,elapsedMs:Date.now()-started});let value;try{value=await response.json();}catch(cause){const error=Object.assign(Error('ADE response incomplete; request outcome may be unknown. Do not redispatch automatically.',{cause}),{code:'RESPONSE_INCOMPLETE',status:response.ok?undefined:response.status});debug.write('http.incomplete',{route,error},{level:'error'});throw error;}if(!response.ok)throw Object.assign(Error(value.error||`ADE ${response.status}`),{status:response.status});return value;}
 let connection;try{connection=await json('/api/external/connect',{projectId,surfaceId,...(resumeKey?{resumeKey}:{}),provider,model,thinkingLevel,pid:process.pid});}catch(error){debug.write('connection.failed',{error},{level:'error'});await debug.close();throw error;}if(connection.requiresProject){debug.write('project.selection_required');await debug.close();return connection;}const resolvedRuntime=runtimeDir||connection.runtimeDir;if(resolvedRuntime){await debug.close();debug=createDebugLogger({runtimeDir:resolvedRuntime,component:'pi-monitor',context:{projectId:connection.project?.id||projectId,workerId:connection.workerId,connectionId:connection.connectionId}});}debug.write('connection.attached',{workerId:connection.workerId});const prefix=`/api/external/${connection.connectionId}`;
 const controller=new AbortController(),progress=new Map();let closed=false,eventChain=Promise.resolve(),flushing=false,forceCheckpointAfterFlush=false,cursor,retryTimer,online=true,reconnectRequired=false;
 const spool=path.join(resolvedRuntime||defaultRuntimeDir,'pi',connection.workerId,'telemetry-'+connection.connectionId+'.json'),journal=spool.replace(/\.json$/,'.jsonl');
 fs.mkdirSync(path.dirname(spool),{recursive:true});try{const removed=removeSentJournals(path.dirname(spool),{except:path.basename(spool)});if(removed.length)debug.write('spool.cleaned',{removed:removed.length,bytes:removed.reduce((sum,item)=>sum+item.bytes,0)});}catch(error){debug.write('spool.clean_error',{error},{level:'warn'});}let readOffset=0,writeOffset=0,pendingEvents=0,sourceEventSeq=0;
 // The journal is appended immediately. Checkpoints may lag 100 ms; recovery
 // must scan complete JSONL records through EOF, never automatically replay a new lease.
 let checkpointTimer,checkpointDirty=false,lastCheckpoint=Date.now();
 const persist=()=>{clearTimeout(checkpointTimer);checkpointTimer=undefined;if(!checkpointDirty)return;try{const temp=spool+'.tmp';fs.writeFileSync(temp,JSON.stringify({format:'ade-telemetry-journal-v1',journal:path.basename(journal),readOffset,writeOffset,pendingEvents}));fs.renameSync(temp,spool);checkpointDirty=false;lastCheckpoint=Date.now();}catch(error){debug.write('spool.checkpoint_error',{error,journal},{level:'error'});try{status({checkpointError:true,error:error.message,pendingEvents});}catch(observerError){debug.write('spool.status_error',{error:observerError},{level:'error'});}}};
 const scheduleCheckpoint=()=>{checkpointDirty=true;if(Date.now()-lastCheckpoint>=100){persist();return;}if(!checkpointTimer){checkpointTimer=setTimeout(persist,Math.max(1,100-(Date.now()-lastCheckpoint)));checkpointTimer.unref();}};
 const append=event=>{const line=Buffer.from(JSON.stringify(event)+'\n');fs.appendFileSync(journal,line);writeOffset+=line.length;pendingEvents++;scheduleCheckpoint();};
 const head=()=>{const fd=fs.openSync(journal,'r'),chunks=[];let position=readOffset;try{while(position<writeOffset){const buffer=Buffer.allocUnsafe(Math.min(65536,writeOffset-position));const size=fs.readSync(fd,buffer,0,buffer.length,position);if(!size)throw Error('Telemetry journal ended before its checkpoint');const end=buffer.subarray(0,size).indexOf(10);if(end>=0){chunks.push(buffer.subarray(0,end));return {event:JSON.parse(Buffer.concat(chunks).toString('utf8')),end:position+end+1};}chunks.push(buffer.subarray(0,size));position+=size;}throw Error('Telemetry journal has an incomplete record');}finally{fs.closeSync(fd);}};
 const acknowledge=end=>{readOffset=end;pendingEvents--;scheduleCheckpoint();};
 function lostConnection(error){debug.write('connection.expired',{error,pendingEvents:pendingEvents},{level:'error'});if(reconnectRequired)return;reconnectRequired=true;online=false;clearTimeout(retryTimer);retryTimer=undefined;controller.abort();status({error:error.message,pendingEvents});}
 function flush({forceCheckpoint=true}={}){if(forceCheckpoint)forceCheckpointAfterFlush=true;if(flushing)return eventChain;flushing=true;eventChain=(async()=>{while(pendingEvents&&!reconnectRequired){let item;try{item=head();await json(prefix+'/event',{event:item.event},AbortSignal.timeout(5000));acknowledge(item.end);
     if (!online) {
      online = true;
      status({pendingEvents});
     }
    }catch(error){if(error.status===404){lostConnection(error);break;}if(item&&[400,409].includes(error.status)){debug.write('telemetry.quarantine',{status:error.status,error,eventId:item.event.sourceEventId},{level:'error'});const rejected=redact({at:new Date().toISOString(),status:error.status,error:error.message,event:item.event});fs.appendFileSync(spool.replace(/\.json$/,'.rejected.jsonl'),JSON.stringify(rejected)+'\n');acknowledge(item.end);online=true;status({rejectedEvent:true,status:error.status,error:error.message,pendingEvents});continue;}online=false;status({error:error.message,pendingEvents});if(!closed&&!retryTimer){debug.write('telemetry.retry_scheduled',{delayMs:1500,pendingEvents});retryTimer=setTimeout(()=>{debug.write('telemetry.retry');retryTimer=undefined;void flush();},1500);retryTimer.unref();}break;}}})().finally(()=>{flushing=false;if(forceCheckpointAfterFlush||!online||reconnectRequired)persist();else if(checkpointDirty)scheduleCheckpoint();forceCheckpointAfterFlush=false;});return eventChain;}
 async function stream(){while(!closed&&!reconnectRequired){try{debug.write('sse.connect',{cursor});const response=await fetchImpl(new URL(prefix+'/events',base),{signal:controller.signal,headers:cursor?{'Last-Event-ID':cursor}:{}});if(!response.ok)throw Object.assign(Error(`Monitor stream ${response.status}`),{status:response.status});receivingCommands=true;status({});let buffer='';const decoder=new TextDecoder();for await(const chunk of response.body){buffer+=decoder.decode(chunk,{stream:true});let match;while((match=/\r?\n\r?\n/.exec(buffer))){const frame=buffer.slice(0,match.index);buffer=buffer.slice(match.index+match[0].length);const lines=frame.split(/\r?\n/),eventId=lines.find(l=>l.startsWith('id:'))?.slice(3).trim();const text=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!text)continue;if(eventId&&eventId===cursor)continue;if(eventId)cursor=eventId;const message=JSON.parse(text);debug.write('sse.command',message,{context:{requestId:message.id,runId:message.runId}});if(message.type==='team_progress')progress.get(message.id)?.(message.result);else void Promise.resolve().then(()=>onCommand(message)).catch(error=>status({error:error.message}));}}
   if (!closed && !reconnectRequired) {
    receivingCommands = false;
    status({});
   }
  }catch(error){receivingCommands=false;if(selfClosed(error))debug.write('sse.closed',{cursor});else debug.write('sse.error',{error,cursor},{level:'error'});if(closed||reconnectRequired)break;if(error.status===404){lostConnection(error);break;}status({error:error.message});}if(!closed&&!reconnectRequired)await new Promise(resolve=>{const done=()=>{clearTimeout(timer);controller.signal.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,1500);controller.signal.addEventListener('abort',done,{once:true});});}}
 const streamPromise=stream();
 return {...connection,
  get connectionStatus(){return lastStatus;},
  openSplit(spec){return json('/api/pi/surfaces',{...spec,callerSurfaceId:surfaceId||'main'});},
  event(event){if(closed){debug.write('telemetry.after_close',{type:event.type});return Promise.resolve();}debug.write('telemetry.enqueue',{type:event.type,runId:event.runId,pendingEvents:pendingEvents+1});append(redact({...event,sourceEventId:crypto.randomUUID(),sourceEventSeq:++sourceEventSeq}));const terminal=['run_finished','run_failed','cancelled'].includes(event.type);if(terminal&&!online)persist();return online?flush({forceCheckpoint:terminal}):Promise.resolve();},
  async request(name,args,{id=crypto.randomUUID(),signal,onUpdate}={}){debug.write('request.start',{name,args},{context:{requestId:id}});if(reconnectRequired)throw Object.assign(Error('ADE 연결이 만료되었습니다. Pi를 다시 여세요.'),{status:404});if(signal?.aborted)throw Object.assign(Error('Cancelled'),{name:'AbortError'});progress.set(id,onUpdate);const cancel=()=>{debug.write('request.cancel',{name},{context:{requestId:id}});if(!reconnectRequired)void json(prefix+`/request/${id}/cancel`,{},AbortSignal.timeout(5000)).catch(error=>{debug.write('request.cancel_unconfirmed',{error,name},{level:'error',context:{requestId:id}});status({cancelUnconfirmed:true,requestId:id,error:error.message});});};signal?.addEventListener('abort',cancel,{once:true});try{const requestSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal;const result=await json(prefix+'/request',{id,name,args},requestSignal);debug.write('request.result',{name,result},{context:{requestId:id}});return result;}catch(error){debug.write('request.error',{error,name},{level:selfClosed(error)?'info':'error',context:{requestId:id}});if(error.status===404)lostConnection(error);throw error;}finally{progress.delete(id);signal?.removeEventListener('abort',cancel);}},
  async close(){if(closed)return;closed=true;closing=true;debug.write('connection.close',{pendingEvents:pendingEvents});clearTimeout(retryTimer);controller.abort();await streamPromise;await eventChain;persist();
   // 다 보냈으면 저널과 체크포인트를 지운다. 남은 이벤트가 있으면 사람이 볼 기록으로 둔다.
   if(pendingEvents===0)try{fs.rmSync(journal,{force:true});fs.rmSync(spool,{force:true});debug.write('spool.removed',{journal:path.basename(journal)});}catch(error){debug.write('spool.remove_error',{error},{level:'warn'});}await json(prefix+'/disconnect',{},AbortSignal.timeout(5000)).catch(()=>{});await debug.close();},
  flush,
  retention(){return {pendingEvents,pendingBytes:writeOffset-readOffset,inMemoryEvents:0,spool,journal,flushing};},
 };
}
