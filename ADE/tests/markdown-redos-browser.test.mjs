import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { listenSafe } from './fixtures/safe-listen.mjs';

const LIMIT_MS = 5000;
// V8은 뒤에 한글이 하나도 없으면 옛 정규식도 바로 포기한다. 모든 입력이 닫는 ** 뒤 비한글과 후행 한글을 갖는 까닭이다.
const escapes = '\\a'.repeat(30);
const closedEscapes = `**${escapes}** x 가`;
// 닫는 ** 뒤가 공백이면 marked 기본 규칙이 굵게 처리하므로 별표는 글에 남지 않는다.
const closedEscapesText = `${escapes} x 가`;
const openEscapes = `**${escapes} 가`;
const codeSpans = `**${'``A``  '.repeat(15)}** x 가`;

async function within(label, promise) {
  let timer;
  const started = performance.now();
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: ${LIMIT_MS}ms 안에 끝나지 않음`)), LIMIT_MS); }),
    ]);
    return performance.now() - started;
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const server = http.createServer(async (req, res) => {
    try {
      const name = req.url.split('?')[0].slice(1) || 'monitor.html';
      const types = { js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml' };
      const body = await fs.readFile(new URL('../public/' + name, import.meta.url));
      res.setHeader('Content-Type', (types[name.split('.').pop()] || 'text/plain') + '; charset=utf-8');
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await listenSafe(server);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.setDefaultTimeout(LIMIT_MS);
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    window.SharedWorker = undefined;
    window.EventSource = class {
      constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); }
      close() {}
    };
  });

  const at = new Date().toISOString();
  const sessions = [
    { workerId: 'w1', runId: 'r1', title: '안전한 지시', output: '# 초기 응답\n\n안전한 본문입니다.' },
    { workerId: 'w2', runId: 'r2', title: '폭발 본문 지시', output: `# 폭발 응답\n\n${closedEscapes}\n\n${openEscapes}\n\n${codeSpans}` },
  ];
  const threads = sessions.map(({ workerId, runId, title }) => ({
    id: `run:${workerId}:${runId}`, kind: 'instruction', workerId, runId, projectId: 'p0', title, status: 'running',
    provider: 'gpt', model: 'gpt-6-astra', startedAt: at, endedAt: null, children: [],
    opinions: 0, tasks: 0, artifacts: 0, unread: false, hasFailure: false,
  }));
  const state = {
    projects: [{ id: 'p0', name: 'Project 0', path: '/projects/0' }],
    workers: sessions.map(({ workerId, runId }) => ({ id: workerId, projectId: 'p0', name: workerId, provider: 'gpt', model: 'gpt-6-astra', role: 'main', status: 'running', runId, startedAt: at })),
    tasks: [], artifacts: [], providers: [{ id: 'gpt', name: 'GPT', configured: true }], seq: 1,
    capabilities: { standaloneRuntime: 1, terminal: 'ready' },
  };
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/state') return route.fulfill({ json: state });
    if (pathname === '/api/health') return route.fulfill({ json: { service: 'project-ade', standaloneRuntime: 1 } });
    if (pathname === '/api/threads') return route.fulfill({ json: { threads, counts: { all: 2, running: 2, failed: 0 }, nextCursor: null } });
    const id = decodeURIComponent(pathname.match(/^\/api\/threads\/([^/]+)$/)?.[1] ?? '');
    const index = threads.findIndex(thread => thread.id === id);
    if (index < 0) return route.fulfill({ json: { ok: true } });
    const thread = threads[index], { output } = sessions[index];
    return route.fulfill({
      json: {
        requestedId: id, thread, conversation: { key: 'conv-' + index, title: thread.title },
        participants: [{ ...thread, role: 'director', instruction: '지시 원문', output, files: [], interventions: [], toolCount: 0, events: [] }],
        artifacts: [], messages: [{ role: 'user', text: thread.title, at }, { role: 'assistant', text: output, at }],
      },
    });
  });

  return {
    page,
    errors,
    url: `http://127.0.0.1:${server.address().port}`,
    emit: event => page.evaluate(e => window.events.onmessage({ data: JSON.stringify(e) }), event),
  };
}

const streamHas = (page, text) => page.waitForFunction(
  expected => document.querySelector('#session-reader .run-output-stream')?.textContent.includes(expected), text);

async function assertTabsRespond(page, label) {
  const elapsed = await within(`${label} 뒤 화면 응답`, page.evaluate(() => 1));
  for (const tab of ['tools', 'response']) {
    await within(`${label} 뒤 ${tab} 탭 클릭`, page.locator(`#session-reader .r-tab[data-tab="${tab}"]`).click());
    await within(`${label} 뒤 ${tab} 탭 전환`, page.waitForFunction(
      name => document.querySelector('#session-reader .r-tab.active')?.dataset.tab === name, tab));
  }
  return elapsed;
}

