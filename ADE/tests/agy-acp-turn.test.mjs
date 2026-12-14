import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {runAgyAcpTurn,createAgyAcpClient,evaluateAcpPermission} from '../src/agy-acp-client.mjs';
import {createAgyStepReader,settleAgyRun} from '../src/agy-worker.mjs';

// 가짜 ACP 클라이언트. script(onUpdate, onGuardBlock)가 한 턴 동안의 갱신을 내보내고 session/prompt의 결과를 돌려준다.
function fakeClient(script){
 const seen={closed:0,prompts:[],options:null};
 const clientFactory=options=>{seen.options=options;return {async prompt(input){seen.prompts.push(input);return script(options.onUpdate,options.onGuardBlock,input);},close(){seen.closed++;}};};
 return {seen,clientFactory};
}
const text=value=>({sessionUpdate:'agent_message_chunk',content:{type:'text',text:value}});
const tool=(toolCallId,name,status,extra={})=>({sessionUpdate:status==='in_progress'?'tool_call':'tool_call_update',toolCallId,...(name?{name}:{}),status,...extra});
const reading=()=>{const events=[],reader=createAgyStepReader({runId:'r1',emit:(type,data)=>events.push([type,data.name??data.delta??data.usage?.total_tokens,data.isError])});return {events,reader};};

test('runAgyAcpTurn runs the model and level named by the AGY id, in the project folder, and always closes the process',async()=>{
 const {seen,clientFactory}=fakeClient(async onUpdate=>{onUpdate(text('답'));return {stopReason:'end_turn',usage:{inputTokens:10,outputTokens:2,thoughtTokens:1,cachedReadTokens:5,totalTokens:17}};});
 const result=await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'지시',cwd:'C:\\p',timeoutMs:1000,clientFactory});
 assert.deepEqual([seen.options.exe,seen.options.cwd,seen.options.mcpServers],['agy.exe','C:\\p',[]]);
 assert.deepEqual([seen.prompts[0].model,seen.prompts[0].thinkingLevel,seen.prompts[0].promptBlocks],['gemini-4-neon','high',[{type:'text',text:'지시'}]]);
 assert.equal(result.status,'ok');assert.equal(result.text,'답');
 assert.deepEqual(result.usage,{input_tokens:10,output_tokens:2,thinking_tokens:1,cache_read_tokens:5,total_tokens:17});
 assert.equal(seen.closed,1);
 assert.equal((await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon',prompt:'x',cwd:'C:\\p',clientFactory})).status,'unsupported');
});

test('runAgyAcpTurn turns ACP updates into the steps the worker reader expects, and the answer is the text after the last tool',async()=>{
 const {clientFactory}=fakeClient(async onUpdate=>{
  onUpdate(text('파일을 읽겠습니다.'));
  onUpdate(tool('t1','read_file','in_progress',{args:{Path:'a.md'}}));
  onUpdate(tool('t1','read_file','completed',{rawOutput:'내용'}));
  onUpdate(tool('t2','write_file','in_progress',{args:{Path:'b.md'}}));
  onUpdate(tool('t2','write_file','failed',{rawOutput:'쓰지 못함'}));
  onUpdate(text('최종 '));onUpdate(text('답'));
  return {stopReason:'end_turn',usage:{inputTokens:3,outputTokens:1,totalTokens:4}};
 });
 const {events,reader}=reading();
 const result=await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-hydrogen-low',prompt:'지시',cwd:'C:\\p',onStep:reader.step,clientFactory});
 reader.close();
 assert.equal(result.text,'최종 답');
 assert.deepEqual(events,[
  ['output','파일을 읽겠습니다.',undefined],
  ['tool_start','read',undefined],['tool_end','read',false],
  ['tool_start','write',undefined],['tool_end','write',true],
  ['output','\n\n최종 ',undefined],['output','답',undefined],
  ['usage',4,undefined],
 ]);
});

