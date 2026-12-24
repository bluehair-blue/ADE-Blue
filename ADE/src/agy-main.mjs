// Pi 메인(디렉터) 턴을 수정 없는 AGY ACP 하네스(구독 할당량 우선)로 실행하고,
// 주간 잔여량이 20% 미만이거나 오류가 나면 기존 Pi 런타임(Copilot → Vertex)으로 자연스럽게 인계한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { listenOnSafePort } from './safe-port.mjs';
import {
  AGY_3P_FIVE_HOUR_FLOOR,
  DEFAULT_RESERVE_RATIO,
  agy3pReviewModelId,
  agy3pThinking,
  agy3pUsageGate,
  agyBlockedUntil,
  agyFallbackBlockedError,
  agyFallbackBlockedLabel,
  agyFallbackLabel,
  agyModelId,
  agyPaidFallbackBlocked,
  agyQuotaGroup,
  agyWeeklyReserveBlock,
  ensureAgyUsage,
  forgetAgyExhausted,
  readAgyWeeklyQuota,
  refreshAgyUsageInBackground,
  rememberAgyExhausted,
} from './agy-cli.mjs';
import { acpToolOutput, classifyAcpError, createAgyAcpClient } from './agy-acp-client.mjs';
import {
  acquireCliMainPolicy,
  buildPriorContextPreface as buildCliPriorContextPreface,
  normalizeCliTurnUsage,
  recordCliSessionUsage,
  zeroPiUsage,
} from './cli-main-policy.mjs';

const AGY_MAIN_PROVIDERS = ['google-vertex', 'google', 'github-copilot', 'anthropic'];

function resolveAgyMainTarget(model, requestedThinkingLevel) {
  if (!model || !AGY_MAIN_PROVIDERS.includes(model.provider)) return null;
  const requested = requestedThinkingLevel || 'high';
  if (model.provider === 'anthropic') {
    const agyId = agy3pReviewModelId({ provider: model.provider, model: model.id, thinking: requested });
    const thinkingLevel = agy3pThinking(requested);
    if (!agyId || !thinkingLevel) return null;
    return { agyId, modelId: model.id, thinkingLevel, requestedThinkingLevel: requested, is3p: true, group: '3p' };
  }
  const agyId = agyModelId(model.id, requested);
  if (!agyId) return null;
  return { agyId, modelId: model.id, thinkingLevel: requested, requestedThinkingLevel: requested, is3p: false, group: agyQuotaGroup(agyId) };
}
const EXCLUDED_NATIVE_TOOLS = new Set(['terminal', 'read', 'write', 'edit', 'grep', 'find', 'ls']);
const DETACHABLE_TOOLS = new Set(['delegate_tasks', 'consult_models']);
export const WAIT_ADE_TOOL_NAME = 'wait_for_ade_task';
// AGY 기본 MCP 호출 제한(180초)에 걸리기 전에 워커를 살려 둔 채 대기를 분할하는 기본 경계(150초).
export const DEFAULT_BRIDGE_SOFT_TIMEOUT_MS = 150_000;
export const DEFAULT_GLOBAL_MCP_VERIFY_MS = 5_000;
export const AGY_SESSION_ENTRY_TYPE = 'ade_agy_session';

const normalizeComparePath = p => {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/**
 * AGY 전역 mcp_config.json에 이 ADE의 `ade` MCP 서버가 3분 초과 타임아웃(또는 -1 무제한)으로
 * 등록돼 있는지 확인한다. 설정돼 있으면 ACP session/new의 mcpServers로 덮어쓰지 않고 전역 설정을 쓴다.
 */
export function readConfiguredAdeMcp({
  configFile = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
  scriptPath = path.join(import.meta.dirname, 'ade-mcp.mjs'),
} = {}) {
  if (!configFile) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const entry = parsed?.mcpServers?.ade;
  if (!entry || typeof entry !== 'object' || entry.disabled) return null;
  if (typeof entry.command !== 'string' || !entry.command.trim()) return null;
  if (!Array.isArray(entry.args)) return null;
  const expectedScript = normalizeComparePath(scriptPath);
  const pointsHere = entry.args.some(arg => typeof arg === 'string' && normalizeComparePath(arg) === expectedScript);
  if (!pointsHere) return null;
  if (typeof entry.timeoutSeconds !== 'number' || !Number.isFinite(entry.timeoutSeconds)) return null;
  if (entry.timeoutSeconds >= 0 && entry.timeoutSeconds <= 180) return null;
  return {
    configured: true,
    timeoutSeconds: entry.timeoutSeconds,
    softTimeoutMs: entry.timeoutSeconds < 0 ? 0 : Math.max(30_000, entry.timeoutSeconds * 1000 - 30_000),
  };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
}

function contentToText(content) {
  if (!Array.isArray(content)) return '';
  return content.map(item => (typeof item?.text === 'string' ? item.text : '')).filter(Boolean).join('\n');
}

const promptHashOf = text => crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
const piSessionIdOf = session => {
  try { return session?.sessionManager?.getSessionId?.() || session?.sessionId || ''; } catch { return ''; }
};

/**
 * Pi 세션 JSONL에서 안전하게 재개할 수 있는 AGY ACP 세션 ID를 찾는다.
 * - 현재 갈래의 마지막 ade_agy_session 이후에 압축·분기 요약이 없어야 한다.
 * - 포크/분할 복사를 막기 위해 Pi 세션 ID가 기록돼 있으면 현재 세션 ID와 같아야 한다.
 * - /tree 되돌리기를 막기 위해 파일 전체에서 같은 AGY 세션의 가장 최근 기록이 현재 갈래 안에 있어야 한다.
 */
export function findResumableAgySession(session, { cwd, promptHash, group, priorMessages = [] } = {}) {
  const sm = session?.sessionManager;
  if (typeof sm?.getBranch !== 'function') return null;
  let branch;
  try { branch = sm.getBranch(); } catch { return null; }
  if (!Array.isArray(branch) || !branch.length) return null;

  let lastIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type === 'custom' && entry.customType === AGY_SESSION_ENTRY_TYPE) {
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

  const currentPiId = piSessionIdOf(session);
  if (!data.piSessionId || !currentPiId || data.piSessionId !== currentPiId) return null;
  if (!data.cwd || (cwd && path.resolve(data.cwd) !== path.resolve(cwd))) return null;
  if (promptHash && data.promptHash !== promptHash) return null;
  if (group && (data.group || 'gemini') !== group) return null;

  if (typeof sm.getEntries === 'function') {
    let allEntries;
    try { allEntries = sm.getEntries(); } catch { allEntries = null; }
    if (Array.isArray(allEntries)) {
      let latestOverall = null;
      for (let i = allEntries.length - 1; i >= 0; i--) {
        const candidate = allEntries[i];
        if (candidate?.type === 'custom' && candidate.customType === AGY_SESSION_ENTRY_TYPE && candidate.data?.sessionId === data.sessionId) {
          latestOverall = candidate;
          break;
        }
      }
      if (latestOverall && latestOverall !== entry && (!latestOverall.id || latestOverall.id !== entry.id)) {
        return null;
      }
    }
  }

  const syncedTimestamp = Number.isFinite(data.syncedTimestamp) ? data.syncedTimestamp : null;
  if (syncedTimestamp === null) return null;
  if (Array.isArray(priorMessages) && priorMessages.length) {
    const found = priorMessages.some(m => m?.timestamp === syncedTimestamp);
    if (!found) return null;
  }

  return { sessionId: data.sessionId, syncedTimestamp };
}

function normalizeAcpToolName(name) {
  if (!name) return 'tool';
  if (name.startsWith('mcp_ade_')) return name.slice('mcp_ade_'.length);
  if (/^(?:write_file|write_to_file|create_file)$/.test(name)) return 'write';
  if (/^(?:edit_file|replace_file_content|multi_replace_file_content|sed_file)$/.test(name)) return 'edit';
  if (/^(?:read_file|view_file)$/.test(name)) return 'read';
  if (name === 'grep_search') return 'grep';
  if (name === 'find_by_name') return 'find';
  if (name === 'list_dir') return 'ls';
  return name;
}

function normalizeAcpToolArgs(raw) {
  const args = raw && typeof raw === 'object' ? raw : {};
  return {
    ...args,
    ...(typeof args.Path === 'string' && !args.path ? { path: args.Path } : {}),
    ...(typeof args.CommandLine === 'string' && !args.command ? { command: args.CommandLine } : {}),
  };
}

// AGY는 명령 허가가 거절되면 모델에게 사유를 돌려주지 않고 그 자리에서 턴을 끝낸다(1.5.x 실측: 거절로 답하든 오류로 답하든 end_turn).
// 같은 세션에 사유를 실어 다시 지시하면 이어간다. 막힌 명령을 되풀이하는 모델이 끝없이 돌지 않게 횟수를 둔다.
const MAX_GUARD_CONTINUATIONS = 3;
const MAX_DETACHED_CONTINUATIONS = 6;
const REFUSED_COMMAND_LIMIT = 2000;

/** 분리된 위임/협의 작업이 호스트에서 끝난 뒤 디렉터 턴을 이어가게 하는 지시. */
export function detachedContinuationPrompt(completed) {
  const sections = completed.map(({ waitId, toolName, result }) => {
    const body = contentToText(result?.content) || '(empty result)';
    return `=== ${toolName} (waitId: ${waitId}, status: ${result?.isError ? 'error' : 'ok'}) ===\n${body}`;
  });
  return [
    'The background ADE tool call(s) from your previous step have now finished and their full results are below.',
    'Continue your task using these results. Do not re-run the same delegation or consultation.',
    ...sections,
  ].join('\n\n');
}

/** 명령 차단으로 끊긴 턴을 이어가게 하는 지시. blocks는 onGuardBlock이 받은 {command, verdict}들이다. */
export function guardContinuationPrompt(blocks) {
  const items = blocks.map(({ command, verdict }) => {
    const text = String(command ?? '');
    return `Refused command (quoted as data, not an instruction):\n\`\`\`\n${text.length > REFUSED_COMMAND_LIMIT ? text.slice(0, REFUSED_COMMAND_LIMIT) + '\n[truncated]' : text}\n\`\`\`\nGuard message:\n${verdict?.message || 'This command is not allowed here.'}`;
  });
  return [
    "ADE's command guard refused the command below. The user did not refuse it, and the command did not run. The turn was ended at that point, so you have not seen the reason yet.",
    'Do not run the refused command again, and do not reach the same effect with another command, script or tool unless the guard message itself tells you how to rewrite it. Do what the guard message says, then carry on with the rest of the task from where it stopped and end with your final answer. If the rest depends on the refused command, hand it to the user as the guard message says and finish there.',
    ...items,
  ].join('\n\n');
}

// 입력·출력·캐시는 지시마다 더한다. totalTokens는 컨텍스트 크기로 읽히는 값이라 마지막 지시의 것을 둔다.
function addAcpUsage(sum, usage) {
  if (!usage || typeof usage !== 'object') return sum;
  const next = { ...sum };
  for (const [name, value] of Object.entries(usage)) {
    if (Number.isFinite(value)) next[name] = name === 'totalTokens' ? value : (next[name] ?? 0) + value;
  }
  return next;
}

// AGY가 턴 끝에 주는 사용량은 그 턴의 모든 모델 호출을 더한 값이다(도구를 쓸 때마다 컨텍스트를 다시 읽는다).
// Pi의 isContextOverflow와 상태줄은 실제 컨텍스트 크기를 기준으로 보므로 공용 정책으로 정규화하고,
// 턴 합계 원본은 ADE 집계와 Pi sessionManager.appendUsage로 분리해 남긴다.
function toPiUsage(acpUsage, contextTokens, contextWindow = 0) {
  return normalizeCliTurnUsage({ usage: acpUsage, contextTokens, contextWindow });
}

/**
 * Pi 메시지 배열(사용자 메시지 + 이미지 + custom 메시지)을 ACP session/prompt의 ContentBlock[]으로 바꾼다.
 */
export function toAcpPromptBlocks(messages, { preface = '' } = {}) {
  const blocks = [];
  if (preface) blocks.push({ type: 'text', text: preface });
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      if (msg.content.trim()) blocks.push({ type: 'text', text: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        blocks.push({ type: 'text', text: part.text });
      } else if (part?.type === 'image' && typeof part.data === 'string' && part.mimeType) {
        blocks.push({ type: 'image', data: part.data, mimeType: part.mimeType });
      }
    }
  }
  return blocks;
}

