// Worker 경유: 런타임의 egress-hub.json이 있으면 Vertex와 Copilot의 모델 요청이 Worker 주소로 나가고, 없으면 전처럼 직접 나가는지.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readEgressHub,hubRequest,egressHubFile} from '../src/egress-hub.mjs';
import {applyProviderOperationPolicy} from '../src/provider-operation-policy.mjs';
import {SharedCredentialStore,createRuntime} from '../src/model-runtime.mjs';

const tempRuntime=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-egress-hub-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const KEY='k'.repeat(64),HUB='https://vertex-hub.example.workers.dev';
const config=(root,value)=>fs.writeFileSync(egressHubFile(root),JSON.stringify(value));
const hub={origin:HUB,key:KEY,providers:['google-vertex','github-copilot'],alternates:[]};

test('the setting is read from the runtime folder: absent or switched off means direct, and a broken one is an error rather than a silent bypass',t=>{
 const root=tempRuntime(t);assert.equal(readEgressHub({runtimeDir:root}),null);
 config(root,{url:HUB,key:KEY});assert.deepEqual(readEgressHub({runtimeDir:root}),hub,'both providers by default');
 config(root,{url:HUB+'/',key:KEY,providers:['google-vertex']});assert.deepEqual(readEgressHub({runtimeDir:root}).providers,['google-vertex']);
 config(root,{url:HUB,key:KEY,enabled:false});assert.equal(readEgressHub({runtimeDir:root}),null);
 for(const [value,expected] of [[{url:'http://plain.example',key:KEY},/https/],[{url:HUB+'/path',key:KEY},/https/],[{url:'not a url',key:KEY},/주소/],[{url:HUB},/key/],[{url:HUB,key:'short'},/key/],[{url:HUB,key:KEY,providers:['anthropic']},/providers/]]){config(root,value);assert.throws(()=>readEgressHub({runtimeDir:root}),expected,JSON.stringify(value).replace(KEY,'…'));}
 fs.writeFileSync(egressHubFile(root),'{broken');assert.throws(()=>readEgressHub({runtimeDir:root}),/읽을 수 없습니다/);
});

test('a relayed request keeps its path, query, method, body and headers, and adds only the two hub headers',async()=>{
 const [url,init]=hubRequest('https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse',{method:'POST',headers:{authorization:'Bearer token','content-type':'application/json'},body:'{"a":1}'},hub);
 assert.equal(url,HUB+'/v1/projects/p/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse');
 assert.deepEqual([...init.headers].sort(),[['authorization','Bearer token'],['content-type','application/json'],['x-hub-key',KEY],['x-hub-target-host','aiplatform.googleapis.com']]);assert.equal(init.method,'POST');assert.equal(init.body,'{"a":1}');
 // SDK가 Request 객체로 넘기는 경우.
 const [request,extra]=hubRequest(new Request('https://api.individual.githubcopilot.com/v1/messages',{method:'POST',headers:{authorization:'Bearer copilot'},body:'{"b":2}'}),undefined,hub);
 assert.equal(extra,undefined);assert.equal(request.url,HUB+'/v1/messages');assert.equal(request.method,'POST');assert.equal(request.headers.get('x-hub-target-host'),'api.individual.githubcopilot.com');assert.equal(request.headers.get('authorization'),'Bearer copilot');assert.equal(await request.text(),'{"b":2}');
});

test('a Vertex generation request goes to the hub when the setting names Vertex, the record keeps the real host and says which way it went, and no secret is recorded',async()=>{
 const original=globalThis.fetch;globalThis.fetch=()=>{throw Error('Unexpected network');};const records=[],sent=[];let current=hub;
 const runtime={streamSimple:(_model,_ctx,{url})=>globalThis.fetch(url,{headers:{authorization:'secret'},body:'private prompt'})};
 const release=applyProviderOperationPolicy(runtime,{hub:()=>current,onTransport:r=>records.push(r),fetchImpl:async(url,init)=>{sent.push({url:String(url),headers:Object.fromEntries(new Headers(init.headers))});return new Response('{}',{status:200,headers:{'cf-placement':'remote-IAD'}});}});
 const generate=()=>runtime.streamSimple({provider:'google-vertex',id:'gemini-4-argon'},{},{url:'https://aiplatform.googleapis.com/v1/projects/private-project/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse'});
 try{
  await generate();
  assert.equal(sent[0].url,HUB+'/v1/projects/private-project/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse');
  assert.deepEqual({key:sent[0].headers['x-hub-key'],target:sent[0].headers['x-hub-target-host'],auth:sent[0].headers.authorization},{key:KEY,target:'aiplatform.googleapis.com',auth:'secret'});
  assert.deepEqual(records.map(({phase,host,via,placement,status})=>({phase,host,via,placement,status})),[{phase:'request',host:'aiplatform.googleapis.com',via:'hub',placement:undefined,status:undefined},{phase:'response',host:'aiplatform.googleapis.com',via:'hub',placement:'remote-IAD',status:200}]);
  assert.doesNotMatch(JSON.stringify(records),new RegExp('secret|private-project|private prompt|'+KEY+'|workers\\.dev'));
  // 설정을 끄거나 Vertex를 빼면 다음 요청부터 직접 나간다.
  current={...hub,providers:['github-copilot']};await generate();assert.equal(sent[1].url.startsWith('https://aiplatform.googleapis.com/'),true);assert.equal(sent[1].headers['x-hub-key'],undefined);assert.equal(records.at(-1).via,'direct');
  current=null;await generate();assert.equal(sent[2].url.startsWith('https://aiplatform.googleapis.com/'),true);
 }finally{release();globalThis.fetch=original;}
});

