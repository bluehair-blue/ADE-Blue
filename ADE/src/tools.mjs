import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createDebugLogger,withDebugContext} from './debug-log.mjs';
import {evaluate} from './command-guard.mjs';
import {envFileKeyNames} from './env-file.mjs';
import {MCP_TOOL_INPUT,MCP_TOOL_RENAMED} from './platform/ade-tools.mjs';

// 워커 터미널에 공급자 API 키·ADE 내부 브리지 토큰·일반 토큰 접미사·.env 파일에 선언된 키가 그대로 상속되지 않게 뺀다.
// 사용자가 다른 프로젝트 빌드용으로 OS에 둔 변수(예: TAURI_SIGNING_PRIVATE_KEY)는 .env에 없으면 건드리지 않으며,
// 필요 시 ADE_TERMINAL_KEEP_ENV / ADE_TERMINAL_STRIP_ENV로 예외를 지정할 수 있다.
const TERMINAL_WITHHELD=/^(?:ANTHROPIC_|OPENAI_|GEMINI_API_KEY$|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|GITHUB_PERSONAL_ACCESS_TOKEN$|ADE_(?:MCP|CLAUDE)_TOOL_)|(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|CLIENT_SECRET)$/i;
export function terminalEnvironment(base=process.env,{envKeys,keep,strip}={}){
  const allow=new Set([...String(base.ADE_TERMINAL_KEEP_ENV??'').split(','),...(keep??[])].map(name=>name.trim().toLowerCase()).filter(Boolean));
  const extraStrip=new Set([...String(base.ADE_TERMINAL_STRIP_ENV??'').split(','),...(strip??[])].map(name=>name.trim().toLowerCase()).filter(Boolean));
  const lookupEnv=base===process.env||base.NODE_TEST_CONTEXT||base.ADE_ENV_FILE||base.ADE_SETTINGS_DIR?base:{...base,...(process.env.NODE_TEST_CONTEXT?{NODE_TEST_CONTEXT:process.env.NODE_TEST_CONTEXT}:{})};
  const fromEnvFiles=new Set((envKeys??envFileKeyNames({env:lookupEnv})).map(name=>name.toLowerCase()));
  return Object.fromEntries(Object.entries(base).filter(([name])=>{
    const lower=name.toLowerCase();
    if(allow.has(lower))return true;
    if(extraStrip.has(lower)||fromEnvFiles.has(lower))return false;
    return !TERMINAL_WITHHELD.test(name);
  }));
}

const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string' };
const text = (value, details = {}) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], details });
const redact = value => String(value).replace(/Bearer\s+[^\s]+|(?:sk-|AIza)[A-Za-z0-9_-]+/g, '[redacted]');

