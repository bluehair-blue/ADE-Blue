import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {buildReviewRequest,readReviewFiles,runReview,main,parseReviewArgs,routeText,MAX_SOURCE_CHARS,MAX_TOTAL_CHARS,RETRY_DELAYS_MS,REVIEW_SYSTEM_PROMPT,USAGE} from '../scripts/review-secretary.mjs';

const ok=text=>({stopReason:'stop',content:[{type:'thinking',thinking:'숨은 추론'},{type:'text',text}],usage:{input:10,output:5}});
const failed=errorMessage=>({stopReason:'error',content:[],errorMessage,usage:{input:0,output:0}});

// routes: 호출마다 런타임이 알릴 경로 이벤트(없으면 알리지 않는다).
function fakeRuntime(responses,routes=[]){
 const state={calls:[],models:[],closed:0};
 const factory=async({onEvent=()=>{}}={})=>({
  getModel:(provider,id)=>{state.models.push([provider,id]);return {provider,id};},
  modelRuntime:{streamSimple:(model,context,options)=>{state.calls.push({model,context,options});const route=routes[state.calls.length-1];if(route)onEvent({type:'provider_route',...route});const next=responses[Math.min(state.calls.length-1,responses.length-1)];return {result:async()=>next};}},
  close:()=>{state.closed++;},
 });
 return {state,factory};
}
const request={systemPrompt:REVIEW_SYSTEM_PROMPT,userMessage:'검토 요청:\n테스트'};
function sink(){const chunks=[];return {write:value=>{chunks.push(String(value));return true;},get text(){return chunks.join('');}};}
const pipedInput=text=>Object.assign(Readable.from(text?[Buffer.from(text)]:[]),{isTTY:false});
function tempDir(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-review-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}

test('request carries the ask, numbered files under their paths, and piped input',()=>{
 const {systemPrompt,userMessage,truncations}=buildReviewRequest({ask:'경계 조건을 봐 줘',files:[{path:'src\\a.mjs',text:'const a=1;\r\nconst b=2;\n'}],piped:'diff --git a/x b/x\n+added\n'});
 assert.equal(systemPrompt,REVIEW_SYSTEM_PROMPT);assert.match(systemPrompt,/확인 못 함/);assert.match(systemPrompt,/한국어/);
 assert.match(userMessage,/^검토 요청:\n경계 조건을 봐 줘/);
 assert.match(userMessage,/=== src\/a\.mjs \(2줄\) ===\n1\| const a=1;\n2\| const b=2;/);
 assert.match(userMessage,/=== 표준 입력 \(2줄\) ===\n1\| diff --git a\/x b\/x\n2\| \+added/);
 assert.deepEqual(truncations,[]);
 assert.match(buildReviewRequest({ask:'질문만'}).userMessage,/자료: 없음/);
});

