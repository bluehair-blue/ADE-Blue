// 2열 관제 화면 본체: 단일 상태, SSE 반영, 단일 AbortController 상세 조회, 주소(project/session/tab) 동기화.
import { toggleTheme, resetThemeToSystem } from './ui-theme.js';
import { createNoticeController } from './ui-notice.js';
import { setIcon } from './monitor-icons.js';
import { captureDrag, patchHTML } from './ui-interaction.js';
import { monitorEvents } from './monitor-events.js';
import { installClientDebug, api } from './client-debug.js';
import { toolActivityLine } from './monitor-data.js';
import { createThreadList, isThreadRunning, isThreadFailed, isThreadUncopied, isThreadCopyDone } from './thread-list.js';
import { createThreadReader } from './thread-reader.js';
import { createFileMenu } from './file-menu.js';

const clientDebug = installClientDebug();
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const live = new Set(['running', 'waiting']);
const validTabs = new Set(['response', 'tools', 'artifacts', 'conversation']);

setIcon($('#settings-open'), 'settings', '설정');

const initialParams = new URLSearchParams(location.search);
const initialSession = initialParams.get('session') || null;
const initialFresh = initialParams.get('fresh') === '1';
const initialTab = validTabs.has(initialParams.get('tab')) ? initialParams.get('tab') : 'response';

const state = {
  projects: [],
  workers: [],
  providers: [],
  artifacts: [],
  threads: new Map(),
  sessionSummaries: {},
  nextCursor: null,
  counts: null,
  countsQuery: '',
  projectId: initialParams.get('project') || null,
  selectedId: null,
  requestedKey: initialSession,
  participantId: null,
  compareOpinions: false,
  tab: initialTab,
  mode: 'threads',
  filter: 'all',
  query: '',
  activities: new Map(),
  fileState: {
    browseProjectId: '',
    filePath: '',
    entries: [],
    loading: false,
  },
};

if (initialSession && innerWidth < 720) {
  document.body.dataset.mobile = 'reader';
}

let lastSeq = 0;
let source = null;
let connectionOpened = false;
let detailController = null;
let detailInFlight = false;
let detailStale = false;
// 지시가 없는 이전 대화라서 화면이 대신 연 '대화' 탭인지. 사용자가 고른 탭은 되돌리지 않는다.
let tabFollowsConversation = false;
let pendingDetailEvents = [];
let threadsController = null;
let listRefreshTimer = null;
let countsTimer = null;
let loadedScope = '';
let initializing = true;
let settleFirstOpen = () => {};
const firstOpen = new Promise(resolve => { settleFirstOpen = resolve; });
let searchTimer = null;
let renderFrame = 0;
let fileTicket = 0;
const readSentIds = new Set();
const reloadedParents = new Set();

clientDebug.context(() => ({ surface: 'monitor', projectId: state.projectId, threadId: state.selectedId }));

const noticeCtrl = createNoticeController($('#notice'));
const hideNotice = () => noticeCtrl.hide();
const notice = (message, isError = false) => noticeCtrl.show(message, isError);

async function getJson(url, signal) {
  const res = await api(url, { method: 'GET', ...(signal ? { signal } : {}) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `조회 실패 (${res.status})`);
  return body;
}

async function postJson(url, payload) {
  const res = await api(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(body.error || `요청 실패 (${res.status})`), {
      status: res.status,
      ...(body.code ? { code: body.code } : {}),
      ...(body.inspect ? { inspect: body.inspect } : {}),
    });
  }
  return body;
}

function providerLabel(id) {
  const found = state.providers.find(p => p.id === id);
  return found?.name || found?.label || id || '';
}

function syncUrl({ push = false } = {}) {
  const url = new URL(location.href);
  if (state.projectId) url.searchParams.set('project', state.projectId);
  else url.searchParams.delete('project');

  const sessionValue = state.requestedKey || state.selectedId;
  if (sessionValue) url.searchParams.delete('fresh');
  if (sessionValue && (push || url.searchParams.has('session') || innerWidth < 720 && document.body.dataset.mobile === 'reader')) {
    url.searchParams.set('session', sessionValue);
  } else if (!sessionValue) {
    url.searchParams.delete('session');
  }

  if (state.tab && state.tab !== 'response') url.searchParams.set('tab', state.tab);
  else url.searchParams.delete('tab');

  if (url.href === location.href) return;
  if (push) history.pushState(null, '', url);
  else history.replaceState(null, '', url);
}

// target: 프로젝트 안의 경로({ projectId, path })나 응답·문서에 걸린 파일 링크({ projectId, link, from }).
async function openFileOnServer(target) {
  const result = await postJson('/api/artifact/open', target);
  const added = result?.artifact || result;
  if (added?.id) {
    const idx = state.artifacts.findIndex(a => a.id === added.id);
    if (idx >= 0) state.artifacts[idx] = added;
    else state.artifacts.push(added);
  }
  return added;
}

const openArtifactOnServer = (projectId, filePath) => openFileOnServer({ projectId, path: filePath });

let fileMenu = null;

// 파일 보기를 닫고 보던 지시로 돌아간다. 그사이 놓친 것이 있으면 지시를 다시 읽는다.
function closeFileView() {
  if (!reader.isShowingStandaloneFile() || !state.selectedId) return;
  if (reader.currentThreadId() === state.selectedId && !detailStale) reader.closeStandaloneFile(state);
  else void selectThread(state.selectedId, { manual: false, pushUrl: false });
}

async function resumeInPi(payload, buttonEl) {
  if (!payload || buttonEl?.disabled) return;
  if (buttonEl) buttonEl.disabled = true;
  try {
    const result = await postJson('/api/pi/resume', payload);
    const behind = result.surface?.focused === false;
    notice({
      kind: behind ? 'info' : 'ok',
      title: result.message || (result.action === 'focused' ? '이미 열려 있는 Pi 콘솔 창을 앞으로 가져왔습니다.' : '새 Pi 콘솔에서 작업을 이어갑니다.'),
      duration: behind ? 6000 : 3600,
    });
  } catch (err) {
    notice(err.message, true);
  } finally {
    if (buttonEl) buttonEl.disabled = false;
  }
}

