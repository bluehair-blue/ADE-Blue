// Pi 메인(AgentSession)을 감싸는 CLI 래퍼(AGY ACP, 향후 Claude Code CLI 등)의 공통 세션 정책.
// 1. 턴 누적 사용량과 실제 컨텍스트 크기를 분리해 Pi의 isContextOverflow 오판을 막고 누적 합계는 보존한다.
// 2. CLI 하네스가 세션을 맡은 동안 Pi 자동 압축(특히 Vertex 종량제용 256k 기준)을 억제하고,
//    네이티브로 전환되는 첫 턴에는 stale CLI usage 대신 Pi 메시지 실제 추정 크기로 압축 여부를 가른다.
// 3. 강제 리셋을 최소화한다: 완료된 Pi 압축·/tree·분기 이탈 때만 CLI 세션을 비우고, 요약과 최근 대화를 이어 준다.
import { estimateTokens, shouldCompact } from '@earendil-works/pi-coding-agent';

export const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
export const zeroPiUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...ZERO_COST } });
export const CLI_TURN_ENTRY_TYPE = 'ade_cli_turn';

const nonNegativeInt = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

/**
 * CLI 하네스의 턴 누적 사용량을 공통 모양({ input, output, cacheRead, cacheWrite, totalTokens })으로 정규화한다.
 * 어댑터가 공통 필드를 넘기거나, ACP(inputTokens/cachedReadTokens)·Claude(input_tokens/cache_read_input_tokens) 모양을 넘길 수 있다.
 */
export function toRawCliUsage(usage) {
  if (!usage || typeof usage !== 'object') return zeroPiUsage();
  const input = nonNegativeInt(usage.input ?? usage.inputTokens ?? usage.input_tokens);
  const output = nonNegativeInt(usage.output ?? usage.outputTokens ?? usage.output_tokens);
  const cacheRead = nonNegativeInt(usage.cacheRead ?? usage.cachedReadTokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens);
  const cacheWrite = nonNegativeInt(usage.cacheWrite ?? usage.cachedWriteTokens ?? usage.cache_creation_input_tokens ?? usage.cache_write_tokens);
  const totalTokens = nonNegativeInt(usage.totalTokens ?? usage.total_tokens) || (input + output + cacheRead + cacheWrite);
  return { input, output, cacheRead, cacheWrite, totalTokens, cost: { ...ZERO_COST } };
}

/**
 * CLI 한 턴의 누적 사용량을 Pi assistantMessage용(piUsage), ADE 집계용 원본(rawUsage),
 * Pi footer 누적 보정용 차분(excessUsage)으로 나눈다.
 * Pi 1.7.0의 isContextOverflow는 정상 종료여도 input + cacheRead > contextWindow이면 overflow로 보므로,
 * piUsage의 프롬프트 토큰 합을 실제 컨텍스트 크기(contextTokens)와 contextWindow 이내로 비율 유지 축소한다.
 */