test('text written while a tool is still running is not glued to the answer that follows the tool',async()=>{
 const steps=[],run=script=>runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-low',prompt:'x',cwd:'C:\\p',onStep:value=>steps.push(value),clientFactory:fakeClient(script).clientFactory});
 const result=await run(async onUpdate=>{
  onUpdate(tool('t1','','in_progress'));
  onUpdate(text('기다리는 중입니다.'));
  // 이름과 인자가 뒤따르는 갱신에 실려 오는 경우.
  onUpdate(tool('t1','run_command','completed',{args:{CommandLine:'node --version'},rawOutput:'v24'}));
  onUpdate(text('끝났습니다.'));
  return {stopReason:'end_turn'};
 });
 assert.equal(result.text,'끝났습니다.');
 const ended=steps.find(value=>value.step_type==='tool'&&value.state==='DONE');
 assert.deepEqual([ended.tool_name,ended.tool_info.parameters,ended.tool_info.output],['run_command',{CommandLine:'node --version'},'v24']);
 assert.deepEqual(steps.filter(value=>value.text_delta).map(value=>value.step_index),[1,2],'the text after the tool is a step of its own');
 // 도구가 끝난 뒤 글이 더 없으면 도구가 도는 동안 나온 글이 마지막 글이다.
 const midOnly=await run(async onUpdate=>{onUpdate(tool('t1','read_file','in_progress'));onUpdate(text('읽은 결과입니다.'));onUpdate(tool('t1','read_file','completed'));return {stopReason:'end_turn'};});
 assert.deepEqual([midOnly.status,midOnly.text],['ok','읽은 결과입니다.']);
});

test('runAgyAcpTurn reports commands the guard refused, so the run is handed to the Pi worker',async()=>{
 const refused=async(onUpdate,onGuardBlock)=>{
  onUpdate(tool('t1','run_command','in_progress',{args:{CommandLine:'git push origin main'}}));
  onGuardBlock({command:'git push   origin main',verdict:{decision:'handoff'}});
  onUpdate(tool('t1','run_command','failed'));
 };
 // 거절된 뒤 답이 없으면 denied, 답이 있으면 답과 함께 거절된 명령을 돌려준다(둘 다 위임 실행에서는 넘긴다).
 const silent=await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'x',cwd:'C:\\p',clientFactory:fakeClient(async(onUpdate,onGuardBlock)=>{await refused(onUpdate,onGuardBlock);return {stopReason:'end_turn',usage:{inputTokens:7,outputTokens:1,totalTokens:8}};}).clientFactory});
 assert.equal(silent.status,'denied');assert.match(silent.message,/git push origin main/);
 assert.equal(silent.usage.total_tokens,8,'a run that is handed over still reports what it used');assert.equal(typeof silent.durationMs,'number');
 const answered=await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'x',cwd:'C:\\p',clientFactory:fakeClient(async(onUpdate,onGuardBlock)=>{await refused(onUpdate,onGuardBlock);onUpdate(text('올리지 못했습니다.'));return {stopReason:'end_turn'};}).clientFactory});
 assert.deepEqual([answered.status,answered.deniedActions],['ok',['git push origin main']]);
 assert.equal(settleAgyRun({...answered,model:'gemini-4-neon-medium'}).status,'denied');
});

