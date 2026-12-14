// Anthropic 계열 위임 워커를 Claude Code CLI 구독으로 먼저 실행하고,
// 주간 잔여량이 예비율 미만이거나 CLI가 실패하면 같은 워커의 Pi 세션(Anthropic API 등)으로 인계한다.
// 단, 고단가 조합(Claude Fable xhigh·max)은 유료 Anthropic API로 자동 폴백하지 않고 차단한다.
// 앞에 AGY 3p 단계가 있으면(worker.mjs) 같은 기억(worker-handoff.mjs)을 써서, AGY가 맡았던 것을 이 단계와 Pi 세션에 전한다.
import { runClaude } from './claude-runtime.mjs';
import {
  DEFAULT_CLAUDE_RESERVE_RATIO,
  classifyClaudeError,
  claudeApiFallbackBlocked,
  claudeFailureHead,
  claudeFallbackBlockedError,
  claudeFallbackBlockedLabel,
  claudeFallbackLabel,
  claudeQuotaBlock,
  forgetClaudeExhausted,
  readClaudeQuotaSummary,
  recordClaudeRateLimit,
  rememberClaudeExhausted,
} from './claude-quota.mjs';
import { createWorkerHandoff } from './worker-handoff.mjs';

export const claudeRouteLabel = (result, served) => {
  if (result.status === 'ok') {
    const pct = typeof result.weeklyRemaining === 'number' ? ` · 주간 ${Math.round(result.weeklyRemaining * 100)}%` : '';
    return `Claude CLI 구독 · ${result.model}${pct}`;
  }
  return claudeFallbackLabel(result) + (served ? ` → ${served}` : '');
};

/**
 * 워커 하나의 "Claude CLI 먼저".
 * 주간 잔여 >= reserveRatio이면 공식 Claude Code CLI(구독)로 실행하고,
 * 미만(< 20%)이거나 실패하면 Pi 세션(Copilot → Anthropic API)에 앞 대화를 붙여 넘긴다.
 * handoff: 다른 단계와 함께 쓰는 기억(createWorkerHandoff). 주면 실행을 시작할 때 begin()은 부르는 쪽이 한다. 안 주면 이 단계 혼자 쓰는 것을 만든다.
 */
