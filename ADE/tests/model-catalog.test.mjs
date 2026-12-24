// 모델 선택자에 나오는 목록: Pi의 내장 목록에 ADE가 더한 모델이 함께 보이는지.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SharedCredentialStore,createRuntime,listProviderModels,extraModelsPath,newestFirst} from '../src/model-runtime.mjs';

// 목록은 연결마다 Pi가 쓸 수 있다고 보는 모델이라 자격이 있어야 나온다. 이 PC의 로그인 대신 가짜 자격을 둔 임시 런타임을 쓴다.
// GPT는 ChatGPT 로그인(만료 먼 가짜), Gemini는 서비스 계정 키 파일과 프로젝트, Claude는 API 키. Copilot은 로그인이 없어 목록이 비고, 계정의 모델 검사는 따로 로그인을 둔다.
const catalogRuntime=fs.mkdtempSync(path.join(os.tmpdir(),'ade-catalog-'));
const serviceAccount=path.join(catalogRuntime,'service-account.json');fs.writeFileSync(serviceAccount,JSON.stringify({type:'service_account',project_id:'fixture-project'}));
fs.writeFileSync(path.join(catalogRuntime,'pi-auth.json'),JSON.stringify({'openai-codex':{type:'oauth',access:'fixture',refresh:'fixture',expires:Date.now()+86400000,accountId:'fixture'}}));
const saved=Object.fromEntries(['GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_CLOUD_PROJECT','ANTHROPIC_API_KEY'].map(name=>[name,process.env[name]]));
Object.assign(process.env,{GOOGLE_APPLICATION_CREDENTIALS:serviceAccount,GOOGLE_CLOUD_PROJECT:'fixture-project',ANTHROPIC_API_KEY:'fixture-key-not-real'});
test.after(()=>{for(const [name,value] of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}fs.rmSync(catalogRuntime,{recursive:true,force:true});});
const catalogModels=()=>listProviderModels({runtimeFactory:()=>createRuntime({runtimeDir:catalogRuntime})});

test('Gemini 4 Carbon is offered next to the built-in Gemini models, with the levels the model supports',async()=>{
 const gemini=(await catalogModels()).find(provider=>provider.id==='gemini');
 const carbon=gemini.models.find(model=>model.id==='gemini-4-carbon'),argon=gemini.models.find(model=>model.id==='gemini-4-argon');
 assert.deepEqual({name:carbon.name,levels:carbon.thinkingLevels},{name:'Gemini 4 Carbon',levels:['low','medium','high']});
 // 더한 모델 때문에 내장 모델이 빠지거나 기본 모델이 바뀌지 않는다.
 assert.ok(argon);assert.equal(gemini.defaultModel,'gemini-4-argon');assert.ok(gemini.models.length>=14);
 assert.equal(new Set(gemini.models.map(model=>model.id)).size,gemini.models.length,'no model is listed twice');
});

test('the added model resolves to a Vertex model and the other providers are untouched',async()=>{
 const runtime=await createRuntime({runtimeDir:catalogRuntime});
 try{
  const carbon=runtime.getModel('gemini','gemini-4-carbon'),argon=runtime.getModel('gemini','gemini-4-argon');
  assert.equal(carbon.provider,'google-vertex');assert.equal(carbon.api,argon.api);assert.equal(carbon.baseUrl,argon.baseUrl);assert.equal(carbon.reasoning,true);
  assert.throws(()=>runtime.getModel('gemini','gemini-4-unknown'),/MODEL_NOT_IN_CATALOG/);
  assert.equal(runtime.getModel('gpt').id,'gpt-6-astra');assert.equal(runtime.getModel('claude').id,'claude-opus-5-5');
 }finally{runtime.close();}
});

test('the extra model file is valid and only adds models to providers ADE already uses',()=>{
 const extra=JSON.parse(fs.readFileSync(extraModelsPath,'utf8'));
 const prefixes={'google-vertex':/^gemini-/,'openai-codex':/^gpt-/,'github-copilot':/^(gemini|gpt|claude|mai-code)-/};
 for(const [provider,{models=[],modelOverrides={}}] of Object.entries(extra.providers)){
  assert.ok(prefixes[provider],provider);
  for(const model of models){
   assert.match(model.id,prefixes[provider]);assert.ok(model.name);
   for(const key of ['input','output','cacheRead','cacheWrite'])assert.equal(typeof model.cost[key],'number',model.id+' cost.'+key);
  }
  // Pi는 모르는 ID의 modelOverrides를 말없이 버린다. 내장 목록에서 ID가 바뀌거나 빠지면 여기서 드러난다.
  const builtIn=new Set(Object.values(JSON.parse(fs.readFileSync(new URL(`../node_modules/@earendil-works/pi-ai/dist/providers/data/${provider}.json`,import.meta.url),'utf8'))).flatMap(group=>Object.values(group).map(model=>model.id)));
  for(const id of Object.keys(modelOverrides))assert.ok(builtIn.has(id),`${provider}/${id} override has no built-in model`);
 }
});