const reader = createThreadReader({
  readerEl: $('#session-reader'),
  titleEl: $('#reader-title'),
  resumeBtnEl: $('#session-resume'),
  metaEl: $('#reader-meta'),
  participantsBarEl: $('#participants-bar'),
  participantChipsEl: $('#participant-chips'),
  compareBtnEl: $('#compare-opinions'),
  tabsEl: $('#reader-tabs'),
  tabCountToolsEl: $('#tab-count-tools'),
  tabCountArtifactsEl: $('#tab-count-artifacts'),
  tabCountConvEl: $('#tab-count-conversation'),
  bodyEl: $('#reader-body'),
  previewPaneEl: $('#preview-pane'),
  pinnedNameEl: $('#pinned-name'),
  pinnedExternalEl: $('#pinned-external'),
  pinnedRefreshEl: $('#pinned-refresh'),
  pinnedCloseEl: $('#pinned-close'),
  pinnedContentEl: $('#pinned-content'),
  pinnedPathEl: $('#pinned-path'),
  pinnedCopyPathEl: $('#pinned-copy-path'),
  apiFetch: (url, init) => api(url, init),
  onSelectParticipant(pid) {
    state.compareOpinions = false;
    state.participantId = pid;
    renderAll();
  },
  onSelectTab(tab) {
    if (!validTabs.has(tab)) return;
    fileMenu?.close();
    state.tab = tab;
    tabFollowsConversation = false;
    syncUrl({ push: false });
    renderAll();
  },
  onToggleCompare() {
    state.compareOpinions = !state.compareOpinions;
    if (state.compareOpinions) state.tab = 'response';
    renderAll();
  },
  onOpenArtifact: openArtifactOnServer,
  onOpenFileLink: openFileOnServer,
  onFileFallback: opts => fileMenu?.openFallback(opts),
  onOpenFileMenu: opts => void fileMenu?.openContextMenu(opts),
  onCloseFile: closeFileView,
  onResumeSession: target => void resumeInPi(target, $('#session-resume')),
  onNotice: notice,
});

fileMenu = createFileMenu({
  menuEl: $('#file-menu'),
  inspectFile: target => postJson('/api/file/inspect', target),
  revealFile: target => postJson('/api/file/reveal', target),
  openDefaultFile: target => postJson('/api/file/open-default', target),
  async openPreview(target) {
    try {
      const opened = await openFileOnServer(target);
      if (!opened?.id) throw new Error('이 파일은 미리보기로 열 수 없습니다.');
      if (matchMedia('(min-width: 1600px)').matches) await reader.pinArtifact(opened, state);
      else {
        if (innerWidth < 720) document.body.dataset.mobile = 'reader';
        reader.showStandaloneFile(opened, state);
      }
    } catch (err) {
      if (err?.inspect) fileMenu.openFallback({ inspect: err.inspect, target });
      else notice(err.message, true);
    }
  },
  async pinPreview(target) {
    try {
      const opened = await openFileOnServer(target);
      if (!opened?.id) throw new Error('이 파일은 미리보기로 열 수 없습니다.');
      await reader.pinArtifact(opened, state);
    } catch (err) {
      notice(err.message, true);
    }
  },
  browseDirectory(projectId, relPath) {
    if (!projectId) return;
    state.mode = 'files';
    state.fileState.browseProjectId = projectId;
    state.fileState.filePath = relPath || '';
    if (innerWidth < 720) delete document.body.dataset.mobile;
    renderAll();
    void loadFiles();
  },
  onNotice: notice,
});

const listView = createThreadList({
  listEl: $('#thread-list'),
  filePaneEl: $('#file-pane'),
  fileListEl: $('#file-list'),
  filePathEl: $('#file-path'),
  fileUpBtn: $('#file-up'),
  countAllEl: $('#count-all'),
  countRunningEl: $('#count-running'),
  countFailedEl: $('#count-failed'),
  countUncopiedEl: $('#count-uncopied'),
  onSelectThread(id) {
    void selectThread(id, { manual: true, participantId: null });
  },
  onSelectParticipant(threadId, participantId) {
    if (state.selectedId === threadId && !detailStale) {
      state.compareOpinions = false;
      state.participantId = participantId;
      markThreadRead(threadId);
      if (reader.isShowingStandaloneFile()) reader.closeStandaloneFile(state);
      if (innerWidth < 720) document.body.dataset.mobile = 'reader';
      renderAll();
      return;
    }
    void selectThread(threadId, { manual: true, participantId });
  },
  onLoadMore() {
    void loadMoreThreads();
  },
  onNavigateFolder(projId, nextPath) {
    state.fileState.browseProjectId = projId || '';
    state.fileState.filePath = nextPath || '';
    void loadFiles();
  },
  async onOpenFile(projId, relPath, anchorEl) {
    const target = { projectId: projId, path: relPath };
    try {
      const opened = await openArtifactOnServer(projId, relPath);
      if (!opened?.id) throw new Error('이 파일은 미리보기로 열 수 없습니다.');
      if (innerWidth < 720) document.body.dataset.mobile = 'reader';
      reader.showStandaloneFile(opened, state);
    } catch (err) {
      if (err?.inspect) fileMenu?.openFallback({ inspect: err.inspect, target, anchorEl });
      else notice(err.message, true);
    }
  },
  onOpenFileMenu: opts => void fileMenu?.openContextMenu(opts),
});

function listContext() {
  return {
    threads: state.threads,
    sessionSummaries: state.sessionSummaries,
    projectId: state.projectId,
    selectedId: state.selectedId,
    participantId: state.participantId,
    mode: state.mode,
    filter: state.filter,
    query: state.query,
    nextCursor: state.nextCursor,
    counts: state.counts,
    countsQuery: state.countsQuery,
    projects: state.projects,
    workers: state.workers,
    artifacts: state.artifacts,
    activities: state.activities,
    providerLabel,
    fileState: {
      projects: state.projects,
      activeProjectId: state.projectId,
      browseProjectId: state.fileState.browseProjectId,
      filePath: state.fileState.filePath,
      entries: state.fileState.entries,
      loading: state.fileState.loading,
    },
  };
}

function renderHeader() {
  const proj = state.projects.find(p => p.id === state.projectId);
  const nameEl = $('#project-name');
  const pickerEl = $('#project-picker');
  const resumeBtn = $('#project-resume');
  const label = proj ? proj.name : '모든 프로젝트';
  if (nameEl.textContent !== label) nameEl.textContent = label;
  const pickerTitle = proj?.path || state.libraryRoot || '모든 프로젝트의 지시를 함께 봅니다';
  if (pickerEl.title !== pickerTitle) pickerEl.title = pickerTitle;
  const nameTitle = proj?.path || '';
  if (nameEl.title !== nameTitle) nameEl.title = nameTitle;
  if (resumeBtn) {
    const hideResume = !proj;
    if (resumeBtn.hidden !== hideResume) resumeBtn.hidden = hideResume;
    if (proj) {
      const resumeTitle = `${proj.name}의 최근 작업을 새 Pi 콘솔에서 이어가기`;
      if (resumeBtn.title !== resumeTitle) resumeBtn.title = resumeTitle;
    }
  }
  renderProjectMenu();
}

function renderProjectMenu() {
  const menu = $('#project-menu');
  if (menu.hidden) return;
  const q = $('#project-search').value.trim().toLocaleLowerCase();
  const options = [];
  if (!q || '모든 프로젝트'.includes(q)) {
    options.push(
      `<button type="button" class="project-option${!state.projectId ? ' selected' : ''}" data-project="" role="option" aria-selected="${!state.projectId}">`
      + `<span class="project-option-name">모든 프로젝트</span>`
      + `<span class="project-option-path">전체 프로젝트 지시 통합 보기</span>`
      + `</button>`
    );
  }
  for (const p of state.projects) {
    if (q && ![p.name, p.path].some(v => String(v || '').toLocaleLowerCase().includes(q))) continue;
    const selected = p.id === state.projectId;
    options.push(
      `<button type="button" class="project-option${selected ? ' selected' : ''}" data-project="${esc(p.id)}" role="option" aria-selected="${selected}">`
      + `<span class="project-option-name">${esc(p.name)}</span>`
      + `<span class="project-option-path mono">${esc(p.path || '')}</span>`
      + `</button>`
    );
  }
  patchHTML($('#project-options'), options.join('') || '<p class="empty">일치하는 프로젝트가 없습니다.</p>');
}

