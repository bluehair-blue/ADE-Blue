import {zstdDecompressSync} from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {applyProviderOperationPolicy,settledProviderRun,retryAfterDeadline,anthropicWorkspaceHeaders} from '../src/provider-operation-policy.mjs';
import {streamSimple as anthropicStream} from '@earendil-works/pi-ai/api/anthropic-messages';
import {createRequestPacer} from '../src/request-pacing.mjs';
import {SharedCredentialStore,createRuntime} from '../src/model-runtime.mjs';
import os from 'node:os';
import path from 'node:path';
import {SettingsManager,ModelRuntime} from '@earendil-works/pi-coding-agent';
import {InMemoryCredentialStore} from '@earendil-works/pi-ai';
import {streamSimple as codexStream} from '@earendil-works/pi-ai/api/openai-codex-responses';
import {streamSimple as vertexStream} from '@earendil-works/pi-ai/api/google-vertex';
import {buildBaseOptions} from '@earendil-works/pi-ai/api/simple-options';

test('Retry-After accepts seconds/date and actual transport pacing cancels before any replay',async()=>{
 assert.equal(retryAfterDeadline('30',1000),31000);
 assert.equal(retryAfterDeadline('Thu, 01 Jan 1970 00:01:00 GMT',1000),60000);
 for(const invalid of [null,'garbage','-1','Thu, 01 Jan 1970 00:00:00 GMT'])assert.equal(retryAfterDeadline(invalid,1000),0);
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-transport-pace-')),events=[];
 const pacer=createRequestPacer({runtimeDir:root,onWait:e=>events.push(e)});
 let calls=0;
 const runtime={streamSimple:(_model,_ctx,options)=>globalThis.fetch('https://aiplatform.googleapis.com/v1/projects/private/locations/global/models/gemini-4-argon:streamGenerateContent',{signal:options.signal})};
 const release=applyProviderOperationPolicy(runtime,{pacer,fetchImpl:async()=>{calls++;return new Response('{}',{status:429,headers:{'retry-after':'60'}});}});
 try{
  const model={provider:'google-vertex',id:'gemini-4-argon'};
  await runtime.streamSimple(model,{},{});assert.equal(calls,1);
  const controller=new AbortController(),pending=runtime.streamSimple(model,{},{signal:controller.signal});
  await new Promise(resolve=>setTimeout(resolve,20));assert.equal(events[0].reason,'retry_after');assert.ok(events[0].delayMs>59000);
  controller.abort();await assert.rejects(pending,{name:'AbortError'});assert.equal(calls,1);assert.equal(events.at(-1).status,'cancelled');
 }finally{release();pacer.dispose?.();fs.rmSync(root,{recursive:true,force:true});}
});

test('Vertex audit records actual endpoint and 429 without credentials, query, body, project or automatic replay',async()=>{
 const original=globalThis.fetch;globalThis.fetch=()=>{throw Error('Unexpected network');};const records=[];let calls=0;
 const runtime={streamSimple:(_model,_ctx,{url})=>globalThis.fetch(url,{headers:{authorization:'secret'},body:'private prompt'})};
 const release=applyProviderOperationPolicy(runtime,{onTransport:r=>records.push(r),fetchImpl:async()=>{calls++;return new Response('{}',{status:429,headers:{'retry-after':'30'}});}});
 try{await runtime.streamSimple({provider:'google-vertex',id:'gemini-4-argon'},{},{url:'https://aiplatform.googleapis.com/v1/projects/private-project/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?key=secret'});
  assert.equal(calls,1);assert.equal(records.length,2);assert.equal(records[0].global,true);assert.equal(records[0].location,'global');assert.equal(records[1].status,429);assert.equal(records[1].retryAfter,'30');assert.equal(records[0].requestId,records[1].requestId);assert.doesNotMatch(JSON.stringify(records),/secret|private-project|private prompt/);
  await runtime.streamSimple({provider:'google-vertex',id:'gemini-4-argon'},{},{url:'https://us-central1-aiplatform.googleapis.com/v1/projects/private-project/locations/us-central1/models/gemini-4-argon:streamGenerateContent'});assert.equal(records[2].global,false);assert.equal(records[2].location,'us-central1');
 }finally{release();globalThis.fetch=original;}
});