// Pi-compatible definitions; no system prompt or provider policy is installed here.
export function createTools({ projectRoot, runtimeDir, workerId = 'worker', onEvent = () => {}, sendMessage, bridgeFactory, getDebugContext=()=>({}), commandGuard=evaluate, env=process.env, readOnly=false } = {}) {
  if (!projectRoot) throw new Error('projectRoot is required');
  projectRoot = path.resolve(projectRoot);
  const safeWorkerId = String(workerId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const outputDir = runtimeDir ? path.join(path.resolve(runtimeDir), 'tools', safeWorkerId) : path.join(projectRoot, 'outputs');
  const session = { key: `ade:${workerId}`, id: safeWorkerId, cwd: projectRoot, outputDir, provider: workerId, state: 'running', generation: 1 };
  const debug=runtimeDir?createDebugLogger({runtimeDir,component:'tools',context:{workerId,projectRoot}}):null;
  let bridgePromise, disposed = false;
  const active = new Set();
  const emit = event => { debug?.write('tool.event',event,{context:{toolCallId:event.toolCallId}});try { onEvent({ workerId, ...event }); } catch { /* UI observers cannot break tool execution. */ } };
  const hub = {
    debug,
    output: (_session, event) => emit({ type: 'tool_event', ...event }),
    save: current => { if (current.preview) emit({ type: 'preview', preview: current.preview }); },
  };
  async function bridge() {
    if (disposed) throw new Error('Tool adapter is closed');
    if (!bridgePromise) bridgePromise = (async () => {
      fs.mkdirSync(outputDir, { recursive: true });
      if (bridgeFactory) return bridgeFactory(hub);
      const { createAdeBroker } = await import('./platform/ade-broker.mjs');
      return createAdeBroker(hub);
    })().catch(error => { bridgePromise = undefined; throw error; });
    return bridgePromise;
  }
  const definition = (name, description, parameters, execute) => ({ name, label: name, description, parameters, execute:async(id,args,signal,onUpdate,...rest)=>withDebugContext({...getDebugContext(),toolCallId:id},async()=>{
    const started=performance.now();debug?.write('tool.start',{name,args,aborted:!!signal?.aborted});
    const abort=()=>debug?.write('tool.cancel_requested',{name},{level:'warn'});signal?.addEventListener('abort',abort,{once:true});
    try{const result=await execute(id,args,signal,onUpdate,...rest);debug?.write('tool.result',{name,result,durationMs:performance.now()-started},{level:result?.isError||result?.details?.isError?'error':'info'});return result;}
    catch(error){debug?.write('tool.error',{name,error,durationMs:performance.now()-started},{level:'error'});throw error;}
    finally{signal?.removeEventListener('abort',abort);}
  }) });
  async function bridged(name, args, signal) {
    if (signal?.aborted) throw new Error('Tool call cancelled before execution');
    const broker = await bridge();
    if (signal?.aborted) throw new Error('Tool call cancelled before execution');
    broker.resume(session);
    const abort = () => { broker.stop(session).catch(error => emit({ type: 'tool_error', tool: name, text: redact(error.message) })); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const result = await broker.call(session, name, args);
      return { ...result, details: { ...(result.details ?? {}), tool: name, isError: Boolean(result.isError), cancelled: Boolean(signal?.aborted) } };
    } finally { signal?.removeEventListener('abort', abort); }
  }
  const tools = readOnly ? [] : [definition('terminal', 'Run a command in the project terminal and stream stdout/stderr.', schema({ command: str, cwd: str, timeoutMs: { type: 'number', minimum: 1 }, shell: str }, ['command']), async (id, args, signal, onUpdate) => {
    if (disposed || signal?.aborted) return text('Terminal cancelled before execution', { isError: true, cancelled: true });
    const cwd = path.resolve(projectRoot, args.cwd || '.');
    if (!fs.statSync(cwd).isDirectory()) throw new Error('Terminal cwd is not a directory');
    let verdict;try{verdict=commandGuard(args.command,{cwd});}catch(error){debug?.write('terminal.guard_error',{error},{level:'warn'});}
    if(verdict&&verdict.decision!=='allow'){debug?.write('terminal.blocked',{cwd,command:args.command,rule:verdict.rule,decision:verdict.decision},{level:'warn'});return text(verdict.message,{isError:true,blocked:true});}
    const shell = args.shell || (process.platform === 'win32' ? 'powershell.exe' : '/bin/sh');
    const shellArgs = process.platform === 'win32' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', args.command] : ['-c', args.command];
    fs.mkdirSync(outputDir,{recursive:true});
    const outputPath=path.join(outputDir,'terminal-'+crypto.randomUUID()+'.log');
    let outputFd=fs.openSync(outputPath,'wx'),outputBytes=0,totalChars=0,outputStorageError;
    return new Promise(resolve => {
      const child = spawn(shell, shellArgs, { cwd, env: terminalEnvironment(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      debug?.write('terminal.spawn',{pid:child.pid,shell,cwd,command:args.command,timeoutMs:args.timeoutMs});
      let output = '', timedOut = false, cancelled = false, failure, settled = false;
      const stop = () => {
        cancelled = !timedOut;
        if (!child.pid) return;
        if (process.platform === 'win32') {
          const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => child.kill());
        } else { try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); } }
      };
      active.add(stop);
      const timer = args.timeoutMs ? setTimeout(() => { timedOut = true; stop(); }, args.timeoutMs) : null;
      signal?.addEventListener('abort', stop, { once: true });
      const chunk = (stream, data) => {
        const value = data.toString();totalChars+=value.length;outputBytes+=Buffer.byteLength(value);
        if(outputFd!==null){try{const bytes=Buffer.from(value);let offset=0;while(offset<bytes.length){const written=fs.writeSync(outputFd,bytes,offset,bytes.length-offset);if(!written)throw Error('Terminal output write made no progress');offset+=written;}}catch(error){outputStorageError=error.message;debug?.write('terminal.output_storage_error',{error,outputPath},{level:'error'});try{fs.closeSync(outputFd);}catch{}outputFd=null;}}
        output = (output + value).slice(-200000);
        emit({ type: 'terminal_output', toolCallId: id, stream, text: value });
        try { onUpdate?.(text(output, { stream, running: true,outputPath,outputBytes,outputTruncated:totalChars>output.length,outputStorageError })); } catch { /* Observer errors do not terminate the process. */ }
      };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', data => chunk('stdout', data)); child.stderr.on('data', data => chunk('stderr', data));
      child.on('error', error => { debug?.write('terminal.process_error',{error},{level:'error'});failure = error.message; });
      let drainTimer = null;
      const finish = (exitCode, exitSignal, outputHeldOpen) => {
        if (settled) return; settled = true;
        clearTimeout(timer); clearTimeout(drainTimer); active.delete(stop); signal?.removeEventListener('abort', stop);
        // Keep reading and discard: closing our end would break the pipe under the process that is still running.
        if (outputHeldOpen) for (const stream of [child.stdout, child.stderr]) { stream.removeAllListeners('data'); stream.resume(); stream.unref?.(); }
        if(outputFd!==null){try{fs.closeSync(outputFd);}catch(error){outputStorageError=error.message;}outputFd=null;}
        const status = { exitCode, signal: exitSignal, cancelled, timedOut,outputPath,outputBytes,outputTruncated:totalChars>output.length,...(outputHeldOpen?{outputHeldOpen}:{}),...(outputStorageError?{outputStorageError}:{}), isError: Boolean(failure || outputStorageError || exitCode !== 0 || cancelled || timedOut) };
        debug?.write('terminal.exit',{pid:child.pid,...status});
        resolve(text((status.outputTruncated?'[Output tail; full output: '+outputPath+']\n':'')+(output || failure || '(no output)') + (outputHeldOpen?'\n[A process this command started is still running; its later output is not captured here.]':'') + '\n[terminal status] ' + JSON.stringify(status), status));
      };
      // A process the command leaves running inherits the output pipes, so 'close' follows that process rather than the shell.
      child.on('exit', (exitCode, exitSignal) => { drainTimer = setTimeout(() => finish(exitCode, exitSignal, true), 1000); });
      child.on('close', (exitCode, exitSignal) => finish(exitCode, exitSignal, false));
      if (signal?.aborted) stop();
    });
  })];
  const specs = readOnly
    ? [['progress', 'Publish a brief progress update.', schema({ text: str }, ['text'])]]
    : [
        ['browser', 'Use the project browser to open a URL (including external docs), inspect its snapshot, interact, or capture.', schema({ action: { enum: ['open','snapshot','click','fill','press','screenshot','close'] }, url: str, selector: str, role: str, name: str, text: str, key: str }, ['action'])],
        ['computer', 'Inspect Windows windows, capture, then interact with the captured window.', schema({ action: { enum: ['windows','capture','click','type','keys','scroll'] }, window: str, x: { type: 'number' }, y: { type: 'number' }, text: str, key: { enum: ['ENTER','TAB','ESC','BACKSPACE','DELETE','CTRL+A','CTRL+C','CTRL+V','CTRL+S','UP','DOWN','LEFT','RIGHT'] }, delta: { type: 'number' } }, ['action'])],
        ['preview', 'Open a project file or local development URL in the side preview.', schema({ path: str, url: str, title: str })],
        ['progress', 'Publish a brief progress update.', schema({ text: str }, ['text'])],
        ['connections', 'Discover configured MCP tools, instructions and resources, or read a resource.', schema({ action: { enum: ['list','tools','resources','read'] }, server: str, uri: str, cursor: str }, ['action'])],
        ['mcp_tool', 'Call a discovered MCP tool using its schema and server instructions. ' + MCP_TOOL_RENAMED, MCP_TOOL_INPUT],
      ];
  for (const [name, description, parameters] of specs) tools.push(definition(name, description, parameters, async (_id, args, signal) => {
    try { return await bridged(name, args, signal); }
    catch (error) { debug?.write('tool.bridge_error',{name,error},{level:'error'});return text(redact(error.message), { isError: true, tool: name, cancelled: Boolean(signal?.aborted) }); }
  }));
  if (sendMessage && !readOnly) tools.push(definition('send_message', 'Send a message to another worker.', schema({ recipient: str, message: str }, ['recipient','message']), async (_id, args) => text(await sendMessage({ from: workerId, ...args }))));
  Object.defineProperties(tools, {
    dispose: { value: async () => { disposed = true; for (const stop of active) stop(); try{if (bridgePromise) await (await bridgePromise).close();}finally{debug?.write('tools.closed',{});await debug?.close();} } },
    capabilities: { value: async () => { if (readOnly) return { readOnly: true }; try { return { terminal: { status: 'ready' }, ...(await bridge()).capabilities(session) }; } catch (error) { return { terminal: { status: 'ready' }, bridge: { status: 'unavailable', error: redact(error.message) } }; } } },
  });
  return tools;
}
