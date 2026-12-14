import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTools, terminalEnvironment } from '../src/tools.mjs';
import { ADE_TOOLS } from '../src/platform/ade-tools.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-tools-test-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
test('terminal streams output and reports unsuccessful exit', async () => {
  const events = [], updates = [];
  const tools = createTools({ projectRoot: root, onEvent: event => events.push(event) });
  const result = await tools[0].execute('t1', { command: 'echo adapter-ok; exit 7' }, undefined, update => updates.push(update));
  assert.match(result.content[0].text, /adapter-ok/);
  assert.equal(result.details.exitCode, 7);
  assert.equal(result.details.isError, true);
  assert.ok(events.some(event => event.type === 'terminal_output'));
  assert.ok(updates.length);
  await tools.dispose();
});
test('terminal honours cancellation before spawning', async () => {
  const tools = createTools({ projectRoot: root });
  const controller = new AbortController(); controller.abort();
  const result = await tools[0].execute('t2', { command: 'echo should-not-run' }, controller.signal);
  assert.equal(result.details.cancelled, true);
  await tools.dispose();
});
test('terminal cancels a running process', async () => {
  const tools = createTools({ projectRoot: root });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  const result = await tools[0].execute('t3', { command: process.platform === 'win32' ? 'Start-Sleep -Seconds 30' : 'sleep 30' }, controller.signal);
  clearTimeout(timer);
  assert.equal(result.details.cancelled, true);
  await tools.dispose();
});
test('terminal returns when the shell exits even if a process it started keeps the output pipe open', { timeout: 15000 }, async () => {
  const tools = createTools({ projectRoot: root });
  const command = process.platform === 'win32'
    ? "$i=New-Object System.Diagnostics.ProcessStartInfo;$i.FileName='powershell.exe';$i.Arguments='-NoProfile -Command Start-Sleep -Seconds 60';$i.WorkingDirectory=$env:SystemRoot;$i.UseShellExecute=$false;$i.CreateNoWindow=$true;$p=[System.Diagnostics.Process]::Start($i);echo \"left-running=$($p.Id)\""
    : 'sleep 60 & echo left-running=$!';
  let leftRunning;
  try {
    const started = performance.now();
    const result = await tools[0].execute('held-open', { command });
    leftRunning = Number(/left-running=(\d+)/.exec(result.content[0].text)?.[1]);
    assert.ok(leftRunning, result.content[0].text);
    assert.doesNotThrow(() => process.kill(leftRunning, 0));
    assert.ok(performance.now() - started < 10000);
    assert.equal(result.details.exitCode, 0);
    assert.equal(result.details.isError, false);
    assert.equal(result.details.outputHeldOpen, true);
  } finally {
    if (leftRunning) try { process.kill(leftRunning); } catch { /* Already gone. */ }
    await tools.dispose();
  }
});
test('bridge forwards real results and preview events without forcing NAI guide reads', async () => {
  const calls = [], events = []; let closed = false;
  const tools = createTools({ projectRoot: root, workerId: 'worker-a', onEvent: event => events.push(event), bridgeFactory: async hub => ({
    resume() {}, async stop() {}, async close() { closed = true; }, capabilities: () => ({ browser: { status: 'ready' } }),
    async call(session, name, args) {
      calls.push({ name, args });
      if (name === 'preview') hub.save({ preview: { url: 'http://127.0.0.1:1/p/example' } });
      return { content: [{ type: 'text', text: 'actual result' }] };
    },
  }) });
  const mcp = tools.find(tool => tool.name === 'mcp_tool');
  // 입력은 JSON 객체 문자열 하나뿐이다. 네이티브 세션의 MCP 표면과 같은 모양이고, 예전 이름은 남기지 않는다.
  assert.deepEqual(mcp.parameters.required, ['server', 'tool', 'argumentsJson']);
  assert.deepEqual(Object.keys(mcp.parameters.properties), ['server', 'tool', 'argumentsJson']);
  assert.equal(mcp.parameters, ADE_TOOLS.find(tool => tool.name === 'mcp_tool').inputSchema);
  assert.ok(!tools.some(tool => tool.name === 'mcp_call') && !ADE_TOOLS.some(tool => tool.name === 'mcp_call'));
  const args = { server: 'nai_blue', tool: 'example', argumentsJson: '{}' };
  const first = await mcp.execute('m1', args);
  assert.equal(first.content[0].text, 'actual result');
  assert.equal(first.details.guideRequired, undefined);
  assert.deepEqual(calls.map(call => call.name), ['mcp_tool']);
  await tools.find(tool => tool.name === 'preview').execute('p1', { path: 'x.html' });
  assert.ok(events.some(event => event.type === 'preview'));
  assert.equal((await tools.capabilities()).browser.status, 'ready');
  await tools.dispose(); assert.equal(closed, true);
});
test('unavailable bridge is reported without simulated success', async () => {
  const tools = createTools({ projectRoot: root, bridgeFactory: async () => { throw new Error('bridge offline'); } });
  const result = await tools.find(tool => tool.name === 'browser').execute('b1', { action: 'snapshot' });
  assert.equal(result.details.isError, true); assert.match(result.content[0].text, /bridge offline/);
  assert.equal((await tools.capabilities()).bridge.status, 'unavailable');
  await tools.dispose();
});

