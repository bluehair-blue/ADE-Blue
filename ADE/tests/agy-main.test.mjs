import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { evaluateAcpPermission, createAgyAcpClient } from '../src/agy-acp-client.mjs';
import { installAgyMain, createAdeToolBridge, buildPriorContextPreface, guardContinuationPrompt, findResumableAgySession, AGY_SESSION_ENTRY_TYPE } from '../src/agy-main.mjs';
import { recordAgyUsage } from '../src/agy-cli.mjs';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-agy-main-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// 최소한의 Agent 인터페이스 목업 (runWithLifecycle, processEvents, state, runPromptMessages, runContinuation).
function createMockSession({ provider = 'google-vertex', modelId = 'gemini-4-neon', thinkingLevel = 'high', contextWindow = 1_048_576 } = {}) {
  const events = [];
  const nativeCalls = [];
  const sessionListeners = new Set();
  const appendedUsage = [];
  const listeners = new Set([async e => events.push(e)]);
  const agent = {
    state: {
      model: { provider, id: modelId, api: 'google-vertex', contextWindow },
      thinkingLevel,
      messages: [],
      isStreaming: false,
      pendingToolCalls: new Set(),
    },
    activeRun: undefined,
    async runWithLifecycle(executor) {
      const abortController = new AbortController();
      this.activeRun = { abortController, promise: Promise.resolve() };
      this.state.isStreaming = true;
      try { await executor(abortController.signal); }
      finally { this.state.isStreaming = false; this.activeRun = undefined; }
    },
    async processEvents(event) {
      if (event.type === 'message_end') this.state.messages.push(event.message);
      for (const l of listeners) await l(event, this.activeRun?.abortController.signal);
    },
    async runPromptMessages(messages) {
      nativeCalls.push({ kind: 'prompt', messages });
      for (const m of messages) this.state.messages.push(m);
      this.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'PI_NATIVE_REPLY' }], stopReason: 'stop' });
    },
    async runContinuation() {
      nativeCalls.push({ kind: 'continuation', messages: this.state.messages.slice() });
      this.state.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'PI_CONTINUATION_REPLY' }], stopReason: 'stop' });
    },
  };
  const session = {
    agent,
    subscribe(fn) { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    emitSessionEvent(event) { for (const fn of sessionListeners) fn(event); },
    sessionManager: {
      appendUsage(kind, prov, model, usage) { appendedUsage.push({ kind, provider: prov, model, usage }); },
    },
  };
  return { session, events, nativeCalls, appendedUsage };
}

test('evaluateAcpPermission blocks irreversible commands via command-guard and auto-approves safe actions', () => {
  // command-guard는 임시 폴더(os.tmpdir) 안의 명령은 허용하므로 실제 프로젝트 경로를 cwd로 준다.
  const cwd = import.meta.dirname;
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];

  const safe = evaluateAcpPermission({ toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'git status' } }, options }, { cwd });
  assert.equal(safe.allow, true);
  assert.equal(safe.optionId, 'allow');

  const pushed = evaluateAcpPermission({ toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'git push origin main' } }, options }, { cwd });
  assert.equal(pushed.allow, false);
  assert.equal(pushed.optionId, 'deny');
  assert.equal(pushed.verdict.decision, 'handoff');

  const mcp = evaluateAcpPermission({ toolCall: { name: 'mcp_ade_delegate_tasks', kind: 'other', args: {} }, options }, { cwd });
  assert.equal(mcp.allow, true);
  assert.equal(mcp.optionId, 'allow');
});

test('createAgyAcpClient initializes with --disable-telemetry, sets model/effort, enforces guard, and streams updates', async () => {
  const cwd = import.meta.dirname;
  const sent = [];
  const updates = [];
  const blocked = [];

  const spawnImpl = (exe, args) => {
    assert.equal(exe, 'agy.exe');
    assert.deepEqual(args, ['acp', '--disable-telemetry']);
    const child = Object.assign(new EventEmitter(), { pid: 9999, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
    let buf = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        sent.push(msg);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
        } else if (msg.method === 'session/new') {
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              sessionId: 'sess-1',
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-hydrogen' },
                { id: 'thought_level', currentValue: 'medium' },
                { id: 'mode', currentValue: 'auto' },
              ],
            },
          }) + '\n');
        } else if (msg.method === 'session/set_config_option') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }) + '\n');
        } else if (msg.method === 'session/prompt') {
          // 1) 금지 명령 권한 요청 → deny가 돌아와야 한다.
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission',
            params: {
              toolCall: { name: 'run_command', kind: 'execute', args: { CommandLine: 'git reset --hard HEAD~1' } },
              options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
            },
          }) + '\n');
        } else if (msg.id === 'perm-1') {
          assert.equal(msg.result.outcome.optionId, 'deny');
          // 2) 텍스트 스트리밍 및 완료 응답.
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '차단 확인' } } },
          }) + '\n');
          const promptReq = sent.find(m => m.method === 'session/prompt');
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: promptReq.id,
            result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 12, totalTokens: 112 } },
          }) + '\n');
        }
      }
    });
    return child;
  };

  const client = createAgyAcpClient({
    exe: 'agy.exe',
    cwd,
    mcpServers: [{ name: 'ade', command: 'node', args: ['ade-mcp.mjs'], env: [] }],
    systemPromptAppend: 'director rules',
    onUpdate: u => updates.push(u),
    onGuardBlock: info => blocked.push(info),
    spawnImpl,
  });

  const res = await client.prompt({ promptBlocks: [{ type: 'text', text: '안녕' }], model: 'gemini-4-neon', thinkingLevel: 'high' });
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(blocked.length, 1);
  assert.equal(updates[0].content.text, '차단 확인');
  assert.deepEqual(
    sent.filter(m => m.method === 'session/set_config_option').map(m => [m.params.configId, m.params.value]),
    [['model', 'gemini-4-neon'], ['thought_level', 'high'], ['mode', 'default']],
  );
  client.close();
});

test('installAgyMain routes via AGY ACP while weekly >= 20%, and automatically hands off to Pi native once < 20% or exhausted', async t => {
  const runtimeDir = tempDir(t);
  const { session, events, nativeCalls } = createMockSession();
  const statuses = [];
  let clock = 1_794_400_000_000;
  let acpCalls = 0;
  let failNextAcp = false;

  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt({ promptBlocks }) {
      acpCalls++;
      if (failNextAcp) throw new Error('RESOURCE_EXHAUSTED (code 429)');
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'mcp_ade_delegate_tasks', args: { tasks: [] }, status: 'in_progress' });
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'mcp_ade_delegate_tasks', status: 'completed', rawOutput: 'ok' });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_REPLY:' + promptBlocks.at(-1).text } });
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
    },
    close() {},
  });

  const agyMain = installAgyMain({
    session,
    runtimeDir,
    cwd: runtimeDir,
    enabled: true,
    exe: () => 'agy.exe',
    reserveRatio: 0.2,
    getTools: () => [],
    onStatus: text => statuses.push(text),
    clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
    now: () => clock,
  });

  // 1) 정상 턴: AGY ACP로 처리되고 tool 이름에서 mcp_ade_ 접두사가 정리된다.
  await session.agent.runPromptMessages([{ role: 'user', content: '첫 지시', timestamp: clock }]);
  assert.equal(acpCalls, 1);
  assert.equal(nativeCalls.length, 0);
  assert.equal(events.find(e => e.type === 'tool_execution_start').toolName, 'delegate_tasks');
  assert.equal(session.agent.state.messages.at(-1).content[0].text, 'AGY_REPLY:첫 지시');

  // 2) 주간 잔여가 15% (< 20%)로 떨어지면 다음 턴은 AGY를 부르지 않고 바로 Pi 네이티브(Copilot → Vertex)로 인계된다.
  recordAgyUsage(runtimeDir, { weekly: { remaining: 0.15, resetAt: clock + 86_400_000 }, fiveHour: { remaining: 0.90, resetAt: clock + 3_600_000 } }, { now: clock, reserveRatio: 0.2 });
  await session.agent.runPromptMessages([{ role: 'user', content: '둘째 지시', timestamp: clock }]);
  assert.equal(acpCalls, 1);
  assert.equal(nativeCalls.length, 1);
  assert.equal(nativeCalls[0].kind, 'prompt');
  assert.match(statuses.at(-1), /^AGY 주간 잔여 15% · 기존 연결 사용/);

  // 3) 주간 리셋 이후 AGY가 다시 열렸다가 RESOURCE_EXHAUSTED가 나면 출력 전 즉시 Pi runContinuation으로 인계된다.
  clock += 86_400_000 + 1000;
  failNextAcp = true;
  await session.agent.runPromptMessages([{ role: 'user', content: '셋째 지시', timestamp: clock }]);
  assert.equal(acpCalls, 2);
  assert.equal(nativeCalls.length, 2);
  assert.equal(nativeCalls[1].kind, 'continuation');
  assert.match(statuses.at(-1), /^AGY 한도 소진 · 기존 연결 사용/);

  await agyMain.dispose();
});