function renderSettings() {
  // 서버가 주는 연결 목록(설정의 connections) 그대로다.
  const rows = state.providers;
  if (!rows.length) {
    patchHTML($('#provider-settings'), '<p class="empty">연결이 없습니다. Pi 콘솔에서 /login으로 로그인하거나 settings/.env에 API 키를 넣은 뒤 새로 고침을 누르세요.</p>');
    return;
  }
  patchHTML($('#provider-settings'), rows.map(p => {
    const ok = Boolean(p.configured ?? p.available);
    const reason = !ok && p.reason && !/자격증명이 설정되지 않았습니다|실제 실행에서/.test(p.reason) ? p.reason : '';
    return `<div class="provider-row" data-ui-key="prov:${esc(p.id)}">`
      + `<div class="provider-row-main">`
      + `<strong>${esc(p.name || providerLabel(p.id))}</strong>`
      + `<span class="${ok ? 'provider-status-ok' : 'provider-status-need'}">${ok ? '연결됨' : '로그인 필요'}</span>`
      + `</div>`
      + (reason ? `<span class="provider-reason">${esc(reason)}</span>` : '')
      + `</div>`;
  }).join(''));
}

function renderAll({ syncReader = true } = {}) {
  if (renderFrame) {
    cancelAnimationFrame(renderFrame);
    renderFrame = 0;
  }
  renderHeader();
  const isFiles = state.mode === 'files';
  const filterChips = $('#filter-chips');
  const fileHeading = $('#file-heading');
  if (filterChips.hidden !== isFiles) filterChips.hidden = isFiles;
  if (fileHeading.hidden === isFiles) fileHeading.hidden = !isFiles;
  for (const btn of $$('[data-mode]')) {
    const active = btn.dataset.mode === state.mode;
    btn.classList.toggle('active', active);
    const nextSelected = String(active);
    if (btn.getAttribute('aria-selected') !== nextSelected) btn.setAttribute('aria-selected', nextSelected);
  }
  for (const btn of $$('[data-filter]')) {
    const active = btn.dataset.filter === state.filter;
    btn.classList.toggle('active', active);
    const nextPressed = String(active);
    if (btn.getAttribute('aria-pressed') !== nextPressed) btn.setAttribute('aria-pressed', nextPressed);
  }
  listView.render(listContext());
  if (syncReader) reader.sync(state);
}

function scheduleRender() {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => renderAll());
}

function markThreadRead(threadId, { forcePost = false } = {}) {
  const thread = state.threads.get(threadId);
  const hadUnread = thread
    ? Boolean(thread.unread || (thread.children || []).some(c => c.unread))
    : false;
  if (thread) {
    thread.unread = false;
    for (const c of thread.children || []) c.unread = false;
  }
  const running = thread ? isThreadRunning(thread) : false;
  if (!running && (hadUnread || forcePost) && !readSentIds.has(threadId)) {
    readSentIds.add(threadId);
    postJson(`/api/threads/${encodeURIComponent(threadId)}/read`, {}).catch(() => {
      readSentIds.delete(threadId);
    });
  }
}

function applyEventToReader(event) {
  if (event.type === 'copy_mark' && event.threadId) {
    applyCopyMark(event, { seq: event.seq });
    return;
  }
  if (event.type === 'session' && event.session) {
    reader.syncParticipantSession(event.session, event.seq);
    return;
  }
  if (event.type === 'output') {
    reader.appendOutput(event.workerId, event.runId, event.delta ?? event.text ?? '', { seq: event.seq, at: event.at });
    return;
  }
  if (event.type === 'usage') {
    reader.endResponse(event.workerId, event.runId, event.seq);
    return;
  }
  if (['tool_start', 'tool_end', 'tool_error'].includes(event.type)) {
    reader.appendToolEvent(event);
    return;
  }
  if (['run_finished', 'run_failed', 'cancelled'].includes(event.type)) {
    if (typeof event.text === 'string') {
      reader.appendOutput(event.workerId, event.runId, '', { final: true, fullText: event.text, seq: event.seq, at: event.at });
    }
    return;
  }
  if (event.type === 'progress' && ['retry', 'pacing'].includes(event.phase)) {
    reader.appendToolEvent(event);
    return;
  }
  if (event.type === 'artifact' && event.artifact) {
    reader.onArtifactEvent(event.artifact, event.runId || event.artifact.runId);
  }
}

async function selectThread(targetKey, { manual = false, participantId = null, pushUrl = manual } = {}) {
  if (!targetKey) return;
  fileMenu?.close();
  detailController?.abort();
  const controller = detailController = new AbortController();
  detailStale = false;
  detailInFlight = true;
  pendingDetailEvents = [];
  state.requestedKey = targetKey;
  if (state.threads.has(targetKey)) {
    state.selectedId = targetKey;
    if (manual) markThreadRead(targetKey);
  }
  if (participantId) state.participantId = participantId;
  state.compareOpinions = false;
  if (manual && innerWidth < 720) {
    document.body.dataset.mobile = 'reader';
  }
  if (pushUrl) syncUrl({ push: true });
  scheduleRender();

  try {
    const detail = await getJson(`/api/threads/${encodeURIComponent(targetKey)}`, controller.signal);
    if (controller.signal.aborted || controller !== detailController) return;
    const resolvedId = detail.thread?.id || targetKey;
    if (detail.thread) {
      const existing = state.threads.get(resolvedId);
      const newerExisting = existing?._eventSeq && typeof detail.seq === 'number' && existing._eventSeq > detail.seq;
      const merged = newerExisting ? { ...detail.thread, ...existing } : { ...(existing || {}), ...detail.thread };
      // 복사 완료 표시는 단조 증가하므로 상세 응답과 기존 로컬 상태의 합집합을 유지해 늦은 상세가 완료 상태를 되돌리지 않게 한다.
      const cmdKeys = Array.isArray(merged.commandKeys) ? merged.commandKeys : [];
      if (cmdKeys.length) {
        const unionCopied = new Set([...(detail.thread.copiedKeys || []), ...(existing?.copiedKeys || [])]);
        merged.copiedKeys = cmdKeys.filter(k => unionCopied.has(k));
        merged.uncopiedCommands = Math.max(0, cmdKeys.length - merged.copiedKeys.length);
        detail.thread.copiedKeys = merged.copiedKeys;
        detail.thread.uncopiedCommands = merged.uncopiedCommands;
      }
      // 읽음 요청이 서버에 닿기 전에 떠난 조회는 안 읽음을 들고 돌아온다.
      if (manual || readSentIds.has(resolvedId)) {
        merged.unread = false;
        for (const c of merged.children || []) c.unread = false;
      } else {
        merged.unread = existing !== undefined ? Boolean(existing.unread) : Boolean(detail.thread.unread);
      }
      state.threads.set(resolvedId, merged);
    }
    state.selectedId = resolvedId;
    state.requestedKey = manual ? resolvedId : (detail.requestedId || resolvedId);

    const participants = detail.participants || [];
    const wantedParticipant = participantId
      || (targetKey !== resolvedId && participants.some(p => p.id === targetKey) ? targetKey : null)
      || (participants.some(p => p.id === state.participantId) ? state.participantId : null)
      || participants[0]?.id
      || null;
    state.participantId = wantedParticipant;

    if (detail.thread?.kind === 'conversation' && !participants.length && !initialParams.has('tab') && state.tab === 'response' && (detail.messages || []).length) {
      state.tab = 'conversation';
      tabFollowsConversation = true;
    }

    if (manual) markThreadRead(resolvedId);
    reader.setDetail(detail, state);

    detailInFlight = false;
    const buffered = pendingDetailEvents;
    pendingDetailEvents = [];
    const snapSeq = typeof detail.seq === 'number' ? detail.seq : null;
    let appliedBuffered = false;
    for (const ev of buffered) {
      if (snapSeq === null || (typeof ev.seq === 'number' && ev.seq > snapSeq)) {
        applyEventToReader(ev);
        appliedBuffered = true;
      }
    }
    if (appliedBuffered) reader.flush();
    // setDetail이 방금 reader를 그렸으므로 대기 이벤트가 없었으면 중복 동기화·강제 레이아웃을 생략한다.
    renderAll({ syncReader: appliedBuffered });
  } catch (err) {
    if (controller === detailController) {
      detailInFlight = false;
      pendingDetailEvents = [];
    }
    if (err.name === 'AbortError') return;
    notice(err.message, true);
  }
}

