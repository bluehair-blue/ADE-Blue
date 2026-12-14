import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
} from '@earendil-works/pi-coding-agent';
import { InMemoryCredentialStore, createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import {
  attachTurnController,
  getTurnController,
  installSteerCommand,
  isBuiltinSlashCommand,
  sanitizeInlinePreview,
  withTurnControl,
} from '../src/pi-steering.mjs';

function makeRealSession({ streamSimple, customTools = [], extraExtension } = {}) {
  return (async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-pi-steer-'));
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    modelRuntime.hasConfiguredAuth = () => true;
    modelRuntime.getAuth = async () => ({ auth: { apiKey: 'mock' } });
    modelRuntime.checkAuth = async () => true;
    modelRuntime.streamSimple = streamSimple;
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: 'streaming',
      defaultTools: [],
    });
    let piExt;
    const services = await createAgentSessionServices({
      cwd,
      agentDir: path.join(cwd, '.pi'),
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        noContextFiles: true,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        systemPrompt: 'test',
        appendSystemPromptOverride: () => [],
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        extensionFactories: [pi => {
          piExt = pi;
          extraExtension?.(pi);
        }],
      },
    });
    const sessionManager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: modelRuntime.getModel('openai-codex', 'gpt-6-astra'),
      thinkingLevel: 'medium',
      tools: customTools.map(t => t.name),
      customTools,
    });
    return {
      session,
      piExt,
      cwd,
      cleanup: () => fs.rmSync(cwd, { recursive: true, force: true }),
    };
  })();
}

function makeFakeInteractiveMode(session) {
  class FakeBase {
    constructor(s) {
      this._session = s;
      this.defaultEditor = { onSubmit: null, addToHistory() {}, setText() {}, getText: () => '', getExpandedText: () => '' };
      this.editor = this.defaultEditor;
      this.pendingMessagesContainer = { children: [], clear() { this.children = []; }, addChild(c) { this.children.push(c); } };
      this.pendingBashComponents = [];
      this.ui = { renderCount: 0, requestRender() { this.renderCount++; } };
      this.compactionQueued = [];
      this.builtinCalls = [];
      this.statusShown = [];
      this.submittedIdle = [];
    }
    get session() { return this._session; }
    set session(v) { this._session = v; }
    showStatus(msg) { this.statusShown.push(msg); }
    isExtensionCommand(text) { return text.startsWith('/steer') || text.startsWith('/noop'); }
    getAppKeyDisplay(action) { return action === 'app.message.followUp' ? 'ctrl+q' : 'alt+q'; }
    getAllQueuedMessages() {
      return {
        steering: [
          ...this.session.getSteeringMessages(),
          ...this.compactionQueued.filter(m => m.mode === 'steer').map(m => m.text),
        ],
        followUp: [
          ...this.session.getFollowUpMessages(),
          ...this.compactionQueued.filter(m => m.mode === 'followUp').map(m => m.text),
        ],
      };
    }
    queueCompactionMessage(text, mode) {
      this.compactionQueued.push({ text, mode });
      this.editor.setText('');
      this.updatePendingMessagesDisplay();
    }
    setupEditorSubmitHandler() {
      this.defaultEditor.onSubmit = async text => {
        text = text.trim();
        if (!text) return;
        if (text === '/debug' || text.startsWith('!')) {
          this.builtinCalls.push(text);
          this.editor.setText('');
          return;
        }
        if (this.session.isCompacting) {
          if (this.isExtensionCommand(text)) {
            this.editor.setText('');
            await this.session.prompt(text);
          } else {
            this.queueCompactionMessage(text, 'steer');
          }
          return;
        }
        if (this.session.isStreaming) {
          this.editor.setText('');
          await this.session.prompt(text, { streamingBehavior: 'steer' });
          this.updatePendingMessagesDisplay();
          this.ui.requestRender();
          return;
        }
        this.submittedIdle.push(text);
      };
    }
    async handleEvent() {}
    updatePendingMessagesDisplay() {}
  }
  const TurnControlled = withTurnControl(FakeBase);
  const mode = new TurnControlled(session);
  mode.setupEditorSubmitHandler();
  return mode;
}