test('installAgyMain closes the assistant message at each tool call so the final answer is drawn below the tool output', async t => {
  const runtimeDir = tempDir(t);
  const { session, events } = createMockSession();
  let reportContext = false;
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '파일을 읽겠습니다.' } });
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'view_file', args: { Path: 'a.md' }, status: 'in_progress' });
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'view_file', status: 'completed', rawOutput: '내용' });
      onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '정리한다' } });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '최종 ' } });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '답' } });
      if (reportContext) for (const used of [0, 12038, 12471]) onUpdate({ sessionUpdate: 'usage_update', used, size: 1048576 });
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
    },
    close() {},
  });
  const agyMain = installAgyMain({
    session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', getTools: () => [], clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
  });

  await session.agent.runPromptMessages([{ role: 'user', content: '지시', timestamp: 1 }]);

  const order = events.filter(e => ['message_start', 'message_end', 'tool_execution_start', 'tool_execution_end'].includes(e.type) && e.message?.role !== 'user')
    .map(e => e.type === 'message_start' || e.type === 'message_end' ? e.type : e.type + ':' + e.toolName);
  assert.deepEqual(order, ['message_start', 'message_end', 'tool_execution_start:read', 'tool_execution_end:read', 'message_start', 'message_end']);
  const assistants = session.agent.state.messages.filter(m => m.role === 'assistant');
  assert.deepEqual(assistants.map(m => m.content.filter(part => part.type === 'text').map(part => part.text).join('')), ['파일을 읽겠습니다.', '최종 답']);
  assert.deepEqual(assistants.map(m => m.usage.totalTokens), [0, 60]);
  assert.deepEqual(events.find(e => e.type === 'agent_end').messages, assistants);
  assert.equal(events.find(e => e.type === 'turn_end').message, assistants[1]);

  // AGY가 실제 컨텍스트 크기를 알려 주면 그 값을 totalTokens에 두고, 턴 합계인 입력·출력은 그대로 둔다.
  reportContext = true;
  await session.agent.runPromptMessages([{ role: 'user', content: '둘째 지시', timestamp: 2 }]);
  const { input, output, totalTokens } = session.agent.state.messages.at(-1).usage;
  assert.deepEqual([input, output, totalTokens], [50, 10, 12471]);

  await agyMain.dispose();
});

test('installAgyMain ends a turn that stops inside a tool call without leaving a message open', async t => {
  const runtimeDir = tempDir(t);
  const { session, events } = createMockSession();
  let failure;
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '시작' } });
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'run_command', args: { CommandLine: 'dir' }, status: 'in_progress' });
      if (failure) throw failure;
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'run_command', status: 'completed', rawOutput: 'ok' });
      return { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } };
    },
    close() {},
  });
  const agyMain = installAgyMain({
    session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', getTools: () => [], clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
  });
  const starts = () => events.filter(e => e.type === 'message_start' && e.message.role === 'assistant').length;
  const ends = () => events.filter(e => e.type === 'message_end' && e.message.role === 'assistant').length;

  // 도구 호출 뒤에 글이 없이 끝나면 새 메시지를 만들지 않고 사용량을 마지막 메시지에 둔다.
  await session.agent.runPromptMessages([{ role: 'user', content: '첫 지시', timestamp: 1 }]);
  assert.deepEqual([starts(), ends()], [1, 1]);
  assert.equal(session.agent.state.messages.at(-1).usage.totalTokens, 6);

  // 도구 호출 도중 오류로 끊기면 오류를 실은 메시지를 하나 열고 닫는다.
  failure = new Error('연결이 끊겼습니다');
  await session.agent.runPromptMessages([{ role: 'user', content: '둘째 지시', timestamp: 2 }]);
  assert.deepEqual([starts(), ends()], [3, 3]);
  const last = session.agent.state.messages.at(-1);
  assert.deepEqual([last.stopReason, last.errorMessage], ['error', '연결이 끊겼습니다']);

  await agyMain.dispose();
});

test('installAgyMain re-prompts the same AGY session when a command-guard refusal ends the turn', async t => {
  const runtimeDir = tempDir(t);
  const block = { command: 'Remove-Item -Recurse -Force $tmp', verdict: { decision: 'handoff', rule: '폴더 삭제', message: '[차단: 폴더 삭제] 사용자가 직접 실행합니다.' } };
  const bridgeFactory = async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} });
  // script(호출 순번, {onUpdate, refuse})가 그 지시에서 AGY가 한 일을 흉내 내고 stopReason을 돌려준다.
  const run = async script => {
    const { session, events } = createMockSession();
    const prompts = [], warned = [];
    const clientFactory = ({ onUpdate, onGuardBlock }) => ({
      get running() { return true; },
      async prompt({ promptBlocks }) {
        prompts.push(promptBlocks.map(part => part.text).join('\n'));
        const refuse = () => {
          onUpdate({ sessionUpdate: 'tool_call', toolCallId: `tc-${prompts.length}`, name: 'run_command', args: { CommandLine: block.command }, status: 'pending' });
          onGuardBlock(block);
          onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: `tc-${prompts.length}`, name: 'run_command', status: 'failed', rawOutput: 'user denied permission' });
        };
        const stopReason = script(prompts.length, { onUpdate, refuse }) ?? 'end_turn';
        return { stopReason, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } };
      },
      close() {},
    });
    const agyMain = installAgyMain({
      session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', getTools: () => [], clientFactory, bridgeFactory,
      refreshUsage: () => null, onGuardBlock: info => warned.push(info.verdict.message),
    });
    await session.agent.runPromptMessages([{ role: 'user', content: '지시', timestamp: 1 }]);
    await agyMain.dispose();
    return { prompts, warned, events, last: session.agent.state.messages.at(-1) };
  };
  const say = (onUpdate, text) => onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

  // 차단으로 끊기면 사유를 실어 한 번 더 지시하고, 그 답으로 턴을 닫는다. 사용량은 두 지시를 더한다.
  const resumed = await run((call, { onUpdate, refuse }) => {
    if (call === 1) { say(onUpdate, '검증합니다.'); refuse(); } else say(onUpdate, '나머지를 마쳤습니다.');
  });
  assert.equal(resumed.prompts.length, 2);
  assert.match(resumed.prompts[1], /Remove-Item -Recurse -Force \$tmp/);
  assert.match(resumed.prompts[1], /\[차단: 폴더 삭제\] 사용자가 직접 실행합니다\./);
  assert.deepEqual(resumed.warned, [block.verdict.message]);
  assert.equal(resumed.last.content.map(part => part.text).join(''), '나머지를 마쳤습니다.');
  // totalTokens는 컨텍스트 크기로 읽히므로 더하지 않고 마지막 지시의 값을 둔다.
  assert.deepEqual([resumed.last.stopReason, resumed.last.usage.input, resumed.last.usage.output, resumed.last.usage.totalTokens], ['stop', 200, 20, 110]);
  assert.equal(resumed.events.filter(e => e.type === 'turn_end').length, 1);

  // 막힌 명령을 되풀이해도 다시 지시하는 것은 세 번까지다. 그 뒤에는 앞선 글이 있어도 차단 문구를 답으로 남기고 끝낸다.
  const stubborn = await run((call, { onUpdate, refuse }) => { if (call === 1) say(onUpdate, '검증합니다.'); refuse(); });
  assert.equal(stubborn.prompts.length, 4);
  assert.equal(stubborn.last.content.map(part => part.text).join(''), block.verdict.message);

  // 차단 뒤에 빈 줄만 온 것은 답이 아니다.
  const blank = await run((call, { onUpdate, refuse }) => { if (call === 1) { refuse(); say(onUpdate, '\n\n'); } else say(onUpdate, '끝'); });
  assert.equal(blank.prompts.length, 2);

  // 이어가다 오류로 끊기면 앞선 지시의 사용량은 남긴다.
  const broken = await run((call, { refuse }) => { if (call === 1) return void refuse(); throw new Error('연결이 끊겼습니다'); });
  assert.deepEqual([broken.last.stopReason, broken.last.errorMessage, broken.last.usage.input], ['error', '연결이 끊겼습니다', 100]);

  // 차단 뒤에 모델이 스스로 글을 이어 냈으면 다시 지시하지 않는다.
  const answered = await run((call, { onUpdate, refuse }) => { refuse(); say(onUpdate, '사용자에게 넘깁니다.'); });
  assert.equal(answered.prompts.length, 1);

  // 사용자가 멈춘 턴은 이어가지 않는다.
  const cancelled = await run((call, { refuse }) => { refuse(); return 'cancelled'; });
  assert.deepEqual([cancelled.prompts.length, cancelled.last.stopReason], [1, 'aborted']);
});