async function refreshState() {
  const next = await getJson('/api/state');
  state.libraryRoot = next.libraryRoot || '';
  state.projects = next.projects || [];
  state.workers = next.workers || [];
  state.artifacts = next.artifacts || [];
  state.providers = next.providers || [];
  if (state.projectId && !state.projects.some(p => p.id === state.projectId)) {
    state.projectId = null;
  }
  renderSettings();
  scheduleRender();
  return next;
}

async function loadThreads({ reset = true, keepLoadedSize = false } = {}) {
  let controller = null;
  if (reset) {
    threadsController?.abort();
    controller = threadsController = new AbortController();
  }
  const limit = keepLoadedSize ? Math.min(500, Math.max(200, state.threads.size)) : 200;
  const queryText = state.query.trim();
  const params = new URLSearchParams({ limit: String(limit) });
  if (state.projectId) params.set('project', state.projectId);
  if (state.filter !== 'all') params.set('status', state.filter);
  if (queryText) params.set('q', queryText);
  if (!reset && state.nextCursor) params.set('cursor', state.nextCursor);
  const res = await getJson(`/api/threads?${params}`, controller?.signal);
  if (controller && (controller.signal.aborted || controller !== threadsController)) return;
  if (reset) {
    state.threads.clear();
    state.sessionSummaries = {};
    // 조건이 같으면 다시 읽어도 목록에 없던 상위 지시는 여전히 없다. 여기서 늘 비우면 필터나 검색을 건 동안 그 보조 작업의 이벤트마다 목록을 다시 읽는다.
    const scope = `${state.projectId || ''}\0${state.filter}\0${queryText}`;
    if (scope !== loadedScope) {
      loadedScope = scope;
      reloadedParents.clear();
    }
  }
  for (const t of res.threads || []) {
    if (readSentIds.has(t.id)) {
      t.unread = false;
      for (const c of t.children || []) c.unread = false;
    }
    state.threads.set(t.id, t);
  }
  if (res.sessions && typeof res.sessions === 'object') {
    Object.assign(state.sessionSummaries, res.sessions);
  }
  if (res.counts) {
    state.counts = {
      all: Number(res.counts.all) || 0,
      running: Number(res.counts.running) || 0,
      failed: Number(res.counts.failed) || 0,
      uncopied: Number(res.counts.uncopied) || 0,
    };
    state.countsQuery = queryText.toLocaleLowerCase();
  }
  state.nextCursor = res.nextCursor || null;
  scheduleRender();
}

async function loadMoreThreads() {
  if (!state.nextCursor) return;
  try {
    await loadThreads({ reset: false });
  } catch (err) {
    notice(err.message, true);
  }
}

// 목록에 없는 지시의 이벤트는 새 지시인지 필터나 쪽 밖에 있던 지시인지 화면이 알 수 없다. 그때는 개수를 서버에 다시 묻는다.
function scheduleCountsRefresh() {
  if (countsTimer) return;
  countsTimer = setTimeout(async () => {
    countsTimer = null;
    const projectId = state.projectId;
    const queryText = state.query.trim();
    const params = new URLSearchParams({ limit: '1' });
    if (projectId) params.set('project', projectId);
    if (queryText) params.set('q', queryText);
    try {
      const res = await getJson(`/api/threads?${params}`);
      if (!res.counts || projectId !== state.projectId || queryText !== state.query.trim()) return;
      state.counts = {
        all: Number(res.counts.all) || 0,
        running: Number(res.counts.running) || 0,
        failed: Number(res.counts.failed) || 0,
        uncopied: Number(res.counts.uncopied) || 0,
      };
      state.countsQuery = queryText.toLocaleLowerCase();
      scheduleRender();
    } catch {
      // 다음 목록 읽기가 개수를 맞춘다.
    }
  }, 250);
}

function scheduleThreadsReload() {
  // 처음 여는 중에는 목록을 이제 막 읽고 있다. 여기서 다시 읽으면 그 읽기가 취소된다.
  if (listRefreshTimer || initializing) return;
  listRefreshTimer = setTimeout(() => {
    listRefreshTimer = null;
    loadThreads({ reset: true }).catch(() => {});
  }, 250);
}

async function loadFiles() {
  const targetProject = state.projectId || state.fileState.browseProjectId;
  if (!targetProject) {
    state.fileState.entries = [];
    state.fileState.loading = false;
    scheduleRender();
    return;
  }
  const ticket = ++fileTicket;
  const pathArg = state.fileState.filePath || '';
  state.fileState.loading = true;
  scheduleRender();
  try {
    const res = await getJson(`/api/files?projectId=${encodeURIComponent(targetProject)}&path=${encodeURIComponent(pathArg)}`);
    if (ticket !== fileTicket) return;
    state.fileState.entries = Array.isArray(res) ? res : res.entries || [];
  } catch (err) {
    if (ticket === fileTicket) notice(err.message, true);
  } finally {
    if (ticket === fileTicket) {
      state.fileState.loading = false;
      scheduleRender();
    }
  }
}