export function normalizeCliTurnUsage({ usage, contextTokens = 0, contextWindow = 0 } = {}) {
  const rawUsage = toRawCliUsage(usage);
  const measuredContext = nonNegativeInt(contextTokens);
  const windowLimit = nonNegativeInt(contextWindow);
  const promptSum = rawUsage.input + rawUsage.cacheRead + rawUsage.cacheWrite;

  let promptCap = Infinity;
  if (measuredContext > 0) {
    promptCap = windowLimit > 0 ? Math.min(measuredContext, windowLimit) : measuredContext;
  } else if (windowLimit > 0 && (rawUsage.input + rawUsage.cacheRead) > windowLimit) {
    promptCap = windowLimit;
  }

  let input = rawUsage.input;
  let cacheRead = rawUsage.cacheRead;
  let cacheWrite = rawUsage.cacheWrite;
  if (Number.isFinite(promptCap) && promptSum > promptCap && promptSum > 0) {
    const scale = promptCap / promptSum;
    input = Math.floor(rawUsage.input * scale);
    cacheRead = Math.floor(rawUsage.cacheRead * scale);
    cacheWrite = Math.floor(rawUsage.cacheWrite * scale);
  }

  let totalTokens = measuredContext || rawUsage.totalTokens || (input + rawUsage.output);
  if (measuredContext === 0 && windowLimit > 0 && totalTokens > windowLimit) {
    totalTokens = windowLimit;
  }

  const piUsage = {
    input,
    output: rawUsage.output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { ...ZERO_COST },
  };

  const excessInput = Math.max(0, rawUsage.input - piUsage.input);
  const excessOutput = Math.max(0, rawUsage.output - piUsage.output);
  const excessCacheRead = Math.max(0, rawUsage.cacheRead - piUsage.cacheRead);
  const excessCacheWrite = Math.max(0, rawUsage.cacheWrite - piUsage.cacheWrite);
  const excessUsage = (excessInput || excessOutput || excessCacheRead || excessCacheWrite)
    ? {
        input: excessInput,
        output: excessOutput,
        cacheRead: excessCacheRead,
        cacheWrite: excessCacheWrite,
        totalTokens: 0,
        cost: { ...ZERO_COST },
      }
    : null;

  return { piUsage, rawUsage, excessUsage };
}

/**
 * Pi assistantMessage에 담지 못한 누적 사용량 차분을 Pi sessionManager의 usage 항목으로 남긴다.
 * usage 항목은 Pi footer 누적 합계에는 더해지고 isContextOverflow·컨텍스트 계산에서는 제외된다.
 */
export function recordCliSessionUsage(session, model, usage, kind = 'cli_turn_excess', { trace } = {}) {
  if (!usage || !model) return false;
  if (!(usage.input || usage.output || usage.cacheRead || usage.cacheWrite)) return false;
  if (typeof session?.sessionManager?.appendUsage !== 'function') {
    if (session?.sessionManager) trace?.('cli_policy.append_usage_unavailable', { kind }, 'warn');
    return false;
  }
  try {
    session.sessionManager.appendUsage(kind, model.provider, model.id, usage);
    return true;
  } catch (error) {
    trace?.('cli_policy.append_usage_failed', { kind, error: error?.message || String(error) }, 'warn');
    return false;
  }
}

function messageTextOf(message) {
  if (!message) return '';
  if (typeof message.summary === 'string') return message.summary;
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
  }
  return '';
}

function lastAssistantWithValidUsage(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant' || m.stopReason === 'aborted' || m.stopReason === 'error' || !m.usage) continue;
    const tokens = m.usage.totalTokens || ((m.usage.input ?? 0) + (m.usage.output ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0));
    if (tokens > 0) return m;
  }
  return undefined;
}

/** Pi 메시지의 실제 텍스트 기반 추정 토큰 합계(stale CLI usage를 배제하고 Pi 본문 크기만 계산한다). */
export function estimateProjectedMessagesOnlyTokens(messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  let total = 0;
  for (const message of messages) {
    if (!message) continue;
    try { total += estimateTokens(message); } catch {}
  }
  return total;
}

/**
 * CLI 세션이 처음 열리거나(복원·리셋) 네이티브 턴을 건너뛴 뒤 이어받을 때 앞선 대화를 짧은 머리말로 만든다.
 * - compactionSummary·branchSummary는 턴 수 제한 바깥 맨 앞에 최신 요약 우선으로 배치한다.
 * - 일반 대화(user, 연속된 assistant 중 마지막, 표시되는 custom)는 최신부터 역순으로 채워 최근 문맥이 잘리지 않게 한다.
 * - 생략된 메시지가 있으면 그 개수를 머리말에 알린다.
 */
