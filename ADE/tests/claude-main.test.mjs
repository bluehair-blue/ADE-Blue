import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_SESSION_ENTRY_TYPE,
  claudeMainStatusText,
  findResumableClaudeSession,
  installClaudeMain,
  materializeClaudePrompt,
  normalizeClaudeToolName,
  normalizeClaudeToolResult,
} from '../src/claude-main.mjs';
import { installAgyMain } from '../src/agy-main.mjs';
import { recordAgyUsage } from '../src/agy-cli.mjs';
import { recordClaudeRateLimit } from '../src/claude-quota.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-claude-main-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function createFakeSession({ modelId = 'claude-opus-5-5', provider = 'anthropic', thinkingLevel = 'xhigh', api = 'anthropic-messages' } = {}) {
  const events = [];
  const entries = [];
  const usageEntries = [];
  let nativeCalls = 0;
  let steering = [];
  const agent = {
    state: {
      model: { id: modelId, provider, api, contextWindow: 1_000_000 },
      thinkingLevel,
      messages: [],
    },
    steeringQueue: {
      hasItems: () => steering.length > 0,
      drain: () => { const copy = steering.slice(); steering = []; return copy; },
    },
    async runWithLifecycle(fn) {
      const controller = new AbortController();
      return await fn(controller.signal);
    },
    async processEvents(ev) {
      events.push(ev);
      if (ev.type === 'message_end' && ev.message) agent.state.messages.push(ev.message);
    },
    async runPromptMessages(messages) {
      nativeCalls++;
      for (const m of messages) agent.state.messages.push(m);
      agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'NATIVE_FALLBACK' }], provider, model: modelId, stopReason: 'stop', timestamp: Date.now() });
    },
    async runContinuation() {
      nativeCalls++;
      agent.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'NATIVE_CONTINUATION' }], provider, model: modelId, stopReason: 'stop', timestamp: Date.now() });
    },
  };
  const session = {
    agent,
    sessionId: 'pi-session-1',
    sessionManager: {
      getSessionId: () => 'pi-session-1',
      getBranch: () => entries.slice(),
      getEntries: () => entries.slice(),
      appendCustomEntry(customType, data) {
        entries.push({ id: `e-${entries.length + 1}`, type: 'custom', customType, data });
      },
      appendUsage(kind, prov, id, usage) {
        usageEntries.push({ kind, prov, id, usage });
      },
    },
    getSteeringMessages: () => steering.map(m => m.content),
    setSteering: list => { steering = list; },
    _isRetryableError: () => true,
  };
  return { session, events, entries, usageEntries, getNativeCalls: () => nativeCalls };
}

test('installClaudeMain runs Anthropic turns via Claude CLI subscription, streams thinking/text/tools, records quota, and resumes session', async () => {
  await withTempDir(async runtimeDir => {
    const { session, events, entries } = createFakeSession({ modelId: 'claude-opus-5-5', thinkingLevel: 'xhigh' });
    const statuses = [];
    const filesChanged = [];
    const calls = [];
    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      getSystemPrompt: () => 'SYSTEM_PROMPT',
      onStatus: text => statuses.push(text),
      onFilesChanged: () => filesChanged.push(true),
      runImpl: async opts => {
        calls.push(opts);
        opts.onRateLimit({
          status: 'allowed',
          unifiedWindows: {
            seven_day: { utilization: 0.45, resetsAt: Math.floor((Date.now() + 86_400_000) / 1000), status: 'allowed' },
            five_hour: { utilization: 0.1, resetsAt: Math.floor((Date.now() + 3_600_000) / 1000), status: 'allowed' },
          },
        });
        await opts.onEvent({ type: 'native_session', nativeSessionId: 'cli-sid-1' });
        opts.onStreamEvent({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'THINKING_STEP' } });
        await opts.onEvent({ type: 'tool_start', toolCallId: 'tc-1', name: 'Write', args: { file_path: 'a.txt' } });
        await opts.onEvent({ type: 'tool_end', toolCallId: 'tc-1', name: 'Write', result: { content: 'wrote a.txt' }, isError: false });
        opts.onStreamEvent({ type: 'assistant_usage', usage: { input_tokens: 1200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300 } });
        await opts.onEvent({ type: 'output', delta: 'CLAUDE_REPLY' });
        return { text: 'CLAUDE_REPLY', sessionId: 'cli-sid-1', usage: { input_tokens: 2400, cache_read_input_tokens: 8000, output_tokens: 200 } };
      },
    });

    await session.agent.runPromptMessages([{ role: 'user', content: 'FIRST_TURN', timestamp: 100 }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sessionId, undefined);
    assert.equal(calls[0].worker.model, 'claude-opus-5-5');
    assert.equal(calls[0].worker.thinkingLevel, 'xhigh');
    assert.equal(filesChanged.length, 1);
    assert.ok(events.some(e => e.type === 'message_update' && e.assistantMessageEvent?.type === 'thinking_delta' && e.assistantMessageEvent.delta === 'THINKING_STEP'));
    assert.ok(events.some(e => e.type === 'tool_execution_start' && e.toolName === 'write' && e.args.path === 'a.txt'));
    assert.ok(events.some(e => e.type === 'tool_execution_end' && e.toolName === 'write' && Array.isArray(e.result.content)));
    const lastAssistant = session.agent.state.messages.at(-1);
    assert.equal(lastAssistant.role, 'assistant');
    assert.equal(lastAssistant.usage.totalTokens, 5500, 'uses last API call context tokens instead of turn cumulative total');
    assert.equal(session._isRetryableError(lastAssistant), false, 'Pi auto-retry must ignore CLI-produced messages');
    assert.match(statuses.at(-1), /Claude CLI 구독 · claude-opus-5-5 · 주간 55%/);
    assert.ok(entries.some(e => e.customType === CLAUDE_SESSION_ENTRY_TYPE && e.data?.sessionId === 'cli-sid-1'));

    // 두 번째 턴은 같은 Claude CLI 세션을 재개한다.
    await session.agent.runPromptMessages([{ role: 'user', content: 'SECOND_TURN', timestamp: 200 }]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].sessionId, 'cli-sid-1');
    await claudeMain.dispose();
  });
});