function adjustCountsForThread(prevThread, nextThread) {
  if (!state.counts || state.countsQuery) return;
  const wasPresent = Boolean(prevThread);
  const wasRun = wasPresent && isThreadRunning(prevThread);
  const wasFail = wasPresent && isThreadFailed(prevThread);
  const wasUncopied = wasPresent && isThreadUncopied(prevThread);
  const nowRun = isThreadRunning(nextThread);
  const nowFail = isThreadFailed(nextThread);
  const nowUncopied = isThreadUncopied(nextThread);
  if (!wasPresent) state.counts.all += 1;
  state.counts.running = Math.max(0, state.counts.running + (nowRun ? 1 : 0) - (wasRun ? 1 : 0));
  state.counts.failed = Math.max(0, state.counts.failed + (nowFail ? 1 : 0) - (wasFail ? 1 : 0));
  state.counts.uncopied = Math.max(0, (state.counts.uncopied || 0) + (nowUncopied ? 1 : 0) - (wasUncopied ? 1 : 0));
}

function adjustSessionSummaryForThread(prevThread, nextThread) {
  const convKey = nextThread?.conversationKey || prevThread?.conversationKey;
  if (!convKey) return;
  const summary = state.sessionSummaries[convKey];
  if (!summary) return;
  const wasPresent = Boolean(prevThread);
  const wasUncopied = wasPresent && isThreadUncopied(prevThread);
  const wasDone = wasPresent && isThreadCopyDone(prevThread);
  const nowUncopied = isThreadUncopied(nextThread);
  const nowDone = isThreadCopyDone(nextThread);
  if (!wasPresent) summary.total = (summary.total || 0) + 1;
  summary.uncopied = Math.max(0, (summary.uncopied || 0) + (nowUncopied ? 1 : 0) - (wasUncopied ? 1 : 0));
  summary.copied = Math.max(0, (summary.copied || 0) + (nowDone ? 1 : 0) - (wasDone ? 1 : 0));
}

function applyCopyMark(mark, { seq = null } = {}) {
  if (!mark?.threadId) return;
  const thread = state.threads.get(mark.threadId);
  if (thread) {
    const prevSnapshot = {
      status: thread.status,
      hasFailure: thread.hasFailure,
      children: thread.children,
      conversationKey: thread.conversationKey,
      commandKeys: thread.commandKeys,
      copiedKeys: thread.copiedKeys,
      uncopiedCommands: thread.uncopiedCommands,
    };
    const nextCmdKeys = Array.isArray(mark.commandKeys) && mark.commandKeys.length
      ? mark.commandKeys
      : thread.commandKeys;
    const copiedSet = new Set(Array.isArray(mark.copiedKeys) ? mark.copiedKeys : (thread.copiedKeys || []));
    if (mark.key) copiedSet.add(mark.key);
    const copiedKeys = Array.isArray(nextCmdKeys)
      ? nextCmdKeys.filter(k => copiedSet.has(k))
      : [...copiedSet];
    const uncopiedCommands = typeof mark.uncopiedCommands === 'number'
      ? mark.uncopiedCommands
      : (Array.isArray(nextCmdKeys) ? Math.max(0, nextCmdKeys.length - copiedKeys.length) : 0);
    if (Array.isArray(nextCmdKeys)) thread.commandKeys = nextCmdKeys;
    thread.copiedKeys = copiedKeys;
    thread.uncopiedCommands = uncopiedCommands;
    if (typeof seq === 'number') thread._eventSeq = Math.max(thread._eventSeq || 0, seq);
    adjustCountsForThread(prevSnapshot, thread);
    adjustSessionSummaryForThread(prevSnapshot, thread);
    if (state.countsQuery) scheduleCountsRefresh();
  } else {
    scheduleCountsRefresh();
  }
  reader.syncCommandMarks(mark.threadId, {
    copiedKeys: mark.copiedKeys,
    commandKeys: mark.commandKeys,
    uncopiedCommands: mark.uncopiedCommands,
  });
  scheduleRender();
}

function applySessionEvent(event) {
  const s = event.session;
  if (!s?.id) return;
  const eventProjectId = s.projectId || event.projectId || null;
  if (state.projectId && eventProjectId && eventProjectId !== state.projectId) {
    if (state.selectedId === s.id || (s.parentId && state.selectedId === s.parentId)) {
      reader.syncParticipantSession(s, event.seq);
      scheduleRender();
    }
    return;
  }

  const rowShape = {
    id: s.id,
    kind: s.kind || 'task',
    workerId: s.workerId,
    runId: s.runId,
    taskId: s.taskId,
    projectId: s.projectId,
    conversationId: s.conversationId,
    title: s.purpose || s.title || '',
    status: s.status || 'running',
    provider: s.provider,
    model: s.model,
    thinkingLevel: s.thinkingLevel,
    error: s.error || null,
    waitUntil: s.waitUntil || null,
    startedAt: s.startedAt,
    endedAt: s.endedAt || null,
    updatedAt: s.updatedAt,
    tokens: s.tokens || 0,
    ...(typeof event.seq === 'number' ? { _eventSeq: event.seq } : {}),
  };

  if (s.parentId) {
    const parent = state.threads.get(s.parentId);
    if (!parent) {
      if (!reloadedParents.has(s.parentId)) {
        reloadedParents.add(s.parentId);
        scheduleThreadsReload();
      }
      reader.syncParticipantSession(s, event.seq);
      return;
    }
    const prevSnapshot = {
      status: parent.status,
      hasFailure: parent.hasFailure,
      children: (parent.children || []).map(c => ({ status: c.status })),
      conversationKey: parent.conversationKey,
      commandKeys: parent.commandKeys,
      copiedKeys: parent.copiedKeys,
      uncopiedCommands: parent.uncopiedCommands,
    };
    const kids = parent.children ? [...parent.children] : [];
    const idx = kids.findIndex(k => k.id === s.id);
    const isViewingParent = state.selectedId === parent.id && !reader.isShowingStandaloneFile();
    const endedNow = !live.has(s.status) && (idx < 0 || live.has(kids[idx].status));
    const childUnread = isViewingParent ? false : (endedNow ? true : Boolean(kids[idx]?.unread && !live.has(s.status)));
    const nextChild = { ...(kids[idx] || { artifacts: 0 }), ...rowShape, unread: childUnread };
    if (idx >= 0) kids[idx] = nextChild;
    else kids.push(nextChild);
    parent.children = kids;
    parent.opinions = kids.filter(k => k.kind === 'opinion').length;
    parent.tasks = kids.filter(k => k.kind !== 'opinion').length;
    parent.hasFailure = parent.status === 'failed' || kids.some(k => k.status === 'failed');
    parent.unread = isViewingParent ? false : Boolean(parent.unread || kids.some(k => k.unread));
    if (typeof event.seq === 'number') parent._eventSeq = event.seq;
    if (parent.unread) readSentIds.delete(parent.id);
    adjustCountsForThread(prevSnapshot, parent);
    adjustSessionSummaryForThread(prevSnapshot, parent);
    if (isViewingParent && endedNow && !isThreadRunning(parent)) {
      readSentIds.delete(parent.id);
      markThreadRead(parent.id, { forcePost: true });
    }
    reader.syncParticipantSession(s, event.seq);
    scheduleRender();
    return;
  }

  // 지시(또는 단독 실행) 행 자체의 갱신
  const existing = state.threads.get(s.id);
  const isViewing = state.selectedId === s.id && !reader.isShowingStandaloneFile();
  const endedNow = !live.has(s.status) && (!existing || live.has(existing.status));
  const kids = existing?.children || [];
  const nextCmdKeys = !live.has(s.status) && Array.isArray(s.commandKeys)
    ? s.commandKeys
    : existing?.commandKeys;
  const hasCommands = Array.isArray(nextCmdKeys) && nextCmdKeys.length > 0;
  const nextCopiedKeys = hasCommands
    ? nextCmdKeys.filter(k => (existing?.copiedKeys || []).includes(k))
    : [];
  const nextUncopied = hasCommands ? Math.max(0, nextCmdKeys.length - nextCopiedKeys.length) : 0;
  const nextThread = {
    ...(existing || { children: [], opinions: 0, tasks: 0, artifacts: 0 }),
    ...rowShape,
    conversationKey: s.conversationId || existing?.conversationKey || null,
    children: kids,
    hasFailure: s.status === 'failed' || kids.some(k => k.status === 'failed'),
    unread: isViewing ? false : (endedNow ? true : Boolean(existing?.unread && !live.has(s.status))),
    ...(hasCommands ? { commandKeys: nextCmdKeys, copiedKeys: nextCopiedKeys, uncopiedCommands: nextUncopied } : {}),
  };
  if (nextThread.unread) readSentIds.delete(s.id);

  // 기존에 지시 없는 대화 행으로만 있던 대화가 첫 지시를 시작하면 대화 행을 지시 행으로 대체한다.
  let replacedConv = false;
  if (s.conversationId && state.threads.get(s.conversationId)?.kind === 'conversation') {
    state.threads.delete(s.conversationId);
    replacedConv = true;
  }
  const known = existing || (replacedConv ? { status: 'completed', hasFailure: false, children: [] } : null);
  if (!known && (state.filter !== 'all' || state.nextCursor)) scheduleCountsRefresh();
  else adjustCountsForThread(known, nextThread);
  adjustSessionSummaryForThread(known, nextThread);
  state.threads.set(s.id, nextThread);
  if (isViewing && endedNow && !isThreadRunning(nextThread)) {
    readSentIds.delete(s.id);
    markThreadRead(s.id, { forcePost: true });
  }
  reader.syncParticipantSession(s, event.seq);

  if (s.conversationId && state.selectedId === s.conversationId) {
    // 보던 대화 행이 이 지시 행으로 바뀌었다(목록에서 필터로 빠진 경우 포함). 따라가지 않으면 옛 본문에 머문다.
    if (tabFollowsConversation && state.tab === 'conversation') state.tab = 'response';
    tabFollowsConversation = false;
    if (reader.isShowingStandaloneFile()) {
      state.selectedId = s.id;
      detailStale = true;
    } else {
      void selectThread(s.id, { manual: false, pushUrl: false });
    }
  } else if (!state.selectedId && innerWidth >= 720 && (!state.projectId || s.projectId === state.projectId)) {
    void selectThread(s.id, { manual: false, pushUrl: false });
  }
  scheduleRender();
}

