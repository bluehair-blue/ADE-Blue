import fs from 'node:fs';
import {createDebugLogger} from './debug-log.mjs';
import {listenOnSafePort} from './safe-port.mjs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {redact} from './prompt.mjs';
import {writeRequestRecord,debugRequestRecord} from './request-records.mjs';
import {ANTHROPIC_MODELS} from '@earendil-works/pi-ai/providers/anthropic.models';
import {claudeExecutable} from './connections.mjs';
import {claudeEffort,claudeSubscriptionEnvironment} from './claude-cli.mjs';
import {routing,projectsConfig} from './config.mjs';
import {claudeHooks} from './completion-guard.mjs';

// --setting-sources=로 사용자 훅은 읽지 않고, 완료 검사 훅만 싣는다. 읽기 전용 실행이나 라이브러리 루트가 없는 설치는 훅을 모두 끈다.
export function claudeRuntimeSettings({readOnly=false,libraryRoot=projectsConfig.workspaceRoot}={}){
 const base={autoMemoryEnabled:false,disableClaudeAiConnectors:true};
 if(readOnly||!libraryRoot)return {disableAllHooks:true,...base};
 const slash=value=>String(value).replace(/\\/g,'/');
 return {hooks:claudeHooks(`"${slash(process.execPath)}" "${slash(path.join(import.meta.dirname,'completion-guard.mjs'))}" claude --worker --library "${slash(libraryRoot)}"`),...base};
}
// Claude Code의 Chrome 연결이 여는 MCP 서버. 서버 이름으로 허용하면 그 도구 전부(클릭, 입력, 스크립트 실행 포함)가 허용된다.
const CHROME_SERVER='mcp__claude-in-chrome';
// 'read'일 때 허용하는 도구: 탭 묶음 다루기, 주소 열기, 페이지와 콘솔·네트워크 읽기. 클릭·입력·스크립트·파일 올리기와 그것들을 묶어 부르는 browser_batch는 뺀다.
const CHROME_READ_TOOLS=['tabs_context_mcp','tabs_create_mcp','tabs_close_mcp','navigate','get_page_text','read_page','find','read_console_messages','read_network_requests','list_connected_browsers','select_browser','switch_browser'];
/** 설정값(false, 'read', true)을 CLI에 허용할 Chrome 도구 이름으로 바꾼다. */
export const chromeAllowedTools=level=>level===true?[CHROME_SERVER]:level==='read'?CHROME_READ_TOOLS.map(name=>CHROME_SERVER+'__'+name):[];

export function nativeExecutionEnvironment(worker,base=process.env){
 const maxTokens=ANTHROPIC_MODELS[worker.model]?.maxTokens;
 return {...base,API_TIMEOUT_MS:'2147483647',MCP_TOOL_TIMEOUT:'2147483647',API_FORCE_IDLE_TIMEOUT:'0',CLAUDE_ENABLE_STREAM_WATCHDOG:'0',CLAUDE_ENABLE_BYTE_WATCHDOG:'0',CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT:'0',...(maxTokens?{CLAUDE_CODE_MAX_OUTPUT_TOKENS:String(maxTokens)}:{})};
}

export function readClaudeSnapshot(projectPath,sessionId,{configDir=process.env.CLAUDE_CONFIG_DIR||path.join(os.homedir(),'.claude')}={}){
 if(!/^[a-f0-9-]{36}$/i.test(sessionId))return null;
 const file=path.join(configDir,'projects',projectPath.replace(/[^a-zA-Z0-9]/g,'-'),sessionId+'.jsonl');
 if(!fs.existsSync(file))return null;
 const snapshots=[],attachments=[];
 for(const line of fs.readFileSync(file,'utf8').split('\n')){if(!line)continue;let entry;try{entry=JSON.parse(line);}catch{continue;}if(entry.type!=='attachment')continue;const attachment=entry.attachment??{};
  if(attachment.type==='prompt_snapshot'){snapshots.push(redact({systemPrompt:attachment.systemPrompt,tools:attachment.tools,contextRendering:attachment.contextRendering}));continue;}
  if(['session_context','credential_org'].includes(attachment.type)){attachments.push({type:attachment.type,content:'[account context omitted from audit]'});continue;}
  if(entry.rendered)attachments.push(redact({type:attachment.type,rendered:entry.rendered}));
 }
 return {source:'official_cli_session_prompt_snapshot',snapshots,attachments};
}