test('installClaudeMain blocks Fable xhigh paid API fallback when Fable weekly window is exhausted, while Opus 5.5 still runs', async () => {
  await withTempDir(async runtimeDir => {
    const nowMs = Date.now();
    recordClaudeRateLimit(runtimeDir, {
      status: 'rejected',
      rateLimitType: 'seven_day_overage_included',
      utilization: 1,
      resetsAt: Math.floor((nowMs + 86_400_000) / 1000),
      unifiedWindows: {
        seven_day: { utilization: 0.55, resetsAt: Math.floor((nowMs + 86_400_000) / 1000), status: 'allowed' },
        seven_day_overage_included: { utilization: 1, resetsAt: Math.floor((nowMs + 86_400_000) / 1000), status: 'rejected' },
      },
    }, { now: nowMs, reserveRatio: 0.05, model: 'claude-fable-5-2' });

    const { session, getNativeCalls } = createFakeSession({ modelId: 'claude-fable-5-2', thinkingLevel: 'xhigh' });
    let cliCalls = 0;
    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      reserveRatio: 0.05,
      now: () => nowMs,
      runImpl: async () => {
        cliCalls++;
        return { text: 'OPUS_OK', sessionId: 'sid-opus', usage: { input_tokens: 100, output_tokens: 50 } };
      },
    });

    // Fable xhigh는 소진 상태에서 유료 Anthropic API로 떨어지지 않고 차단 오류를 낸다.
    await session.agent.runPromptMessages([{ role: 'user', content: 'FABLE_TURN', timestamp: 100 }]);
    assert.equal(cliCalls, 0);
    assert.equal(getNativeCalls(), 0, 'Fable xhigh must NOT fall back to paid Anthropic API');
    assert.equal(session.agent.state.messages.at(-1).stopReason, 'error');
    assert.match(session.agent.state.messages.at(-1).errorMessage, /유료 Anthropic API 자동 폴백이 차단/);

    // 같은 세션에서 Opus 5.5로 바꾸면 45% 잔여로 정상 실행된다.
    session.agent.state.model = { id: 'claude-opus-5-5', provider: 'anthropic', api: 'anthropic-messages', contextWindow: 1_000_000 };
    await session.agent.runPromptMessages([{ role: 'user', content: 'OPUS_TURN', timestamp: 200 }]);
    assert.equal(cliCalls, 1);
    assert.equal(getNativeCalls(), 0);
    assert.equal(session.agent.state.messages.at(-1).stopReason, 'stop');
    await claudeMain.dispose();
  });
});