function applyEvent(event) {
  if (!event || typeof event !== 'object') return;
  if (event.seq && event.seq <= lastSeq) return;
  if (event.seq) lastSeq = Math.max(lastSeq, Number(event.seq));

  if (detailInFlight && ['session', 'copy_mark', 'output', 'usage', 'tool_start', 'tool_end', 'tool_error', 'run_finished', 'run_failed', 'cancelled', 'progress', 'artifact'].includes(event.type)) {
    if (pendingDetailEvents.length < 5000) pendingDetailEvents.push(event);
  }

  if (event.type === 'copy_mark' && event.threadId) {
    if (!state.projectId || !event.projectId || event.projectId === state.projectId) {
      applyCopyMark(event, { seq: event.seq });
    }
    return;
  }

  if (event.type === 'session') {
    if (event.session && !live.has(event.session.status) && event.session.workerId && event.session.runId) {
      state.activities.delete(`${event.session.workerId}\0${event.session.runId}`);
    }
    applySessionEvent(event);
    return;
  }

  if (event.type === 'output') {
    reader.appendOutput(event.workerId, event.runId, event.delta ?? event.text ?? '', { seq: event.seq, at: event.at });
    return;
  }

  if (event.type === 'usage') {
    reader.endResponse(event.workerId, event.runId, event.seq);
    return;
  }

  if (['tool_start', 'tool_end', 'tool_error'].includes(event.type)) {
    const key = event.workerId && event.runId ? `${event.workerId}\0${event.runId}` : null;
    if (key) {
      const line = toolActivityLine(event);
      if (line) state.activities.set(key, line);
    }
    reader.appendToolEvent(event);
    scheduleRender();
    return;
  }

  if (['run_finished', 'run_failed', 'cancelled'].includes(event.type)) {
    if (event.workerId && event.runId) state.activities.delete(`${event.workerId}\0${event.runId}`);
    if (typeof event.text === 'string') {
      reader.appendOutput(event.workerId, event.runId, '', { final: true, fullText: event.text, seq: event.seq, at: event.at });
    }
    scheduleRender();
    return;
  }

  // 이음 3: worker_status에서는 경량 상태 필드만 읽고 본문·모델·시스템 프롬프트는 읽지 않는다.
  if (event.type === 'worker_status' && event.worker) {
    const w = event.worker;
    const patch = {
      id: w.id || event.workerId,
      ...(event.projectId ? { projectId: event.projectId } : {}),
      ...(w.status !== undefined ? { status: w.status } : {}),
      ...(w.error !== undefined ? { error: w.error } : {}),
      ...(w.runId !== undefined ? { runId: w.runId } : {}),
      ...(w.taskId !== undefined ? { taskId: w.taskId } : {}),
      ...(w.retry !== undefined ? { retry: w.retry } : {}),
      ...(w.pacing !== undefined ? { pacing: w.pacing } : {}),
      ...(w.updatedAt !== undefined ? { updatedAt: w.updatedAt } : {}),
    };
    const idx = state.workers.findIndex(item => item.id === patch.id);
    if (idx >= 0) state.workers[idx] = { ...state.workers[idx], ...patch };
    else state.workers.push(patch);
    scheduleRender();
    return;
  }

  // 이음 3: task_status에서도 상태 필드만 반영한다.
  if (event.type === 'task_status' && event.task) {
    scheduleRender();
    return;
  }

  if (event.type === 'progress' && ['retry', 'pacing'].includes(event.phase)) {
    reader.appendToolEvent(event);
    scheduleRender();
    return;
  }

  if (event.type === 'artifact' && event.artifact) {
    const a = event.artifact;
    const existed = state.artifacts.some(x => x.id === a.id);
    const idx = state.artifacts.findIndex(x => x.id === a.id);
    if (idx >= 0) state.artifacts[idx] = a;
    else state.artifacts.push(a);

    if (!existed && event.runId) {
      for (const thread of state.threads.values()) {
        if (thread.runId === event.runId || (thread.children || []).some(c => c.runId === event.runId)) {
          thread.artifacts = (Number(thread.artifacts) || 0) + 1;
        }
      }
    }
    reader.onArtifactEvent(a, event.runId || a.runId);
    scheduleRender();
  }
}