test('terminal explicit timeout remains effective and reports timeout rather than user cancel', async () => {
 const tools=createTools({projectRoot:root});
 try{const result=await tools.find(tool=>tool.name==='terminal').execute('deadline',{command:process.platform==='win32'?'Start-Sleep -Seconds 30':'sleep 30',timeoutMs:100});assert.equal(result.details.timedOut,true);assert.equal(result.details.cancelled,false);assert.equal(result.details.isError,true);}finally{await tools.dispose();}
});

test('large terminal output keeps full durable file and clearly marks bounded response tail',async()=>{
 const tools=createTools({projectRoot:root});
 try{
  const command=process.platform==='win32'?"[Console]::Write('BEGIN'+('x'*210000)+'END')":"printf BEGIN; head -c 210000 /dev/zero | tr '\\0' x; printf END";
  const result=await tools.find(tool=>tool.name==='terminal').execute('large-output',{command});
  assert.equal(result.details.isError,false);assert.equal(result.details.outputTruncated,true);assert.equal(result.details.outputBytes,210008);
  const full=fs.readFileSync(result.details.outputPath,'utf8');assert.equal(full,'BEGIN'+'x'.repeat(210000)+'END');assert.match(result.content[0].text,/Output tail; full output:/);assert.ok(result.content[0].text.length<202000);
 }finally{await tools.dispose();}
});

test('terminal hands irreversible commands back without starting a shell',async()=>{
 const events=[],tools=createTools({projectRoot:root,onEvent:event=>events.push(event)});
 try{
  const marker=path.join(root,'guard-marker.txt');
  const result=await tools.find(tool=>tool.name==='terminal').execute('blocked',{command:"Set-Content guard-marker.txt x; npm publish"});
  assert.equal(result.details.isError,true);assert.equal(result.details.blocked,true);
  assert.match(result.content[0].text,/^\[차단: 외부 반영\] .*대상: npm publish/);
  assert.equal(fs.existsSync(marker),false);assert.equal(events.some(event=>event.type==='terminal_output'),false);assert.equal(result.details.outputPath,undefined);
 }finally{await tools.dispose();}
});

test('terminal runs allowed commands after the guard sees the command and resolved cwd',async()=>{
 const seen=[],tools=createTools({projectRoot:root,commandGuard:(command,options)=>{seen.push({command,...options});return {decision:'allow'};}});
 try{
  const result=await tools.find(tool=>tool.name==='terminal').execute('allowed',{command:'echo guard-allowed'});
  assert.match(result.content[0].text,/guard-allowed/);assert.equal(result.details.isError,false);
  assert.deepEqual(seen,[{command:'echo guard-allowed',cwd:path.resolve(root)}]);
 }finally{await tools.dispose();}
});

test('terminal keeps working when the command guard itself fails',async()=>{
 const tools=createTools({projectRoot:root,commandGuard:()=>{throw new Error('guard broke');}});
 try{
  const result=await tools.find(tool=>tool.name==='terminal').execute('guard-failed',{command:'echo guard-failed-open'});
  assert.match(result.content[0].text,/guard-failed-open/);assert.equal(result.details.isError,false);assert.equal(result.details.blocked,undefined);
 }finally{await tools.dispose();}
});

