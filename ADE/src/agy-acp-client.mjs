// 수정 없는 공식 AGY CLI(`agy acp --disable-telemetry`)를 JSON-RPC 2.0 stdio로 제어하는 ACP 클라이언트.
// 모든 셸 명령 권한 요청은 command-guard.mjs로 검사해 금지 명령만 자동 거절하고 안전 작업은 자동 승인한다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { AGY_TIMEOUT_MS, agyEnvironment, clearStaleAgyAuthState } from './agy-cli.mjs';
import { evaluate as evaluateCommand } from './command-guard.mjs';

const EXHAUSTED = /RESOURCE_EXHAUSTED|ResourceExhausted/i;
const LOGGED_OUT = /not logged in|authentication required|-32000/i;
const UNSUPPORTED = /invalid model selection|unknown model/i;

export function classifyAcpError(error) {
  const message = String(error?.message || error || '');
  if (EXHAUSTED.test(message)) return 'exhausted';
  if (LOGGED_OUT.test(message)) return 'logged_out';
  if (UNSUPPORTED.test(message)) return 'unsupported';
  return 'failed';
}

const ACP_READ_ONLY_KINDS = new Set(['read', 'search', 'fetch']);
const ACP_READ_ONLY_TOOLS = /^(?:read_file|view_file|grep_search|find_by_name|list_dir|search_web|read_url_content|get_file_outline|view_file_outline|view_code_item)$/i;

/**
 * ACP session/request_permission 요청을 판정한다.
 * noTools=true이면 읽기·검색 도구를 포함한 모든 도구 권한 요청을 거절한다(도구 없는 헤드리스 호출용).
 * readOnly=true이면 셸 명령과 비-읽기 도구를 모두 기본 거절(default-deny)하고 명시적 읽기 도구만 허용한다.
 * 일반 모드에서는 run_command(또는 kind==='execute')를 command-guard.mjs로 검사해 금지 명령만 거절하고 나머지는 자동 승인한다.
 */
export function evaluateAcpPermission(params, { cwd, evaluate = evaluateCommand, readOnly = false, noTools = false } = {}) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const allowOption = options.find(o => o.kind === 'allow_once' || /^allow$/i.test(o.optionId || o.name || '')) ?? options[0];
  const denyOption = options.find(o => o.kind === 'reject_once' || /^deny$/i.test(o.optionId || o.name || ''));
  const toolCall = params?.toolCall ?? {};
  const isCommand = toolCall.name === 'run_command' || toolCall.kind === 'execute';
  if (noTools) {
    const cmd = isCommand ? (toolCall.args?.CommandLine ?? toolCall.rawInput?.CommandLine ?? toolCall.args?.command ?? toolCall.rawInput?.command ?? '') : '';
    return {
      allow: false,
      optionId: denyOption?.optionId ?? null,
      command: typeof cmd === 'string' && cmd.trim() ? cmd : null,
      verdict: { decision: 'deny', rule: 'no_tools', message: `도구 없는 헤드리스 실행에서는 도구를 사용할 수 없습니다: ${toolCall.name || toolCall.kind || 'unknown'}` },
    };
  }
  if (readOnly) {
    if (isCommand) {
      const cmd = toolCall.args?.CommandLine ?? toolCall.rawInput?.CommandLine ?? toolCall.args?.command ?? toolCall.rawInput?.command ?? '';
      return {
        allow: false,
        optionId: denyOption?.optionId ?? null,
        command: typeof cmd === 'string' && cmd.trim() ? cmd : null,
        verdict: { decision: 'deny', rule: 'read_only', message: '읽기 전용 작업에서는 셸 명령을 실행할 수 없습니다.' },
      };
    }
    const isReadTool = ACP_READ_ONLY_KINDS.has(toolCall.kind) || ACP_READ_ONLY_TOOLS.test(String(toolCall.name || ''));
    if (!isReadTool) {
      return {
        allow: false,
        optionId: denyOption?.optionId ?? null,
        command: null,
        verdict: { decision: 'deny', rule: 'read_only', message: `읽기 전용 작업에서는 허용되지 않는 도구입니다: ${toolCall.name || toolCall.kind || 'unknown'}` },
      };
    }
    return {
      allow: !!allowOption,
      optionId: allowOption?.optionId ?? null,
      command: null,
      verdict: { decision: 'allow' },
    };
  }
  if (isCommand) {
    const cmd = toolCall.args?.CommandLine ?? toolCall.rawInput?.CommandLine ?? toolCall.args?.command ?? toolCall.rawInput?.command ?? '';
    if (typeof cmd === 'string' && cmd.trim()) {
      const verdict = evaluate(cmd, { cwd });
      if (verdict?.decision && verdict.decision !== 'allow') {
        return {
          allow: false,
          optionId: denyOption?.optionId ?? null,
          command: cmd,
          verdict,
        };
      }
    }
  }
  return {
    allow: !!allowOption,
    optionId: allowOption?.optionId ?? null,
    command: null,
    verdict: { decision: 'allow' },
  };
}

