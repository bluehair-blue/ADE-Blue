// 2열 관제 화면을 실제 브라우저에 띄우되 서버 응답(/api/threads 등)과 SSE 스트림을 대본으로 제어하는 검사용 틀.
import http from 'node:http';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { listenSafe } from './safe-listen.mjs';

export const iso = offset => new Date(Date.now() + offset).toISOString();
export const models = { gpt: 'gpt-6-astra', gemini: 'gemini-4-argon', claude: 'claude-opus-5-5' };

export const instruction = (id, projectId, purpose, extra = {}) => ({
  id: `run:m-${projectId}:${id}`,
  kind: 'instruction',
  projectId,
  workerId: 'm-' + projectId,
  runId: id,
  parentId: null,
  purpose,
  title: purpose,
  purposeSource: 'director',
  attention: 'normal',
  status: 'running',
  provider: 'gpt',
  model: models.gpt,
  thinkingLevel: 'high',
  lastResponse: '',
  error: null,
  startedAt: iso(-300000),
  endedAt: null,
  seq: 1,
  ...extra,
});

export const child = (id, parent, attention, provider, purpose, extra = {}) => ({
  id: 'task:' + id,
  kind: extra.kind || 'task',
  projectId: parent.projectId,
  workerId: 'w-' + id,
  runId: 'r-' + id,
  taskId: id,
  parentId: parent.id,
  purpose,
  title: purpose,
  purposeSource: 'title',
  attention,
  status: 'running',
  provider,
  model: models[provider],
  thinkingLevel: 'medium',
  lastResponse: '',
  error: null,
  startedAt: iso(-240000),
  endedAt: null,
  seq: 1,
  updatedAt: iso(-240000),
  ...extra,
});

function buildThreads(sessions, artifacts = [], readSet = new Set()) {
  const live = new Set(['running', 'waiting']);
  const byParent = new Map();
  for (const s of sessions) {
    if (!s.parentId) continue;
    if (!byParent.has(s.parentId)) byParent.set(s.parentId, []);
    byParent.get(s.parentId).push(s);
  }
  const toRow = s => ({
    id: s.id,
    kind: s.kind,
    workerId: s.workerId,
    runId: s.runId,
    taskId: s.taskId,
    projectId: s.projectId,
    conversationId: s.conversationId || null,
    title: s.purpose || s.title || '',
    status: s.status,
    provider: s.provider,
    model: s.model,
    thinkingLevel: s.thinkingLevel,
    error: s.error || null,
    ...(s.waitUntil ? { waitUntil: s.waitUntil } : {}),
    startedAt: s.startedAt,
    endedAt: s.endedAt || null,
    updatedAt: s.updatedAt || s.startedAt,
    unread: !live.has(s.status) && !readSet.has(s.id) && !s.openedAt,
    artifacts: artifacts.filter(a => a.runId && a.runId === s.runId).length,
  });

  const threads = [];
  for (const s of sessions) {
    if (s.parentId) continue;
    const own = toRow(s);
    const kids = (byParent.get(s.id) || []).map(toRow);
    threads.push({
      ...own,
      conversationKey: s.conversationId || null,
      children: kids,
      opinions: kids.filter(k => k.kind === 'opinion').length,
      tasks: kids.filter(k => k.kind !== 'opinion').length,
      artifacts: own.artifacts + kids.reduce((sum, k) => sum + k.artifacts, 0),
      unread: own.unread || kids.some(k => k.unread),
      hasFailure: s.status === 'failed' || kids.some(k => k.status === 'failed'),
    });
  }
  return threads.sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0));
}