// 비인증 읽기 전용 웹 조사 도구(WebSearch, WebFetch)는 기본 포함한다. 로그인된 개인 브라우저를 여는 Chrome 연결과 성격이 다르다.
export const CLAUDE_NATIVE_TOOLS=Object.freeze(['Read','Write','Edit','Glob','Grep','WebSearch','WebFetch']);
export const CLAUDE_READ_ONLY_NATIVE_TOOLS=Object.freeze(['Read','Glob','Grep','WebSearch','WebFetch']);
export const CLAUDE_READ_ONLY_DISALLOWED_TOOLS=Object.freeze(['Write','Edit','MultiEdit','NotebookEdit','Bash','PowerShell']);
export async function runClaude({worker,project,promptText,message,runtimeDir,runId,onEvent=()=>{},onRateLimit=()=>{},onStreamEvent=()=>{},tools=[],sessionId,sessionFile,signal,spawnProcess=spawn,requestParts=false,chrome=routing.claudeChrome,readOnly=!!worker?.readOnly}){
 const debug=createDebugLogger({runtimeDir,component:'claude-runtime',context:{workerId:worker.id,projectId:project.id,runId,sessionId}});debug.write('native.initialize',{model:worker.model,resume:!!(sessionId||sessionFile)});
 const emit=async(type,data={})=>onEvent({type,...redact(data)});
 const token=crypto.randomBytes(32).toString('hex');
 const runController=new AbortController(),callsInFlight=new Map();
 const runSignal=signal?AbortSignal.any([signal,runController.signal]):runController.signal;
 const bridge=http.createServer(async(req,res)=>{
  if(req.method!=='POST'||req.headers.authorization!==`Bearer ${token}`){res.writeHead(403);res.end();return;}
  let callKey;
  try{let bytes=0,chunks=[];for await(const chunk of req){bytes+=chunk.length;if(bytes>8*1024*1024)throw Error('Tool request too large');chunks.push(chunk);}const r=JSON.parse(Buffer.concat(chunks));let result;
   if(r.method==='notifications/cancelled'){callsInFlight.get(r.params?.requestId)?.abort();res.end('{}');return;}
   if(r.method==='tools/list')result={tools:tools.map(t=>({name:t.name,description:t.description,inputSchema:t.parameters}))};
   else if(r.method==='tools/call'){
    callKey=r.id??crypto.randomUUID();if(callsInFlight.has(callKey))throw Error('Tool request id is already active');const callController=new AbortController();callsInFlight.set(callKey,callController);const callSignal=AbortSignal.any([runSignal,callController.signal]);
    const tool=tools.find(t=>t.name===r.params.name);if(!tool)throw Error('Unknown tool');const id=crypto.randomUUID();await emit('tool_start',{toolCallId:id,name:tool.name,args:r.params.arguments});
    try{const output=await tool.execute(id,r.params.arguments??{},callSignal,partial=>void emit('tool_update',{toolCallId:id,name:tool.name,result:partial}));result={content:output.content,isError:!!output.details?.isError};await emit('tool_end',{toolCallId:id,name:tool.name,result:output,isError:result.isError});}
    catch(error){debug.write('bridge.tool_error',{error},{level:'error'});result={content:[{type:'text',text:error.message}],isError:true};await emit('tool_end',{toolCallId:id,name:tool.name,result,isError:true});}
   }else throw Error('Unknown bridge method');res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result));
  }catch(error){debug.write('bridge.error',{error},{level:'error'});res.writeHead(500);res.end(JSON.stringify({error:error.message}));}finally{if(callKey!==undefined)callsInFlight.delete(callKey);}
 });
 await listenOnSafePort(bridge,0,'127.0.0.1');
 const id=sessionId||sessionFile||crypto.randomUUID(),resume=!!(sessionId||sessionFile);
 const mcp={mcpServers:{ade:{command:process.execPath,args:[path.join(import.meta.dirname,'claude-mcp.mjs')]}}};
 const nativeTools=readOnly?CLAUDE_READ_ONLY_NATIVE_TOOLS:CLAUDE_NATIVE_TOOLS,chromeTools=readOnly?[]:chromeAllowedTools(chrome);
 const args=['--print','--setting-sources=','--strict-mcp-config','--mcp-config',JSON.stringify(mcp),'--settings',JSON.stringify(claudeRuntimeSettings({readOnly})),'--disable-slash-commands','--system-prompt',promptText,'--system-prompt-snapshot','on','--tools',nativeTools.join(','),...(readOnly?['--disallowedTools',CLAUDE_READ_ONLY_DISALLOWED_TOOLS.join(',')]:[]),'--allowedTools',[...nativeTools,...tools.map(t=>'mcp__ade__'+t.name),...chromeTools].join(','),
  // Chrome 연결은 설정으로 켠 때만 준다. 꺼 둘 때는 CLI에 저장된 기본값이 켜져 있어도 싣지 않게 한다.
  chromeTools.length?'--chrome':'--no-chrome','--output-format','stream-json','--verbose','--include-partial-messages',...(worker.model?['--model',worker.model]:[]),'--effort',claudeEffort(worker.thinkingLevel||'medium'),resume?'--resume':'--session-id',id];
 const dir=path.join(runtimeDir,'workers',worker.id,'requests');fs.mkdirSync(dir,{recursive:true});const requestId=Date.now()+'-'+crypto.randomUUID();
 const record={id:requestId,at:new Date().toISOString(),workerId:worker.id,provider:worker.provider,model:worker.model,transport:'official-claude-cli',systemPrompt:promptText,snapshotMissing:true,payload:{user:message,tools:[...nativeTools,...tools.map(t=>({name:t.name,description:t.description,inputSchema:t.parameters})),...chromeTools.map(name=>({name,declaredBy:'claude-code-chrome'}))]},auditScope:'Exact app-supplied system text, user input and tool declarations. Official CLI internal transport is not intercepted.'};
 const store=()=>writeRequestRecord(dir,requestId,redact(record),{parts:requestParts});
 debug.write('provider.request',debugRequestRecord(record,store()),{context:{requestId,sessionId:id}});await emit('request',{id:requestId,at:record.at,systemPrompt:promptText});
 const env={...claudeSubscriptionEnvironment(nativeExecutionEnvironment(worker)),ADE_CLAUDE_TOOL_URL:`http://127.0.0.1:${bridge.address().port}`,ADE_CLAUDE_TOOL_TOKEN:token};
 let child;
 try{return await new Promise((resolve,reject)=>{
  const executable=claudeExecutable()??'claude';child=spawnProcess(executable,args,{cwd:project.path,env,windowsHide:true,stdio:['pipe','pipe','pipe']});debug.write('native.spawn',{pid:child.pid,executable,args,cwd:project.path},{context:{sessionId:id,requestId}});let buffer='',stderr='',text='',usage,providerStopReason,resultSeen=false,settled=false;const calls=new Map();
  const finish=(error,result)=>{if(settled)return;debug.write('native.settled',error?{error}:{sessionId:result?.sessionId,usage:result?.usage},{level:error?'error':'info'});settled=true;signal?.removeEventListener('abort',abort);error?reject(error):resolve(result);};
  const abort=()=>{debug.write('native.cancel',{pid:child.pid});const cancelled=()=>finish(Object.assign(Error('Claude request cancelled'),{name:'AbortError'}));if(process.platform==='win32'&&child.pid){const killer=spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});killer.on('error',()=>{child.kill();cancelled();});killer.on('exit',cancelled);}else{child.once('exit',cancelled);child.kill();}};signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted){abort();return;}
  child.stdout.on('data',chunk=>{buffer+=chunk;const lines=buffer.split(/\r?\n/);buffer=lines.pop();for(const line of lines){if(!line.trim())continue;let e;try{e=JSON.parse(line);}catch{debug.write('native.stdout.unparsed',{line});continue;}debug.write('native.stdout',e,{context:{sessionId:e.session_id??id,requestId}});
   if(e.session_id&&(e.type==='result'||e.type==='system'&&e.subtype==='init'))void emit('native_session',{nativeSessionId:e.session_id});
   if(e.type==='rate_limit_event'&&e.rate_limit_info){try{onRateLimit(e.rate_limit_info);}catch{}}
   if(e.type==='stream_event'&&e.event){try{onStreamEvent(e.event);}catch{}}
   if(e.type==='stream_event'&&e.event?.delta?.type==='text_delta'){text+=e.event.delta.text;void emit('output',{delta:e.event.delta.text});}
   if(e.type==='stream_event'&&e.event?.delta?.stop_reason)providerStopReason=e.event.delta.stop_reason;if(e.type==='assistant'&&e.message?.stop_reason)providerStopReason=e.message.stop_reason;
   if(e.type==='assistant'&&e.message?.usage){try{onStreamEvent({type:'assistant_usage',usage:e.message.usage});}catch{}}
   if(e.type==='assistant')for(const b of e.message?.content??[]){if(b.type==='tool_use'&&!b.name.startsWith('mcp__')){calls.set(b.id,b.name);void emit('tool_start',{toolCallId:b.id,name:b.name,args:b.input});}if(b.type==='text'&&!text)text=b.text;}
   if(e.type==='user')for(const b of e.message?.content??[])if(b.type==='tool_result'&&calls.has(b.tool_use_id)){void emit('tool_end',{toolCallId:b.tool_use_id,name:calls.get(b.tool_use_id),result:{content:b.content},isError:!!b.is_error});calls.delete(b.tool_use_id);}
   if(e.type==='result'){resultSeen=true;usage=e.usage;const actual=readClaudeSnapshot(project.path,e.session_id??id);record.snapshotMissing=!actual?.snapshots?.length;if(actual){record.actual=actual;record.auditScope='App-supplied input plus official CLI recorded system prompt, tool schemas and rendered native attachments. Account-context values and authentication headers omitted.';}debug.write('provider.audit',debugRequestRecord(record,store()),{context:{requestId,sessionId:e.session_id??id}});void emit('request_audit_updated',{id:requestId,snapshotMissing:record.snapshotMissing});const limited=['max_tokens','length'].includes(e.stop_reason??providerStopReason)||e.subtype==='error_max_output_tokens';void emit('usage',{usage,stopReason:limited?'length':e.is_error?'error':'stop',nativeStopReason:e.stop_reason??providerStopReason});if(limited)finish(Error('Provider output limit reached; partial output and original session are preserved.'));else if(e.is_error)finish(Error((e.errors??[e.result||'Claude request failed']).join('\n')));else finish(null,{text:e.result??text,sessionId:e.session_id??id,usage});}
  }});
  child.stderr.on('data',b=>{debug.write('native.stderr',{text:String(b)},{level:'warn'});stderr=(stderr+b).slice(-8000);});child.on('error',error=>finish(error));child.on('close',code=>{debug.write('native.close',{code,resultSeen});if(!resultSeen)finish(signal?.aborted?Object.assign(Error('Claude request cancelled'),{name:'AbortError'}):Error(String(redact(stderr||`Claude exited without a result (${code})`))));});child.stdin.on('error',()=>{});child.stdin.end(message);
 });}finally{runController.abort();bridge.closeAllConnections();await new Promise(resolve=>bridge.close(resolve));if(child&&!child.killed&&child.exitCode===null)child.stdin.end();debug.write('bridge.closed');await debug.close();}
}

