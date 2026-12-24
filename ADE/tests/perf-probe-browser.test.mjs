import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { listenSafe } from './fixtures/safe-listen.mjs';

const BODY_MARK = '본문표식가나다';
const CODE_MARK = 'codemark_do_not_send';
const lines = (count, make) => Array.from({ length: count }, (_, i) => make(i)).join('\n');
const output = `# ${BODY_MARK}\n\n\`\`\`text\n${lines(80, i => `${CODE_MARK} ${i}`)}\n\`\`\`\n\n${lines(120, i => `${BODY_MARK} 문단 ${i}\n`)}`;
const threadId = 'run:w:r';

async function fixture(t, { query = '', webview = false } = {}) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const requested = [];
  const server = http.createServer(async (req, res) => {
    const name = req.url.split('?')[0].slice(1);
    requested.push(name);
    try {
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
  const batches = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(withHost => {
    window.SharedWorker = undefined;
    window.EventSource = class {
      constructor() { setTimeout(() => this.onopen?.({}), 0); }
      close() {}
    };
    if (withHost) window.chrome = { webview: {} };
  }, webview);

  const at = new Date().toISOString();
  const thread = {
    id: threadId, kind: 'instruction', workerId: 'w', runId: 'r', projectId: 'p0', title: '긴 응답', status: 'running',
    provider: 'gpt', model: 'gpt-6-astra', startedAt: at, endedAt: null, children: [],
    opinions: 0, tasks: 0, artifacts: 0, unread: false, hasFailure: false,
  };
  const state = {
    projects: [{ id: 'p0', name: 'Project 0', path: '/projects/0' }],
    workers: [{ id: 'w', projectId: 'p0', name: 'w', provider: 'gpt', model: 'gpt-6-astra', role: 'main', status: 'running', runId: 'r', startedAt: at }],
    tasks: [], artifacts: [], providers: [{ id: 'gpt', name: 'GPT', configured: true }], seq: 1,
    capabilities: { standaloneRuntime: 1, terminal: 'ready' },
  };
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/debug/client') {
      const body = route.request().postDataJSON();
      if (body.event === 'perf_hitch') batches.push(body);
      return route.fulfill({ status: 202, json: { recorded: true } });
    }
    if (pathname === '/api/state') return route.fulfill({ json: state });
    if (pathname === '/api/health') return route.fulfill({ json: { service: 'project-ade', standaloneRuntime: 1 } });
    if (pathname === '/api/threads') return route.fulfill({ json: { threads: [thread], counts: { all: 1, running: 1, failed: 0 }, nextCursor: null } });
    if (/^\/api\/threads\/[^/]+$/.test(pathname)) {
      return route.fulfill({
        json: {
          requestedId: threadId, thread, conversation: { key: 'conv', title: thread.title },
          participants: [{ ...thread, role: 'director', instruction: BODY_MARK, output, files: [], interventions: [], toolCount: 0, events: [] }],
          artifacts: [], messages: [],
        },
      });
    }
    return route.fulfill({ json: { ok: true } });
  });

  const loaded = query || webview ? page.waitForResponse('**/perf-probe.js') : null;
  await page.goto(`http://127.0.0.1:${server.address().port}/monitor.html${query}`);
  await page.locator('#reader-body .run-output-stream pre').waitFor();
  await loaded;
  // 감시를 붙이는 import().then과 첫 그리기가 끝난 뒤에 잰다.
  await page.waitForTimeout(300);
  await page.locator('#reader-body').hover({ position: { x: 300, y: 20 } });

  return {
    page, errors, batches, requested,
    entries: () => batches.flatMap(batch => batch.data.entries),
    async waitFor(find, label) {
      for (const until = Date.now() + 8000; Date.now() < until;) {
        const found = batches.flatMap(batch => batch.data.entries).find(find);
        if (found) return found;
        await page.waitForTimeout(50);
      }
      assert.fail(`${label} 기록이 오지 않음: ${JSON.stringify(batches)}`);
    },
    scrollTop: () => page.locator('#reader-body').evaluate(el => el.scrollTop),
  };
}

// 휠이 온 다음 프레임에 화면을 멈춘다.
const freezeOnWheel = (page, ms) => page.evaluate(limit => {
  document.querySelector('#reader-body').addEventListener('wheel', () => requestAnimationFrame(() => {
    for (const end = performance.now() + limit; performance.now() < end;);
  }), { once: true, passive: true });
}, ms);

test('ordinary browsers never request perf-probe.js or send perf_hitch even when the page freezes mid-scroll', async t => {
  const f = await fixture(t);
  await freezeOnWheel(f.page, 300);
  await f.page.mouse.wheel(0, 400);
  await f.page.waitForTimeout(3500);
  assert.ok(await f.scrollTop() > 0);
  assert.equal(f.requested.includes('perf-probe.js'), false);
  assert.deepEqual(f.batches, []);
  assert.deepEqual(f.errors, []);
});

