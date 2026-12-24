import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { listenSafe } from './fixtures/safe-listen.mjs';
import { createApp } from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

test('new instruction, opinion and task sessions appear in the 2-column master list within two seconds via SSE without calling legacy routes', { timeout: 60000 }, async t => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'ade-auto-display-'));
  fsSync.mkdirSync(path.join(root, 'projects', 'fixture'), { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1424, height: 901 } });
  let app;
  t.after(async () => {
    await browser.close();
    await app?.close();
    fsSync.rmSync(root, { recursive: true, force: true });
  });

  const legacyRoutes = [];
  page.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (pathname.startsWith('/api/work-sessions') || pathname.startsWith('/api/sessions')) {
      legacyRoutes.push(pathname);
    }
  });

  for (let attempt = 0; ; attempt++) {
    app = await createApp({projects:fixtureProjects(root), runtime: path.join(root, 'runtime'), port: 0 });
    try {
      await page.goto(app.url + '/monitor.html?follow=off&project=' + app.library.list()[0].id);
      break;
    } catch (error) {
      if (attempt >= 4 || !/ERR_UNSAFE_PORT/.test(error.message)) throw error;
      await app.close();
      app = undefined;
    }
  }

  const projectId = app.library.list()[0].id;
  app.workers.providers = ['gpt', 'gemini', 'claude'].map(id => ({ id, label: id.toUpperCase(), name: id.toUpperCase(), available: true, model: id + '-default' }));
  app.workers.refresh = async () => app.workers.providers;
  app.workers.run = async (id, message, { runId, taskId } = {}) => {
    const w = app.workers.get(id);
    app.workers.update(w, { status: 'starting', output: '', error: null, runId, taskId });
    app.store.event('user_message', { workerId: w.id, projectId: w.projectId, runId, taskId, text: message });
    app.workers.applyExecutionEvent(w, {}, { type: 'run_started', runId });
    return w;
  };

  await page.waitForFunction(() => document.querySelector('#connection')?.classList.contains('online') && document.querySelector('#thread-list')?.dataset.sessions === '0');
  await page.evaluate(() => { window.loadedOnce = true; });
  assert.equal(await page.locator('#thread-list .empty').textContent(), 'Pi 콘솔에 지시하면 여기에 나타납니다');

  // 디렉터의 지시 시작
  const main = await app.team.main(projectId, 'gpt');
  app.workers.update(main, { status: 'running', runId: 'director-1' });
  app.store.event('run_started', { workerId: main.id, projectId, runId: 'director-1' });
  app.store.event('user_message', { workerId: main.id, projectId, runId: 'director-1', text: '열 가지를 동시에 처리해 줘' });

  await page.waitForFunction(() => document.querySelectorAll('#thread-list .thread-item').length === 1);

  // 협의 의견 2건 + 보조 작업 8건 동시 위임
  const started = Date.now();
  const pending = Promise.all([
    app.team.request(main.id, 'delegate_tasks', {
      triad: { id: 'triad-1', round: 1 },
      tasks: ['gemini', 'claude'].map((provider, i) => ({ provider, instruction: '의견 요청 ' + i, title: '의견 1-' + (i + 1) + ' · 어느 안이 맞는지', attention: 'high' })),
    }),
    app.team.request(main.id, 'delegate_tasks', {
      tasks: Array.from({ length: 8 }, (_, i) => ({ provider: ['gpt', 'gemini'][i % 2], instruction: '보조 작업 ' + i, title: '보조 작업 ' + i })),
    }),
  ]);
  pending.catch(() => {});

  // 지시 1건 아래에 디렉터 + 의견 2 + 보조 8 = 11개의 하위 참여 줄이 즉시 펼쳐진다.
  await page.waitForFunction(() => document.querySelectorAll('#thread-list .sub-row').length === 11, null, { timeout: 2000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `appeared after ${elapsed} ms`);

  assert.equal(await page.locator('#thread-list .thread-item').count(), 1);
  assert.equal(await page.locator('#thread-list .row-title').textContent(), '열 가지를 동시에 처리해 줘');
  assert.match(await page.locator('#thread-list .row-meta').textContent(), /의견 2 · 보조 8/);
  assert.equal(await page.locator('#count-all').textContent(), '1');
  assert.equal(await page.locator('#count-running').textContent(), '1');
  assert.equal(await page.evaluate(() => window.loadedOnce), true, 'the page was never reloaded');
  assert.deepEqual(legacyRoutes, [], 'the new monitor never calls /api/work-sessions or /api/sessions');
});

