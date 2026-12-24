// Pi 메인(디렉터)에서 Anthropic(Claude) 모델을 선택했을 때 Claude Code CLI 구독을 1차로 실행하고,
// 주간 잔여량 부족·소진·오류 시 안쪽 AGY CLI 3p(2차, Opus·Sonnet 5.5만) → Pi 네이티브(3차)로 인계한다.
// 단, Fable xhigh·max는 AGY 3p도 미지원이므로 유료 Anthropic API로 자동 폴백하지 않고 차단한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runClaude } from './claude-runtime.mjs';
import {
  DEFAULT_CLAUDE_RESERVE_RATIO,
  classifyClaudeError,
  claudeApiFallbackBlocked,
  claudeFallbackBlockedError,
  claudeFallbackBlockedLabel,
  claudeFallbackLabel,
  claudeQuotaBlock,
  forgetClaudeExhausted,
  readClaudeQuotaSummary,
  recordClaudeRateLimit,
  rememberClaudeExhausted,
} from './claude-quota.mjs';
import {
  acquireCliMainPolicy,
  buildPriorContextPreface as buildCliPriorContextPreface,
  normalizeCliTurnUsage,
  recordCliSessionUsage,
  zeroPiUsage,
} from './cli-main-policy.mjs';

export const CLAUDE_SESSION_ENTRY_TYPE = 'ade_claude_session';

const normalizeComparePath = p => {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const promptHashOf = text => crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
const piSessionIdOf = session => {
  try { return session?.sessionManager?.getSessionId?.() || session?.sessionId || ''; } catch { return ''; }
};

export function normalizeClaudeToolName(name) {
  const raw = String(name || '');
  if (!raw) return 'tool';
  const stripped = raw.replace(/^mcp__ade__/, '');
  if (stripped === 'Write') return 'write';
  if (stripped === 'Edit') return 'edit';
  if (stripped === 'Read') return 'read';
  if (stripped === 'Glob') return 'find';
  if (stripped === 'Grep') return 'grep';
  if (stripped === 'Bash' || stripped === 'PowerShell') return 'terminal';
  return stripped;
}

export function normalizeClaudeToolArgs(args) {
  if (!args || typeof args !== 'object') return {};
  if (args.file_path && !args.path) return { ...args, path: args.file_path };
  return args;
}

export function normalizeClaudeToolResult(result) {
  if (!result || typeof result !== 'object') {
    return { content: [{ type: 'text', text: typeof result === 'string' ? result : '' }] };
  }
  if (Array.isArray(result.content)) return result;
  if (typeof result.content === 'string') return { ...result, content: [{ type: 'text', text: result.content }] };
  return { ...result, content: [{ type: 'text', text: result.content == null ? '' : JSON.stringify(result.content) }] };
}

const IMAGE_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

function saveInlineImage(attachmentDir, part) {
  if (!attachmentDir || typeof part?.data !== 'string' || !part.data) return null;
  try {
    fs.mkdirSync(attachmentDir, { recursive: true });
    const ext = IMAGE_EXT[String(part.mimeType || '').toLowerCase()] || '.png';
    const digest = crypto.createHash('sha256').update(part.data).digest('hex').slice(0, 16);
    const file = path.join(attachmentDir, `img-${digest}${ext}`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(part.data, 'base64'));
    return file;
  } catch {
    return null;
  }
}

export function materializeClaudePrompt(messages, { preface = '', attachmentDir } = {}) {
  const sections = [];
  if (preface) sections.push(preface);
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message) continue;
    if (typeof message.content === 'string') {
      if (message.content.trim()) sections.push(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    const parts = [];
    for (const part of message.content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        parts.push(part.text);
      } else if (part?.type === 'image' && typeof part.data === 'string') {
        const saved = saveInlineImage(attachmentDir, part);
        if (saved) parts.push(`[Attached image saved at ${saved}. Use the Read tool to inspect this image.]`);
        else parts.push('[Attached image could not be serialized to disk for Claude CLI.]');
      }
    }
    if (parts.length) sections.push(parts.join('\n'));
  }
  return sections.join('\n\n').trim();
}

/**
 * Pi 세션 JSONL에서 안전하게 재개할 수 있는 Claude CLI 세션 ID를 찾는다.
 * - 현재 갈래의 마지막 ade_claude_session 이후에 압축·분기 요약이 없어야 한다.
 * - 포크/분할 복사를 막기 위해 piSessionId·cwd가 일치해야 한다.
 * - /tree 되돌리기를 막기 위해 파일 전체에서 같은 세션 ID의 최신 기록이 현재 갈래 안에 있어야 한다.
 */