export function buildPriorContextPreface(
  existingMessages,
  {
    harnessName = 'AGY',
    header,
    maxTurns = 6,
    maxChars = 12_000,
    maxSummaryChars = 6_000,
    maxEntryChars = 3_000,
  } = {},
) {
  const list = Array.isArray(existingMessages) ? existingMessages : [];
  if (!list.length) return '';

  const summaries = list.filter(m => m?.role === 'compactionSummary' || m?.role === 'branchSummary');
  const summaryBudget = Math.min(maxSummaryChars, maxChars);
  const summaryReversed = [];
  let summaryUsed = 0;
  for (let i = summaries.length - 1; i >= 0; i--) {
    const m = summaries[i];
    const text = messageTextOf(m).trim();
    if (!text) continue;
    const label = m.role === 'compactionSummary' ? 'Conversation Summary' : 'Branch Summary';
    const remaining = summaryBudget - summaryUsed;
    if (remaining <= 40) break;
    const clipped = text.length > remaining - label.length - 4 ? text.slice(0, remaining - label.length - 4) : text;
    const chunk = `[${label}]\n${clipped}`;
    summaryReversed.push(chunk);
    summaryUsed += chunk.length + 2;
  }
  const summaryBlocks = summaryReversed.reverse();

  // CLI 턴은 도구 호출마다 assistant 메시지가 나뉜다. 이어진 assistant 가운데 마지막 것만 그 턴의 답으로 취한다.
  const turns = list
    .filter(m => m && (m.role === 'user' || m.role === 'assistant' || (m.role === 'custom' && m.display !== false)))
    .filter((m, index, all) => m.role !== 'assistant' || all[index + 1]?.role !== 'assistant')
    .filter(m => messageTextOf(m).trim().length > 0);

  const tail = turns.slice(-maxTurns * 2);
  let omitted = turns.length - tail.length;
  const turnBudget = Math.max(0, maxChars - summaryUsed);
  const selectedReversed = [];
  let turnUsed = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const m = tail[i];
    const text = messageTextOf(m).trim();
    const label = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'Context';
    const chunk = `[${label}]\n${text.slice(0, maxEntryChars)}`;
    const cost = chunk.length + (selectedReversed.length ? 2 : 0);
    if (turnUsed + cost > turnBudget) {
      omitted += i + 1;
      break;
    }
    selectedReversed.push(chunk);
    turnUsed += cost;
  }

  const blocks = [...summaryBlocks, ...selectedReversed.reverse()];
  if (!blocks.length) return '';
  const title = header || `Earlier conversation context from this Pi session (before ${harnessName} attached):`;
  const omitNote = omitted > 0 ? `\n[${omitted} older message(s) omitted]` : '';
  return `${title}${omitNote}\n\n${blocks.join('\n\n')}`;
}

function hydratePersistedCliTimestamps(session, targetSet) {
  if (typeof session?.sessionManager?.getBranch !== 'function') return;
  try {
    for (const entry of session.sessionManager.getBranch()) {
      if (entry?.type === 'custom' && entry.customType === CLI_TURN_ENTRY_TYPE && Number.isFinite(entry.data?.timestamp)) {
        targetSet.add(entry.data.timestamp);
      }
    }
  } catch {}
}

const policyBySession = new WeakMap();

/**
 * Pi AgentSession 하나에 CLI 메인 래퍼 공용 정책을 설치(또는 기존 정책 공유)한다.
 * 여러 CLI 래퍼가 붙어도 _checkCompaction·_exceedsCompactionThreshold·session.subscribe를 한 번만 감싼다.
 */