test('eight monitor panes share one SSE stream and release it when all detach', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const streams = new Set();
  let opened = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/events')) {
      opened++;
      streams.add(res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': connected\n\n');
      res.on('close', () => streams.delete(res));
      return;
    }
    if (req.url === '/pane') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<script type="module">import {monitorEvents} from '/monitor-events.js'; window.events=[];window.connection=monitorEvents(0);connection.onopen=()=>window.ready=true;connection.onmessage=e=>events.push(e.data);</script>`);
      return;
    }
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end(Array.from({ length: 8 }, () => '<iframe src="/pane"></iframe>').join(''));
      return;
    }
    try {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await fs.readFile(new URL('../public' + req.url, import.meta.url)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await listenSafe(server);
  t.after(() => { for (const s of streams) s.end(); server.closeAllConnections(); server.close(); });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => [...document.querySelectorAll('iframe')].every(f => f.contentWindow.ready));
  assert.equal(opened, 1);
  assert.equal(streams.size, 1);
  for (const s of streams) s.write('id: 42\ndata: {"seq":42,"type":"test"}\n\n');
  await page.waitForFunction(() => [...document.querySelectorAll('iframe')].every(f => f.contentWindow.events.length === 1));
  await page.evaluate(() => [...document.querySelectorAll('iframe')].forEach(f => f.contentWindow.connection.close()));
  for (let i = 0; i < 100 && streams.size; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(streams.size, 0);
});

// 숨어 있어 공유 연결에서 떨어진 창은, 그 사이 다른 창이 받은 이벤트를 받지 못한 채 돌아온다. 연결을 새로 열 때도 그만큼을 건너뛰므로 다시 맞추라고 알려야 한다.
test('a pane dropped while hidden is told to reconcile when the shared stream moved on without it', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const streams = new Set(), afters = [];
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/events')) {
      afters.push(Number(new URL(req.url, 'http://localhost').searchParams.get('after')));
      streams.add(res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': connected\n\n');
      res.on('close', () => streams.delete(res));
      return;
    }
    if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html>'); return; }
    if (req.url === '/monitor-events-worker.js') {
      // 소식이 없는 창을 떨구는 90초를 기다리지 않도록 시간만 줄여서 준다.
      const source = await fs.readFile(new URL('../public/monitor-events-worker.js', import.meta.url), 'utf8');
      assert.ok(source.includes('>90000') && source.includes(',30000)'), 'the worker still drops silent panes on these timers');
      res.setHeader('Content-Type', 'text/javascript');
      res.end(source.replace('>90000', '>300').replace(',30000)', ',50)'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await listenSafe(server);
  t.after(() => { for (const s of streams) s.end(); server.closeAllConnections(); server.close(); });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(() => {
    window.log = { a: [], b: [] }; window.keep = {};
    for (const name of ['a', 'b']) {
      const { port } = new SharedWorker('/monitor-events-worker.js', { name: 'ade-monitor-events-test' });
      port.onmessage = ({ data }) => log[name].push(data); port.start(); port.postMessage({ type: 'join', after: 0 });
      window[name] = port; keep[name] = setInterval(() => port.postMessage({ type: 'ping' }), 50);
    }
  });
  const push = seq => { for (const s of streams) s.write(`id: ${seq}\ndata: {"seq":${seq},"type":"test"}\n\n`); };
  const got = (name, seq) => page.waitForFunction(([name, seq]) => log[name].some(m => m.type === 'event' && m.id === String(seq)), [name, seq]);
  await page.waitForFunction(() => ['a', 'b'].every(name => log[name].some(m => m.type === 'open')));
  push(5); await got('a', 5); await got('b', 5);
  // a가 숨어 소식을 끊는다. 떨어진 뒤의 이벤트는 b만 받는다.
  await page.evaluate(() => clearInterval(keep.a));
  await new Promise(r => setTimeout(r, 700));
  push(9); await got('b', 9);
  assert.equal(await page.evaluate(() => log.a.some(m => m.type === 'event' && m.id === '9')), false, 'the dropped pane missed the event');
  // b가 떠나 연결이 닫힌 뒤에 a가 돌아온다.
  await page.evaluate(() => { clearInterval(keep.b); b.postMessage({ type: 'leave' }); });
  for (let i = 0; i < 100 && streams.size; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(streams.size, 0);
  await page.evaluate(() => { log.a.length = 0; a.postMessage({ type: 'resume', after: 5 }); });
  await page.waitForFunction(() => log.a.some(m => m.type === 'open'));
  assert.equal(afters.at(-1), 9, 'the stream reopens after the last event the worker saw');
  assert.equal(await page.evaluate(() => log.a.find(m => m.type === 'open').reconcile), true, 'so the returning pane must reload what it missed');
});

// 끊겨 있는 동안 이벤트가 많이 쌓여도(다시 받을 양이 1MB를 넘어도) 관제 화면은 한 번 다시 이어지고 그대로 이어져 있다. 서버가 다시 보내는 도중에 연결을 끊으면 브라우저가 3초마다 다시 붙는다.
test('a monitor that missed more than a megabyte of events reconnects once and stays connected', { timeout: 60000 }, async t => {
  const root = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'ade-reconnect-')));
  fsSync.mkdirSync(path.join(root, 'projects', 'p'), { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const app = await createApp({projects:fixtureProjects(root), runtime: path.join(root, 'runtime'), port: 0 });
  t.after(async () => { await browser.close(); await app.close(); fsSync.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); });
  let opens = 0;
  app.server.on('request', request => { if (request.url.startsWith('/api/events')) opens++; });
  const page = await browser.newPage();
  await page.goto(app.url + '/monitor.html');
  for (let i = 0; i < 200 && !opens; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(opens, 1, 'the monitor opened its stream');
  await page.waitForTimeout(300);
  app.server.closeAllConnections();
  for (let i = 0; i < 1300; i++) app.store.event('output', { workerId: 'w', projectId: 'p', runId: 'r', delta: '가'.repeat(1500) });
  const before = opens;
  await page.waitForFunction(() => document.querySelector('#connection-text')?.textContent === '재연결 중');
  await page.waitForFunction(() => document.querySelector('#connection-text')?.textContent === '실시간 연결됨', null, { timeout: 20000 });
  await page.waitForTimeout(8000);
  assert.equal(opens - before, 1, 'the stream is opened again once, not every few seconds');
  assert.equal(await page.textContent('#connection-text'), '실시간 연결됨');
});

// 화면만 띄우고 API와 SSE는 검사가 정한다. 목록 응답을 붙잡아 두거나 이벤트를 원하는 순간에 넣을 수 있다.
async function monitorPage(t, { threads, details = {}, onThreads = () => {} }, query = '') {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const server = http.createServer(async (req, res) => {
    const name = req.url.split('?')[0].slice(1);
    try {
      const body = await fs.readFile(new URL('../public/' + name, import.meta.url));
      res.setHeader('Content-Type', ({ js: 'text/javascript', css: 'text/css', html: 'text/html' }[name.split('.').pop()] || 'text/plain') + '; charset=utf-8');
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await listenSafe(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.name + ': ' + error.message));
  await page.addInitScript(() => {
    window.SharedWorker = undefined;
    window.EventSource = class { constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); } close() {} };
  });
  const projects = ['a', 'b', 'c'].map(id => ({ id, name: '프로젝트 ' + id, path: '/p/' + id }));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/state') return route.fulfill({ json: { projects, workers: [], tasks: [], artifacts: [], providers: [], seq: 1 } });
    if (url.pathname === '/api/threads') {
      const project = url.searchParams.get('project');
      await onThreads(project);
      const list = threads.filter(item => !project || item.projectId === project);
      return route.fulfill({ json: { threads: list, counts: { all: list.length, running: 0, failed: 0 }, nextCursor: null } }).catch(() => {});
    }
    if (url.pathname === '/api/artifact/open') return route.fulfill({ json: { id: 'file', projectId: 'a', name: 'note.txt', path: 'note.txt', kind: 'text', url: '/note.txt', version: 1 } });
    if (url.pathname === '/api/files') return route.fulfill({ json: { entries: [{ name: 'note.txt', path: 'note.txt', directory: false, type: 'file' }] } });
    const detail = details[decodeURIComponent(url.pathname.replace('/api/threads/', ''))];
    return route.fulfill({ json: detail ?? { ok: true } });
  });
  await page.route('**/note.txt*', route => route.fulfill({ contentType: 'text/plain', body: '파일 내용' }));
  await page.goto('http://127.0.0.1:' + server.address().port + '/monitor.html' + query);
  await page.waitForFunction(() => document.querySelector('#connection')?.classList.contains('online'));
  return { page, errors, emit: event => page.evaluate(value => window.events.onmessage({ data: JSON.stringify(value) }), event) };
}
const at = '2026-12-24T01:00:00.000Z';
const row = (id, projectId, extra = {}) => ({ id, projectId, kind: 'conversation', conversationKey: id, title: '대화 ' + id, status: 'completed', startedAt: at, endedAt: at, children: [], opinions: 0, tasks: 0, artifacts: 0, unread: false, hasFailure: false, ...extra });

for (const [name, query, viewingFile, hideByFilter] of [
  ['a conversation', '', false, false],
  ['a file opened over a conversation', '?project=a', true, false],
  ['a conversation tab the user asked for', '?tab=conversation', false, false],
  ['a conversation hidden by a filter', '', false, true],
]) {
  test('a first instruction in ' + name + ' carries the reader over to the instruction that replaced the row', async t => {
    const keepsTab = query.includes('tab=');
    const old = row('conv', 'a'), next = row('run:w:r', 'a', { kind: 'instruction', workerId: 'w', runId: 'r', conversationKey: 'conv', title: '새 지시', status: 'running', endedAt: null });
    const messages = [{ role: 'user', text: '예전 질문', at }];
    const detail = { requestedId: 'run:w:r', seq: 10, thread: next, conversation: { key: 'conv', title: '대화' }, artifacts: [], messages: [...messages, { role: 'user', text: '새 지시', at }],
      participants: [{ ...next, role: 'director', instruction: '새 지시', output: '새 지시의 응답', files: [], interventions: [], toolCount: 0, events: [] }] };
    let emptyList = false;
    const listThreads = [old];
    const f = await monitorPage(t, { threads: listThreads, details: {
      conv: { requestedId: 'conv', seq: 1, thread: old, conversation: { key: 'conv', title: '대화' }, participants: [], artifacts: [], messages }, 'run:w:r': detail,
    }, onThreads: async () => { if (emptyList) listThreads.length = 0; } }, query);
    const { page } = f;
    await page.locator('.conv-user-text', { hasText: '예전 질문' }).waitFor();
    if (hideByFilter) {
      emptyList = true;
      await page.locator('#filter-chips button[data-filter="running"]').click();
      await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 0);
    }
    if (viewingFile) {
      await page.evaluate(() => document.querySelector('[data-mode="files"]').click());
      await page.locator('#file-list button', { hasText: 'note.txt' }).first().click();
      await page.locator('.file-close-btn').waitFor();
    }
    await f.emit({ seq: 9, type: 'session', projectId: 'a', session: { id: 'run:w:r', kind: 'instruction', workerId: 'w', runId: 'r', projectId: 'a', conversationId: 'conv', title: '새 지시', status: 'running', startedAt: at } });
    if (viewingFile) {
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.file-close-btn').count(), 1, 'the open file is not taken away');
      await page.locator('.file-close-btn').click();
    }
    await page.waitForFunction(() => document.querySelector('#session-reader').dataset.loadedKey === 'run:w:r');
    if (keepsTab) await page.locator('.conv-user-text', { hasText: '새 지시' }).waitFor();
    else {
      await page.locator('.run-output-stream', { hasText: '새 지시의 응답' }).waitFor();
      await f.emit({ seq: 11, type: 'output', projectId: 'a', workerId: 'w', runId: 'r', delta: ' 이어서 흐름' });
      await page.locator('.run-output-stream', { hasText: '이어서 흐름' }).waitFor();
    }
    assert.equal(await page.locator('.r-tab.active').getAttribute('data-tab'), keepsTab ? 'conversation' : 'response');
    assert.deepEqual(f.errors, []);
  });
}

test('switching projects or going back faster than the list loads raises no error', async t => {
  let release, held = 0;
  let gate = null;
  const f = await monitorPage(t, { threads: [row('ta', 'a'), row('tb', 'b'), row('tc', 'c')], onThreads: async project => { if (gate && project) { held++; await gate; } } });
  const { page } = f;
  const hold = () => { held = 0; gate = new Promise(resolve => { release = resolve; }); };
  const settle = async () => { release(); gate = null; await page.waitForTimeout(400); };
  const until = async count => { for (let i = 0; i < 100 && held < count; i++) await page.waitForTimeout(20); assert.ok(held >= count, held + ' list requests held'); };
  const pick = async id => { await page.locator('#project-picker').click(); await page.locator('.project-option[data-project="' + id + '"]').click(); };
  const clean = async (label, thread) => {
    assert.equal(await page.locator('#notice').isHidden(), true, label + ': ' + await page.locator('#notice').textContent());
    assert.deepEqual(f.errors, [], label);
    assert.deepEqual(await page.locator('.thread-item').evaluateAll(items => items.map(item => item.dataset.threadId)), [thread], label);
  };
  await page.locator('.thread-item').first().waitFor();

  hold();
  await pick('a'); await until(1); await pick('b'); await until(2); await pick('c'); await until(3);
  await settle();
  await clean('project picker', 'tc');

  hold();
  await page.evaluate(() => history.back()); await until(1);
  await page.evaluate(() => history.back()); await until(2);
  await settle();
  await clean('history', 'ta');
});
