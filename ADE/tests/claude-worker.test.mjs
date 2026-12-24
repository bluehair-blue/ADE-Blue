import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLAUDE_RETRY_MS,
  CLAUDE_RECHECK_MS,
  classifyClaudeError,
  claudeApiFallbackBlocked,
  claudeFallbackBlockedError,
  claudeFallbackBlockedLabel,
  claudeFallbackLabel,
  claudeQuotaBlock,
  extractClaudeRateLimit,
  readClaudeQuotaSummary,
  recordClaudeRateLimit,
  rememberClaudeExhausted,
  forgetClaudeExhausted,
} from '../src/claude-quota.mjs';
import { createClaudeCliFirst, claudeRouteLabel } from '../src/claude-worker.mjs';
import { createWorkerHandoff } from '../src/worker-handoff.mjs';
import {
  EXIT_ERROR,
  EXIT_MISSING,
  EXIT_NEEDS_LOGIN,
  EXIT_OK,
  buildClaudeUsageReceipt,
  parseClaudeUsageResult,
  parseResetText,
  readClaudeUsageToFile,
} from '../../cli-usage/read-claude.mjs';

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-claude-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const rateEvent = (fiveUtil, sevenUtil, { status = 'allowed', resetsAt = 1800000000, weeklyResetsAt = 1800500000 } = {}) => ({
  status,
  resetsAt,
  rateLimitType: 'five_hour',
  unifiedWindows: {
    five_hour: { utilization: fiveUtil, resetsAt },
    seven_day: { utilization: sevenUtil, resetsAt: weeklyResetsAt },
  },
});

test('Claude weekly reserve guard triggers only when seven_day remaining drops below 20%, ignoring five_hour reserve', t => {
  const runtimeDir = tempDir(t);
  const now = 1_794_400_000_000;
  const weeklyResetSec = Math.floor((now + 3 * 86_400_000) / 1000);
  const fiveResetSec = Math.floor((now + 3_600_000) / 1000);

  // 5시간 한도가 10% 남아도 주간 한도가 70% 남았으면 선제 인계하지 않는다.
  const parsed = extractClaudeRateLimit(rateEvent(0.90, 0.30, { resetsAt: fiveResetSec, weeklyResetsAt: weeklyResetSec }));
  assert.ok(Math.abs(parsed.fiveHour.remaining - 0.10) < 1e-9);
  assert.ok(Math.abs(parsed.weekly.remaining - 0.70) < 1e-9);
  recordClaudeRateLimit(runtimeDir, rateEvent(0.90, 0.30, { resetsAt: fiveResetSec, weeklyResetsAt: weeklyResetSec }), { now, reserveRatio: 0.2 });
  assert.equal(claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.2 }), null);

  // 주간 한도가 18% 남으면(utilization 0.82) reserve_low 플래그가 서고 주간 reset_time까지 유지된다.
  recordClaudeRateLimit(runtimeDir, rateEvent(0.25, 0.82, { resetsAt: fiveResetSec, weeklyResetsAt: weeklyResetSec }), { now, reserveRatio: 0.2 });
  const block = claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.2 });
  assert.equal(block.status, 'reserve_low');
  assert.ok(Math.abs(block.remaining - 0.18) < 1e-9);
  assert.equal(block.recheckAt, weeklyResetSec * 1000);
  assert.match(claudeFallbackLabel(block), /^Claude CLI 주간 잔여 18% · 기존 연결 사용/);

  // 주간 리셋 시각이 지나면 플래그가 해제된다.
  assert.equal(claudeQuotaBlock(runtimeDir, { now: weeklyResetSec * 1000 + 1, reserveRatio: 0.2 }), null);
});

test('reactive rate limit rejection blocks Claude CLI until resetsAt and clears after a successful run', t => {
  const runtimeDir = tempDir(t);
  const now = 1_794_400_000_000;
  const resetAt = now + 1_800_000;
  const until = rememberClaudeExhausted(runtimeDir, { now, resetAt, message: 'rate limit exceeded' });
  assert.equal(until, resetAt);
  assert.equal(claudeQuotaBlock(runtimeDir, { now })?.status, 'exhausted');
  forgetClaudeExhausted(runtimeDir);
  assert.equal(claudeQuotaBlock(runtimeDir, { now }), null);
  // resetAt이 없으면 첫 실패는 5분 뒤 재확인한다.
  assert.equal(rememberClaudeExhausted(runtimeDir, { now, message: '429' }), now + CLAUDE_RETRY_MS);
  assert.equal(classifyClaudeError(new Error('Hit your usage limit (429)')), 'exhausted');
  assert.equal(classifyClaudeError(new Error('Please run claude auth login')), 'logged_out');
  // 2026-12-07에 만료된 로그인이 '오류'로 분류돼 인계 표시에 원인이 드러나지 않았다.
  assert.equal(classifyClaudeError(new Error('Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again')), 'logged_out');
  assert.equal(classifyClaudeError(new Error('proxy could not authenticate the TLS certificate; run gh auth login for GitHub')), 'failed');
  assert.equal(classifyClaudeError(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })), 'missing');
});