/**
 * AGY ACP 상주 프로세스 하나를 관리한다.
 * ensureSession()으로 최초 초기화·세션 생성 및 모델/추론/모드 동기화를 수행한다.
 */
export function createAgyAcpClient({
  exe,
  cwd,
  geminiDir = null,
  mcpServers = [],
  systemPromptAppend = '',
  resumeSessionId = null,
  verifyResume = null,
  env = process.env,
  extraEnv = {},
  onUpdate = () => {},
  onGuardBlock = () => {},
  onStderr = () => {},
  evaluate = evaluateCommand,
  readOnly = false,
  noTools = false,
  spawnImpl = spawn,
  requestTimeoutMs = 60_000,
  exitWaitMs = 5_000,
}) {
  let closing = Promise.resolve();
  let child = null;
  let rl = null;
  let closed = false;
  let nextId = 1;
  let sessionId = null;
  let resumedSession = false;
  let currentModel = null;
  let currentThinking = null;
  let currentMode = null;
  let initPromise = null;
  let activePrompt = null;
  const pending = new Map();

  const rejectAll = error => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  function writeJson(payload) {
    if (!child?.stdin?.writable) throw Error('AGY ACP stdin is not writable');
    child.stdin.write(JSON.stringify(payload) + '\n');
  }

  function sendRequest(method, params, { timeoutMs = requestTimeoutMs, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (closed || !child) return reject(Error('AGY ACP client is not running'));
      const id = nextId++;
      let timer;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        reject(Object.assign(Error('AGY ACP request cancelled'), { name: 'AbortError' }));
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(Error(`AGY ACP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        timer,
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
      });
      try {
        writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  function sendNotification(method, params) {
    if (closed || !child?.stdin?.writable) return;
    try { writeJson({ jsonrpc: '2.0', method, params }); } catch {}
  }

  function handleLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }

    // 응답 (Agent -> Client)
    if (msg.id !== undefined && pending.has(msg.id) && ('result' in msg || 'error' in msg)) {
      const entry = pending.get(msg.id);
      if (msg.error) {
        const text = typeof msg.error === 'string' ? msg.error : (msg.error.message || JSON.stringify(msg.error));
        const err = Error(text);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 에이전트 요청 (Agent -> Client): 권한 요청 등
    if (msg.id !== undefined && msg.method) {
      if (msg.method === 'session/request_permission') {
        const decision = evaluateAcpPermission(msg.params, { cwd, evaluate, readOnly, noTools });
        if (!decision.allow && decision.verdict?.decision !== 'allow') {
          try { onGuardBlock({ command: decision.command, verdict: decision.verdict, toolCall: msg.params?.toolCall }); } catch {}
        }
        const outcome = decision.optionId
          ? { outcome: 'selected', optionId: decision.optionId }
          : { outcome: 'cancelled' };
        try { writeJson({ jsonrpc: '2.0', id: msg.id, result: { outcome } }); } catch {}
        return;
      }
      try { writeJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } }); } catch {}
      return;
    }

    // 알림 (session/update)
    if (msg.method === 'session/update' && msg.params?.update) {
      try { onUpdate(msg.params.update, msg.params.sessionId); } catch {}
    }
  }

  function startProcess() {
    if (child) return;
    const isolatedGeminiDir = typeof geminiDir === 'string' && geminiDir.trim() ? geminiDir.trim() : null;
    if (isolatedGeminiDir) {
      clearStaleAgyAuthState({ filePath: path.join(isolatedGeminiDir, 'antigravity-cli', 'cache', 'acp-auth-state.json') });
    } else {
      clearStaleAgyAuthState({ env });
    }
    const args = ['acp', '--disable-telemetry', ...(isolatedGeminiDir ? ['--gemini-dir', isolatedGeminiDir] : [])];
    child = spawnImpl(exe, args, {
      cwd,
      // 전역 ~/.gemini를 쓰는 일반 세션만 ADE_AGY_ACP=1 표식을 달아 전역 AGY 훅이 ADE 세션으로 알아보게 한다.
      env: { ...agyEnvironment(env), ...(isolatedGeminiDir ? {} : { ADE_AGY_ACP: '1' }), ...extraEnv },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    rl = readline.createInterface({ input: child.stdout });
    rl.on('line', handleLine);
    child.stderr.on('data', chunk => { try { onStderr(String(chunk)); } catch {} });
    child.stdin.on('error', () => {});
    child.on('error', error => {
      const dead = child;
      child = null;
      sessionId = null;
      initPromise = null;
      if (dead) rejectAll(error);
    });
    child.on('close', code => {
      const dead = child;
      child = null;
      sessionId = null;
      initPromise = null;
      rl?.close();
      rl = null;
      if (dead) rejectAll(Error(`AGY ACP process exited (${code ?? 'signal'})`));
    });
  }

  async function ensureSession({ model, thinkingLevel = 'high', mode = 'default' } = {}) {
    if (closed) throw Error('AGY ACP client is closed');
    if (!sessionId) {
      initPromise ??= (async () => {
        startProcess();
        const initResult = await sendRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'ade-pi', version: '1.0.0' },
        });
        const newParams = {
          cwd,
          mcpServers,
          ...(systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } } : {}),
        };
        const canResume = !!(
          resumeSessionId &&
          (initResult?.agentCapabilities?.sessionCapabilities?.resume || initResult?.agentCapabilities?.session_capabilities?.resume)
        );
        let opened = null;
        if (canResume) {
          try {
            const candidate = await sendRequest('session/resume', { sessionId: resumeSessionId, ...newParams });
            const ok = verifyResume ? await verifyResume() : true;
            if (ok) {
              opened = candidate;
              sessionId = candidate?.sessionId || resumeSessionId;
              resumedSession = true;
            } else {
              const staleId = candidate?.sessionId || resumeSessionId;
              try { await sendRequest('session/close', { sessionId: staleId }); } catch {}
            }
          } catch {}
        }
        if (!opened) {
          opened = await sendRequest('session/new', newParams);
          sessionId = opened.sessionId;
          resumedSession = false;
        }
        const opts = Array.isArray(opened?.configOptions) ? opened.configOptions : [];
        currentModel = opts.find(o => o.id === 'model')?.currentValue ?? null;
        currentThinking = opts.find(o => o.id === 'thought_level')?.currentValue ?? null;
        currentMode = opts.find(o => o.id === 'mode')?.currentValue ?? null;
        return sessionId;
      })().catch(error => {
        initPromise = null;
        throw error;
      });
      await initPromise;
    }

    if (model && model !== currentModel) {
      await sendRequest('session/set_config_option', { sessionId, configId: 'model', value: model });
      currentModel = model;
      currentThinking = null;
    }
    if (thinkingLevel && thinkingLevel !== currentThinking) {
      await sendRequest('session/set_config_option', { sessionId, configId: 'thought_level', value: thinkingLevel });
      currentThinking = thinkingLevel;
    }
    if (mode && mode !== currentMode) {
      await sendRequest('session/set_config_option', { sessionId, configId: 'mode', value: mode });
      currentMode = mode;
    }
    return sessionId;
  }

  async function prompt({ promptBlocks, model, thinkingLevel = 'high', mode = readOnly && !noTools ? 'plan' : 'default', signal, timeoutMs = 0 }) {
    const sid = await ensureSession({ model, thinkingLevel, mode });
    const onAbort = () => sendNotification('session/cancel', { sessionId: sid });
    if (signal?.aborted) {
      onAbort();
      throw Object.assign(Error('AGY ACP prompt cancelled'), { name: 'AbortError' });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    let entry = null;
    try {
      const reqPromise = sendRequest('session/prompt', { sessionId: sid, prompt: promptBlocks }, { timeoutMs, signal });
      entry = {
        sessionId: sid,
        settled: false,
        promise: reqPromise.then(() => { entry.settled = true; }, () => { entry.settled = true; }),
      };
      activePrompt = entry;
      return await reqPromise;
    } finally {
      if (entry && activePrompt === entry) activePrompt = null;
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 진행 중인 session/prompt에만 session/cancel을 보내고 graceMs 안에 정상 취소 응답이 오기를 기다린다.
   * 응답이 제때 오면 같은 AGY 세션을 유지하고, 지연되면 프로세스를 안전하게 닫아 다음 턴과 겹치지 않게 한다.
   */
  async function cancelPrompt({ graceMs = 2500 } = {}) {
    const current = activePrompt;
    if (!current || current.settled || closed) return { cancelled: false, settled: true, closed: false };
    sendNotification('session/cancel', { sessionId: current.sessionId });
    let timer;
    const outcome = await Promise.race([
      current.promise.then(() => 'settled'),
      new Promise(resolve => {
        timer = setTimeout(() => resolve('timeout'), Math.max(0, graceMs));
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (outcome === 'settled') return { cancelled: true, settled: true, closed: false };
    await close();
    return { cancelled: true, settled: false, closed: true };
  }

  /** 프로세스를 끝낸다. 돌려주는 약속은 프로세스가 실제로 끝났을 때(늦어도 exitWaitMs 뒤) 풀린다. */
  function close() {
    if (closed) return closing;
    closed = true;
    const proc = child;
    child = null;
    sessionId = null;
    resumedSession = false;
    initPromise = null;
    rl?.close();
    rl = null;
    rejectAll(Error('AGY ACP client closed'));
    if (!proc) return closing;
    // 같은 폴더를 이어받는 쪽이 아직 죽지 않은 AGY와 겹치지 않도록, 기다릴 수 있게 한다.
    closing = new Promise(resolve => {
      const timer = setTimeout(resolve, exitWaitMs);
      timer.unref?.();
      proc.once?.('close', () => { clearTimeout(timer); resolve(); });
    });
    try { proc.stdin?.end(); } catch {}
    if (process.platform === 'win32' && proc.pid) {
      try {
        spawnImpl('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          .on?.('error', () => { try { proc.kill(); } catch {} });
      } catch {
        try { proc.kill(); } catch {}
      }
    } else {
      try { proc.kill(); } catch {}
    }
    return closing;
  }

  return {
    get sessionId() { return sessionId; },
    get resumed() { return resumedSession; },
    get running() { return !!child && !closed; },
    ensureSession,
    prompt,
    cancelPrompt,
    close,
  };
}

/** 도구 호출 갱신에서 결과 글을 꺼낸다. */
export function acpToolOutput(update) {
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  if (update.rawOutput && typeof update.rawOutput === 'object') {
    if (typeof update.rawOutput.output === 'string') return update.rawOutput.output;
    try { return JSON.stringify(update.rawOutput); } catch {}
  }
  if (Array.isArray(update.content)) {
    const texts = update.content.map(item => item?.content?.text ?? item?.text ?? '').filter(Boolean);
    if (texts.length) return texts.join('\n');
  }
  return '';
}

const TOOL_ENDED = new Set(['completed', 'failed', 'error', 'cancelled']);
const printUsage = usage => usage && typeof usage === 'object' ? {
  input_tokens: usage.inputTokens ?? 0,
  output_tokens: usage.outputTokens ?? 0,
  thinking_tokens: usage.thoughtTokens ?? 0,
  cache_read_tokens: usage.cachedReadTokens ?? 0,
  total_tokens: usage.totalTokens ?? 0,
} : undefined;

const VALID_OK_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests']);

/**
 * 프로젝트 폴더에서 도는 AGY 실행 하나(위임 작업, 협의 의견, 격리 헤드리스 호출)를 ACP로 돌린다.
 * 비대화 실행(`agy --print`)은 허가를 물을 수 없어 AGY가 셸 명령을 그대로 돌린다. ACP는 명령마다 허가를 물어 오므로 command-guard가 판정한다.
 * 받는 값과 돌려주는 값, onStep에 넘기는 단계의 모양은 agy-cli.mjs의 runAgyTurn과 같다. model은 '모델-추론수준'이다.
 */
export async function runAgyAcpTurn({ exe, model, prompt, cwd, geminiDir = null, readOnly = false, noTools = false, onStep = () => {}, timeoutMs = 0, env = process.env, signal, clientFactory = createAgyAcpClient }) {
  const named = /^(.+)-(low|medium|high|xhigh)$/.exec(model ?? '');
  if (!named) return { status: 'unsupported', message: `AGY 모델 이름을 읽지 못했습니다: ${model}` };
  if (signal?.aborted) return { status: 'failed', message: '취소했습니다.' };
  const started = Date.now(), denied = [], tools = new Map();
  let steps = 0, answerStep = null, answer = '', afterTool = false, timedOut = false, stderrTail = '';
  const step = value => { try { onStep(value); } catch {} };
  const classifyWithFallback = (primary, secondary) => {
    if (/timed out/i.test(primary)) return 'timeout';
    const primaryKind = classifyAcpError(primary);
    if (primaryKind !== 'failed' || !secondary) return primaryKind;
    if (/timed out/i.test(secondary)) return 'timeout';
    return classifyAcpError(secondary);
  };
  const client = clientFactory({
    exe, cwd, env, mcpServers: [],
    ...(geminiDir ? { geminiDir } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(noTools ? { noTools: true } : {}),
    onStderr: chunk => { stderrTail = (stderrTail + String(chunk)).slice(-2000); },
    onGuardBlock: info => denied.push(String(info?.command || info?.toolCall?.name || info?.toolCall?.kind || 'run_command').replace(/\s+/g, ' ').slice(0, 80) || 'run_command'),
    onUpdate: update => {
      const kind = update?.sessionUpdate;
      if (kind === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
        // 도구가 시작되거나 끝난 뒤에 나온 글은 새 단계다. 마지막 단계의 글이 이 실행의 답이다.
        if (answerStep === null || afterTool) { answerStep = steps++; answer = ''; afterTool = false; }
        answer += update.content.text;
        step({ step_type: 'agent_response', step_index: answerStep, text_delta: update.content.text });
        return;
      }
      if (kind !== 'tool_call' && kind !== 'tool_call_update') return;
      const id = update.toolCallId ?? `acp-${steps}`;
      if (!tools.has(id)) { answerStep = null; tools.set(id, { index: steps++, ended: false }); }
      const tool = tools.get(id), ended = TOOL_ENDED.has(update.status), parameters = update.args ?? update.rawInput;
      if (tool.ended) return;
      // 이름과 인자는 뒤따르는 갱신에 실려 오기도 한다.
      if (update.name) tool.name = update.name;
      if (parameters !== undefined) tool.parameters = parameters;
      tool.ended = ended;
      if (ended) afterTool = true;
      step({
        step_type: 'tool', step_index: tool.index, tool_name: tool.name,
        tool_info: { name: tool.name, parameters: tool.parameters, ...(ended ? { output: acpToolOutput(update) } : {}) },
        state: !ended ? 'ACTIVE' : update.status === 'completed' ? 'DONE' : 'ERROR',
      });
    },
  });
  // 취소와 시간 제한은 프로세스를 끝내는 것으로 건다. 세션을 여는 중이든 답을 기다리는 중이든 같은 길로 멈춘다.
  const stop = () => { void client.close(); };
  signal?.addEventListener('abort', stop, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; stop(); }, timeoutMs) : null;
  try {
    const mode = readOnly && !noTools ? 'plan' : 'default';
    const result = await client.prompt({ promptBlocks: [{ type: 'text', text: prompt }], model: named[1], thinkingLevel: named[2], ...(mode !== 'default' ? { mode } : {}), signal });
    const usage = printUsage(result?.usage), measured = { ...(usage ? { usage } : {}), durationMs: Date.now() - started };
    if (usage) step({ step_type: 'agent_response', step_index: answerStep ?? steps++, usage });
    const stopReason = result?.stopReason;
    if (stopReason === 'cancelled') {
      if (denied.length && !signal?.aborted) return { status: 'denied', message: `허가가 필요한 도구(${denied.join(', ')})를 쓰려다 거절돼 답을 내지 못했습니다.`, ...measured };
      return { status: 'failed', message: '취소했습니다.' };
    }
    if (stopReason && !VALID_OK_STOP_REASONS.has(stopReason)) {
      const stderr = stderrTail.trim();
      const detail = (stderr ? `${stopReason}: ${stderr}` : stopReason).slice(0, 2000);
      return { status: classifyWithFallback(stopReason, stderr), message: detail, ...measured };
    }
    // 답은 마지막 도구 뒤에 나온 글이다. 도구로 끝났으면 답이 없는 것이다.
    const text = answerStep === null ? '' : answer;
    if (text.trim()) return { status: 'ok', text, ...measured, ...(stopReason === 'max_tokens' ? { truncated: true } : {}), ...(denied.length ? { deniedActions: denied } : {}) };
    if (denied.length) return { status: 'denied', message: `허가가 필요한 도구(${denied.join(', ')})를 쓰려다 거절돼 답을 내지 못했습니다.`, ...measured };
    return { status: 'empty', message: '빈 답을 냈습니다.', ...measured };
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return { status: 'failed', message: '취소했습니다.' };
    if (timedOut) return { status: 'timeout', message: `${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다.` };
    const base = String(error?.message || error);
    const stderr = stderrTail.trim();
    const message = (stderr && !base.includes(stderr) ? `${base}\n${stderr}` : base).slice(0, 2000);
    return { status: classifyWithFallback(base, stderr), message };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    // 넘겨받는 Pi 워커가 같은 폴더에서 일하므로 AGY가 끝난 것을 보고 돌려준다.
    await client.close();
  }
}

// 도구 없는 헤드리스 격리 호출용 AGY 내부 설정.
// 2026-12-18 실측(AGY 1.6.0): 격리 --gemini-dir/antigravity-cli/settings.json에 기록하면
// ACP 권한 요청 전 AGY 내부 정책 층에서 작업 폴더 밖 읽기·명령·MCP·웹 호출을 즉시 차단한다.
export const ISOLATED_HEADLESS_AGY_SETTINGS = Object.freeze({
  allowNonWorkspaceAccess: false,
  agentMode: '',
  toolPermission: 'strict',
  permissions: Object.freeze({
    deny: Object.freeze([
      'command(*)', 'mcp(*)', 'read_url(*)', 'write_file(*)', 'edit_file(*)',
      'read_file(*)', 'view_file(*)', 'list_dir(*)', 'grep_search(*)', 'find_by_name(*)', 'search_web(*)',
    ]),
  }),
});

const STALE_ISOLATED_MS = 24 * 60 * 60 * 1000;

function cleanupStaleIsolatedDirs(tmpRoot, prefix, now = Date.now()) {
  if (typeof prefix !== 'string' || !prefix.startsWith('ade-') || prefix.length < 6) return;
  try {
    for (const entry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const full = path.join(tmpRoot, entry.name);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > STALE_ISOLATED_MS) fs.rmSync(full, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

/**
 * 도구 없는 헤드리스 AGY 호출(검토 비서, 할 일 판정기)을 빈 임시 작업 폴더와 격리 `--gemini-dir`에서 실행한다.
 * 전역 GEMINI.md, skills.json, ~/.agents/skills, mcp_config.json, hooks.json 주입을 차단하면서 Windows 키링 구독 로그인은 유지한다.
 */
export async function runIsolatedAgyTurn({
  prefix = 'ade-agy-headless-',
  timeoutMs,
  runTurn = runAgyAcpTurn,
  tmpRoot = os.tmpdir(),
  ...input
}) {
  const safePrefix = typeof prefix === 'string' && prefix.startsWith('ade-') && prefix.length >= 6 ? prefix : 'ade-agy-headless-';
  const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : AGY_TIMEOUT_MS;
  cleanupStaleIsolatedDirs(tmpRoot, safePrefix);
  let root = null;
  try {
    root = fs.mkdtempSync(path.join(tmpRoot, safePrefix));
    const cwd = path.join(root, 'ws');
    const geminiDir = path.join(root, 'gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify(ISOLATED_HEADLESS_AGY_SETTINGS));
    return await runTurn({
      ...input,
      cwd,
      geminiDir,
      readOnly: true,
      noTools: true,
      timeoutMs: effectiveTimeoutMs,
    });
  } catch (error) {
    return { status: 'failed', message: String(error?.message || error).slice(0, 2000) };
  } finally {
    if (root) {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {}
    }
  }
}
