import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {claudeEffort,claudeSubscriptionEnvironment,claudeTurnArgs,readClaudeResult,runClaudeTurn,tryClaudeCliFirst} from '../src/claude-cli.mjs';
import {claudeQuotaBlock,claudeFallbackLabel} from '../src/claude-quota.mjs';

function tempDir(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ade-claude-cli-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
const line=value=>JSON.stringify(value)+'\n';
const usage={input_tokens:1200,output_tokens:40,cache_read_input_tokens:0};
const INIT=line({type:'system',subtype:'init',cwd:'C:\\tmp',tools:[],mcp_servers:[],model:'claude-fable-5-2',apiKeySource:'none'});
const RATE=line({type:'rate_limit_event',rate_limit_info:{status:'allowed',unifiedWindows:{seven_day:{utilization:0.35,resetsAt:1_800_000_000},five_hour:{utilization:0.1,resetsAt:1_799_000_000}}}});
const ANSWERED=INIT+RATE+line({type:'result',subtype:'success',is_error:false,result:'결론: 문제 없음\n',stop_reason:'end_turn',usage});
// 2026-12-07 위임 워커 로그에 남은 만료된 로그인의 결과 줄(claude 2.1.333).
const EXPIRED_TEXT='Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs';
const EXPIRED=INIT+line({type:'result',subtype:'success',is_error:true,result:EXPIRED_TEXT,stop_reason:'stop_sequence',terminal_reason:'api_error',usage:{input_tokens:0,output_tokens:0}});

// stdin이 닫히면 정해 둔 출력을 내고 끝나는 가짜 CLI. hang이면 끝나지 않는다.
function fakeClaude({stdout='',stderr='',code=0,hang=false}={}){
 const calls=[],kills=[],children=[];
 const spawnImpl=(exe,args,options)=>{
  if(exe==='taskkill.exe'){kills.push(args);return new EventEmitter();}
  const child=Object.assign(new EventEmitter(),{pid:5151,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:()=>{kills.push('kill');}});
  const call={exe,args,options,input:'',cwdEntries:fs.readdirSync(options.cwd)};calls.push(call);children.push(child);
  child.stdin.setEncoding('utf8');child.stdin.on('data',chunk=>{call.input+=chunk;});
  child.stdin.on('end',()=>{if(hang)return;child.stderr.end(stderr);child.stdout.on('end',()=>setImmediate(()=>child.emit('close',code)));child.stdout.end(stdout);});
  return child;
 };
 return {spawnImpl,calls,kills,children};
}

test('the CLI runs with no tools, MCP servers, hooks or CLAUDE.md, under the review system prompt, model and effort',()=>{
 const args=claudeTurnArgs({model:'claude-fable-5-2',thinking:'high',systemPrompt:'검토자 지침'});
 assert.ok(args.includes('--print')&&args.includes('--safe-mode')&&args.includes('--strict-mcp-config')&&args.includes('--no-session-persistence')&&args.includes('--no-chrome'));
 assert.equal(args[args.indexOf('--tools')+1],'','no built-in tools');assert.ok(!args.includes('--mcp-config'));
 assert.equal(args[args.indexOf('--system-prompt')+1],'검토자 지침');assert.equal(args[args.indexOf('--model')+1],'claude-fable-5-2');assert.equal(args[args.indexOf('--effort')+1],'high');
 assert.equal(args[args.indexOf('--output-format')+1],'stream-json');assert.ok(args.includes('--verbose'),'stream-json needs --verbose in print mode');
 assert.deepEqual(['off','minimal','low','medium','high','xhigh','max'].map(claudeEffort),['low','low','low','medium','high','xhigh','max']);
});

test('API keys from .env are withheld so the CLI answers on the subscription login',async()=>{
 const env=claudeSubscriptionEnvironment({PATH:'bin',ANTHROPIC_API_KEY:'k',anthropic_auth_token:'t',ANTHROPIC_WORKSPACE_ID:'w',ANTHROPIC_BASE_URL:'https://proxy',CLAUDECODE:'1',CLAUDE_CODE_USE_VERTEX:'1',CLAUDE_CODE_USE_BEDROCK:'1',GOOGLE_APPLICATION_CREDENTIALS:'g',disable_autoupdater:'0'});
 assert.deepEqual(Object.keys(env).filter(name=>/^(anthropic_|claudecode$|claude_code_use_)/i.test(name)),[]);
 assert.equal(env.PATH,'bin');assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS,'g');assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,'1');assert.equal(env.DISABLE_AUTOUPDATER,'1');assert.equal(env.disable_autoupdater,undefined);
 const {claudeUsageEnvironment,probeClaudeUsage}=await import('../../cli-usage/read-claude.mjs');
 const usageEnv=claudeUsageEnvironment({PATH:'bin',ANTHROPIC_API_KEY:'k',CLAUDECODE:'1',disable_autoupdater:'0'});
 assert.equal(usageEnv.PATH,'bin');assert.equal(usageEnv.ANTHROPIC_API_KEY,undefined);assert.equal(usageEnv.CLAUDECODE,undefined);assert.equal(usageEnv.DISABLE_AUTOUPDATER,'1');assert.equal(usageEnv.disable_autoupdater,undefined);
 let seenOpts=null;
 const probeRes=await probeClaudeUsage({exe:'claude.exe',env:{PATH:'bin',ANTHROPIC_API_KEY:'k',disable_autoupdater:'0'},spawnImpl:(_exe,_args,opts)=>{
  seenOpts=opts;
  const child=Object.assign(new EventEmitter(),{pid:5151,stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
  setImmediate(()=>{child.stdout.end(JSON.stringify({result:'Current session: 12% used · resets 5pm (Asia/Seoul)\nCurrent week (all models): 8% used · resets Dec 25, 6am (Asia/Seoul)'}));child.emit('close',0);});
  return child;
 }});
 assert.equal(probeRes.ok,true);assert.equal(seenOpts.windowsHide,true);assert.equal(seenOpts.env.DISABLE_AUTOUPDATER,'1');assert.equal(seenOpts.env.disable_autoupdater,undefined);assert.equal(seenOpts.env.ANTHROPIC_API_KEY,undefined);
});

test('result lines become an answer or a reason, and an expired login reads as logged out',()=>{
 assert.deepEqual(readClaudeResult(ANSWERED),{status:'ok',text:'결론: 문제 없음\n',usage,truncated:false});
 const expired=readClaudeResult(EXPIRED);assert.equal(expired.status,'logged_out');assert.equal(expired.message,EXPIRED_TEXT);
 assert.equal(claudeFallbackLabel(expired),'Claude CLI 로그인 없음 · 기존 연결 사용');
 assert.equal(readClaudeResult(INIT+line({type:'result',is_error:true,result:'API Error: 429 rate_limit_error'})).status,'exhausted');
 assert.equal(readClaudeResult(INIT+line({type:'result',is_error:true,errors:['first','second']})).message,'first\nsecond');
 assert.deepEqual(readClaudeResult(INIT+line({type:'result',is_error:false,result:'  '})),{status:'empty',message:'빈 답을 냈습니다.'});
 assert.equal(readClaudeResult(INIT+line({type:'result',is_error:false,result:{text:'x'}})).status,'empty','a non-text result is not an answer');
 const cut=readClaudeResult(line({type:'result',subtype:'success',is_error:false,result:'결론: 길다',stop_reason:'max_tokens',usage}));assert.equal(cut.status,'ok');assert.equal(cut.truncated,true);
 // 출력 한도 오류 결과의 글은 부분 답인지 오류 문구인지 알 수 없어 답으로 쓰지 않고 넘긴다.
 assert.equal(readClaudeResult(line({type:'result',subtype:'error_max_output_tokens',is_error:true,result:'Claude reached its output token limit',stop_reason:'max_tokens'})).status,'failed');
 assert.deepEqual(readClaudeResult('','boom\n',3),{status:'failed',message:'boom'});
 assert.deepEqual(readClaudeResult('error: unknown option --safe-mode\n','',1),{status:'failed',message:'error: unknown option --safe-mode'},'plain stdout is kept when nothing else names the cause');
 assert.equal(readClaudeResult('','',1).message,'결과 없이 끝났습니다(종료 코드 1).');
});

test('a turn sends the request on stdin from an empty folder that is removed afterwards, and reports rate limits on the way',async()=>{
 const cli=fakeClaude({stdout:ANSWERED}),limits=[];
 const result=await runClaudeTurn({exe:'claude.exe',model:'claude-fable-5-2',thinking:'high',systemPrompt:'지침',prompt:'검토 요청:\n'+'x'.repeat(50_000),env:{PATH:'bin',ANTHROPIC_API_KEY:'k'},onRateLimit:info=>limits.push(info),spawnImpl:cli.spawnImpl});
 assert.equal(result.status,'ok');assert.equal(result.text,'결론: 문제 없음\n');
 const [call]=cli.calls;assert.equal(call.exe,'claude.exe');assert.equal(call.input.length,'검토 요청:\n'.length+50_000);assert.ok(!call.args.some(arg=>arg.includes('x'.repeat(100))),'the request is not on the command line');
 assert.deepEqual(call.cwdEntries,[]);assert.equal(fs.existsSync(call.options.cwd),false);assert.match(path.basename(call.options.cwd),/^ade-claude-/);
 assert.equal(call.options.env.ANTHROPIC_API_KEY,undefined);
 assert.equal(limits.length,1);assert.equal(limits[0].unifiedWindows.seven_day.utilization,0.35);
});

test('timeouts, cancellation and spawn failures come back as values',async()=>{
 const stuck=fakeClaude({hang:true});
 const late=await runClaudeTurn({exe:'claude.exe',model:'m',thinking:'high',systemPrompt:'s',prompt:'p',timeoutMs:20,exitWaitMs:10,env:{},spawnImpl:stuck.spawnImpl});
 assert.equal(late.status,'timeout');assert.equal(stuck.kills.length,1);
 assert.equal(claudeFallbackLabel(late),'Claude CLI 응답 지연 · 기존 연결 사용');
 const controller=new AbortController(),waiting=fakeClaude({hang:true});
 const pending=runClaudeTurn({exe:'claude.exe',model:'m',thinking:'high',systemPrompt:'s',prompt:'p',exitWaitMs:10,env:{},signal:controller.signal,spawnImpl:waiting.spawnImpl});
 controller.abort();assert.deepEqual(await pending,{status:'failed',message:'취소했습니다.'});
 const refused=await runClaudeTurn({exe:'claude.exe',model:'m',thinking:'high',systemPrompt:'s',prompt:'p',env:{},spawnImpl:()=>{throw Object.assign(new Error('spawn claude.exe ENOENT'),{code:'ENOENT'});}});
 assert.equal(refused.status,'missing');
 // 실제 spawn은 실행 파일이 없을 때 예외 대신 'error' 이벤트를 나중에 낸다.
 let cwd;const late404=await runClaudeTurn({exe:'claude.exe',model:'m',thinking:'high',systemPrompt:'s',prompt:'p',env:{},spawnImpl:(exe,args,options)=>{cwd=options.cwd;const child=Object.assign(new EventEmitter(),{pid:undefined,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill(){}});setImmediate(()=>child.emit('error',Object.assign(new Error('spawn claude.exe ENOENT'),{code:'ENOENT'})));return child;}});
 assert.equal(late404.status,'missing');assert.equal(fs.existsSync(cwd),false,'the empty folder is removed after a failure too');
});

test('a rate limit line split across stdout chunks is still read',async()=>{
 const limits=[];
 const spawnImpl=()=>{const child=Object.assign(new EventEmitter(),{pid:1,stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill(){}});child.stdin.on('end',async()=>{for(let at=0;at<ANSWERED.length;at+=29){child.stdout.write(ANSWERED.slice(at,at+29));await new Promise(resolve=>setImmediate(resolve));}child.stderr.end();child.stdout.on('end',()=>setImmediate(()=>child.emit('close',0)));child.stdout.end();});child.stdin.resume();return child;};
 const result=await runClaudeTurn({exe:'claude.exe',model:'m',thinking:'high',systemPrompt:'s',prompt:'p',env:{},onRateLimit:info=>limits.push(info),spawnImpl});
 assert.equal(result.status,'ok');assert.equal(limits.length,1);
});

test('tryClaudeCliFirst runs only when enabled for an Anthropic model, honours the quota file, and keeps it current',async t=>{
 const runtimeDir=tempDir(t),now=1_796_604_000_000,asked=[];
 const run=result=>async input=>{asked.push(input);input.onRateLimit?.({status:'allowed',unifiedWindows:{seven_day:{utilization:0.4,resetsAt:(now+86_400_000)/1000}}});return result;};
 const base={enabled:true,exe:'claude.exe',runtimeDir,provider:'anthropic',model:'claude-fable-5-2',thinking:'high',systemPrompt:'s',prompt:'p',now:()=>now};
 assert.deepEqual(await tryClaudeCliFirst({...base,enabled:false,run:run({status:'ok'})}),{status:'skipped'});
 assert.deepEqual(await tryClaudeCliFirst({...base,provider:'google-vertex',run:run({status:'ok'})}),{status:'skipped'});
 assert.deepEqual(await tryClaudeCliFirst({...base,provider:'github-copilot',run:run({status:'ok'})}),{status:'skipped'},'Claude picked through Copilot stays on Copilot');
 assert.equal((await tryClaudeCliFirst({...base,exe:null,run:run({status:'ok'})})).status,'missing');
 assert.equal(asked.length,0);
 const answered=await tryClaudeCliFirst({...base,run:run({status:'ok',text:'답',usage:{}})});
 assert.equal(answered.status,'ok');assert.equal(answered.model,'claude-fable-5-2');assert.equal(answered.weeklyRemaining,0.6);
 assert.deepEqual([asked[0].systemPrompt,asked[0].prompt,asked[0].thinking],['s','p','high']);
 // 한도 소진은 기록되어 다음 호출은 CLI를 띄우지 않고, 답을 받으면 기록이 지워진다.
 const exhausted=await tryClaudeCliFirst({...base,run:run({status:'exhausted',message:'429'})});
 assert.equal(exhausted.status,'exhausted');assert.ok(exhausted.recheckAt>now);
 const before=asked.length,blocked=await tryClaudeCliFirst({...base,run:run({status:'ok'})});
 assert.equal(blocked.status,'exhausted');assert.equal(asked.length,before,'a recorded exhaustion skips the CLI');
 assert.equal((await tryClaudeCliFirst({...base,now:()=>exhausted.recheckAt+1,run:run({status:'ok',text:'답'})})).status,'ok');
 assert.equal(claudeQuotaBlock(runtimeDir,{now:exhausted.recheckAt+1}),null);
 // 주간 잔여가 20% 미만으로 기록돼 있으면 띄우지 않는다.
 const low=tempDir(t);
 fs.writeFileSync(path.join(low,'claude-quota.json'),JSON.stringify({weekly:{utilization:0.9,remaining:0.1,resetAt:now+3_600_000},checkedAt:now}));
 const reserve=await tryClaudeCliFirst({...base,runtimeDir:low,run:run({status:'ok'})});
 assert.equal(reserve.status,'reserve_low');assert.equal(claudeFallbackLabel(reserve).startsWith('Claude CLI 주간 잔여 10% · 기존 연결 사용'),true);
 // CLI가 알린 거절 시각까지 건너뛴다(rate_limit_event의 rejected → rememberClaudeExhausted의 resetAt).
 const rejectedDir=tempDir(t),resetsAt=now+7_200_000;
 const rejected=await tryClaudeCliFirst({...base,runtimeDir:rejectedDir,run:async input=>{input.onRateLimit({status:'rejected',resetsAt:resetsAt/1000,rateLimitType:'five_hour'});return {status:'exhausted',message:'Claude AI usage limit reached'};}});
 assert.equal(rejected.recheckAt,resetsAt);assert.equal(claudeQuotaBlock(rejectedDir,{now:resetsAt-1})?.status,'exhausted');
 // 실행 함수가 예외를 던져도 값으로 돌아온다.
 const thrown=await tryClaudeCliFirst({...base,now:()=>now+10_000_000,run:async()=>{throw new Error('spawn broke');}});
 assert.deepEqual([thrown.status,thrown.message],['failed','spawn broke']);
});