test('execution phase tracker distinguishes inference, response, terminal, delegation, other tools, and sanitizes previews', () => {
  const listeners = new Set();
  const workingMessages = [];
  let steering = [];
  const fakeSession = {
    isStreaming: true,
    isCompacting: false,
    isRetrying: false,
    getSteeringMessages: () => steering,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const emit = e => { for (const fn of listeners) fn(e); };
  const ui = { setWorkingMessage: msg => workingMessages.push(msg) };
  const ctrl = attachTurnController(fakeSession, {
    getUi: () => ui,
    getKeyDisplay: action => (action === 'app.message.followUp' ? 'ctrl+q' : 'alt+q'),
  });

  ctrl.onTurnStart(ui);
  assert.match(workingMessages.at(-1), /에이전트 추론 중.*Enter 대기열.*ctrl\+q 즉시 조정/);

  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '안녕' } });
  assert.match(workingMessages.at(-1), /에이전트 응답 중.*ctrl\+q 즉시 조정/);

  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'terminal', args: { command: 'npm\ttest\r\n--watch --very-long-command-name' } });
  assert.equal(ctrl.phase, 'terminal');
  assert.equal(ctrl.hasActiveTools, true);
  assert.match(workingMessages.at(-1), /터미널 실행 중 \(npm test --watch --ve…\).*ctrl\+q 즉시 중단·조정/);
  assert.ok(!/[\r\n\t]/.test(workingMessages.at(-1)));

  emit({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'terminal' });
  assert.equal(ctrl.phase, 'inferring');
  assert.equal(ctrl.hasActiveTools, false);
  assert.match(workingMessages.at(-1), /에이전트 추론 중.*ctrl\+q 즉시 조정/);

  // 초기 이름 없는 tool로 시작했다가 후속 메타데이터로 run_command 승격
  emit({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'tool', args: {} });
  assert.equal(ctrl.phase, 'tool');
  ctrl.updateToolMetadata({ toolCallId: 't2', toolName: 'run_command', args: { CommandLine: 'git status' } });
  assert.equal(ctrl.phase, 'terminal');
  assert.match(workingMessages.at(-1), /터미널 실행 중 \(git status\)/);
  emit({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'run_command' });

  // 위임 도구 및 detached 대기 구분
  emit({ type: 'tool_execution_start', toolCallId: 't3', toolName: 'delegate_tasks', args: {} });
  assert.equal(ctrl.phase, 'delegation');
  assert.match(workingMessages.at(-1), /위임·협의 대기 중.*ctrl\+q 완료 직후 조정/);
  emit({ type: 'tool_execution_end', toolCallId: 't3', toolName: 'delegate_tasks' });

  ctrl.setDetachedWaiting(true);
  assert.equal(ctrl.phase, 'delegation');
  assert.equal(ctrl.hasActiveTools, true);
  ctrl.setDetachedWaiting(false);
  assert.equal(ctrl.hasActiveTools, false);

  fakeSession.isStreaming = false;
  emit({ type: 'agent_settled', aborted: false });
  assert.equal(workingMessages.at(-1), undefined);
  assert.equal(sanitizeInlinePreview('\x1b[31mhi\x1b[0m\nworld', 10), 'hi world');
  assert.equal(isBuiltinSlashCommand('/new'), true);
  assert.equal(isBuiltinSlashCommand('/model gemini'), true);
  assert.equal(isBuiltinSlashCommand('/steer now'), false);
  ctrl.dispose();
});