test('actual installed provider adapters reach scoped transport with model defaults, synthetic responses only',async()=>{
 const catalog=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 const context={messages:[{role:'user',content:'Synthetic fixture',timestamp:Date.now()}]},gpt=catalog.getModel('openai-codex','gpt-6-astra'),gemini=catalog.getModel('google-vertex','gemini-4-argon');
 assert.equal(buildBaseOptions(gpt,context,{}).maxTokens,128000);assert.equal(buildBaseOptions(gemini,context,{}).maxTokens,65536);
 const original=globalThis.fetch;globalThis.fetch=()=>{throw Error('Unexpected unscoped network access');};const seen=[];
 const runtime={streamSimple:(model,ctx,options)=>model.provider==='google-vertex'?vertexStream(model,ctx,options):codexStream(model,ctx,options)};
 const release=applyProviderOperationPolicy(runtime,{fetchImpl:async(url,init)=>{seen.push({url:String(url),body:JSON.parse(new Headers(init.headers).get('content-encoding')==='zstd'?zstdDecompressSync(Buffer.from(init.body)).toString('utf8'):init.body),signal:init.signal});await new Promise(resolve=>setTimeout(resolve,30));assert.ok(!init.signal?.aborted,'previous 5ms timeout must not abort generation');
  if(String(url).includes('aiplatform.googleapis.com'))return new Response('data: '+JSON.stringify({candidates:[{content:{role:'model',parts:[{text:'Synthetic complete'}]},finishReason:'STOP'}]})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  return new Response(JSON.stringify({error:{message:'Synthetic provider rejection; no network used'}}),{status:400});
 }});
 try{const token='fixture.'+Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'fixture'}})).toString('base64')+'.fixture';const controller=new AbortController();
 const codex=await runtime.streamSimple(gpt,context,{apiKey:token,transport:'sse',timeoutMs:5,maxRetries:0,reasoning:'medium',signal:controller.signal}).result();assert.equal(codex.stopReason,'error');assert.match(codex.errorMessage,/Synthetic provider rejection/);assert.equal(seen[0].signal,controller.signal);assert.equal(seen[0].body.reasoning.effort,'medium');assert.equal(seen[0].body.max_output_tokens,128000);
 const google=await runtime.streamSimple(gemini,context,{apiKey:'synthetic-key',timeoutMs:5,maxRetries:0,reasoning:'medium',onPayload:payload=>{payload.config.httpOptions={retryOptions:{attempts:1}};}}).result();assert.equal(google.stopReason,'stop',google.errorMessage);assert.equal(seen.length,2);assert.equal(seen[1].body.generationConfig.maxOutputTokens,65536);assert.equal(seen[1].body.generationConfig.thinkingConfig.thinkingLevel,'MEDIUM');
 }finally{release();globalThis.fetch=original;}
});

test('regional and US/EU multi-region generation retain pacing, cancellation and endpoint audit',async()=>{
 const records=[],paced=[];let calls=0;
 const runtime={streamSimple:(_model,_ctx,options)=>globalThis.fetch(options.url,{signal:options.signal})};
 const release=applyProviderOperationPolicy(runtime,{onTransport:e=>records.push(e),pacer:{beforeRequest:async args=>{paced.push(args);args.signal?.throwIfAborted();}},fetchImpl:async()=>{calls++;return new Response('{}',{status:200});}});
 try{
  for(const [location,host] of [['global','aiplatform.googleapis.com'],['asia-southeast1','asia-southeast1-aiplatform.googleapis.com'],['us','aiplatform.us.rep.googleapis.com'],['eu','aiplatform.eu.rep.googleapis.com']]){
   const signal=new AbortController().signal;
   await runtime.streamSimple({provider:'google-vertex',id:'gemini-4-argon'},{},{signal,url:`https://${host}/v1/projects/private/locations/${location}/models/gemini-4-argon:streamGenerateContent`});
   assert.equal(records.at(-1).location,location);assert.equal(records.at(-1).host,host);assert.equal(paced.at(-1).signal,signal);
  }
  const controller=new AbortController();controller.abort();
  await assert.rejects(runtime.streamSimple({provider:'google-vertex',id:'gemini-4-argon'},{},{signal:controller.signal,url:'https://aiplatform.us.rep.googleapis.com/v1/locations/us/models/gemini-4-argon:streamGenerateContent'}),{name:'AbortError'});
  assert.equal(calls,4);assert.equal(records.length,8);assert.equal(paced.length,5);
 }finally{release();}
});

