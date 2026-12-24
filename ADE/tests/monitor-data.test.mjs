import test from 'node:test';
import assert from 'node:assert/strict';
import * as monitorData from '../public/monitor-data.js';
import * as monitorIcons from '../public/monitor-icons.js';
import {
  displayText,
  visibleEvents,
  threadEra,
  threadRowTime,
  threadSummaryParts,
  sessionElapsed,
  sessionDurationLong,
  sessionWait,
  toolGroups,
  toolPreview,
  toolActivityLine,
} from '../public/monitor-data.js';

test('retired dead helpers are absent from monitor-data.js and monitor-icons.js', () => {
  for (const removed of ['purposeOf', 'sessionPreview', 'plainLines', 'mergeSession', 'retryHistory']) {
    assert.equal(removed in monitorData, false, removed + ' should be removed');
  }
  assert.equal('consultationMark' in monitorIcons, false, 'consultationMark should be removed');
});

test('displayText handles MCP arrays, native string content, errors, cycles and images safely', () => {
  assert.equal(displayText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(displayText({ result: { content: 'native result' } }), 'native result');
  assert.match(displayText({ error: 'failed', code: 7 }), /failed/);
  const circular = [];
  circular.push(circular);
  assert.equal(displayText(circular), '[circular]');
  const image = displayText({ type: 'image', mimeType: 'image/png', data: 'secret-binary' });
  assert.equal(image, '[image: image/png]');
  assert.doesNotMatch(image, /secret-binary/);
  assert.equal(displayText('<script>text remains text</script>'), '<script>text remains text</script>');
});

test('thread eras, row times and summary parts align on startedAt so era headings and row timestamps never disagree', () => {
  const now = new Date(2026, 10, 24, 16, 30, 0).getTime();
  const todayIso = new Date(2026, 10, 24, 15, 18, 0).toISOString();
  const todayMorningIso = new Date(2026, 10, 24, 8, 6, 0).toISOString();
  const yesterdayIso = new Date(2026, 10, 23, 11, 0, 0).toISOString();
  const threeDaysAgoIso = new Date(2026, 10, 21, 9, 0, 0).toISOString();
  const olderIso = new Date(2026, 9, 5, 9, 0, 0).toISOString();

  assert.equal(threadEra(todayIso, now), 'today');
  assert.equal(threadEra(yesterdayIso, now), 'yesterday');
  assert.equal(threadEra(threeDaysAgoIso, now), 'week');
  assert.equal(threadEra(olderIso, now), 'older');

  assert.equal(threadRowTime({ status: 'running', startedAt: new Date(now - 245000).toISOString() }, now), '4분');
  assert.equal(threadRowTime({ status: 'completed', startedAt: todayIso, endedAt: todayIso }, now), '15:18');
  assert.equal(threadRowTime({ status: 'completed', startedAt: yesterdayIso, endedAt: yesterdayIso }, now), '11. 23.');
  // 사흘 전에 시작해 오늘 고쳐진 대화/지시는 '최근 7일' 구획과 일치하게 시작 날짜(11. 21.)를 보인다(오늘 시각 08:06이 아니다).
  assert.equal(threadEra(threeDaysAgoIso, now), 'week');
  assert.equal(threadRowTime({ status: 'completed', startedAt: threeDaysAgoIso, endedAt: todayMorningIso }, now), '11. 21.');

  assert.deepEqual(
    threadSummaryParts(
      { kind: 'instruction', provider: 'gemini', opinions: 2, tasks: 2, artifacts: 3 },
      { providerLabel: id => ({ gemini: 'Gemini' })[id], projectName: 'AdeBlue' }
    ),
    ['Gemini', '의견 2', '보조 2', '결과물 3', 'AdeBlue']
  );
  assert.deepEqual(
    threadSummaryParts({ kind: 'instruction', provider: 'gpt', opinions: 0, tasks: 0, artifacts: 0 }, { providerLabel: () => 'GPT' }),
    ['GPT', '단독 실행']
  );
  assert.deepEqual(
    threadSummaryParts({ kind: 'conversation', opinions: 0, tasks: 1, artifacts: 0 }),
    ['이전 대화', '보조 1']
  );
});

test('elapsed, long duration, waiting fraction and toolGroups pair start/end events cleanly', () => {
  const now = Date.parse('2026-11-11T03:00:00Z');
  const base = { status: 'running', startedAt: new Date(now - 245000).toISOString() };
  const waiting = { ...base, status: 'waiting', waitUntil: new Date(now + 29400).toISOString() };
  const wait = sessionWait(waiting, { retry: { status: 'waiting', delayMs: 60000 } }, now);
  assert.deepEqual(wait, { seconds: 30, fraction: 0.49, kind: 'retry' });
  assert.equal(sessionWait(waiting, { pacing: { status: 'waiting', delayMs: 30000 } }, now).kind, 'pacing');
  assert.equal(sessionElapsed(base, now), '4분');
  assert.equal(sessionDurationLong(base, now), '4분 5초');

  const events = [
    { type: 'tool_start', toolCallId: 'c1', name: 'read', args: { path: 'ADE/src/server.mjs' } },
    { type: 'usage', usage: { input: 10 } },
    { type: 'tool_end', toolCallId: 'c1', name: 'read', result: { text: 'ok' } },
  ];
  assert.equal(visibleEvents({ events }).length, 2);
  const groups = toolGroups(events);
  assert.equal(groups.size, 1);
  assert.equal(toolPreview(groups.get('c1')), 'ADE/src/server.mjs');
  assert.equal(toolActivityLine(events[0]), '↳ read 실행 중 · ADE/src/server.mjs');
  assert.equal(toolActivityLine(events[2]), '↳ 도구 read 완료');
});

test('응답 탭 상태 줄: 진행 상태, 토큰 수, 실제로 답한 길', () => {
  const { responseStatusText } = monitorData;
  assert.equal(responseStatusText({ status: 'completed', tokens: 12345, route: 'AGY 구독 · gemini-4-neon-medium' }, '완료'), '완료 · 토큰 12,345 · AGY 구독 · gemini-4-neon-medium');
  assert.equal(responseStatusText({ status: 'running', tokens: 99, route: 'AGY 한도 소진 · 기존 연결 사용 → Gemini 연결' }, '진행 중'), '실시간 응답 스트리밍 중 · 맨 아래 자동 따라감 · AGY 한도 소진 · 기존 연결 사용 → Gemini 연결');
  assert.equal(responseStatusText({ status: 'failed', route: null }, '실패'), '실패');
  assert.equal(responseStatusText({ status: 'completed' }), '완료');
});