function setConnectionStatus(text, online) {
  const badge = $('#connection');
  badge.classList.toggle('online', online);
  badge.classList.toggle('offline', !online);
  badge.title = text;
  $('#connection-text').textContent = text;
}

function reconcileAfterReconnect() {
  // 놓친 이벤트가 있을 수 있으니 읽음은 서버가 주는 대로 따른다. 남겨 두면 그 사이 새로 생긴 안 읽음을 가린다.
  readSentIds.clear();
  Promise.all([refreshState(), loadThreads({ reset: true, keepLoadedSize: true })])
    .then(() => {
      if (!state.selectedId) return;
      // 파일을 보고 있으면 그 미리보기를 지키려고 지시를 다시 읽지 않는다. 파일 보기를 닫을 때 읽는다.
      if (reader.isShowingStandaloneFile()) {
        detailStale = true;
        return;
      }
      return selectThread(state.requestedKey || state.selectedId, { manual: false, pushUrl: false });
    })
    .catch(err => { if (err.name !== 'AbortError') notice(err.message, true); });
}

function connectEvents() {
  source?.close();
  let hadError = false;
  source = monitorEvents(lastSeq);
  source.onopen = event => {
    setConnectionStatus('실시간 연결됨', true);
    const shouldReconcile = (connectionOpened && hadError) || Boolean(event?.reconcile);
    hadError = false;
    if (shouldReconcile) {
      // 처음 여는 중에는 목록과 상세를 이제 막 읽으므로 그보다 먼저 읽은 state만 다시 읽는다. 목록까지 다시 읽으면 처음의 목록 읽기가 취소돼 주소가 가리킨 지시가 열리지 않는다.
      if (initializing) refreshState().catch(() => {});
      else reconcileAfterReconnect();
    }
    connectionOpened = true;
    settleFirstOpen();
  };
  source.onerror = () => {
    hadError = true;
    setConnectionStatus('재연결 중', false);
    settleFirstOpen();
  };
  source.onmessage = message => {
    try {
      applyEvent(JSON.parse(message.data));
    } catch (err) {
      notice(`이벤트 처리 오류: ${err.message}`, true);
    }
  };
}

// ── UI 이벤트 연결 ──
$('#theme-toggle').onclick = toggleTheme;
$('#project-resume').onclick = () => {
  if (state.projectId) void resumeInPi({ projectId: state.projectId }, $('#project-resume'));
};

const projectPicker = $('#project-picker');
const projectMenu = $('#project-menu');
function closeProjectMenu() {
  projectMenu.hidden = true;
  projectPicker.setAttribute('aria-expanded', 'false');
}
projectPicker.onclick = () => {
  const nextOpen = projectMenu.hidden;
  projectMenu.hidden = !nextOpen;
  projectPicker.setAttribute('aria-expanded', String(nextOpen));
  if (nextOpen) {
    $('#project-search').value = '';
    renderProjectMenu();
    $('#project-search').focus();
  }
};
$('#project-search').oninput = renderProjectMenu;
$('#project-options').onclick = async event => {
  const opt = event.target.closest('.project-option');
  if (!opt) return;
  const chosenId = opt.dataset.project || null;
  closeProjectMenu();
  if (state.projectId === chosenId) return;
  state.projectId = chosenId;
  state.fileState.browseProjectId = '';
  state.fileState.filePath = '';
  syncUrl({ push: true });
  try {
    await loadThreads({ reset: true });
    if (state.mode === 'files') await loadFiles();
  } catch (err) {
    // 다음 전환이 앞지른 읽기는 실패가 아니다.
    if (err.name !== 'AbortError') notice(err.message, true);
  }
};

document.addEventListener('click', event => {
  if (!projectMenu.hidden && !$('#project-dropdown').contains(event.target)) {
    closeProjectMenu();
  }
});
// 마지막으로 상호작용한 열을 기억해 빠른 스크롤 단축키(Alt + ↓/↑/End/Home)의 대상을 결정한다.
let activeScrollPane = 'reader';
const updateScrollPane = event => {
  if (event.target?.closest?.('.master-pane')) activeScrollPane = 'master';
  else if (event.target?.closest?.('.session-reader')) activeScrollPane = 'reader';
};
document.addEventListener('pointerdown', updateScrollPane, { capture: true, passive: true });
document.addEventListener('focusin', updateScrollPane, { capture: true });

function activeScrollContainer() {
  if (activeScrollPane === 'master') {
    const el = state.mode === 'files' ? $('#file-pane') : $('#thread-list');
    if (el && !el.hidden) return el;
  }
  return $('#reader-body');
}

document.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    if (fileMenu?.isOpen()) {
      fileMenu.close({ restoreFocus: true });
      return;
    }
    if (!projectMenu.hidden) closeProjectMenu();
    if (!$('#notice').hidden) hideNotice();
    return;
  }
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!['ArrowDown', 'ArrowUp', 'End', 'Home'].includes(event.key)) return;
  if (event.target?.closest?.('input,textarea,select,[contenteditable="true"]')) return;
  if (document.querySelector('dialog[open]') || !projectMenu.hidden || fileMenu?.isOpen()) return;
  const scroller = activeScrollContainer();
  if (!scroller) return;
  event.preventDefault();
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  const step = Math.max(180, Math.round(scroller.clientHeight * 0.78));
  if (event.key === 'ArrowDown') scroller.scrollBy({ top: step, behavior });
  else if (event.key === 'ArrowUp') scroller.scrollBy({ top: -step, behavior });
  else if (event.key === 'End') scroller.scrollTo({ top: scroller.scrollHeight, behavior });
  else if (event.key === 'Home') scroller.scrollTo({ top: 0, behavior });
});

noticeCtrl.bindCopyEvents({
  onSuccess(info) {
    const inActiveResponse = Boolean(info.button?.closest?.('#session-reader .run-output-stream'));
    const activeThreadId = reader.currentThreadId();
    const activeThread = activeThreadId ? state.threads.get(activeThreadId) : null;
    const alreadyCopied = Boolean(activeThread?.copiedKeys?.includes(info.commandKey));
    if (info.shellCommand && info.commandKey && inActiveResponse && activeThreadId && !alreadyCopied) {
      postJson(`/api/threads/${encodeURIComponent(activeThreadId)}/copy`, { key: info.commandKey })
        .then(res => applyCopyMark(res))
        .catch(err => {
          if (err?.status === 422) return;
          notice({
            kind: 'error',
            title: '복사 완료 상태를 저장하지 못했습니다.',
            code: err?.status ? `HTTP_${err.status}` : 'COPY_SYNC_ERROR',
            hint: err?.message || '잠시 후 다시 시도해 주세요.',
            duration: 6000,
          });
        });
    }
  },
});

