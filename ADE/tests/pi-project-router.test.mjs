import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai';
import {createApp} from '../src/server.mjs';
import {connectPiMonitor} from '../src/pi-monitor-client.mjs';
import {createPiHost} from '../src/pi-host.mjs';
import {createPiRuntimeSwitch} from '../src/pi-runtime-switch.mjs';
import {createProjectRouter,createPendingRouteStore} from '../src/pi-project-router.mjs';
import {installNewSessionRouting} from '../src/pi-new-input.mjs';
import {buildPrompt,createDateNotice} from '../src/prompt.mjs';
import {routePiInstruction,claimPiInstruction,intakePrompt,saveIntakeDraft} from '../src/pi-cli.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const messageText=message=>typeof message.content==='string'?message.content:(message.content||[]).filter(part=>part.type==='text').map(part=>part.text).join('');

for(const surfaceId of [undefined,'routing-surface'])test('real SDK /new routes once across projects and within one project, retaining both old conversations and tool cwd '+(surfaceId||'legacy'),async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-project-route-')),runtimeDir=path.join(root,'runtime');
 for(const name of ['source','destination']){fs.mkdirSync(path.join(root,'projects',name),{recursive:true});fs.writeFileSync(path.join(root,'projects',name,'identity.txt'),name);}
 let app,current,router;const hosts=[],monitors=[],calls=[],notifications=[],surfaces=[],classifications=[],receipts=[];let destination,routingFailure=false;
 t.after(async()=>{for(const host of hosts){await host.close().catch(()=>{});await host.runtime.dispose().catch(()=>{});}for(const monitor of monitors)await monitor.close().catch(()=>{});await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0,resolveProjectIntent:async({instruction})=>{classifications.push(instruction);return {type:'existing',projectId:destination.id};}});
 const source=app.library.list().find(project=>path.basename(project.path)==='source'),target=app.library.list().find(project=>path.basename(project.path)==='destination');destination=target;
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 modelRuntime.checkAuth=async()=>true;
 modelRuntime.streamSimple=(model,context)=>{calls.push(context.messages.filter(message=>message.role==='user').map(messageText));const stream=createAssistantMessageEventStream();queueMicrotask(()=>{const message={role:'assistant',content:[{type:'text',text:'done'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end(message);});return stream;};
 const connect=async options=>{const monitor=await connectPiMonitor({server:app.url,runtimeDir,surfaceId,provider:'gpt',model:'gpt-6-astra',...options});monitors.push(monitor);return monitor;};
 const ui={notify:(...args)=>notifications.push(args),setStatus(){},setEditorText(text){ui.restored=text;},input:async()=>undefined};
 const bind=runtime=>runtime.session.bindExtensions({uiContext:ui});
 const createHost=async options=>{const host=await createPiHost({runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:(provider,id)=>modelRuntime.getModel(({gpt:'openai-codex',gemini:'google-vertex',claude:'anthropic'})[provider],id)}),onNewInstruction:event=>router.route(event),isRouting:()=>router?.busy,...options});hosts.push(host);return host;};
 // Seed an existing destination session that /new must not resume or overwrite.
 const targetMonitor=await connect({projectId:target.id});const seed=await createHost({monitor:targetMonitor});await bind(seed.runtime);await seed.runtime.session.prompt('TARGET_HISTORY');await targetMonitor.flush();
 const targetFile=seed.runtime.session.sessionFile,targetBytes=fs.readFileSync(targetFile);await seed.close();await seed.runtime.dispose();
 current={monitor:await connect({projectId:source.id})};current.host=await createHost({monitor:current.monitor});
 const facade=createPiRuntimeSwitch(current.host.runtime);facade.setRebindSession(()=>bind(facade));await bind(facade);
 await facade.session.prompt('SOURCE_HISTORY');await current.monitor.flush();const sourceWorker=current.monitor.workerId,sourceFile=facade.session.sessionFile,sourceBytes=fs.readFileSync(sourceFile);
 // Change the live selection without generating: the destination must not use
 // either the launch defaults or its previously saved worker selection.
 await facade.session.setModel(modelRuntime.getModel('google-vertex','gemini-4-argon'));
 facade.session.setThinkingLevel('high');
 const beforeCross={model:facade.session.model.id,provider:facade.session.model.provider,thinking:facade.session.thinkingLevel};
 const selectedSourceBytes=fs.readFileSync(sourceFile);
 const request=async(route,body)=>{
  const response=await fetch(app.url+route,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const record=await response.json();if(!response.ok)throw Error(record.error||'Fixture HTTP '+response.status);
  if(route.endsWith('/delivered'))receipts.push(record);return record;
 };
 router=createProjectRouter({getCurrent:()=>current,setCurrent:value=>{current=value;},facade,connect,createHost,request,routeInstruction:args=>{if(routingFailure)throw Error('classification fixture failed');return routePiInstruction(args);},claimInstruction:claimPiInstruction,intakePrompt,saveDraft:draft=>saveIntakeDraft(runtimeDir,draft),surface:(...args)=>surfaces.push(args),terminal:{projectName:'source',setTitle(){}}});
 // Failure must be handled before the SDK records or sends the instruction.
 await facade.newSession();await current.monitor.flush();assert.equal(app.workers.get(sourceWorker).sessionFile,sourceFile);
 routingFailure=true;const failedRouting=current.host.routing;await facade.session.prompt('FAILED_ROUTE');await failedRouting.pending;
 assert.equal(calls.length,2);assert.equal(facade.session.messages.length,0);assert.equal(ui.restored,'FAILED_ROUTE');assert.equal(failedRouting.armed,true);routingFailure=false;
 const sourceProvisional=facade.session;let failCrossBind=true;
 facade.setRebindSession(async()=>{await bind(facade);if(facade.session!==sourceProvisional&&failCrossBind){failCrossBind=false;throw Error('Cross-project UI bind fixture failed');}});
 const failedCrossRouting=current.host.routing;await facade.session.prompt('CROSS_BIND_FAILURE');await failedCrossRouting.pending;await current.monitor.flush();
 assert.equal(facade.session,sourceProvisional);assert.equal(current.monitor.project.id,source.id);assert.equal(calls.length,2);
 assert.equal(app.workers.get(targetMonitor.workerId).sessionFile,targetFile,'cross-project rollback must retain destination resume pointer');
 assert.equal(app.workers.get(targetMonitor.workerId).externalConnected,false);assert.equal(app.workers.get(sourceWorker).externalConnected,true);
 facade.setRebindSession(()=>bind(facade));
 const original=current,intercept=current.host.routing;await facade.session.prompt('CROSS_PROJECT_ONCE');await intercept.pending;await current.monitor.flush();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(current.monitor.project.id,target.id);assert.notEqual(current.monitor.workerId,sourceWorker);assert.equal(facade.services.cwd,target.path);
 assert.deepEqual({model:facade.session.model.id,provider:facade.session.model.provider,thinking:facade.session.thinkingLevel},beforeCross);
 assert.equal(app.workers.get(current.monitor.workerId).model,'gemini-4-argon');
 assert.equal(app.workers.get(current.monitor.workerId).thinkingLevel,'high');
 // Pi 1.9.1부터 ADE 시스템 입력 뒤에 지금 모델을 밝히는 <model> 절이 붙고, 모델을 바꾸면 그 절만 따라 바뀐다.
 const basePrompt=buildPrompt({libraryRoot:current.monitor.libraryRoot,project:target,worker:{...current.monitor.worker,id:current.monitor.workerId,role:'main'},peers:current.monitor.peers,imageGuide:true});
 const expectedPrompt=({id,name,provider})=>basePrompt+'\n\n<model>\nYou are powered by the model '+name+' ('+(name===id?'':'id: '+id+', ')+'provider: '+provider+').\n</model>\n\n<cwd>\n'+target.path.replaceAll('\\','/')+'\n</cwd>';
 assert.equal(facade.session.systemPrompt,expectedPrompt({id:'gemini-4-argon',name:'Gemini 4 Argon',provider:'google-vertex'}));
 assert.match(facade.session.systemPrompt,/The user does not need to request delegation explicitly/);
 assert.ok(!facade.session.systemPrompt.includes(source.path));
 for(const name of ['delegate_tasks','team_status','preview','mcp_tool'])assert.ok(facade.session.agent.state.tools.some(tool=>tool.name===name),name+' remains available');
 const crossIntake=surfaces.find(([status,value])=>status==='ready'&&value.projectId===target.id)[1].intakeId;
 for(let i=0;i<100&&app.intake.get(crossIntake).status!=='delivered';i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(app.intake.get(crossIntake).status,'delivered');assert.equal(app.intake.get(crossIntake).delivery.sessionFile,facade.session.sessionFile);
 const repeatedClaim=await request('/api/intake/'+crossIntake+'/claim',{workerId:current.monitor.workerId,connectionId:current.monitor.connectionId});assert.equal(repeatedClaim.dispatch,false);
 assert.equal(facade.session.sessionManager.getCwd(),target.path);assert.notEqual(facade.session.sessionFile,targetFile);
 assert.ok(selectedSourceBytes.subarray(0,sourceBytes.length).equals(sourceBytes),'model selection only appends to source history');
 assert.deepEqual(fs.readFileSync(sourceFile),selectedSourceBytes);assert.deepEqual(fs.readFileSync(targetFile),targetBytes);
 assert.equal(app.workers.get(sourceWorker).externalConnected,false);assert.equal(app.workers.get(sourceWorker).sessionFile,sourceFile);
 if(surfaceId){assert.equal(current.monitor.surfaceId,surfaceId);assert.equal(app.library.get(target.id).mainWorkerId,undefined);}else assert.equal(app.library.get(target.id).mainWorkerId,current.monitor.workerId);
 const todayNotice=createDateNotice().next();
 assert.deepEqual(calls.at(-1),['CROSS_PROJECT_ONCE',todayNotice]);assert.equal(calls.length,3);
 const read=facade.session.agent.state.tools.find(tool=>tool.name==='read');const result=await read.execute('cwd-check',{path:'identity.txt'});assert.match(messageText(result),/destination/);
 const crossEvents=app.store.history({workerId:current.monitor.workerId,persisted:true});assert.equal(crossEvents.filter(event=>event.type==='user_message'&&event.text==='CROSS_PROJECT_ONCE').length,1);
 assert.equal(app.store.history({workerId:sourceWorker,persisted:true}).filter(event=>event.type==='user_message'&&event.text==='CROSS_PROJECT_ONCE').length,0);
 await facade.session.setModel(modelRuntime.getModel('openai-codex','gpt-6-astra'));facade.session.setThinkingLevel('low');
 const sameMonitor=current.monitor,crossFile=facade.session.sessionFile,crossBytes=fs.readFileSync(crossFile);
 await facade.newSession();
 const provisional=facade.session;let failNextBind=true;
 facade.setRebindSession(async()=>{await bind(facade);if(facade.session!==provisional&&failNextBind){failNextBind=false;throw Error('UI bind fixture failed after session_start');}});
 const failedBindRouting=current.host.routing;await facade.session.prompt('BIND_FAILURE');await failedBindRouting.pending;await current.monitor.flush();
 assert.equal(facade.session,provisional);assert.equal(current.monitor,sameMonitor);assert.equal(calls.length,3);
 assert.equal(app.workers.get(sameMonitor.workerId).sessionFile,crossFile,'failed replacement must retain the last real conversation resume pointer');
 facade.setRebindSession(()=>bind(facade));
 const sameRouting=current.host.routing;await facade.session.prompt('BIND_FAILURE');await sameRouting.pending;await current.monitor.flush();
 assert.equal(current.monitor,sameMonitor);assert.equal(app.workers.get(sameMonitor.workerId).externalConnected,true);assert.notEqual(facade.session.sessionFile,crossFile);
 assert.equal(facade.session.model.id,'gpt-6-astra');assert.equal(facade.session.model.provider,'openai-codex');assert.equal(facade.session.thinkingLevel,'low');
 assert.equal(facade.session.systemPrompt,expectedPrompt({id:'gpt-6-astra',name:'GPT-6 Astra',provider:'openai-codex'}));
 assert.deepEqual(fs.readFileSync(crossFile),crossBytes);assert.deepEqual(calls.at(-1),['BIND_FAILURE',todayNotice]);assert.equal(calls.length,4);
 assert.equal(facade.session.messages.filter(message=>message.role==='user').length,1);assert.notEqual(current.host,original.host);
 assert.ok(surfaces.some(([status,value])=>status==='ready'&&value.projectId===target.id));
 assert.deepEqual(classifications,['CROSS_BIND_FAILURE','CROSS_PROJECT_ONCE','BIND_FAILURE','BIND_FAILURE']);assert.ok(receipts.some(record=>record.id===crossIntake));
});

test('input interception blocks repeated input and session switches while routing, and contains asynchronous failure',async()=>{
 const handlers=new Map(),notifications=[];let release,calls=0;
 const routing=installNewSessionRouting({on:(name,fn)=>handlers.set(name,fn)},{initiallyArmed:true,onInstruction:async()=>{calls++;await new Promise(resolve=>{release=resolve;});throw Error('uncertain claim');}});
 const ctx={ui:{notify:(...args)=>notifications.push(args),setEditorText(text){ctx.restored=text;},setStatus(){}}};
 assert.deepEqual(handlers.get('input')({text:'first'},ctx),{action:'handled'});
 assert.deepEqual(handlers.get('input')({text:'duplicate'},ctx),{action:'handled'});
 assert.deepEqual(handlers.get('session_before_switch')({},ctx),{cancel:true});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);release();await routing.pending;
 assert.equal(ctx.restored,'first');assert.equal(routing.armed,true);assert.ok(notifications.some(([text])=>text.includes('uncertain claim')));
});

test('unknown claim retains intake id and never dispatches, installs, or closes the current host',async()=>{
 const previous={monitor:{project:{id:'source'},worker:{provider:'gpt'},workerId:'source-worker',flush:async()=>{}},host:{runtime:{session:{thinkingLevel:'medium',sessionFile:'old.jsonl'}}}};
 const ids=[],drafts=[];let dispatched=0,installed=0,preparedClosed=0;
 const router=createProjectRouter({getCurrent:()=>previous,setCurrent:()=>{installed++;},facade:{replace:async()=>{installed++;}},connect:async()=>({project:{id:'target'},workerId:'target-worker',connectionId:'connection',close:async()=>{}}),createHost:async()=>({close:async()=>{preparedClosed++;},runtime:{dispose:async()=>{},session:{prompt:async()=>{dispatched++;}}}}),request:async()=>{},routeInstruction:async({id})=>{ids.push(id);return {id,instruction:'ONCE',project:{id:'target',name:'target'}};},claimInstruction:async()=>{throw Error('outcome unknown');},intakePrompt:record=>record.instruction,saveDraft:draft=>{drafts.push(draft);return 'draft.json';},surface(){},terminal:{}});
 const event={text:'ONCE',ctx:{model:{provider:'openai-codex',id:'fixture'},ui:{notify(){},input:async()=>undefined}}};
 await assert.rejects(router.route(event),/outcome unknown/);
 await assert.rejects(router.route({...event,text:'DIFFERENT_INSTRUCTION'}),/outcome unknown/);
 await assert.rejects(router.route({...event,ctx:{...event.ctx,model:{provider:'google-vertex',id:'different-model'}}}),/outcome unknown/);
 assert.equal(ids[0],ids[2]);assert.notEqual(ids[0],ids[1]);assert.equal(dispatched,0);assert.equal(installed,0);assert.equal(preparedClosed,3);assert.ok(drafts.every(draft=>draft.sourceSessionFile==='old.jsonl'));assert.equal(router.busy,false);
});

test('pending route ids survive reopening the disk store and only explicit clearing removes one',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ade-route-store-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const first=createPendingRouteStore(directory);first.set('a',{id:'uncertain-a'});first.set('b',{id:'uncertain-b'});
 const restarted=createPendingRouteStore(directory);assert.deepEqual(restarted.get('a'),{id:'uncertain-a'});assert.deepEqual(restarted.get('b'),{id:'uncertain-b'});
 restarted.delete('a');const reopened=createPendingRouteStore(directory);assert.equal(reopened.get('a'),undefined);assert.deepEqual(reopened.get('b'),{id:'uncertain-b'});
 reopened.set('a',{id:'new-known-safe-attempt'});assert.deepEqual(first.get('a'),{id:'new-known-safe-attempt'});
});