test('createClaudeCliFirst uses Claude CLI first, records weekly usage, and hands off to Pi (Copilot/API) once below 20%', async t => {
  const runtimeDir = tempDir(t);
  const events = [];
  const calls = [];
  let clock = 1_794_400_000_000;
  const weeklyResetSec = Math.floor((clock + 2 * 86_400_000) / 1000);
  let nextRate = rateEvent(0.30, 0.81, { weeklyResetsAt: weeklyResetSec });

  const claudeCli = createClaudeCliFirst({
    enabled: true,
    exe: () => 'claude.exe',
    runtimeDir,
    provider: 'anthropic',
    worker: { id: 'w1', model: 'claude-fable-5-2', thinkingLevel: 'high' },
    project: { id: 'p1', path: runtimeDir },
    tools: [],
    getPromptText: () => 'prompt',
    connectionLabel: 'Claude 연결',
    emit: (type, data) => events.push({ type, ...data }),
    reserveRatio: 0.2,
    now: () => clock,
    runImpl: async input => {
      calls.push(input);
      input.onRateLimit(nextRate);
      input.onEvent({ type: 'output', delta: '구현 완료' });
      return { text: '구현 완료', sessionId: '11111111-1111-1111-1111-111111111111', usage: { input_tokens: 100, output_tokens: 20 } };
    },
  });

  // 1회차: 아직 기록이 없으므로 Claude CLI로 실행되고, 끝난 뒤 주간 잔여 19%가 기록된다.
  const first = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '기능 구현해 줘' });
  assert.equal(first.completion.type, 'run_finished');
  assert.equal(first.completion.data.text, '구현 완료');
  assert.equal(calls.length, 1);
  assert.equal(events.find(e => e.type === 'route').label, 'Claude CLI 구독 · claude-fable-5-2 · 주간 19%');

  // 2회차: 주간 잔여 19% (< 20%) 플래그가 서 있어 CLI를 부르지 않고 바로 Pi 세션으로 인계한다.
  const second = await claudeCli.run({ runId: 'r2', taskId: 't2', message: '테스트 추가해 줘' });
  assert.equal(second.completion, undefined);
  assert.equal(calls.length, 1);
  assert.match(second.message, /기능 구현해 줘/);
  assert.ok(second.message.endsWith('Instruction:\n테스트 추가해 줘'));
  claudeCli.servedBy('Copilot 경유');
  const routeEvents = events.filter(e => e.type === 'route');
  assert.match(routeEvents.at(-1).label, /^Claude CLI 주간 잔여 19% · 기존 연결 사용 · .+ → Copilot 경유$/);
  assert.equal(claudeRouteLabel({ status: 'ok', model: 'claude-fable-5-2', weeklyRemaining: 0.65 }), 'Claude CLI 구독 · claude-fable-5-2 · 주간 65%');
});

test('createClaudeCliFirst falls back immediately when Claude CLI fails with a rate limit error', async t => {
  const runtimeDir = tempDir(t);
  const events = [];
  const claudeCli = createClaudeCliFirst({
    enabled: true,
    exe: () => 'claude.exe',
    runtimeDir,
    provider: 'anthropic',
    worker: { id: 'w1', model: 'claude-fable-5-2', thinkingLevel: 'high' },
    project: { id: 'p1', path: runtimeDir },
    tools: [],
    getPromptText: () => 'prompt',
    connectionLabel: 'Claude 연결',
    emit: (type, data) => events.push({ type, ...data }),
    runImpl: async () => { throw new Error('429 rate limit exceeded'); },
  });

  const outcome = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '설계 검토' });
  assert.equal(outcome.completion, undefined);
  assert.equal(outcome.message, '설계 검토');
  assert.match(events.find(e => e.type === 'route').label, /^Claude CLI 한도 소진 · 기존 연결 사용/);
});

test('Claude quota tracks model-specific weekly windows (seven_day_overage_included / seven_day_fable) without blocking unrelated models, and applies TTL when resetAt is missing', t => {
  const runtimeDir = tempDir(t);
  const now = 1_796_873_600_000;
  const resetSec = Math.floor((now + 4 * 86_400_000) / 1000);
  const event = {
    status: 'allowed_warning',
    resetsAt: resetSec,
    rateLimitType: 'seven_day_overage_included',
    utilization: 0.84,
    unifiedWindows: {
      five_hour: { utilization: 0.55, resetsAt: Math.floor((now + 3_600_000) / 1000) },
      seven_day: { utilization: 0.42, resetsAt: resetSec },
      seven_day_overage_included: { utilization: 0.84, resetsAt: resetSec },
    },
  };
  const extracted = extractClaudeRateLimit(event);
  assert.ok(Math.abs(extracted.weekly.remaining - 0.16) < 1e-9);
  assert.ok(Math.abs(extracted.weeklyWindows.seven_day.remaining - 0.58) < 1e-9);
  assert.ok(Math.abs(extracted.weeklyWindows.seven_day_overage_included.remaining - 0.16) < 1e-9);

  recordClaudeRateLimit(runtimeDir, event, { now, reserveRatio: 0.2, model: 'claude-fable-5-2' });
  // Fable 모델과 모델 미지정 조회는 16% 잔여로 차단된다.
  const fableBlock = claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.2, model: 'claude-fable-5-2' });
  assert.equal(fableBlock?.status, 'reserve_low');
  assert.ok(Math.abs(fableBlock.remaining - 0.16) < 1e-9);
  assert.equal(fableBlock.windowKey, 'seven_day_overage_included@fable');
  // 다른 모델 계열(Sonnet)은 Fable에서 관측된 하위 창 때문에 막히지 않는다(seven_day는 58% 잔여).
  assert.equal(claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.2, model: 'claude-sonnet-4-6' }), null);
  assert.ok(Math.abs(readClaudeQuotaSummary(runtimeDir, { now, model: 'claude-sonnet-4-6' }).weeklyRemaining - 0.58) < 1e-9);
  // Sonnet 실행이 같은 키(seven_day_overage_included)를 기록해도 Fable의 가드를 덮어쓰지 않는다.
  recordClaudeRateLimit(runtimeDir, {
    status: 'allowed',
    rateLimitType: 'seven_day_overage_included',
    utilization: 0.20,
    resetsAt: resetSec,
  }, { now: now + 1000, reserveRatio: 0.2, model: 'claude-sonnet-4-6' });
  assert.equal(claudeQuotaBlock(runtimeDir, { now: now + 1000, reserveRatio: 0.2, model: 'claude-fable-5-2' })?.status, 'reserve_low');
  assert.equal(claudeQuotaBlock(runtimeDir, { now: now + 1000, reserveRatio: 0.2, model: 'claude-sonnet-4-6' }), null);

  // resetAt 없는 창은 1시간 TTL 뒤 자동 만료돼 영구 차단되지 않으며, seven_day 없는 Fable 이벤트가 Sonnet을 막지 않는다.
  const noResetDir = tempDir(t);
  recordClaudeRateLimit(noResetDir, {
    status: 'allowed_warning',
    rateLimitType: 'seven_day_fable',
    utilization: 0.9,
  }, { now, reserveRatio: 0.2, model: 'claude-fable-5-2' });
  assert.equal(claudeQuotaBlock(noResetDir, { now: now + 1000, reserveRatio: 0.2, model: 'claude-fable-5-2' })?.status, 'reserve_low');
  assert.equal(claudeQuotaBlock(noResetDir, { now: now + 1000, reserveRatio: 0.2, model: 'claude-sonnet-4-6' }), null);
  assert.equal(claudeQuotaBlock(noResetDir, { now: now + CLAUDE_RECHECK_MS + 1, reserveRatio: 0.2, model: 'claude-fable-5-2' }), null);
});

