import {longOperationFetch} from './long-operation-http.mjs';
import path from 'node:path';
import {runtimeDir as defaultRuntimeDir,port} from './config.mjs';
import {loadEnvFile} from './env-file.mjs';
import {createDebugLogger} from './debug-log.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {connectPiMonitor} from './pi-monitor-client.mjs';
import {watchTerminalClose} from './pi-console-channel.mjs';
import {createPiHost} from './pi-host.mjs';
import {AdePiTerminal,piWindowTitlePrefix} from './pi-terminal.mjs';
import {validateResumeSession,loadResumeProjects} from './pi-resume-guard.mjs';
import {createPiRuntimeSwitch} from './pi-runtime-switch.mjs';
import {createProjectRouter,createPendingRouteStore} from './pi-project-router.mjs';
import {PiResumeSelector} from './pi-resume-selector.mjs';
import {summarizeSessionFile,loadLocalProjectSessions} from './pi-resume-preview.mjs';
export function parsePiArgs(args){const options={server:process.env.ADE_SERVER_URL||'http://127.0.0.1:'+port};for(let i=0;i<args.length;i++){const key={'--server':'server','--project':'projectId','--resume-key':'resumeKey','--provider':'provider','--model':'model','--thinking':'thinkingLevel','--runtime':'runtimeDir','--surface-state':'surfaceState','--surface-id':'surfaceId'}[args[i]];if(!key||!args[i+1])throw Error(`Unknown or incomplete Pi option: ${args[i]}`);options[key]=args[++i];}if(options.surfaceId!==undefined&&!/^[a-zA-Z0-9_-]{1,64}$/.test(options.surfaceId))throw Error('Invalid surface id');if(options.resumeKey!==undefined&&!/^[a-f0-9]{64}$/.test(options.resumeKey))throw Error('Invalid resume key');return options;}
export function piMonitorUrl(server,projectId,{surfaceId,follow=false,session,tab}={}){const base=server.replace(/\/$/,'')+'/monitor.html?';const params=new URLSearchParams();if(surfaceId){params.set('surface',surfaceId);params.set('follow','pi');if(projectId)params.set('project',projectId);}else{if(projectId)params.set('project',projectId);if(follow)params.set('follow','pi');}if(session)params.set('session',session);if(tab)params.set('tab',tab);return base+params.toString();}
export function openLocalUrl(url,{spawnProcess=spawn,platform=process.platform}={}){
 const parsed=new URL(url);
 if(parsed.protocol!=='http:'||!['127.0.0.1','localhost'].includes(parsed.hostname))throw Error('로컬 ADE 주소만 열 수 있습니다.');
 // Windows에서 cmd /c start는 URL의 '&'를 명령 구분자로 자르므로 ShellExecute(rundll32)로 안전하게 연다.
 if(platform==='win32'){const child=spawnProcess('rundll32.exe',['url.dll,FileProtocolHandler',parsed.href],{detached:true,windowsHide:true,stdio:'ignore'});child.unref?.();return;}
 const cmd=platform==='darwin'?'open':'xdg-open';
 const child=spawnProcess(cmd,[parsed.href],{detached:true,stdio:'ignore'});child.unref?.();
}
export function updateSurfaceState(file,changes){if(!file)return;let previous={};try{previous=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}fs.mkdirSync(path.dirname(path.resolve(file)),{recursive:true});const temp=file+'.'+crypto.randomUUID()+'.tmp';fs.writeFileSync(temp,JSON.stringify({...previous,...changes},null,2));fs.renameSync(temp,file);}
export function saveIntakeDraft(runtimeDir,draft){if(!/^[a-zA-Z0-9_-]{1,100}$/.test(draft.id))throw Error('Invalid intake draft ID');const file=path.join(runtimeDir,'intake-drafts',draft.id+'.json');updateSurfaceState(file,{...draft,updatedAt:new Date().toISOString()});return file;}
// 프로젝트를 지정하지 않고 연 Pi가 처음 붙을 곳: 같은 창(없으면 아무 창)의 메인이 마지막으로 움직인 프로젝트.
// 첫 지시가 프로젝트를 다시 정하므로 여기서 고른 곳은 편집기를 바로 띄우기 위한 자리다.
export function lastUsedProject({projects=[],workers=[]}={},surfaceId){
 const mains=workers.filter(worker=>worker.role==='main'&&projects.some(project=>project.id===worker.projectId));
 const latest=list=>[...list].sort((a,b)=>String(b.updatedAt||b.createdAt||'').localeCompare(String(a.updatedAt||a.createdAt||'')))[0];
 const worker=latest(mains.filter(item=>(item.surfaceId||undefined)===surfaceId))||latest(mains);
 const project=projects.find(item=>item.id===worker?.projectId)||projects[0];
 if(!project)throw Error('등록된 프로젝트가 없습니다. ADE 관제 화면에서 프로젝트를 추가한 뒤 다시 여세요.');
 return project;
}
// 지시 한 건이 갈 프로젝트를 서버에 물어 정한다. 서버의 되묻는 질문과 다시 시도 여부는 ask로 받는다.
export async function routePiInstruction({request,ask,write=()=>{},onStatus=()=>{},onDraft=()=>{},instruction,confirmQuit=async()=>true,surfaceId,id=crypto.randomUUID()}){
 if(typeof instruction!=='string'||!instruction.trim())throw Error('지시가 입력되지 않았습니다.');
 let body={id,instruction,...(surfaceId?{surfaceId}:{})},record;const answers=[];
 while(true){
  if(body.answer!==undefined&&!answers.some(answer=>answer.revision===body.revision))answers.push({text:body.answer,revision:body.revision});
  await onDraft({id,instruction,surfaceId,answers,status:'routing'});onStatus('routing',{intakeId:id});
  try{record=await request('/api/intake',body);}catch(error){write('분류 응답을 확인하지 못했습니다: '+error.message);try{record=await request('/api/intake/'+encodeURIComponent(id));}catch{record=null;}}
  while(record?.status==='routing'){onStatus('routing',{intakeId:id});const choice=await ask('프로젝트를 확인하고 있습니다. Enter로 상태 확인, /quit으로 종료: ');if(choice==='/quit'&&await confirmQuit())throw Error('지시는 ADE에 보존됩니다. 접수 ID: '+id);try{record=await request('/api/intake/'+encodeURIComponent(id));}catch(error){write('상태를 확인하지 못했습니다: '+error.message);record=null;}}
  await onDraft({id,instruction,surfaceId,answers,status:record?.status||'unconfirmed',...(record?.project?{project:record.project}:{}),...(record?.error?{error:record.error}:{})});
  if(record?.status==='routed')return record;
  if(['claimed','delivered'].includes(record?.status))throw Error('이미 전달을 시작한 지시입니다. 자동으로 다시 보내지 않습니다. 접수 ID: '+id);
  if(record?.status==='clarification'){
   onStatus('needs_clarification',{intakeId:id});write(record.question||'작업 대상을 조금 더 알려주세요.');if(record.choices?.length)write(record.choices.map(choice=>typeof choice==='string'?choice:choice.label||choice.name||JSON.stringify(choice)).join('\n'));
   const answer=await ask('› ');if(!answer.trim())throw Error('추가 설명은 아직 전송되지 않았습니다. 접수 ID: '+id);body={id,instruction,...(surfaceId?{surfaceId}:{}),answer,revision:record.revision};continue;
  }
  onStatus('awaiting_instruction',{intakeId:id,error:record?.error||'분류 응답 확인 필요'});write(record?.error||'지시 원문은 유지됩니다.');
  if((await ask('같은 지시로 분류를 다시 시도하려면 r, 종료하려면 Enter: ')).toLowerCase()!=='r')throw Error('지시 접수 ID: '+id+' · 작업 실행은 시작하지 않았습니다.');
  body=['failed','interrupted'].includes(record?.status)?{id,instruction,...(surfaceId?{surfaceId}:{}),retry:true}:body;
 }
}
export function intakePrompt(record){const answers=(record.answers||[]).map(answer=>answer.text).filter(text=>typeof text==='string'&&text.length);return record.instruction+(answers.length?'\n\n[사용자 추가 설명]\n'+answers.join('\n\n'):'');}
export async function claimPiInstruction({record,monitor,request}){
 const route='/api/intake/'+encodeURIComponent(record.id);try{return await request(route+'/claim',{workerId:monitor.workerId,connectionId:monitor.connectionId,...(monitor.surfaceId?{surfaceId:monitor.surfaceId}:{})});}catch(error){let known;try{known=await request(route);}catch{}throw Error('첫 지시 전달 권한을 확인하지 못했습니다. 다시 전송하지 않았습니다. 접수 ID: '+record.id+' · 상태: '+(known?.status||'확인 불가')+' · '+error.message);}
}
export async function launchPi(options,{connectMonitor=connectPiMonitor,hostFactory=createPiHost,isTTY=()=>process.stdin.isTTY&&process.stdout.isTTY}={}){
 const debugContext={projectId:options.projectId},debug=createDebugLogger({runtimeDir:options.runtimeDir||(options.surfaceState?path.dirname(path.resolve(options.surfaceState)):defaultRuntimeDir),component:'pi-cli',context:debugContext});debug.write('launch.start',options);const fatal=(error,origin)=>debug.emergency('process.fatal',{error,origin},{level:'error'});process.on('uncaughtExceptionMonitor',fatal);let host,monitor,mode;
 const getCloseReason=opts=>host?.closeReason?.(opts) || (!mode?'Pi가 지시를 준비하는 중입니다.':'');
 const stopWatching=watchTerminalClose({reason:()=>getCloseReason(),quit:async()=>{if(mode)return mode.shutdown({confirmed:true});await host?.close();await monitor?.close?.();process.exit(0);}});
 // 프로젝트를 지정하지 않고 연 창은 첫 지시가 프로젝트를 정할 때까지 준비 상태 파일에 프로젝트를 적지 않는다. 적어 두면 같은 프로젝트를 지정해 다시 열 때 Start-PiSurface.ps1이 첫 지시 대기를 넘겨받아 이전 대화를 잇지 않는다.
 let assigned=!!options.projectId;
 // 연결이 성립된 뒤에는 스테일 resumeKey가 상태 파일에 남지 않도록 비우고, 이어가기로 시작한 표면은 새 콘솔 재사용(idleFresh)에서 제외한다.
 const surface=(status,changes={})=>{debug.write('surface.status',{status,...changes});updateSurfaceState(options.surfaceState,{surfaceId:options.surfaceId,hostPid:process.pid,windowTitlePrefix:piWindowTitlePrefix(process.pid),status,...(status!=='launching'?{resumeKey:null}:{}),...(options.resumeKey?{freshConsole:false}:{}),...changes,...(assigned?{}:{projectId:null})});};
 const base=new URL(options.server);
 const request=async(route,body,signal)=>{const response=await longOperationFetch(new URL(route,base),body===undefined?{signal}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,...(route==='/api/intake'?{surfaceId:options.surfaceId,provider:body.provider??options.provider,model:body.model??options.model,thinkingLevel:body.thinkingLevel??options.thinkingLevel}:{})})});const result=await response.json();if(!response.ok)throw Object.assign(Error(result.error?.message||result.error||'ADE '+response.status),{status:response.status});return result;};
 try{
  if(!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('Pi monitor must use a local ADE server.');
  if(!isTTY())throw Error('실제 터미널에서 Pi를 실행하세요. 표준 입출력을 파이프로 연결하지 마세요.');
  // resumeKey는 첫 연결에만 쓰고 이후 프로젝트 전환 connect()에 남기지 않는다.
  const {resumeKey,...connectBase}=options;
  // 프로젝트를 지정하지 않았으면 마지막에 쓴 프로젝트에 붙어 편집기를 바로 띄우고, 첫 지시로 프로젝트를 정한다(/new 다음의 첫 지시와 같은 길).
  const unassigned=!connectBase.projectId&&!resumeKey;
  if(unassigned)debugContext.projectId=connectBase.projectId=lastUsedProject(await request('/api/state'),connectBase.surfaceId).id;
  let projectRouter;const transitionCommands=[];
  const drainTransitionCommands=()=>{setImmediate(()=>{for(const queued of transitionCommands.splice(0))if(queued.monitor===monitor)void host.command(queued.message).catch(error=>host.notify(error.message,'error'));});};
  const connect=async selection=>{let connection;const early=[];const deliver=message=>{if(!connection){early.push(message);return;}if(connection===monitor&&host&&!projectRouter?.busy)void host.command(message).catch(error=>host.notify(error.message,'error'));else transitionCommands.push({monitor:connection,message});};connection=await connectMonitor({...connectBase,...selection,onCommand:deliver,onStatus:status=>{if(connection===monitor)host?.setMonitorStatus(status);}});for(const message of early)deliver(message);return connection;};
  monitor=await connect(resumeKey?{resumeKey}:{});if(monitor.requiresProject)throw Error('지정한 프로젝트에 연결하지 못했습니다.');
  if(resumeKey)assigned=true;
  process.stdout.write(`\x1b]0;ADE Pi · ${monitor.project.name.replace(/[\x00-\x1f\x7f]/g,'')}\x07`);
  const runtimeDir=options.runtimeDir||monitor.runtimeDir||defaultRuntimeDir;
  // Pi의 /resume이 고른 대화가 이 프로젝트의 것이고 다른 Pi 창이 쓰고 있지 않은지 서버에서 원자적으로 먼저 예약한다.
  // 서버가 응답하지 않을 때만(네트워크/타임아웃) 이 창이 쓰던 로컬 대화만 연다(서버의 400/409 거절은 그대로 전달).
  const resumeCheck=target=>async sessionFile=>{
   if(typeof target.request==='function'){
    try{
     await target.request('reserve_session',{sessionFile},{signal:AbortSignal.timeout(5000)});
     return;
    }catch(error){
     if(error?.status&&error.status>=400&&error.status<500)throw error;
    }
   }
   let projects;try{projects=await loadResumeProjects(route=>request(route,undefined,AbortSignal.timeout(5000)));}catch{}
   const current=projects?projects.find(project=>project.id===target.project.id):{resumeWorkers:[{id:target.workerId}]};
   if(!current)throw Error('이 프로젝트가 더 이상 등록되어 있지 않습니다.');
   validateResumeSession({runtimeDir,project:{...current,path:target.project.path},sessionFile,ownWorkerId:target.workerId});
  };
  const routingOptions={onNewInstruction:e=>projectRouter.route(e).finally(drainTransitionCommands),isRouting:()=>!!projectRouter?.busy,onRoutingArmed:armed=>{if(!projectRouter?.busy){if(!armed&&monitor?.project?.id)assigned=true;surface('ready',{...(monitor?.project?.id?{projectId:monitor.project.id,workerId:monitor.workerId}:{}),awaitingNewInstruction:armed});}}};
  let awaitingInstruction=unassigned;if(!unassigned&&!resumeKey)try{awaitingInstruction=JSON.parse(fs.readFileSync(options.surfaceState,'utf8')).awaitingNewInstruction===true;}catch{}
  host=await hostFactory({monitor,runtimeDir,...routingOptions,validateResume:resumeCheck(monitor),awaitingInstruction,freshSession:awaitingInstruction,requireSessionFile:Boolean(resumeKey)});
  const facade=createPiRuntimeSwitch(host.runtime),terminal=new AdePiTerminal({projectName:monitor.project.name});
  projectRouter=createProjectRouter({getCurrent:()=>({host,monitor}),setCurrent:next=>{host=next.host;monitor=next.monitor;assigned=true;debugContext.projectId=monitor.project.id;},facade,request,routeInstruction:routePiInstruction,claimInstruction:claimPiInstruction,intakePrompt,saveDraft:draft=>saveIntakeDraft(runtimeDir,draft),terminal,attemptStore:createPendingRouteStore(runtimeDir,options.surfaceId),
   surface:(status,changes)=>surface(status,{...changes,...(changes.projectId?{monitorUrl:options.surfaceId?piMonitorUrl(options.server,changes.projectId,{surfaceId:options.surfaceId}):options.server.replace(/\/$/,'')+'/monitor.html?follow=pi&project='+encodeURIComponent(changes.projectId)}:{})}),
   connect,
   createHost:args=>hostFactory({...args,runtimeDir,...routingOptions,validateResume:resumeCheck(args.monitor)})});
  const openResumeSelector=activeMode=>{
   const busyReason=getCloseReason();
   if(busyReason){activeMode.showWarning?.(`${busyReason} 작업이 끝난 뒤 /resume을 사용하세요.`);return;}
   activeMode.showSelector(done=>{
    const selector=new PiResumeSelector({
     loadCatalog:async()=>{
      try{return await request('/api/pi/resume-catalog',undefined,AbortSignal.timeout(15000));}
      catch(error){
       if(error?.status>=400)throw error;
       return loadLocalProjectSessions({runtimeDir,project:monitor.project,workerId:monitor.workerId});
      }
     },
     loadPreview:async file=>summarizeSessionFile(file),
     currentProjectId:monitor.project.id,
     currentSessionFile:host.runtime.session.sessionManager.getSessionFile?.(),
     onOpenInAde:({project,session})=>{openLocalUrl(piMonitorUrl(options.server,project.id,{session:session.key,tab:'conversation'}));},
     onCancel:reason=>{done();if(reason)activeMode.showStatus?.(reason);activeMode.ui?.requestRender?.();},
     onSelect:({project,session})=>{
      done();
      activeMode.ui?.requestRender?.();
      void (async()=>{
       const nowBusy=getCloseReason();
       if(nowBusy){activeMode.showWarning?.(`${nowBusy} 작업이 끝난 뒤 /resume을 사용하세요.`);return;}
       try{
        if(project.id===monitor.project.id){
         await activeMode.handleResumeSession(session.file);
        }else{
         // resumeSession 내부에서 projectRouter.busy를 스스로 켜므로, 진행 중 재검사는 routing을 제외한 실제 작업만 본다.
         await projectRouter.resumeSession({project,session,isBusy:()=>Boolean(getCloseReason({includeRouting:false})),onAfterSwitch:drainTransitionCommands});
        }
       }catch(error){
        activeMode.showError?.('세션을 열 수 없습니다: '+(error?.message||error));
       }finally{
        drainTransitionCommands();
       }
      })();
     },
     requestRender:()=>activeMode.ui?.requestRender?.(),
    });
    return {component:selector,focus:selector};
   });
  };
  surface('ready',{provider:monitor.worker.provider,model:host.runtime.session.model?.id,thinkingLevel:host.runtime.session.thinkingLevel,projectId:monitor.project.id,monitorUrl:piMonitorUrl(options.server,monitor.project.id,{surfaceId:options.surfaceId,follow:unassigned}),workerId:monitor.workerId,awaitingNewInstruction:awaitingInstruction});for(const queued of transitionCommands.splice(0))if(queued.monitor===monitor)void host.command(queued.message).catch(error=>host.notify(error.message,'error'));await host.run({runtime:facade,terminal,getCloseReason:()=>getCloseReason(),openResumeSelector,onMode:value=>{mode=value;}});
 }catch(error){debug.write('launch.error',{error},{level:'error'});surface('error',{error:error.message});throw error;}finally{stopWatching();await host?.close();await monitor?.close?.();debug.write('launch.closed');process.removeListener('uncaughtExceptionMonitor',fatal);await debug.close();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){loadEnvFile();let options;try{options=parsePiArgs(process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}if(options)launchPi(options).catch(error=>{console.error(error.message);process.exitCode=1;});}