test('Enter queues follow-up while Ctrl+Q and /steer interrupt inference immediately without cancelling the overall run', async t => {
  const seenPrompts = [];
  let releaseFirstStream;
  let callIndex = 0;

  const streamSimple = (model, context, options) => {
    const idx = ++callIndex;
    const users = context.messages
      .filter(m => m.role === 'user')
      .map(m => (typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('')));
    seenPrompts.push({ idx, users });
    const stream = createAssistantMessageEventStream();
    if (idx === 1) {
      // 첫 번째 추론을 붙잡아 두고 abort signal이 오면 aborted 메시지로 종료
      queueMicrotask(() => {
        const partial = {
          role: 'assistant', content: [{ type: 'text', text: '' }],
          api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop', timestamp: Date.now(),
        };
        stream.push({ type: 'start', partial });
        const finishAborted = () => {
          const abortedMsg = { ...partial, stopReason: 'aborted', errorMessage: 'Operation aborted' };
          stream.push({ type: 'error', reason: 'aborted', error: abortedMsg });
          stream.end(abortedMsg);
        };
        if (options.signal?.aborted) finishAborted();
        else options.signal?.addEventListener('abort', finishAborted, { once: true });
        releaseFirstStream?.();
      });
    } else {
      queueMicrotask(() => {
        const message = {
          role: 'assistant', content: [{ type: 'text', text: `REPLY_${idx}` }],
          api: model.api, provider: model.provider, model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop', timestamp: Date.now(),
        };
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end(message);
      });
    }
    return stream;
  };

  let controller;
  let noopRuns = 0;
  const { session, cleanup } = await makeRealSession({
    streamSimple,
    extraExtension: pi => {
      installSteerCommand(pi, { getController: () => controller, getSession: () => session });
      pi.registerCommand('noop', { description: 'noop', handler: async () => { noopRuns++; } });
    },
  });
  t.after(cleanup);

  const ui = { notify() {}, setStatus() {}, setWorkingMessage() {} };
  controller = attachTurnController(session, { getUi: () => ui });
  t.after(() => controller.dispose());
  await session.bindExtensions({ uiContext: ui });

  const settledEvents = [];
  session.subscribe(e => { if (e.type === 'agent_settled') settledEvents.push(e); });

  const mode = makeFakeInteractiveMode(session);
  const firstStarted = new Promise(resolve => { releaseFirstStream = resolve; });
  const runPromise = session.prompt('FIRST_TASK');
  await firstStarted;
  await new Promise(r => setImmediate(r));

  // 1) 실행 중 내장 명령(/debug)과 !cmd는 Enter에서 기존대로 처리되고 큐잉되지 않는다.
  await mode.defaultEditor.onSubmit('/debug');
  await mode.defaultEditor.onSubmit('!echo hi');
  assert.deepEqual(mode.builtinCalls, ['/debug', '!echo hi']);

  // 2) 실행 중 일반 입력 + Enter → followUp(지시 대기열)으로 편입, 첫 추론을 끊지 않는다.
  await mode.defaultEditor.onSubmit('QUEUED_AFTER_ALL');
  assert.deepEqual(session.getFollowUpMessages(), ['QUEUED_AFTER_ALL']);
  assert.deepEqual(session.getSteeringMessages(), []);
  assert.equal(callIndex, 1, 'Enter must not abort active inference');

  // 3) Ctrl+Q에 확장 명령(/noop)을 치면 턴을 중단하지 않고 확장 명령만 실행한다.
  mode.editor.getExpandedText = () => '/noop';
  await mode.handleFollowUp();
  assert.equal(noopRuns, 1);
  assert.equal(callIndex, 1, 'extension command on Ctrl+Q must not abort inference');

  // 4) 대기열 표시 영역에 한글 라벨 구분이 들어간다.
  mode.updatePendingMessagesDisplay();
  const renderedFollowUp = mode.pendingMessagesContainer.children.map(c => c.render?.(160)?.join('\n') || '').join('\n');
  assert.match(renderedFollowUp, /지시 대기열/);

  // 5) 실행 중 Ctrl+Q(즉시 방향 조정) → 추론을 즉시 중단하고 스티어링 지시를 먼저 실행한 뒤, followUp을 이어서 실행한다.
  mode.editor.getExpandedText = () => 'IMMEDIATE_STEER';
  await mode.handleFollowUp();
  await runPromise;

  // 전체 실행은 aborted:false로 단 한 번만 정착해야 한다(ADE 모니터에 중간 cancelled 금지).
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0].aborted, false);
  // 호출 순서: 1차 FIRST_TASK(중단) → 2차 IMMEDIATE_STEER → 3차 QUEUED_AFTER_ALL
  assert.equal(seenPrompts.length, 3);
  assert.equal(seenPrompts[1].users.at(-1), 'IMMEDIATE_STEER');
  assert.equal(seenPrompts[2].users.at(-1), 'QUEUED_AFTER_ALL');
});