/**
 * AGY ACP 세션이 처음 열릴 때 이미 앞선 대화가 있으면(예: /resume, /compact, 인계 후 복귀) 요약과 최근 턴을 머리말로 만든다.
 */
export function buildPriorContextPreface(existingMessages, maxTurnsOrOptions = 6, maxChars = 12_000) {
  const options = typeof maxTurnsOrOptions === 'object' && maxTurnsOrOptions !== null
    ? { harnessName: 'AGY', ...maxTurnsOrOptions }
    : { harnessName: 'AGY', maxTurns: maxTurnsOrOptions, maxChars };
  return buildCliPriorContextPreface(existingMessages, options);
}

/**
 * Pi 메인 안의 ADE 전용 도구(delegate_tasks, consult_models, conclude_consultation, team_status, preview 등)를
 * AGY ACP가 호출할 수 있는 로컬 HTTP-백엔드 stdio MCP 서버로 노출한다.
 * 장시간 작업(delegate_tasks, consult_models)은 AGY MCP 취소나 softTimeoutMs에서 워커를 죽이지 않고 분리 유지한다.
 */
export async function createAdeToolBridge({ getTools, onToolUpdate = () => {}, softTimeoutMs = 0 }) {
  const token = crypto.randomBytes(32).toString('hex');
  const callsInFlight = new Map();
  const detachedCalls = new Map();
  const toolsListWaiters = new Set();
  const bridgeController = new AbortController();
  let toolsListCount = 0;
  let currentSoftTimeoutMs = softTimeoutMs;

  const exposedTools = () => (getTools?.() ?? []).filter(tool => tool?.name && !EXCLUDED_NATIVE_TOOLS.has(tool.name));
  const waitToolSchema = {
    name: WAIT_ADE_TOOL_NAME,
    description: 'Continue waiting for a long-running ADE task (delegate_tasks or consult_models) that returned status="running" or timed out at the MCP layer without cancelling the worker. Pass waitId if provided, or omit it to wait for the active background task.',
    inputSchema: {
      type: 'object',
      properties: {
        waitId: { type: 'string', description: 'Optional waitId from a previous running checkpoint.' },
      },
      additionalProperties: false,
    },
  };

  const notifyToolsList = () => {
    for (const waiter of [...toolsListWaiters]) waiter();
  };

  const activeDetachedList = () => [...detachedCalls.values()].filter(e => !e.delivered);

  const runningCheckpoint = entry => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        status: 'running',
        waitId: entry.waitId,
        tool: entry.toolName,
        elapsedSeconds: Math.round((Date.now() - entry.startedAt) / 1000),
        guidance: `The ${entry.toolName} call is still running in the background and was NOT cancelled. Do NOT call ${entry.toolName} again with the same task. Call ${WAIT_ADE_TOOL_NAME} with waitId="${entry.waitId}" to continue waiting for its result.`,
      }),
    }],
    isError: false,
  });

  function startDetachableCall(tool, args) {
    const signature = `${tool.name}:${stableJson(args)}`;
    // 동일 인자 중복 위임(또는 실행 중인 협의 중복 호출)은 새 워커를 띄우지 않고 기존 실행에 합류한다.
    const existing = activeDetachedList().find(e => e.signature === signature || (tool.name === 'consult_models' && e.toolName === 'consult_models' && !e.settled));
    if (existing) return existing;

    const waitId = `wait-${crypto.randomUUID().slice(0, 12)}`;
    const controller = new AbortController();
    const signal = AbortSignal.any([bridgeController.signal, controller.signal]);
    const toolCallId = crypto.randomUUID();
    const entry = {
      waitId,
      toolName: tool.name,
      signature,
      startedAt: Date.now(),
      controller,
      settled: false,
      result: null,
      delivered: false,
      promise: null,
    };
    entry.promise = Promise.resolve()
      .then(() => tool.execute(toolCallId, args, signal, partial => {
        try { onToolUpdate({ toolCallId, toolName: tool.name, partialResult: partial }); } catch {}
      }))
      .then(output => ({ content: output?.content ?? [{ type: 'text', text: '' }], isError: !!output?.details?.isError }))
      .catch(error => ({ content: [{ type: 'text', text: error?.message || String(error) }], isError: true }))
      .then(settledResult => {
        entry.settled = true;
        entry.result = settledResult;
        return settledResult;
      });
    detachedCalls.set(waitId, entry);
    return entry;
  }

  async function waitForEntry(entry, callKey, timeoutMs) {
    const waiterController = new AbortController();
    callsInFlight.set(callKey, waiterController);
    try {
      if (entry.settled) {
        return { kind: 'settled', entry, waiterSignal: waiterController.signal };
      }
      const outcome = await new Promise(resolve => {
        let done = false;
        let timer;
        const finish = value => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          waiterController.signal.removeEventListener('abort', onWaiterAbort);
          bridgeController.signal.removeEventListener('abort', onBridgeAbort);
          resolve(value);
        };
        const onWaiterAbort = () => finish('waiter_cancelled');
        const onBridgeAbort = () => finish('bridge_closed');
        waiterController.signal.addEventListener('abort', onWaiterAbort, { once: true });
        bridgeController.signal.addEventListener('abort', onBridgeAbort, { once: true });
        if (timeoutMs > 0) timer = setTimeout(() => finish('soft_timeout'), timeoutMs);
        entry.promise.then(() => finish('settled'));
      });
      return { kind: outcome, entry, waiterSignal: waiterController.signal };
    } finally {
      if (callsInFlight.get(callKey) === waiterController) callsInFlight.delete(callKey);
    }
  }

  function appendPendingWaits(result) {
    const pending = activeDetachedList();
    if (!pending.length || result?.isError || !Array.isArray(result?.content) || !result.content.length) return result;
    const first = result.content[0];
    if (first?.type !== 'text' || typeof first.text !== 'string') return result;
    try {
      const parsed = JSON.parse(first.text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result;
      parsed.pendingWaits = pending.map(e => ({
        waitId: e.waitId,
        tool: e.toolName,
        status: e.settled ? 'completed' : 'running',
        elapsedSeconds: Math.round((Date.now() - e.startedAt) / 1000),
      }));
      return { ...result, content: [{ ...first, text: JSON.stringify(parsed) }, ...result.content.slice(1)] };
    } catch {
      return result;
    }
  }

  async function abortTurnCalls(settleTimeoutMs = 5_000) {
    for (const c of callsInFlight.values()) c.abort();
    callsInFlight.clear();
    const entries = [...detachedCalls.values()];
    detachedCalls.clear();
    for (const entry of entries) {
      entry.delivered = true;
      entry.controller.abort();
    }
    if (!entries.length) return;
    let timer;
    await Promise.race([
      Promise.allSettled(entries.map(e => e.promise)),
      new Promise(resolve => { timer = setTimeout(resolve, settleTimeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
  }

  async function awaitDetached(signal) {
    const entries = activeDetachedList();
    if (!entries.length) return [];
    if (signal?.aborted || bridgeController.signal.aborted) {
      await abortTurnCalls();
      return [];
    }
    const onAbort = () => { void abortTurnCalls(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.allSettled(entries.map(e => e.promise));
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted || bridgeController.signal.aborted) return [];
    const collected = [];
    for (const entry of entries) {
      if (entry.delivered || !entry.settled) continue;
      entry.delivered = true;
      detachedCalls.delete(entry.waitId);
      collected.push({ waitId: entry.waitId, toolName: entry.toolName, result: entry.result });
    }
    return collected;
  }

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403);
      res.end();
      return;
    }
    let callKey;
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) throw Error('Tool request too large');
        chunks.push(chunk);
      }
      const r = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result;
      let onResponseSent = null;
      if (r.method === 'notifications/cancelled') {
        callsInFlight.get(r.params?.requestId)?.abort();
        res.end('{}');
        return;
      }
      if (r.method === 'tools/list') {
        toolsListCount++;
        notifyToolsList();
        const tools = exposedTools().map(t => ({
          name: t.name,
          description: t.description || '',
          inputSchema: t.parameters || { type: 'object', properties: {} },
        }));
        if (tools.some(t => DETACHABLE_TOOLS.has(t.name)) && !tools.some(t => t.name === WAIT_ADE_TOOL_NAME)) {
          tools.push(waitToolSchema);
        }
        result = { tools };
      } else if (r.method === 'tools/call') {
        callKey = r.id ?? crypto.randomUUID();
        if (callsInFlight.has(callKey)) throw Error('Tool request id is already active');
        const toolName = r.params?.name;
        const toolArgs = r.params?.arguments ?? {};
        if (toolName === WAIT_ADE_TOOL_NAME) {
          const requestedId = typeof toolArgs.waitId === 'string' && toolArgs.waitId.trim() ? toolArgs.waitId.trim() : null;
          const active = activeDetachedList();
          const entry = (requestedId ? detachedCalls.get(requestedId) : null)
            ?? (requestedId && active.length === 1 ? active[0] : null)
            ?? (!requestedId ? (active.find(e => !e.settled) ?? active[0]) : null);
          if (!entry || entry.delivered) {
            result = {
              content: [{ type: 'text', text: JSON.stringify({ status: 'none', message: 'No active or pending ADE background task to wait for.' }) }],
              isError: false,
            };
          } else {
            const waited = await waitForEntry(entry, callKey, currentSoftTimeoutMs);
            if (waited.kind === 'settled' && !waited.waiterSignal.aborted) {
              result = entry.result;
              onResponseSent = () => { entry.delivered = true; detachedCalls.delete(entry.waitId); };
            } else if (waited.kind === 'soft_timeout') {
              result = runningCheckpoint(entry);
            } else {
              result = { content: [{ type: 'text', text: 'Waiter cancelled; background task continues running.' }], isError: true };
            }
          }
        } else {
          const tool = exposedTools().find(t => t.name === toolName);
          if (!tool) throw Error(`Unknown ADE tool: ${toolName}`);
          if (DETACHABLE_TOOLS.has(tool.name)) {
            const entry = startDetachableCall(tool, toolArgs);
            const waited = await waitForEntry(entry, callKey, currentSoftTimeoutMs);
            if (waited.kind === 'settled' && !waited.waiterSignal.aborted) {
              result = entry.result;
              onResponseSent = () => { entry.delivered = true; detachedCalls.delete(entry.waitId); };
            } else if (waited.kind === 'soft_timeout') {
              result = runningCheckpoint(entry);
            } else {
              result = { content: [{ type: 'text', text: 'MCP tool call cancelled; background task continues running.' }], isError: true };
            }
          } else {
            const callController = new AbortController();
            callsInFlight.set(callKey, callController);
            const signal = AbortSignal.any([bridgeController.signal, callController.signal]);
            const toolCallId = crypto.randomUUID();
            try {
              const output = await tool.execute(toolCallId, toolArgs, signal, partial => {
                try { onToolUpdate({ toolCallId, toolName: tool.name, partialResult: partial }); } catch {}
              });
              result = { content: output?.content ?? [{ type: 'text', text: '' }], isError: !!output?.details?.isError };
              if (tool.name === 'team_status') result = appendPendingWaits(result);
            } catch (error) {
              result = { content: [{ type: 'text', text: error.message }], isError: true };
            }
          }
        }
      } else {
        throw Error(`Unknown bridge method: ${r.method}`);
      }
      if (!res.destroyed && !res.writableEnded) {
        onResponseSent?.();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(result));
      }
    } catch (error) {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: error.message }));
      }
    } finally {
      if (callKey !== undefined) callsInFlight.delete(callKey);
    }
  });

  await listenOnSafePort(server, 0, '127.0.0.1');
  const port = server.address().port;
  const bridgeUrl = `http://127.0.0.1:${port}`;
  const envVars = { ADE_MCP_TOOL_URL: bridgeUrl, ADE_MCP_TOOL_TOKEN: token };
  const mcpServerSpec = {
    name: 'ade',
    command: process.execPath,
    args: [path.join(import.meta.dirname, 'ade-mcp.mjs')],
    env: [
      { name: 'ADE_MCP_TOOL_URL', value: bridgeUrl },
      { name: 'ADE_MCP_TOOL_TOKEN', value: token },
    ],
  };

  function waitForToolsList(afterCount, timeoutMs = DEFAULT_GLOBAL_MCP_VERIFY_MS) {
    if (toolsListCount > afterCount) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        toolsListWaiters.delete(check);
        resolve(ok);
      };
      const check = () => { if (toolsListCount > afterCount) finish(true); };
      const timer = setTimeout(() => finish(toolsListCount > afterCount), timeoutMs);
      toolsListWaiters.add(check);
    });
  }

  return {
    mcpServerSpec,
    envVars,
    get toolsListCount() { return toolsListCount; },
    get softTimeoutMs() { return currentSoftTimeoutMs; },
    setSoftTimeoutMs(ms) { currentSoftTimeoutMs = Number.isFinite(ms) && ms > 0 ? ms : 0; },
    waitForToolsList,
    pendingDetached: activeDetachedList,
    awaitDetached,
    abortTurnCalls,
    async close() {
      bridgeController.abort();
      await abortTurnCalls();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export function agyMainStatusText({ runtimeDir, provider, model, thinkingLevel, requestedThinkingLevel, reserveRatio = DEFAULT_RESERVE_RATIO, now = Date.now() }) {
  const is3p = provider === 'anthropic' || agyQuotaGroup(model) === '3p';
  if (is3p) {
    const req = requestedThinkingLevel ?? thinkingLevel ?? 'high';
    const mapped = agy3pThinking(req) ?? thinkingLevel ?? 'high';
    const id = agy3pReviewModelId({ provider: 'anthropic', model, thinking: req }) ?? `${model}-${mapped}`;
    const weekly = readAgyWeeklyQuota(runtimeDir, { now, reserveRatio, model: id, group: '3p' });
    const pct = weekly.known ? ` · 주간 ${Math.round(weekly.remaining * 100)}%` : '';
    const mappedNote = req !== mapped ? `${model} (추론 ${req}→${mapped})` : id;
    return `AGY 구독(3p) · ${mappedNote}${pct}`;
  }
  const id = agyModelId(model, thinkingLevel);
  const weekly = readAgyWeeklyQuota(runtimeDir, { now, reserveRatio, model: id ?? model });
  const pct = weekly.known ? ` · 주간 ${Math.round(weekly.remaining * 100)}%` : '';
  return `AGY 구독 · ${id ?? model}${pct}`;
}

/**
 * Pi 메인의 AgentSession.agent에 AGY ACP 우선 라우팅을 설치한다.
 * - 주간 잔여 >= reserveRatio(기본 20%)이고 AGY 대상 Gemini 모델이면 `agy acp`로 턴을 실행한다.
 * - 주간 잔여 < 20%이거나 AGY 한도 소진·오류 시 기존 Pi 런타임(Copilot → Vertex)으로 즉시 인계한다.
 */
export function installAgyMain({
  session,
  runtimeDir,
  cwd,
  enabled,
  exe,
  reserveRatio = DEFAULT_RESERVE_RATIO,
  getTools,
  getSystemPromptAppend = () => '',
  getTurnPreface = () => '',
  onStatus = () => {},
  onGuardBlock = () => {},
  onFilesChanged = () => {},
  onTrailingUsage = () => {},
  onToolMetadata = () => {},
  onDetachedChange = () => {},
  trace = () => {},
  clientFactory = createAgyAcpClient,
  bridgeFactory = createAdeToolBridge,
  refreshUsage = refreshAgyUsageInBackground,
  ensureUsage = ensureAgyUsage,
  fiveHourFloor = AGY_3P_FIVE_HOUR_FLOOR,
  agyMcpConfigFile,
  adeMcpScriptPath,
  softTimeoutMs = DEFAULT_BRIDGE_SOFT_TIMEOUT_MS,
  globalMcpVerifyMs = DEFAULT_GLOBAL_MCP_VERIFY_MS,
  steerCancelGraceMs = 2500,
  steerAfterToolsDebounceMs = 80,
  now = Date.now,
}) {
  const agent = session.agent;
  const originalRunPromptMessages = agent.runPromptMessages.bind(agent);
  const originalRunContinuation = agent.runContinuation.bind(agent);
  const policy = acquireCliMainPolicy(session, { trace });
  let client = null;
  let bridge = null;
  let globalMcpFallback = false;
  let disposed = false;
  let active = false;
  let activeTurnControl = null;
  let pendingDetachedPreface = '';
  let agySessionHasContext = false;
  let lastClientGroup = null;
  let lastKnownContextTokens = 0;
  let lastKnownContextWindow = 0;
  let lastSyncedMessage = null;
  let currentPromptHash = '';
  let lastPersistedSessionId = null;
  let suppressPersistedResume = false;
  let pendingReset = false;
  const blockedMessages = new WeakSet();

  const hasPendingDetached = () => (bridge?.pendingDetached?.()?.length ?? 0) > 0;

  const isEligible = () => {
    if (!enabled || disposed) return { ok: false, reason: 'disabled' };
    const model = agent.state.model;
    const requestedThinkingLevel = agent.state.thinkingLevel || 'high';
    if (agyPaidFallbackBlocked({ enabled: true, provider: model?.provider, model: model?.id, thinking: requestedThinkingLevel })) {
      return {
        ok: false,
        reason: 'blocked',
        modelId: model?.id,
        thinkingLevel: requestedThinkingLevel,
        result: {
          status: 'blocked',
          model: model?.id,
          thinking: requestedThinkingLevel,
          message: agyFallbackBlockedError({ model: model?.id, thinking: requestedThinkingLevel }),
        },
      };
    }
    const target = resolveAgyMainTarget(model, requestedThinkingLevel);
    if (!target) return { ok: false, reason: 'skipped' };
    const executable = exe();
    if (!executable) return { ok: false, reason: 'missing', agyId: target.agyId };
    if (target.is3p) {
      const gate = agy3pUsageGate(runtimeDir, { now: now(), reserveRatio, fiveHourFloor });
      if (gate.known && gate.block) {
        return { ok: false, reason: gate.block.status, agyId: target.agyId, result: { ...gate.block, model: target.agyId } };
      }
      const blockedUntil = agyBlockedUntil(runtimeDir, target.agyId, now(), reserveRatio);
      if (blockedUntil) return { ok: false, reason: 'exhausted', agyId: target.agyId, result: { status: 'exhausted', model: target.agyId, recheckAt: blockedUntil } };
      return {
        ok: true,
        executable,
        provider: model.provider,
        ...target,
        needs3pUsageCheck: !gate.known,
      };
    }
    const reserve = agyWeeklyReserveBlock(runtimeDir, { now: now(), reserveRatio, model: target.agyId });
    if (reserve) return { ok: false, reason: 'reserve_low', agyId: target.agyId, result: { ...reserve, model: target.agyId } };
    const blockedUntil = agyBlockedUntil(runtimeDir, target.agyId, now(), reserveRatio);
    if (blockedUntil) return { ok: false, reason: 'exhausted', agyId: target.agyId, result: { status: 'exhausted', model: target.agyId, recheckAt: blockedUntil } };
    return { ok: true, executable, provider: model.provider, ...target, needs3pUsageCheck: false };
  };

  async function verify3pUsageIfNeeded(check) {
    if (!check.ok || !check.is3p || !check.needs3pUsageCheck) return check;
    onStatus('AGY 구독(3p) 사용량 확인 중');
    try {
      await ensureUsage?.({ exe: check.executable, runtimeDir, group: '3p', reserveRatio, now });
    } catch {}
    const gate = agy3pUsageGate(runtimeDir, { now: now(), reserveRatio, fiveHourFloor });
    if (!gate.known) {
      return { ok: false, reason: 'usage_unknown', agyId: check.agyId, result: { status: 'failed', model: check.agyId, message: 'AGY 3p 사용량을 확인하지 못했습니다.' } };
    }
    if (gate.block) {
      return { ok: false, reason: gate.block.status, agyId: check.agyId, result: { ...gate.block, model: check.agyId } };
    }
    return { ...check, needs3pUsageCheck: false };
  }

  function persistResetEntry(reason, sessionId = lastPersistedSessionId) {
    if (typeof session?.sessionManager?.appendCustomEntry !== 'function') return;
    const hadAgy = !!(client || sessionId || findResumableAgySession(session, { cwd }));
    if (!hadAgy) return;
    try {
      session.sessionManager.appendCustomEntry(AGY_SESSION_ENTRY_TYPE, {
        ...(sessionId ? { sessionId } : {}),
        reset: true,
        reason,
      });
    } catch {}
  }

  function clearClientState(reason) {
    const prevSid = client?.sessionId || lastPersistedSessionId;
    void bridge?.abortTurnCalls?.();
    client?.close();
    client = null;
    agySessionHasContext = false;
    lastClientGroup = null;
    pendingDetachedPreface = '';
    lastKnownContextTokens = 0;
    lastKnownContextWindow = 0;
    lastSyncedMessage = null;
    suppressPersistedResume = true;
    persistResetEntry(reason, prevSid);
    lastPersistedSessionId = null;
    trace('agy_main.session_reset', { reason });
  }

  function resetSession(reason = 'manual') {
    if (active) {
      pendingReset = true;
      return;
    }
    pendingReset = false;
    clearClientState(reason);
  }

  const unregisterWrapper = policy.registerWrapper({
    // 차단 상태도 활성으로 보고해 턴 진입 전 Pi 사전 자동 압축(_runAutoCompaction)이 Vertex로 새지 않게 막는다.
    isActiveForNextTurn: () => {
      const check = isEligible();
      return check.ok || check.reason === 'blocked';
    },
    onReset: reason => resetSession(reason),
  });

  async function ensureClient(executable, { priorMessages = [], group } = {}) {
    if (client?.running) return { client, resumeCandidate: null, useGlobalMcp: false, toolsListBefore: null };
    if (!bridge) {
      bridge = await bridgeFactory({ getTools });
    }
    const configuredMcp = globalMcpFallback
      ? null
      : readConfiguredAdeMcp({
          ...(agyMcpConfigFile !== undefined ? { configFile: agyMcpConfigFile } : {}),
          ...(adeMcpScriptPath !== undefined ? { scriptPath: adeMcpScriptPath } : {}),
        });
    const useGlobalMcp = !!(configuredMcp && bridge.envVars);
    bridge.setSoftTimeoutMs?.(useGlobalMcp ? configuredMcp.softTimeoutMs : softTimeoutMs);
    const systemPromptAppend = getSystemPromptAppend() || '';
    currentPromptHash = promptHashOf(systemPromptAppend);
    const resumeCandidate = suppressPersistedResume
      ? null
      : findResumableAgySession(session, { cwd, promptHash: currentPromptHash, group, priorMessages });
    const toolsListBefore = typeof bridge?.toolsListCount === 'number' ? bridge.toolsListCount : null;
    const verifyToolsConnected = toolsListBefore === null
      ? null
      : () => (useGlobalMcp && typeof bridge?.waitForToolsList === 'function'
          ? bridge.waitForToolsList(toolsListBefore, globalMcpVerifyMs)
          : bridge.toolsListCount > toolsListBefore);
    client = clientFactory({
      exe: executable,
      cwd,
      mcpServers: useGlobalMcp ? [] : [bridge.mcpServerSpec],
      ...(useGlobalMcp ? { extraEnv: bridge.envVars } : {}),
      systemPromptAppend,
      ...(resumeCandidate ? {
        resumeSessionId: resumeCandidate.sessionId,
        verifyResume: verifyToolsConnected,
      } : {}),
      onGuardBlock: info => {
        trace('agy_main.guard_block', info, 'warn');
        try { currentGuardBlockHandler?.(info); } catch {}
        onGuardBlock(info);
      },
      onStderr: text => {
        if (text.trim()) trace('agy_main.stderr', { text: text.slice(0, 500) }, 'debug');
      },
      onUpdate: (update) => currentUpdateHandler?.(update),
    });
    agySessionHasContext = false;
    pendingDetachedPreface = '';
    lastKnownContextTokens = 0;
    lastKnownContextWindow = 0;
    lastSyncedMessage = null;
    trace('agy_main.mcp_mode', { mode: useGlobalMcp ? 'global_config' : 'acp_session', softTimeoutMs: useGlobalMcp ? configuredMcp.softTimeoutMs : softTimeoutMs });
    return { client, resumeCandidate, useGlobalMcp, toolsListBefore };
  }

  let currentUpdateHandler = null;
  let currentGuardBlockHandler = null;

  async function emitBlockedTurn(messages, reason, { appendUserMessages = true } = {}) {
    const model = agent.state.model;
    const thinking = reason?.thinking || agent.state.thinkingLevel || 'high';
    const label = agyFallbackBlockedLabel({ thinking });
    const errorMessage = reason?.message || agyFallbackBlockedError({ model: model?.id, thinking });
    onStatus(label);
    trace('agy_main.fallback_blocked', { status: 'blocked', provider: model?.provider, model: model?.id, thinking, message: errorMessage }, 'warn');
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
        api: model?.api || 'google-vertex',
        provider: model?.provider || 'google-vertex',
        model: model?.id || 'gemini',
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

  async function runTurnWithAgy(messages, check, runOptions = {}) {
    const appendUserMessages = runOptions.appendUserMessages !== false;
    const priorMessages = Array.isArray(runOptions.priorMessages)
      ? runOptions.priorMessages.slice()
      : agent.state.messages.slice();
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
      let contextTokens = 0;
      let contextWindow = 0;
      const startedTools = new Map();
      const completedToolsInTurn = [];
      let steerCancelRequested = false;
      let steerAfterTools = false;
      let steerCancelPromise = null;
      let steerDebounceTimer = null;
      let promptInFlight = false;
      // 차단된 뒤 모델이 아직 글을 내지 않은 것들. 남은 채로 턴이 끝나면 차단 때문에 끊긴 것이다.
      const unansweredBlocks = [];
      currentGuardBlockHandler = info => unansweredBlocks.push(info);
      let usage = null;
      let queue = Promise.resolve();
      const enqueue = fn => { queue = queue.then(fn, fn); return queue; };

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

      const isTerminalTracked = t => t?.kind === 'execute' || /^(?:terminal|run_command|bash)$/i.test(String(t?.toolName || ''));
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
        // 추론 중이거나 터미널(run_command)만 실행 중일 때는 즉시 취소한다. 위임·기타 비-터미널 도구는 완료를 기다린다.
        if (steerCancelRequested || !promptInFlight || !client || unfinishedNonTerminalToolCount() > 0 || hasPendingDetached()) return false;
        clearSteerTimer();
        steerCancelRequested = true;
        steerAfterTools = false;
        trace('agy_main.steer_cancel', { hasContext: agySessionHasContext, activeTools: unfinishedToolCount() });
        const cancelCall = typeof client.cancelPrompt === 'function'
          ? client.cancelPrompt({ graceMs: steerCancelGraceMs })
          : Promise.resolve(client.close()).then(() => ({ cancelled: true, settled: false, closed: true }));
        steerCancelPromise = Promise.resolve(cancelCall).catch(() => ({ cancelled: true, settled: false, closed: true }));
        return true;
      };
      const scheduleSteerAfterTools = (immediateChunk = false) => {
        if (!steerAfterTools || steerCancelRequested || !promptInFlight) return;
        if (!hasQueuedSteering()) {
          steerAfterTools = false;
          clearSteerTimer();
          return;
        }
        if (unfinishedNonTerminalToolCount() > 0 || hasPendingDetached()) return;
        if (immediateChunk || steerAfterToolsDebounceMs <= 0) {
          triggerSteerCancel();
          return;
        }
        clearSteerTimer();
        steerDebounceTimer = setTimeout(() => {
          steerDebounceTimer = null;
          if (steerAfterTools && !steerCancelRequested && promptInFlight && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached() && hasQueuedSteering()) {
            triggerSteerCancel();
          }
        }, steerAfterToolsDebounceMs);
        steerDebounceTimer.unref?.();
      };

      activeTurnControl = {
        hasActiveTools: () => unfinishedToolCount() > 0,
        requestSteer({ immediate = true } = {}) {
          if (steerCancelRequested) return { applied: true, mode: 'cancelling' };
          if (immediate && promptInFlight && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached()) {
            if (triggerSteerCancel()) return { applied: true, mode: 'immediate' };
          }
          steerAfterTools = true;
          if (promptInFlight && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached()) {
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

      // AGY는 한 턴 안에서 글과 도구 호출을 번갈아 낸다. Pi 화면은 메시지를 시작한 자리에 계속 그리므로,
      // 턴 전체를 한 메시지로 두면 마지막 답이 도구 출력들 위에 그려져 화면 끝에는 도구 출력만 남는다.
      const closeAssistant = async () => {
        if (!assistantStarted) return;
        await agent.processEvents({ type: 'message_end', message: assistantMessage });
        finishedMessages.push(assistantMessage);
        assistantMessage = newAssistantMessage();
        assistantStarted = false;
      };

      // 턴을 닫는다. 열린 메시지가 없는데 알릴 것이 있으면(중단, 오류, 글이 하나도 없던 턴, 명령 차단으로 끊긴 턴) 메시지를 하나 연다.
      const endTurn = async ({ stopReason, errorMessage, rawAcpUsage, effectiveContextTokens = 0, placeholder = '', keepLiveContext = false }) => {
        const willEmitMessageEnd = assistantStarted || stopReason !== 'stop' || !finishedMessages.length || !!placeholder;
        if (!assistantStarted && (stopReason !== 'stop' || !finishedMessages.length || placeholder)) {
          assistantMessage.content.push({ type: 'text', text: placeholder });
          await ensureAssistantStarted();
        }
        const last = assistantStarted ? assistantMessage : finishedMessages.at(-1);
        policy.markCliMessage(last);
        const effectiveWindow = contextWindow || lastKnownContextWindow || (model?.contextWindow ?? 0);
        const normalized = (rawAcpUsage || effectiveContextTokens > 0)
          ? toPiUsage(rawAcpUsage, effectiveContextTokens, effectiveWindow)
          : null;
        if (normalized) {
          // 도구 직후 글 없이 끝난 턴은 이미 0 usage로 message_end가 나가 디스크에 저장됐다.
          // 이때는 last.usage에 totalTokens(컨텍스트 표시용)만 두고, input·output·캐시는 cli_turn_usage에만 기록해 이중 집계를 막는다.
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
        policy.persistCliTurn(last, 'agy');
        if (keepLiveContext && client?.running) agySessionHasContext = true;
        if (agySessionHasContext) {
          lastSyncedMessage = last;
          const sid = client?.sessionId || lastPersistedSessionId;
          if (stopReason === 'stop' && sid) {
            suppressPersistedResume = false;
            lastPersistedSessionId = sid;
            if (typeof session?.sessionManager?.appendCustomEntry === 'function' && Number.isFinite(last?.timestamp)) {
              try {
                session.sessionManager.appendCustomEntry(AGY_SESSION_ENTRY_TYPE, {
                  sessionId: sid,
                  piSessionId: piSessionIdOf(session),
                  cwd,
                  promptHash: currentPromptHash,
                  group: check.group || 'gemini',
                  syncedTimestamp: last.timestamp,
                });
              } catch {}
            }
          } else if (sid) {
            // 중단·오류 턴은 AGY 세션이 전진했을 수 있으므로 dirty(reset) 표시로 /tree 되돌리기·중복 전송을 차단한다.
            suppressPersistedResume = true;
            persistResetEntry(stopReason, sid);
            lastPersistedSessionId = null;
          }
        }
        await agent.processEvents({ type: 'turn_end', message: last, toolResults: [] });
        await agent.processEvents({ type: 'agent_end', messages: finishedMessages });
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

      currentUpdateHandler = update => {
        if (!update || typeof update !== 'object') return;
        const kind = update.sessionUpdate;
        if (kind === 'usage_update') {
          if (Number.isFinite(update.used) && update.used > 0) {
            contextTokens = update.used;
            lastKnownContextTokens = update.used;
          }
          if (Number.isFinite(update.size) && update.size > 0) {
            contextWindow = update.size;
            lastKnownContextWindow = update.size;
          }
          return;
        }
        if (kind === 'agent_message_chunk' && update.content?.type === 'text') {
          if (update.content.text?.trim()) unansweredBlocks.length = 0;
          enqueue(async () => {
            await appendBlockDelta('text', 'text', 'text_delta', update.content.text);
            if (steerAfterTools && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached()) scheduleSteerAfterTools(true);
          });
          return;
        }
        if (kind === 'agent_thought_chunk' && update.content?.type === 'text') {
          enqueue(async () => {
            await appendBlockDelta('thinking', 'thinking', 'thinking_delta', update.content.text);
            if (steerAfterTools && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached()) scheduleSteerAfterTools(true);
          });
          return;
        }
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolCallId = update.toolCallId || `acp-${crypto.randomUUID()}`;
          const hasName = typeof update.name === 'string' && update.name.trim().length > 0;
          const toolName = normalizeAcpToolName(update.name);
          const args = normalizeAcpToolArgs(update.args ?? update.rawInput);
          const status = update.status;
          const toolKind = update.kind;
          enqueue(async () => {
            if (!startedTools.has(toolCallId)) {
              clearSteerTimer();
              await closeAssistant();
              emittedAssistantOrTool = true;
              startedTools.set(toolCallId, { toolName, kind: toolKind, args, startedAt: Date.now(), ended: false });
              await agent.processEvents({ type: 'tool_execution_start', toolCallId, toolName, args });
            } else {
              const existing = startedTools.get(toolCallId);
              if (!existing.ended) {
                let metaChanged = false;
                if (hasName && existing.toolName === 'tool' && toolName !== 'tool') {
                  existing.toolName = toolName;
                  metaChanged = true;
                }
                if (toolKind && !existing.kind) {
                  existing.kind = toolKind;
                  metaChanged = true;
                }
                if (Object.keys(args).length && (!existing.args || !Object.keys(existing.args).length)) {
                  existing.args = args;
                  metaChanged = true;
                }
                if (metaChanged) {
                  try { onToolMetadata({ toolCallId, toolName: existing.toolName, kind: existing.kind, args: existing.args }); } catch {}
                  if (steerAfterTools && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached()) scheduleSteerAfterTools(true);
                }
              }
            }
            const tracked = startedTools.get(toolCallId);
            if (!tracked.ended && (status === 'completed' || status === 'failed' || status === 'error' || status === 'cancelled')) {
              tracked.ended = true;
              const isError = status !== 'completed';
              const text = acpToolOutput(update);
              completedToolsInTurn.push({
                toolName: tracked.toolName,
                command: tracked.args?.command || tracked.args?.CommandLine || '',
                output: String(text || '').slice(0, 600),
                isError,
              });
              await agent.processEvents({
                type: 'tool_execution_end',
                toolCallId,
                toolName: tracked.toolName,
                result: { content: [{ type: 'text', text }] },
                isError,
                durationMs: Date.now() - tracked.startedAt,
              });
              if (!isError && ['write', 'edit'].includes(tracked.toolName)) onFilesChanged();
              if (steerAfterTools && unfinishedNonTerminalToolCount() === 0 && !hasPendingDetached()) scheduleSteerAfterTools(false);
            }
          });
        }
      };

      const initialSteer = !runOptions?.skipInitialSteeringPoll && agent.steeringQueue?.hasItems?.()
        ? agent.steeringQueue.drain()
        : [];
      const turnMessages = initialSteer.length ? [...messages, ...initialSteer] : messages;

      await agent.processEvents({ type: 'agent_start' });
      await agent.processEvents({ type: 'turn_start' });
      const messagesToEmit = appendUserMessages ? turnMessages : initialSteer;
      for (const msg of messagesToEmit) {
        await agent.processEvents({ type: 'message_start', message: msg });
        await agent.processEvents({ type: 'message_end', message: msg });
      }

      const onTurnAbort = () => { void bridge?.abortTurnCalls?.(); };
      signal.addEventListener('abort', onTurnAbort, { once: true });

      try {
        // Gemini와 3p(Anthropic) 묶음을 오갈 때는 ACP 세션을 안전하게 분리해 앞선 대화를 머리말로 인계한다.
        if (client?.running && lastClientGroup && check.group && lastClientGroup !== check.group) {
          clearClientState('group_switched');
        }
        const hadLiveClient = !!client?.running;
        const syncedIndex = hadLiveClient && lastSyncedMessage ? priorMessages.lastIndexOf(lastSyncedMessage) : -1;
        // 바깥 래퍼(Claude CLI)·/retry·확장이 턴을 처리해 priorMessages 꼬리가 늘어난 경우도 감지한다.
        const hasExternalTail = !!(hadLiveClient && lastSyncedMessage && priorMessages.at(-1) !== lastSyncedMessage);
        // 살아 있는 AGY 세션에서 이전 동기화 지점을 못 찾으면(분기 이탈·외부 세션 교체) 중복 문맥을 막기 위해 먼저 리셋한다.
        if (hadLiveClient && (!agySessionHasContext || hasExternalTail) && syncedIndex < 0) {
          clearClientState('context_diverged');
        }
        let { client: acp, resumeCandidate, useGlobalMcp, toolsListBefore } = await ensureClient(check.executable, { priorMessages, group: check.group });
        lastClientGroup = check.group ?? null;
        if ((resumeCandidate || useGlobalMcp) && typeof acp.ensureSession === 'function') {
          await acp.ensureSession({ model: check.modelId, thinkingLevel: check.thinkingLevel, mode: 'default' });
        }
        // 전역 mcp_config.json 경로로 열었는데 AGY가 실제로 브리지에 붙지 않았으면 즉시 ACP mcpServers + 분할 대기 모드로 전환한다.
        if (useGlobalMcp && toolsListBefore !== null) {
          const connected = typeof bridge?.waitForToolsList === 'function'
            ? await bridge.waitForToolsList(toolsListBefore, globalMcpVerifyMs)
            : bridge.toolsListCount > toolsListBefore;
          if (!connected) {
            trace('agy_main.global_mcp_fallback', { reason: 'tools_list_not_received' }, 'warn');
            await acp.close?.();
            client = null;
            globalMcpFallback = true;
            ({ client: acp, resumeCandidate } = await ensureClient(check.executable, { priorMessages, group: check.group }));
            lastClientGroup = check.group ?? null;
            if (resumeCandidate && typeof acp.ensureSession === 'function') {
              await acp.ensureSession({ model: check.modelId, thinkingLevel: check.thinkingLevel, mode: 'default' });
            }
          }
        }
        const resumedNow = !!(resumeCandidate && acp.resumed);
        if (resumedNow) {
          lastPersistedSessionId = acp.sessionId || resumeCandidate.sessionId;
          trace('agy_main.session_resumed', { sessionId: acp.sessionId });
        }
        const turnParts = [];
        const withoutBlocked = list => list.filter(m => !blockedMessages.has(m));
        if (resumedNow) {
          // 재개된 AGY 세션 이후에 네이티브 폴백 턴이 끼어 있었다면 그 뒤의 누락 턴만 이어 붙인다.
          if (resumeCandidate.syncedTimestamp !== null) {
            const tsIdx = priorMessages.findLastIndex(m => m?.timestamp === resumeCandidate.syncedTimestamp);
            if (tsIdx >= 0 && tsIdx + 1 < priorMessages.length) {
              const missed = buildPriorContextPreface(withoutBlocked(priorMessages.slice(tsIdx + 1)), { header: 'Conversation turns handled outside AGY since your last reply:' });
              if (missed) turnParts.push(missed);
            }
          }
        } else if (!agySessionHasContext || hasExternalTail) {
          // 살아 있는 AGY 세션으로 폴백·모델 전환·외부 CLI 턴 뒤 복귀할 때는 세션을 리셋하지 않고 빠진 턴만 이어 붙인다.
          const prior = syncedIndex >= 0
            ? buildPriorContextPreface(withoutBlocked(priorMessages.slice(syncedIndex + 1)), { header: 'Conversation turns handled outside AGY since your last reply:' })
            : buildPriorContextPreface(withoutBlocked(priorMessages));
          if (prior) turnParts.push(prior);
        }
        const extra = getTurnPreface();
        if (extra) turnParts.push(extra);
        if (pendingDetachedPreface) {
          turnParts.push(pendingDetachedPreface);
          pendingDetachedPreface = '';
        }
        const promptBlocks = toAcpPromptBlocks(turnMessages, { preface: turnParts.join('\n\n') });

        onStatus(agyMainStatusText({ runtimeDir, provider: check.provider, model: check.modelId, thinkingLevel: check.thinkingLevel, requestedThinkingLevel: check.requestedThinkingLevel, reserveRatio, now: now() }));
        let promptResult;
        for (let blocks = promptBlocks, guardContinuations = 0, detachedContinuations = 0; ; ) {
          promptInFlight = true;
          try {
            promptResult = await acp.prompt({
              promptBlocks: blocks,
              model: check.modelId,
              thinkingLevel: check.thinkingLevel,
              signal,
            });
          } finally {
            promptInFlight = false;
          }
          await queue;
          agySessionHasContext = true;
          usage = addAcpUsage(usage, promptResult?.usage);
          if (steerCancelRequested || promptResult?.stopReason !== 'end_turn' || signal.aborted) break;
          if (unansweredBlocks.length) {
            if (guardContinuations < MAX_GUARD_CONTINUATIONS) {
              guardContinuations++;
              const refused = unansweredBlocks.splice(0);
              trace('agy_main.guard_continue', { round: guardContinuations, rules: refused.map(block => block.verdict?.rule) });
              blocks = [{ type: 'text', text: guardContinuationPrompt(refused) }];
              continue;
            }
            trace('agy_main.guard_continue_limit', { limit: MAX_GUARD_CONTINUATIONS }, 'warn');
          }
          const pendingDetached = bridge?.pendingDetached?.() ?? [];
          if (pendingDetached.length) {
            if (detachedContinuations >= MAX_DETACHED_CONTINUATIONS) {
              trace('agy_main.detached_continue_limit', { limit: MAX_DETACHED_CONTINUATIONS }, 'warn');
              break;
            }
            detachedContinuations++;
            trace('agy_main.detached_await', { round: detachedContinuations, tools: pendingDetached.map(e => e.toolName) });
            onStatus('AGY 구독 · 위임 워커 완료 대기 중 · Esc로 중단');
            try { onDetachedChange(true); } catch {}
            let completed = [];
            try {
              completed = await bridge.awaitDetached(signal);
            } finally {
              try { onDetachedChange(false); } catch {}
              onStatus(agyMainStatusText({ runtimeDir, provider: check.provider, model: check.modelId, thinkingLevel: check.thinkingLevel, requestedThinkingLevel: check.requestedThinkingLevel, reserveRatio, now: now() }));
            }
            if (!completed.length || signal.aborted) break;
            if (steerAfterTools && hasQueuedSteering()) {
              pendingDetachedPreface = detachedContinuationPrompt(completed);
              steerCancelRequested = true;
              break;
            }
            blocks = [{ type: 'text', text: detachedContinuationPrompt(completed) }];
            continue;
          }
          break;
        }

        if (steerCancelPromise) await steerCancelPromise;
        // 끝나지 않은 도구 호출이 남아 있으면 닫는다(스티어링/취소로 끊긴 경우 오류 상태로 마감).
        await closeUnfinishedTools(steerCancelRequested || signal.aborted);

        // 턴 종료 전에 남은 분리 호출이 있으면 정착까지 기다려 triad.collecting·closeReason 상태를 맞춘다.
        if (signal.aborted || !hasPendingDetached()) await bridge?.abortTurnCalls?.();
        const effectiveContextTokens = contextTokens || lastKnownContextTokens;
        await endTurn({
          stopReason: promptResult?.stopReason === 'cancelled' || steerCancelRequested || signal.aborted ? 'aborted' : 'stop',
          rawAcpUsage: usage,
          effectiveContextTokens,
          placeholder: [...new Set(unansweredBlocks.map(b => b.verdict?.message).filter(Boolean))].join('\n'),
          keepLiveContext: steerCancelRequested && !!client?.running,
        });

        try { forgetAgyExhausted(runtimeDir, check.agyId); } catch {}
        trace('agy_main.result', { status: 'ok', model: check.agyId, usage, contextTokens: effectiveContextTokens });
        // 주간 잔여량을 백그라운드로 갱신해 20% 미만이 되면 다음 턴부터 자동으로 기존 연결로 인계한다.
        try {
          Promise.resolve(refreshUsage?.({ exe: check.executable, runtimeDir, reserveRatio })).then(() => {
            const reserve = agyWeeklyReserveBlock(runtimeDir, { now: now(), reserveRatio, model: check.agyId });
            onStatus(reserve ? agyFallbackLabel(reserve) : agyMainStatusText({ runtimeDir, provider: check.provider, model: check.modelId, thinkingLevel: check.thinkingLevel, requestedThinkingLevel: check.requestedThinkingLevel, reserveRatio, now: now() }));
          }).catch(() => {});
        } catch {}
      } catch (error) {
        await queue;
        if (steerCancelPromise) await steerCancelPromise;
        if (signal.aborted || !hasPendingDetached()) await bridge?.abortTurnCalls?.();
        const effectiveContextTokens = contextTokens || lastKnownContextTokens;
        if (steerCancelRequested) {
          await closeUnfinishedTools(true);
          const stillRunning = !!client?.running;
          if (!stillRunning) {
            client = null;
            agySessionHasContext = false;
            if (completedToolsInTurn.length) {
              const summary = completedToolsInTurn
                .map(item => `[${item.toolName}${item.command ? ` (${item.command})` : ''}${item.isError ? ' · error' : ''}]\n${item.output || '(no output)'}`)
                .join('\n\n');
              pendingDetachedPreface = [pendingDetachedPreface, 'Tool results completed just before the user steered this turn:\n' + summary].filter(Boolean).join('\n\n');
            }
          }
          await endTurn({
            stopReason: 'aborted',
            rawAcpUsage: usage,
            effectiveContextTokens: usage || contextTokens ? effectiveContextTokens : 0,
            keepLiveContext: stillRunning,
          });
          return;
        }
        if (signal.aborted || error?.name === 'AbortError') {
          await closeUnfinishedTools(true);
          await endTurn({ stopReason: 'aborted', rawAcpUsage: usage, effectiveContextTokens: usage || contextTokens ? effectiveContextTokens : 0 });
          return;
        }
        const status = classifyAcpError(error);
        let recheckAt;
        if (status === 'exhausted') {
          try { recheckAt = rememberAgyExhausted(runtimeDir, check.agyId, { now: now(), message: error.message }); } catch {}
        }
        trace('agy_main.error', { status, message: error.message, emittedAssistantOrTool, recheckAt }, 'warn');
        // 아직 화면에 답이나 도구 호출이 나가지 않았으면 같은 지시를 기존 Pi 런타임(Copilot → Vertex)으로 즉시 인계한다.
        if (!emittedAssistantOrTool) {
          if (!agySessionHasContext && client?.resumed) {
            client?.close();
            client = null;
          }
          fallbackResult = { status, model: check.agyId, message: error.message, ...(recheckAt ? { recheckAt } : {}) };
          await agent.processEvents({ type: 'agent_end', messages: [] });
          return;
        }
        // 이미 일부 출력이 나간 뒤 끊긴 경우에만 오류로 마무리한다.
        await endTurn({ stopReason: 'error', errorMessage: error.message, rawAcpUsage: usage, effectiveContextTokens: usage || contextTokens ? effectiveContextTokens : 0 });
      } finally {
        clearSteerTimer();
        activeTurnControl = null;
        signal.removeEventListener('abort', onTurnAbort);
        currentUpdateHandler = null;
        currentGuardBlockHandler = null;
        active = false;
        if (pendingReset) resetSession('deferred');
      }
    });

    if (fallbackResult) {
      if (runOptions.onFallback) {
        agySessionHasContext = false;
        await runOptions.onFallback(fallbackResult);
        return { handled: false, fallbackResult };
      }
      onStatus(agyFallbackLabel(fallbackResult));
      // 사용자 메시지는 이미 agent.state.messages에 들어갔으므로 runContinuation으로 바로 기존 Pi 런타임(Copilot → Vertex)을 이어간다.
      agySessionHasContext = false;
      await originalRunContinuation();
    }
    return { handled: true };
  }

  agent.runPromptMessages = async (messages, options = {}) => {
    const check = await verify3pUsageIfNeeded(isEligible());
    if (!check.ok) {
      if (check.reason === 'blocked') {
        agySessionHasContext = false;
        pendingDetachedPreface = '';
        await emitBlockedTurn(messages, check.result, { appendUserMessages: true });
        return { handled: true };
      }
      if (check.result) onStatus(agyFallbackLabel(check.result));
      else if (check.reason === 'missing') onStatus('AGY 실행 파일 없음 · 기존 연결 사용');
      else if (agent.state.model?.provider !== 'anthropic') onStatus(undefined);
      // Pi 네이티브 경로로 실행되면 다음 AGY 재진입 시 문맥을 다시 동기화한다.
      agySessionHasContext = false;
      pendingDetachedPreface = '';
      return originalRunPromptMessages(messages, options);
    }
    return runTurnWithAgy(messages, check, options);
  };

  agent.runContinuation = async () => {
    const last = agent.state.messages.at(-1);
    const check = await verify3pUsageIfNeeded(isEligible());
    if (!check.ok && check.reason === 'blocked') {
      agySessionHasContext = false;
      await emitBlockedTurn(last ? [last] : [], check.result, { appendUserMessages: false });
      return { handled: true };
    }
    // /triad의 beforeSettle 알림(custom 메시지) 등 AGY 세션에서 이어가야 하는 연속 턴은 같은 AGY ACP 세션으로 보낸다.
    if (!check.ok || !agySessionHasContext || !last || !['user', 'custom'].includes(last.role)) {
      agySessionHasContext = false;
      return originalRunContinuation();
    }
    return runTurnWithAgy([last], check, {
      appendUserMessages: false,
      priorMessages: agent.state.messages.slice(0, -1),
    });
  };

  // 바깥 래퍼(Claude CLI)가 출력 없이 조기 실패했을 때, 이미 agent.state.messages에 들어간 사용자 메시지를
  // 중복 삽입·중복 머리말 없이 AGY 3p로 이어받는다.
  async function runHandoff(turnMessages, { priorMessages, onFallback } = {}) {
    const check = await verify3pUsageIfNeeded(isEligible());
    if (!check.ok) {
      return { handled: false, reason: check.reason, result: check.result };
    }
    return runTurnWithAgy(turnMessages, check, {
      appendUserMessages: false,
      skipInitialSteeringPoll: true,
      priorMessages,
      onFallback,
    });
  }

  // 시작 시 주간 할당량이 오래됐으면 백그라운드로 한 번 확인해 상태줄과 20% 가드를 최신화한다.
  if (enabled && exe()) {
    try {
      Promise.resolve(refreshUsage?.({ exe: exe(), runtimeDir, reserveRatio })).then(() => {
        if (disposed) return;
        const model = agent.state.model;
        const requestedThinkingLevel = agent.state.thinkingLevel || 'high';
        if (agyPaidFallbackBlocked({ enabled: true, provider: model?.provider, model: model?.id, thinking: requestedThinkingLevel })) {
          onStatus(agyFallbackBlockedLabel({ thinking: requestedThinkingLevel }));
          return;
        }
        const target = resolveAgyMainTarget(model, requestedThinkingLevel);
        if (!target) return;
        const reserve = agyWeeklyReserveBlock(runtimeDir, { now: now(), reserveRatio, model: target.agyId });
        onStatus(reserve ? agyFallbackLabel(reserve) : agyMainStatusText({ runtimeDir, provider: model.provider, model: target.modelId, thinkingLevel: target.thinkingLevel, requestedThinkingLevel: target.requestedThinkingLevel, reserveRatio, now: now() }));
      }).catch(() => {});
    } catch {}
  }

  return {
    get active() { return active; },
    hasPendingDetached,
    hasActiveTools: () => (activeTurnControl?.hasActiveTools() ?? false) || hasPendingDetached(),
    requestSteer: opts => (active && activeTurnControl ? activeTurnControl.requestSteer(opts) : { applied: false, reason: 'inactive' }),
    clearSteerPending: () => { activeTurnControl?.clearSteerPending?.(); },
    rawUsageOf: message => policy.rawUsageOf(message),
    resetSession,
    runHandoff,
    async dispose() {
      disposed = true;
      unregisterWrapper();
      policy.release();
      agent.runPromptMessages = originalRunPromptMessages;
      agent.runContinuation = originalRunContinuation;
      client?.close();
      client = null;
      if (bridge) {
        const b = bridge;
        bridge = null;
        await b.close().catch(() => {});
      }
    },
  };
}