test('activation failure rolls back safely while display and cleanup errors do not block once-only dispatch',async t=>{
 for(const fault of ['activate','terminal','surface','oldclose'])await t.test(fault,async()=>{
  const drafts=[],ids=[],prompts=[];let injected=false,oldCloses=0,oldDisposes=0,oldMonitorCloses=0,current;
  const fail=point=>{if(fault===point&&!injected){injected=true;throw Error('fixture '+point);}};
  const monitor={project:{id:'project',name:'Project'},worker:{provider:'gpt'},workerId:'worker',connectionId:'connection',flush:async()=>{}};
  const oldMonitor={...monitor,project:{id:'source',name:'Source'},workerId:'old-worker',close:async()=>{oldMonitorCloses++;}};
  const original={monitor:oldMonitor,host:{close:async()=>{oldCloses++;fail('oldclose');},runtime:{dispose:async()=>{oldDisposes++;},session:{sessionFile:'old.jsonl',thinkingLevel:'medium'}}}};current=original;
  let serial=0;
  const router=createProjectRouter({getCurrent:()=>current,setCurrent:value=>{current=value;},facade:{replace:async()=>{}},connect:async()=>monitor,createHost:async()=>({
   activate:async()=>fail('activate'),notify(){},close:async()=>{},runtime:{dispose:async()=>{},session:{sessionFile:'new-'+(++serial)+'.jsonl',thinkingLevel:'medium',prompt:async text=>prompts.push(text)}},
  }),request:async()=>{},routeInstruction:async({id})=>{ids.push(id);return {id,instruction:'EXACT_ORIGINAL',project:monitor.project};},claimInstruction:async()=>({dispatch:true,status:'claimed'}),intakePrompt:record=>record.instruction,saveDraft:draft=>{drafts.push(draft);return 'saved.json';},surface:status=>{if(status==='ready')fail('surface');},terminal:{setTitle:()=>fail('terminal')}});
  const event={text:'EXACT_ORIGINAL',ctx:{model:{provider:'openai-codex',id:'model'},ui:{notify(){},input:async()=>undefined}}};
  if(fault==='activate'){
   await assert.rejects(router.route(event),/fixture activate/);
   assert.equal(current,original);assert.deepEqual(prompts,[]);assert.equal(oldCloses,0);assert.equal(oldDisposes,0);assert.equal(router.busy,false);
   assert.ok(drafts.some(draft=>draft.status==='definitely_not_dispatched'));
   await router.route(event);assert.notEqual(ids[0],ids[1]);
  }else await router.route(event);
  assert.notEqual(current,original);assert.equal(current.monitor,monitor);assert.ok(oldCloses>=1);assert.equal(oldDisposes,1);
  assert.deepEqual(prompts,['EXACT_ORIGINAL']);assert.equal(router.busy,false);if(fault==='oldclose')assert.ok(oldMonitorCloses>=1,'failed host cleanup still disconnects the old project monitor');
 });
});