test('only Gemini 4 Hydrogen and Neon and the added Gemini Helium offer xhigh on Vertex, and none offers max',async()=>{
 // xhigh는 Pi 1.6.1부터 Google 어댑터가 보내고 Vertex가 받는 것을 세 모델에서 실제 요청으로 확인했다(Helium은 1.11.0). 다른 모델이 xhigh나 max를 내세우면 Vertex에서 확인한 적 없는 수준이다.
 const gemini=(await catalogModels()).find(provider=>provider.id==='gemini');
 assert.deepEqual(gemini.models.filter(model=>model.thinkingLevels.includes('xhigh')).map(model=>model.id).sort(),['gemini-4-hydrogen','gemini-4-neon','gemini-helium']);
 assert.deepEqual(gemini.models.filter(model=>model.thinkingLevels.includes('max')).map(model=>model.id),[]);
});

test('Gemini 4 Hydrogen and Neon and GPT-6.2 Astra and Sol and GPT-6.3 Astra are offered, Claude Fable 5.2 stays listed, and the defaults do not move',async()=>{
 const catalog=await catalogModels(),group=id=>catalog.find(provider=>provider.id===id),levels=(provider,id)=>group(provider).models.find(model=>model.id===id)?.thinkingLevels;
 // Gemini 4 계열은 minimal을 받지 않는다(실제 요청으로 확인).
 for(const id of ['gemini-4-hydrogen','gemini-4-neon'])assert.deepEqual(levels('gemini',id),['low','medium','high','xhigh'],id);
 for(const id of ['gpt-6.2-astra','gpt-6.2-sol','gpt-6.3-astra'])assert.deepEqual(levels('gpt',id),levels('gpt','gpt-6.1-sol'),id);
 assert.ok(levels('claude','claude-fable-5-2')?.includes('medium'));
 for(const id of ['claude-opus-5-6','claude-sonnet-5-6'])assert.deepEqual(levels('claude',id),['low','medium','high','xhigh','max'],id);
 // 연결 목록(검사 설정)의 순서와 기본 모델이다.
 assert.deepEqual(catalog.map(provider=>provider.defaultModel),['gpt-6-astra','gemini-4-argon','claude-opus-5-5','gpt-6.1-sol']);
 for(const provider of catalog)assert.equal(new Set(provider.models.map(model=>model.id)).size,provider.models.length,provider.id+' lists no model twice');
 const runtime=await createRuntime({runtimeDir:catalogRuntime});
 try{
  // Codex의 창은 Copilot(105만)보다 작다. Copilot에서 Codex로 넘길 때 이 창에 드는지를 본다.
  // Pi 1.11.0부터 추론을 수준으로 보낼지는 모델 ID보다 이 값이 먼저다. budget으로 바뀌면 고른 수준이 토큰 예산으로 나간다.
  for(const {id} of catalog.find(provider=>provider.id==='gemini').models)assert.equal(runtime.getModel('gemini',id).compat?.thinkingConfig,'level',id);
  for(const [id,window] of [['gpt-6.2-astra',272000],['gpt-6.2-sol',500000],['gpt-6.3-astra',272000]])assert.equal(runtime.getModel('gpt',id).contextWindow,window,id);
 }finally{runtime.close();}
});

test('Gemini Helium, which Pi does not list for Vertex yet, resolves on the Gemini connection and sends thinking as a level',async()=>{
 const runtime=await createRuntime({runtimeDir:catalogRuntime});
 try{
  const helium=runtime.getModel('gemini','gemini-helium'),neon=runtime.getModel('gemini','gemini-4-neon');
  assert.deepEqual([helium.provider,helium.api,helium.baseUrl],[neon.provider,neon.api,neon.baseUrl]);
  // ID에 버전이 없어 Pi가 ID로는 판정하지 못하는 값들이다.
  assert.equal(helium.compat?.thinkingConfig,'level');assert.equal(helium.compat?.requiresToolCallId,true);
  assert.equal(helium.contextWindow,1048576);
 }finally{runtime.close();}
 const listed=(await catalogModels()).find(provider=>provider.id==='gemini').models.find(model=>model.id==='gemini-helium');
 assert.deepEqual(listed.thinkingLevels,['minimal','low','medium','high','xhigh']);
});