test('length finish is incomplete and preserves exact partial output and original session reference',()=>{
 const original={text:'Partial result\n'.repeat(1000),sessionFile:'preserved-session.jsonl'};const result=settledProviderRun({stopReason:'length'},original);assert.equal(result.type,'run_failed');assert.equal(result.data.text,original.text);assert.equal(result.data.sessionFile,original.sessionFile);assert.match(result.data.error,/output limit/);assert.equal(settledProviderRun({stopReason:'stop'},original).type,'run_finished');assert.equal(settledProviderRun({stopReason:'aborted'},original).type,'cancelled');
});

test('provider requests preserve cancellation, model caps, thinking and retries without five minute wait cutoff',()=>{
 const requests=[],runtime={streamSimple:(model,context,options)=>{requests.push({model,context,options});return 'stream';}},fetchImpl=()=>{};
 const release=applyProviderOperationPolicy(runtime,{fetchImpl});try{const signal=new AbortController().signal,options={signal,reasoning:'medium',maxTokens:128000,maxRetries:0,cacheRetention:'short',timeoutMs:300000};
 runtime.streamSimple({provider:'openai-codex'}, {},options);assert.equal(requests[0].options.timeoutMs,0);assert.equal(requests[0].options.fetch,fetchImpl);assert.equal(requests[0].options.signal,signal);for(const key of ['reasoning','maxTokens','maxRetries','cacheRetention'])assert.equal(requests[0].options[key],options[key]);
 runtime.streamSimple({provider:'anthropic'}, {},options);assert.equal(requests[1].options.timeoutMs,2147483647,'Anthropic timeout zero is an immediate timer, not disabled');
 runtime.streamSimple({provider:'google-vertex'}, {},options);const {onPayload,onProviderStreamEvent,...vertexOptions}=requests[2].options;assert.deepEqual(vertexOptions,options,'Vertex rejects custom fetch option; route at scoped generation fetch instead');
 return onPayload({contents:[],config:{temperature:1,httpOptions:{headers:{a:'b'}}}}).then(payload=>assert.deepEqual(payload.config,{temperature:1,httpOptions:{headers:{a:'b'},retryOptions:{attempts:1}}},'the Vertex SDK must not resend on its own'));
 }finally{release();}
});

