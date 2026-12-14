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
import {buildPrompt,createPromptSnapshot} from '../src/prompt.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

// 시스템 프롬프트는 요청 맨 앞에 놓인다. 한 줄만 바뀌어도 공급자 프롬프트 캐시가 대화 전체에서 빗나가므로,
// 세션 도중에 달라지는 폴더 목록과 동료 목록은 앞머리를 건드리지 않고 대화 끝의 알림으로 가야 한다.
function policyFile(root){const file=path.join(root,'AGENTS.md');fs.writeFileSync(file,'<!-- BEGIN HUMAN FOLDER ORGANIZATION -->Fixture policy<!-- END HUMAN FOLDER ORGANIZATION -->');return file;}

test('a session snapshot keeps the system prompt byte-identical while files and peers change',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-prompt-snapshot-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const project={name:'Fixture',path:path.join(root,'project')};fs.mkdirSync(project.path);fs.writeFileSync(path.join(project.path,'first.md'),'x');
 const folderPolicyFile=policyFile(root),worker={id:'w1',name:'Main',role:'main'},first=[{id:'w1',name:'Main'}];
 const snapshot=createPromptSnapshot({project,peers:first});
 const frozen=peers=>buildPrompt({libraryRoot:root,project,worker,peers,folderPolicyFile,snapshot}),live=peers=>buildPrompt({libraryRoot:root,project,worker,peers,folderPolicyFile});
 const before=frozen(first);assert.equal(before,live(first));assert.equal(snapshot.changes({peers:first}),undefined);
 fs.writeFileSync(path.join(project.path,'second.md'),'x');fs.unlinkSync(path.join(project.path,'first.md'));
 const later=[...first,{id:'w2',name:'GEMINI · 의견'}];
 assert.equal(frozen(later),before);
 assert.notEqual(live(later),before);
 const notice=snapshot.changes({peers:later});
 assert.match(notice,/Project entries added: second\.md/);assert.match(notice,/Project entries removed: first\.md/);assert.match(notice,/Peers in this project now: w1 Main, w2 GEMINI · 의견/);
 // 같은 변화는 한 번만 알린다.
 assert.equal(snapshot.changes({peers:later}),undefined);
 assert.equal(frozen(later),before);
});

test('a long change list is cut short and the policy text still reloads',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-prompt-snapshot-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const project={name:'Fixture',path:path.join(root,'project')};fs.mkdirSync(project.path);
 const folderPolicyFile=policyFile(root),snapshot=createPromptSnapshot({project});
 for(let i=0;i<55;i++)fs.writeFileSync(path.join(project.path,`file-${String(i).padStart(2,'0')}.txt`),'x');
 const notice=snapshot.changes();assert.match(notice,/file-39\.txt \(\+15 more\)/);assert.doesNotMatch(notice,/file-40\.txt/);assert.doesNotMatch(notice,/Peers in this project now/);
 const prompt=()=>buildPrompt({libraryRoot:root,project,worker:{id:'w1',name:'Main'},folderPolicyFile,snapshot});
 assert.match(prompt(),/Fixture policy/);
 fs.writeFileSync(folderPolicyFile,'<!-- BEGIN HUMAN FOLDER ORGANIZATION -->Updated policy<!-- END HUMAN FOLDER ORGANIZATION -->');
 assert.match(prompt(),/Updated policy/);
});

test('Pi main sends the same system prompt on the next instruction and reports workspace changes at the end of the conversation',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-prompt-stable-host-')),projectPath=path.join(root,'projects','fixture');fs.mkdirSync(projectPath,{recursive:true});const runtimeDir=path.join(root,'runtime');let app,monitor,host;const requests=[];
 t.after(async()=>{await host?.runtime.session.abort();await host?.runtime.dispose();await host?.close();await monitor?.close();await app?.close();fs.rmSync(root,{recursive:true,force:true});});
 app=await createApp({projects:fixtureProjects(root),runtime:runtimeDir,port:0});
 monitor=await connectPiMonitor({runtimeDir,server:app.url,projectId:app.library.list()[0].id,provider:'gemini',model:'gemini-4-argon',onCommand:message=>host?.command(message)});
 const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.hasConfiguredAuth=()=>true;modelRuntime.getAuth=async()=>({auth:{apiKey:'mock'}});
 modelRuntime.streamSimple=(model,context,options)=>{const stream=createAssistantMessageEventStream();requests.push(structuredClone(context.messages));queueMicrotask(async()=>{await options.onPayload?.({model:model.id,messages:context.messages},model);const message={role:'assistant',content:[{type:'text',text:'Done'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};stream.push({type:'done',reason:'stop',message});stream.end();});return stream;};
 host=await createPiHost({monitor,runtimeDir,modelRuntimeFactory:async()=>({modelRuntime,getModel:()=>modelRuntime.getModel('google-vertex','gemini-4-argon')})});await host.runtime.session.bindExtensions({});
 const system=messages=>JSON.stringify(messages.filter(message=>message.role==='system')),notices=messages=>JSON.stringify(messages).split('Workspace update.').length-1;
 await host.runtime.session.prompt('FIRST');
 assert.equal(requests.length,1);assert.match(system(requests[0]),/Project entries/);assert.equal(notices(requests[0]),0);
 // 날짜 알림은 시스템 프롬프트가 아니라 첫 대화 꼬리에 한 번만 붙는다.
 assert.doesNotMatch(system(requests[0]),/Current date:/);
 assert.equal(JSON.stringify(requests[0]).split('Current date: ').length-1,1);
 // 지시 사이에 파일이 생기고 동료 워커가 늘어난다.
 fs.writeFileSync(path.join(projectPath,'report.md'),'x');
 await host.command({type:'context',peers:[...(monitor.peers??[]),{id:'peer-2',name:'CLAUDE · 의견'}]});
 await host.runtime.session.prompt('SECOND');
 assert.equal(requests.length,2);
 assert.equal(system(requests[1]),system(requests[0]));
 assert.doesNotMatch(system(requests[1]),/report\.md|peer-2/);
 // 앞머리와 지난 대화는 그대로이고, 알림은 그 뒤에 온다.
 assert.deepEqual(requests[1].slice(0,requests[0].length),requests[0]);
 const tail=JSON.stringify(requests[1].slice(requests[0].length));
 assert.match(tail,/Workspace update\./);assert.match(tail,/Project entries added: report\.md/);assert.match(tail,/Peers in this project now: .*peer-2 CLAUDE · 의견/);
 // 달라진 것이 없으면 알림을 더 붙이지 않는다.
 await host.runtime.session.prompt('THIRD');
 assert.equal(requests.length,3);assert.equal(system(requests[2]),system(requests[0]));assert.equal(notices(requests[2]),1);
 assert.equal(JSON.stringify(requests[2]).split('Current date: ').length-1,1);
});
