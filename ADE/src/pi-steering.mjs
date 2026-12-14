import { keyText } from '@earendil-works/pi-coding-agent';
import { Spacer, TruncatedText } from '@earendil-works/pi-tui';
import { stripTerminalControl } from './pi-resume-preview.mjs';

const TERMINAL_TOOL_RE = /^(?:terminal|run_command|bash)$/i;
const DELEGATION_TOOL_RE = /^(?:delegate_tasks|consult_models|wait_for_ade_task)$/i;
const BUILTIN_EXACT = new Set([
  '/settings', '/scoped-models', '/share', '/copy', '/session', '/changelog',
  '/hotkeys', '/fork', '/clone', '/tree', '/trust', '/logout', '/new',
  '/reload', '/debug', '/resume', '/quit', '/arminsayshi', '/radius', '/dementedelves',
]);
const BUILTIN_WITH_ARGS = ['/model', '/thinking', '/export', '/import', '/bug', '/name', '/login', '/compact'];

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  accent: '\x1b[36m',
  warn: '\x1b[33m',
};
const paint = (code, text) => code + String(text ?? '') + ANSI.reset;

const sessionControllers = new WeakMap();

export function getTurnController(session) {
  return session ? sessionControllers.get(session) : undefined;
}

export function isTerminalToolName(name, kind) {
  return kind === 'execute' || TERMINAL_TOOL_RE.test(String(name || ''));
}

export function isDelegationToolName(name) {
  return DELEGATION_TOOL_RE.test(String(name || ''));
}

export function isBuiltinSlashCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return false;
  if (BUILTIN_EXACT.has(trimmed)) return true;
  return BUILTIN_WITH_ARGS.some(cmd => trimmed === cmd || trimmed.startsWith(cmd + ' '));
}

export function sanitizeInlinePreview(text, maxChars = 22) {
  const clean = stripTerminalControl(String(text || '')).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…';
}

function commandOfArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'CommandLine', 'cmd']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key];
  }
  return '';
}

function safeKeyDisplay(getKeyDisplay, action, fallback) {
  try {
    const label = getKeyDisplay?.(action);
    if (typeof label === 'string' && label.trim()) return label.trim();
  } catch {}
  try {
    const label = keyText(action);
    if (typeof label === 'string' && label.trim()) return label.trim();
  } catch {}
  return fallback;
}

/**
 * 실행 단계(추론·응답·터미널 실행·위임 대기·기타 도구)를 추적해 Working 문구를 구분하고,
 * Enter(지시 대기열)와 Ctrl+Q·/steer(즉시 방향 조정)의 실행 경계를 제어한다.
 */