test('installClaudeMain hands off early Opus 5.5 failure to AGY 3p without duplicating user messages', async () => {
  await withTempDir(async runtimeDir => {
    const nowMs = Date.now();
    recordAgyUsage(runtimeDir, {
      groups: {
        '3p': {
          weekly: { remaining: 0.8, resetAt: nowMs + 86_400_000 },
          fiveHour: { remaining: 0.9, resetAt: nowMs + 3_600_000 },
        },
      },
    }, { now: nowMs, reserveRatio: 0.05 });

    const { session, getNativeCalls } = createFakeSession({ modelId: 'claude-opus-5-5', thinkingLevel: 'xhigh' });
    const agyPrompts = [];
    const agyMain = installAgyMain({
      session,
      runtimeDir,
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'agy.exe',
      reserveRatio: 0.05,
      now: () => nowMs,
      getTools: () => [],
      refreshUsage: () => null,
      agyMcpConfigFile: null,
      bridgeFactory: async () => ({
        mcpServerSpec: { name: 'ade', command: 'node', args: [] },
        setSoftTimeoutMs() {},
        pendingDetached: () => [],
        abortTurnCalls: async () => {},
        close: async () => {},
      }),
      clientFactory: ({ onUpdate }) => ({
        running: true,
        sessionId: 'agy-3p-sid',
        ensureSession: async () => 'agy-3p-sid',
        prompt: async ({ promptBlocks, model, thinkingLevel }) => {
          agyPrompts.push({ text: promptBlocks.map(b => b.text).join('\n'), model, thinkingLevel });
          onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_3P_ANSWER' } });
          return { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 50 } };
        },
        close() {},
      }),
    });

    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      reserveRatio: 0.05,
      now: () => nowMs,
      handoffToAgy: (turnMessages, opts) => agyMain.runHandoff(turnMessages, opts),
      runImpl: async () => { throw new Error('You have hit your limit · resets 5pm'); },
    });

    await session.agent.runPromptMessages([{ role: 'user', content: 'UNIQUE_OPUS_PROMPT', timestamp: 100 }]);
    assert.equal(getNativeCalls(), 0, 'must hand off to AGY 3p instead of paid Anthropic API');
    assert.equal(agyPrompts.length, 1);
    assert.equal(agyPrompts[0].model, 'claude-opus-5-5');
    assert.equal(agyPrompts[0].thinkingLevel, 'high', 'xhigh maps to high for AGY 3p');
    const userMsgs = session.agent.state.messages.filter(m => m.role === 'user');
    assert.equal(userMsgs.length, 1, 'user message must NOT be duplicated on handoff');
    assert.equal((agyPrompts[0].text.match(/UNIQUE_OPUS_PROMPT/g) || []).length, 1, 'prompt must NOT appear twice via priorMessages');
    await claudeMain.dispose();
    await agyMain.dispose();
  });
});

test('installClaudeMain sends Opus and Sonnet 5.6 to the Pi session, not AGY 3p, when Claude CLI fails early', async () => {
  for (const [modelId, thinkingLevel] of [['claude-opus-5-6', 'high'], ['claude-sonnet-5-6', 'medium']]) {
    await withTempDir(async runtimeDir => {
      const nowMs = Date.now();
      const healthy = { weekly: { remaining: 0.8, resetAt: nowMs + 86_400_000 }, fiveHour: { remaining: 0.9, resetAt: nowMs + 3_600_000 } };
      recordAgyUsage(runtimeDir, { groups: { '3p': healthy } }, { now: nowMs, reserveRatio: 0.05 });
      const { session, getNativeCalls } = createFakeSession({ modelId, thinkingLevel });
      const agyMain = installAgyMain({
        session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', reserveRatio: 0.05, now: () => nowMs,
        getTools: () => [], refreshUsage: () => null, agyMcpConfigFile: null,
        bridgeFactory: async () => { throw new Error('AGY must not start'); },
        clientFactory: () => { throw new Error('AGY must not start'); },
      });
      let handoffs = 0;
      const claudeMain = installClaudeMain({
        session, runtimeDir, workerId: 'w-main', project: { id: 'p-1', path: runtimeDir }, cwd: runtimeDir,
        enabled: true, exe: () => 'claude.exe', reserveRatio: 0.05, now: () => nowMs,
        handoffToAgy: (turnMessages, opts) => { handoffs++; return agyMain.runHandoff(turnMessages, opts); },
        runImpl: async () => { throw new Error('You have hit your limit · resets 5pm'); },
      });
      await session.agent.runPromptMessages([{ role: 'user', content: 'PROMPT_56', timestamp: 100 }]);
      assert.equal(handoffs, 1, modelId);
      assert.equal(getNativeCalls(), 1, `${modelId} continues on the Pi session (paid API allowed)`);
      await claudeMain.dispose();
      await agyMain.dispose();
    });
  }
});