test('guardContinuationPrompt quotes each refused command with its guard message', () => {
  const text = guardContinuationPrompt([
    { command: 'git push origin main', verdict: { message: '[차단: 외부 반영] 사용자가 직접 실행합니다.' } },
    { command: 'x'.repeat(2500), verdict: {} },
  ]);
  assert.ok(text.includes('```\ngit push origin main\n```\nGuard message:\n[차단: 외부 반영] 사용자가 직접 실행합니다.'));
  assert.ok(text.includes('x'.repeat(2000) + '\n[truncated]\n```\nGuard message:\nThis command is not allowed here.'));
  assert.ok(!text.includes('x'.repeat(2001)));
});

test('buildPriorContextPreface keeps the last of consecutive assistant messages as that turn\'s answer', () => {
  const text = buildPriorContextPreface([
    { role: 'user', content: '질문' },
    { role: 'assistant', content: [{ type: 'text', text: '파일을 읽겠습니다.' }] },
    { role: 'assistant', content: [{ type: 'text', text: '최종 답' }] },
    { role: 'user', content: '다음 질문' },
  ]);
  assert.match(text, /\[User\]\n질문\n\n\[Assistant\]\n최종 답\n\n\[User\]\n다음 질문$/);
  assert.doesNotMatch(text, /파일을 읽겠습니다/);
});

test('createAdeToolBridge exposes non-native ADE tools over localhost HTTP and executes tool calls', async () => {
  const bridge = await createAdeToolBridge({
    getTools: () => [
      { name: 'terminal', description: 'excluded', parameters: {}, execute: async () => ({ content: [{ type: 'text', text: 'no' }] }) },
      { name: 'delegate_tasks', description: 'delegate', parameters: { type: 'object' }, execute: async (_id, args) => ({ content: [{ type: 'text', text: 'DONE:' + args.task }] }) },
    ],
  });
  try {
    const url = bridge.mcpServerSpec.env.find(e => e.name === 'ADE_MCP_TOOL_URL').value;
    const token = bridge.mcpServerSpec.env.find(e => e.name === 'ADE_MCP_TOOL_TOKEN').value;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const listed = await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ method: 'tools/list' }) })).json();
    assert.deepEqual(listed.tools.map(t => t.name), ['delegate_tasks', 'wait_for_ade_task']);
    const called = await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ id: '1', method: 'tools/call', params: { name: 'delegate_tasks', arguments: { task: 'x' } } }) })).json();
    assert.equal(called.content[0].text, 'DONE:x');
  } finally {
    await bridge.close();
  }
});

test('installAgyMain normalizes huge multi-call usage, preserves raw turn totals, and reports trailing usage on tool-only turns', async t => {
  const runtimeDir = tempDir(t);
  const { session, appendedUsage } = createMockSession();
  const trailingUsages = [];
  let mode = 'multi-tool';
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      if (mode === 'multi-tool') {
        onUpdate({ sessionUpdate: 'usage_update', used: 34_449, size: 1_048_576 });
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '완료' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 700_000, outputTokens: 2_500, cachedReadTokens: 22_000_000, totalTokens: 22_702_500 } };
      }
      if (mode === 'no-update') {
        // usage_update가 없어도 같은 AGY 세션의 마지막 contextTokens(34_449)를 이어 쓴다.
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '이어서 완료' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 100_000, outputTokens: 500, cachedReadTokens: 1_500_000, totalTokens: 1_600_500 } };
      }
      // 도구 호출 직후 글 없이 끝나는 턴
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '실행합니다.' } });
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-trail', name: 'run_command', args: { CommandLine: 'dir' }, status: 'in_progress' });
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-trail', name: 'run_command', status: 'completed', rawOutput: 'ok' });
      return { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 80, cachedReadTokens: 30_000, totalTokens: 30_580 } };
    },
    close() {},
  });

  const agyMain = installAgyMain({
    session,
    runtimeDir,
    cwd: runtimeDir,
    enabled: true,
    exe: () => 'agy.exe',
    getTools: () => [],
    onTrailingUsage: info => trailingUsages.push(info),
    clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
  });

  // 1) 다중 도구 호출 턴: Pi usage는 34,449 이내로 정규화되고, 원본은 rawUsageOf에, 차분은 appendUsage에 남는다.
  await session.agent.runPromptMessages([{ role: 'user', content: '지시 1', timestamp: 1 }]);
  const msg1 = session.agent.state.messages.at(-1);
  assert.equal(msg1.usage.totalTokens, 34_449);
  assert.ok(msg1.usage.input + msg1.usage.cacheRead <= 34_449);
  assert.equal(agyMain.rawUsageOf(msg1).cacheRead, 22_000_000);
  assert.equal(appendedUsage.length, 1);
  assert.equal(appendedUsage[0].kind, 'cli_turn_excess');
  assert.equal(msg1.usage.cacheRead + appendedUsage[0].usage.cacheRead, 22_000_000);

  // 2) usage_update 없는 후속 턴: 세션에 기억된 lastKnownContextTokens로 정규화한다.
  mode = 'no-update';
  await session.agent.runPromptMessages([{ role: 'user', content: '지시 2', timestamp: 2 }]);
  const msg2 = session.agent.state.messages.at(-1);
  assert.equal(msg2.usage.totalTokens, 34_449);
  assert.ok(msg2.usage.input + msg2.usage.cacheRead <= 34_449);

  // 3) 도구 직후 글 없이 끝나는 턴: last.usage에는 totalTokens만 두고(이중 집계 방지), onTrailingUsage와 cli_turn_usage에 전체 턴 사용량이 기록된다.
  mode = 'tool-only';
  await session.agent.runPromptMessages([{ role: 'user', content: '지시 3', timestamp: 3 }]);
  const msg3 = session.agent.state.messages.at(-1);
  assert.equal(msg3.usage.input, 0);
  assert.equal(msg3.usage.cacheRead, 0);
  assert.equal(msg3.usage.totalTokens, 34_449);
  assert.equal(trailingUsages.length, 1);
  assert.equal(trailingUsages[0].usage.cacheRead, 30_000);
  assert.equal(appendedUsage.at(-1).kind, 'cli_turn_usage');
  assert.equal(appendedUsage.at(-1).usage.cacheRead, 30_000);

  await agyMain.dispose();
});