for (const btn of $$('[data-mode]')) {
  btn.onclick = () => {
    const nextMode = btn.dataset.mode;
    if (state.mode === nextMode) return;
    fileMenu?.close();
    state.mode = nextMode;
    if (nextMode === 'files') {
      void loadFiles();
    } else {
      closeFileView();
    }
    renderAll();
  };
}

$('#master-search').oninput = event => {
  state.query = event.target.value;
  renderAll();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    loadThreads({ reset: true }).catch(err => { if (err.name !== 'AbortError') notice(err.message, true); });
  }, 100);
};

$('#filter-chips').onclick = event => {
  const chip = event.target.closest('[data-filter]');
  if (!chip) return;
  const nextFilter = chip.dataset.filter;
  if (state.filter === nextFilter) return;
  state.filter = nextFilter;
  clearTimeout(searchTimer);
  searchTimer = null;
  renderAll();
  loadThreads({ reset: true }).catch(err => { if (err.name !== 'AbortError') notice(err.message, true); });
};

$('#mobile-back').onclick = () => {
  delete document.body.dataset.mobile;
  const url = new URL(location.href);
  url.searchParams.delete('session');
  history.pushState(null, '', url);
};

addEventListener('popstate', () => {
  const p = new URLSearchParams(location.search);
  const nextProj = p.get('project') || null;
  const nextSession = p.get('session') || null;
  const nextTab = validTabs.has(p.get('tab')) ? p.get('tab') : 'response';
  state.tab = nextTab;
  if (nextProj !== state.projectId) {
    state.projectId = nextProj;
    loadThreads({ reset: true }).catch(err => { if (err.name !== 'AbortError') notice(err.message, true); });
  }
  if (!nextSession && innerWidth < 720) {
    delete document.body.dataset.mobile;
    scheduleRender();
    return;
  }
  if (nextSession) {
    if (innerWidth < 720) document.body.dataset.mobile = 'reader';
    void selectThread(nextSession, { manual: false, pushUrl: false });
  } else {
    scheduleRender();
  }
});

// 스크롤 끊김 계측(임시). 위젯 창이나 ?perf=1이 아니면 파일을 요청하지도 않는다.
if (Boolean(window.chrome?.webview) || initialParams.get('perf') === '1') {
  import('./perf-probe.js').then(({ startPerfProbe }) => startPerfProbe({
    bodyEl: $('#reader-body'),
    record: clientDebug.record,
    context: () => ({ live: isThreadRunning(state.threads.get(state.selectedId)), thread: state.selectedId }),
  })).catch(error => clientDebug.record('perf_probe_failed', { error }, 'warn'));
}

// 왼쪽 탐색 열 드래그 리사이즈 (280~440px)
$('#left-resize').onpointerdown = event => {
  if (event.button !== 0 || innerWidth < 1200) return;
  event.preventDefault();
  captureDrag(event.currentTarget, event, {
    move: ptr => {
      const w = Math.max(280, Math.min(440, Math.round(ptr.clientX)));
      document.documentElement.style.setProperty('--left-w', `${w}px`);
    },
    end() {},
  });
};

// 설정 대화상자
$('#settings-open').onclick = async () => {
  $('#settings').showModal();
  try { await refreshState(); } catch (err) { notice(err.message, true); }
};
$('#settings-close').onclick = () => $('#settings').close();
$('#theme-system').onclick = () => {
  const mode = resetThemeToSystem();
  notice({ kind: 'ok', title: mode === 'host' ? '시스템 테마를 따르도록 요청했습니다.' : '화면 테마를 시스템 설정에 맞추었습니다.' });
};
$('#state-refresh').onclick = async () => {
  try {
    await postJson('/api/providers/refresh', {});
    await refreshState();
    notice({ kind: 'ok', title: '공급자 연결 상태를 새로고침했습니다.' });
  } catch (err) {
    notice(err.message, true);
  }
};

// 프로젝트 추가 대화상자
$('#project-add').onclick = () => {
  closeProjectMenu();
  $('#project-form').reset();
  $('#project-error').hidden = true;
  $('#project-dialog').showModal();
};
$('#project-close').onclick = () => $('#project-dialog').close();
$('#project-form').onsubmit = async event => {
  event.preventDefault();
  const errEl = $('#project-error');
  errEl.hidden = true;
  let created;
  try {
    created = await postJson('/api/projects', {
      name: $('#new-project-name').value.trim(),
      relative: $('#new-project-path').value.trim(),
    });
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
    return;
  }
  const createdName = created?.project?.name || created?.name || $('#new-project-name').value.trim();
  $('#project-dialog').close();
  notice({
    kind: 'ok',
    title: '프로젝트를 추가했습니다.',
    ...(createdName ? { hint: createdName } : {}),
    duration: 2800,
  });
  try {
    await refreshState();
    const id = created?.project?.id || created?.id;
    if (id) {
      state.projectId = id;
      syncUrl({ push: true });
      await loadThreads({ reset: true });
    }
  } catch (err) {
    if (err.name !== 'AbortError') notice(err.message, true);
  }
};

// 1초 주기로 진행 중인 행·보기의 경과 시간과 재시도/호출 대기 초만 갱신
let tickTimer = setInterval(() => {
  listView.tick(listContext());
  reader.tick();
}, 1000);

addEventListener('pagehide', () => {
  clearInterval(tickTimer);
  clearTimeout(searchTimer);
  detailController?.abort();
  threadsController?.abort();
  reader.dispose();
  fileMenu?.dispose();
  source?.close();
});
addEventListener('pageshow', event => {
  if (event.persisted) {
    tickTimer = setInterval(() => { listView.tick(listContext()); reader.tick(); }, 1000);
    connectionOpened = false;
    connectEvents();
    Promise.all([refreshState(), loadThreads({ reset: true, keepLoadedSize: true })])
      .catch(err => { if (err.name !== 'AbortError') notice(err.message, true); });
  }
});

async function init() {
  const snap = await refreshState();
  lastSeq = Number(snap?.seq) || 0;
  connectEvents();
  // 이벤트를 받기 시작한 뒤에 목록과 상세를 읽는다. 먼저 읽으면 읽은 때부터 받기 시작할 때까지의 이벤트가 빠진다.
  await firstOpen;
  await loadThreads({ reset: true });

  if (initialSession) {
    await selectThread(initialSession, { manual: false, pushUrl: false });
  } else if (!initialFresh && innerWidth >= 720 && state.threads.size > 0) {
    const first = [...state.threads.values()]
      .filter(t => !state.projectId || t.projectId === state.projectId)
      .sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0))[0];
    if (first) await selectThread(first.id, { manual: false, pushUrl: false });
  } else {
    renderAll();
  }
}

init().finally(() => { initializing = false; }).catch(err => {
  // 처음의 목록 읽기를 사용자의 검색이나 필터가 앞지른 것은 실패가 아니다.
  if (err.name === 'AbortError') return;
  setConnectionStatus('연결 실패', false);
  notice(err.message, true);
  $('#thread-list').innerHTML = '<p class="empty">서버 응답을 읽을 수 없습니다. 새로고침으로 다시 시도해 주세요.</p>';
});