test('installClaudeMain retries once with a fresh session when --resume fails before any output', async () => {
  await withTempDir(async runtimeDir => {
    const { session } = createFakeSession({ modelId: 'claude-opus-5-5', thinkingLevel: 'high' });
    session.sessionManager.appendCustomEntry(CLAUDE_SESSION_ENTRY_TYPE, {
      sessionId: 'stale-sid-999',
      piSessionId: 'pi-session-1',
      cwd: runtimeDir,
      promptHash: 'ignored',
    });
    const attempts = [];
    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      getSystemPrompt: () => 'SYS',
      runImpl: async opts => {
        attempts.push({ sessionId: opts.sessionId, message: opts.message });
        if (attempts.length === 1) throw new Error('No conversation found with session ID');
        await opts.onEvent({ type: 'output', delta: 'RECOVERED_FRESH' });
        return { text: 'RECOVERED_FRESH', sessionId: 'fresh-sid-2', usage: { input_tokens: 50, output_tokens: 20 } };
      },
    });
    // 첫 턴이 stale-sid-999를 잡을 수 있게 promptHash 일치 항목 추가
    session.sessionManager.appendCustomEntry(CLAUDE_SESSION_ENTRY_TYPE, {
      sessionId: 'stale-sid-999',
      piSessionId: 'pi-session-1',
      cwd: runtimeDir,
    });
    session.agent.state.messages.push({ role: 'user', content: 'OLD_Q', timestamp: 10 }, { role: 'assistant', content: [{ type: 'text', text: 'OLD_A' }], timestamp: 20 });

    await session.agent.runPromptMessages([{ role: 'user', content: 'NEW_Q', timestamp: 30 }]);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].sessionId, 'stale-sid-999');
    assert.equal(attempts[1].sessionId, undefined, 'second attempt starts a fresh Claude session');
    assert.match(attempts[1].message, /OLD_Q/);
    assert.match(attempts[1].message, /NEW_Q/);
    assert.equal(findResumableClaudeSession(session, { cwd: runtimeDir })?.sessionId, 'fresh-sid-2');
    await claudeMain.dispose();
  });
});

test('installClaudeMain supports immediate steering abort during thinking/terminal and serializes inline images to disk', async () => {
  await withTempDir(async runtimeDir => {
    const { session } = createFakeSession({ modelId: 'claude-opus-5-5', thinkingLevel: 'high' });
    const received = [];
    let aborted = false;
    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      runImpl: async opts => {
        received.push(opts.message);
        await opts.onEvent({ type: 'output', delta: 'PARTIAL_TEXT' });
        return await new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            aborted = true;
            reject(Object.assign(new Error('Claude request cancelled'), { name: 'AbortError' }));
          }, { once: true });
        });
      },
    });

    const imgBytes = Buffer.from('fake-png-bytes').toString('base64');
    const turn = session.agent.runPromptMessages([{
      role: 'user',
      content: [
        { type: 'text', text: 'LOOK_AT_IMAGE' },
        { type: 'image', data: imgBytes, mimeType: 'image/png' },
      ],
      timestamp: 100,
    }]);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(claudeMain.active, true);
    const res = claudeMain.requestSteer({ immediate: true });
    assert.equal(res.mode, 'immediate');
    await turn;
    assert.equal(aborted, true);
    assert.equal(session.agent.state.messages.at(-1).stopReason, 'aborted');
    assert.match(received[0], /Attached image saved at .+img-.+\.png/);
    assert.equal(normalizeClaudeToolName('mcp__ade__terminal'), 'terminal');
    assert.equal(normalizeClaudeToolName('Glob'), 'find');
    assert.deepEqual(normalizeClaudeToolResult({ content: 'plain' }), { content: [{ type: 'text', text: 'plain' }] });
    assert.match(claudeMainStatusText({ runtimeDir, model: 'claude-opus-5-5' }), /Claude CLI 구독 · claude-opus-5-5/);
    await claudeMain.dispose();
  });
});