test('installAgyMain avoids forced resets on native fallback re-entry, resets on completed compaction/tree/diverged context, and defers reset during an active turn', async t => {
  const runtimeDir = tempDir(t);
  const { session } = createMockSession();
  let clock = 1_794_400_000_000;
  let clientCreations = 0;
  let clientCloses = 0;
  const receivedPrompts = [];

  const clientFactory = ({ onUpdate }) => {
    clientCreations++;
    let alive = true;
    return {
      get running() { return alive; },
      async prompt({ promptBlocks }) {
        receivedPrompts.push(promptBlocks.map(b => b.text).join('\n'));
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_' + receivedPrompts.length } });
        return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } };
      },
      close() { alive = false; clientCloses++; },
    };
  };

  const agyMain = installAgyMain({
    session,
    runtimeDir,
    cwd: runtimeDir,
    enabled: true,
    exe: () => 'agy.exe',
    reserveRatio: 0.2,
    getTools: () => [],
    clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
    now: () => clock,
  });

  // 1) AGY 턴 1
  await session.agent.runPromptMessages([{ role: 'user', content: 'AGY 첫 지시', timestamp: clock }]);
  assert.equal(clientCreations, 1);

  // 2) 주간 잔여 15% → Pi 네이티브 턴 2
  recordAgyUsage(runtimeDir, { weekly: { remaining: 0.15, resetAt: clock + 86_400_000 } }, { now: clock, reserveRatio: 0.2 });
  await session.agent.runPromptMessages([{ role: 'user', content: '네이티브 지시', timestamp: clock + 1 }]);
  assert.equal(clientCloses, 0, 'fallback does not kill the live AGY session');

  // 3) 주간 리셋 후 AGY 복귀 → 강제 리셋 없이 같은 세션을 재사용하고 빠진 네이티브 턴만 붙인다.
  clock += 86_400_000 + 1000;
  await session.agent.runPromptMessages([{ role: 'user', content: 'AGY 복귀 지시', timestamp: clock }]);
  assert.equal(clientCreations, 1);
  assert.equal(clientCloses, 0);
  assert.match(receivedPrompts[1], /네이티브 지시/);
  assert.match(receivedPrompts[1], /PI_NATIVE_REPLY/);
  assert.doesNotMatch(receivedPrompts[1], /AGY 첫 지시/, 'already-seen AGY turns are not duplicated');

  // 4) 명시적 수동 /compact → AGY 세션을 닫고, 다음 턴은 새 세션에 compactionSummary를 실어 연다.
  session.agent.state.messages = [
    { role: 'compactionSummary', summary: '앞선 핵심 요약 내용' },
    { role: 'user', content: '최근 남은 지시', timestamp: clock + 10 },
  ];
  session.emitSessionEvent({ type: 'compaction_end', reason: 'manual', aborted: false, result: { summary: '앞선 핵심 요약 내용' } });
  assert.equal(clientCloses, 1);

  await session.agent.runPromptMessages([{ role: 'user', content: '압축 뒤 첫 지시', timestamp: clock + 20 }]);
  assert.equal(clientCreations, 2);
  assert.match(receivedPrompts[2], /\[Conversation Summary\]\n앞선 핵심 요약 내용/);
  assert.match(receivedPrompts[2], /\[User\]\n최근 남은 지시/);

  // 5) 살아 있는 AGY 세션에서 이전 동기화 지점이 사라진 상태(분기 이탈 등)로 복귀하면 중복 문맥을 막기 위해 먼저 리셋한다.
  recordAgyUsage(runtimeDir, { weekly: { remaining: 0.15, resetAt: clock + 86_400_000 } }, { now: clock, reserveRatio: 0.2 });
  await session.agent.runPromptMessages([{ role: 'user', content: '분기 이탈 전 네이티브', timestamp: clock + 25 }]);
  session.agent.state.messages = [{ role: 'user', content: '다른 갈래 지시', timestamp: clock + 26 }];
  clock += 86_400_000 + 1000;
  await session.agent.runPromptMessages([{ role: 'user', content: '이탈 뒤 AGY 지시', timestamp: clock }]);
  assert.equal(clientCloses, 2);
  assert.equal(clientCreations, 3);
  assert.match(receivedPrompts[3], /다른 갈래 지시/);

  // 6) 명시적 /tree 분기 이동 → resetSession('tree')로 AGY 세션이 닫힌다.
  agyMain.resetSession('tree');
  assert.equal(clientCloses, 3);

  await agyMain.dispose();
});

test('installAgyMain defers resetSession until an active turn finishes', async t => {
  const runtimeDir = tempDir(t);
  const { session } = createMockSession();
  let releaseTurn;
  let closes = 0;
  const clientFactory = ({ onUpdate }) => ({
    get running() { return true; },
    async prompt() {
      await new Promise(resolve => { releaseTurn = resolve; });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '끝' } });
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    },
    close() { closes++; },
  });
  const agyMain = installAgyMain({
    session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', getTools: () => [], clientFactory,
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, close: async () => {} }),
    refreshUsage: () => null,
  });

  const running = session.agent.runPromptMessages([{ role: 'user', content: '진행 중', timestamp: 1 }]);
  while (!releaseTurn) await new Promise(resolve => setImmediate(resolve));
  agyMain.resetSession('tree');
  assert.equal(closes, 0, 'active turn is not killed mid-flight');
  releaseTurn();
  await running;
  assert.equal(closes, 1, 'deferred reset runs right after the turn finishes');

  await agyMain.dispose();
});

test('createAgyAcpClient uses session/resume when supported and falls back to session/new on error, missing capability, or failed verifyResume', async () => {
  const cwd = import.meta.dirname;
  const runCase = async ({ resumeError = false, verifyOk = true, advertiseResume = true }) => {
    const methods = [];
    const spawnImpl = exe => {
      if (exe === 'taskkill.exe') return new EventEmitter();
      const child = Object.assign(new EventEmitter(), { pid: 1001, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.emit('close', 0); } });
      let buf = '';
      child.stdin.setEncoding('utf8');
      child.stdin.on('data', chunk => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          methods.push(msg.method);
          if (msg.method === 'initialize') {
            child.stdout.write(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: advertiseResume ? { sessionCapabilities: { resume: {} } } : {} },
            }) + '\n');
          } else if (msg.method === 'session/resume') {
            if (resumeError) {
              child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Failed to read session' } }) + '\n');
            } else {
              child.stdout.write(JSON.stringify({
                jsonrpc: '2.0', id: msg.id,
                result: { sessionId: msg.params.sessionId, configOptions: [] },
              }) + '\n');
            }
          } else if (msg.method === 'session/close') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
          } else if (msg.method === 'session/new') {
            child.stdout.write(JSON.stringify({
              jsonrpc: '2.0', id: msg.id,
              result: { sessionId: 'fresh-sess', configOptions: [] },
            }) + '\n');
          } else if (msg.method === 'session/set_config_option') {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } }) + '\n');
          }
        }
      });
      return child;
    };
    const client = createAgyAcpClient({
      exe: 'agy.exe',
      cwd,
      resumeSessionId: 'old-sess',
      verifyResume: () => verifyOk,
      exitWaitMs: 50,
      spawnImpl,
    });
    const sid = await client.ensureSession({ model: 'gemini-4-neon', thinkingLevel: 'high' });
    const resumed = client.resumed;
    await client.close();
    return { sid, resumed, methods };
  };

  const ok = await runCase({ resumeError: false, verifyOk: true });
  assert.equal(ok.sid, 'old-sess');
  assert.equal(ok.resumed, true);
  assert.ok(ok.methods.includes('session/resume'));
  assert.ok(!ok.methods.includes('session/new'));

  const noCap = await runCase({ advertiseResume: false });
  assert.equal(noCap.sid, 'fresh-sess');
  assert.equal(noCap.resumed, false);
  assert.ok(!noCap.methods.includes('session/resume'));
  assert.ok(noCap.methods.includes('session/new'));

  const errFallback = await runCase({ resumeError: true, verifyOk: true });
  assert.equal(errFallback.sid, 'fresh-sess');
  assert.equal(errFallback.resumed, false);
  assert.ok(errFallback.methods.includes('session/resume'));
  assert.ok(errFallback.methods.includes('session/new'));

  const unverifiedFallback = await runCase({ resumeError: false, verifyOk: false });
  assert.equal(unverifiedFallback.sid, 'fresh-sess');
  assert.equal(unverifiedFallback.resumed, false);
  assert.ok(unverifiedFallback.methods.includes('session/close'));
  assert.ok(unverifiedFallback.methods.includes('session/new'));
});