export function attachTurnController(session, {
  getAgyMain = () => undefined,
  getUi = () => undefined,
  getKeyDisplay,
  onStateChange = () => {},
} = {}) {
  if (!session) throw Error('session is required');
  const activeTools = new Map();
  let ui = getUi();
  let phase = 'idle';
  let turnToken = 0;
  let pendingToolCallStream = false;
  let detachedWaiting = false;
  let steerPendingAfterTools = false;
  let enterSubmitDepth = 0;
  let compactionQueuer = null;
  let disposed = false;

  const steeringCount = () => {
    try {
      if (typeof session.getSteeringMessages === 'function') return session.getSteeringMessages().length;
    } catch {}
    return session.agent?.steeringQueue?.hasItems?.() ? 1 : 0;
  };

  const hasDetached = () => detachedWaiting || Boolean(getAgyMain()?.hasPendingDetached?.());

  const activeSummary = () => {
    const tools = [...activeTools.values()];
    const terminal = tools.find(item => isTerminalToolName(item.name, item.kind));
    if (terminal) {
      return {
        kind: 'terminal',
        toolCount: tools.length,
        preview: sanitizeInlinePreview(terminal.command, 22),
      };
    }
    const delegation = tools.find(item => isDelegationToolName(item.name));
    if (delegation || hasDetached()) {
      return {
        kind: 'delegation',
        toolCount: tools.length,
        preview: '',
      };
    }
    if (tools.length > 0) {
      return {
        kind: 'tool',
        toolCount: tools.length,
        preview: sanitizeInlinePreview(tools[0].name, 20),
      };
    }
    return {
      kind: phase === 'responding' ? 'responding' : 'inferring',
      toolCount: 0,
      preview: '',
    };
  };

  const hasActiveTools = () => activeTools.size > 0 || hasDetached();

  const hasOnlyInterruptibleTools = () => {
    for (const tool of activeTools.values()) {
      if (!isTerminalToolName(tool.name, tool.kind)) return false;
    }
    return true;
  };

  const hasNonTerminalTools = () => !hasOnlyInterruptibleTools() || hasDetached();

  const formatWorkingMessage = () => {
    const steerKey = safeKeyDisplay(getKeyDisplay, 'app.message.followUp', 'ctrl+q');
    const summary = activeSummary();
    const pendingSteer = steerPendingAfterTools && steeringCount() > 0;
    if (summary.kind === 'terminal') {
      const head = summary.preview ? `터미널 실행 중 (${summary.preview})` : '터미널 실행 중';
      return `${head} · Enter 대기열 · ${steerKey} 즉시 중단·조정`;
    }
    if (summary.kind === 'delegation') {
      return pendingSteer
        ? '위임·협의 대기 중 · 완료 직후 즉시 방향 조정 예정'
        : `위임·협의 대기 중 · Enter 대기열 · ${steerKey} 완료 직후 조정`;
    }
    if (summary.kind === 'tool') {
      const head = summary.preview ? `도구 실행 중 (${summary.preview})` : '도구 실행 중';
      return pendingSteer
        ? `${head} · 완료 직후 즉시 방향 조정 예정`
        : `${head} · Enter 대기열 · ${steerKey} 완료 직후 조정`;
    }
    const head = summary.kind === 'responding' ? '에이전트 응답 중' : '에이전트 추론 중';
    return `${head} · Enter 대기열 · ${steerKey} 즉시 조정`;
  };

  const applyWorkingMessage = () => {
    const targetUi = ui || getUi();
    if (!targetUi?.setWorkingMessage) return;
    if (!session.isStreaming && phase === 'idle') {
      targetUi.setWorkingMessage(undefined);
      return;
    }
    targetUi.setWorkingMessage(formatWorkingMessage());
  };

  const notifyChange = () => {
    applyWorkingMessage();
    try { onStateChange(); } catch {}
  };

  const resetRunState = () => {
    activeTools.clear();
    phase = 'idle';
    pendingToolCallStream = false;
    detachedWaiting = false;
    steerPendingAfterTools = false;
    const targetUi = ui || getUi();
    targetUi?.setWorkingMessage?.(undefined);
    try { onStateChange(); } catch {}
  };

  // Enter로 제출한 일반 입력만 followUp(지시 대기열)으로 바꾼다.
  // InteractiveMode.setupEditorSubmitHandler는 내장 명령·!cmd를 모두 거른 뒤
  // 동기적으로 session.prompt(text, { streamingBehavior: 'steer' })를 호출한다.
  const originalPrompt = typeof session.prompt === 'function' ? session.prompt.bind(session) : null;
  if (originalPrompt) {
    session.prompt = function wrappedPrompt(text, options) {
      if (enterSubmitDepth > 0 && options?.streamingBehavior === 'steer' && !options?.explicitSteer) {
        return originalPrompt(text, { ...options, streamingBehavior: 'followUp' });
      }
      return originalPrompt(text, options);
    };
  }

  // 네이티브 Pi에서 터미널 실행 중 agent.abort()로 중단할 때, 이미 aborted된 실행 루프가
  // steering/followUp 큐를 먼저 소비하거나 헛된 LLM 호출을 시작하지 않도록 막아 agent.continue()로 안전하게 넘긴다.
  const agent = session.agent;
  const originalSteerDrain = typeof agent?.steeringQueue?.drain === 'function'
    ? agent.steeringQueue.drain.bind(agent.steeringQueue)
    : null;
  const originalFollowUpDrain = typeof agent?.followUpQueue?.drain === 'function'
    ? agent.followUpQueue.drain.bind(agent.followUpQueue)
    : null;
  const originalFinishTurn = agent && 'finishTurn' in agent ? agent.finishTurn : undefined;
  const isRunAborted = () => Boolean(agent?.activeRun?.abortController?.signal?.aborted);
  if (originalSteerDrain) {
    agent.steeringQueue.drain = () => (isRunAborted() ? [] : originalSteerDrain());
  }
  if (originalFollowUpDrain) {
    agent.followUpQueue.drain = () => (isRunAborted() ? [] : originalFollowUpDrain());
  }
  if (agent) {
    agent.finishTurn = async (turn, signal) => {
      const decision = await originalFinishTurn?.(turn, signal);
      if (signal?.aborted) return { action: 'end' };
      return decision;
    };
  }

  const unsubscribe = typeof session.subscribe === 'function'
    ? session.subscribe(event => {
      if (disposed || !event) return;
      switch (event.type) {
        case 'turn_start':
          turnToken++;
          pendingToolCallStream = false;
          if (activeTools.size === 0 && !hasDetached()) phase = 'inferring';
          notifyChange();
          break;
        case 'message_update': {
          const evType = event.assistantMessageEvent?.type;
          if (evType === 'toolcall_start' || evType === 'toolcall_delta') {
            pendingToolCallStream = true;
          } else if (evType === 'text_delta' && activeTools.size === 0 && !hasDetached()) {
            if (phase !== 'responding') {
              phase = 'responding';
              notifyChange();
            }
          } else if (evType === 'thinking_delta' && activeTools.size === 0 && !hasDetached()) {
            if (phase !== 'inferring') {
              phase = 'inferring';
              notifyChange();
            }
          }
          break;
        }
        case 'tool_execution_start': {
          pendingToolCallStream = false;
          const name = event.toolName || 'tool';
          activeTools.set(event.toolCallId, {
            name,
            kind: event.kind,
            command: commandOfArgs(event.args),
          });
          phase = activeSummary().kind;
          notifyChange();
          break;
        }
        case 'tool_execution_end':
          activeTools.delete(event.toolCallId);
          if (activeTools.size === 0 && !hasDetached()) {
            phase = session.isStreaming ? 'inferring' : 'idle';
          } else {
            phase = activeSummary().kind;
          }
          notifyChange();
          break;
        case 'queue_update':
          if (steeringCount() === 0) {
            steerPendingAfterTools = false;
            getAgyMain()?.clearSteerPending?.();
          }
          notifyChange();
          break;
        case 'agent_end':
          turnToken++;
          activeTools.clear();
          pendingToolCallStream = false;
          if (steeringCount() === 0) steerPendingAfterTools = false;
          break;
        case 'agent_settled':
          turnToken++;
          resetRunState();
          break;
        default:
          break;
      }
    })
    : () => {};

  const canInterruptTurnNow = expectedTurnToken => (
    !disposed &&
    turnToken === expectedTurnToken &&
    hasOnlyInterruptibleTools() &&
    !pendingToolCallStream &&
    !hasDetached() &&
    !session.isCompacting &&
    steeringCount() > 0
  );

  async function requestImmediateSteer(rawText, { onCompacting } = {}) {
    const text = String(rawText ?? '').trim();
    if (!text) return { action: 'empty' };
    if (session.isCompacting) {
      if (onCompacting) onCompacting(text);
      return { action: 'compacting' };
    }
    if (!session.isStreaming) {
      return { action: 'idle' };
    }

    const tokenBefore = turnToken;
    let preflight;
    await session.prompt(text, {
      streamingBehavior: 'steer',
      explicitSteer: true,
      preflightResult: result => { preflight = result; },
    });

    // 확장 명령(/triad 등)이나 입력 훅이 가로챈 경우 현재 턴을 중단하지 않는다.
    if (preflight !== undefined && preflight !== 'queued') {
      return { action: preflight };
    }
    if (steeringCount() === 0) {
      return { action: 'already_consumed' };
    }

    // 자동 재시도 대기 중이면 백오프를 즉시 끊고 스티어링 메시지로 진행한다.
    if (session.isRetrying && typeof session.abortRetry === 'function') {
      session.abortRetry();
      return { action: 'steered_now', wokeRetry: true };
    }

    const agyMain = getAgyMain();
    if (canInterruptTurnNow(tokenBefore)) {
      if (agyMain?.active) {
        const res = agyMain.requestSteer({ immediate: true });
        if (res?.mode === 'after_tools') {
          steerPendingAfterTools = true;
          notifyChange();
          return { action: 'steered_after_tool' };
        }
        return { action: 'steered_now' };
      }
      // session.abort()가 아니라 agent.abort()만 호출해 _agentRunAbortRequested를 false로 둔다.
      // 그러면 agent-session._handlePostAgentRun()이 hasQueuedMessages()를 보고 즉시 agent.continue()로 스티어링을 실행한다.
      session.agent?.abort?.();
      return { action: 'steered_now' };
    }

    // 터미널·도구·위임 작업이 실행 중이면 프로세스를 끊지 않고 완료 직후(다음 추론 전) 바로 반영한다.
    steerPendingAfterTools = true;
    if (agyMain?.active) {
      agyMain.requestSteer({ immediate: false });
    }
    notifyChange();
    return { action: 'steered_after_tool' };
  }

  const controller = {
    setUi(nextUi) {
      ui = nextUi;
      if (session.isStreaming) applyWorkingMessage();
    },
    onTurnStart(nextUi) {
      if (nextUi) ui = nextUi;
      if (activeTools.size === 0 && !hasDetached()) phase = 'inferring';
      applyWorkingMessage();
    },
    updateToolMetadata({ toolCallId, toolName, kind, args } = {}) {
      const existing = activeTools.get(toolCallId);
      if (!existing) return;
      if (toolName) existing.name = toolName;
      if (kind) existing.kind = kind;
      const cmd = commandOfArgs(args);
      if (cmd) existing.command = cmd;
      phase = activeSummary().kind;
      notifyChange();
    },
    setDetachedWaiting(waiting) {
      detachedWaiting = Boolean(waiting);
      if (detachedWaiting) phase = 'delegation';
      else if (activeTools.size === 0) phase = session.isStreaming ? 'inferring' : 'idle';
      else phase = activeSummary().kind;
      notifyChange();
    },
    beginEnterSubmit() { enterSubmitDepth++; },
    endEnterSubmit() { enterSubmitDepth = Math.max(0, enterSubmitDepth - 1); },
    setCompactionQueuer(fn) { compactionQueuer = typeof fn === 'function' ? fn : null; },
    queueCompaction(text) {
      if (!compactionQueuer) return false;
      compactionQueuer(text);
      return true;
    },
    get phase() { return activeSummary().kind; },
    get hasActiveTools() { return hasActiveTools(); },
    get hasNonTerminalTools() { return hasNonTerminalTools(); },
    get steerPendingAfterTools() { return steerPendingAfterTools && steeringCount() > 0; },
    get activeSummary() { return activeSummary(); },
    formatWorkingMessage,
    requestImmediateSteer,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      if (originalPrompt && session.prompt !== originalPrompt) {
        session.prompt = originalPrompt;
      }
      if (originalSteerDrain && agent?.steeringQueue) {
        agent.steeringQueue.drain = originalSteerDrain;
      }
      if (originalFollowUpDrain && agent?.followUpQueue) {
        agent.followUpQueue.drain = originalFollowUpDrain;
      }
      if (agent) {
        agent.finishTurn = originalFinishTurn;
      }
      sessionControllers.delete(session);
    },
  };

  sessionControllers.set(session, controller);
  return controller;
}