test('oversized material is cut by line and the cut is recorded in place',()=>{
 const line='x'.repeat(99);const big=Array.from({length:Math.ceil(MAX_SOURCE_CHARS/100)+500},()=>line).join('\n');
 const one=buildReviewRequest({ask:'q',files:[{path:'big.txt',text:big}]});
 assert.equal(one.truncations.length,1);assert.equal(one.truncations[0].reason,'자료 하나 상한');assert.ok(one.truncations[0].keptLines<one.truncations[0].totalLines);
 assert.match(one.userMessage,/\[잘림: 전체 \d+줄 중 \d+줄까지 온전히 넣음/);assert.ok(one.userMessage.length<MAX_SOURCE_CHARS+1000);
 const many=buildReviewRequest({ask:'q',files:Array.from({length:4},(_,i)=>({path:`f${i}.txt`,text:big}))});
 assert.ok(many.userMessage.length<MAX_TOTAL_CHARS+5000);assert.equal(many.truncations.at(-1).reason,'전체 상한');
 const minified=buildReviewRequest({ask:'q',files:[{path:'min.json',text:'{'+'"k":1,'.repeat(MAX_SOURCE_CHARS)+'}'}]});
 assert.match(minified.userMessage,/1\| \{"k":1/);assert.match(minified.userMessage,/1번째 줄은 앞부분만/);
});

test('missing, directory, and binary files are errors rather than silently skipped',t=>{
 const root=tempDir(t);fs.writeFileSync(path.join(root,'bin.dat'),Buffer.from([1,0,2]));fs.writeFileSync(path.join(root,'latin.txt'),Buffer.from([0xe9,0x41]));fs.writeFileSync(path.join(root,'ok.txt'),'안녕\n');
 assert.equal(readReviewFiles([path.join(root,'ok.txt')])[0].text,'안녕\n');
 for(const name of ['none.txt','.','bin.dat','latin.txt'])assert.throws(()=>readReviewFiles([path.join(root,name)]),{code:'REVIEW_INPUT'});
});

test('defaults go to gemini/gemini-4-neon at high and arguments change them',async()=>{
 const defaults=parseReviewArgs(['--ask','q']);assert.deepEqual([defaults.provider,defaults.model,defaults.thinking],['gemini','gemini-4-neon','high']);
 const {state,factory}=fakeRuntime([ok('결론: 문제 없음')]);
 const result=await runReview({request,runtimeFactory:factory,sleep:async()=>{}});
 assert.deepEqual(state.models,[['gemini','gemini-4-neon']]);assert.equal(state.calls[0].options.reasoning,'high');assert.equal(state.calls[0].options.maxRetries,0);
 assert.deepEqual(state.calls[0].context.tools,[]);assert.equal(state.calls[0].context.messages[0].content,request.userMessage);assert.equal(state.calls[0].context.systemPrompt,REVIEW_SYSTEM_PROMPT);
 assert.equal(result.text,'결론: 문제 없음');assert.equal(result.retries,0);assert.deepEqual(result.usage,{input:10,output:5});assert.equal(state.closed,1);
 const changed=parseReviewArgs(['--ask','q','--model','gpt/gpt-5.5','--thinking','low']);assert.deepEqual([changed.provider,changed.model,changed.thinking],['gpt','gpt-5.5','low']);
 const other=fakeRuntime([ok('x')]);await runReview({request,provider:changed.provider,model:changed.model,thinking:changed.thinking,runtimeFactory:other.factory});
 assert.deepEqual(other.state.models,[['gpt','gpt-5.5']]);assert.equal(other.state.calls[0].options.reasoning,'low');
 assert.throws(()=>parseReviewArgs(['--ask','q','--thinking','huge']),{code:'REVIEW_INPUT'});assert.throws(()=>parseReviewArgs(['--ask','q','--model','gemini']),{code:'REVIEW_INPUT'});
});

test('429-style failures are retried with growing waits; more than three fails',async()=>{
 const waits=[],logs=[];
 const recovering=fakeRuntime([failed('429 RESOURCE_EXHAUSTED: Resource exhausted, please try again later.'),failed('503 Service Unavailable'),ok('결론: 하나 있음')]);
 const result=await runReview({request,runtimeFactory:recovering.factory,sleep:async ms=>{waits.push(ms);},log:message=>logs.push(message)});
 assert.equal(result.text,'결론: 하나 있음');assert.equal(result.retries,2);assert.deepEqual(waits,RETRY_DELAYS_MS.slice(0,2));assert.equal(recovering.state.calls.length,3);assert.equal(recovering.state.closed,1);
 assert.equal(logs.length,2);assert.match(logs[0],/10초 기다린 뒤 다시 보냅니다\(1\/3\)/);
 const exhausted=fakeRuntime([failed('The model is overloaded. Please try again later.')]);const exhaustedWaits=[];
 await assert.rejects(runReview({request,runtimeFactory:exhausted.factory,sleep:async ms=>{exhaustedWaits.push(ms);},log:()=>{}}),error=>error.code==='REVIEW_FAILED'&&error.retries===3&&/재시도 3번 뒤 실패/.test(error.message));
 assert.equal(exhausted.state.calls.length,4);assert.deepEqual(exhaustedWaits,RETRY_DELAYS_MS);assert.equal(exhausted.state.closed,1);
});

test('authentication and other failures end immediately without retry',async()=>{
 for(const message of ['401 UNAUTHENTICATED: Request had invalid authentication credentials.','403 PERMISSION_DENIED','400 INVALID_ARGUMENT: bad request']){
  const {state,factory}=fakeRuntime([failed(message),ok('never')]);let slept=false;
  await assert.rejects(runReview({request,runtimeFactory:factory,sleep:async()=>{slept=true;},log:()=>{}}),error=>error.code==='REVIEW_FAILED'&&error.retries===0&&error.message===message);
  assert.equal(state.calls.length,1);assert.equal(slept,false);assert.equal(state.closed,1);
 }
});

test('runtime is closed even when model lookup throws',async()=>{
 let closed=0;const factory=async()=>({getModel:()=>{throw new Error('MODEL_NOT_IN_CATALOG');},modelRuntime:{},close:()=>{closed++;}});
 await assert.rejects(runReview({request,runtimeFactory:factory}),/MODEL_NOT_IN_CATALOG/);assert.equal(closed,1);
});

test('CLI writes review to stdout, metadata and cut answer to stderr',async t=>{
 const root=tempDir(t),file=path.join(root,'plan.md');fs.writeFileSync(file,'1단계\n2단계\n');
 const {state,factory}=fakeRuntime([{stopReason:'length',content:[{type:'text',text:'결론: 위험 둘'}],usage:{input:7,output:9}}]);
 const stdout=sink(),stderr=sink();
 const code=await main(['--ask','빠진 경우','--file',file],{stdin:pipedInput('+diff line\n'),stdout,stderr,runtimeFactory:factory,sleep:async()=>{}});
 assert.equal(code,0);assert.equal(stdout.text,'결론: 위험 둘\n');
 const sent=state.calls[0].context.messages[0].content;assert.ok(sent.includes(`=== ${file.replaceAll('\\','/')} (2줄) ===\n1| 1단계`));assert.match(sent,/=== 표준 입력 \(1줄\) ===\n1\| \+diff line/);
 assert.match(stderr.text,/gemini\/gemini-4-neon · 경로 기존 연결 직접 · 추론 high · [\d.]+초 · 재시도 0번 · usage \{"input":7,"output":9\}/);assert.match(stderr.text,/stopReason=length/);assert.equal(state.closed,1);
});

test('with AGY first, its answer ends the review without opening the runtime, and a refusal is reported before the usual connection answers',async()=>{
 const asked=[],answered=fakeRuntime([ok('never')]);let opened=0;
 const stdout=sink(),stderr=sink();
 const code=await main(['--ask','빠진 경우'],{stdin:pipedInput('+diff line\n'),stdout,stderr,runtimeFactory:async options=>{opened++;return answered.factory(options);},
  agyFirst:async input=>{asked.push(input);return {status:'ok',model:'gemini-4-neon-high',text:'결론: AGY가 봄',usage:{input_tokens:9,output_tokens:3}};}});
 assert.equal(code,0);assert.equal(stdout.text,'결론: AGY가 봄\n');assert.equal(opened,0);
 assert.deepEqual([asked[0].provider,asked[0].model,asked[0].thinking],['google-vertex','gemini-4-neon','high'],'the connection id is resolved to its provider');assert.ok(asked[0].prompt.startsWith(REVIEW_SYSTEM_PROMPT+'\n\n검토 요청:\n빠진 경우'));assert.match(asked[0].prompt,/1\| \+diff line/);
 assert.match(stderr.text,/^검토 비서: AGY 구독\/gemini-4-neon-high · 추론 high · [\d.]+초 · usage \{"input_tokens":9,"output_tokens":3\}\n$/);
 const fallback=fakeRuntime([ok('결론: 기존 연결이 봄')]),out=sink(),err=sink();
 assert.equal(await main(['--ask','q'],{stdin:pipedInput(''),stdout:out,stderr:err,runtimeFactory:fallback.factory,agyFirst:async()=>({status:'exhausted',model:'gemini-4-neon-high',recheckAt:Date.now()+3600_000,message:'RESOURCE_EXHAUSTED (code 429)'})}),0);
 assert.equal(out.text,'결론: 기존 연결이 봄\n');assert.equal(fallback.state.calls.length,1);
 assert.match(err.text,/^검토 비서: AGY 한도 소진 · 기존 연결 사용 · .+에 다시 확인 \(RESOURCE_EXHAUSTED \(code 429\)\)\n검토 비서: gemini\/gemini-4-neon · 경로 기존 연결 직접/);
 // AGY 쪽에서 예외가 나도 기존 연결이 답하고, 여러 줄 오류는 한 줄로 알린다.
 const thrown=fakeRuntime([ok('결론: 넘어옴')]),thrownOut=sink(),thrownErr=sink();
 assert.equal(await main(['--ask','q'],{stdin:pipedInput(''),stdout:thrownOut,stderr:thrownErr,runtimeFactory:thrown.factory,agyFirst:async()=>{throw new Error('quota file\nlocked');}}),0);
 assert.equal(thrownOut.text,'결론: 넘어옴\n');assert.match(thrownErr.text,/^검토 비서: AGY 오류 · 기존 연결 사용 \(quota file locked\)\n/);
 const withDenied=sink();await main(['--ask','q'],{stdin:pipedInput(''),stdout:sink(),stderr:withDenied,agyFirst:async()=>({status:'ok',model:'gemini-4-neon-high',text:'답',usage:{},deniedActions:['ReadFile']})});assert.match(withDenied.text,/초 · 거절된 도구 ReadFile · usage/);
 // 설정에서 켜지 않으면 AGY를 찾지도 알리지도 않는다(검사 설정에는 routing.agyFirst가 없다).
 const plain=sink();await main(['--ask','q'],{stdin:pipedInput(''),stdout:sink(),stderr:plain,runtimeFactory:fakeRuntime([ok('x')]).factory});assert.doesNotMatch(plain.text,/AGY/);
});

test('with Claude CLI first, a Claude review answers on the subscription, and a failed login is named before the usual connection answers',async()=>{
 const asked=[];let opened=0;
 const stdout=sink(),stderr=sink();
 const code=await main(['--ask','경계 조건','--model','claude/claude-fable-5-2'],{stdin:pipedInput('+diff line\n'),stdout,stderr,runtimeFactory:async options=>{opened++;return fakeRuntime([ok('never')]).factory(options);},
  claudeCliFirst:async input=>{asked.push(input);return {status:'ok',model:'claude-fable-5-2',text:'결론: CLI가 봄',usage:{input_tokens:20,output_tokens:4},weeklyRemaining:0.62};}});
 assert.equal(code,0);assert.equal(stdout.text,'결론: CLI가 봄\n');assert.equal(opened,0);
 assert.deepEqual([asked[0].provider,asked[0].model,asked[0].thinking],['anthropic','claude-fable-5-2','high'],'the connection id is resolved to its provider');
 assert.equal(asked[0].systemPrompt,REVIEW_SYSTEM_PROMPT,'the CLI takes the reviewer rules as its system prompt');assert.match(asked[0].prompt,/^검토 요청:\n경계 조건/);assert.match(asked[0].prompt,/1\| \+diff line/);
 assert.match(stderr.text,/^검토 비서: Claude CLI 구독\/claude-fable-5-2 · 추론 high · [\d.]+초 · 주간 잔여 62% · usage \{"input_tokens":20,"output_tokens":4\}\n$/);
 const fallback=fakeRuntime([ok('결론: 기존 연결이 봄')]),out=sink(),err=sink();
 assert.equal(await main(['--ask','q','--model','claude/claude-fable-5-2'],{stdin:pipedInput(''),stdout:out,stderr:err,runtimeFactory:fallback.factory,
  claudeCliFirst:async()=>({status:'logged_out',model:'claude-fable-5-2',message:'Failed to authenticate: this login reached its time limit and cannot be renewed.\nRun `claude auth login`'})}),0);
 assert.equal(out.text,'결론: 기존 연결이 봄\n');assert.deepEqual(fallback.state.models,[['claude','claude-fable-5-2']]);
 assert.match(err.text,/^검토 비서: Claude CLI 로그인 없음 · 기존 연결 사용 \(Failed to authenticate: this login reached its time limit and cannot be renewed\. Run `claude auth login`\)\n검토 비서: claude\/claude-fable-5-2 · 경로 기존 연결 직접/);
 // CLI 쪽에서 예외가 나도 기존 연결이 답한다. 잘린 답은 받은 데까지 내고 알린다.
 const thrown=fakeRuntime([ok('결론: 넘어옴')]),thrownOut=sink(),thrownErr=sink();
 assert.equal(await main(['--ask','q','--model','claude/claude-fable-5-2'],{stdin:pipedInput(''),stdout:thrownOut,stderr:thrownErr,runtimeFactory:thrown.factory,claudeCliFirst:async()=>{throw new Error('quota file locked');}}),0);
 assert.equal(thrownOut.text,'결론: 넘어옴\n');assert.match(thrownErr.text,/^검토 비서: Claude CLI 오류 · 기존 연결 사용 \(quota file locked\)\n/);
 const cutErr=sink();await main(['--ask','q','--model','claude/claude-fable-5-2'],{stdin:pipedInput(''),stdout:sink(),stderr:cutErr,claudeCliFirst:async()=>({status:'ok',model:'claude-fable-5-2',text:'결론: 길',usage:{},truncated:true})});
 assert.match(cutErr.text,/답이 출력 길이 한도에서 잘렸습니다/);
 // 맞는 구독이 실패하면 다음 구독을 시도하지 않고 기존 연결로 간다.
 const afterAgy=[];await main(['--ask','q'],{stdin:pipedInput(''),stdout:sink(),stderr:sink(),runtimeFactory:fakeRuntime([ok('x')]).factory,agyFirst:async()=>({status:'timeout',model:'gemini-4-neon-high',message:'느림'}),claudeCliFirst:async input=>{afterAgy.push(input);return {status:'skipped'};}});
 assert.deepEqual(afterAgy,[]);
 // Gemini 검토는 Claude CLI를 건너뛴다(설정에서 켜도 공급자가 다르면 'skipped').
 const geminiAsked=[];await main(['--ask','q'],{stdin:pipedInput(''),stdout:sink(),stderr:sink(),runtimeFactory:fakeRuntime([ok('x')]).factory,claudeCliFirst:async input=>{geminiAsked.push(input.provider);return {status:'skipped'};}});
 assert.deepEqual(geminiAsked,['google-vertex']);
 // 설정에서 켜지 않으면 Claude CLI를 찾지도 알리지도 않는다(검사 설정에는 routing.claudeCliFirst가 없다).
 const plain=sink();await main(['--ask','q','--model','claude/claude-fable-5-2'],{stdin:pipedInput(''),stdout:sink(),stderr:plain,runtimeFactory:fakeRuntime([ok('x')]).factory});assert.doesNotMatch(plain.text,/Claude CLI/);
});

test('CLI exit codes: usage and input errors are 2, model failure is 1',async t=>{
 const root=tempDir(t);
 for(const argv of [[],['--file','x'],['--ask','q','--unknown'],['--ask','q','--file',path.join(root,'missing.txt')]]){
  const {state,factory}=fakeRuntime([ok('x')]);const stderr=sink();
  assert.equal(await main(argv,{stdin:pipedInput(''),stdout:sink(),stderr,runtimeFactory:factory}),2);assert.ok(stderr.text.trim());assert.equal(state.calls.length,0);
 }
 const noAsk=sink();await main([],{stdin:pipedInput(''),stdout:sink(),stderr:noAsk});assert.match(noAsk.text,/사용법/);
 const {factory}=fakeRuntime([failed('401 UNAUTHENTICATED')]);const stdout=sink(),stderr=sink();
 assert.equal(await main(['--ask','q'],{stdin:pipedInput(''),stdout,stderr,runtimeFactory:factory,sleep:async()=>{}}),1);
 assert.equal(stdout.text,'');assert.match(stderr.text,/검토 비서 실패: 401 UNAUTHENTICATED/);
});

test('the route the request actually took is reported: Copilot, the original connection after Copilot refused, or direct',async()=>{
 const viaCopilot={via:'github-copilot',model:'gemini-4-neon'},recheckAt=Date.now()+3600_000,refused={via:'google-vertex',model:'gemini-4-neon',reason:'copilot_exhausted',recheckAt};
 const copilot=fakeRuntime([ok('x')],[viaCopilot]);assert.deepEqual((await runReview({request,runtimeFactory:copilot.factory})).route,{type:'provider_route',...viaCopilot});
 assert.equal((await runReview({request,runtimeFactory:fakeRuntime([ok('x')]).factory})).route,null);
 // 다시 보낸 요청의 경로가 남는다: 첫 요청은 Copilot으로 나갔다가 실패했고, 다시 보낸 것은 원래 연결로 나갔다.
 const retried=fakeRuntime([failed('503 Service Unavailable'),ok('x')],[viaCopilot,refused]);assert.equal((await runReview({request,runtimeFactory:retried.factory,sleep:async()=>{},log:()=>{}})).route.via,'google-vertex');
 // 다시 보낸 요청이 경로를 알리지 않으면 앞 요청의 경로를 대신 적지 않는다.
 const silent=fakeRuntime([failed('503 Service Unavailable'),ok('x')],[viaCopilot]);assert.equal((await runReview({request,runtimeFactory:silent.factory,sleep:async()=>{},log:()=>{}})).route,null);
 assert.equal(routeText({via:'github-copilot'}),'Copilot 경유');assert.match(routeText(refused),/^Copilot 할당량 소진 · 기존 연결 사용 · .+에 다시 확인$/);assert.equal(routeText(null,'google-vertex'),'기존 연결 직접');assert.equal(routeText(null,'github-copilot'),'Copilot 직접','a model only Copilot has sends no route notice');
 const stderr=sink();assert.equal(await main(['--ask','q'],{stdin:pipedInput(''),stdout:sink(),stderr,runtimeFactory:fakeRuntime([ok('x')],[viaCopilot]).factory}),0);assert.match(stderr.text,/gemini\/gemini-4-neon · 경로 Copilot 경유 · 추론 high/);
});

test('a standard input that stays open and silent is named as the reason for waiting, and a closed one is not',async()=>{
 const {PassThrough}=await import('node:stream');
 const open=Object.assign(new PassThrough(),{isTTY:false}),waiting=sink();
 const pending=main(['--ask','q'],{stdin:open,stdout:sink(),stderr:waiting,runtimeFactory:fakeRuntime([ok('x')]).factory,agyFirst:async()=>({status:'skipped'}),stdinNoticeMs:10});
 await new Promise(resolve=>setTimeout(resolve,60));
 assert.match(waiting.text,/표준 입력이 닫히기를 기다리고 있습니다/);
 open.end();assert.equal(await pending,0);
 assert.equal(waiting.text.match(/표준 입력이 닫히기를/g).length,1,'said once');
 const closed=sink();
 assert.equal(await main(['--ask','q'],{stdin:pipedInput(''),stdout:sink(),stderr:closed,runtimeFactory:fakeRuntime([ok('x')]).factory,agyFirst:async()=>({status:'skipped'}),stdinNoticeMs:10}),0);
 assert.doesNotMatch(closed.text,/표준 입력/);
});

test('Claude Fable 5.2 xhigh/max blocks paid Anthropic API fallback when Claude CLI cannot answer, while Opus/Fable high still fall back',async t=>{
 const skipAgy=async()=>({status:'skipped'});
 for(const [label,argv,cliResult] of [
  ['exhausted xhigh',['--ask','q','--model','claude/claude-fable-5-2','--thinking','xhigh'],async()=>({status:'exhausted',model:'claude-fable-5-2',recheckAt:Date.now()+3600_000,message:'429 rate limit'})],
  ['reserve_low xhigh',['--ask','q','--model','claude/claude-fable-5-2','--thinking','xhigh'],async()=>({status:'reserve_low',model:'claude-fable-5-2',remaining:0.04,recheckAt:Date.now()+3600_000})],
  ['logged_out xhigh',['--ask','q','--model','claude/claude-fable-5-2','--thinking','xhigh'],async()=>({status:'logged_out',model:'claude-fable-5-2',message:'Run claude auth login'})],
  ['missing xhigh',['--ask','q','--model','anthropic/claude-fable-5-2','--thinking','xhigh'],async()=>({status:'missing',model:'claude-fable-5-2',message:'실행 파일을 찾지 못했습니다.'})],
  ['thrown max',['--ask','q','--model','claude/claude-fable-5-2','--thinking','max'],async()=>{throw new Error('quota file locked');}],
 ]){
  let opened=0;
  const stdout=sink(),stderr=sink();
  const code=await main(argv,{stdin:pipedInput(''),stdout,stderr,runtimeFactory:async options=>{opened++;return fakeRuntime([ok('never')]).factory(options);},agyFirst:skipAgy,claudeCliFirst:cliResult});
  assert.equal(code,1,label);
  assert.equal(opened,0,`${label}: runtimeFactory must never open for paid API fallback`);
  assert.equal(stdout.text,'',label);
  assert.match(stderr.text,/검토 비서 실패: .+유료 API 폴백 차단/,label);
 }

 // 실제 tryClaudeCliFirst와 연동: 5% 미만(4%) 기록 시 runReview를 열지 않고 차단
 const {tryClaudeCliFirst}=await import('../src/claude-cli.mjs');
 const quotaDir=tempDir(t),fixedNow=1_797_000_000_000;
 fs.writeFileSync(path.join(quotaDir,'claude-quota.json'),JSON.stringify({weekly:{utilization:0.96,remaining:0.04,resetAt:fixedNow+3_600_000},checkedAt:fixedNow}));
 let realOpened=0;
 const realErr=sink();
 const realCode=await main(['--ask','q','--model','claude/claude-fable-5-2','--thinking','xhigh'],{
  stdin:pipedInput(''),stdout:sink(),stderr:realErr,
  runtimeFactory:async options=>{realOpened++;return fakeRuntime([ok('never')]).factory(options);},
  agyFirst:skipAgy,
  claudeCliFirst:input=>tryClaudeCliFirst({enabled:true,exe:'claude.exe',runtimeDir:quotaDir,reserveRatio:0.05,now:()=>fixedNow,run:async()=>{throw new Error('should not spawn');},...input}),
 });
 assert.equal(realCode,1);
 assert.equal(realOpened,0);
 assert.match(realErr.text,/Claude CLI 주간 잔여 4% · 유료 API 폴백 차단/);

 // Opus 5.5 high 및 Fable 5.2 high는 CLI 소진 시 기존 연결 폴백 허용
 for(const [label,modelArg] of [['opus high','claude/claude-opus-5-5'],['fable high','claude/claude-fable-5-2']]){
  const fallback=fakeRuntime([ok(`결론: ${label} 폴백`)]),out=sink(),err=sink();
  assert.equal(await main(['--ask','q','--model',modelArg,'--thinking','high'],{stdin:pipedInput(''),stdout:out,stderr:err,runtimeFactory:fallback.factory,agyFirst:skipAgy,claudeCliFirst:async()=>({status:'exhausted',model:modelArg.split('/')[1],message:'429'})}),0,label);
  assert.equal(out.text,`결론: ${label} 폴백\n`,label);
  assert.equal(fallback.state.calls.length,1,label);
 }
});

test('Opus 5.5 xhigh review falls back from Claude CLI to AGY(3p) before opening the runtime, while Fable xhigh skips AGY(3p) and blocks paid API',async()=>{
 const skipAgy=async()=>({status:'skipped'});
 // 1) Claude CLI 실패 → AGY(3p) 성공: runtimeFactory를 열지 않고 답을 낸다.
 let opened=0;
 const agy3pAsked=[],out=sink(),err=sink();
 const code=await main(['--ask','핵심 점검','--model','claude/claude-opus-5-5','--thinking','xhigh'],{
  stdin:pipedInput(''),stdout:out,stderr:err,
  runtimeFactory:async options=>{opened++;return fakeRuntime([ok('never')]).factory(options);},
  agyFirst:skipAgy,
  claudeCliFirst:async()=>({status:'exhausted',model:'claude-opus-5-5',message:'429 rate limit'}),
  agy3pFirst:async input=>{agy3pAsked.push(input);return {status:'ok',model:'claude-opus-5-5-high',thinking:'high',text:'결론: AGY 3p가 봄',usage:{input_tokens:10,output_tokens:5}};},
 });
 assert.equal(code,0);
 assert.equal(opened,0);
 assert.equal(out.text,'결론: AGY 3p가 봄\n');
 assert.deepEqual([agy3pAsked[0].provider,agy3pAsked[0].model,agy3pAsked[0].thinking],['anthropic','claude-opus-5-5','xhigh']);
 assert.match(err.text,/Claude CLI 한도 소진 · AGY\(3p\) 구독으로 전환/);
 assert.match(err.text,/AGY\(3p\) 구독\/claude-opus-5-5-high · 추론 xhigh→high/);

 // 2) Claude CLI와 AGY(3p) 모두 실패하면 기존 연결로 넘긴다.
 const fallback=fakeRuntime([ok('결론: API 폴백')]),out2=sink(),err2=sink();
 const code2=await main(['--ask','핵심 점검','--model','claude/claude-opus-5-5','--thinking','xhigh'],{
  stdin:pipedInput(''),stdout:out2,stderr:err2,
  runtimeFactory:fallback.factory,
  agyFirst:skipAgy,
  claudeCliFirst:async()=>({status:'exhausted',model:'claude-opus-5-5',message:'429 cli'}),
  agy3pFirst:async()=>({status:'five_hour_low',model:'claude-opus-5-5-high',remaining:0.04,message:'3p low'}),
 });
 assert.equal(code2,0);
 assert.equal(out2.text,'결론: API 폴백\n');
 assert.equal(fallback.state.calls.length,1);
 assert.match(err2.text,/Claude CLI 한도 소진/);
 assert.match(err2.text,/AGY 5시간 잔여 4%/);
});

test('Opus and Sonnet 5.6 reviews skip AGY 3p and use the Anthropic connection when Claude CLI cannot answer',async t=>{
 const {tryAgy3pReview}=await import('../src/agy-cli.mjs');
 const quotaDir=tempDir(t);
 for(const [model,thinking] of [['claude-opus-5-6','low'],['claude-opus-5-6','medium'],['claude-opus-5-6','high'],['claude-opus-5-6','xhigh'],['claude-sonnet-5-6','medium']]){
  const label=`${model} ${thinking}`,fallback=fakeRuntime([ok('결론: API 폴백')]),out=sink(),err=sink();
  const code=await main(['--ask','q','--model',`claude/${model}`,'--thinking',thinking],{
   stdin:pipedInput(''),stdout:out,stderr:err,runtimeFactory:fallback.factory,
   agyFirst:async()=>({status:'skipped'}),
   claudeCliFirst:async()=>({status:'exhausted',model,message:'429 rate limit'}),
   agy3pFirst:input=>tryAgy3pReview({enabled:true,exe:'agy.exe',runtimeDir:quotaDir,probe:async()=>{throw new Error('should not measure');},run:async()=>{throw new Error('should not spawn');},...input}),
  });
  assert.equal(code,0,label);assert.equal(out.text,'결론: API 폴백\n',label);
  assert.deepEqual(fallback.state.models,[['claude',model]],label);assert.equal(fallback.state.calls[0].options.reasoning,thinking,label);
  assert.match(err.text,/Claude CLI 한도 소진/,label);assert.doesNotMatch(err.text,/AGY \S+ 잔여|AGY 오류|AGY\(3p\) 구독\//,label);
 }
});

test('the reviewer is told to leave out taste and speculation, and the usage names a level per change size for both models',()=>{
 assert.ok(REVIEW_SYSTEM_PROMPT.split('\n').includes('재현 가능한 결함·계약 위반·회귀 위험만 보고하고, 스타일 취향·추측성 지적·사소한 리팩터링 제안은 제외한다.'));
 assert.match(USAGE,/gemini\/gemini-4-neon은 소 medium, 중·대 high/);
 assert.match(USAGE,/claude\/claude-opus-5-6은 소 low, 중 medium, 대 high/);
 const defaults=parseReviewArgs(['--ask','q']);assert.deepEqual([defaults.provider,defaults.model,defaults.thinking],['gemini','gemini-4-neon','high']);
});

test('Gemini minimal review blocks paid Vertex fallback when agyFirst is enabled and runs normally when disabled',async t=>{
 const {tryAgyFirst}=await import('../src/agy-cli.mjs');
 const quotaDir=tempDir(t);
 for(const modelArg of ['gemini/gemini-3.5-flash','google-vertex/gemini-3.5-flash','gemini/gemini-helium']){
  let opened=0;
  const out=sink(),err=sink();
  const code=await main(['--ask','q','--model',modelArg,'--thinking','minimal'],{
   stdin:pipedInput(''),stdout:out,stderr:err,
   runtimeFactory:async options=>{opened++;return fakeRuntime([ok('never')]).factory(options);},
   agyFirst:input=>tryAgyFirst({enabled:true,exe:'agy.exe',runtimeDir:quotaDir,run:async()=>{throw new Error('should not spawn');},...input}),
   claudeCliFirst:async()=>({status:'skipped'}),
   agy3pFirst:async()=>({status:'skipped'}),
  });
  assert.equal(code,1,modelArg);
  assert.equal(opened,0,`${modelArg}: runtimeFactory must never open when Gemini minimal is blocked`);
  assert.equal(out.text,'',modelArg);
  assert.match(err.text,/검토 비서 실패: .+유료 Vertex\/Google 폴백 차단/,modelArg);
  assert.match(err.text,/low 이상/,modelArg);
  assert.match(err.text,/routing\.agyFirst/,modelArg);
 }

 // agyFirst가 꺼져 있으면(enabled: false) 기존 연결로 정상 실행한다.
 const fallback=fakeRuntime([ok('결론: agyFirst 꺼짐 허용')]),out2=sink(),err2=sink();
 const code2=await main(['--ask','q','--model','gemini/gemini-3.5-flash','--thinking','minimal'],{
  stdin:pipedInput(''),stdout:out2,stderr:err2,
  runtimeFactory:fallback.factory,
  agyFirst:input=>tryAgyFirst({enabled:false,exe:'agy.exe',runtimeDir:quotaDir,run:async()=>{throw new Error('should not spawn');},...input}),
  claudeCliFirst:async()=>({status:'skipped'}),
  agy3pFirst:async()=>({status:'skipped'}),
 });
 assert.equal(code2,0);
 assert.equal(out2.text,'결론: agyFirst 꺼짐 허용\n');
 assert.equal(fallback.state.calls.length,1);
});