test('markdownHTML renders catastrophic-backtracking inputs within the time limit and keeps their text', async t => {
  const { page, url } = await fixture(t);
  await page.goto(url + '/monitor.html');
  await page.evaluate(async () => { window.renderMarkdown = (await import('/markdown.js')).markdownHTML; });

  const cases = [
    ['닫힌 ** 안 이스케이프 반복', closedEscapes, { text: closedEscapesText, strong: 1, codes: 0 }],
    ['닫히지 않은 ** 안 이스케이프 반복', openEscapes, { text: openEscapes, strong: 0, codes: 0 }],
    ['이중 백틱 코드 반복', codeSpans, { text: `**${'A  '.repeat(15)}** x 가`, strong: 0, codes: 15 }],
  ];
  for (const [name, source, expected] of cases) {
    let result;
    await within(name, page.evaluate(input => {
      const started = performance.now();
      const html = window.renderMarkdown(input);
      const ms = performance.now() - started;
      const box = document.createElement('div');
      box.innerHTML = html;
      return { ms, text: box.textContent.trim(), strong: box.querySelectorAll('strong').length, codes: box.querySelectorAll('code').length };
    }, source).then(value => { result = value; }));
    t.diagnostic(`${name}: ${result.ms.toFixed(1)}ms`);
    const { text, strong, codes } = result;
    assert.deepEqual({ text, strong, codes }, expected, name);
  }
});

test('monitor stays responsive when a clicked session or a live stream carries the hazardous body', async t => {
  await t.test('경로 A: 새 세션 클릭 직후', async t => {
    const { page, url, errors } = await fixture(t);
    await page.goto(url + '/monitor.html?project=p0');
    await streamHas(page, '안전한 본문입니다.');
    await within('폭발 세션 클릭', page.locator('.thread-row[data-thread-id="run:w2:r2"]').click());
    const rendered = await within('폭발 세션 렌더', streamHas(page, closedEscapesText));
    const responsive = await assertTabsRespond(page, '세션 클릭');
    t.diagnostic(`렌더 ${rendered.toFixed(1)}ms, evaluate 응답 ${responsive.toFixed(1)}ms`);
    assert.deepEqual(errors, []);
  });

  await t.test('경로 B: 스트리밍 수신과 완료', async t => {
    const { page, url, errors, emit } = await fixture(t);
    await page.goto(url + '/monitor.html?project=p0');
    await streamHas(page, '안전한 본문입니다.');
    const ids = { projectId: 'p0', workerId: 'w1', runId: 'r1' };

    await within('output 청크 전달', emit({ seq: 50, type: 'output', ...ids, delta: `\n\n${openEscapes}` }));
    const streamed = await within('스트리밍 렌더', streamHas(page, openEscapes));
    const duringStream = await assertTabsRespond(page, '스트리밍');

    const finalText = `# 최종 응답\n\n${closedEscapes}\n\n${codeSpans}`;
    await within('run_finished 전달', emit({ seq: 51, type: 'run_finished', ...ids, text: finalText }));
    const finished = await within('완료 렌더', streamHas(page, closedEscapesText));
    const afterFinish = await assertTabsRespond(page, '완료');
    t.diagnostic(`스트리밍 렌더 ${streamed.toFixed(1)}ms, 응답 ${duringStream.toFixed(1)}ms / 완료 렌더 ${finished.toFixed(1)}ms, 응답 ${afterFinish.toFixed(1)}ms`);
    assert.deepEqual(errors, []);
  });
});

test('koreanStrong keeps bold before Korean particles and never matches across a line', async t => {
  const { page, url, errors } = await fixture(t);
  await page.goto(url + '/monitor.html');
  const cases = [
    { source: '**첫 항목**은', strong: ['첫 항목'], text: '첫 항목은' },
    { source: '**시트 (`a.png`)**에서', strong: ['시트 (a.png)'], text: '시트 (a.png)에서', codes: 1 },
    { source: '**시트 (``a`b``)**에서', strong: ['시트 (a`b)'], text: '시트 (a`b)에서', codes: 1 },
    { source: '**비율 \\*(100%)**은', strong: ['비율 *(100%)'], text: '비율 *(100%)은' },
    { source: '**굵게** 다음', strong: ['굵게'], text: '굵게 다음' },
    // 아래 둘은 스캐너가 물러난 뒤 marked 기본 규칙이 굵게 처리한다.
    { source: '**앞 `미완결**은', strong: ['앞 `미완결'], text: '앞 `미완결은' },
    { source: '**앞\\\n뒤**은', strong: ['앞뒤'], text: '앞뒤은' },
    // 닫는 ** 앞이 문장부호면 기본 규칙도 굵게 하지 않으므로, 스캐너가 줄을 넘었다면 여기서 strong이 생긴다.
    { source: '**앞\\\n(뒤)**은', strong: [], text: '**앞(뒤)**은' },
    { source: '**앞\n(뒤)**은', strong: [], text: '**앞\n(뒤)**은' },
    { source: '**앞 `미완결\n(뒤)`)**은', strong: [], text: '**앞 미완결 (뒤))**은', codes: 1 },
    // \* 는 별표 글자라서 닫는 **가 아니다.
    { source: '**C:\\폴더\\**에', strong: [], text: '**C:\\폴더**에' },
    { source: '**끝\\', strong: [], text: '**끝\\' },
    { source: '****가', strong: [], text: '****가' },
  ];
  const results = await page.evaluate(async sources => {
    const { markdownHTML } = await import('/markdown.js');
    return sources.map(source => {
      const box = document.createElement('div');
      box.innerHTML = markdownHTML(source);
      return { strong: [...box.querySelectorAll('strong')].map(el => el.textContent), text: box.textContent.trim(), codes: box.querySelectorAll('code').length };
    });
  }, cases.map(item => item.source));
  cases.forEach(({ source, strong, text, codes = 0 }, index) => assert.deepEqual(results[index], { strong, text, codes }, source));
  assert.deepEqual(errors, []);
});