test('materializeClaudePrompt handles string and array messages safely', async () => {
  await withTempDir(async dir => {
    const text = materializeClaudePrompt(
      [{ role: 'user', content: 'HELLO' }, { role: 'custom', content: [{ type: 'text', text: 'EXTRA' }] }],
      { preface: 'PRE', attachmentDir: dir },
    );
    assert.equal(text, 'PRE\n\nHELLO\n\nEXTRA');
  });
});

test('installClaudeMain ignores late events after turn close (C1) and emits queued steering during runContinuation (I1)', async () => {
  await withTempDir(async runtimeDir => {
    const { session, events } = createFakeSession({ modelId: 'claude-opus-5-5', thinkingLevel: 'high' });
    let activeRun = false;
    const origRunWithLifecycle = session.agent.runWithLifecycle.bind(session.agent);
    session.agent.runWithLifecycle = async fn => {
      activeRun = true;
      try { return await origRunWithLifecycle(fn); } finally { activeRun = false; }
    };
    const origProcessEvents = session.agent.processEvents.bind(session.agent);
    session.agent.processEvents = async ev => {
      if (!activeRun) throw new Error('Agent listener invoked outside active run');
      return await origProcessEvents(ev);
    };

    let leakedOnEvent = null;
    let leakedOnStream = null;
    const requests = [];
    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      onRequest: e => requests.push(e),
      runImpl: async opts => {
        leakedOnEvent = opts.onEvent;
        leakedOnStream = opts.onStreamEvent;
        opts.onEvent({ type: 'request', requestId: 'req-1' });
        await opts.onEvent({ type: 'tool_start', toolCallId: 'tc-late', name: 'terminal', args: { command: 'echo 1' } });
        await opts.onEvent({ type: 'output', delta: 'OK' });
        return { text: 'OK', sessionId: 'sid-live', usage: { input_tokens: 10, output_tokens: 5 } };
      },
    });

    await session.agent.runPromptMessages([{ role: 'user', content: 'TURN1', timestamp: 1 }]);
    assert.equal(requests.length, 1);
    // 턴 종료 후 늦게 도착하는 이벤트가 예외/미처리 거부를 일으키지 않아야 한다.
    leakedOnEvent({ type: 'tool_update', toolCallId: 'tc-late', name: 'terminal', result: { content: 'late chunk' } });
    leakedOnEvent({ type: 'output', delta: 'LATE_DELTA' });
    leakedOnStream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'LATE_THINK' } });
    await new Promise(r => setTimeout(r, 15));

    // 이어가기(runContinuation) 중 들어온 steering 메시지는 중복 없이 정확히 1회 방출되어야 한다.
    session.agent.state.messages.push({ role: 'custom', content: 'CONTINUATION_CUSTOM', timestamp: 2 });
    session.setSteering([{ role: 'user', content: 'STEER_DURING_CONT', timestamp: 3 }]);
    const beforeLen = events.length;
    await session.agent.runContinuation();
    const emitted = events.slice(beforeLen).filter(e => e.type === 'message_end').map(e => e.message);
    assert.equal(emitted.filter(m => m.content === 'CONTINUATION_CUSTOM').length, 0, 'existing continuation message must not be re-emitted');
    assert.equal(emitted.filter(m => m.content === 'STEER_DURING_CONT').length, 1, 'initial steering message must be emitted');
    await claudeMain.dispose();
  });
});

