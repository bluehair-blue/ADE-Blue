// ADE는 모델에게 지시하거나 멈추게 하지 않는다(Pi 콘솔 이어가기 열기만 허용).
// 화면 파일과 서버 경로에 모델에게 지시하거나 멈추게 하는 길이 없고, 구 화면 모듈 10개와 구 API 호출이 제거됐는지 검증한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { listenSafe } from './fixtures/safe-listen.mjs';
import { installSplitCommand } from '../src/pi-split.mjs';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const sourceDir = fileURLToPath(new URL('../src/', import.meta.url));
const screenFiles = fs.readdirSync(publicDir).filter(name => /\.(js|html)$/.test(name));

test('no screen file calls removed or legacy routes, and all 10 retired frontend modules are gone', () => {
  const allowedStaticPost = new Set(['/api/projects', '/api/providers/refresh', '/api/artifact/open', '/api/debug/client', '/api/pi/resume', '/api/file/inspect', '/api/file/reveal', '/api/file/open-default']);
  const allowedDynamicPost = /^\/api\/threads\/\$\{[^}]+\}\/(read|copy)$/;
  const removed = /\/api\/(team\/main|workers|broadcast|message|tools|triad|intake|pi\/surfaces|external|service\/stop|work-sessions|sessions)\b|\/(cancel|replace|run|capabilities)[`'"]/;

  for (const name of screenFiles) {
    const source = fs.readFileSync(path.join(publicDir, name), 'utf8');
    assert.equal(removed.test(source), false, name + ' mentions a retired or forbidden route');
    assert.equal(/capabilities\.(workSessions|recentEnded)\b/.test(source), false, name + ' reads retired capability flags');
    for (const match of source.matchAll(/(?:api|send|post|postJson)\(\s*(['"`])(\/api\/[^'"`?]*)\1\s*,\s*[{a-zA-Z]/g)) {
      const route = match[2];
      assert.ok(allowedStaticPost.has(route) || allowedDynamicPost.test(route), name + ' posts to ' + route);
    }
  }

  const retiredPublic = [
    'split.html', 'workbench.html', 'coordinator-result.html',
    'split.js', 'split.css', 'triad-workspace.js', 'triad-workspace.css',
    'app.js', 'workbench.css', 'style.css',
    'session-board.js', 'session-doors.js', 'session-popup.js', 'split-layout.js',
    'project-records.js', 'monitor-routing.js', 'ui-memory.js', 'task-detail.js',
    'monitor.css', 'session-rail.js',
  ];
  for (const gone of retiredPublic) {
    assert.equal(fs.existsSync(path.join(publicDir, gone)), false, gone + ' still exists in public/');
  }

  const page = fs.readFileSync(path.join(publicDir, 'monitor.html'), 'utf8');
  assert.equal(/<textarea|id="(send|message|stop-all|worker-add|replace-task|terminal-form|tool-run|shared-form|browser-form|history-view|split-workspace-link)"/.test(page), false);
  assert.equal(/>\s*(모두 중지|중지|재시도 중단|승인|취소|확인|실행|전달)\s*<\/button>/.test(page), false);
});

test('the server answers the removed routes with a notice and still takes what the Pi console sends', () => {
  const server = fs.readFileSync(path.join(sourceDir, 'server.mjs'), 'utf8');
  for (const call of ['workers.run(', 'workers.create(', 'workers.message(', 'workers.tool(', 'team.replace(', 'team.message(', 'triad.act(']) {
    assert.equal(server.includes(call), false, 'server.mjs still calls ' + call);
  }
  assert.match(server, /REMOVED_ROUTES/);
  for (const kept of ["'/api/external/connect'", "'/api/intake'", "'/api/pi/surfaces'"]) {
    assert.ok(server.includes(kept), kept);
  }
});

test('/split opens a new Pi console and says where its instructions will show', async () => {
  let command;
  const calls = [], notes = [];
  installSplitCommand({ registerCommand: (_name, value) => { command = value; } }, { getSession: () => ({ thinkingLevel: 'high' }), openSplit: async spec => { calls.push(spec); return { status: 'ready' }; } });
  assert.equal(command.description, '새 Pi 콘솔 열기');
  await command.handler('right', { model: { provider: 'openai-codex', id: 'gpt-6-astra' }, ui: { notify: (text, level) => notes.push([text, level]) } });
  assert.deepEqual(calls.map(({ id, ...rest }) => rest), [{ layout: 'right', provider: 'gpt', model: 'gpt-6-astra', thinkingLevel: 'high' }]);
  assert.deepEqual(notes, [['새 Pi 콘솔을 열었습니다. 그 콘솔의 지시는 ADE 관제 화면에 따로 나타납니다. 기존 대화는 유지됩니다.', 'info']]);
});