test('steering during terminal tool execution interrupts the terminal immediately and runs the steered prompt cleanly while preserving follow-ups', async t => {
  const seenPrompts = [];
  let terminalStarted;
  let terminalAborted = false;
  let callIndex = 0;

  const terminalTool = {
    name: 'terminal',
    label: 'terminal',
    description: 'run command',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    execute: async (_id, _args, signal) => new Promise(resolve => {
      const finishCancelled = () => {
        terminalAborted = true;
        resolve({ content: [{ type: 'text', text: 'TERMINAL_CANCELLED' }], details: { cancelled: true, isError: true } });
      };
      if (signal?.aborted) { finishCancelled(); return; }
      signal?.addEventListener('abort', finishCancelled, { once: true });
      terminalStarted?.();
    }),
  };

  const streamSimple = (model, context) => {
    const idx = ++callIndex;
    const users = context.messages
      .filter(m => m.role === 'user')
      .map(m => (typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('')));
    seenPrompts.push({ idx, users });
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const content = idx === 1
        ? [{ type: 'toolCall', id: 'tc-term-1', name: 'terminal', arguments: { command: 'npm test' } }]
        : [{ type: 'text', text: `FINAL_${idx}` }];
      const message = {
        role: 'assistant', content,
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: idx === 1 ? 'toolUse' : 'stop', timestamp: Date.now(),
      };
      stream.push({ type: 'done', reason: idx === 1 ? 'toolUse' : 'stop', message });
      stream.end(message);
    });
    return stream;
  };

  let controller;
  const { session, cleanup } = await makeRealSession({
    streamSimple,
    customTools: [terminalTool],
    extraExtension: pi => {
      installSteerCommand(pi, { getController: () => controller, getSession: () => session });
    },
  });
  t.after(cleanup);

  const settledEvents = [];
  session.subscribe(e => { if (e.type === 'agent_settled') settledEvents.push(e); });

  const ui = { notify() {}, setStatus() {}, setWorkingMessage() {} };
  controller = attachTurnController(session, { getUi: () => ui });
  t.after(() => controller.dispose());
  await session.bindExtensions({ uiContext: ui });

  const termReady = new Promise(resolve => { terminalStarted = resolve; });
  const runPromise = session.prompt('RUN_TESTS');
  await termReady;

  assert.equal(controller.phase, 'terminal');
  assert.equal(controller.hasActiveTools, true);

  // 대기열(followUp)을 먼저 하나 넣어 둔 뒤, 터미널 실행 중 즉시 방향 조정을 보낸다.
  await session.prompt('FOLLOW_UP_LATER', { streamingBehavior: 'followUp' });
  const res = await controller.requestImmediateSteer('STOP_CMD_AND_FIX_ONLY');
  assert.equal(res.action, 'steered_now');

  await runPromise;

  assert.equal(terminalAborted, true, 'steering during terminal execution must immediately abort the running terminal');
  assert.equal(settledEvents.length, 1);
  assert.equal(settledEvents[0].aborted, false);
  // 1차(RUN_TESTS → terminal 중단) → 2차(STOP_CMD_AND_FIX_ONLY) → 3차(FOLLOW_UP_LATER), 헛된 aborted LLM 호출 없음
  assert.equal(seenPrompts.length, 3);
  assert.equal(seenPrompts[1].users.at(-1), 'STOP_CMD_AND_FIX_ONLY');
  assert.equal(seenPrompts[2].users.at(-1), 'FOLLOW_UP_LATER');
});