test('installClaudeMain suppresses pre-turn auto-compaction while Fable xhigh/max is blocked and excludes blocked prompts from recovery context', async () => {
  await withTempDir(async runtimeDir => {
    const nowMs = Date.now();
    recordClaudeRateLimit(runtimeDir, {
      status: 'rejected',
      rateLimitType: 'seven_day_overage_included',
      utilization: 1,
      resetsAt: Math.floor((nowMs + 86_400_000) / 1000),
      unifiedWindows: {
        seven_day: { utilization: 0.40, resetsAt: Math.floor((nowMs + 86_400_000) / 1000), status: 'allowed' },
        seven_day_overage_included: { utilization: 1, resetsAt: Math.floor((nowMs + 86_400_000) / 1000), status: 'rejected' },
      },
    }, { now: nowMs, reserveRatio: 0.05, model: 'claude-fable-5-2' });

    const { session, getNativeCalls } = createFakeSession({ modelId: 'claude-fable-5-2', thinkingLevel: 'xhigh' });
    session.agent.state.model.contextWindow = 1000;
    let autoCompactionCalls = 0;
    let originalCheckCalls = 0;
    session.settingsManager = { getCompactionSettings: () => ({ enabled: true, reserveTokens: 900, keepRecentTokens: 100 }) };
    session.sessionManager.buildSessionProjection = () => ({ messages: session.agent.state.messages });
    session._runAutoCompaction = async () => { autoCompactionCalls++; return true; };
    session._checkCompaction = async () => { originalCheckCalls++; return true; };
    session._isRetryableError = () => true;

    const sentMessages = [];
    const claudeMain = installClaudeMain({
      session,
      runtimeDir,
      workerId: 'w-main',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => 'claude.exe',
      reserveRatio: 0.05,
      now: () => nowMs,
      runImpl: async opts => {
        sentMessages.push(opts.message);
        return { text: 'OPUS_RECOVERED', sessionId: 'sid-opus', usage: { input_tokens: 80, output_tokens: 20 } };
      },
    });

    // 1) 문맥이 압축 임계치를 넘긴 상태에서도 Fable xhigh 차단 중에는 사전 자동 압축(_runAutoCompaction)이 실행되지 않아야 한다.
    const hugeMsg = { role: 'user', content: 'x'.repeat(2000), timestamp: 1 };
    session.agent.state.messages.push(hugeMsg);
    assert.equal(await session._checkCompaction(hugeMsg, false), false, 'pre-turn compaction must be suppressed while Fable is blocked');
    assert.equal(autoCompactionCalls, 0);
    assert.equal(originalCheckCalls, 0);

    // 2) Fable xhigh 차단 턴 실행: 유료 API·CLI 모두 0회, 차단 assistant 메시지도 사전·사후 압축 및 재시도 억제.
    await session.agent.runPromptMessages([{ role: 'user', content: 'FABLE_BLOCKED_PROMPT', timestamp: 2 }]);
    assert.equal(sentMessages.length, 0);
    assert.equal(getNativeCalls(), 0);
    const blockedAssistant = session.agent.state.messages.at(-1);
    assert.equal(blockedAssistant.stopReason, 'error');
    assert.equal(session._isRetryableError(blockedAssistant), false);
    assert.equal(await session._checkCompaction(blockedAssistant, true), false);
    assert.equal(await session._checkCompaction(blockedAssistant, false), false);
    assert.equal(autoCompactionCalls, 0);

    // 3) 복구 턴: Opus 5.5로 전환해 실행하면 정상 완료되며 차단됐던 FABLE_BLOCKED_PROMPT는 이전 문맥 머리말에 섞이지 않는다.
    session.agent.state.model = { id: 'claude-opus-5-5', provider: 'anthropic', api: 'anthropic-messages', contextWindow: 1_000_000 };
    await session.agent.runPromptMessages([{ role: 'user', content: 'RECOVERY_OPUS_TURN', timestamp: 3 }]);
    assert.equal(sentMessages.length, 1);
    assert.equal(getNativeCalls(), 0);
    assert.match(sentMessages[0], /RECOVERY_OPUS_TURN/);
    assert.doesNotMatch(sentMessages[0], /FABLE_BLOCKED_PROMPT/, 'blocked prompt must not leak into recovery context');
    assert.equal(session.agent.state.messages.at(-1).stopReason, 'stop');
    await claudeMain.dispose();

    // 4) 실행 파일 없음(missing)으로 Fable max가 차단될 때도 사전 자동 압축을 억제한다.
    const missing = createFakeSession({ modelId: 'claude-fable-5-2', thinkingLevel: 'max' });
    missing.session.agent.state.model.contextWindow = 1000;
    let missingAutoCompact = 0;
    missing.session.settingsManager = { getCompactionSettings: () => ({ enabled: true, reserveTokens: 900, keepRecentTokens: 100 }) };
    missing.session.sessionManager.buildSessionProjection = () => ({ messages: missing.session.agent.state.messages });
    missing.session._runAutoCompaction = async () => { missingAutoCompact++; return true; };
    missing.session._checkCompaction = async () => { missingAutoCompact++; return true; };
    const missingMain = installClaudeMain({
      session: missing.session,
      runtimeDir,
      workerId: 'w-main-2',
      project: { id: 'p-1', path: runtimeDir },
      cwd: runtimeDir,
      enabled: true,
      exe: () => null,
    });
    const mMsg = { role: 'user', content: 'y'.repeat(2000), timestamp: 10 };
    missing.session.agent.state.messages.push(mMsg);
    assert.equal(await missing.session._checkCompaction(mMsg, false), false);
    assert.equal(missingAutoCompact, 0);
    await missingMain.dispose();
  });
});
