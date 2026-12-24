import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {runClaude,nativeExecutionEnvironment,chromeAllowedTools,claudeRuntimeSettings,CLAUDE_NATIVE_TOOLS,CLAUDE_READ_ONLY_NATIVE_TOOLS,CLAUDE_READ_ONLY_DISALLOWED_TOOLS} from '../src/claude-runtime.mjs';
import {longOperationFetch} from '../src/long-operation-http.mjs';

test('native Claude disables MCP idle cutoff and a cancelled bridge request stops only that tool',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-duration-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 let child,config,startTool,stopTool;const started=new Promise(resolve=>startTool=resolve),stopped=new Promise(resolve=>stopTool=resolve);
 const tool={name:'slow_operation',description:'Fixture',parameters:{type:'object',properties:{}},execute:(_id,_args,signal)=>new Promise((_resolve,reject)=>{startTool();signal.addEventListener('abort',()=>{stopTool();reject(Object.assign(Error('Cancelled'),{name:'AbortError'}));},{once:true});})};
 const spawnProcess=(_exe,args,options)=>{config=options;assert.ok(!args.includes('--max-turns'));assert.ok(!args.includes('--max-budget-usd'));child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});return child;};
 const running=runClaude({worker:{id:'fixture',model:'claude-opus-5-5'},project:{path:root},runtimeDir:root,promptText:'fixture',message:'fixture',tools:[tool],spawnProcess});
 while(!config)await new Promise(resolve=>setImmediate(resolve));assert.equal(config.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT,'0');
 const controller=new AbortController(),headers={authorization:'Bearer '+config.env.ADE_CLAUDE_TOOL_TOKEN,'content-type':'application/json'};const request=longOperationFetch(config.env.ADE_CLAUDE_TOOL_URL,{method:'POST',headers,body:JSON.stringify({id:'call-1',method:'tools/call',params:{name:'slow_operation',arguments:{}}}),signal:controller.signal});
 const rejected=assert.rejects(request,{name:'AbortError'});await started;controller.abort();await rejected;
 await (await longOperationFetch(config.env.ADE_CLAUDE_TOOL_URL,{method:'POST',headers,body:JSON.stringify({method:'notifications/cancelled',params:{requestId:'call-1'}})})).json();await stopped;
 child.stdout.write(JSON.stringify({type:'result',is_error:false,result:'native session continues',session_id:'33333333-3333-3333-3333-333333333333'})+'\n');
 assert.equal((await running).text,'native session continues');
});

test('native policy uses model output capacity and disables supported idle watchdogs',()=>{
 const env=nativeExecutionEnvironment({model:'claude-opus-5-5'},{});assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,'128000');
 for(const name of ['CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT','API_FORCE_IDLE_TIMEOUT','CLAUDE_ENABLE_BYTE_WATCHDOG','CLAUDE_ENABLE_STREAM_WATCHDOG'])assert.equal(env[name],'0');
 assert.equal(env.API_TIMEOUT_MS,'2147483647');assert.equal(env.MCP_TOOL_TIMEOUT,'2147483647');assert.equal(env.CLAUDE_CODE_MAX_TURNS,undefined);
});

test('native output limit never becomes successful completion and partial stream remains recorded',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-length-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const events=[];
 const spawnProcess=()=>{const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});queueMicrotask(()=>{for(const event of [{type:'stream_event',event:{delta:{type:'text_delta',text:'preserved partial'}}},{type:'stream_event',event:{delta:{stop_reason:'max_tokens'}}},{type:'result',is_error:false,result:'preserved partial',session_id:'33333333-3333-3333-3333-333333333333'}])child.stdout.write(JSON.stringify(event)+'\n');});return child;};
 await assert.rejects(runClaude({worker:{id:'fixture',model:'claude-opus-5-5'},project:{path:root},runtimeDir:root,promptText:'fixture',message:'fixture',spawnProcess,onEvent:e=>events.push(e)}),/output limit reached/);
 assert.ok(events.some(e=>e.type==='output'&&e.delta==='preserved partial'));assert.ok(events.some(e=>e.type==='usage'&&e.stopReason==='length'));
});