test('steering during non-terminal delegation tool keeps the tool running and injects right after completion', async t => {
  const seenPrompts = [];
  let delegateStarted;
  let finishDelegate;
  let delegateAborted = false;
  let callIndex = 0;

  const delegateTool = {
    name: 'delegate_tasks',
    label: 'delegate_tasks',
    description: 'delegate work',
    parameters: { type: 'object', properties: { purpose: { type: 'string' } }, required: ['purpose'] },
    execute: async (_id, _args, signal) => new Promise(resolve => {
      signal?.addEventListener('abort', () => { delegateAborted = true; }, { once: true });
      delegateStarted?.();
      finishDelegate = () => resolve({ content: [{ type: 'text', text: 'DELEGATE_DONE_OK' }], details: {} });
    }),
  };

  const streamSimple = (model, context) => {
    const idx = ++callIndex;
    const users = context.messages
      .filter(m => m.role === 'user')
      .map(m => (typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('')));
    seenPrompts.push({ idx, users });
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      const content = idx === 1
        ? [{ type: 'toolCall', id: 'tc-del-1', name: 'delegate_tasks', arguments: { purpose: 'review' } }]
        : [{ type: 'text', text: `FINAL_${idx}` }];
      const message = {
        role: 'assistant', content,
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: idx === 1 ? 'toolUse' : 'stop', timestamp: Date.now(),
      };
      stream.push({ type: 'done', reason: idx === 1 ? 'toolUse' : 'stop', message });
      stream.end(message);
    });
    return stream;
  };

  let controller;
  const { session, cleanup } = await makeRealSession({
    streamSimple,
    customTools: [delegateTool],
    extraExtension: pi => {
      installSteerCommand(pi, { getController: () => controller, getSession: () => session });
    },
  });
  t.after(cleanup);

  const workingMsgs = [];
  const ui = { notify() {}, setStatus() {}, setWorkingMessage: m => workingMsgs.push(m) };
  controller = attachTurnController(session, { getUi: () => ui });
  t.after(() => controller.dispose());
  await session.bindExtensions({ uiContext: ui });

  const ready = new Promise(resolve => { delegateStarted = resolve; });
  const runPromise = session.prompt('RUN_DELEGATE');
  await ready;

  assert.equal(controller.phase, 'delegation');
  const res = await controller.requestImmediateSteer('ADJUST_AFTER_DELEGATE');
  assert.equal(res.action, 'steered_after_tool');
  assert.equal(delegateAborted, false, 'delegation tool must NOT be killed by steering');
  assert.match(workingMsgs.at(-1), /완료 직후 즉시 방향 조정 예정/);

  finishDelegate();
  await runPromise;

  assert.equal(delegateAborted, false);
  assert.equal(seenPrompts.length, 2);
  assert.equal(seenPrompts[1].users.at(-1), 'ADJUST_AFTER_DELEGATE');
});

test('compaction queueing routes Enter to followUp and Ctrl+Q or /steer to steer without throwing, and WeakMap follows session replacement', async () => {
  const createFakeSession = () => {
    const listeners = new Set();
    let compacting = true;
    return {
      isStreaming: false,
      get isCompacting() { return compacting; },
      set isCompacting(v) { compacting = v; },
      getSteeringMessages: () => [],
      getFollowUpMessages: () => [],
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async prompt(text) {
        if (text === '/steer urgent') {
          await steerHandler('urgent', { ui: { notify() {} } });
          return;
        }
        throw Error('Cannot submit a prompt while compaction is in progress');
      },
    };
  };

  let steerHandler;
  const s1 = createFakeSession();
  const s2 = createFakeSession();
  const c1 = attachTurnController(s1);
  const c2 = attachTurnController(s2);
  installSteerCommand({
    registerCommand(name, def) { if (name === 'steer') steerHandler = def.handler; },
  }, { getController: () => getTurnController(mode.session), getSession: () => mode.session });

  const mode = makeFakeInteractiveMode(s1);
  // 압축 중 Enter → followUp
  await mode.defaultEditor.onSubmit('AFTER_COMPACT_QUEUE');
  assert.deepEqual(mode.compactionQueued.at(-1), { text: 'AFTER_COMPACT_QUEUE', mode: 'followUp' });

  // 압축 중 Ctrl+Q → steer
  mode.editor.getExpandedText = () => 'AFTER_COMPACT_STEER';
  await mode.handleFollowUp();
  assert.deepEqual(mode.compactionQueued.at(-1), { text: 'AFTER_COMPACT_STEER', mode: 'steer' });

  // 압축 중 /steer → steer (예외 없음)
  await mode.defaultEditor.onSubmit('/steer urgent');
  assert.deepEqual(mode.compactionQueued.at(-1), { text: 'urgent', mode: 'steer' });

  // 세션 교체(facade.replace / /new / /resume) 후에도 WeakMap이 새 세션을 조회한다.
  mode.session = s2;
  assert.equal(getTurnController(mode.session), c2);
  await mode.defaultEditor.onSubmit('ON_SECOND_SESSION');
  assert.deepEqual(mode.compactionQueued.at(-1), { text: 'ON_SECOND_SESSION', mode: 'followUp' });

  c1.dispose();
  c2.dispose();
});