test('installAgyMain persists AGY sessionId, resumes cleanly across restarts, appends only missed turns, and rejects every unsafe boundary', async t => {
  const runtimeDir = tempDir(t);
  const branchEntries = [];
  const allEntries = [];
  let activePiSessionId = 'pi-session-A';
  const makeSession = () => {
    const base = createMockSession();
    base.session.sessionManager = {
      ...base.session.sessionManager,
      getSessionId: () => activePiSessionId,
      getBranch: () => branchEntries.slice(),
      getEntries: () => allEntries.slice(),
      appendCustomEntry(customType, data) {
        const entry = { id: `e-${allEntries.length + 1}`, type: 'custom', customType, data };
        branchEntries.push(entry);
        allEntries.push(entry);
      },
    };
    return base;
  };

  let nextFreshId = 1;
  const makeClientFactory = (bridgeRef, { simulateToolsList = true, stopReason = 'end_turn' } = {}) => {
    const seen = [];
    const factory = opts => {
      let sid = null;
      let isResumed = false;
      const rec = { opts, prompts: [] };
      seen.push(rec);
      return {
        get sessionId() { return sid; },
        get resumed() { return isResumed; },
        get running() { return true; },
        async ensureSession() {
          if (opts.resumeSessionId) {
            if (simulateToolsList) bridgeRef.toolsListCount++;
            const ok = opts.verifyResume ? await opts.verifyResume() : true;
            if (ok) {
              sid = opts.resumeSessionId;
              isResumed = true;
              return sid;
            }
          }
          sid = `agy-sess-${nextFreshId++}`;
          isResumed = false;
          return sid;
        },
        async prompt({ promptBlocks }) {
          if (!sid) await this.ensureSession();
          rec.prompts.push(promptBlocks.map(b => b.text).join('\n'));
          opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '답변' } });
          return { stopReason, usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } };
        },
        close() {},
      };
    };
    return { factory, seen };
  };

  // 1) 첫 번째 실행: 새 세션 생성 후 ade_agy_session 기록.
  const first = makeSession();
  const b1 = { mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, toolsListCount: 0, close: async () => {} };
  const c1 = makeClientFactory(b1);
  const m1 = installAgyMain({
    session: first.session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
    getTools: () => [], getSystemPromptAppend: () => 'STATIC_PROMPT',
    clientFactory: c1.factory, bridgeFactory: async () => b1, refreshUsage: () => null,
  });
  await first.session.agent.runPromptMessages([{ role: 'user', content: '첫 질문', timestamp: 100 }]);
  await m1.dispose();

  const savedEntry = branchEntries.find(e => e.customType === AGY_SESSION_ENTRY_TYPE);
  assert.equal(savedEntry?.data?.sessionId, 'agy-sess-1');
  assert.equal(savedEntry?.data?.piSessionId, 'pi-session-A');

  // 2) 재시작 + 네이티브 폴백 턴이 뒤에 끼어 있는 경우 → 재개 성공 & 누락 턴만 머리말로 부착.
  const second = makeSession();
  second.session.agent.state.messages = [
    ...first.session.agent.state.messages,
    { role: 'user', content: '네이티브 질문', timestamp: 150 },
    { role: 'assistant', content: [{ type: 'text', text: '네이티브 답변' }], stopReason: 'stop', timestamp: 151 },
  ];
  const b2 = { mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, toolsListCount: 0, close: async () => {} };
  const c2 = makeClientFactory(b2, { simulateToolsList: true });
  const m2 = installAgyMain({
    session: second.session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
    getTools: () => [], getSystemPromptAppend: () => 'STATIC_PROMPT',
    clientFactory: c2.factory, bridgeFactory: async () => b2, refreshUsage: () => null,
  });
  await second.session.agent.runPromptMessages([{ role: 'user', content: '재개 후 질문', timestamp: 200 }]);
  assert.equal(c2.seen[0].opts.resumeSessionId, 'agy-sess-1');
  assert.match(c2.seen[0].prompts[0], /네이티브 질문/);
  assert.match(c2.seen[0].prompts[0], /네이티브 답변/);
  assert.doesNotMatch(c2.seen[0].prompts[0], /첫 질문/, 'already-seen turn is not resent');
  await m2.dispose();

  // 3) verifyResume 실패(tools/list 미수신) → session/new로 폴백하고 앞선 머리말을 붙여 문맥 보존.
  const third = makeSession();
  third.session.agent.state.messages = second.session.agent.state.messages.slice();
  const b3 = { mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, toolsListCount: 0, close: async () => {} };
  const c3 = makeClientFactory(b3, { simulateToolsList: false });
  const m3 = installAgyMain({
    session: third.session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
    getTools: () => [], getSystemPromptAppend: () => 'STATIC_PROMPT',
    clientFactory: c3.factory, bridgeFactory: async () => b3, refreshUsage: () => null,
  });
  await third.session.agent.runPromptMessages([{ role: 'user', content: '폴백 확인 질문', timestamp: 300 }]);
  assert.equal(c3.seen[0].opts.resumeSessionId, 'agy-sess-1');
  assert.match(c3.seen[0].prompts[0], /재개 후 질문/, 'fallback to session/new includes prior context preface');
  await m3.dispose();

  // 4) 양성 대조 + 모든 안전 경계 검증(각 변형 전후 양성 대조 확인).
  const latestSaved = branchEntries.at(-1);
  const promptHash = latestSaved.data.promptHash;
  const priorMsgs = third.session.agent.state.messages;
  const check = (opts = {}) => findResumableAgySession(third.session, { cwd: runtimeDir, promptHash, priorMessages: priorMsgs, ...opts });

  assert.equal(check()?.sessionId, latestSaved.data.sessionId, 'positive control passes before mutations');

  // Pi 세션 포크 / 빈 piSessionId
  activePiSessionId = 'pi-session-FORKED';
  assert.equal(check(), null);
  activePiSessionId = '';
  assert.equal(check(), null);
  activePiSessionId = 'pi-session-A';
  assert.equal(check()?.sessionId, latestSaved.data.sessionId, 'positive control restored');

  // cwd / promptHash / syncedTimestamp 불일치
  assert.equal(check({ cwd: path.join(runtimeDir, 'other') }), null);
  assert.equal(check({ promptHash: 'different-hash' }), null);
  assert.equal(check({ priorMessages: [{ role: 'user', content: 'other', timestamp: 999999 }] }), null);

  // /tree 되돌리기(파일 전체에 같은 AGY 세션의 더 최신 항목이 갈래 밖에 존재)
  allEntries.push({ id: 'e-later-other-branch', type: 'custom', customType: AGY_SESSION_ENTRY_TYPE, data: { ...latestSaved.data } });
  assert.equal(check(), null);
  allEntries.pop();
  assert.equal(check()?.sessionId, latestSaved.data.sessionId);

  // branch_summary / compaction / {reset:true}
  branchEntries.push({ id: 'e-bs', type: 'branch_summary', summary: '갈래 요약' });
  assert.equal(check(), null);
  branchEntries.pop();
  assert.equal(check()?.sessionId, latestSaved.data.sessionId);

  branchEntries.push({ id: 'e-compact', type: 'compaction', summary: '압축 요약' });
  assert.equal(check(), null);
  branchEntries.pop();
  assert.equal(check()?.sessionId, latestSaved.data.sessionId);

  branchEntries.push({ id: 'e-reset', type: 'custom', customType: AGY_SESSION_ENTRY_TYPE, data: { sessionId: latestSaved.data.sessionId, reset: true, reason: 'manual' } });
  assert.equal(check(), null);
  branchEntries.pop();
  assert.equal(check()?.sessionId, latestSaved.data.sessionId);

  // 5) 중단(aborted) 턴은 reset(dirty) 기록을 남겨 이후 재개 및 /tree 되돌리기 재개를 모두 차단한다.
  const fourth = makeSession();
  fourth.session.agent.state.messages = third.session.agent.state.messages.slice();
  const b4 = { mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, toolsListCount: 0, close: async () => {} };
  const c4 = makeClientFactory(b4, { simulateToolsList: true, stopReason: 'cancelled' });
  const m4 = installAgyMain({
    session: fourth.session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
    getTools: () => [], getSystemPromptAppend: () => 'STATIC_PROMPT',
    clientFactory: c4.factory, bridgeFactory: async () => b4, refreshUsage: () => null,
  });
  await fourth.session.agent.runPromptMessages([{ role: 'user', content: '중단될 질문', timestamp: 400 }]);
  await m4.dispose();
  assert.equal(branchEntries.at(-1)?.data?.reset, true);
  assert.equal(findResumableAgySession(fourth.session, { cwd: runtimeDir, promptHash, priorMessages: fourth.session.agent.state.messages }), null);
  // /tree로 중단 턴 직전으로 되돌려도 allEntries에 같은 세션의 reset 항목이 남아 재개가 거부된다.
  branchEntries.pop();
  assert.equal(findResumableAgySession(fourth.session, { cwd: runtimeDir, promptHash, priorMessages: priorMsgs }), null);
});