test('the Chrome connection is given to the Claude CLI only when the setting turns it on',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-chrome-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const launch=async extra=>{let seen;const spawnProcess=(_exe,args)=>{seen=args;const child=new EventEmitter();Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:0,killed:false});queueMicrotask(()=>{child.stdout.write(JSON.stringify({type:'result',is_error:false,result:'done',session_id:'44444444-4444-4444-4444-444444444444'})+'\n');child.stdout.end();child.emit('close',0);});return child;};
  await runClaude({worker:{id:'fixture',model:'claude-opus-5-5'},project:{path:root},runtimeDir:root,promptText:'fixture',message:'fixture',spawnProcess,...extra});return {args:seen,allowed:seen[seen.indexOf('--allowedTools')+1].split(',')};};
 const off=await launch({chrome:false});
 assert.ok(off.args.includes('--no-chrome')&&!off.args.includes('--chrome'));assert.ok(!off.allowed.some(name=>name.includes('chrome')));
 const on=await launch({chrome:true});
 assert.ok(on.args.includes('--chrome')&&!on.args.includes('--no-chrome'));assert.ok(on.allowed.includes('mcp__claude-in-chrome'));
 // 'read'는 읽는 도구만 이름으로 허용한다. 서버 전체 허용과 조작 도구는 들어가지 않는다.
 const read=await launch({chrome:'read'}),browser=read.allowed.filter(name=>name.includes('chrome'));
 assert.ok(read.args.includes('--chrome'));assert.ok(browser.includes('mcp__claude-in-chrome__read_network_requests')&&browser.includes('mcp__claude-in-chrome__get_page_text'));
 assert.ok(!browser.includes('mcp__claude-in-chrome'));assert.ok(!browser.some(name=>/__(computer|form_input|javascript_tool|browser_batch|file_upload|upload_image)$/.test(name)));
 assert.deepEqual(chromeAllowedTools(false),[]);assert.deepEqual(chromeAllowedTools(undefined),[]);
 // 다른 MCP 서버는 여전히 싣지 않는다.
 assert.ok(on.args.includes('--strict-mcp-config'));
 // 설정을 적지 않은 설치(테스트용 설정)는 꺼져 있다.
 assert.ok((await launch({})).args.includes('--no-chrome'));
 // 비인증 읽기 전용 웹 도구(WebSearch, WebFetch)는 Chrome 설정과 무관하게 기본 제공된다.
 const baseTools=off.args[off.args.indexOf('--tools')+1].split(',');
 assert.equal(Object.isFrozen(CLAUDE_NATIVE_TOOLS),true);
 assert.deepEqual(baseTools,CLAUDE_NATIVE_TOOLS);
 assert.ok(baseTools.includes('WebSearch')&&baseTools.includes('WebFetch'));
 assert.ok(off.allowed.includes('WebSearch')&&off.allowed.includes('WebFetch'));

 // readOnly: true면 Write·Edit·Chrome을 도구 경계에서 빼고 --disallowedTools를 덧붙인다.
 const ro=await launch({chrome:true,readOnly:true});
 const roTools=ro.args[ro.args.indexOf('--tools')+1].split(',');
 assert.deepEqual(roTools,CLAUDE_READ_ONLY_NATIVE_TOOLS);
 assert.ok(!roTools.includes('Write')&&!roTools.includes('Edit'));
 assert.ok(ro.args.includes('--no-chrome')&&!ro.args.includes('--chrome'));
 assert.ok(!ro.allowed.some(name=>name.includes('chrome')));
 assert.deepEqual(ro.args[ro.args.indexOf('--disallowedTools')+1].split(','),CLAUDE_READ_ONLY_DISALLOWED_TOOLS);
 // 완료 검사 훅: 고치는 실행에는 싣고, 읽기 전용 실행은 훅을 모두 끈다.
 const settingsOf=launched=>JSON.parse(launched.args[launched.args.indexOf('--settings')+1]);
 assert.deepEqual(settingsOf(off),claudeRuntimeSettings({readOnly:false}));
 assert.deepEqual(settingsOf(ro),{disableAllHooks:true,autoMemoryEnabled:false,disableClaudeAiConnectors:true});
});

test('Claude worker settings carry only the completion guard hooks, as a worker that denies instead of asking',()=>{
 const settings=claudeRuntimeSettings({libraryRoot:'E:\\Library'});
 assert.equal(settings.disableAllHooks,undefined);
 const commands=Object.values(settings.hooks).flat().flatMap(group=>group.hooks.map(hook=>hook.command));
 assert.ok(commands.length>=5&&commands.every(command=>/completion-guard\.mjs" claude --worker --library "E:\/Library"$/.test(command)),commands[0]);
 assert.ok(settings.hooks.PreToolUse[0].matcher.split('|').includes('mcp__ade__terminal'));
 assert.deepEqual(claudeRuntimeSettings({libraryRoot:''}),{disableAllHooks:true,autoMemoryEnabled:false,disableClaudeAiConnectors:true});
});