test('read-claude parses CLI /usage JSON, handles year rollover & DST, puts tightest weekly second, and never leaks raw stdout in errors', async t => {
  const decNow = new Date('2026-12-30T14:00:00.000Z'); // 2026-12-30 23:00 KST
  // 연도 경계: 12월 말에 관측한 Jan 3는 다음 해(2027)로 해석된다.
  assert.equal(parseResetText('Jan 3, 6am (Asia/Seoul)', { now: decNow }), '2027-01-02T21:00:00.000Z');
  // 날짜 생략: 관측 시각(23:00 KST)보다 이른 2:20am은 다음 날로 해석된다.
  assert.equal(parseResetText('2:20am (Asia/Seoul)', { now: decNow }), '2026-12-30T17:20:00.000Z');
  // 서머타임 지역(America/Los_Angeles): 7월은 PDT(UTC-7).
  assert.equal(parseResetText('Jul 10, 9:30am (America/Los_Angeles)', { now: new Date('2026-07-05T12:00:00.000Z') }), '2026-07-10T16:30:00.000Z');
  // 이미 몇 분 전에 지난 같은 해 재설정 시각은 1년 뒤로 밀지 않는다.
  assert.equal(parseResetText('Dec 10, 2:00pm (Asia/Seoul)', { now: new Date('2026-12-10T05:10:00.000Z') }), '2026-12-10T05:00:00.000Z');

  const sampleStdout = JSON.stringify({
    type: 'result',
    is_error: false,
    result: [
      'You are currently using your subscription to power your Claude Code usage',
      '',
      'Current session: 63% used · resets Dec 10, 2:20pm (Asia/Seoul)',
      'Current week (all models): 43% used · resets Dec 14, 6am (Asia/Seoul)',
      'Current week (Fable): 84% used · resets Dec 14, 6am (Asia/Seoul)',
    ].join('\n'),
  });
  const fixedNow = new Date('2026-12-10T03:00:00.000Z');
  const parsed = parseClaudeUsageResult(sampleStdout, { now: fixedNow });
  assert.equal(parsed.ok, true);
  // 작업 표시줄 2줄에 가장 빡빡한 Fable 주간이 둘째로 올라온다.
  assert.deepEqual(parsed.windows.map(w => [w.label, w.usedPercent]), [
    ['5시간', 63],
    ['Fable 주간', 84],
    ['주간', 43],
  ]);
  assert.equal(parsed.windows[0].resetAt, '2026-12-10T05:20:00.000Z');
  assert.equal(parsed.windows[1].resetAt, '2026-12-13T21:00:00.000Z');

  const receipt = buildClaudeUsageReceipt(parsed.windows, { now: fixedNow });
  assert.equal(receipt.source, 'claude_cli_usage');
  assert.equal(receipt.detail, '5시간 63% · Fable 주간 84% · 주간 43%');

  // 계정 정보가 섞인 실패 출력은 오류 문구에 노출하지 않는다.
  const secretErr = parseClaudeUsageResult(JSON.stringify({ is_error: true, result: 'account user@secret.test failed unexpectedly' }));
  assert.equal(secretErr.ok, false);
  assert.equal(secretErr.message.includes('user@secret.test'), false);
  const shapeChanged = parseClaudeUsageResult(JSON.stringify({ is_error: false, result: 'unexpected format user@secret.test' }));
  assert.equal(shapeChanged.ok, false);
  assert.match(shapeChanged.message, /no windows found/);
  assert.equal(shapeChanged.message.includes('user@secret.test'), false);

  const dir = tempDir(t);
  const dest = path.join(dir, 'usage-claude.json');
  const wrote = await readClaudeUsageToFile(dest, { exe: 'claude.exe', now: () => fixedNow, probe: async () => parsed });
  assert.equal(wrote.ok, true);
  assert.equal(wrote.exitCode, EXIT_OK);
  assert.deepEqual(fs.readdirSync(dir), ['usage-claude.json']);
  assert.equal((await readClaudeUsageToFile(dest, { exe: null })).exitCode, EXIT_MISSING);
  assert.equal((await readClaudeUsageToFile(dest, { exe: 'claude.exe', probe: async () => ({ ok: false, reason: 'logged_out', message: 'login' }) })).exitCode, EXIT_NEEDS_LOGIN);
  assert.equal((await readClaudeUsageToFile(dest, { exe: 'claude.exe', probe: async () => ({ ok: false, reason: 'failed', message: 'err' }) })).exitCode, EXIT_ERROR);
});