export function createClaudeCliFirst({
  enabled,
  exe,
  runtimeDir,
  provider,
  worker,
  project,
  tools,
  getPromptText,
  getNotice = () => undefined,
  connectionLabel,
  emit,
  isCancelled = () => false,
  requestParts = false,
  trace = () => {},
  reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO,
  now = Date.now,
  runImpl = runClaude,
  handoff,
  nextStage = 'pi',
  canHandOffToNext,
}) {
  const shared = Boolean(handoff), memory = handoff ?? createWorkerHandoff();
  let controller, running, nativeSessionId = worker?.nativeSessionId, shown;
  const eligible = () => enabled && provider === 'anthropic';
  const fallbackBlocked = () => claudeApiFallbackBlocked({ provider, model: worker?.model, thinking: worker?.thinkingLevel });
  const resolveNextStage = run => (nextStage === 'agy' && (!canHandOffToNext || canHandOffToNext(run)) ? 'agy' : 'pi');
  const report = data => {
    if (data.label === shown) return;
    shown = data.label;
    emit('route', data);
  };
  const toNext = (message, target = nextStage) => ({ message: memory.messageFor(target, message) });
  // 다음 단계(AGY 3p 또는 Pi 세션)로 넘긴다.
  const handOff = (run, reason, { toolSteps = 0, wrote = false, detail } = {}) => {
    const target = resolveNextStage(run), toAgy = target === 'agy';
    memory.stopped('claudeCli', reason, { toolSteps, label: toAgy ? `${claudeFailureHead(reason)} · AGY(3p)로 넘김` : claudeFallbackLabel(reason) });
    const label = memory.routeLabel(toAgy ? undefined : connectionLabel);
    report({ via: toAgy ? 'agy' : 'connection', label, ...(detail ? { reason: detail } : {}) });
    if (wrote) emit('output', { delta: `\n\n---\n${label}\n\n` });
    return toNext(run.message, target);
  };
  const blockFallback = (reason, { toolSteps = 0, changedFiles = false, outputText = '' } = {}) => {
    memory.blocked();
    const label = claudeFallbackBlockedLabel(reason);
    const errorMessage = claudeFallbackBlockedError(reason, { model: worker?.model, thinking: worker?.thinkingLevel, toolSteps, changedFiles });
    trace('claude_cli.fallback_blocked', { status: reason.status, model: worker?.model, thinking: worker?.thinkingLevel, message: reason.message, toolSteps, changedFiles, recheckAt: reason.recheckAt }, 'warn');
    report({ via: 'blocked', label, ...(reason.message ? { reason: String(reason.message).replace(/\s+/g, ' ').slice(0, 300) } : {}) });
    if (outputText) emit('output', { delta: `\n\n---\n${label}\n\n` });
    return { completion: { type: 'run_failed', data: { error: errorMessage, ...(outputText ? { text: outputText } : {}) } } };
  };

  async function attempt(run) {
    const { runId, message } = run;
    if (!eligible()) return toNext(message, resolveNextStage(run));
    if (!exe()) {
      const reason = { status: 'missing', message: 'Claude CLI 실행 파일을 찾지 못했습니다.' };
      if (fallbackBlocked()) return blockFallback(reason);
      return handOff(run, reason, { detail: reason.message });
    }
    const blocked = claudeQuotaBlock(runtimeDir, { now: now(), reserveRatio, model: worker?.model });
    if (blocked) {
      if (fallbackBlocked()) return blockFallback(blocked);
      return handOff(run, blocked);
    }
    controller = new AbortController();
    let toolSteps = 0, changedFiles = false, wrote = false, outputText = '', lastResetAt = null, lastWeeklyRemaining = null;
    const notice = getNotice();
    // 이 세션이 보지 못한 것(AGY가 답한 앞 실행, 이번 지시를 AGY가 하다 만 것)을 지시 앞에 붙인다.
    const instruction = memory.messageFor('claudeCli', message);
    const userMessage = notice ? `${notice}\n\n${instruction}` : instruction;
    try {
      const result = await runImpl({
        worker,
        project,
        promptText: getPromptText(),
        message: userMessage,
        runtimeDir,
        requestParts,
        runId,
        tools,
        readOnly: !!worker?.readOnly,
        sessionId: nativeSessionId,
        signal: controller.signal,
        onRateLimit: info => {
          try {
            const saved = recordClaudeRateLimit(runtimeDir, info, { now: now(), reserveRatio, model: worker?.model });
            if (saved?.weekly && typeof saved.weekly.remaining === 'number') lastWeeklyRemaining = saved.weekly.remaining;
            if (saved?.modelExhaustedUntil || saved?.exhaustedUntil) lastResetAt = saved.modelExhaustedUntil ?? saved.exhaustedUntil;
          } catch {}
        },
        onEvent: e => {
          if (e.type === 'native_session') nativeSessionId = e.nativeSessionId;
          if (e.type === 'output' && e.delta) { wrote = true; outputText += e.delta; }
          if (e.type === 'tool_start') toolSteps++;
          const name = e.name === 'Write' ? 'write' : e.name === 'Edit' ? 'edit' : e.name;
          emit(e.type, { ...e, ...(name ? { name } : {}), ...(e.args?.file_path ? { args: { ...e.args, path: e.args.file_path } } : {}) });
          if (e.type === 'tool_end' && ['write', 'edit'].includes(name) && !e.isError) { changedFiles = true; emit('files_changed', {}); }
        },
      });
      nativeSessionId = result.sessionId ?? nativeSessionId;
      try { forgetClaudeExhausted(runtimeDir, { model: worker?.model }); } catch {}
      const summary = readClaudeQuotaSummary(runtimeDir, { now: now(), reserveRatio, model: worker?.model });
      const weeklyRemaining = lastWeeklyRemaining ?? summary.weeklyRemaining;
      memory.answered('claudeCli', message, result.text);
      memory.delivered('claudeCli');
      report({ via: 'claude-cli', label: memory.routeLabel(claudeRouteLabel({ status: 'ok', model: worker.model, weeklyRemaining })) });
      trace('claude_cli.result', { status: 'ok', model: worker.model, weeklyRemaining, usage: result.usage });
      return { completion: { type: 'run_finished', data: { text: result.text, nativeSessionId, usage: result.usage } } };
    } catch (error) {
      if (isCancelled() || error?.name === 'AbortError') return { completion: { type: 'cancelled', data: {} } };
      const status = classifyClaudeError(error);
      let recheckAt;
      if (status === 'exhausted') {
        try { recheckAt = rememberClaudeExhausted(runtimeDir, { now: now(), resetAt: lastResetAt, message: error.message, model: worker?.model }); } catch {}
      }
      const reason = { status, message: error.message, ...(recheckAt ? { recheckAt } : {}) };
      if (fallbackBlocked()) return blockFallback(reason, { toolSteps, changedFiles, outputText });
      trace('claude_cli.fallback', { status, message: error.message, toolSteps, recheckAt }, 'warn');
      return handOff(run, reason, { toolSteps, wrote, detail: String(error.message || '').replace(/\s+/g, ' ').slice(0, 300) });
    } finally {
      controller = undefined;
    }
  }

  return {
    get active() { return !!controller; },
    get nativeSessionId() { return nativeSessionId; },
    async abort() { controller?.abort(); await running?.catch(() => {}); },
    servedBy(label) { memory.servedBy(label, report); },
    delivered() { memory.delivered('pi'); },
    run(run) {
      const { taskId, continuation, message } = run;
      if (!shared) memory.begin();
      shown = undefined;
      if (isCancelled()) return Promise.resolve({ completion: { type: 'cancelled', data: {} } });
      // Claude CLI를 쓰지 않는 설정이어도, 다음 단계가 이전 기억을 받도록 넘긴다.
      if (!eligible()) return Promise.resolve(toNext(message, resolveNextStage(run)));
      // 이미 Pi 세션이 이어받은 뒤의 연속 실행은 문맥이 끊기지 않게 Pi 세션에 둔다.
      if (continuation && memory.piTookOver) return Promise.resolve({ message: memory.messageFor('pi', message) });
      // 손으로 시작한 단독 실행(taskId 없음)도 위임과 같게 CLI를 먼저 쓰되, 이미 Pi가 맡았으면 유지한다.
      if (!taskId && memory.piTookOver) return Promise.resolve({ message: memory.messageFor('pi', message) });
      return running = attempt(run).finally(() => { running = undefined; });
    },
  };
}