test('runAgyAcpTurn returns failures as values: empty answer, timeout, exhausted quota, cancellation',async()=>{
 const run=script=>{const fake=fakeClient(script);return runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'x',cwd:'C:\\p',clientFactory:fake.clientFactory}).then(({durationMs,...result})=>({...result,closed:fake.seen.closed}));};
 assert.deepEqual(await run(async onUpdate=>{onUpdate(text('읽겠습니다.'));onUpdate(tool('t1','read_file','in_progress'));onUpdate(tool('t1','read_file','completed'));return {stopReason:'end_turn'};}),{status:'empty',message:'빈 답을 냈습니다.',closed:1});
 assert.equal((await run(async()=>{throw Error('AGY ACP initialize timed out after 60000ms');})).status,'timeout');
 assert.equal((await run(async()=>{throw Error('RESOURCE_EXHAUSTED (code 429)');})).status,'exhausted');
 assert.deepEqual(await run(async()=>{throw Object.assign(Error('AGY ACP request cancelled'),{name:'AbortError'});}),{status:'failed',message:'취소했습니다.',closed:1});
 assert.deepEqual(await run(async()=>({stopReason:'cancelled'})),{status:'failed',message:'취소했습니다.',closed:1});
 const aborted=new AbortController();aborted.abort();
 assert.equal((await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-medium',prompt:'x',cwd:'C:\\p',signal:aborted.signal,clientFactory:()=>{throw Error('띄우면 안 된다');}})).status,'failed');
});

// 진짜 ACP 클라이언트에 가짜 AGY 프로세스를 물린다. answer(msg, reply, child)가 요청마다 무엇을 돌려줄지 정한다.
// 끝내라는 명령(taskkill 또는 kill)을 받으면 exitDelayMs 뒤에 프로세스가 끝난다.
function fakeAgy({answer,exitDelayMs=20}){
 const state={spawned:0,kills:0,exited:false,sent:[]};
 const exit=child=>{state.kills++;setTimeout(()=>{state.exited=true;child.stdout.end();child.emit('close',null);},exitDelayMs);};
 let agy;
 const spawnImpl=(exe,args,options)=>{
  if(exe==='taskkill.exe'){exit(agy);return new EventEmitter();}
  state.spawned++;state.env=options?.env;
  const child=agy=Object.assign(new EventEmitter(),{pid:4242,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){exit(child);}});
  const reply=(id,result)=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n');
  let buffer='';child.stdin.setEncoding('utf8');
  child.stdin.on('data',chunk=>{buffer+=chunk;const lines=buffer.split('\n');buffer=lines.pop();for(const line of lines){if(!line.trim())continue;const msg=JSON.parse(line);state.sent.push(msg.method);answer(msg,reply,child);}});
  return child;
 };
 return {state,clientFactory:options=>createAgyAcpClient({...options,spawnImpl,exitWaitMs:2000})};
}
const opening=(msg,reply)=>{
 if(msg.method==='initialize')reply(msg.id,{protocolVersion:1});
 else if(msg.method==='session/new')reply(msg.id,{sessionId:'s1',configOptions:[{id:'model',currentValue:'gemini-4-neon'},{id:'thought_level',currentValue:'medium'},{id:'mode',currentValue:'default'}]});
 else if(msg.method==='session/set_config_option')reply(msg.id,{configOptions:[]});
 else return false;
 return true;
};
const turn=(fake,extra={})=>runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'지시',cwd:import.meta.dirname,clientFactory:fake.clientFactory,...extra});

test('through the real ACP client, a turn sets the level, answers, and returns only after the AGY process has exited',async()=>{
 const fake=fakeAgy({answer:(msg,reply,child)=>{
  if(opening(msg,reply))return;
  if(msg.method==='session/prompt'){child.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:text('실제 배선의 답')}})+'\n');reply(msg.id,{stopReason:'end_turn',usage:{inputTokens:1,outputTokens:1,totalTokens:2}});}
 }});
 const result=await turn(fake);
 assert.deepEqual([result.status,result.text,result.usage.total_tokens],['ok','실제 배선의 답',2]);
 assert.deepEqual(fake.state.sent,['initialize','session/new','session/set_config_option','session/prompt']);
 assert.deepEqual([fake.state.spawned,fake.state.kills,fake.state.exited],[1,1,true],'the folder is free when the run returns');
});

