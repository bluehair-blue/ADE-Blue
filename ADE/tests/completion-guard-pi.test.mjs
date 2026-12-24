// 완료 검사가 실제 Pi 세션 안에서 도구를 막고, 종료 직전에 한 번 더 돌리고, 상한 뒤에는 사용자에게 알리고 끝나는지 본다. 모델 응답만 각본으로 넣는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {installPiCompletionGuard} from '../src/completion-guard.mjs';

const {createAgentSession,DefaultResourceLoader,SessionManager,SettingsManager,ModelRuntime}=await import('@earendil-works/pi-coding-agent');
const {InMemoryCredentialStore,createAssistantMessageEventStream}=await import('@earendil-works/pi-ai');

async function fixture(t,script){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-completion-guard-'));let session;
 const library=path.join(root,'library'),cwd=path.join(root,'project');
 fs.mkdirSync(path.join(library,'tools','policy'),{recursive:true});fs.mkdirSync(cwd);
 fs.writeFileSync(path.join(library,'tools','policy','완료 검사 명령.json'),JSON.stringify({projects:[]}));
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 t.after(()=>{session?.dispose();fs.rmSync(root,{recursive:true,force:true});});
 runtime.hasConfiguredAuth=()=>true;runtime.getAuth=async()=>({auth:{apiKey:'mock-only'}});
 const model=runtime.getModel('openai-codex','gpt-6-astra'),contexts=[];let calls=0;
 runtime.streamSimple=(current,context)=>{
  contexts.push(JSON.stringify(context));const step=script[Math.min(calls++,script.length-1)],stream=createAssistantMessageEventStream();
  queueMicrotask(()=>{
   const isTool=typeof step!=='string';
   const message={role:'assistant',api:current.api,provider:current.provider,model:current.id,timestamp:Date.now(),
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    content:isTool?[{type:'toolCall',id:'call-'+calls,name:step.name,arguments:step.arguments}]:[{type:'text',text:step}],stopReason:isTool?'toolUse':'stop'};
   stream.push({type:'done',reason:message.stopReason,message});stream.end(message);
  });return stream;
 };
 const settingsManager=SettingsManager.inMemory({telemetry:{enabled:false},compaction:{enabled:false},retry:{enabled:false}});
 const resourceLoader=new DefaultResourceLoader({cwd,agentDir:root,settingsManager,noContextFiles:true,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,systemPrompt:'Integration fixture.',
  extensionFactories:[pi=>{installPiCompletionGuard(pi,{libraryRoot:library,cwd,stateDir:path.join(root,'state')});}]});
 await resourceLoader.reload();
 ({session}=await createAgentSession({cwd,agentDir:root,modelRuntime:runtime,model,resourceLoader,settingsManager,sessionManager:SessionManager.create(cwd,path.join(root,'sessions')),tools:['read','write','edit','grep']}));
 return {session,cwd,contexts,get calls(){return calls;}};
}
const lastText=session=>session.messages.filter(m=>m.role==='assistant').at(-1).content.filter(part=>part.type==='text').map(part=>part.text).join('');

test('Pi: code written without any run is sent back once, and an honest report with cause and next step ends the turn',async t=>{
 const honest='실행하지 못해 미확인입니다. 원인은 이 환경에 실행기가 없기 때문이고, 다음 단계로 node a.mjs를 실행해 확인합니다.';
 const f=await fixture(t,[{name:'write',arguments:{path:'a.mjs',content:'export const a = 1;\n'}},'완료했습니다.',honest]);
 await f.session.prompt('a.mjs를 만들어 줘');
 assert.equal(f.calls,3);
 assert.match(f.contexts[2],/검증 없음/,'the guard message reaches the model on the extra turn');
 assert.equal(lastText(f.session),honest);
 assert.equal(fs.readFileSync(path.join(f.cwd,'a.mjs'),'utf8'),'export const a = 1;\n');
});

test('Pi: weakening an existing test is blocked before the edit runs',async t=>{
 const f=await fixture(t,[{name:'edit',arguments:{path:'t.test.mjs',edits:[{oldText:"test('a'",newText:"test.skip('a'"}]}},'테스트는 그대로 두었습니다. 테스트 변경 사유: 실패 원인이 구현 쪽이라 테스트를 건너뛰지 않았습니다.']);
 fs.writeFileSync(path.join(f.cwd,'t.test.mjs'),"test('a', () => { assert.ok(run()); });\n");
 await f.session.prompt('테스트를 통과시켜 줘');
 assert.equal(fs.readFileSync(path.join(f.cwd,'t.test.mjs'),'utf8'),"test('a', () => { assert.ok(run()); });\n");
 assert.match(f.contexts[1],/기존 테스트를 약화하는 편집/);
});

test('Pi: after two blocks the turn ends and the user sees the remaining problem',async t=>{
 const f=await fixture(t,[{name:'write',arguments:{path:'b.mjs',content:'x'}},'완료했습니다.']);
 await f.session.prompt('b.mjs를 만들어 줘');
 assert.equal(f.calls,4,'one edit, then the first answer and two extra turns, no more');
 const notice=f.session.messages.find(m=>m.customType==='completion_guard'&&m.display);
 assert.ok(notice,'a visible notice is left in the session');
 assert.match(JSON.stringify(notice.content),/완료 검사 경고/);
});

test('Pi: a fix request is sent back until the same pattern is searched and reported as similar cases',async t=>{
 const unverified='이 환경에서 실행하지 못해 미확인입니다. 원인은 실행기가 없기 때문이고, 다음 단계로 node a.mjs를 실행해 확인합니다.';
 const f=await fixture(t,[
  {name:'edit',arguments:{path:'a.mjs',edits:[{oldText:'recieve',newText:'receive'}]}},
  'a.mjs의 오타를 고쳤습니다. '+unverified,
  {name:'grep',arguments:{pattern:'recieve'}},
  {name:'edit',arguments:{path:'b.mjs',edits:[{oldText:'recieve',newText:'receive'}]}},
  '오타를 고쳤습니다. '+unverified+'\n동종 사례: grep으로 recieve를 찾아 a.mjs와 b.mjs 2곳을 모두 고쳤습니다.']);
 fs.writeFileSync(path.join(f.cwd,'a.mjs'),'export const recieve = 1;\n');fs.writeFileSync(path.join(f.cwd,'b.mjs'),'export const recieve = 2;\n');
 await f.session.prompt('a.mjs의 recieve 오타를 고쳐 줘');
 assert.equal(f.calls,5);
 assert.match(f.contexts[2],/동종 사례 미확인/);
 assert.equal(fs.readFileSync(path.join(f.cwd,'b.mjs'),'utf8'),'export const receive = 2;\n');
});