test('newer models come first, so the model list shows Gemini 4 Carbon right under the default without scrolling',async()=>{
 const ids=list=>newestFirst(list.map(id=>({id}))).map(model=>model.id);
 // 버전 숫자가 큰 것부터. 같은 버전은 원래 순서, 날짜가 붙은 ID는 날짜를 버전으로 치지 않는다.
 assert.deepEqual(ids(['gemini-2.5-pro','gemini-3-flash-preview','gemini-3.8-flash','gemini-4-argon','gemini-3.1-pro-preview','gemini-4-carbon']),
  ['gemini-4-argon','gemini-4-carbon','gemini-3.8-flash','gemini-3.1-pro-preview','gemini-3-flash-preview','gemini-2.5-pro']);
 assert.deepEqual(ids(['claude-opus-4-5-20251101','claude-opus-5','claude-haiku-4-5','claude-opus-5-5','gpt-6-astra','gpt-6.1-sol']),
  ['gpt-6.1-sol','gpt-6-astra','claude-opus-5-5','claude-opus-5','claude-opus-4-5-20251101','claude-haiku-4-5']);
 // 모델을 고르는 곳(/model, /triad models)이 읽는 목록: 기본 모델 다음이 더한 Gemini 4 모델들이고 한 화면(여섯 줄) 안에 든다.
 const catalog=await catalogModels(),listed=id=>catalog.find(provider=>provider.id===id).models.map(model=>model.id);
 assert.deepEqual(listed('gemini').slice(0,5),['gemini-4-argon','gemini-4-carbon','gemini-4-hydrogen','gemini-4-neon','gemini-3.8-flash']);
 assert.equal(listed('gemini').length,15);assert.ok(listed('gemini').includes('gemini-helium'));
 // Claude 목록: 새 5.6 둘이 맨 위에 오지만 기본 모델은 그대로 claude-opus-5-5다(위 검사).
 assert.deepEqual(listed('claude').slice(0,2).sort(),['claude-opus-5-6','claude-sonnet-5-6']);
 // GPT 목록: GPT-6.3 Astra가 맨 위, 그 아래 GPT-6.2 둘이다.
 assert.equal(listed('gpt')[0],'gpt-6.3-astra');
 assert.deepEqual(listed('gpt').slice(1,3).sort(),['gpt-6.2-astra','gpt-6.2-sol']);
});

test('the Copilot models Pi does not list yet are offered once the account has them, and none of them duplicates a built-in one',async t=>{
 const extra=JSON.parse(fs.readFileSync(extraModelsPath,'utf8')).providers,added=extra['github-copilot'].models;
 // Pi가 내장 목록에 넣은 모델은 추가 파일에서 지운다. 이 검사가 그 시점을 알려 준다.
 for(const [provider,{models=[]}] of Object.entries(extra)){
  const builtIn=JSON.parse(fs.readFileSync(new URL(`../node_modules/@earendil-works/pi-ai/dist/providers/data/${provider}.json`,import.meta.url),'utf8'));
  const known=new Set(Object.values(builtIn).flatMap(group=>Object.values(group).map(model=>model.id)));
  assert.deepEqual(models.map(model=>model.id).filter(id=>known.has(id)),[],provider+' already built in');
 }
 for(const model of added){assert.ok(['openai-completions','openai-responses','anthropic-messages'].includes(model.api),model.id);assert.match(model.baseUrl,/^https:\/\/api\.individual\.githubcopilot\.com$/,model.id);assert.equal(model.headers['Copilot-Integration-Id'],'vscode-chat',model.id);assert.ok(model.contextWindow>=200000&&model.maxTokens>=32000,model.id);}
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-copilot-extra-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 await new SharedCredentialStore({runtimeDir:root}).modify('github-copilot',async()=>({type:'oauth',refresh:'fake',access:'tid=fake;proxy-ep=proxy.individual.githubcopilot.com',expires:Date.now()+3600_000,availableModelIds:[...added.map(model=>model.id),'gemini-4-neon']}));
 const copilot=(await listProviderModels({runtimeFactory:()=>createRuntime({runtimeDir:root})})).find(provider=>provider.id==='copilot');
 assert.deepEqual(copilot.models.map(model=>model.id).sort(),[...added.map(model=>model.id),'gemini-4-neon'].sort());
 assert.equal(copilot.models.find(model=>model.id==='claude-opus-4.8-fast').name,'Claude Opus 4.8 (fast mode)');assert.ok(copilot.models.every(model=>model.thinkingLevels.length>0));
});