export function findResumableClaudeSession(session, { cwd } = {}) {
  const sm = session?.sessionManager;
  if (typeof sm?.getBranch !== 'function') return null;
  let branch;
  try { branch = sm.getBranch(); } catch { return null; }
  if (!Array.isArray(branch) || !branch.length) return null;

  let lastIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === 'custom' && entry.customType === CLAUDE_SESSION_ENTRY_TYPE) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return null;

  const entry = branch[lastIdx];
  const data = entry?.data;
  if (!data || data.reset || typeof data.sessionId !== 'string' || !data.sessionId) return null;

  for (let i = lastIdx + 1; i < branch.length; i++) {
    const after = branch[i];
    if (after?.type === 'compaction' || after?.type === 'branch_summary') return null;
  }

  if (cwd && data.cwd && normalizeComparePath(data.cwd) !== normalizeComparePath(cwd)) return null;
  const currentPiSid = piSessionIdOf(session);
  if (currentPiSid && data.piSessionId && data.piSessionId !== currentPiSid) return null;

  if (typeof sm.getEntries === 'function') {
    try {
      const allEntries = sm.getEntries();
      const branchIds = new Set(branch.map(e => e?.id).filter(Boolean));
      for (let i = allEntries.length - 1; i >= 0; i--) {
        const candidate = allEntries[i];
        if (candidate?.type === 'custom' && candidate.customType === CLAUDE_SESSION_ENTRY_TYPE && candidate.data?.sessionId === data.sessionId) {
          if (candidate.data?.reset) return null;
          if (candidate.id && !branchIds.has(candidate.id)) return null;
          break;
        }
      }
    } catch {}
  }

  return {
    sessionId: data.sessionId,
    syncedTimestamp: Number.isFinite(data.syncedTimestamp) ? data.syncedTimestamp : null,
  };
}

export function claudeMainStatusText({ runtimeDir, model, reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO, now = Date.now() }) {
  const summary = readClaudeQuotaSummary(runtimeDir, { now, reserveRatio, model });
  const pct = typeof summary.weeklyRemaining === 'number' ? ` · 주간 ${Math.round(summary.weeklyRemaining * 100)}%` : '';
  return `Claude CLI 구독 · ${model}${pct}`;
}

const RESUME_ERROR_RE = /no conversation found|session\b.*(?:not found|does not exist|invalid|corrupt|expired)|cannot resume|--resume/i;