test('createAgyAcpClient.cancelPrompt preserves session on timely cancelled reply and closes on grace timeout', async () => {
  const cwd = import.meta.dirname;
  let mode = 'graceful';
  const sent = [];
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 4242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { queueMicrotask(() => child.emit('close', 0)); },
    });
    let buf = '', promptReqId = null;
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        sent.push(msg);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
        } else if (msg.method === 'session/new') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-cancel', configOptions: [] } }) + '\n');
        } else if (msg.method === 'session/set_config_option') {
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
        } else if (msg.method === 'session/prompt') {
          promptReqId = msg.id;
        } else if (msg.method === 'session/cancel' && mode === 'graceful' && promptReqId !== null) {
          const id = promptReqId; promptReqId = null;
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } }) + '\n');
        }
      }
    });
    return child;
  };

  // 1) graceMs 내 정상 cancelled 응답 → client.running 유지
  const c1 = createAgyAcpClient({ exe: 'agy.exe', cwd, spawnImpl, exitWaitMs: 50 });
  const p1 = c1.prompt({ promptBlocks: [{ type: 'text', text: 'long inference' }], model: 'gemini-4-neon', thinkingLevel: 'high' });
  await new Promise(r => setTimeout(r, 20));
  const cancelRes1 = await c1.cancelPrompt({ graceMs: 500 });
  const promptRes1 = await p1;
  assert.equal(cancelRes1.settled, true);
  assert.equal(cancelRes1.closed, false);
  assert.equal(promptRes1.stopReason, 'cancelled');
  assert.equal(c1.running, true);
  await c1.close();

  // 2) graceMs 초과 시 close() 호출 후 안전 종료
  mode = 'hung';
  const c2 = createAgyAcpClient({ exe: 'agy.exe', cwd, spawnImpl, exitWaitMs: 50 });
  const p2 = c2.prompt({ promptBlocks: [{ type: 'text', text: 'hung inference' }], model: 'gemini-4-neon', thinkingLevel: 'high' });
  p2.catch(() => {});
  await new Promise(r => setTimeout(r, 20));
  const cancelRes2 = await c2.cancelPrompt({ graceMs: 30 });
  assert.equal(cancelRes2.settled, false);
  assert.equal(cancelRes2.closed, true);
  assert.equal(c2.running, false);
  await assert.rejects(() => p2, /closed/);
});