export function acquireCliMainPolicy(session, { trace } = {}) {
  let state = policyBySession.get(session);
  if (!state) {
    const cliMessages = new WeakSet();
    const persistedCliTimestamps = new Set();
    const rawUsageByMessage = new WeakMap();
    const wrappers = new Set();

    hydratePersistedCliTimestamps(session, persistedCliTimestamps);

    const isCliProduced = message => !!(
      message && (cliMessages.has(message) || (Number.isFinite(message.timestamp) && persistedCliTimestamps.has(message.timestamp)))
    );

    const anyWrapperActiveForNextTurn = () => {
      for (const wrapper of wrappers) {
        try { if (wrapper.isActiveForNextTurn?.()) return true; } catch {}
      }
      return false;
    };

    const projectedMessagesExceedThreshold = (model, projection) => {
      const contextWindow = model?.contextWindow ?? 0;
      if (contextWindow <= 0) return false;
      const settings = session?.settingsManager?.getCompactionSettings?.(session.model ?? model);
      if (!settings?.enabled) return false;
      const estimated = estimateProjectedMessagesOnlyTokens(projection?.messages ?? session?.agent?.state?.messages);
      return shouldCompact(estimated, contextWindow, settings);
    };

    const hasCheckCompaction = typeof session?._checkCompaction === 'function';
    const ownCheckCompaction = hasCheckCompaction && Object.hasOwn(session, '_checkCompaction');
    const originalCheckCompaction = hasCheckCompaction ? session._checkCompaction : null;
    let wrappedCheckCompaction = null;
    if (hasCheckCompaction) {
      wrappedCheckCompaction = async (assistantMessage, skipAbortedCheck = true) => {
        const cliProduced = isCliProduced(assistantMessage);
        if (cliProduced) {
          // 1) CLI 턴 직후(_handlePostAgentRun, skipAbortedCheck===true)는 Pi 자동 압축을 돌리지 않는다.
          if (skipAbortedCheck) return false;
          // 2) 다음 턴 사전 검사(_prepareRun, skipAbortedCheck===false):
          //    다음 턴도 CLI가 맡으면 건너뛰고, 네이티브(Vertex 등)로 전환되면 stale CLI usage 대신
          //    실제 Pi 메시지 텍스트 추정 크기가 기준을 넘을 때만 사전 압축을 돌린다.
          if (anyWrapperActiveForNextTurn()) return false;
          const model = session?.model ?? session?.agent?.state?.model;
          const projection = session?.sessionManager?.buildSessionProjection?.();
          if (projectedMessagesExceedThreshold(model, projection) && typeof session?._runAutoCompaction === 'function') {
            return await session._runAutoCompaction('threshold', false);
          }
          return false;
        }
        // 재시작·/resume 직후 표식이 없는 메시지라도 다음 턴을 CLI가 맡을 예정이면 Pi 사전 압축을 건너뛴다.
        if (!skipAbortedCheck && anyWrapperActiveForNextTurn()) return false;
        return originalCheckCompaction.call(session, assistantMessage, skipAbortedCheck);
      };
      session._checkCompaction = wrappedCheckCompaction;
    } else if (session?.settingsManager) {
      trace?.('cli_policy.check_compaction_missing', {}, 'warn');
    }

    const hasExceedsThreshold = typeof session?._exceedsCompactionThreshold === 'function';
    const ownExceedsThreshold = hasExceedsThreshold && Object.hasOwn(session, '_exceedsCompactionThreshold');
    const originalExceedsThreshold = hasExceedsThreshold ? session._exceedsCompactionThreshold : null;
    let wrappedExceedsThreshold = null;
    if (hasExceedsThreshold) {
      wrappedExceedsThreshold = (model, projection) => {
        const last = lastAssistantWithValidUsage(projection?.messages);
        if (last && isCliProduced(last)) {
          return projectedMessagesExceedThreshold(model, projection);
        }
        return originalExceedsThreshold.call(session, model, projection);
      };
      session._exceedsCompactionThreshold = wrappedExceedsThreshold;
    } else if (session?.settingsManager) {
      trace?.('cli_policy.exceeds_threshold_missing', {}, 'warn');
    }

    const hasIsRetryableError = typeof session?._isRetryableError === 'function';
    const ownIsRetryableError = hasIsRetryableError && Object.hasOwn(session, '_isRetryableError');
    const originalIsRetryableError = hasIsRetryableError ? session._isRetryableError : null;
    let wrappedIsRetryableError = null;
    if (hasIsRetryableError) {
      wrappedIsRetryableError = message => {
        // CLI 하네스 턴의 실패는 CLI 래퍼 자체가 폴백·재개 복구를 맡으므로 Pi 자동 재시도를 돌리지 않는다.
        if (isCliProduced(message)) return false;
        return originalIsRetryableError.call(session, message);
      };
      session._isRetryableError = wrappedIsRetryableError;
    }

    const resetAll = reason => {
      for (const wrapper of wrappers) {
        try { wrapper.onReset?.(reason); } catch {}
      }
    };

    const unsubscribe = typeof session?.subscribe === 'function'
      ? session.subscribe(event => {
          if (event?.type === 'compaction_end' && event.result && !event.aborted) {
            resetAll(event.reason || 'compaction');
          }
        })
      : null;

    state = {
      refs: 0,
      cliMessages,
      persistedCliTimestamps,
      rawUsageByMessage,
      wrappers,
      isCliProduced,
      resetAll,
      teardown() {
        if (hasCheckCompaction && session._checkCompaction === wrappedCheckCompaction) {
          if (ownCheckCompaction) session._checkCompaction = originalCheckCompaction;
          else delete session._checkCompaction;
        }
        if (hasExceedsThreshold && session._exceedsCompactionThreshold === wrappedExceedsThreshold) {
          if (ownExceedsThreshold) session._exceedsCompactionThreshold = originalExceedsThreshold;
          else delete session._exceedsCompactionThreshold;
        }
        if (hasIsRetryableError && session._isRetryableError === wrappedIsRetryableError) {
          if (ownIsRetryableError) session._isRetryableError = originalIsRetryableError;
          else delete session._isRetryableError;
        }
        try { unsubscribe?.(); } catch {}
        policyBySession.delete(session);
      },
    };
    policyBySession.set(session, state);
  }

  state.refs++;
  let released = false;

  return {
    markCliMessage(message) {
      if (message && typeof message === 'object') state.cliMessages.add(message);
    },
    persistCliTurn(message, harness) {
      if (!message || !Number.isFinite(message.timestamp)) return false;
      state.cliMessages.add(message);
      state.persistedCliTimestamps.add(message.timestamp);
      if (typeof session?.sessionManager?.appendCustomEntry !== 'function') return false;
      try {
        session.sessionManager.appendCustomEntry(CLI_TURN_ENTRY_TYPE, { harness, timestamp: message.timestamp });
        return true;
      } catch (error) {
        trace?.('cli_policy.persist_turn_failed', { harness, error: error?.message || String(error) }, 'warn');
        return false;
      }
    },
    isCliMessage(message) {
      return state.isCliProduced(message);
    },
    setRawUsage(message, rawUsage) {
      if (message && typeof message === 'object' && rawUsage) state.rawUsageByMessage.set(message, rawUsage);
    },
    rawUsageOf(message) {
      return message ? state.rawUsageByMessage.get(message) : undefined;
    },
    registerWrapper(wrapper) {
      state.wrappers.add(wrapper);
      return () => state.wrappers.delete(wrapper);
    },
    resetAll(reason = 'manual') {
      state.resetAll(reason);
    },
    release() {
      if (released) return;
      released = true;
      state.refs--;
      if (state.refs <= 0) state.teardown();
    },
  };
}

/** 세션에 붙은 모든 CLI 메인 래퍼의 세션을 리셋한다(예: /tree 분기 이동). 정책이 없으면 아무 일도 하지 않는다. */
export function resetCliMainSessions(session, reason = 'manual') {
  policyBySession.get(session)?.resetAll(reason);
}

/** CLI 래퍼가 남긴 원본 턴 합계 사용량을 조회한다. 일반 Pi 네이티브 메시지이면 undefined. */
export function rawUsageOfCliMessage(session, message) {
  return message ? policyBySession.get(session)?.rawUsageByMessage.get(message) : undefined;
}