export function installClaudeMain({
  session,
  runtimeDir,
  workerId,
  workerProvider = 'claude',
  project,
  cwd,
  enabled,
  exe,
  reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO,
  getTools = () => [],
  getSystemPrompt = () => '',
  getTurnPreface = () => '',
  getRunId = () => undefined,
  requestParts = false,
  handoffToAgy,
  onStatus = () => {},
  onFilesChanged = () => {},
  onTrailingUsage = () => {},
  onRequest = () => {},
  onToolMetadata = () => {},
  trace = () => {},
  runImpl = runClaude,
  steerAfterToolsDebounceMs = 80,
  now = Date.now,
}) {
  const agent = session.agent;
  const originalRunPromptMessages = agent.runPromptMessages.bind(agent);
  const originalRunContinuation = agent.runContinuation.bind(agent);
  const policy = acquireCliMainPolicy(session, { trace });
  const attachmentDir = path.join(runtimeDir, 'pi', String(workerId || 'main'), 'attachments');

  let disposed = false;
  let active = false;
  let activeTurnControl = null;
  let activeRunController = null;
  let liveSessionId = null;
  let claudeSessionHasContext = false;
  let lastSyncedMessage = null;
  let lastPersistedSessionId = null;
  let currentPromptHash = '';
  let suppressPersistedResume = false;
  let pendingReset = false;
  const blockedMessages = new WeakSet();

  const isEligible = () => {
    if (!enabled || disposed) return { ok: false, reason: 'disabled' };
    const model = agent.state.model;
    if (!model || model.provider !== 'anthropic') return { ok: false, reason: 'skipped' };
    const thinkingLevel = agent.state.thinkingLevel || 'high';
    const executable = exe();
    if (!executable) {
      return {
        ok: false,
        reason: 'missing',
        modelId: model.id,
        thinkingLevel,
        result: { status: 'missing', model: model.id, message: 'Claude CLI 실행 파일을 찾지 못했습니다.' },
      };
    }
    const blocked = claudeQuotaBlock(runtimeDir, { now: now(), reserveRatio, model: model.id });
    if (blocked) {
      return { ok: false, reason: blocked.status, modelId: model.id, thinkingLevel, result: { ...blocked, model: model.id } };
    }
    return { ok: true, executable, modelId: model.id, thinkingLevel };
  };

  function persistResetEntry(reason, sessionId = lastPersistedSessionId || liveSessionId) {
    if (typeof session?.sessionManager?.appendCustomEntry !== 'function') return;
    const hadSession = !!(liveSessionId || sessionId || findResumableClaudeSession(session, { cwd }));
    if (!hadSession) return;
    try {
      session.sessionManager.appendCustomEntry(CLAUDE_SESSION_ENTRY_TYPE, {
        ...(sessionId ? { sessionId } : {}),
        reset: true,
        reason,
      });
    } catch {}
  }

  function clearSessionState(reason) {
    const prevSid = liveSessionId || lastPersistedSessionId;
    liveSessionId = null;
    claudeSessionHasContext = false;
    lastSyncedMessage = null;
    suppressPersistedResume = true;
    persistResetEntry(reason, prevSid);
    lastPersistedSessionId = null;
    trace('claude_main.session_reset', { reason });
  }

  function resetSession(reason = 'manual') {
    if (active) {
      pendingReset = true;
      return;
    }
    pendingReset = false;
    clearSessionState(reason);
  }

  const isBlockedCheck = check => Boolean(
    !check.ok && check.result && claudeApiFallbackBlocked({ provider: 'anthropic', model: check.modelId, thinking: check.thinkingLevel }),
  );

  const unregisterWrapper = policy.registerWrapper({
    // Fable xhigh/max 차단 상태도 활성으로 보고해 턴 진입 전 Pi 사전 자동 압축(_runAutoCompaction)이 유료 Anthropic API로 새지 않게 막는다.
    isActiveForNextTurn: () => {
      const check = isEligible();
      return check.ok || isBlockedCheck(check);
    },
    onReset: reason => resetSession(reason),
  });

  async function emitBlockedTurn(messages, reason, { appendUserMessages = true } = {}) {
    const model = agent.state.model;
    const thinking = agent.state.thinkingLevel || 'high';
    const label = claudeFallbackBlockedLabel(reason);
    const errorMessage = claudeFallbackBlockedError(reason, { model: model?.id, thinking });
    onStatus(label);
    trace('claude_main.fallback_blocked', { status: reason.status, model: model?.id, thinking, message: reason.message, recheckAt: reason.recheckAt }, 'warn');
    await agent.runWithLifecycle(async () => {
      await agent.processEvents({ type: 'agent_start' });
      await agent.processEvents({ type: 'turn_start' });
      if (appendUserMessages) {
        for (const msg of messages) {
          if (msg && typeof msg === 'object') blockedMessages.add(msg);
          await agent.processEvents({ type: 'message_start', message: msg });
          await agent.processEvents({ type: 'message_end', message: msg });
        }
      }
      const assistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        api: model?.api || 'anthropic-messages',
        provider: model?.provider || 'anthropic',
        model: model?.id || 'claude',
        usage: zeroPiUsage(),
        stopReason: 'error',
        errorMessage,
        timestamp: Date.now(),
      };
      blockedMessages.add(assistantMessage);
      policy.markCliMessage(assistantMessage);
      await agent.processEvents({ type: 'message_start', message: assistantMessage });
      await agent.processEvents({ type: 'message_end', message: assistantMessage });
      await agent.processEvents({ type: 'turn_end', message: assistantMessage, toolResults: [] });
      await agent.processEvents({ type: 'agent_end', messages: [assistantMessage] });
    });
  }

  async function runTurnWithClaude(messages, check, runOptions = {}) {
    const appendUserMessages = runOptions.appendUserMessages !== false;
    const priorMessages = Array.isArray(runOptions.priorMessages)
      ? runOptions.priorMessages.slice()
      : agent.state.messages.slice();
    const initialSteer = !runOptions?.skipInitialSteeringPoll && agent.steeringQueue?.hasItems?.()
      ? agent.steeringQueue.drain()
      : [];
    const turnMessages = initialSteer.length ? [...messages, ...initialSteer] : messages;
    let fallbackResult = null;
    let emittedAssistantOrTool = false;

    await agent.runWithLifecycle(async signal => {
      active = true;
      const model = agent.state.model;
      const newAssistantMessage = () => {
        const msg = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: zeroPiUsage(),
          stopReason: 'stop',
          timestamp: Date.now(),
        };
        policy.markCliMessage(msg);
        return msg;
      };
      let assistantMessage = newAssistantMessage();
      let assistantStarted = false;
      const finishedMessages = [];
      const startedTools = new Map();
      let lastCallContextTokens = 0;
      let lastResetAt = null;
      let rawUsage = null;
      let steerCancelRequested = false;
      let steerAfterTools = false;
      let steerDebounceTimer = null;
      let runController = null;
      let promptInFlight = false;
      let turnClosed = false;
      let queue = Promise.resolve();
      const enqueue = fn => {
        queue = queue.then(() => (turnClosed ? undefined : fn())).catch(e => trace('claude_main.event_error', { error: e?.message || String(e) }, 'warn'));
        return queue;
      };

      const isTerminalTracked = t => /^(?:terminal|bash|powershell)$/i.test(String(t?.toolName || ''));
      const unfinishedToolCount = () => {
        let count = 0;
        for (const t of startedTools.values()) if (!t.ended) count++;
        return count;
      };
      const unfinishedNonTerminalToolCount = () => {
        let count = 0;
        for (const t of startedTools.values()) if (!t.ended && !isTerminalTracked(t)) count++;
        return count;
      };
      const hasQueuedSteering = () => {
        if (typeof session.getSteeringMessages === 'function') return session.getSteeringMessages().length > 0;
        return Boolean(agent.steeringQueue?.hasItems?.());
      };
      const clearSteerTimer = () => {
        if (steerDebounceTimer) {
          clearTimeout(steerDebounceTimer);
          steerDebounceTimer = null;
        }
      };
      const triggerSteerCancel = () => {
        if (steerCancelRequested || !promptInFlight || !runController || unfinishedNonTerminalToolCount() > 0) return false;
        clearSteerTimer();
        steerCancelRequested = true;
        steerAfterTools = false;
        trace('claude_main.steer_cancel', { activeTools: unfinishedToolCount() });
        runController.abort();
        return true;
      };
      const scheduleSteerAfterTools = (immediateChunk = false) => {
        if (!steerAfterTools || steerCancelRequested || !promptInFlight) return;
        if (!hasQueuedSteering()) {
          steerAfterTools = false;
          clearSteerTimer();
          return;
        }
        if (unfinishedNonTerminalToolCount() > 0) return;
        if (immediateChunk || steerAfterToolsDebounceMs <= 0) {
          triggerSteerCancel();
          return;
        }
        clearSteerTimer();
        steerDebounceTimer = setTimeout(() => {
          steerDebounceTimer = null;
          if (steerAfterTools && !steerCancelRequested && promptInFlight && unfinishedNonTerminalToolCount() === 0 && hasQueuedSteering()) {
            triggerSteerCancel();
          }
        }, steerAfterToolsDebounceMs);
        steerDebounceTimer.unref?.();
      };

      activeTurnControl = {
        hasActiveTools: () => unfinishedToolCount() > 0,
        requestSteer({ immediate = true } = {}) {
          if (steerCancelRequested) return { applied: true, mode: 'cancelling' };
          if (immediate && promptInFlight && unfinishedNonTerminalToolCount() === 0) {
            if (triggerSteerCancel()) return { applied: true, mode: 'immediate' };
          }
          steerAfterTools = true;
          if (promptInFlight && unfinishedNonTerminalToolCount() === 0) {
            scheduleSteerAfterTools(false);
          }
          return { applied: true, mode: 'after_tools' };
        },
        clearSteerPending() {
          steerAfterTools = false;
          clearSteerTimer();
        },
      };

      const ensureAssistantStarted = async () => {
        if (assistantStarted) return;
        assistantStarted = true;
        emittedAssistantOrTool = true;
        await agent.processEvents({ type: 'message_start', message: assistantMessage });
      };

      const closeAssistant = async () => {
        if (!assistantStarted) return;
        await agent.processEvents({ type: 'message_end', message: assistantMessage });
        finishedMessages.push(assistantMessage);
        assistantMessage = newAssistantMessage();
        assistantStarted = false;
      };

      const closeUnfinishedTools = async (isError = false) => {
        for (const [toolCallId, tracked] of startedTools.entries()) {
          if (!tracked.ended) {
            tracked.ended = true;
            await agent.processEvents({
              type: 'tool_execution_end',
              toolCallId,
              toolName: tracked.toolName,
              result: { content: [{ type: 'text', text: '' }] },
              isError,
              durationMs: Date.now() - tracked.startedAt,
            });
          }
        }
      };

      const appendBlockDelta = async (blockType, field, eventType, delta) => {
        if (!delta) return;
        await ensureAssistantStarted();
        let idx = assistantMessage.content.length - 1;
        if (idx < 0 || assistantMessage.content[idx].type !== blockType) {
          assistantMessage.content.push({ type: blockType, [field]: '' });
          idx = assistantMessage.content.length - 1;
        }
        assistantMessage.content[idx][field] += delta;
        await agent.processEvents({
          type: 'message_update',
          message: assistantMessage,
          assistantMessageEvent: { type: eventType, contentIndex: idx, delta, partial: assistantMessage },
        });
      };

      const endTurn = async ({ stopReason, errorMessage, usage, resultText = '' }) => {
        const willEmitMessageEnd = assistantStarted || stopReason !== 'stop' || !finishedMessages.length;
        if (!assistantStarted && (stopReason !== 'stop' || !finishedMessages.length)) {
          assistantMessage.content.push({ type: 'text', text: resultText });
          await ensureAssistantStarted();
        }
        const last = assistantStarted ? assistantMessage : finishedMessages.at(-1);
        policy.markCliMessage(last);
        const contextWindow = model?.contextWindow ?? 0;
        const normalized = usage
          ? normalizeCliTurnUsage({ usage, contextTokens: lastCallContextTokens, contextWindow })
          : null;
        if (normalized) {
          last.usage = willEmitMessageEnd
            ? normalized.piUsage
            : { ...zeroPiUsage(), totalTokens: normalized.piUsage.totalTokens };
          policy.setRawUsage(last, normalized.rawUsage);
        }
        last.stopReason = stopReason;
        if (errorMessage) last.errorMessage = errorMessage;
        await closeAssistant();
        if (normalized) {
          if (willEmitMessageEnd) {
            recordCliSessionUsage(session, model, normalized.excessUsage, 'cli_turn_excess', { trace });
          } else {
            recordCliSessionUsage(session, model, normalized.rawUsage, 'cli_turn_usage', { trace });
            try { onTrailingUsage({ usage: normalized.rawUsage, stopReason }); } catch {}
          }
        }
        policy.persistCliTurn(last, 'claude-cli');
        if (stopReason === 'stop' && liveSessionId) {
          claudeSessionHasContext = true;
          lastSyncedMessage = last;
          suppressPersistedResume = false;
          lastPersistedSessionId = liveSessionId;
          if (typeof session?.sessionManager?.appendCustomEntry === 'function' && Number.isFinite(last?.timestamp)) {
            try {
              session.sessionManager.appendCustomEntry(CLAUDE_SESSION_ENTRY_TYPE, {
                sessionId: liveSessionId,
                piSessionId: piSessionIdOf(session),
                cwd,
                promptHash: currentPromptHash,
                syncedTimestamp: last.timestamp,
              });
            } catch {}
          }
        } else if (stopReason === 'aborted' && liveSessionId) {
          // 중단 시에도 Claude 세션을 살려 두고 다음 턴에 누락 꼬리를 머리말로 동기화한다(재개 실패 시 자동 새 세션 재시도).
          claudeSessionHasContext = false;
        } else if (liveSessionId || lastPersistedSessionId) {
          clearSessionState(stopReason);
        }
        await agent.processEvents({ type: 'turn_end', message: last, toolResults: [] });
        await agent.processEvents({ type: 'agent_end', messages: finishedMessages });
      };

      await agent.processEvents({ type: 'agent_start' });
      await agent.processEvents({ type: 'turn_start' });
      const messagesToEmit = appendUserMessages ? turnMessages : initialSteer;
      for (const msg of messagesToEmit) {
        await agent.processEvents({ type: 'message_start', message: msg });
        await agent.processEvents({ type: 'message_end', message: msg });
      }

      const executeAttempt = async ({ resumeSessionId, prefaceText, promptText }) => {
        let attemptClosed = false;
        runController = new AbortController();
        activeRunController = runController;
        const combinedSignal = signal ? AbortSignal.any([signal, runController.signal]) : runController.signal;
        const messageText = materializeClaudePrompt(turnMessages, { preface: prefaceText, attachmentDir });
        promptInFlight = true;
        try {
          return await runImpl({
            worker: { id: workerId, provider: workerProvider, model: check.modelId, thinkingLevel: check.thinkingLevel, readOnly: false },
            project,
            promptText,
            message: messageText,
            runtimeDir,
            requestParts,
            runId: getRunId(),
            tools: getTools(),
            sessionId: resumeSessionId || undefined,
            signal: combinedSignal,
            onRateLimit: info => {
              if (attemptClosed) return;
              try {
                const saved = recordClaudeRateLimit(runtimeDir, info, { now: now(), reserveRatio, model: check.modelId });
                if (saved?.modelExhaustedUntil || saved?.exhaustedUntil) {
                  lastResetAt = saved.modelExhaustedUntil ?? saved.exhaustedUntil;
                }
              } catch {}
            },
            onStreamEvent: ev => {
              if (attemptClosed || turnClosed || !ev || typeof ev !== 'object') return;
              if (ev.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && ev.delta.thinking) {
                enqueue(async () => {
                  await appendBlockDelta('thinking', 'thinking', 'thinking_delta', ev.delta.thinking);
                  if (steerAfterTools && unfinishedNonTerminalToolCount() === 0) scheduleSteerAfterTools(true);
                });
              } else if (ev.type === 'assistant_usage' && ev.usage) {
                const u = ev.usage;
                const ctx = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
                if (ctx > 0) lastCallContextTokens = ctx;
              }
            },
            onEvent: e => {
              if (attemptClosed || turnClosed || !e || typeof e !== 'object') return;
              if (e.type === 'native_session' && e.nativeSessionId) {
                liveSessionId = e.nativeSessionId;
                return;
              }
              if (e.type === 'request' || e.type === 'request_audit_updated') {
                try { onRequest(e); } catch {}
                return;
              }
              if (e.type === 'output' && e.delta) {
                enqueue(async () => {
                  await appendBlockDelta('text', 'text', 'text_delta', e.delta);
                  if (steerAfterTools && unfinishedNonTerminalToolCount() === 0) scheduleSteerAfterTools(true);
                });
                return;
              }
              if (e.type === 'tool_start') {
                const toolCallId = e.toolCallId || `claude-${crypto.randomUUID()}`;
                const toolName = normalizeClaudeToolName(e.name);
                const args = normalizeClaudeToolArgs(e.args);
                enqueue(async () => {
                  clearSteerTimer();
                  await closeAssistant();
                  emittedAssistantOrTool = true;
                  startedTools.set(toolCallId, { toolName, args, startedAt: Date.now(), ended: false });
                  await agent.processEvents({ type: 'tool_execution_start', toolCallId, toolName, args });
                  try { onToolMetadata({ toolCallId, toolName, kind: isTerminalTracked({ toolName }) ? 'execute' : undefined, args }); } catch {}
                });
                return;
              }
              if (e.type === 'tool_update') {
                const toolCallId = e.toolCallId;
                const toolName = normalizeClaudeToolName(e.name);
                enqueue(async () => {
                  const tracked = toolCallId ? startedTools.get(toolCallId) : null;
                  if (!tracked || tracked.ended) return;
                  await agent.processEvents({
                    type: 'tool_execution_update',
                    toolCallId,
                    toolName: tracked.toolName || toolName,
                    args: tracked.args ?? {},
                    partialResult: normalizeClaudeToolResult(e.result),
                  });
                });
                return;
              }
              if (e.type === 'tool_end') {
                const toolCallId = e.toolCallId;
                const toolName = normalizeClaudeToolName(e.name);
                enqueue(async () => {
                  const tracked = toolCallId ? startedTools.get(toolCallId) : null;
                  if (tracked && tracked.ended) return;
                  if (tracked) tracked.ended = true;
                  const result = normalizeClaudeToolResult(e.result);
                  await agent.processEvents({
                    type: 'tool_execution_end',
                    toolCallId: toolCallId || `claude-${crypto.randomUUID()}`,
                    toolName: tracked?.toolName || toolName,
                    result,
                    isError: !!e.isError,
                    durationMs: tracked ? Date.now() - tracked.startedAt : 0,
                  });
                  if (!e.isError && ['write', 'edit'].includes(tracked?.toolName || toolName)) onFilesChanged();
                  if (steerAfterTools && unfinishedNonTerminalToolCount() === 0) scheduleSteerAfterTools(false);
                });
                return;
              }
              if (e.type === 'usage' && e.usage) {
                rawUsage = e.usage;
              }
            },
          });
        } finally {
          attemptClosed = true;
          promptInFlight = false;
          if (activeRunController === runController) activeRunController = null;
        }
      };

      try {
        const promptText = getSystemPrompt() || '';
        currentPromptHash = promptHashOf(promptText);

        const hadLive = !!liveSessionId;
        const syncedIndex = hadLive && lastSyncedMessage ? priorMessages.lastIndexOf(lastSyncedMessage) : -1;
        const hasExternalTail = !!(hadLive && lastSyncedMessage && priorMessages.at(-1) !== lastSyncedMessage);
        if (hadLive && (!claudeSessionHasContext || hasExternalTail) && syncedIndex < 0) {
          clearSessionState('context_diverged');
        }

        let resumeCandidate = null;
        if (!liveSessionId && !suppressPersistedResume) {
          resumeCandidate = findResumableClaudeSession(session, { cwd });
        }
        let resumeSessionId = liveSessionId || resumeCandidate?.sessionId || null;

        const withoutBlocked = list => list.filter(m => !blockedMessages.has(m));
        const buildPreface = (resuming) => {
          const parts = [];
          if (resuming && resumeCandidate && !liveSessionId) {
            if (resumeCandidate.syncedTimestamp !== null) {
              const tsIdx = priorMessages.findLastIndex(m => m?.timestamp === resumeCandidate.syncedTimestamp);
              if (tsIdx >= 0 && tsIdx + 1 < priorMessages.length) {
                const missed = buildCliPriorContextPreface(withoutBlocked(priorMessages.slice(tsIdx + 1)), {
                  harnessName: 'Claude CLI',
                  header: 'Conversation turns handled outside Claude CLI since your last reply:',
                });
                if (missed) parts.push(missed);
              }
            }
          } else if (resuming && liveSessionId) {
            if (!claudeSessionHasContext || hasExternalTail) {
              const missed = syncedIndex >= 0
                ? buildCliPriorContextPreface(withoutBlocked(priorMessages.slice(syncedIndex + 1)), {
                    harnessName: 'Claude CLI',
                    header: 'Conversation turns handled outside Claude CLI since your last reply:',
                  })
                : buildCliPriorContextPreface(withoutBlocked(priorMessages), { harnessName: 'Claude CLI' });
              if (missed) parts.push(missed);
            }
          } else {
            const prior = buildCliPriorContextPreface(withoutBlocked(priorMessages), { harnessName: 'Claude CLI' });
            if (prior) parts.push(prior);
          }
          const extra = getTurnPreface();
          if (extra) parts.push(extra);
          return parts.join('\n\n');
        };

        onStatus(claudeMainStatusText({ runtimeDir, model: check.modelId, reserveRatio, now: now() }));
        let result;
        try {
          result = await executeAttempt({ resumeSessionId, prefaceText: buildPreface(!!resumeSessionId), promptText });
        } catch (firstError) {
          await queue;
          const firstStatus = classifyClaudeError(firstError);
          const isResumeError = RESUME_ERROR_RE.test(String(firstError?.message || ''));
          const canRetryFresh = !!resumeSessionId
            && isResumeError
            && !emittedAssistantOrTool
            && !steerCancelRequested
            && !signal?.aborted
            && firstError?.name !== 'AbortError'
            && firstStatus === 'failed';
          if (!canRetryFresh) throw firstError;
          // 재개할 수 없는 Claude 세션 ID가 영구 고착되지 않도록 즉시 비우고 새 세션으로 1회 재시도한다.
          trace('claude_main.resume_retry_fresh', { previousSessionId: resumeSessionId, error: firstError.message }, 'warn');
          clearSessionState('resume_failed');
          resumeCandidate = null;
          resumeSessionId = null;
          result = await executeAttempt({ resumeSessionId: null, prefaceText: buildPreface(false), promptText });
        }

        await queue;
        if (result?.sessionId) liveSessionId = result.sessionId;
        if (result?.usage) rawUsage = result.usage;
        await closeUnfinishedTools(steerCancelRequested || signal?.aborted);
        await endTurn({
          stopReason: steerCancelRequested || signal?.aborted ? 'aborted' : 'stop',
          usage: rawUsage,
          resultText: result?.text ?? '',
        });
        try { forgetClaudeExhausted(runtimeDir, { model: check.modelId }); } catch {}
        onStatus(claudeMainStatusText({ runtimeDir, model: check.modelId, reserveRatio, now: now() }));
        trace('claude_main.result', { status: 'ok', model: check.modelId, sessionId: liveSessionId, usage: rawUsage });
      } catch (error) {
        await queue;
        if (steerCancelRequested || signal?.aborted || error?.name === 'AbortError') {
          await closeUnfinishedTools(true);
          await endTurn({ stopReason: 'aborted', usage: rawUsage });
          return;
        }
        const status = classifyClaudeError(error);
        let recheckAt;
        if (status === 'exhausted') {
          try {
            recheckAt = rememberClaudeExhausted(runtimeDir, { now: now(), resetAt: lastResetAt, message: error.message, model: check.modelId });
          } catch {}
        }
        const reason = { status, model: check.modelId, message: error.message, ...(recheckAt ? { recheckAt } : {}) };
        trace('claude_main.error', { status, message: error.message, emittedAssistantOrTool, recheckAt }, 'warn');
        if (claudeApiFallbackBlocked({ provider: 'anthropic', model: check.modelId, thinking: check.thinkingLevel })) {
          if (!emittedAssistantOrTool) {
            for (const msg of messagesToEmit) {
              if (msg && typeof msg === 'object') blockedMessages.add(msg);
            }
          }
          await closeUnfinishedTools(true);
          onStatus(claudeFallbackBlockedLabel(reason));
          await endTurn({
            stopReason: 'error',
            errorMessage: claudeFallbackBlockedError(reason, { model: check.modelId, thinking: check.thinkingLevel }),
            usage: rawUsage,
          });
          return;
        }
        if (!emittedAssistantOrTool) {
          fallbackResult = reason;
          await agent.processEvents({ type: 'agent_end', messages: [] });
          return;
        }
        await closeUnfinishedTools(true);
        await endTurn({ stopReason: 'error', errorMessage: error.message, usage: rawUsage });
      } finally {
        turnClosed = true;
        clearSteerTimer();
        activeTurnControl = null;
        runController = null;
        active = false;
        if (pendingReset) resetSession('deferred');
      }
    });

    if (fallbackResult) {
      claudeSessionHasContext = false;
      if (typeof handoffToAgy === 'function') {
        const agyResult = await handoffToAgy(turnMessages, {
          priorMessages,
          onFallback: agyFallback => {
            trace('claude_main.agy_handoff_failed', { claudeReason: fallbackResult.status, agyReason: agyFallback?.status }, 'warn');
          },
        });
        if (agyResult?.handled) return;
      }
      onStatus(claudeFallbackLabel(fallbackResult));
      await originalRunContinuation();
    }
  }

  agent.runPromptMessages = async (messages, options = {}) => {
    const check = isEligible();
    if (!check.ok) {
      const model = agent.state.model;
      const thinking = agent.state.thinkingLevel || 'high';
      if (model?.provider === 'anthropic' && check.result) {
        if (claudeApiFallbackBlocked({ provider: 'anthropic', model: model.id, thinking })) {
          claudeSessionHasContext = false;
          await emitBlockedTurn(messages, check.result, { appendUserMessages: true });
          return;
        }
        onStatus(claudeFallbackLabel(check.result));
      }
      claudeSessionHasContext = false;
      return originalRunPromptMessages(messages, options);
    }
    return runTurnWithClaude(messages, check, options);
  };

  agent.runContinuation = async () => {
    const last = agent.state.messages.at(-1);
    const check = isEligible();
    if (!check.ok) {
      const model = agent.state.model;
      const thinking = agent.state.thinkingLevel || 'high';
      if (model?.provider === 'anthropic' && check.result && claudeApiFallbackBlocked({ provider: 'anthropic', model: model.id, thinking })) {
        claudeSessionHasContext = false;
        await emitBlockedTurn(last ? [last] : [], check.result, { appendUserMessages: false });
        return;
      }
      claudeSessionHasContext = false;
      return originalRunContinuation();
    }
    if (!claudeSessionHasContext || !last || !['user', 'custom'].includes(last.role)) {
      claudeSessionHasContext = false;
      return originalRunContinuation();
    }
    return runTurnWithClaude([last], check, {
      appendUserMessages: false,
      priorMessages: agent.state.messages.slice(0, -1),
    });
  };

  return {
    get active() { return active; },
    hasPendingDetached: () => false,
    hasActiveTools: () => activeTurnControl?.hasActiveTools() ?? false,
    requestSteer: opts => (active && activeTurnControl ? activeTurnControl.requestSteer(opts) : { applied: false, reason: 'inactive' }),
    clearSteerPending: () => { activeTurnControl?.clearSteerPending?.(); },
    rawUsageOf: message => policy.rawUsageOf(message),
    resetSession,
    async dispose() {
      disposed = true;
      try { activeRunController?.abort(); } catch {}
      activeRunController = null;
      unregisterWrapper();
      policy.release();
      agent.runPromptMessages = originalRunPromptMessages;
      agent.runContinuation = originalRunContinuation;
      liveSessionId = null;
      claudeSessionHasContext = false;
    },
  };
}