test('installAgyMain immediate steer preserves live session on graceful cancel, avoids native fallback on timeout, cancels running terminal immediately, and waits for detached delegation', async t => {
  const runtimeDir = tempDir(t);
  recordAgyUsage(runtimeDir, { status: 'ok', weeklyRemainingRatio: 0.9, groups: { gemini: { weeklyRemainingRatio: 0.9 } } });

  // 1) 추론 중 즉시 스티어링(graceful cancel) → 같은 AGY 클라이언트 세션 유지, 네이티브 폴백 없음
  {
    const { session, nativeCalls } = createMockSession();
    let steering = ['STEER_NOW'];
    session.getSteeringMessages = () => steering;
    let clientCreates = 0;
    const promptTexts = [];
    let activeResolve;
    let onUpdateRef;
    const clientFactory = ({ onUpdate }) => {
      clientCreates++;
      onUpdateRef = onUpdate;
      let running = true;
      return {
        get running() { return running; },
        get sessionId() { return 'live-sess-1'; },
        get resumed() { return false; },
        async prompt({ promptBlocks }) {
          promptTexts.push(promptBlocks.map(b => b.text).join('\n'));
          if (promptTexts.length === 1) {
            return new Promise(resolve => { activeResolve = resolve; });
          }
          onUpdateRef({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED_OK' } });
          return { stopReason: 'end_turn' };
        },
        async cancelPrompt() {
          activeResolve?.({ stopReason: 'cancelled' });
          return { cancelled: true, settled: true, closed: false };
        },
        async close() { running = false; },
      };
    };
    const agyMain = installAgyMain({
      session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
      getTools: () => [], clientFactory,
      bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, pendingDetached: () => [], close: async () => {} }),
      refreshUsage: () => null,
    });
    const firstTurn = session.agent.runPromptMessages([{ role: 'user', content: 'FIRST_INF', timestamp: 1 }]);
    await new Promise(r => setTimeout(r, 10));
    const steerRes = agyMain.requestSteer({ immediate: true });
    assert.equal(steerRes.mode, 'immediate');
    await firstTurn;
    steering = [];
    await session.agent.runPromptMessages([{ role: 'user', content: 'STEER_NOW', timestamp: 2 }], { skipInitialSteeringPoll: true });
    assert.equal(clientCreates, 1, 'same live AGY client must be reused without context_diverged reset');
    assert.equal(nativeCalls.length, 0);
    await agyMain.dispose();
  }

  // 2) cancelPrompt 타임아웃으로 close() 시 네이티브 폴백(originalRunContinuation)이나 error로 오판하지 않는다
  {
    const { session, nativeCalls } = createMockSession();
    session.getSteeringMessages = () => ['STEER_TIMEOUT'];
    let clientCreates = 0;
    let rejectFirst;
    const clientFactory = ({ onUpdate }) => {
      const id = ++clientCreates;
      let running = true;
      return {
        get running() { return running; },
        get sessionId() { return 'sess-' + id; },
        get resumed() { return false; },
        async prompt() {
          if (id === 1) return new Promise((_res, rej) => { rejectFirst = rej; });
          onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RECOVERED_AGY' } });
          return { stopReason: 'end_turn' };
        },
        async cancelPrompt() {
          running = false;
          rejectFirst?.(Error('AGY ACP client closed'));
          return { cancelled: true, settled: false, closed: true };
        },
        async close() { running = false; },
      };
    };
    const agyMain = installAgyMain({
      session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
      getTools: () => [], clientFactory,
      bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, pendingDetached: () => [], close: async () => {} }),
      refreshUsage: () => null,
    });
    const firstTurn = session.agent.runPromptMessages([{ role: 'user', content: 'HUNG_INF', timestamp: 10 }]);
    await new Promise(r => setTimeout(r, 10));
    agyMain.requestSteer({ immediate: true });
    await firstTurn;
    assert.equal(nativeCalls.length, 0, 'steer cancel timeout must NEVER fall back to Pi native');
    assert.equal(session.agent.state.messages.at(-1).stopReason, 'aborted');
    await session.agent.runPromptMessages([{ role: 'user', content: 'STEER_TIMEOUT', timestamp: 11 }], { skipInitialSteeringPoll: true });
    assert.equal(clientCreates, 2);
    assert.equal(nativeCalls.length, 0);
    await agyMain.dispose();
  }

  // 3) 터미널(run_command) 실행 중 스티어링은 진행 중인 명령을 즉시 취소하고 도구 카드를 오류(취소) 상태로 마감한다
  {
    const { session, events } = createMockSession();
    session.getSteeringMessages = () => ['STOP_TERMINAL_STEER'];
    let cancelCount = 0;
    let resolvePrompt;
    let updateFn;
    const clientFactory = ({ onUpdate }) => {
      updateFn = onUpdate;
      return {
        get running() { return true; },
        get sessionId() { return 'sess-term'; },
        get resumed() { return false; },
        async prompt() {
          updateFn({ sessionUpdate: 'tool_call', toolCallId: 'cmd-1', name: 'run_command', kind: 'execute', args: { CommandLine: 'npm test' }, status: 'in_progress' });
          return new Promise(resolve => { resolvePrompt = resolve; });
        },
        async cancelPrompt() {
          cancelCount++;
          resolvePrompt?.({ stopReason: 'cancelled' });
          return { cancelled: true, settled: true, closed: false };
        },
        async close() {},
      };
    };
    const agyMain = installAgyMain({
      session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
      getTools: () => [], clientFactory, steerAfterToolsDebounceMs: 20,
      bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] }, pendingDetached: () => [], close: async () => {} }),
      refreshUsage: () => null,
    });
    const turn = session.agent.runPromptMessages([{ role: 'user', content: 'RUN_CMD', timestamp: 20 }]);
    await new Promise(r => setTimeout(r, 15));
    assert.equal(agyMain.hasActiveTools(), true);
    const res = agyMain.requestSteer({ immediate: true });
    assert.equal(res.mode, 'immediate');
    assert.equal(cancelCount, 1, 'running terminal tool must be cancelled immediately on steer');
    await turn;
    const endedTool = events.find(e => e.type === 'tool_execution_end' && e.toolCallId === 'cmd-1');
    assert.ok(endedTool, 'interrupted terminal tool card must be closed');
    assert.equal(endedTool.isError, true);
    await agyMain.dispose();
  }

  // 4) 분리된 위임(awaitDetached) 대기 중 스티어링은 백그라운드 워커(abortTurnCalls)를 죽이지 않고 완료 결과를 다음 스티어링 턴에 넘긴다
  {
    const { session } = createMockSession();
    let steering = ['STEER_WITH_DELEGATE_RESULT'];
    session.getSteeringMessages = () => steering;
    let abortTurnCallsCount = 0;
    let resolveDetached;
    let pending = [{ waitId: 'w-1', toolName: 'delegate_tasks' }];
    const promptsReceived = [];
    const clientFactory = ({ onUpdate }) => ({
      get running() { return true; },
      get sessionId() { return 'sess-detached'; },
      get resumed() { return false; },
      async prompt({ promptBlocks }) {
        promptsReceived.push(promptBlocks.map(b => b.text).join('\n'));
        if (promptsReceived.length > 1) {
          onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'COMBINED_OK' } });
        }
        return { stopReason: 'end_turn' };
      },
      async cancelPrompt() { return { cancelled: true, settled: true, closed: false }; },
      async close() {},
    });
    const bridge = {
      mcpServerSpec: { name: 'ade', command: 'node', args: [], env: [] },
      pendingDetached: () => pending,
      awaitDetached: () => new Promise(resolve => { resolveDetached = resolve; }),
      abortTurnCalls: async () => { abortTurnCallsCount++; },
      close: async () => {},
    };
    const agyMain = installAgyMain({
      session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe',
      getTools: () => [], clientFactory, bridgeFactory: async () => bridge, refreshUsage: () => null,
    });
    const turn = session.agent.runPromptMessages([{ role: 'user', content: 'DELEGATE_WORK', timestamp: 30 }]);
    await new Promise(r => setTimeout(r, 15));
    assert.equal(agyMain.hasPendingDetached(), true);
    const res = agyMain.requestSteer({ immediate: true });
    assert.equal(res.mode, 'after_tools');
    assert.equal(abortTurnCallsCount, 0, 'detached delegation workers must NOT be aborted on steer');
    pending = [];
    resolveDetached([{ waitId: 'w-1', toolName: 'delegate_tasks', result: { content: [{ type: 'text', text: 'WORKER_OUTPUT_42' }], isError: false } }]);
    await turn;
    // 다음 스티어링 턴에 위임 결과가 함께 전달된다.
    steering = [];
    await session.agent.runPromptMessages([{ role: 'user', content: 'STEER_WITH_DELEGATE_RESULT', timestamp: 31 }], { skipInitialSteeringPoll: true });
    assert.match(promptsReceived[1], /WORKER_OUTPUT_42/);
    assert.match(promptsReceived[1], /STEER_WITH_DELEGATE_RESULT/);
    await agyMain.dispose();
  }
});