export async function sessionPage(t, {
  sessions = [],
  history = {},
  tasks = {},
  artifacts = [],
  conversations = {},
  width = 1424,
  height = 901,
  theme = 'dark',
  reducedMotion = false,
} = {}) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const server = http.createServer(async (req, res) => {
    try {
      const name = req.url.split('?')[0].slice(1) || 'monitor.html';
      const ext = name.split('.').pop();
      const types = { js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml' };
      res.setHeader('Content-Type', (types[ext] || 'text/plain') + '; charset=utf-8');
      res.end(await fs.readFile(new URL('../../public/' + name, import.meta.url)));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await listenSafe(server);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  if (reducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(value => {
    window.SharedWorker = undefined;
    localStorage.setItem('ade-monitor-theme', value);
    window.EventSource = class {
      constructor() { window.events = this; setTimeout(() => this.onopen?.({}), 0); }
      close() {}
    };
  }, theme);

  const projects = [
    { id: 'p0', name: 'AdeBlue', path: '/projects/AdeBlue' },
    { id: 'p1', name: 'Image Studio', path: '/projects/images' },
  ];
  const main = id => ({ id: 'm-' + id, projectId: id, name: '메인', provider: 'gpt', model: models.gpt, role: 'main', external: true, externalConnected: true, status: 'running' });
  const list = sessions.map(s => structuredClone(s));
  const readSet = new Set();
  const state = {
    projects,
    workers: [
      main('p0'),
      main('p1'),
      ...list.filter(s => s.kind !== 'instruction').map(s => ({
        id: s.workerId,
        projectId: s.projectId,
        role: 'worker',
        provider: s.provider,
        model: s.model,
        status: s.status === 'waiting' ? 'running' : s.status,
        runId: s.runId,
        taskId: s.taskId,
      })),
    ],
    tasks: [],
    artifacts: artifacts.map(a => structuredClone(a)),
    providers: [
      { id: 'gpt', name: 'GPT', configured: true },
      { id: 'gemini', name: 'Gemini', configured: true },
      { id: 'claude', name: 'Claude', configured: true },
      { id: 'copilot', name: 'Copilot', configured: false },
    ],
    seq: 1,
    capabilities: { standaloneRuntime: 1, externalBridge: 1 },
  };

  let seq = 1000;
  const requests = [], posts = [];
  const emit = event => page.evaluate(value => window.events.onmessage({ data: JSON.stringify(value) }), { seq: ++seq, ...event });
  const change = async (id, changes, kind) => {
    const idx = list.findIndex(item => item.id === id);
    const next = { ...(idx < 0 ? {} : list[idx]), ...changes, id, seq: (list[idx]?.seq || 0) + 1, updatedAt: iso(0) };
    if (idx < 0) list.push(next);
    else list[idx] = next;
    await emit({
      type: 'session',
      projectId: next.projectId,
      change: kind || (idx < 0 ? 'created' : ['running', 'waiting'].includes(next.status) ? 'updated' : 'ended'),
      session: next,
    });
    return next;
  };

  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    requests.push(url.pathname + url.search);
    if (request.method() === 'POST') {
      const body = request.postDataJSON?.() || {};
      posts.push({ path: url.pathname, body });
      const readMatch = url.pathname.match(/^\/api\/threads\/([^/]+)\/read$/);
      if (readMatch) {
        const id = decodeURIComponent(readMatch[1]);
        readSet.add(id);
        return route.fulfill({ json: { read: [id], at: Date.now() } });
      }
      if (url.pathname === '/api/artifact/open') {
        const found = state.artifacts.find(a => a.projectId === body.projectId && a.path === body.path)
          || { id: 'opened-' + body.path, projectId: body.projectId, path: body.path, name: body.path.split('/').pop(), kind: 'text', version: 1, url: `http://127.0.0.1:${server.address().port}/${body.path}` };
        return route.fulfill({ json: found });
      }
      return route.fulfill({ json: { recorded: true } });
    }

    if (url.pathname === '/api/state') return route.fulfill({ json: state });
    if (url.pathname === '/api/health') return route.fulfill({ json: { service: 'project-ade', standaloneRuntime: 1, externalBridge: 1, idleStop: true } });
    if (url.pathname === '/api/threads') {
      const proj = url.searchParams.get('project');
      const status = url.searchParams.get('status');
      const q = (url.searchParams.get('q') || '').trim().toLocaleLowerCase();
      const cursor = url.searchParams.get('cursor');
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      let scoped = buildThreads(list, state.artifacts, readSet).filter(th => !proj || th.projectId === proj);
      if (q) {
        scoped = scoped.filter(th => [th.title, ...th.children.map(c => c.title)].some(v => String(v || '').toLocaleLowerCase().includes(q)));
      }
      const isRun = th => ['running', 'waiting'].includes(th.status) || th.children.some(c => ['running', 'waiting'].includes(c.status));
      const counts = { all: scoped.length, running: scoped.filter(isRun).length, failed: scoped.filter(th => th.hasFailure).length };
      const filtered = status === 'running' ? scoped.filter(isRun) : status === 'failed' ? scoped.filter(th => th.hasFailure) : scoped;
      const start = cursor ? filtered.findIndex(th => th.id === cursor) + 1 : 0;
      const pageItems = filtered.slice(start, start + limit);
      return route.fulfill({
        json: {
          threads: pageItems,
          counts,
          nextCursor: start + limit < filtered.length ? pageItems.at(-1).id : null,
        },
      });
    }
    const detailMatch = url.pathname.match(/^\/api\/threads\/([^/]+)$/);
    if (detailMatch) {
      const requestedId = decodeURIComponent(detailMatch[1]);
      const all = buildThreads(list, state.artifacts, readSet);
      let thread = all.find(th => th.id === requestedId || th.children.some(c => c.id === requestedId) || th.conversationKey === requestedId);
      if (!thread && conversations[requestedId]) {
        const conv = conversations[requestedId];
        thread = { id: requestedId, kind: 'conversation', conversationKey: requestedId, projectId: conv.projectId || 'p0', title: conv.title || '이전 대화', status: 'completed', startedAt: iso(-600000), endedAt: iso(-500000), children: [], opinions: 0, tasks: 0, artifacts: 0, unread: !readSet.has(requestedId), hasFailure: false };
      }
      if (!thread) return route.fulfill({ status: 404, json: { error: '이 지시를 찾을 수 없습니다.' } });

      const enrich = item => {
        const rawEvents = (history[item.workerId] || []).filter(e => !e.runId || !item.runId || e.runId === item.runId);
        const task = item.taskId ? tasks[item.taskId] : null;
        const userMsg = rawEvents.find(e => e.type === 'user_message');
        const outText = rawEvents.filter(e => e.type === 'output').map(e => e.delta ?? e.text ?? '').join('');
        return {
          ...item,
          role: item.kind === 'instruction' ? 'director' : item.kind === 'opinion' ? 'opinion' : 'task',
          instruction: task?.instruction ?? userMsg?.text ?? item.title ?? '',
          output: task?.output ?? (outText || item.lastResponse || ''),
          files: task?.files || [],
          interventions: task?.interventions || [],
          toolCount: rawEvents.filter(e => e.type === 'tool_start').length,
          events: rawEvents.filter(e => e.type !== 'output'),
        };
      };
      const participants = thread.kind === 'conversation'
        ? thread.children.map(enrich)
        : [enrich(thread), ...thread.children.map(enrich)];
      const runIds = new Set(participants.map(p => p.runId).filter(Boolean));
      const conv = conversations[thread.conversationKey || thread.id] || null;
      return route.fulfill({
        json: {
          requestedId,
          seq,
          thread,
          conversation: conv ? { key: thread.conversationKey || thread.id, title: conv.title } : null,
          participants,
          artifacts: state.artifacts.filter(a => runIds.has(a.runId)),
          ...(conv?.messages ? { messages: conv.messages, totalMessages: conv.totalMessages ?? conv.messages.length, truncatedMessages: Boolean(conv.truncatedMessages), nextMessageOffset: null } : {}),
        },
      });
    }
    if (url.pathname === '/api/requests') {
      return route.fulfill({ json: [] });
    }
    return route.fulfill({ json: {} });
  });

  const open = async (query = 'project=p0') => {
    await page.goto(`http://127.0.0.1:${server.address().port}/monitor.html${query ? '?' + query : ''}`);
    await page.waitForFunction(() => window.events && document.querySelector('#thread-list')?.dataset.sessions !== undefined);
    await page.waitForTimeout(100);
  };

  return {
    page,
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    list,
    errors,
    requests,
    posts,
    emit,
    change,
    open,
    reader: page.locator('#session-reader'),
  };
}