test('claudeApiFallbackBlocked matches only Anthropic Fable models at xhigh or max effort', () => {
  for (const input of [
    { provider: 'anthropic', model: 'claude-fable-5-2', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude-fable-5-2', thinking: 'max' },
    { provider: 'anthropic', model: 'claude-fable-5.2', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'anthropic/claude-fable-5-2', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude/claude-fable-5-2', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'CLAUDE-FABLE-5-2', thinking: 'XHIGH' },
    { provider: 'anthropic', model: 'claude-fable-5', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude-fable-5-1', thinking: 'max' },
  ]) {
    assert.equal(claudeApiFallbackBlocked(input), true, JSON.stringify(input));
  }

  for (const input of [
    { provider: 'anthropic', model: 'claude-fable-5-2', thinking: 'high' },
    { provider: 'anthropic', model: 'claude-fable-5-2', thinking: 'medium' },
    { provider: 'anthropic', model: 'claude-fable-5-2', thinking: undefined },
    { provider: 'anthropic', model: 'claude-fablex', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude-opus-5-5', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude-opus-5-5', thinking: 'high' },
    { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude-opus-5-6', thinking: 'high' },
    { provider: 'anthropic', model: 'claude-opus-5-6', thinking: 'xhigh' },
    { provider: 'anthropic', model: 'claude-opus-5-6', thinking: 'max' },
    { provider: 'anthropic', model: 'claude-sonnet-5-6', thinking: 'medium' },
    { provider: 'anthropic', model: 'claude-sonnet-5-6', thinking: 'xhigh' },
    { provider: 'github-copilot', model: 'claude-fable-5-2', thinking: 'xhigh' },
    { provider: 'google-vertex', model: 'gemini-4-neon', thinking: 'xhigh' },
  ]) {
    assert.equal(claudeApiFallbackBlocked(input), false, JSON.stringify(input));
  }

  const label = claudeFallbackBlockedLabel({ status: 'reserve_low', remaining: 0.04 });
  assert.equal(label, 'Claude CLI 주간 잔여 4% · 유료 API 폴백 차단');
  const err = claudeFallbackBlockedError({ status: 'exhausted', message: '429 rate limit' }, { model: 'claude-fable-5-2', thinking: 'xhigh' });
  assert.match(err, /Claude CLI 한도 소진 · 유료 API 폴백 차단 \[claude-fable-5-2 xhigh\]/);
  assert.match(err, /유료 Anthropic API 자동 폴백이 차단되었습니다/);
  assert.match(err, /claude-opus-5-6\(high\) 등 하위 모델로 낮추거나/);
});

test('createClaudeCliFirst blocks paid Anthropic API fallback for Claude Fable 5.2 xhigh across quota and CLI failure paths', async t => {
  const now = 1_797_000_000_000;
  const weeklyResetSec = Math.floor((now + 2 * 86_400_000) / 1000);

  // 1) 주간 예비율(0.05) 미만(reserve_low): CLI 미호출, Pi 세션 미호출(run_failed 반환), servedBy 무시, piTookOver=false 유지
  {
    const runtimeDir = tempDir(t);
    recordClaudeRateLimit(runtimeDir, rateEvent(0.20, 0.96, { weeklyResetsAt: weeklyResetSec }), { now, reserveRatio: 0.05, model: 'claude-fable-5-2' });
    const events = [], traces = [];
    let cliCalls = 0, piCalls = 0;
    const claudeCli = createClaudeCliFirst({
      enabled: true,
      exe: () => 'claude.exe',
      runtimeDir,
      provider: 'anthropic',
      worker: { id: 'w-fable', model: 'claude-fable-5-2', thinkingLevel: 'xhigh' },
      project: { id: 'p1', path: runtimeDir },
      tools: [],
      getPromptText: () => 'prompt',
      connectionLabel: 'Claude 연결',
      emit: (type, data) => events.push({ type, ...data }),
      trace: (name, data, level) => traces.push({ name, data, level }),
      reserveRatio: 0.05,
      now: () => now,
      runImpl: async () => { cliCalls++; return { text: 'ok' }; },
    });

    const first = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '고난도 설계 검토' });
    if (!first.completion) piCalls++;
    assert.equal(cliCalls, 0);
    assert.equal(piCalls, 0, 'worker must never fall through to Pi/Anthropic API');
    assert.equal(first.completion.type, 'run_failed');
    assert.match(first.completion.data.error, /Claude CLI 주간 잔여 4% · 유료 API 폴백 차단/);
    assert.match(first.completion.data.error, /유료 Anthropic API 자동 폴백이 차단되었습니다/);
    const route = events.find(e => e.type === 'route');
    assert.equal(route.via, 'blocked');
    assert.doesNotMatch(route.label, /기존 연결 사용/);
    assert.equal(traces.some(entry => entry.name === 'claude_cli.fallback_blocked'), true);
    assert.equal(traces.some(entry => entry.name === 'claude_cli.fallback'), false);

    // 차단 후 servedBy가 호출되어도 경로 라벨을 덮어쓰지 않는다.
    const routeCount = events.filter(e => e.type === 'route').length;
    claudeCli.servedBy('Claude 연결');
    assert.equal(events.filter(e => e.type === 'route').length, routeCount);

    // piTookOver가 false로 남아 이어지는 실행(continuation)도 Pi로 우회하지 않고 CLI 경로(및 가드)를 거친다.
    const next = await claudeCli.run({ runId: 'r2', taskId: 't2', continuation: true, message: '후속 지시' });
    assert.equal(next.completion?.type, 'run_failed');
    assert.equal(cliCalls, 0);
  }

  // 2) 실행 도중 도구 실행·파일 수정·부분 출력 후 429 한도 소진: 한도 기록은 남기고, 도구 실행/수정 경고·부분 출력 보존 + 폴백 차단
  {
    const runtimeDir = tempDir(t);
    const events = [];
    const claudeCli = createClaudeCliFirst({
      enabled: true,
      exe: () => 'claude.exe',
      runtimeDir,
      provider: 'anthropic',
      worker: { id: 'w-fable', model: 'claude-fable-5-2', thinkingLevel: 'xhigh' },
      project: { id: 'p1', path: runtimeDir },
      tools: [],
      getPromptText: () => 'prompt',
      connectionLabel: 'Claude 연결',
      emit: (type, data) => events.push({ type, ...data }),
      reserveRatio: 0.05,
      now: () => now,
      runImpl: async input => {
        input.onEvent({ type: 'tool_start', name: 'Edit', args: { file_path: 'a.mjs' } });
        input.onEvent({ type: 'tool_end', name: 'Edit', isError: false });
        input.onEvent({ type: 'output', delta: '부분 분석 내용' });
        throw new Error('Hit your usage limit (429)');
      },
    });

    const outcome = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '분석' });
    assert.equal(outcome.completion?.type, 'run_failed');
    assert.equal(outcome.completion.data.text, '부분 분석 내용');
    assert.match(outcome.completion.data.error, /Claude CLI 한도 소진 · 유료 API 폴백 차단/);
    assert.match(outcome.completion.data.error, /중단 전 도구 1회 실행\(파일 수정 포함\)/);
    assert.equal(claudeQuotaBlock(runtimeDir, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.status, 'exhausted');
    const outputs = events.filter(e => e.type === 'output').map(e => e.delta).join('');
    assert.match(outputs, /유료 API 폴백 차단/);
    assert.doesNotMatch(outputs, /기존 연결 사용/);
  }

  // 3) max 수준·실행 파일 없음(missing)·로그인 만료(logged_out)·일반 오류(failed)도 모두 차단하고, 취소(AbortError)는 cancelled 유지
  for (const [label, opts, expectType, expectPattern] of [
    ['max exhausted', { exe: () => 'claude.exe', worker: { id: 'w-fable-max', model: 'claude-fable-5-2', thinkingLevel: 'max' }, runImpl: async () => { throw new Error('429 rate limit'); } }, 'run_failed', /Claude CLI 한도 소진 · 유료 API 폴백 차단 .+ \[claude-fable-5-2 max\]/],
    ['missing', { exe: () => null }, 'run_failed', /Claude CLI 실행 파일 없음 · 유료 API 폴백 차단/],
    ['logged_out', { exe: () => 'claude.exe', runImpl: async () => { throw new Error('Please run claude auth login'); } }, 'run_failed', /Claude CLI 로그인 없음 · 유료 API 폴백 차단/],
    ['failed', { exe: () => 'claude.exe', runImpl: async () => { throw new Error('unexpected CLI crash'); } }, 'run_failed', /Claude CLI 오류 · 유료 API 폴백 차단/],
    ['cancelled', { exe: () => 'claude.exe', runImpl: async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); } }, 'cancelled', null],
  ]) {
    const runtimeDir = tempDir(t);
    const claudeCli = createClaudeCliFirst({
      enabled: true,
      runtimeDir,
      provider: 'anthropic',
      worker: { id: 'w-fable', model: 'claude-fable-5-2', thinkingLevel: 'xhigh' },
      project: { id: 'p1', path: runtimeDir },
      tools: [],
      getPromptText: () => 'prompt',
      connectionLabel: 'Claude 연결',
      emit: () => {},
      reserveRatio: 0.05,
      now: () => now,
      ...opts,
    });
    const res = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '작업' });
    assert.equal(res.completion?.type, expectType, label);
    if (expectPattern) assert.match(res.completion.data.error, expectPattern, label);
  }

  // 4) 하위 모델(Opus 5.5 xhigh/high, Opus·Sonnet 5.6)과 Fable high, 그리고 CLI 우선 비활성(enabled: false)은 기록 소진·실행 catch 모두 기존처럼 폴백 허용
  for (const [label, enabled, preBlock, worker] of [
    ['opus xhigh (quota block)', true, true, { id: 'w-opus', model: 'claude-opus-5-5', thinkingLevel: 'xhigh' }],
    ['opus xhigh (runtime throw)', true, false, { id: 'w-opus-catch', model: 'claude-opus-5-5', thinkingLevel: 'xhigh' }],
    ['opus 5.6 high (quota block)', true, true, { id: 'w-opus56', model: 'claude-opus-5-6', thinkingLevel: 'high' }],
    ['opus 5.6 xhigh (runtime throw)', true, false, { id: 'w-opus56-catch', model: 'claude-opus-5-6', thinkingLevel: 'xhigh' }],
    ['sonnet 5.6 medium (quota block)', true, true, { id: 'w-sonnet56', model: 'claude-sonnet-5-6', thinkingLevel: 'medium' }],
    ['sonnet 5.6 medium (runtime throw)', true, false, { id: 'w-sonnet56-catch', model: 'claude-sonnet-5-6', thinkingLevel: 'medium' }],
    ['fable high (runtime throw)', true, false, { id: 'w-fable-h', model: 'claude-fable-5-2', thinkingLevel: 'high' }],
    ['cli disabled', false, true, { id: 'w-disabled', model: 'claude-fable-5-2', thinkingLevel: 'xhigh' }],
  ]) {
    const runtimeDir = tempDir(t);
    if (preBlock) rememberClaudeExhausted(runtimeDir, { now, resetAt: now + 3_600_000, message: '429' });
    let runCalls = 0;
    const claudeCli = createClaudeCliFirst({
      enabled,
      exe: () => 'claude.exe',
      runtimeDir,
      provider: 'anthropic',
      worker,
      project: { id: 'p1', path: runtimeDir },
      tools: [],
      getPromptText: () => 'prompt',
      connectionLabel: 'Claude 연결',
      emit: () => {},
      reserveRatio: 0.05,
      now: () => now,
      runImpl: async () => { runCalls++; throw new Error('429 rate limit'); },
    });
    const res = await claudeCli.run({ runId: 'r1', taskId: 't1', message: '작업' });
    assert.equal(res.completion, undefined, `${label} should hand off to Pi session`);
    assert.equal(res.message, '작업', label);
    assert.equal(runCalls, enabled && !preBlock ? 1 : 0, label);
  }
});