test('the 2-column monitor and 3-tab debug screen show threads, tools, request originals, files and diagnostics without model controls', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const server = http.createServer((req, res) => {
    try {
      const name = req.url.split('?')[0].slice(1) || 'monitor.html';
      const ext = name.split('.').pop();
      const types = { js: 'text/javascript', css: 'text/css', html: 'text/html' };
      res.setHeader('Content-Type', (types[ext] || 'text/plain') + '; charset=utf-8');
      res.end(fs.readFileSync(path.join(publicDir, name)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await listenSafe(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage({ viewport: { width: 1424, height: 901 } });
  const errors = [], posts = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.SharedWorker = undefined;
    window.EventSource = class { constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); } close() {} };
  });

  const at = new Date().toISOString();
  const state = {
    projects: [{ id: 'p0', name: 'AdeBlue', path: '/projects/AdeBlue' }],
    seq: 9,
    artifacts: [],
    providers: [{ id: 'gpt', name: 'GPT', configured: true }],
    capabilities: { terminal: 'ready' },
    workers: [{ id: 'm', projectId: 'p0', name: '메인', provider: 'gpt', model: 'gpt-6-astra', role: 'main', status: 'running', runId: 'r' }],
    tasks: [],
  };
  const thread = {
    id: 'run:m:r',
    kind: 'instruction',
    workerId: 'm',
    runId: 'r',
    projectId: 'p0',
    title: '캐시 구조를 정해 줘',
    status: 'completed',
    provider: 'gpt',
    model: 'gpt-6-astra',
    thinkingLevel: 'high',
    startedAt: at,
    endedAt: at,
    children: [{ id: 'task:t0', kind: 'task', workerId: 'w', runId: 'r2', taskId: 't0', projectId: 'p0', title: '기존 캐시 코드를 읽는다', status: 'completed', provider: 'gpt', model: 'gpt-6-astra', startedAt: at, endedAt: at }],
    opinions: 0,
    tasks: 1,
    artifacts: 0,
    unread: false,
    hasFailure: false,
  };
  const history = [
    { seq: 1, projectId: 'p0', workerId: 'w', runId: 'r2', type: 'tool_start', toolCallId: 'c', name: 'read_file', args: { path: 'src/cache.mjs' }, at },
    { seq: 2, projectId: 'p0', workerId: 'w', runId: 'r2', type: 'terminal_output', text: '# pass 12', at },
    { seq: 3, projectId: 'p0', workerId: 'w', type: 'shared_message', from: '보조', to: '메인', text: '초안을 두었습니다', at },
  ];

  await page.route('**/notes.txt*', route => route.fulfill({ contentType: 'text/plain', body: '열어 본 파일의 내용' }));
  await page.route('**/api/**', route => {
    const req = route.request(), url = new URL(req.url()), post = req.method() === 'POST';
    if (post && url.pathname !== '/api/debug/client') posts.push(url.pathname);
    if (url.pathname === '/api/state') return route.fulfill({ json: state });
    if (url.pathname === '/api/health') return route.fulfill({ json: { service: 'project-ade', standaloneRuntime: 1 } });
    if (url.pathname === '/api/threads') return route.fulfill({ json: { threads: [thread], counts: { all: 1, running: 0, failed: 0 }, nextCursor: null } });
    if (url.pathname.startsWith('/api/threads/') && !post) {
      return route.fulfill({
        json: {
          requestedId: 'run:m:r',
          thread,
          conversation: { key: 'c1', title: '캐시 구조 논의' },
          participants: [
            { ...thread, role: 'director', instruction: '캐시 구조를 정해 줘', output: '검토 완료', files: [], interventions: [], toolCount: 0, events: [] },
            { ...thread.children[0], role: 'task', instruction: '캐시 코드를 읽어 줘', output: '전체 결과', files: ['src/cache.mjs'], interventions: [], toolCount: 1, events: [history[0]] },
          ],
          artifacts: [],
          messages: [{ role: 'user', text: '캐시 구조를 정해 줘', at }],
        },
      });
    }
    if (url.pathname === '/api/requests') {
      return route.fulfill({ json: url.searchParams.has('id') ? { model: 'gpt-6-astra', messages: [{ role: 'user', content: '실제로 보낸 요청' }] } : [{ id: 'q1', at, bytes: 120 }] });
    }
    if (url.pathname === '/api/files') return route.fulfill({ json: { entries: [{ name: 'notes.txt', path: 'notes.txt' }] } });
    if (post && url.pathname === '/api/artifact/open') return route.fulfill({ json: { id: 'f1', projectId: 'p0', name: 'notes.txt', path: 'notes.txt', kind: 'text', version: 1, url: base + '/notes.txt', updatedAt: at } });
    if (post && url.pathname === '/api/projects') {
      const added = { id: 'p9', name: '새 프로젝트', path: '/projects/new', relative: 'projects/new' };
      state.projects.push(added);
      return route.fulfill({ json: added });
    }
    if (url.pathname === '/api/history') return route.fulfill({ json: { events: history, hasMore: false } });
    if (url.pathname === '/api/debug/status') return route.fulfill({ json: { enabled: true, directory: '/debug', logger: { healthy: true }, files: [] } });
    if (url.pathname === '/api/debug/records') return route.fulfill({ json: { records: [] } });
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto(base + '/monitor.html?project=p0');
  await page.locator('.thread-item').first().waitFor();

  // 보조 작업 칩 전환 → 응답 확인 → 지시 · 도구 탭 → 실제 요청 원문 확인
  await page.locator('.p-chip[data-participant-id="task:t0"]').click();
  await page.waitForFunction(() => document.querySelector('#session-reader .run-output-stream')?.textContent.includes('전체 결과'));
  await page.locator('[data-tab="tools"]').click();
  assert.equal((await page.locator('#session-reader .run-instruction').textContent()).trim(), '캐시 코드를 읽어 줘');
  await page.locator('.run-requests summary').click();
  await page.waitForFunction(() => document.querySelector('.run-requests pre')?.textContent.includes('실제로 보낸 요청'));
  assert.equal(await page.locator('.run-requests .request-note').textContent(), '이 워커가 보낸 요청 1건 · 인증 비밀값 제외');

  // 모델에게 지시하거나 멈추는 컨트롤이 없다.
  assert.equal(await page.locator('textarea,#message,#send,#stop-all').count(), 0);
  const acting = await page.$$eval('button,a', nodes =>
    nodes.map(node => (node.textContent || '').trim()).filter(text => /중지|멈추|실행$|전달|워커 추가|승인|취소|확인/.test(text))
  );
  assert.deepEqual(acting, []);

  // [파일] 모드에서 파일 열기 → POST /api/artifact/open 호출 및 미리보기 표시
  await page.locator('#mode-files').click();
  await page.locator('[data-file="notes.txt"]').click();
  await page.waitForFunction(() => document.querySelector('#preview pre')?.textContent === '열어 본 파일의 내용');

  // 프로젝트 선택기 드롭다운 → + 프로젝트 추가… → POST /api/projects
  await page.locator('#project-picker').click();
  await page.locator('#project-add').click();
  await page.locator('#project-dialog[open]').waitFor();
  await page.locator('#new-project-name').fill('새 프로젝트');
  await page.locator('#new-project-path').fill('projects/new');
  await page.locator('#project-create').click();
  await page.waitForFunction(() => document.querySelector('#project-name')?.textContent === '새 프로젝트');

  assert.ok(posts.includes('/api/artifact/open'));
  assert.ok(posts.includes('/api/projects'));
  assert.ok(posts.every(p => p === '/api/artifact/open' || p === '/api/projects' || /^\/api\/threads\/[^/]+\/read$/.test(p)));

  // debug.html에서 로우레벨 실행 이벤트(도구·공유 메시지·터미널) 및 환경 진단 탭 조회 확인
  await page.goto(base + '/debug.html');
  await page.locator('[data-debug-tab="events"]').click();
  await page.locator('#events-kind').selectOption('shared');
  await page.waitForFunction(() => document.querySelector('#events-log')?.textContent.includes('초안을 두었습니다'));
  await page.locator('#events-kind').selectOption('terminal');
  await page.waitForFunction(() => document.querySelector('#events-log')?.textContent.includes('# pass 12'));
  await page.locator('[data-debug-tab="capabilities"]').click();
  await page.waitForFunction(() => document.querySelector('#cap-capabilities')?.textContent.includes('ready'));
  assert.deepEqual(errors, []);
});