test('installAgyMain syncs external turns appended after lastSyncedMessage and resets ACP session when switching Gemini <-> 3p group', async () => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-agy-main-ext-'));
  try {
    const nowMs = Date.now();
    const { recordAgyUsage } = await import('../src/agy-cli.mjs');
    recordAgyUsage(runtimeDir, {
      groups: {
        gemini: {
          weekly: { remaining: 0.8, resetAt: nowMs + 86_400_000 },
          fiveHour: { remaining: 0.9, resetAt: nowMs + 3_600_000 },
        },
        '3p': {
          weekly: { remaining: 0.7, resetAt: nowMs + 86_400_000 },
          fiveHour: { remaining: 0.8, resetAt: nowMs + 3_600_000 },
        },
      },
    }, { now: nowMs, reserveRatio: 0.05 });

    let clientCount = 0;
    const prompts = [];
    const session = {
      agent: {
        state: {
          model: { id: 'gemini-4-neon', provider: 'google-vertex', api: 'google-vertex', contextWindow: 1_000_000 },
          thinkingLevel: 'high',
          messages: [],
        },
        async runWithLifecycle(fn) { return await fn(new AbortController().signal); },
        async processEvents(ev) { if (ev.type === 'message_end' && ev.message) session.agent.state.messages.push(ev.message); },
        async runPromptMessages() { throw new Error('unexpected native'); },
        async runContinuation() { throw new Error('unexpected native continuation'); },
      },
      sessionManager: { getSessionId: () => 's-ext', getBranch: () => [], getEntries: () => [], appendCustomEntry() {}, appendUsage() {} },
    };
    const agyMain = installAgyMain({
      session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', reserveRatio: 0.05, now: () => nowMs,
      getTools: () => [], refreshUsage: () => null, agyMcpConfigFile: null,
      bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [] }, setSoftTimeoutMs() {}, pendingDetached: () => [], abortTurnCalls: async () => {}, close: async () => {} }),
      clientFactory: ({ onUpdate }) => {
        const idx = ++clientCount;
        return {
          running: true,
          sessionId: `sid-${idx}`,
          ensureSession: async () => `sid-${idx}`,
          prompt: async ({ promptBlocks, model, thinkingLevel }) => {
            prompts.push({ idx, model, thinkingLevel, text: promptBlocks.map(b => b.text).join('\n') });
            onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `REPLY_${idx}` } });
            return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
          },
          close() {},
        };
      },
    });

    await session.agent.runPromptMessages([{ role: 'user', content: 'TURN_1_GEMINI', timestamp: 1 }]);
    assert.equal(clientCount, 1);

    // 바깥 래퍼(Claude CLI)가 턴 2를 직접 처리해 messages 꼬리가 늘어난 상황을 모사한다.
    session.agent.state.messages.push(
      { role: 'user', content: 'TURN_2_CLAUDE_EXTERNAL', timestamp: 2 },
      { role: 'assistant', content: [{ type: 'text', text: 'CLAUDE_EXTERNAL_REPLY' }], timestamp: 3 },
    );

    // 턴 3에서 Gemini(AGY)로 돌아오면 세션을 버리지 않되 누락된 Claude 턴을 머리말로 붙인다.
    await session.agent.runPromptMessages([{ role: 'user', content: 'TURN_3_BACK_TO_GEMINI', timestamp: 4 }]);
    assert.equal(clientCount, 1, 'same group keeps live ACP client');
    assert.match(prompts[1].text, /TURN_2_CLAUDE_EXTERNAL/);
    assert.match(prompts[1].text, /CLAUDE_EXTERNAL_REPLY/);
    assert.match(prompts[1].text, /TURN_3_BACK_TO_GEMINI/);

    // 턴 4에서 Anthropic 3p(Opus 5.5 xhigh)로 전환하면 그룹 변경으로 새 ACP 세션을 열고 xhigh->high로 매핑한다.
    session.agent.state.model = { id: 'claude-opus-5-5', provider: 'anthropic', api: 'anthropic-messages', contextWindow: 1_000_000 };
    session.agent.state.thinkingLevel = 'xhigh';
    await session.agent.runPromptMessages([{ role: 'user', content: 'TURN_4_AGY_3P', timestamp: 5 }]);
    assert.equal(clientCount, 2, 'switching gemini -> 3p resets ACP client cleanly');
    assert.equal(prompts[2].model, 'claude-opus-5-5');
    assert.equal(prompts[2].thinkingLevel, 'high');
    assert.match(prompts[2].text, /TURN_3_BACK_TO_GEMINI/);
    await agyMain.dispose();
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('installAgyMain blocks Gemini minimal before pre-turn compaction or Vertex fallback, and recovers cleanly when switched to low', async t => {
  const runtimeDir = tempDir(t);
  const { session, nativeCalls } = createMockSession({ provider: 'google-vertex', modelId: 'gemini-3.5-flash', thinkingLevel: 'minimal', contextWindow: 1000 });
  let autoCompactionCalls = 0;
  let originalCheckCalls = 0;
  session.settingsManager = { getCompactionSettings: () => ({ enabled: true, reserveTokens: 900, keepRecentTokens: 100 }) };
  session.sessionManager.buildSessionProjection = () => ({ messages: session.agent.state.messages });
  session._runAutoCompaction = async () => { autoCompactionCalls++; return true; };
  session._checkCompaction = async () => { originalCheckCalls++; return true; };
  session._isRetryableError = () => true;

  const statuses = [];
  let clientCount = 0;
  const prompts = [];
  const agyMain = installAgyMain({
    session, runtimeDir, cwd: runtimeDir, enabled: true, exe: () => 'agy.exe', reserveRatio: 0.05,
    getTools: () => [], refreshUsage: () => null, agyMcpConfigFile: null,
    onStatus: text => statuses.push(text),
    bridgeFactory: async () => ({ mcpServerSpec: { name: 'ade', command: 'node', args: [] }, setSoftTimeoutMs() {}, pendingDetached: () => [], abortTurnCalls: async () => {}, close: async () => {} }),
    clientFactory: ({ onUpdate }) => {
      clientCount++;
      return {
        running: true,
        sessionId: `sid-${clientCount}`,
        ensureSession: async () => `sid-${clientCount}`,
        prompt: async ({ promptBlocks, model, thinkingLevel }) => {
          prompts.push({ model, thinkingLevel, text: promptBlocks.map(b => b.text).join('\n') });
          onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RECOVERY_OK' } });
          return { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15 } };
        },
        close() {},
      };
    },
  });
  t.after(() => agyMain.dispose());

  // 1) 문맥이 압축 임계치를 넘긴 상태여도 minimal 차단 상태에서는 사전 자동 압축(_runAutoCompaction)이 실행되지 않아야 한다.
  const hugeMsg = { role: 'user', content: 'x'.repeat(2000), timestamp: 1 };
  session.agent.state.messages.push(hugeMsg);
  const preCompactRan = await session._checkCompaction(hugeMsg, false);
  assert.equal(preCompactRan, false, 'pre-turn compaction must be suppressed while blocked');
  assert.equal(autoCompactionCalls, 0);
  assert.equal(originalCheckCalls, 0);

  // 2) runPromptMessages 차단: Vertex 네이티브 0회, ACP 클라이언트 0회, 오류 턴 방출 및 CLI 표식(재시도·사후 압축 억제).
  await session.agent.runPromptMessages([{ role: 'user', content: 'BLOCKED_PROMPT', timestamp: 2 }]);
  assert.equal(nativeCalls.length, 0);
  assert.equal(clientCount, 0);
  const blockedAssistant = session.agent.state.messages.at(-1);
  assert.equal(blockedAssistant.role, 'assistant');
  assert.equal(blockedAssistant.stopReason, 'error');
  assert.match(blockedAssistant.errorMessage, /low 이상/);
  assert.match(blockedAssistant.errorMessage, /routing\.agyFirst/);
  assert.equal(session._isRetryableError(blockedAssistant), false, 'blocked turn must not trigger Pi auto-retry');
  assert.equal(await session._checkCompaction(blockedAssistant, true), false, 'blocked turn must not trigger post-turn compaction');
  assert.equal(await session._checkCompaction(blockedAssistant, false), false, 'blocked CLI turn must also suppress pre-turn compaction');
  assert.equal(autoCompactionCalls, 0);
  assert.match(statuses.at(-1), /유료 Vertex\/Google 폴백 차단/);

  // 3) runContinuation도 minimal 상태에서는 네이티브 폴백 없이 차단.
  await session.agent.runContinuation();
  assert.equal(nativeCalls.length, 0);
  assert.equal(clientCount, 0);
  assert.equal(session.agent.state.messages.at(-1).stopReason, 'error');

  // 4) 복구 턴(Blocked -> Recovery): 사고 수준을 low로 올리면 차단 상태 잔류 없이 AGY ACP로 정상 실행된다.
  session.agent.state.thinkingLevel = 'low';
  await session.agent.runPromptMessages([{ role: 'user', content: 'RECOVERY_TURN', timestamp: 3 }]);
  assert.equal(nativeCalls.length, 0);
  assert.equal(clientCount, 1);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].model, 'gemini-3.5-flash');
  assert.equal(prompts[0].thinkingLevel, 'low');
  assert.match(prompts[0].text, /RECOVERY_TURN/);
  assert.doesNotMatch(prompts[0].text, /BLOCKED_PROMPT/, 'blocked prompt must not leak into recovery context');
  const recoveredAssistant = session.agent.state.messages.at(-1);
  assert.equal(recoveredAssistant.stopReason, 'stop');
  assert.equal(recoveredAssistant.content.map(c => c.text).join(''), 'RECOVERY_OK');
  assert.match(statuses.at(-1), /AGY 구독 · gemini-3\.5-flash-low/);

  // 5) enabled: false이면 minimal 요청이 네이티브로 정상 통과한다.
  const off = createMockSession({ provider: 'google-vertex', modelId: 'gemini-3.5-flash', thinkingLevel: 'minimal' });
  const offMain = installAgyMain({ session: off.session, runtimeDir, cwd: runtimeDir, enabled: false, exe: () => 'agy.exe', getTools: () => [], refreshUsage: () => null });
  t.after(() => offMain.dispose());
  await off.session.agent.runPromptMessages([{ role: 'user', content: 'OFF_ALLOWED', timestamp: 4 }]);
  assert.equal(off.nativeCalls.length, 1);
  assert.equal(off.session.agent.state.messages.at(-1).content[0].text, 'PI_NATIVE_REPLY');
});