test('createClaudeCliFirst integrates with shared handoff: delivers AGY turns once, preserves AGY trail/attempts into Pi, and forwards missed turns when CLI-first is disabled', async t => {
  const now = 1_797_100_000_000;
  const runtimeDir = tempDir(t);
  const handoff = createWorkerHandoff();
  const events = [], cliMessages = [];
  let failNext = false;

  const claudeCli = createClaudeCliFirst({
    enabled: true,
    exe: () => 'claude.exe',
    runtimeDir,
    provider: 'anthropic',
    worker: { id: 'w-shared', model: 'claude-opus-5-5', thinkingLevel: 'high' },
    project: { id: 'p1', path: runtimeDir },
    tools: [],
    getPromptText: () => 'prompt',
    getNotice: () => '[peers changed]',
    connectionLabel: 'Claude 연결',
    emit: (type, data) => events.push({ type, ...data }),
    reserveRatio: 0.05,
    now: () => now,
    handoff,
    runImpl: async input => {
      cliMessages.push(input.message);
      if (failNext) {
        input.onEvent({ type: 'tool_start', name: 'Edit', args: { file_path: 'b.mjs' } });
        input.onEvent({ type: 'output', delta: 'CLI 중간 출력' });
        throw new Error('unexpected CLI crash');
      }
      return { text: 'CLI 두 번째 답', sessionId: '22222222-2222-2222-2222-222222222222' };
    },
  });

  // 1회차: AGY가 답한 앞 실행이 공유 handoff에 쌓인 상태에서 2회차(CLI)는 공지 + AGY 앞 실행을 받아 성공하고, 성공 후 CLI 수신 완료로 기록된다.
  handoff.begin();
  handoff.answered('agy', '첫째 지시', 'AGY 첫째 답');
  handoff.begin();
  handoff.stopped('agy', { status: 'five_hour_low', remaining: 0.04 }, { toolSteps: 0, label: 'AGY 5시간 잔여 4% · Claude CLI로 넘김' });
  const okRun = await claudeCli.run({ runId: 'r2', taskId: 't2', message: '둘째 지시' });
  assert.equal(okRun.completion?.type, 'run_finished');
  assert.match(cliMessages[0], /^\[peers changed\]\n\nAn earlier run on this worker/);
  assert.match(cliMessages[0], /Its instruction was:\n첫째 지시\n\nIts final answer was:\nAGY 첫째 답/);
  assert.ok(cliMessages[0].endsWith('Instruction:\n둘째 지시'));
  assert.equal(events.filter(e => e.type === 'route').at(-1).label, 'AGY 5시간 잔여 4% · Claude CLI로 넘김 → Claude CLI 구독 · claude-opus-5-5');

  // 3회차: AGY가 도구를 쓰다 멈추고 CLI도 도구를 쓰다 실패하면, Pi 지시에 앞 두 턴(AGY+CLI)과 두 시도가 순서대로 실리고 trail이 이어진다.
  failNext = true;
  handoff.begin();
  handoff.stopped('agy', { status: 'timeout', message: 'AGY 응답 지연' }, { toolSteps: 2, label: 'AGY 응답 지연 · Claude CLI로 넘김' });
  const toPi = await claudeCli.run({ runId: 'r3', taskId: 't3', message: '셋째 지시' });
  assert.equal(toPi.completion, undefined);
  // 2회차에서 AGY 턴은 CLI가 이미 받았으므로 3회차 CLI 입력에는 AGY 턴이 다시 붙지 않고 AGY 시도만 붙는다.
  assert.doesNotMatch(cliMessages[1], /AGY 첫째 답/);
  assert.match(cliMessages[1], /AGY 응답 지연/);
  // Pi 지시에는 1·2회차 답과 AGY·CLI 두 시도가 순서대로 들어간다.
  assert.match(toPi.message, /AGY 첫째 답[\s\S]+CLI 두 번째 답[\s\S]+AGY 응답 지연[\s\S]+unexpected CLI crash/);
  assert.ok(toPi.message.endsWith('Instruction:\n셋째 지시'));
  assert.equal(events.filter(e => e.type === 'route').at(-1).label, 'AGY 응답 지연 · Claude CLI로 넘김 → Claude CLI 오류 · 기존 연결 사용 → Claude 연결');
  assert.ok(events.filter(e => e.type === 'output').some(e => e.delta === '\n\n---\nAGY 응답 지연 · Claude CLI로 넘김 → Claude CLI 오류 · 기존 연결 사용 → Claude 연결\n\n'));
  claudeCli.servedBy('Anthropic API 경유');
  assert.equal(events.filter(e => e.type === 'route').at(-1).label, 'AGY 응답 지연 · Claude CLI로 넘김 → Claude CLI 오류 · 기존 연결 사용 → Anthropic API 경유');

  // CLI 우선이 꺼져 있어도(enabled: false) 공유 handoff에 남은 AGY 앞 실행은 Pi 지시에 빠지지 않는다.
  const disabledHandoff = createWorkerHandoff();
  disabledHandoff.begin();
  disabledHandoff.answered('agy', 'AGY 선행 지시', 'AGY 선행 답');
  const disabledCli = createClaudeCliFirst({
    enabled: false,
    exe: () => 'claude.exe',
    runtimeDir,
    provider: 'anthropic',
    worker: { id: 'w-off', model: 'claude-opus-5-5', thinkingLevel: 'high' },
    project: { id: 'p1', path: runtimeDir },
    tools: [],
    getPromptText: () => 'prompt',
    connectionLabel: 'Claude 연결',
    emit: () => {},
    handoff: disabledHandoff,
  });
  disabledHandoff.begin();
  const passthrough = await disabledCli.run({ runId: 'r4', taskId: 't4', message: '후속 작업' });
  assert.equal(passthrough.completion, undefined);
  assert.match(passthrough.message, /Its instruction was:\nAGY 선행 지시\n\nIts final answer was:\nAGY 선행 답/);
  assert.ok(passthrough.message.endsWith('Instruction:\n후속 작업'));
});