test('surface pending route files never share retry ownership',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'ade-surface-routes-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const left=createPendingRouteStore(directory,'left'),right=createPendingRouteStore(directory,'right'),legacy=createPendingRouteStore(directory);
 left.set('same',{id:'left'});right.set('same',{id:'right'});legacy.set('same',{id:'legacy'});
 assert.equal(createPendingRouteStore(directory,'left').get('same').id,'left');assert.equal(right.get('same').id,'right');assert.equal(legacy.get('same').id,'legacy');
 assert.throws(()=>createPendingRouteStore(directory,'../bad'),/Invalid surface/);
});


test('real HTTP and SDK isolate same-project surfaces, commands, histories and selections',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-surface-sdk-')),runtimeDir=path.join(root,'runtime');fs.mkdirSync(path.join(root,'projects','same'),{recursive:true});
 let app;const hosts=[],monitors=[],calls=[];
 t.after(async()=>{for(const host of hosts){await host.close();await host.runtime.dispose();}for(const monitor of monitors)await monitor.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});const project=app.library.list()[0];
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});modelRuntime.checkAuth=async()=>true;
 modelRuntime.streamSimple=(model,context)=>{calls.push(context.messages.filter(m=>m.role==='user').map(messageText));const stream=createAssistantMessageEventStream();queueMicrotask(()=>{const message={role:'assistant',content:[{type:'text',text:'done'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end(message);});return stream;};
 const open=async(surfaceId,thinkingLevel)=>{const commands=[];const monitor=await connectPiMonitor({server:app.url,runtimeDir,projectId:project.id,surfaceId,provider:'gpt',model:'gpt-6-astra',thinkingLevel,onCommand:command=>commands.push(command)});monitors.push(monitor);const host=await createPiHost({monitor,runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:(provider,id)=>modelRuntime.getModel('openai-codex',id)})});hosts.push(host);await host.runtime.session.bindExtensions({uiContext:{notify(){},setStatus(){},setEditorText(){}}});return {monitor,host,commands};};
 const left=await open('left','high'),right=await open('right','low');
 assert.notEqual(left.monitor.workerId,right.monitor.workerId);assert.notEqual(left.host.runtime.session.sessionFile,right.host.runtime.session.sessionFile);
 assert.equal(left.host.runtime.session.thinkingLevel,'high');assert.equal(right.host.runtime.session.thinkingLevel,'low');
 await left.host.runtime.session.prompt('LEFT_PRIVATE');await right.host.runtime.session.prompt('RIGHT_PRIVATE');await Promise.all(monitors.map(m=>m.flush()));
 const todayNotice=createDateNotice().next();
 assert.deepEqual(calls,[['LEFT_PRIVATE',todayNotice],['RIGHT_PRIVATE',todayNotice]]);
 app.externalBridge.enqueue(app.externalBridge.get(left.monitor.connectionId),{type:'cancel',runId:'only-left'});
 for(let i=0;i<100&&!left.commands.some(c=>c.runId==='only-left');i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(left.commands.some(c=>c.runId==='only-left'),true);assert.equal(right.commands.some(c=>c.runId==='only-left'),false);
 const leftFile=left.host.runtime.session.sessionFile,rightFile=right.host.runtime.session.sessionFile,leftBytes=fs.readFileSync(leftFile);
 await right.host.runtime.session.prompt('RIGHT_MORE');await right.monitor.flush();assert.deepEqual(fs.readFileSync(leftFile),leftBytes);assert.ok(fs.readFileSync(rightFile,'utf8').includes('RIGHT_MORE'));
 await left.host.close();const resumed=await open('left','high');assert.equal(resumed.monitor.workerId,left.monitor.workerId);assert.equal(resumed.host.runtime.session.sessionFile,leftFile);assert.ok(resumed.host.runtime.session.messages.some(m=>messageText(m).includes('LEFT_PRIVATE')));assert.equal(resumed.host.runtime.session.messages.some(m=>messageText(m).includes('RIGHT_PRIVATE')),false);
});