test('an organization API key sends its workspace ID header, and nothing is added without both values',async()=>{
 assert.deepEqual(anthropicWorkspaceHeaders({ANTHROPIC_API_KEY:'k',ANTHROPIC_WORKSPACE_ID:' wrkspc_fixture '}),{'anthropic-workspace-id':'wrkspc_fixture'});
 for(const env of [{},{ANTHROPIC_API_KEY:'k'},{ANTHROPIC_WORKSPACE_ID:'wrkspc_fixture'},{ANTHROPIC_API_KEY:'k',ANTHROPIC_WORKSPACE_ID:'  '}])assert.equal(anthropicWorkspaceHeaders(env),undefined);
 const requests=[],stub={streamSimple:(model,context,options)=>{requests.push(options);return 'stream';}};
 let release=applyProviderOperationPolicy(stub,{fetchImpl:()=>{},env:{ANTHROPIC_API_KEY:'k',ANTHROPIC_WORKSPACE_ID:'wrkspc_fixture'}});
 try{
  stub.streamSimple({provider:'anthropic'},{},{headers:{'x-caller':'kept'}});assert.deepEqual(requests[0].headers,{'anthropic-workspace-id':'wrkspc_fixture','x-caller':'kept'});
  stub.streamSimple({provider:'anthropic'},{},{headers:{'anthropic-workspace-id':'wrkspc_caller'}});assert.equal(requests[1].headers['anthropic-workspace-id'],'wrkspc_caller','a caller value wins');
  stub.streamSimple({provider:'openai-codex'},{},{});assert.equal(requests[2].headers,undefined);
 }finally{release();}
 release=applyProviderOperationPolicy(stub,{fetchImpl:()=>{},env:{ANTHROPIC_API_KEY:'k'}});
 try{stub.streamSimple({provider:'anthropic'},{},{});assert.equal('headers' in requests[3],false);}finally{release();}
 // 설치된 Anthropic 어댑터로 실제 요청을 만들어 헤더가 나가는지 본다. 응답은 가짜이고 네트워크는 쓰지 않는다.
 const catalog=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 const claude=catalog.getModel('anthropic','claude-opus-5-5'),context={messages:[{role:'user',content:'Synthetic fixture',timestamp:Date.now()}]};
 const original=globalThis.fetch;globalThis.fetch=()=>{throw Error('Unexpected unscoped network access');};
 for(const [env,expected] of [[{ANTHROPIC_API_KEY:'synthetic-key',ANTHROPIC_WORKSPACE_ID:'wrkspc_fixture'},'wrkspc_fixture'],[{ANTHROPIC_API_KEY:'synthetic-key'},null]]){
  const seen=[],runtime={streamSimple:(model,ctx,options)=>anthropicStream(model,ctx,options)};
  const done=applyProviderOperationPolicy(runtime,{env,fetchImpl:async(input,init)=>{const headers=new Headers(input instanceof Request?input.headers:init?.headers);seen.push({url:String(input instanceof Request?input.url:input),workspace:headers.get('anthropic-workspace-id'),key:headers.get('x-api-key')});return new Response(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'Synthetic provider rejection; no network used'}}),{status:400,headers:{'content-type':'application/json'}});}});
  try{const result=await runtime.streamSimple(claude,context,{apiKey:'synthetic-key',maxRetries:0}).result();assert.equal(result.stopReason,'error');assert.match(result.errorMessage,/Synthetic provider rejection/);}finally{done();}
  assert.equal(seen.length,1);assert.match(seen[0].url,/^https:\/\/api\.anthropic\.com\//);assert.equal(seen[0].key,'synthetic-key');assert.equal(seen[0].workspace,expected);
 }
 globalThis.fetch=original;
});

test('Vertex router follows async generation scope, leaves unrelated fetch untouched and restores on disposal',async()=>{
 const original=globalThis.fetch,calls=[];globalThis.fetch=async url=>{calls.push({kind:'ordinary',url:String(url)});return 'ordinary';};const before=globalThis.fetch;
 const runtime={async streamSimple(_model,_context,{url}){await Promise.resolve();return globalThis.fetch(url);}};const release=applyProviderOperationPolicy(runtime,{fetchImpl:async url=>{calls.push({kind:'generation',url:String(url)});return 'generation';}});
 try{assert.equal(await runtime.streamSimple({provider:'google-vertex'},{},{url:'https://us-central1-aiplatform.googleapis.com/v1/projects/fixture/models/gemini-4-argon:streamGenerateContent?alt=sse'}),'generation');
 assert.equal(await runtime.streamSimple({provider:'google-vertex'},{},{url:'https://oauth2.googleapis.com/token'}),'ordinary');assert.equal(await globalThis.fetch('https://aiplatform.googleapis.com/models/test:streamGenerateContent'),'ordinary');assert.deepEqual(calls.map(c=>c.kind),['generation','ordinary','ordinary']);release();assert.equal(globalThis.fetch,before);release();
 }finally{release();globalThis.fetch=original;}
});