test('Fable model-scoped rejection and legacy poisoned claude-quota.json do not block Opus 5.5 when seven_day and five_hour are healthy', t => {
  const now = 1_797_000_000_000;
  const weeklyReset = now + 3 * 86_400_000;
  const fiveHourReset = now + 3_600_000;

  // 1) Fable 전용 창(seven_day_overage_included) 거절 시 exhaustedByFamily.fable만 막히고 Opus 5.5는 통과한다.
  const dir = tempDir(t);
  const saved = recordClaudeRateLimit(dir, {
    status: 'rejected',
    resetsAt: Math.floor(weeklyReset / 1000),
    rateLimitType: 'seven_day_overage_included',
    utilization: 1,
    unifiedWindows: {
      five_hour: { utilization: 0.82, resetsAt: Math.floor(fiveHourReset / 1000) },
      seven_day: { utilization: 0.54, resetsAt: Math.floor(weeklyReset / 1000) },
      seven_day_overage_included: { utilization: 1, resetsAt: Math.floor(weeklyReset / 1000) },
    },
  }, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' });
  assert.equal(saved.exhaustedUntil, undefined, 'model-scoped rejection must not poison global exhaustedUntil');
  assert.equal(saved.modelExhaustedUntil, weeklyReset);
  assert.equal(claudeQuotaBlock(dir, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.status, 'reserve_low');
  assert.equal(claudeQuotaBlock(dir, { now, reserveRatio: 0.05, model: 'claude-opus-5-5' }), null);

  // rememberClaudeExhausted(model: fable)도 전역 소진이 아니면 fable만 기록하고 opus를 막지 않는다.
  rememberClaudeExhausted(dir, { now, resetAt: weeklyReset, message: '429 fable limit', model: 'claude-fable-5-2' });
  assert.equal(claudeQuotaBlock(dir, { now, reserveRatio: 0.05, model: 'claude-opus-5-5' }), null);
  forgetClaudeExhausted(dir, { model: 'claude-opus-5-5' });
  assert.equal(claudeQuotaBlock(dir, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.status, 'reserve_low');

  // 2) 구버전이 남긴 claude-quota.json(전역 exhaustedUntil + limitingWeeklyKey: seven_day_overage_included@fable + seven_day 46% / fiveHour 18%)에서도 Opus 5.5는 막히지 않는다.
  const legacyDir = tempDir(t);
  fs.writeFileSync(path.join(legacyDir, 'claude-quota.json'), JSON.stringify({
    weekly: { utilization: 1, remaining: 0, resetAt: weeklyReset, observedAt: now - 60_000, model: 'claude-fable-5-2' },
    weeklyWindows: {
      seven_day: { utilization: 0.54, remaining: 0.46, resetAt: weeklyReset, observedAt: now - 60_000 },
      'seven_day_overage_included@fable': { utilization: 1, remaining: 0, resetAt: weeklyReset, observedAt: now - 60_000, model: 'claude-fable-5-2' },
    },
    limitingWeeklyKey: 'seven_day_overage_included@fable',
    fiveHour: { utilization: 0.82, remaining: 0.18, resetAt: fiveHourReset },
    checkedAt: now - 60_000,
    reserveRatio: 0.05,
    belowReserve: true,
    reserveRecheckAt: weeklyReset,
    strikes: 2,
    exhaustedUntil: weeklyReset,
    exhaustedAt: new Date(now - 60_000).toISOString(),
    exhaustedMessage: 'legacy fable 429',
  }));
  assert.equal(claudeQuotaBlock(legacyDir, { now, reserveRatio: 0.05, model: 'claude-opus-5-5' }), null);
  assert.equal(claudeQuotaBlock(legacyDir, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.status, 'reserve_low');

  // 이어서 Opus의 정상 rate_limit_event가 기록되면 구버전 exhaustedUntil이 exhaustedByFamily.fable로 이관되고 전역 strikes/exhausted*가 정리된다.
  const migrated = recordClaudeRateLimit(legacyDir, rateEvent(0.82, 0.55, {
    resetsAt: Math.floor(fiveHourReset / 1000),
    weeklyResetsAt: Math.floor(weeklyReset / 1000),
  }), { now: now + 1000, reserveRatio: 0.05, model: 'claude-opus-5-5' });
  assert.equal(migrated.exhaustedUntil, undefined);
  assert.equal(migrated.strikes, undefined);
  assert.equal(migrated.exhaustedMessage, undefined);
  assert.equal(migrated.exhaustedByFamily?.fable?.until, weeklyReset);
  assert.equal(claudeQuotaBlock(legacyDir, { now: now + 1000, reserveRatio: 0.05, model: 'claude-opus-5-5' }), null);
  assert.equal(claudeQuotaBlock(legacyDir, { now: now + 1000, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.status, 'reserve_low');

  // 3) 주간 예비율 차단이 없는 순수 exhaustedByFamily 분기: fable 소진은 exhausted@fable만 막고 opus를 통과시키며, opus forget이 fable을 지우지 않고, 만료 경계(until===now)에서 풀린다.
  const familyDir = tempDir(t);
  const firstUntil = rememberClaudeExhausted(familyDir, { now, message: '429 fable only', model: 'claude-fable-5-2' });
  assert.equal(firstUntil, now + CLAUDE_RETRY_MS);
  const famBlock = claudeQuotaBlock(familyDir, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' });
  assert.equal(famBlock?.status, 'exhausted');
  assert.equal(famBlock?.windowKey, 'exhausted@fable');
  assert.equal(claudeQuotaBlock(familyDir, { now, reserveRatio: 0.05, model: 'claude-opus-5-5' }), null);
  assert.equal(claudeQuotaBlock(familyDir, { now: firstUntil, reserveRatio: 0.05, model: 'claude-fable-5-2' }), null, 'until === now expires');
  // 두 번째 strike는 1시간(CLAUDE_RECHECK_MS)로 늘어난다.
  const secondUntil = rememberClaudeExhausted(familyDir, { now: firstUntil + 1, message: '429 fable again', model: 'claude-fable-5-2' });
  assert.equal(secondUntil, firstUntil + 1 + CLAUDE_RECHECK_MS);
  forgetClaudeExhausted(familyDir, { model: 'claude-opus-5-5' });
  assert.equal(claudeQuotaBlock(familyDir, { now: firstUntil + 2, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.windowKey, 'exhausted@fable');
  // 반대 방향: opus 소진도 fable·sonnet을 막지 않는다.
  rememberClaudeExhausted(familyDir, { now: firstUntil + 2, resetAt: weeklyReset, message: '429 opus', model: 'claude-opus-5-5' });
  assert.equal(claudeQuotaBlock(familyDir, { now: firstUntil + 3, reserveRatio: 0.05, model: 'claude-opus-5-5' })?.windowKey, 'exhausted@opus');
  assert.equal(claudeQuotaBlock(familyDir, { now: firstUntil + 3, reserveRatio: 0.05, model: 'claude-sonnet-5-5' }), null);

  // 4) 새 코드가 기록한 전역 소진(exhaustedScope: 'global')은 limitingWeeklyKey가 @fable이고 fiveHour가 살아 있어도 legacy로 오판·우회되지 않는다.
  const globalDir = tempDir(t);
  recordClaudeRateLimit(globalDir, {
    status: 'allowed',
    unifiedWindows: {
      five_hour: { utilization: 0.40, resetsAt: Math.floor(fiveHourReset / 1000) },
      seven_day: { utilization: 0.54, resetsAt: Math.floor(weeklyReset / 1000) },
      seven_day_overage_included: { utilization: 0.85, resetsAt: Math.floor(weeklyReset / 1000) },
    },
  }, { now, reserveRatio: 0.05, model: 'claude-fable-5-2' });
  recordClaudeRateLimit(globalDir, {
    status: 'rejected',
    resetsAt: Math.floor(fiveHourReset / 1000),
    rateLimitType: 'five_hour',
  }, { now: now + 1000, reserveRatio: 0.05, model: 'claude-fable-5-2' });
  const rawGlobal = JSON.parse(fs.readFileSync(path.join(globalDir, 'claude-quota.json'), 'utf8'));
  assert.equal(rawGlobal.exhaustedScope, 'global');
  assert.equal(rawGlobal.limitingWeeklyKey, 'seven_day_overage_included@fable');
  assert.equal(claudeQuotaBlock(globalDir, { now: now + 2000, reserveRatio: 0.05, model: 'claude-opus-5-5' })?.status, 'exhausted');
  assert.equal(claudeQuotaBlock(globalDir, { now: now + 2000, reserveRatio: 0.05, model: 'claude-fable-5-2' })?.status, 'exhausted');
});