test('terminalEnvironment strips provider keys, ADE bridge tokens, and .env keys while preserving unrelated build vars and allowlisted keys',async()=>{
 const envDir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-tools-env-'));
 const envFile=path.join(envDir,'test.env');
 fs.writeFileSync(envFile,'CUSTOM_SECRET=xyz\nGOOGLE_CLOUD_PROJECT=my-proj\n');
 try{
  const filtered=terminalEnvironment({
   PATH:'bin',
   ANTHROPIC_API_KEY:'sk-ant-1',
   anthropic_workspace_id:'ws-1',
   OPENAI_API_KEY:'sk-1',
   GEMINI_API_KEY:'g-1',
   GOOGLE_APPLICATION_CREDENTIALS:'sa.json',
   GOOGLE_CLOUD_PROJECT:'my-proj',
   GITHUB_PERSONAL_ACCESS_TOKEN:'ghp_1',
   S3_API_ACCESS_TOKEN:'s3-tok',
   EXTRA_BLOCKED:'drop-me',
   ADE_MCP_TOOL_TOKEN:'tok',
   ADE_CLAUDE_TOOL_TOKEN:'tok2',
   CUSTOM_SECRET:'xyz',
   TAURI_SIGNING_PRIVATE_KEY:'keep-build-var',
   ADE_ENV_FILE:envFile,
   ADE_TERMINAL_KEEP_ENV:'GOOGLE_CLOUD_PROJECT',
   ADE_TERMINAL_STRIP_ENV:'EXTRA_BLOCKED',
  });
  assert.equal(filtered.PATH,'bin');
  assert.equal(filtered.TAURI_SIGNING_PRIVATE_KEY,'keep-build-var');
  assert.equal(filtered.GOOGLE_CLOUD_PROJECT,'my-proj');
  for(const secret of ['ANTHROPIC_API_KEY','anthropic_workspace_id','OPENAI_API_KEY','GEMINI_API_KEY','GOOGLE_APPLICATION_CREDENTIALS','GITHUB_PERSONAL_ACCESS_TOKEN','S3_API_ACCESS_TOKEN','EXTRA_BLOCKED','ADE_MCP_TOOL_TOKEN','ADE_CLAUDE_TOOL_TOKEN','CUSTOM_SECRET']){
   assert.equal(secret in filtered,false,`${secret} must be withheld`);
  }
  // 실제 스폰에서도 비밀 환경변수가 셸에 보이지 않아야 한다.
  const tools=createTools({projectRoot:root,env:{...process.env,ANTHROPIC_API_KEY:'should-not-leak',GITHUB_PERSONAL_ACCESS_TOKEN:'should-not-leak-gh',ADE_VISIBLE_CHECK:'visible-ok'}});
  try{
   const command=process.platform==='win32'
    ?'Write-Output "ant=$($env:ANTHROPIC_API_KEY)|gh=$($env:GITHUB_PERSONAL_ACCESS_TOKEN)|ok=$($env:ADE_VISIBLE_CHECK)"'
    :'echo "ant=$ANTHROPIC_API_KEY|gh=$GITHUB_PERSONAL_ACCESS_TOKEN|ok=$ADE_VISIBLE_CHECK"';
   const result=await tools.find(tool=>tool.name==='terminal').execute('env-check',{command});
   assert.match(result.content[0].text,/ant=\|gh=\|ok=visible-ok/);
  }finally{await tools.dispose();}
 }finally{fs.rmSync(envDir,{recursive:true,force:true});}
});

test('createTools with readOnly removes terminal, browser, computer, preview, connections, mcp_tool, and send_message',async()=>{
 const tools=createTools({projectRoot:root,readOnly:true,sendMessage:async()=>({queued:true})});
 try{
  assert.deepEqual(tools.map(tool=>tool.name),['progress']);
  assert.deepEqual(await tools.capabilities(),{readOnly:true});
 }finally{await tools.dispose();}
});