test('only Vertex and Copilot are relayed: other providers keep their own transport',()=>{
 const calls=[],runtime={streamSimple:(model,_context,options)=>{calls.push({provider:model.provider,relayed:model.provider==='github-copilot'&&typeof options.fetch==='function'});return 'stream';}},fetchImpl=()=>{};
 const release=applyProviderOperationPolicy(runtime,{hub:()=>hub,fetchImpl});
 try{for(const provider of ['openai-codex','anthropic','github-copilot','openrouter'])runtime.streamSimple({provider,id:'m'},{},{});}finally{release();}
 assert.deepEqual(calls.map(call=>call.provider+':'+call.relayed),['openai-codex:false','anthropic:false','github-copilot:true','openrouter:false']);
});

test('with the setting in the runtime folder, a Gemini request that Copilot answers leaves through the hub with the Copilot login, and without the setting it goes straight to Copilot',async t=>{
 const root=tempRuntime(t),realFetch=globalThis.fetch,requests=[],events=[];t.after(()=>{globalThis.fetch=realFetch;});
 await new SharedCredentialStore({runtimeDir:root}).modify('github-copilot',async()=>({type:'oauth',refresh:'fake-github-token',access:'tid=fake;proxy-ep=proxy.individual.githubcopilot.com',expires:Date.now()+3600_000,availableModelIds:['gemini-4-neon']}));
 const sse=['{"id":"c1","object":"chat.completion.chunk","created":1,"model":"gemini-4-neon","choices":[{"index":0,"delta":{"role":"assistant","content":"relayed"},"finish_reason":null}]}','{"id":"c1","object":"chat.completion.chunk","created":1,"model":"gemini-4-neon","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}','[DONE]'].map(line=>'data: '+line+'\n\n').join('');
 // 대본에 없는 주소는 실패시켜 실제 서비스로 나가는 요청이 없음을 보장한다.
 globalThis.fetch=async(input,init={})=>{const url=new URL(String(input?.url??input));if(!['vertex-hub.example.workers.dev','api.individual.githubcopilot.com'].includes(url.host))throw Error('unexpected request: '+url.host);const headers=new Headers(init.headers??input.headers);requests.push({host:url.host,path:url.pathname,target:headers.get('x-hub-target-host'),key:headers.get('x-hub-key'),authorization:headers.get('authorization')});return new Response(sse,{status:200,headers:{'content-type':'text/event-stream','cf-placement':'remote-IAD'}});};
 const ask=async()=>{const runtime=await createRuntime({runtimeDir:root,onEvent:event=>events.push(event)});try{const result=await runtime.modelRuntime.streamSimple(runtime.getModel('gemini','gemini-4-neon'),{messages:[{role:'user',content:'hi',timestamp:Date.now()}]},{maxRetries:0}).result();assert.equal(result.stopReason,'stop',result.errorMessage);return result;}finally{runtime.close();}};
 config(root,{url:HUB,key:KEY});
 assert.equal((await ask()).content.find(part=>part.type==='text')?.text,'relayed');
 assert.deepEqual(requests,[{host:'vertex-hub.example.workers.dev',path:'/chat/completions',target:'api.individual.githubcopilot.com',key:KEY,authorization:'Bearer tid=fake;proxy-ep=proxy.individual.githubcopilot.com'}]);
 const transport=events.filter(event=>event.type==='provider_transport');
 assert.deepEqual(transport.map(({phase,provider,host,via,placement})=>({phase,provider,host,via,placement})),[{phase:'request',provider:'github-copilot',host:'api.individual.githubcopilot.com',via:'hub',placement:undefined},{phase:'response',provider:'github-copilot',host:'api.individual.githubcopilot.com',via:'hub',placement:'remote-IAD'}]);
 assert.doesNotMatch(JSON.stringify(events),new RegExp(KEY+'|tid=fake|workers\\.dev'));
 fs.rmSync(egressHubFile(root));await ask();
 assert.deepEqual(requests[1],{host:'api.individual.githubcopilot.com',path:'/chat/completions',target:null,key:null,authorization:'Bearer tid=fake;proxy-ep=proxy.individual.githubcopilot.com'});
});