test('the AGY process carries the ADE mark for global AGY hooks and still gets no other provider keys',async()=>{
 const fake=fakeAgy({answer:(msg,reply)=>{
  if(opening(msg,reply))return;
  if(msg.method==='session/prompt')reply(msg.id,{stopReason:'end_turn'});
 }});
 await turn(fake,{env:{PATH:'bin',GOOGLE_APPLICATION_CREDENTIALS:'key.json',ANTHROPIC_API_KEY:'x'}});
 assert.deepEqual(fake.state.env,{PATH:'bin',ADE_AGY_ACP:'1'});
});

test('cancelling while AGY is still opening the session stops at once and waits for the process to exit',async()=>{
 // session/new에 답하지 않는 AGY. 취소가 걸리지 않으면 요청 시간 제한(60초)까지 붙잡힌다.
 const fake=fakeAgy({answer:(msg,reply)=>{if(msg.method==='initialize')reply(msg.id,{protocolVersion:1});}});
 const controller=new AbortController(),started=Date.now();
 setTimeout(()=>controller.abort(),30);
 const result=await turn(fake,{signal:controller.signal});
 assert.deepEqual(result,{status:'failed',message:'취소했습니다.'});
 assert.ok(Date.now()-started<2000,'the cancellation does not wait for the request timeout');
 assert.deepEqual([fake.state.kills,fake.state.exited],[1,true]);
 assert.ok(!fake.state.sent.includes('session/prompt'));
});

test('the time limit covers the whole run, whether AGY stalls before or after the prompt is sent',async()=>{
 const silent=fakeAgy({answer:(msg,reply)=>{opening(msg,reply);}});
 const afterPrompt=await turn(silent,{timeoutMs:60});
 assert.equal(afterPrompt.status,'timeout');assert.match(afterPrompt.message,/안에 답하지 않았습니다/);
 assert.deepEqual([silent.state.sent.at(-1),silent.state.kills,silent.state.exited],['session/prompt',1,true]);
 const stalled=fakeAgy({answer:()=>{}});
 assert.equal((await turn(stalled,{timeoutMs:60})).status,'timeout');
 assert.deepEqual([stalled.state.sent,stalled.state.exited],[['initialize'],true]);
});

test('readOnly ACP permission gate default-denies commands and non-read tools, and runAgyAcpTurn passes plan mode',async()=>{
 const opts=[{optionId:'allow',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}];
 const cmd=evaluateAcpPermission({options:opts,toolCall:{name:'run_command',kind:'execute',args:{CommandLine:'git status'}}},{readOnly:true});
 assert.equal(cmd.allow,false);assert.equal(cmd.optionId,'deny');assert.equal(cmd.verdict.rule,'read_only');
 const write=evaluateAcpPermission({options:opts,toolCall:{name:'write_file',kind:'edit'}},{readOnly:true});
 assert.equal(write.allow,false);assert.equal(write.optionId,'deny');
 const unknown=evaluateAcpPermission({options:opts,toolCall:{name:'custom_tool',kind:'other'}},{readOnly:true});
 assert.equal(unknown.allow,false);assert.equal(unknown.optionId,'deny');
 const read=evaluateAcpPermission({options:opts,toolCall:{name:'read_file',kind:'read'}},{readOnly:true});
 assert.equal(read.allow,true);assert.equal(read.optionId,'allow');
 const grep=evaluateAcpPermission({options:opts,toolCall:{name:'grep_search'}},{readOnly:true});
 assert.equal(grep.allow,true);

 const {seen,clientFactory}=fakeClient(async onUpdate=>{onUpdate(text('읽기 전용 답'));return {stopReason:'end_turn'};});
 const res=await runAgyAcpTurn({exe:'agy.exe',model:'gemini-4-neon-high',prompt:'검토',cwd:'C:\\p',readOnly:true,clientFactory});
 assert.equal(res.status,'ok');
 assert.equal(seen.options.readOnly,true);
 assert.equal(seen.prompts[0].mode,'plan');
});
