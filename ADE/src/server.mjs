import {VERSION as PI_VERSION} from '@earendil-works/pi-coding-agent';
import {AUTO_RETRY_SETTINGS} from './auto-retry.mjs';
import {readVertexLocation} from './vertex-location.mjs';
import http from 'node:http';
import {listenOnSafePort} from './safe-port.mjs';
import crypto from 'node:crypto';
import {createDebugLogger,withDebugContext} from './debug-log.mjs';
import {debugInventory,debugRecords,debugFile,debugBundle} from './debug-api.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {projectsConfig,runtimeDir,appRoot,port as configuredPort,routing} from './config.mjs';
import {loadEnvFile} from './env-file.mjs';
import {Store,atomicJson} from './store.mjs';
import {Library,resolveInside} from './library.mjs';
import {Artifacts} from './artifacts.mjs';
import {FileActions} from './file-actions.mjs';
import {Workers} from './workers.mjs';
import {Team} from './team.mjs';
import {ExternalBridge} from './external-bridge.mjs';
import {Intake} from './intake.mjs';
import {PiSurfaces} from './pi-surfaces.mjs';
import {Sessions,conversationLibrary} from './threads.mjs';
import {attachResumeWorkers,findSessionOccupant,validateResumeFile} from './pi-resume-guard.mjs';
// Windows가 창 전환을 거부하면 창은 뒤에 남고 작업 표시줄 단추만 깜빡인다.
const focusMessage=(surface,name)=>surface.focused===false?name+'을 앞으로 가져오지 못했습니다. 작업 표시줄에서 깜빡이는 창을 누르세요.':name+'을 앞으로 가져왔습니다.';
export const sanitizeSurfaceLabel=text=>[...String(text||'').replace(/[\x00-\x1f";`]/g,' ').replace(/\s+/g,' ').replace(/^[-\s]+/,'').trim()].slice(0,80).join('')||'Pi 이어가기';
// 없앤 경로. 예전 화면이나 도구가 부르면 404가 아니라 410과 안내 문구를 돌려준다.
const REMOVED_ROUTES=[/^\/api\/triad\//,/^\/api\/team\/main$/,/^\/api\/tasks\/[^/]+\/(message|replace|cancel)$/,/^\/api\/workers(\/[^/]+\/(run|cancel|capabilities))?$/,/^\/api\/(broadcast|message|tools)$/];
export async function createApp({projects=projectsConfig,runtime=runtimeDir,port=configuredPort,resolveProjectIntent,surfaceOptions={},fileActionOptions={}}={}){
 const debug=createDebugLogger({runtimeDir:runtime,component:'server'});debug.write('service.starting',{projects,runtime,node:process.version,platform:process.platform,arch:process.arch,version:'0.6.0',cwd:process.cwd()});
 const crash=(error,origin)=>debug.emergency('process.uncaught_exception',{error,origin},{level:'error'}),warning=error=>debug.write('process.warning',{error},{level:'warn'});process.on('uncaughtExceptionMonitor',crash);process.on('warning',warning);
 const store=new Store(runtime,{debug}),library=new Library(projects,store),artifacts=new Artifacts({library,store});await artifacts.initialize();artifacts.restore();const fileActions=new FileActions({library,...fileActionOptions});const fileLaunchHits=[];const workers=new Workers({store,library,artifacts,runtimeDir:runtime});await workers.refresh();const team=new Team({store,workers,library,agyFirst:()=>routing.agyFirst});workers.team=team;const workSessions=new Sessions({store});const sessions=conversationLibrary(runtime,store.db,{onCopyMark:info=>store.event('copy_mark',info)});const externalBridge=new ExternalBridge({workers,store,library,team,resolveConversation:(key,ctx)=>sessions.findPiConversation(key,ctx)});const intake=new Intake({runtime,library,store,externalBridge,...(resolveProjectIntent?{resolve:resolveProjectIntent}:{})});const clients=new Set();const pendingResumes=new Set();let stopService;
 const surfaces=new PiSurfaces({runtime,appRoot,server:()=>`http://127.0.0.1:${server.address().port}`,...surfaceOptions});
 const noteConversation=e=>{const file=e.sessionFile||e.worker?.sessionFile;if(file)sessions.note(file);};store.on('event',noteConversation);
 const publicWorker=w=>({...w,output:(w.output||'').slice(-64000),outputChars:(w.output||'').length,outputTruncated:(w.output||'').length>64000});
 const state=()=>({libraryRoot:library.root,projects:library.list(),workers:store.state.workers.map(publicWorker),artifacts:store.state.artifacts,providers:workers.providers,tasks:store.state.tasks.map(t=>({...t,output:(t.output||'').slice(-16000),outputChars:(t.output||'').length,outputTruncated:(t.output||'').length>16000})),taskHistory:{total:store.db.stats().tasks,retained:store.state.tasks.length,paged:true},seq:store.seq,capabilities:{externalBridge:1,standaloneRuntime:1,terminal:'ready',browser:'available',computer:'available',mcp:'configured via ADE connections'}});
 const monitorWrite=(res,frame)=>{if(res.destroyed)return false;if(res.writableLength>1024*1024){debug.write('monitor.slow_client',{bufferedBytes:res.writableLength},{level:'warn'});res.destroy();clients.delete(res);return false;}res.write(frame);return true;};
 const eventListener=e=>{const send=()=>{const frame='id: '+e.seq+'\ndata: '+JSON.stringify(e)+'\n\n';for(const res of clients)monitorWrite(res,frame);};store.afterCommit?store.afterCommit(send):send();};
 // 맨 앞에 건다. 뒤에 걸면 다른 수신자가 이 이벤트를 받아 낸 새 이벤트의 전송이 먼저 예약되어 화면이 번호(seq)가 뒤바뀐 순서로 받는다.
 store.prependListener('event',eventListener);
 const server=http.createServer((req,res)=>{const httpRequestId=crypto.randomUUID();return withDebugContext({httpRequestId},async()=>{
  const started=performance.now();res.setHeader('x-ade-request-id',httpRequestId);const context={clientRequestId:String(req.headers['x-ade-client-request-id']||'').slice(0,120)};
  // 진단 화면의 조회와 상태 확인은 잘 끝났으면 기록하지 않는다. 기록하면 진단 화면이 자기 조회로 찬다.
  let routine=false;try{routine=req.method==='GET'&&/^\/api\/(debug\/|health$)/.test(new URL(req.url,'http://local').pathname);}catch{}
  // 이벤트 스트림은 클라이언트가 닫아야 끝난다(Pi 콘솔이 프로젝트를 바꾸거나 관제 창을 닫을 때). 그 끊김은 info로 적고 다른 요청의 끊김은 경고·오류로 둔다.
  let eventStream=false;try{eventStream=req.method==='GET'&&/^\/api\/(events|external\/[^/]+\/events)$/.test(new URL(req.url,'http://local').pathname);}catch{}
  const clientClosed=error=>eventStream&&(error?.code==='ECONNRESET'||error?.message==='aborted');
  if(!routine)debug.write('http.begin',{method:req.method,url:req.url,contentLength:req.headers['content-length'],origin:req.headers.origin,userAgent:req.headers['user-agent']},{context});
  let finished=false;res.once('finish',()=>{finished=true;if(!routine||res.statusCode>=400)debug.write('http.end',{method:req.method,url:req.url,status:res.statusCode,durationMs:performance.now()-started},{level:res.statusCode>=400?'warn':'info',context});});res.once('close',()=>{if(!finished)debug.write('http.disconnected',{method:req.method,url:req.url,status:res.statusCode,durationMs:performance.now()-started},{level:eventStream&&res.headersSent&&res.statusCode<400?'info':'warn',context});});req.on('error',error=>debug.write('http.request_error',{error},{level:clientClosed(error)?'info':'error',context}));
  res.on('error',error=>debug.write('http.response_error',{error},{level:'error',context}));
  const origin='http://127.0.0.1:'+server.address().port;
  const json=(code,value)=>{res.writeHead(code,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});if(req.method==='POST'&&!req.url.startsWith('/api/debug/client')||code>=400)debug.write('http.response',{status:code,value},{context});res.end(JSON.stringify(value));};
  if(req.headers.host!=='127.0.0.1:'+server.address().port&&req.headers.host!=='localhost:'+server.address().port)return json(403,{error:'Local host only'});
  if(req.headers.origin&&req.headers.origin!==origin&&req.headers.origin!=='http://localhost:'+server.address().port)return json(403,{error:'This request is from another origin'});
  try{
   const url=new URL(req.url,origin),route=url.pathname;
   let body={};if(req.method==='POST'){if(!req.headers['content-type']?.startsWith('application/json'))return json(415,{error:'JSON required'});const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>8*1024*1024)return json(413,{error:'Request too large'});chunks.push(chunk);}const raw=Buffer.concat(chunks).toString('utf8');try{body=JSON.parse(raw||'{}');}catch(error){debug.write('http.invalid_json',{raw,error},{level:'warn',context});throw error;}if(!route.startsWith('/api/debug/client')){const telemetry=/^\/api\/external\/[a-f0-9]{48}\/event$/.test(route);debug.write('http.body',telemetry?{eventType:body.event?.type,sourceEventId:body.event?.sourceEventId,sourceEventSeq:body.event?.sourceEventSeq,runId:body.event?.runId,eventCount:body.events?.length??1,bytes}: {body},{context});}}
   if(req.method==='GET'&&route==='/api/state')return json(200,state());
   // ADE는 모델에게 지시하거나 멈추게 하지 않는다. 제어 경로는 Pi 콘솔 연결(/api/external/…),
   // 첫 지시 접수(/api/intake), Pi 콘솔 열기(/api/pi/surfaces, /api/pi/resume)뿐이다.
   // 관제 표시용 쓰기 경로는 읽음(/api/threads/:id/read)과 명령 복사 기록(/api/threads/:id/copy)만 허용한다.
   // 구버전 협의 패널의 경로(/api/triad/…)와 브라우저가 쓰던 지시·중지·도구 실행 경로는 없앴다.
   if(REMOVED_ROUTES.some(pattern=>pattern.test(route)))return json(410,{error:'이 기능은 없어졌습니다. 지시와 중지는 Pi 콘솔에서 합니다.'});
   // 지난 세션 목록: 메인 대화마다 거기서 나간 보조 작업이 달린다. 작업은 보관된 것 위에 지금 메모리에 있는 것을 덮어 쓴다.
   if(req.method==='GET'&&route==='/api/sessions')return json(200,await sessions.handle(url,library.list(),store.state.workers,workSessions.list(),{tasks:()=>{const byId=new Map(store.db.taskMetas().map(task=>[task.id,task]));for(const task of store.state.tasks)byId.set(task.id,task);return [...byId.values()];}}));
   // 왼쪽 목록과 오른쪽 보기의 통합 경로. id는 지시 ID, 참여자 ID, 대화 키를 모두 받는다.
   if(req.method==='GET'&&route==='/api/threads')return json(200,sessions.listThreads({projects:library.list(),workers:store.state.workers,project:url.searchParams.get('project')||undefined,status:url.searchParams.get('status')||undefined,q:url.searchParams.get('q')||undefined,cursor:url.searchParams.get('cursor')||undefined,limit:url.searchParams.get('limit')||undefined}));
   const threadRoute=route.match(/^\/api\/threads\/([^/]+)(\/read|\/copy)?$/);
   if(threadRoute){const id=decodeURIComponent(threadRoute[1]);
    if(req.method==='GET'&&!threadRoute[2])return json(200,await sessions.threadDetail(id,{projects:library.list(),workers:store.state.workers,getTask:taskId=>store.task(taskId),seq:()=>store.seq}));
    if(req.method==='POST'&&threadRoute[2]==='/read')return json(200,sessions.markThreadRead(id,{projects:library.list(),workers:store.state.workers}));
    if(req.method==='POST'&&threadRoute[2]==='/copy')return json(200,sessions.markCommandCopied(id,{key:body.key,projects:library.list(),workers:store.state.workers}));
   }
   if(req.method==='GET'&&route==='/api/pi/surfaces')return json(200,{surfaces:await surfaces.list()});
   if(req.method==='GET'&&route==='/api/pi/resume-catalog'){await externalBridge.checkConnections();return json(200,sessions.resumeCatalog({projects:library.list(),workers:store.state.workers}));}
   if(req.method==='POST'&&route==='/api/pi/resume'){
    const layout=body.layout??'tab';
    if(!['tab','right','down'].includes(layout))return json(400,{error:'Layout must be right, down, or tab.'});
    const onMissing=body.onMissing??null;
    if(onMissing!==null&&onMissing!=='fresh')return json(400,{error:'onMissing must be "fresh".'});
    const freshOnMissing=onMissing==='fresh';
    await externalBridge.checkConnections();
    const allProjects=library.list(),allWorkers=store.state.workers;
    let target=null,fallbackReason=null;
    if(body.conversationKey){
     if(typeof body.conversationKey!=='string'||!/^[a-f0-9]{64}$/.test(body.conversationKey))return json(400,{error:'유효하지 않은 대화 키입니다.'});
     target=sessions.findPiConversation(body.conversationKey,{projects:allProjects,workers:allWorkers});
     if(!target){
      if(freshOnMissing&&body.projectId){library.get(body.projectId);fallbackReason='missing';}
      else return json(404,{error:'이어갈 Pi 대화를 찾을 수 없습니다.'});
     }
    }else if(body.threadId){
     target=sessions.resolvePiConversation(String(body.threadId),{projects:allProjects,workers:allWorkers,projectId:body.projectId});
     if(!target){
      if(freshOnMissing&&body.projectId){library.get(body.projectId);fallbackReason='missing';}
      else return json(404,{error:'이 작업에 연결된 Pi 대화를 찾을 수 없습니다.'});
     }
    }else if(body.projectId){
     library.get(body.projectId);
     if(freshOnMissing)fallbackReason='requested_fresh';
     else target=sessions.latestPiConversation(body.projectId,{projects:allProjects,workers:allWorkers});
    }else return json(400,{error:'프로젝트 또는 세션을 선택하세요.'});
    if(body.projectId&&target?.projectId&&body.projectId!==target.projectId){
     if(freshOnMissing){library.get(body.projectId);target=null;fallbackReason='project_mismatch';}
     else return json(400,{error:'선택한 프로젝트와 대화의 프로젝트가 다릅니다.'});
    }
    const projectId=target?.projectId||body.projectId;
    if(!projectId)return json(400,{error:'대화의 프로젝트를 확인할 수 없습니다.'});
    const project=library.get(projectId);
    if(target){
     const guardedProject=attachResumeWorkers([project],allWorkers)[0];
     try{validateResumeFile({runtimeDir:runtime,project:guardedProject,sessionFile:target.file});}
     catch(error){return json(400,{error:error.message});}
     const activeConn=externalBridge.findSessionConnection(target.file);
     const occupant=activeConn?activeConn.worker:findSessionOccupant(guardedProject.resumeWorkers,target.file);
     if(occupant){
      const activeSurfaceId=activeConn?(activeConn.surfaceId||'main'):(occupant.activeSurfaceId||occupant.surfaceId||'main');
      try{
       const focused=await surfaces.focus(activeSurfaceId);
       return json(200,{action:'focused',surface:focused,projectId,conversationKey:target.key,freshSession:false,message:focusMessage(focused,'이미 열려 있는 Pi 콘솔 창')});
      }catch{
       return json(409,{error:'다른 Pi 창에서 사용 중인 대화입니다. 해당 창에서 이어서 진행하세요.'});
      }
     }
    }
    const lockKey=target?'conv:'+target.key:'proj:'+projectId;
    if(pendingResumes.has(lockKey))return json(409,{error:'이미 새 Pi 콘솔을 여는 중입니다.'});
    pendingResumes.add(lockKey);
    try{
     const now=Date.now(),list=await surfaces.list();
     const connectedSurfaces=new Set([...externalBridge.connections.values()].map(c=>c.surfaceId||'main'));
     // 연결 전 시작 중인 표면만 resumeKey/launching 중복 방지 대상으로 본다.
     // 일단 연결이 성립된 뒤에는 externalBridge.findSessionConnection이 실제 점유 세션의 단일 진실 공급원이다.
     const isUnattachedLaunch=s=>s.status==='launching'&&!s.awaitingNewInstruction&&!connectedSurfaces.has(s.id);
     // 이미 이 세션을 열어 연결 준비 중인 살아있는 표면이 있으면 중복 실행 대신 앞으로 가져온다.
     if(target){
      const existingLive=list.find(s=>s.alive&&isUnattachedLaunch(s)&&s.resumeKey===target.key);
      if(existingLive){
       try{
        const focused=await surfaces.focus(existingLive.id);
        return json(200,{action:'focused',surface:focused,projectId,conversationKey:target.key,freshSession:false,message:focusMessage(focused,'이미 열려 있는 Pi 콘솔 창')});
       }catch{
        return json(409,{error:'이 작업을 여는 Pi 콘솔이 시작 중입니다. 잠시 후 다시 시도하세요.'});
       }
      }
     }
     const launching=list.find(s=>{
      if(!isUnattachedLaunch(s))return false;
      const fresh=s.alive||(Number.isFinite(Date.parse(s.createdAt))&&now-Date.parse(s.createdAt)<15000);
      if(!fresh)return false;
      return target?s.resumeKey===target.key:(s.projectId===projectId&&!s.resumeKey);
     });
     if(launching)return json(409,{error:'이 작업을 여는 Pi 콘솔이 이미 시작 중입니다.'});
     // 새 세션 요청 시 같은 프로젝트에 아직 대화가 시작되지 않은 살아있는 새 콘솔이 있으면 중복 생성 대신 앞으로 가져온다.
     if(!target){
      const idleFresh=list.find(s=>{
       if(!s.alive||s.resumeKey||s.freshConsole===false||s.awaitingNewInstruction||s.projectId!==projectId||s.status!=='ready'||!s.workerId)return false;
       const worker=allWorkers.find(w=>w.id===s.workerId);
       if(!worker||worker.projectId!==projectId)return false;
       if(worker.runId||['running','starting','waiting_tool','cancelling'].includes(worker.status))return false;
       const conn=[...externalBridge.connections.values()].find(c=>c.worker.id===worker.id);
       if(!conn)return false;
       const file=worker.sessionFile;
       return !file||!fs.existsSync(file);
      });
      if(idleFresh){
       try{
        const focused=await surfaces.focus(idleFresh.id);
        return json(200,{action:'focused',surface:focused,projectId,conversationKey:null,freshSession:true,message:focusMessage(focused,'이미 열려 있는 새 Pi 콘솔 창')});
       }catch{}
      }
     }
     const id='resume-'+crypto.randomUUID().slice(0,12);
     const label=sanitizeSurfaceLabel(project.name+(target?.title?' · '+target.title:''));
     const surface=await surfaces.create({id,layout,projectId,...(target?{resumeKey:target.key}:{}),label});
     if(surface.status==='error')return json(502,{error:surface.error||'새 Pi 콘솔을 여는 데 실패했습니다.'});
     const launchMessage=target
      ?'새 Pi 콘솔에서 이전 작업을 이어갑니다.'
      :fallbackReason==='missing'||fallbackReason==='project_mismatch'
       ?'연결된 Pi 세션이 없어 해당 프로젝트의 새 Pi 콘솔을 열었습니다.'
       :fallbackReason==='requested_fresh'
        ?'해당 프로젝트의 새 Pi 콘솔을 열었습니다.'
        :'이전 Pi 대화가 없어 새 세션으로 Pi 콘솔을 열었습니다.';
     return json(200,{action:'launched',surface,projectId,conversationKey:target?.key??null,freshSession:!target,message:launchMessage});
    }finally{pendingResumes.delete(lockKey);}
   }
   if(req.method==='POST'&&route==='/api/pi/surfaces'){if(body.projectId)library.get(body.projectId);return json(200,await surfaces.create(body));}
   const surfaceAction=route.match(/^\/api\/pi\/surfaces\/([a-zA-Z0-9_-]{1,64})\/focus$/);
   if(req.method==='POST'&&surfaceAction)return json(200,await surfaces.focus(surfaceAction[1]));
   if(req.method==='POST'&&route==='/api/intake')return json(200,await intake.submit(body));
   const intakeRoute=route.match(/^\/api\/intake\/([a-zA-Z0-9_-]{1,100})(?:\/(claim|delivered))?$/);
   if(intakeRoute){const [,id,action]=intakeRoute;if(req.method==='GET'&&!action)return json(200,intake.get(id));if(req.method==='POST'&&action==='claim')return json(200,intake.claim(id,body));if(req.method==='POST'&&action==='delivered')return json(200,intake.delivered(id,body));}
   if(req.method==='GET'&&route==='/api/tasks')return json(200,store.db.taskPage({projectId:url.searchParams.get('projectId')||undefined,before:url.searchParams.get('before')||undefined,limit:Number(url.searchParams.get('limit')||50),ui:true}));
   if(req.method==='GET'&&route.startsWith('/api/tasks/'))return json(200,team.get(decodeURIComponent(route.slice('/api/tasks/'.length))));
   if(req.method==='GET'&&route==='/api/health')return json(200,{service:'project-ade',version:'0.6.0',piVersion:PI_VERSION,vertexLocation:readVertexLocation({runtimeDir:runtime}),autoRetry:AUTO_RETRY_SETTINGS,geminiRetry:{maxRetries:3,baseDelayMs:[30000,35000],maxAgentDelayMs:[120000,140000]},requestPacing:1,debugLogging:1,externalBridge:1,standaloneRuntime:1,team:true,idleStop:true,instructionFirst:true,readOnly:1,piResumeFresh:1});
   if(req.method==='GET'&&route==='/api/debug/status'){await debug.flush();return json(200,{enabled:true,logger:debug.status(),...await debugInventory(runtime)});}
   if(req.method==='GET'&&route==='/api/debug/records'){await debug.flush();return json(200,await debugRecords(runtime,url.searchParams));}
   if(req.method==='GET'&&route==='/api/debug/file'){const file=debugFile(runtime,url.searchParams.get('path'));res.writeHead(200,{'content-type':'text/plain; charset=utf-8','content-disposition':'attachment; filename="'+path.basename(file)+'"','cache-control':'no-store','x-content-type-options':'nosniff'});fs.createReadStream(file).on('error',error=>{debug.write('debug.download_failed',{error},{level:'error'});res.destroy();}).pipe(res);return;}
   if(req.method==='GET'&&route==='/api/debug/bundle')return await debugBundle(res,{runtimeDir:runtime,snapshot:state(),logger:debug});
   if(req.method==='POST'&&route==='/api/debug/client'){if(typeof body.event!=='string'||body.event.length>160)return json(400,{error:'Invalid browser event'});const {projectId,workerId,runId,taskId,clientSessionId,clientRequestId}=body.context||{};debug.write('browser.'+body.event,body.data||{},{level:['info','warn','error','debug'].includes(body.level)?body.level:'info',context:{projectId,workerId,runId,taskId,clientSessionId,clientRequestId,source:'browser'}});return json(202,{recorded:true});}
   if(req.method==='POST'&&route==='/api/external/connect')return json(200,await externalBridge.connect(body));
   const external=route.match(/^\/api\/external\/([a-f0-9]{48})\/(events|event|request|disconnect)(?:\/([^/]+)\/(cancel))?$/);
   if(external){const [,connectionId,action,requestId]=external;
    if(req.method==='GET'&&action==='events')return externalBridge.stream(connectionId,res,url.searchParams.get('after')||req.headers['last-event-id']||0);
    if(req.method==='POST'&&action==='event')return json(200,externalBridge.ingest(connectionId,body));
    if(req.method==='POST'&&action==='request')return json(200,requestId?externalBridge.cancelRequest(connectionId,requestId):await externalBridge.request(connectionId,body));
    if(req.method==='POST'&&action==='disconnect')return json(200,await externalBridge.disconnect(connectionId,body));
   }
   if(req.method==='GET'&&route==='/api/events'){res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache','connection':'keep-alive'});res.write(': connected\n\n');
    // 다시 이어진 연결은 브라우저가 마지막으로 받은 번호(Last-Event-ID)를 함께 보낸다. 주소의 after는 처음 열 때의 번호라서, 그것만 보면 다시 이어질 때마다 그동안의 이벤트를 모두 다시 보낸다.
    const seqOf=value=>value===null||value===undefined||value===''||!Number.isSafeInteger(Number(value))||Number(value)<0?null:Number(value);
    const points=[seqOf(url.searchParams.get('after')),seqOf(req.headers['last-event-id'])].filter(point=>point!==null),after=points.length?Math.max(...points):store.seq;
    // 지난 이벤트는 느린 창 검사(monitorWrite) 없이 쓴다. 한꺼번에 쓰는 동안에는 빠져나갈 틈이 없어서, 검사하면 1MB를 넘는 순간 멀쩡한 창도 끊긴다. 브라우저가 같은 주소로 다시 붙으므로 끊고 붙기가 끝없이 되풀이된다.
    for(const e of store.history({after}))res.write('id: '+e.seq+'\ndata: '+JSON.stringify(e)+'\n\n');
    if(!res.destroyed)clients.add(res);req.on('close',()=>clients.delete(res));return;}
   if(req.method==='GET'&&route==='/api/history'){
    if(url.searchParams.get('download')==='1'){res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','content-disposition':'attachment; filename="ade-history.jsonl"','cache-control':'no-store'});for(let after=0;!res.destroyed;){const rows=store.db.eventBatch(after);if(!rows.length)break;after=rows.at(-1).seq;if(!res.write(rows.map(row=>row.payload_json+'\n').join('')))await new Promise(resolve=>{res.once('drain',resolve);res.once('close',resolve);});}return res.end();}
    const page=store.historyPage({workerId:url.searchParams.get('workerId'),projectId:url.searchParams.get('projectId'),runId:url.searchParams.get('runId'),after:Number(url.searchParams.get('after')||0),beforeSeq:Number(url.searchParams.get('beforeSeq'))||Infinity,limit:Number(url.searchParams.get('limit'))||2500});
    res.setHeader('x-ade-history-has-more',String(page.hasMore));res.setHeader('x-ade-history-byte-limited',String(page.byteLimited));if(page.nextBeforeSeq!=null)res.setHeader('x-ade-history-before-seq',String(page.nextBeforeSeq));res.setHeader('link','</api/history?download=1>; rel="alternate"; type="application/x-ndjson"');
    return json(200,url.searchParams.has('limit')?page:page.events);
   }
   if(req.method==='GET'&&route==='/api/requests')return json(200,workers.requests(url.searchParams.get('workerId'),{summary:url.searchParams.get('summary')==='1',id:url.searchParams.get('id')??undefined}));
   if(req.method==='GET'&&route==='/api/files'){const pid=url.searchParams.get('projectId');return json(200,fileActions.annotateFileEntries(pid,library.files(pid,url.searchParams.get('path')||'')));}
   if(req.method==='POST'&&route==='/api/projects')return json(201,library.add(body));
   if(req.method==='POST'&&route==='/api/providers/refresh')return json(200,await workers.refresh());
   if(req.method==='POST'&&route==='/api/service/stop'){if((await surfaces.list()).some(s=>s.alive||s.status==='launching'))return json(409,{error:'열려 있거나 시작 중인 Pi 창이 있습니다. 입력과 작업을 보존하려면 먼저 해당 Pi 창을 종료하세요.'});if(intake.busy||store.state.workers.some(w=>['starting','running','cancelling','waiting_tool'].includes(w.status))||workers.launching.size||externalBridge.connections.size||externalBridge.busy||store.state.tasks.some(t=>['queued','starting','running','intervening','cancelling'].includes(t.status)))return json(409,{error:'진행 중인 작업이 있습니다.'});json(200,{stopping:true});setImmediate(()=>void stopService());return;}
   if(req.method==='POST'&&route.startsWith('/api/file/')){
    const fetchSite=req.headers['sec-fetch-site'];
    if(fetchSite&&!['same-origin','none'].includes(fetchSite))return json(403,{error:'다른 출처의 파일 요청은 허용되지 않습니다.'});
    if(route==='/api/file/inspect')return json(200,fileActions.inspect(body));
    if(route==='/api/file/reveal'||route==='/api/file/open-default'){
     if(!req.headers.origin||(req.headers.origin!==origin&&req.headers.origin!=='http://localhost:'+server.address().port))return json(403,{error:'파일 열기 요청에는 동일 출처 Origin 헤더가 필요합니다.'});
     const nowMs=Date.now();
     while(fileLaunchHits.length&&nowMs-fileLaunchHits[0]>60_000)fileLaunchHits.shift();
     const recent1s=fileLaunchHits.filter(t=>nowMs-t<1000).length;
     if(recent1s>=2||fileLaunchHits.length>=10)return json(429,{error:'파일 열기 요청이 너무 빠릅니다. 잠시 후 다시 시도하세요.'});
     fileLaunchHits.push(nowMs);
     return json(200,route==='/api/file/reveal'?fileActions.reveal(body):fileActions.openDefault(body));
    }
    return json(404,{error:'Unknown file action route'});
   }
   if(req.method==='POST'&&route==='/api/artifact/open'){
    let opened=null,openErr=null;
    try{opened='link' in body?artifacts.openLink(body.projectId,body.link,body.from):artifacts.open(body.projectId,body.path);}
    catch(err){openErr=err;}
    if(!opened){
     const info=fileActions.inspect(body);
     return json(422,{error:openErr?.message||info.reason||'이 파일은 프리뷰로 열 수 없습니다.',code:info.code,inspect:info});
    }
    return json(200,opened);
   }
   const a=route.match(/^\/api\/artifacts\/([a-f0-9]{24})$/);if(a&&req.method==='GET'){const {file}=artifacts.get(a[1]);res.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});fs.createReadStream(file).on('error',()=>res.destroy()).pipe(res);return;}
   if(route.startsWith('/api/'))return json(404,{error:'Unknown API route'});
   if(req.method!=='GET')return json(405,{error:'Method not allowed'});
   const publicRoot=path.join(appRoot,'public'),file=resolveInside(publicRoot,route==='/'?'index.html':'.'+route);if(!fs.existsSync(file)||!fs.statSync(file).isFile())return json(404,{error:'Not found'});const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};res.writeHead(200,{'content-type':(types[path.extname(file)]||'text/plain')+'; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'});fs.createReadStream(file).pipe(res);
  }catch(e){debug.write('http.error',{method:req.method,url:req.url,error:e},{level:'error',context});if(!res.headersSent)json(e.status||400,{error:e.message,...(e.code?{code:e.code}:{}),...(e.inspect?{inspect:e.inspect}:{})});else res.end();}
 });});
 server.on('clientError',(error,socket)=>{debug.write('http.client_error',{error},{level:'warn'});socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');});
 await listenOnSafePort(server,port,'127.0.0.1');const heartbeat=setInterval(()=>{for(const res of clients)monitorWrite(res,': heartbeat\n\n');},15000);heartbeat.unref();
 // 위젯·start.cmd·스크립트 중 누가 켰든 Restart-Ade.ps1이 이 기록으로 서버 신원을 확인한다.
 atomicJson(path.join(runtime,'server-process.json'),{pid:process.pid,root:appRoot,startedAt:new Date(performance.timeOrigin).toISOString(),url:'http://127.0.0.1:'+server.address().port});
 debug.write('service.ready',{port:server.address().port,projects:store.state.projects.length,workers:store.state.workers.length});
 const metrics=setInterval(()=>debug.write('service.metrics',{uptimeSeconds:process.uptime(),memory:process.memoryUsage(),cpu:process.cpuUsage(),workers:store.state.workers.map(({id,status,runId})=>({id,status,runId})),launching:workers.launching.size,piConnections:externalBridge.connections.size,monitorClients:clients.size,bridge:externalBridge.stats?.(),logPending:debug.status().pending,logPendingBytes:debug.status().pendingBytes}),30000);metrics.unref();
 const app={server,debug,store,library,workers,team,sessions:workSessions,artifacts,fileActions,externalBridge,intake,url:'http://127.0.0.1:'+server.address().port,async close(){debug.write('service.stopping',{});clearInterval(metrics);await intake.close();workSessions.close();team.close();await externalBridge.close();clearInterval(heartbeat);store.off('event',eventListener);store.off('event',noteConversation);for(const res of clients)res.end();await workers.close();artifacts.close();server.closeAllConnections();await new Promise(r=>server.close(r));store.save();store.close();debug.write('service.stopped',{});await debug.close();process.off('uncaughtExceptionMonitor',crash);process.off('warning',warning);}};stopService=()=>app.close();return app;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const envFile=loadEnvFile();const app=await createApp();app.debug.write('service.env-file',{files:envFile.files,names:envFile.loaded});console.log('ADE_URL='+app.url);let closing=false;const stop=async()=>{if(closing)return;closing=true;await app.close();process.exit(0);};process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