/** `/steer <지시>` 확장 명령을 등록한다. */
export function installSteerCommand(pi, { getController, getSession, onCompacting } = {}) {
  pi.registerCommand('steer', {
    description: '즉시 방향 조정 (추론·터미널 실행을 중단하고 바로 반영)',
    handler: async (args, ctx) => {
      const text = String(args || '').trim();
      if (!text) {
        ctx.ui?.notify?.('사용법: /steer <즉시 방향 조정할 지시>', 'info');
        return;
      }
      const session = getSession?.();
      const controller = getController?.() || getTurnController(session);
      if (!session) return;
      if (session.isCompacting) {
        if (onCompacting) {
          onCompacting(text);
          return;
        }
        if (controller?.queueCompaction?.(text)) {
          return;
        }
        ctx.ui?.notify?.('대화 요약 중입니다. 요약 완료 후 바로 반영하려면 입력창에서 Ctrl+Q로 예약하세요.', 'warning');
        return;
      }
      if (!session.isStreaming) {
        void session.prompt(text).catch(error => {
          ctx.ui?.notify?.('지시 실행 오류: ' + (error?.message || error), 'error');
        });
        return;
      }
      if (!controller) {
        await session.prompt(text, { streamingBehavior: 'steer', explicitSteer: true });
        return;
      }
      const result = await controller.requestImmediateSteer(text);
      if (result.action === 'steered_after_tool') {
        ctx.ui?.notify?.('실행 중인 작업을 유지하고 완료 직후 즉시 방향을 조정합니다.', 'info');
      }
    },
  });
}