test('worker and Pi host disable SDK idle limit and preserve explicit user cancellation',()=>{
 assert.equal(SettingsManager.inMemory({httpIdleTimeoutMs:0}).getHttpIdleTimeoutMs(),0);
 for(const file of ['worker.mjs','pi-host.mjs']){const source=fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8');assert.match(source,/httpIdleTimeoutMs:0/);assert.match(source,/retry:retrySettingsFor\(/);assert.match(source,/settledProviderRun/);assert.doesNotMatch(source,/maxTurns\s*:|maxSteps\s*:|thinkingBudgets\s*:/);}
 const worker=fs.readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8');assert.doesNotMatch(worker,/Message routing did not respond/);assert.match(worker,/Message routing cancelled/);
});

test('a response that ends in an error leaves the last provider stream events in the transport record with long text cut, and a normal response leaves none',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-stream-tail-')),realFetch=globalThis.fetch,events=[];t.after(()=>{globalThis.fetch=realFetch;fs.rmSync(root,{recursive:true,force:true});});
 await new SharedCredentialStore({runtimeDir:root}).modify('github-copilot',async()=>({type:'oauth',refresh:'fake-github-token',access:'tid=fake;proxy-ep=proxy.individual.githubcopilot.com',expires:Date.now()+3600_000,availableModelIds:['kimi-k3']}));
 const chunk=(choices,extra={})=>({id:'c1',object:'chat.completion.chunk',created:1,model:'kimi-k3',choices,...extra}),usage={prompt_tokens:3,completion_tokens:2,total_tokens:5};
 // 운영에서 본 모양(2026-11-21, Copilot의 Gemini 4 Neon): 추론만 흐르다가 사용량이 오고 종료 사유 없이 끝난다.
 // 원래 연결이 있는 모델이면 이 오류에서 그쪽으로 넘어가므로(copilot-route) Copilot에만 있는 모델로 본다.
 // Pi 1.9.1에서 kimi-k3가 내장 목록에서 빠져 Copilot의 Gemini 정의(Chat Completions)를 그 이름으로 빌린다.
 const cut=[chunk([{index:0,delta:{role:'assistant',reasoning_text:'r'.repeat(1000)},finish_reason:null}]),chunk([],{usage})];
 const whole=[chunk([{index:0,delta:{role:'assistant',content:'ok'},finish_reason:null}]),chunk([{index:0,delta:{},finish_reason:'stop'}],{usage})];
 let script=cut;
 globalThis.fetch=async input=>{const url=new URL(String(input?.url??input));if(url.host!=='api.individual.githubcopilot.com')throw Error('unexpected request: '+url.host);return new Response([...script.map(item=>JSON.stringify(item)),'[DONE]'].map(line=>'data: '+line+'\n\n').join(''),{status:200,headers:{'content-type':'text/event-stream'}});};
 const ask=async options=>{const runtime=await createRuntime({runtimeDir:root,onEvent:event=>events.push(event)});try{const model={...runtime.getModel('copilot','gemini-4-neon'),id:'kimi-k3',name:'kimi-k3'};assert.equal(model.api,'openai-completions');const result=await runtime.modelRuntime.streamSimple(model,{messages:[{role:'user',content:'hi',timestamp:Date.now()}]},{maxRetries:0,...options}).result();await new Promise(resolve=>setImmediate(resolve));return result;}finally{runtime.close();}};
 const tails=()=>events.filter(event=>event.phase==='stream_tail');
 let observed=0;const failed=await ask({onProviderStreamEvent:()=>{observed++;}});
 assert.equal(failed.stopReason,'error');assert.equal(failed.errorMessage,'Stream ended without finish_reason');assert.equal(observed,2,'the caller still sees every event');
 assert.equal(tails().length,1);const [{type,provider,model,errorMessage,events:count,tail}]=tails();
 assert.deepEqual({type,provider,model,errorMessage,count},{type:'provider_transport',provider:'github-copilot',model:'kimi-k3',errorMessage:'Stream ended without finish_reason',count:2});
 assert.equal(tail[0].choices[0].delta.reasoning_text,'r'.repeat(400)+'…(+600자)');assert.equal(tail[0].choices[0].finish_reason,null);assert.deepEqual(tail[1].choices,[]);assert.deepEqual(tail[1].usage,usage);
 script=whole;assert.equal((await ask()).stopReason,'stop');assert.equal(tails().length,1,'nothing is added for a response that ended normally');
});

test('worker and Pi host send no provider requests while idle, even though Pi now warms caches between runs by default',()=>{
 // Pi 1.5.1부터 기본값은 쉬는 동안에도 요청을 보내는 'idle'이다. ADE는 실행 중에만 보내는 이전 동작을 지정한다.
 assert.equal(SettingsManager.inMemory({}).getCacheWarmingMode(),'idle');
 assert.equal(SettingsManager.inMemory({cacheWarming:'streaming'}).getCacheWarmingMode(),'streaming');
 for(const file of ['worker.mjs','pi-host.mjs'])assert.match(fs.readFileSync(new URL('../src/'+file,import.meta.url),'utf8'),/SettingsManager\.inMemory\(\{[\s\S]{0,600}?cacheWarming:'streaming'/);
});