for (const [name, options] of [['?perf=1', { query: '?perf=1' }], ['the WebView2 host', { webview: true }]]) {
  test(`${name} loads the probe and reports a freeze through clientDebug without any body text`, async t => {
    const f = await fixture(t, options);
    assert.ok(f.requested.includes('perf-probe.js'));
    await freezeOnWheel(f.page, 300);
    await f.page.mouse.wheel(0, 400);
    // 화면을 여는 동안의 긴 프레임이 먼저 올 수 있어 300ms 멈춤에 해당하는 기록을 찾는다.
    const gap = await f.waitFor(entry => entry.kind === 'frame_gap' && entry.ms >= 250, 'frame_gap');
    const loaf = await f.waitFor(entry => entry.kind === 'loaf' && entry.ms >= 250, 'loaf');
    assert.ok(gap.ms < 3000, `frame_gap ${gap.ms}ms`);
    assert.ok(Math.abs(Date.now() - gap.t) < 15_000, 't is a Unix timestamp in ms');
    assert.equal(gap.thread, threadId);
    assert.equal(gap.live, true);
    assert.ok(Array.isArray(loaf.scripts));

    const sent = JSON.stringify(f.batches);
    assert.equal(sent.includes(BODY_MARK) || sent.includes(CODE_MARK), false);
    const allowed = new Set(['t', 'kind', 'ms', 'live', 'thread', 'nested', 'nestedMoved', 'moved', 'blockingMs', 'scripts']);
    for (const entry of f.entries()) assert.deepEqual(Object.keys(entry).filter(key => !allowed.has(key)), []);
    assert.ok(f.batches.every(batch => batch.level === 'info' && batch.context.surface === 'monitor'));
    assert.deepEqual(f.errors, []);
  });
}

test('stuck reports wheel input that leaves the body still, and separates nested scrollers from a blocked body', async t => {
  const f = await fixture(t, { query: '?perf=1' });
  const { page } = f;
  const pre = page.locator('#reader-body .run-output-stream pre');

  // 평소의 스크롤과 끝에 닿은 뒤의 휠은 기록하지 않는다.
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(500);
  await page.mouse.wheel(0, -2000);
  await page.waitForTimeout(500);
  assert.equal(await f.scrollTop(), 0);
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(1600);
  assert.deepEqual(f.entries().filter(entry => entry.kind === 'stuck' && !entry.moved), []);

  await pre.evaluate(el => { el.style.maxHeight = '200px'; el.style.overflow = 'auto'; });
  await pre.hover();
  const before = await f.scrollTop();
  await page.mouse.wheel(0, 120);
  const nested = await f.waitFor(entry => entry.kind === 'stuck' && entry.nested, 'nested stuck');
  assert.equal(await f.scrollTop(), before, 'the wheel scrolled the pre, not the body');
  assert.ok(await pre.evaluate(el => el.scrollTop) > 0);
  assert.ok(nested.ms > 100);
  assert.deepEqual([nested.nestedMoved, nested.moved, nested.thread], [true, false, threadId]);

  await pre.evaluate(el => { el.style.maxHeight = ''; el.style.overflow = 'hidden'; });
  await page.locator('#reader-body').evaluate(el => { el.style.overflow = 'hidden'; });
  await page.mouse.wheel(0, 120);
  const blocked = await f.waitFor(entry => entry.kind === 'stuck' && !entry.nested && !entry.moved, 'blocked stuck');
  assert.equal(blocked.nestedMoved, false);
  assert.deepEqual(f.errors, []);
});

test('wheel_late trusts only sane timestamps, and a burst is capped at 30 entries per batch', async t => {
  const f = await fixture(t, { query: '?perf=1' });
  const wheel = offsets => f.page.locator('#reader-body').evaluate((el, list) => {
    for (const offset of list) {
      const event = new WheelEvent('wheel', { deltaX: 1, bubbles: true });
      Object.defineProperty(event, 'timeStamp', { value: offset === null ? 0 : performance.now() + offset });
      el.dispatchEvent(event);
    }
  }, offsets);

  await wheel([null, -1e9, 5000, -90, -500]);
  await f.waitFor(entry => entry.kind === 'wheel_late', 'wheel_late');
  const late = f.entries().filter(entry => entry.kind === 'wheel_late');
  assert.equal(late.length, 1);
  assert.ok(late[0].ms >= 500 && late[0].ms < 700, `${late[0].ms}ms`);

  const sent = f.batches.length;
  await wheel(Array(45).fill(-300));
  await f.waitFor(entry => entry.kind === 'wheel_late' && entry.ms < 450, 'burst');
  assert.equal(f.batches.length, sent + 1);
  assert.equal(f.batches.at(-1).data.entries.length, 30);
  assert.ok(f.batches.at(-1).data.dropped >= 15, `expected >= 15 dropped, got ${f.batches.at(-1).data.dropped}`);
  assert.deepEqual(f.errors, []);
});