/**
 * InteractiveMode 서브클래스 믹스인:
 * - 실행/압축 중 Enter 제출은 안전 기본값인 지시 대기열(followUp)으로 보낸다.
 * - Ctrl+Q(Windows/WSL) / Alt+Enter(기타)는 즉시 방향 조정(steer)으로 보낸다.
 * - 대기열 표시 영역에서 즉시 방향 조정과 지시 대기열을 한글 라벨로 구분해 보여 준다.
 */
export const withTurnControl = Base => class extends Base {
  setupEditorSubmitHandler() {
    super.setupEditorSubmitHandler();
    const originalOnSubmit = this.defaultEditor.onSubmit;
    this.defaultEditor.onSubmit = async text => {
      const controller = getTurnController(this.session);
      controller?.setCompactionQueuer?.(msg => this.queueCompactionMessage(msg, 'steer', { explicitSteer: true }));
      this._enterSubmitDepth = (this._enterSubmitDepth || 0) + 1;
      controller?.beginEnterSubmit();
      try {
        return await originalOnSubmit(text);
      } finally {
        this._enterSubmitDepth = Math.max(0, (this._enterSubmitDepth || 1) - 1);
        controller?.endEnterSubmit();
      }
    };
  }

  queueCompactionMessage(text, mode, options) {
    const effectiveMode = (!options?.explicitSteer && this._enterSubmitDepth > 0 && mode === 'steer')
      ? 'followUp'
      : mode;
    return super.queueCompactionMessage(text, effectiveMode);
  }

  async handleFollowUp() {
    const text = (this.editor.getExpandedText?.() ?? this.editor.getText()).trim();
    if (!text) return;
    const submitViaEditor = async value => {
      const afterSubmit = this.editor.onUserSubmit?.(value);
      const result = await this.editor.onSubmit?.(value);
      if (afterSubmit) await Promise.resolve(afterSubmit).catch(() => {});
      return result;
    };

    // 내장 슬래시 명령이나 !bash 명령은 LLM 스티어링 텍스트가 아니라 원래 명령 경로로 보낸다.
    if (text.startsWith('!') || isBuiltinSlashCommand(text)) {
      this.editor.setText('');
      await submitViaEditor(text);
      return;
    }

    if (this.session.isCompacting) {
      if (this.isExtensionCommand(text)) {
        this.editor.addToHistory?.(text);
        this.editor.setText('');
        await this.session.prompt(text);
      } else {
        this.queueCompactionMessage(text, 'steer', { explicitSteer: true });
      }
      return;
    }

    if (this.session.isStreaming) {
      this.editor.addToHistory?.(text);
      this.editor.setText('');
      const controller = getTurnController(this.session);
      if (controller) {
        const result = await controller.requestImmediateSteer(text, {
          onCompacting: msg => this.queueCompactionMessage(msg, 'steer', { explicitSteer: true }),
        });
        if (result.action === 'steered_after_tool') {
          this.showStatus?.('실행 중인 작업 완료 직후 즉시 방향을 조정합니다');
        }
      } else {
        await this.session.prompt(text, { streamingBehavior: 'steer', explicitSteer: true });
      }
      this.updatePendingMessagesDisplay();
      this.ui.requestRender();
      return;
    }

    if (this.editor.onSubmit) {
      this.editor.setText('');
      await submitViaEditor(text);
    }
  }

  async handleEvent(event) {
    await super.handleEvent(event);
    if (event?.type === 'tool_execution_start' || event?.type === 'tool_execution_end') {
      const { steering } = this.getAllQueuedMessages();
      if (steering.length > 0) {
        this.updatePendingMessagesDisplay();
        this.ui.requestRender();
      }
    }
  }

  updatePendingMessagesDisplay() {
    this.pendingMessagesContainer.clear();
    for (const component of this.pendingBashComponents) {
      this.pendingMessagesContainer.addChild(component);
    }
    const { steering: steeringMessages, followUp: followUpMessages } = this.getAllQueuedMessages();
    if (steeringMessages.length === 0 && followUpMessages.length === 0) return;

    const controller = getTurnController(this.session);
    const waitingForTools = Boolean(controller?.steerPendingAfterTools || controller?.hasNonTerminalTools);
    const steerLabel = waitingForTools
      ? '⚡ 즉시 방향 조정 (현재 작업 완료 직후 반영)'
      : '⚡ 즉시 방향 조정';

    this.pendingMessagesContainer.addChild(new Spacer(1));
    for (const message of steeringMessages) {
      const line = paint(ANSI.warn, `${steerLabel}: `) + paint(ANSI.dim, sanitizeInlinePreview(message, 200) || message);
      this.pendingMessagesContainer.addChild(new TruncatedText(line, 1, 0));
    }
    for (const message of followUpMessages) {
      const line = paint(ANSI.accent, '⏳ 지시 대기열 (현재 작업 완료 후): ') + paint(ANSI.dim, sanitizeInlinePreview(message, 200) || message);
      this.pendingMessagesContainer.addChild(new TruncatedText(line, 1, 0));
    }
    const dequeueHint = this.getAppKeyDisplay?.('app.message.dequeue') || keyText('app.message.dequeue');
    const steerHint = this.getAppKeyDisplay?.('app.message.followUp') || keyText('app.message.followUp');
    const hintText = paint(ANSI.dim, `↳ ${dequeueHint} 대기열 편집 · Enter 대기열 추가 · ${steerHint}(또는 /steer) 즉시 방향 조정`);
    this.pendingMessagesContainer.addChild(new TruncatedText(hintText, 1, 0));
  }
};
