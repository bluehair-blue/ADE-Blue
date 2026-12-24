// 왼쪽 탐색 열(.master-pane): 날짜 구획별 세션 토글 트리(Map 행 재사용), 하위 참여 펼침, [파일] 모드 폴더 트리.
import { statusMark, uiIcon } from './monitor-icons.js';
import { artifactIcon, artifactLabel } from './artifact-icons.js';
import { THREAD_ERAS, threadEra, threadRowTime, sessionWait, threadSummaryParts } from './monitor-data.js';

const live = new Set(['running', 'waiting']);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stamp = v => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };

function setText(el, value) {
  const text = String(value ?? '');
  if (el && el.textContent !== text) el.textContent = text;
}

function setAttr(el, name, value) {
  const next = String(value ?? '');
  if (el && el.getAttribute(name) !== next) el.setAttribute(name, next);
}

function setData(el, key, value) {
  const next = String(value ?? '');
  if (el && el.dataset[key] !== next) el.dataset[key] = next;
}

function setHidden(el, flag) {
  const next = Boolean(flag);
  if (el && el.hidden !== next) el.hidden = next;
}

function setClass(el, value) {
  if (el && el.className !== value) el.className = value;
}

function setTitle(el, value) {
  const next = String(value ?? '');
  if (el && el.title !== next) el.title = next;
}

function glyphClass(status) {
  if (status === 'running') return 'status-glyph glyph-run';
  if (status === 'waiting') return 'status-glyph glyph-wait';
  if (status === 'failed') return 'status-glyph glyph-err';
  return 'status-glyph glyph-ok';
}

export function isThreadRunning(thread) {
  return live.has(thread?.status) || (thread?.children || []).some(c => live.has(c.status));
}

export function isThreadFailed(thread) {
  return Boolean(thread?.hasFailure || thread?.status === 'failed' || (thread?.children || []).some(c => c.status === 'failed'));
}

export function isThreadUncopied(thread) {
  return !isThreadRunning(thread) && (Number(thread?.uncopiedCommands) || 0) > 0;
}

export function isThreadCopyDone(thread) {
  return !isThreadRunning(thread)
    && Array.isArray(thread?.commandKeys)
    && thread.commandKeys.length > 0
    && (Number(thread?.uncopiedCommands) || 0) === 0;
}

function updateCopyBadge(el, { pendingCount = 0, done = false, alwaysShowCount = false } = {}) {
  if (!el) return;
  if (pendingCount > 0) {
    const label = alwaysShowCount || pendingCount > 1 ? `미복사 ${pendingCount}` : '미복사';
    const html = `<span class="badge-dot" aria-hidden="true"></span>${esc(label)}`;
    setClass(el, 'copy-badge is-pending');
    setTitle(el, `직접 복사해야 하는 명령 ${pendingCount}건이 남아 있습니다`);
    setHidden(el, false);
    if (el._html !== html) {
      el._html = html;
      el.innerHTML = html;
    }
    return;
  }
  if (done) {
    const html = '<span class="badge-check" aria-hidden="true">✓</span>복사됨';
    setClass(el, 'copy-badge is-done');
    setTitle(el, '안내된 명령을 모두 복사했습니다');
    setHidden(el, false);
    if (el._html !== html) {
      el._html = html;
      el.innerHTML = html;
    }
    return;
  }
  setHidden(el, true);
}

export function createThreadList({
  listEl,
  filePaneEl,
  fileListEl,
  filePathEl,
  fileUpBtn,
  countAllEl,
  countRunningEl,
  countFailedEl,
  countUncopiedEl,
  onSelectThread,
  onSelectParticipant,
  onLoadMore,
  onNavigateFolder,
  onOpenFile,
  onOpenFileMenu,
}) {
  const itemNodes = new Map();
  const sessionNodes = new Map();
  const userToggled = new Map();
  const filteredToggled = new Map();
  let lastFilterScope = '';
  let sessionDomSeq = 0;
  let lastCtx = null;

  const eraNodes = new Map(THREAD_ERAS.map(([id, label]) => {
    const div = document.createElement('div');
    div.className = 'era-label';
    div.dataset.era = id;
    div.textContent = label;
    return [id, div];
  }));
  const emptyEl = document.createElement('p');
  emptyEl.className = 'empty';
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'list-more-btn';
  moreBtn.textContent = '이전 지시 더 보기';
  moreBtn.onclick = () => onLoadMore?.();

  function activeToggleMap(ctx) {
    const q = String(ctx?.query || '').trim();
    const filtered = Boolean(q) || (ctx?.filter && ctx.filter !== 'all');
    return filtered ? filteredToggled : userToggled;
  }

  listEl.addEventListener('click', event => {
    const sessionRow = event.target.closest('.session-row[data-session-key]');
    if (sessionRow) {
      const key = sessionRow.dataset.sessionKey;
      const currentlyExpanded = sessionRow.getAttribute('aria-expanded') === 'true';
      activeToggleMap(lastCtx).set(key, !currentlyExpanded);
      if (lastCtx) renderThreads(lastCtx);
      return;
    }
    const sub = event.target.closest('.sub-row[data-thread-id]');
    if (sub) {
      onSelectParticipant?.(sub.dataset.threadId, sub.dataset.participantId);
      return;
    }
    const row = event.target.closest('.thread-row[data-thread-id]');
    if (row) {
      onSelectThread?.(row.dataset.threadId);
    }
  });

  listEl.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const group = event.target.closest?.('.session-group.expanded');
    if (!group) return;
    const key = group.dataset.sessionKey;
    if (!key) return;
    event.preventDefault();
    activeToggleMap(lastCtx).set(key, false);
    if (lastCtx) renderThreads(lastCtx);
    group.querySelector('.session-row')?.focus();
  });

  function fileTargetFromRow(row) {
    if (!row) return null;
    if (row.dataset.projectPick) return { projectId: row.dataset.projectPick, path: '' };
    if (row.dataset.projectId && row.dataset.file !== undefined) {
      return { projectId: row.dataset.projectId, path: row.dataset.file };
    }
    return null;
  }

  fileListEl.addEventListener('click', event => {
    const menuBtn = event.target.closest('.row-menu-btn');
    if (menuBtn) {
      event.preventDefault();
      event.stopPropagation();
      const wrap = menuBtn.closest('.file-row-wrap');
      const row = wrap?.querySelector('.file-row');
      const target = fileTargetFromRow(row);
      if (target) onOpenFileMenu?.({ target, anchorEl: menuBtn, byKeyboard: event.detail === 0 });
      return;
    }
    const row = event.target.closest('.file-row');
    if (!row) return;
    if (row.dataset.projectPick) {
      onNavigateFolder?.(row.dataset.projectPick, '');
      return;
    }
    if (row.dataset.directory === 'yes') {
      onNavigateFolder?.(row.dataset.projectId, row.dataset.file);
      return;
    }
    onOpenFile?.(row.dataset.projectId, row.dataset.file, row);
  });

  fileListEl.addEventListener('contextmenu', event => {
    if (event.shiftKey || !getSelection().isCollapsed) return;
    const row = event.target.closest('.file-row');
    const target = fileTargetFromRow(row);
    if (!target) return;
    event.preventDefault();
    const byKeyboard = event.button !== 2 || (event.clientX === 0 && event.clientY === 0);
    onOpenFileMenu?.({ target, anchorEl: row, x: byKeyboard ? null : event.clientX, y: byKeyboard ? null : event.clientY, byKeyboard });
  });

  fileListEl.addEventListener('keydown', event => {
    if (!(event.shiftKey && event.key === 'F10')) return;
    const row = event.target.closest('.file-row');
    const target = fileTargetFromRow(row);
    if (!target) return;
    event.preventDefault();
    onOpenFileMenu?.({ target, anchorEl: row, byKeyboard: true });
  });

  fileUpBtn.addEventListener('click', () => {
    const currentProj = fileUpBtn.dataset.projectId || '';
    const currentPath = fileUpBtn.dataset.path || '';
    const canReturnProjects = fileUpBtn.dataset.rootProjects === '1';
    if (!currentPath) {
      if (canReturnProjects) onNavigateFolder?.('', '');
      return;
    }
    const parent = currentPath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
    onNavigateFolder?.(currentProj, parent);
  });

  function ensureItemNode(id) {
    let node = itemNodes.get(id);
    if (node) return node;
    node = document.createElement('div');
    node.className = 'thread-item';
    node.dataset.threadId = id;
    node.innerHTML = `
      <button type="button" class="thread-row" data-thread-id="${esc(id)}">
        <div class="row-top">
          <span class="status-glyph"></span>
          <span class="row-title"></span>
          <span class="copy-badge" hidden></span>
          <span class="row-time"></span>
        </div>
        <div class="row-meta"></div>
        <div class="row-live" hidden></div>
        <div class="row-err" hidden></div>
      </button>
      <div class="sub-list" hidden></div>
    `;
    node._refs = {
      rowBtn: node.querySelector('.thread-row'),
      glyph: node.querySelector('.status-glyph'),
      titleEl: node.querySelector('.row-title'),
      copyBadge: node.querySelector('.row-top > .copy-badge'),
      timeEl: node.querySelector('.row-time'),
      metaEl: node.querySelector('.row-meta'),
      liveEl: node.querySelector('.row-live'),
      errEl: node.querySelector('.row-err'),
      subList: node.querySelector('.sub-list'),
    };
    itemNodes.set(id, node);
    return node;
  }

  function ensureSessionNode(key) {
    let node = sessionNodes.get(key);
    if (node) return node;
    const seq = ++sessionDomSeq;
    const panelId = `sess-tree-${seq}`;
    const titleId = `sess-title-${seq}`;
    node = document.createElement('div');
    node.className = 'session-group';
    node.dataset.sessionKey = key;
    node.innerHTML = `
      <button type="button" class="session-row" data-session-key="${esc(key)}" aria-expanded="false" aria-controls="${panelId}">
        <span class="session-head-top">
          <span class="tree-chevron" aria-hidden="true">▾</span>
          <span class="status-glyph"></span>
          <span id="${titleId}" class="session-title"></span>
          <span class="row-time"></span>
        </span>
        <span class="session-head-sub">
          <span class="session-meta"></span>
          <span class="copy-badge" hidden></span>
        </span>
      </button>
      <div id="${panelId}" class="session-children" role="group" aria-labelledby="${titleId}" hidden></div>
    `;
    const rowBtn = node.querySelector('.session-row');
    node._refs = {
      rowBtn,
      glyph: rowBtn.querySelector('.status-glyph'),
      titleEl: rowBtn.querySelector('.session-title'),
      timeEl: rowBtn.querySelector('.row-time'),
      metaEl: rowBtn.querySelector('.session-meta'),
      copyBadge: rowBtn.querySelector('.session-head-sub > .copy-badge'),
      childrenEl: node.querySelector('.session-children'),
    };
    sessionNodes.set(key, node);
    return node;
  }

  function workerOf(workers, workerId) {
    return workers.find(w => w.id === workerId);
  }

  function effectiveStatus(thread) {
    if (thread.status === 'waiting') return 'waiting';
    if (live.has(thread.status)) return 'running';
    const waitingChild = (thread.children || []).find(c => c.status === 'waiting');
    if (waitingChild) return 'waiting';
    if ((thread.children || []).some(c => live.has(c.status))) return 'running';
    if (thread.status === 'failed' || thread.hasFailure) return 'failed';
    return thread.status || 'completed';
  }

  function liveLineText(thread, { workers, activities, now }) {
    const selfWait = sessionWait(thread, workerOf(workers, thread.workerId), now);
    if (selfWait) {
      return `↳ ${selfWait.kind === 'pacing' ? '호출 간격 대기' : '다시 시도 대기'} · ${selfWait.seconds}초`;
    }
    for (const child of thread.children || []) {
      const wait = sessionWait(child, workerOf(workers, child.workerId), now);
      if (wait) {
        return `↳ ${wait.kind === 'pacing' ? '호출 간격 대기' : '다시 시도 대기'} · ${wait.seconds}초`;
      }
    }
    const keys = [
      thread.workerId && thread.runId ? `${thread.workerId}\0${thread.runId}` : null,
      ...(thread.children || []).map(c => c.workerId && c.runId ? `${c.workerId}\0${c.runId}` : null),
    ].filter(Boolean);
    for (const k of keys.reverse()) {
      const act = activities.get(k);
      if (act) return act;
    }
    if (isThreadRunning(thread)) return '↳ 응답 생성 중';
    return '';
  }

  function errorLineText(thread) {
    if (thread.status === 'failed' && thread.error) return String(thread.error).replace(/\s+/g, ' ').trim();
    const failedChild = (thread.children || []).find(c => c.status === 'failed');
    if (failedChild) return String(failedChild.error || `${failedChild.title || '하위 작업'} 실패`).replace(/\s+/g, ' ').trim();
    if (thread.status === 'failed') return '실행 실패';
    return '';
  }

  function updateItemNode(node, thread, ctx, { leaf = false } = {}) {
    const { selectedId, participantId, projectId, projects, workers, providerLabel, activities, now } = ctx;
    const selected = thread.id === selectedId;
    const running = isThreadRunning(thread);
    const status = effectiveStatus(thread);
    const targetWorker = status === 'waiting'
      ? workerOf(workers, thread.status === 'waiting' ? thread.workerId : (thread.children || []).find(c => c.status === 'waiting')?.workerId)
      : null;
    const waitSource = thread.status === 'waiting' ? thread : (thread.children || []).find(c => c.status === 'waiting') || thread;
    const wait = status === 'waiting' ? sessionWait(waitSource, targetWorker, now) : null;

    node.classList.toggle('selected', selected);
    node.classList.toggle('unread', Boolean(thread.unread && !running));
    node.classList.toggle('session-leaf', leaf);
    setData(node, 'status', status);
    setData(node, 'kind', thread.kind || 'instruction');
    const pendingCount = isThreadUncopied(thread) ? Number(thread.uncopiedCommands) || 0 : 0;
    const copyDone = isThreadCopyDone(thread);
    setData(node, 'copyState', pendingCount > 0 ? 'pending' : copyDone ? 'done' : '');

    const { rowBtn, glyph, titleEl, copyBadge, timeEl, metaEl, liveEl, errEl, subList } = node._refs;
    setAttr(rowBtn, 'aria-current', selected ? 'true' : 'false');

    setClass(glyph, glyphClass(status));
    const markHtml = statusMark(status, { remaining: wait?.fraction });
    if (glyph._markHtml !== markHtml) {
      glyph._markHtml = markHtml;
      glyph.innerHTML = markHtml;
    }

    const titleText = thread.title || (thread.kind === 'conversation' ? '이전 대화' : '지시 준비 중');
    setText(titleEl, titleText);
    setTitle(titleEl, titleText);

    updateCopyBadge(copyBadge, { pendingCount, done: copyDone, alwaysShowCount: false });
    setText(timeEl, threadRowTime(thread, now));

    const projName = !projectId && thread.projectId && leaf
      ? (projects.find(p => p.id === thread.projectId)?.name || '')
      : '';
    const metaText = threadSummaryParts(thread, { providerLabel, projectName: projName }).join(' · ');
    setText(metaEl, metaText);

    if (running) {
      const text = liveLineText(thread, { workers, activities, now });
      setText(liveEl, text);
      setHidden(liveEl, !text);
      setHidden(errEl, true);
    } else if (isThreadFailed(thread)) {
      const err = errorLineText(thread);
      setText(errEl, err);
      setHidden(errEl, !err);
      setHidden(liveEl, true);
    } else {
      setHidden(liveEl, true);
      setHidden(errEl, true);
    }

    const kids = thread.children || [];
    const showSubs = kids.length > 0 && (running || selected);
    setHidden(subList, !showSubs);
    if (showSubs) {
      let opinionIdx = 0;
      const entries = [];
      if (thread.kind !== 'conversation') {
        entries.push({
          id: thread.id,
          status: thread.status || 'completed',
          workerId: thread.workerId,
          waitUntil: thread.waitUntil,
          label: '디렉터 · 메인 응답',
          tag: thread.model || providerLabel(thread.provider) || '',
        });
      }
      for (const kid of kids) {
        const isOp = kid.kind === 'opinion';
        if (isOp) opinionIdx++;
        const prefix = isOp ? `의견 ${opinionIdx}` : '보조';
        const kidWait = kid.status === 'waiting' ? sessionWait(kid, workerOf(workers, kid.workerId), now) : null;
        const tag = kid.status === 'failed'
          ? '실패'
          : kidWait
            ? `${kidWait.seconds}초`
            : (kid.model || providerLabel(kid.provider) || '');
        entries.push({
          id: kid.id,
          status: kid.status || 'running',
          workerId: kid.workerId,
          waitUntil: kid.waitUntil,
          label: `${prefix}${kid.title ? ' · ' + kid.title : ''}`,
          tag,
        });
      }
      const activePid = selected ? (participantId || entries[0]?.id) : null;
      const html = entries.map(entry => {
        const w = entry.status === 'waiting' ? sessionWait(entry, workerOf(workers, entry.workerId), now) : null;
        const active = selected && activePid === entry.id;
        return `<button type="button" class="sub-row${active ? ' active' : ''}${entry.status === 'failed' ? ' failed' : ''}" data-thread-id="${esc(thread.id)}" data-participant-id="${esc(entry.id)}" aria-current="${active ? 'true' : 'false'}">`
          + `<span class="${glyphClass(entry.status)}">${statusMark(entry.status, { remaining: w?.fraction })}</span>`
          + `<span class="sub-title">${esc(entry.label)}</span>`
          + `<span class="sub-tag">${esc(entry.tag)}</span>`
          + `</button>`;
      }).join('');
      if (subList._html !== html) {
        subList._html = html;
        subList.innerHTML = html;
      }
    }
  }

  function updateSessionNode(node, group, ctx) {
    const { selectedId, projectId, projects, workers, providerLabel, filter, query, sessionSummaries, now } = ctx;
    const summary = sessionSummaries?.[group.key] || null;
    const latest = group.threads[0];
    const hasRunning = group.threads.some(isThreadRunning);
    const hasWaiting = group.threads.some(t => effectiveStatus(t) === 'waiting');
    const hasFailed = group.threads.some(isThreadFailed);
    const hasSelected = group.threads.some(t => t.id === selectedId);
    const hasUnread = group.threads.some(t => t.unread && !isThreadRunning(t));
    const isFiltered = Boolean(String(query || '').trim()) || filter !== 'all';
    const { rowBtn, glyph, titleEl, timeEl, metaEl, copyBadge, childrenEl } = node._refs;
    const hasFocusInside = Boolean(childrenEl?.contains(document.activeElement));

    const toggleMap = isFiltered ? filteredToggled : userToggled;
    const manual = toggleMap.get(group.key);
    const expanded = manual !== undefined ? manual : (hasRunning || hasSelected || isFiltered || hasFocusInside);

    const status = hasWaiting ? 'waiting' : hasRunning ? 'running' : hasFailed ? 'failed' : 'completed';
    const waitingThread = hasWaiting ? group.threads.find(t => effectiveStatus(t) === 'waiting') : null;
    const wait = waitingThread ? sessionWait(waitingThread, workerOf(workers, waitingThread.workerId), now) : null;

    const localUncopied = group.threads.filter(isThreadUncopied).length;
    const localCopied = group.threads.filter(isThreadCopyDone).length;
    const uncopiedCount = summary && typeof summary.uncopied === 'number' ? summary.uncopied : localUncopied;
    const copiedCount = summary && typeof summary.copied === 'number' ? summary.copied : localCopied;
    const totalCount = summary && typeof summary.total === 'number' && !isFiltered
      ? Math.max(summary.total, group.threads.length)
      : group.threads.length;

    node.classList.toggle('expanded', expanded);
    node.classList.toggle('has-selected', hasSelected);
    node.classList.toggle('has-unread', hasUnread);
    setData(node, 'status', status);
    setData(node, 'copyState', uncopiedCount > 0 ? 'pending' : copiedCount > 0 ? 'done' : '');

    setAttr(rowBtn, 'aria-expanded', String(expanded));

    setClass(glyph, glyphClass(status));
    const markHtml = statusMark(status, { remaining: wait?.fraction });
    if (glyph._markHtml !== markHtml) {
      glyph._markHtml = markHtml;
      glyph.innerHTML = markHtml;
    }

    const titleText = summary?.title
      || group.threads.find(t => t.conversationTitle)?.conversationTitle
      || group.threads.at(-1)?.title
      || latest?.title
      || '제목 없는 세션';
    setText(titleEl, titleText);
    setTitle(titleEl, titleText);

    const timeRef = hasRunning
      ? (group.threads.find(isThreadRunning) || latest)
      : { startedAt: group.latestStartedAt, status };
    setText(timeEl, threadRowTime(timeRef, now));

    const projName = !projectId && latest?.projectId
      ? (projects.find(p => p.id === latest.projectId)?.name || '')
      : '';
    const metaParts = [
      `${totalCount}건`,
      providerLabel(latest?.provider) || latest?.model || '',
      projName,
    ].filter(Boolean);
    setText(metaEl, metaParts.join(' · '));

    updateCopyBadge(copyBadge, {
      pendingCount: uncopiedCount,
      done: uncopiedCount === 0 && copiedCount > 0,
      alwaysShowCount: true,
    });

    setHidden(childrenEl, !expanded);

    const childNodes = group.threads.map(thread => {
      const childNode = ensureItemNode(thread.id);
      updateItemNode(childNode, thread, ctx, { leaf: false });
      return childNode;
    });
    let cursor = childrenEl.firstChild;
    for (const target of childNodes) {
      if (target !== cursor) childrenEl.insertBefore(target, cursor);
      else cursor = cursor.nextSibling;
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
  }

  function matchesQuery(thread, q, { projects, artifactNamesByRun }) {
    if (!q) return true;
    const projName = projects.find(p => p.id === thread.projectId)?.name || '';
    const runArtifacts = [thread, ...(thread.children || [])]
      .flatMap(item => artifactNamesByRun.get(item.runId) || []);
    return [
      thread.title,
      thread.conversationTitle,
      thread.error,
      projName,
      ...(thread.children || []).flatMap(c => [c.title, c.error]),
      ...runArtifacts,
    ].some(v => String(v || '').toLocaleLowerCase().includes(q));
  }

  function renderThreads(ctx) {
    lastCtx = ctx;
    const {
      threads,
      projectId,
      filter,
      query,
      nextCursor,
      counts,
      countsQuery,
      projects,
      artifacts,
    } = ctx;
    const now = ctx.now || Date.now();
    const q = String(query || '').trim().toLocaleLowerCase();
    const filterScope = `${filter || 'all'}\0${q}`;
    if (filterScope !== lastFilterScope) {
      lastFilterScope = filterScope;
      filteredToggled.clear();
    }
    const artifactNamesByRun = new Map();
    if (q) {
      for (const a of artifacts || []) {
        if (!a.runId) continue;
        if (!artifactNamesByRun.has(a.runId)) artifactNamesByRun.set(a.runId, []);
        artifactNamesByRun.get(a.runId).push(`${a.name || ''} ${a.path || ''}`);
      }
    }

    const sorted = [...threads.values()]
      .filter(t => !projectId || t.projectId === projectId)
      .filter(t => matchesQuery(t, q, { projects, artifactNamesByRun }))
      .sort((a, b) => stamp(b.startedAt) - stamp(a.startedAt) || String(a.id).localeCompare(String(b.id)));

    const useServerCounts = counts && countsQuery === q;
    const allCount = useServerCounts ? counts.all : sorted.length;
    const runningCount = useServerCounts ? counts.running : sorted.filter(isThreadRunning).length;
    const failedCount = useServerCounts ? counts.failed : sorted.filter(isThreadFailed).length;
    const uncopiedCount = useServerCounts && typeof counts.uncopied === 'number'
      ? counts.uncopied
      : sorted.filter(isThreadUncopied).length;
    setText(countAllEl, allCount);
    setText(countRunningEl, runningCount);
    setText(countFailedEl, failedCount);
    setText(countUncopiedEl, uncopiedCount);
    for (const [el, val] of [
      [countAllEl, allCount],
      [countRunningEl, runningCount],
      [countFailedEl, failedCount],
      [countUncopiedEl, uncopiedCount],
    ]) {
      const chip = el?.closest?.('[data-filter]');
      setData(chip, 'zero', val === 0 ? '1' : '0');
    }

    const visible = filter === 'running'
      ? sorted.filter(isThreadRunning)
      : filter === 'failed'
        ? sorted.filter(isThreadFailed)
        : filter === 'uncopied'
          ? sorted.filter(isThreadUncopied)
          : sorted;

    setData(listEl, 'sessions', String(allCount));
    setData(listEl, 'liveSessions', String(runningCount));

    const desired = [];
    const seenIds = new Set();
    const seenSessionKeys = new Set();

    if (!visible.length) {
      setText(emptyEl, q
        ? '일치하는 지시나 대화가 없습니다'
        : filter === 'running'
          ? '진행 중인 지시가 없습니다'
          : filter === 'failed'
            ? '실패한 지시가 없습니다'
            : filter === 'uncopied'
              ? '복사하지 않은 명령이 있는 지시가 없습니다'
              : 'Pi 콘솔에 지시하면 여기에 나타납니다');
      desired.push(emptyEl);
    } else {
      // 같은 conversationKey의 지시들을 하나의 세션 그룹으로 묶고, 키 없는 단독 지시·이전 대화는 잎 행으로 둔다.
      const sessionMap = new Map();
      const entries = [];
      for (const thread of visible) {
        seenIds.add(thread.id);
        if (thread.kind !== 'conversation' && thread.conversationKey) {
          let group = sessionMap.get(thread.conversationKey);
          if (!group) {
            group = {
              type: 'session',
              key: thread.conversationKey,
              threads: [],
              latestStartedAt: thread.startedAt,
            };
            sessionMap.set(thread.conversationKey, group);
            entries.push(group);
          }
          group.threads.push(thread);
          if (stamp(thread.startedAt) > stamp(group.latestStartedAt)) {
            group.latestStartedAt = thread.startedAt;
          }
        } else {
          entries.push({
            type: 'leaf',
            id: thread.id,
            thread,
            latestStartedAt: thread.startedAt,
          });
        }
      }
      entries.sort((a, b) => stamp(b.latestStartedAt) - stamp(a.latestStartedAt)
        || String(a.key || a.id).localeCompare(String(b.key || b.id)));

      const renderCtx = { ...ctx, now };
      for (const [eraId] of THREAD_ERAS) {
        const eraGroup = entries.filter(entry => threadEra(entry.latestStartedAt, now) === eraId);
        if (!eraGroup.length) continue;
        desired.push(eraNodes.get(eraId));
        for (const entry of eraGroup) {
          if (entry.type === 'session') {
            seenSessionKeys.add(entry.key);
            const node = ensureSessionNode(entry.key);
            updateSessionNode(node, entry, renderCtx);
            desired.push(node);
          } else {
            const node = ensureItemNode(entry.thread.id);
            updateItemNode(node, entry.thread, renderCtx, { leaf: true });
            desired.push(node);
          }
        }
      }
      if (nextCursor) {
        desired.push(moreBtn);
      }
    }

    for (const [id, node] of itemNodes) {
      if (!seenIds.has(id)) {
        node.remove();
        itemNodes.delete(id);
      }
    }
    for (const [key, node] of sessionNodes) {
      if (!seenSessionKeys.has(key)) {
        node.remove();
        sessionNodes.delete(key);
      }
    }

    let cursor = listEl.firstChild;
    for (const target of desired) {
      if (target !== cursor) listEl.insertBefore(target, cursor);
      else cursor = cursor.nextSibling;
    }
    while (cursor) {
      const next = cursor.nextSibling;
      cursor.remove();
      cursor = next;
    }
  }

  function renderFiles({ projects, activeProjectId, browseProjectId, filePath, entries, loading }) {
    const targetProject = activeProjectId || browseProjectId || '';
    const rootProjects = !activeProjectId && !!browseProjectId;
    setData(fileUpBtn, 'projectId', targetProject);
    setData(fileUpBtn, 'path', filePath || '');
    setData(fileUpBtn, 'rootProjects', rootProjects ? '1' : '0');

    const setFileListHtml = html => {
      if (fileListEl._html !== html) {
        fileListEl._html = html;
        fileListEl.innerHTML = html;
      }
    };

    if (!targetProject) {
      setText(filePathEl, '모든 프로젝트');
      if (!fileUpBtn.disabled) fileUpBtn.disabled = true;
      setFileListHtml(projects.map(p => (
        `<div class="file-row-wrap">`
        + `<button type="button" class="file-row" data-project-pick="${esc(p.id)}" title="${esc(p.path || p.name)}">`
        + `${artifactIcon({ directory: true })}`
        + `<span class="file-name">${esc(p.name)}</span>`
        + `</button>`
        + `<button type="button" class="row-menu-btn" aria-label="${esc(p.name)} 파일 메뉴 열기" title="파일 메뉴 열기">${uiIcon('more')}</button>`
        + `</div>`
      )).join('') || '<p class="empty">등록된 프로젝트가 없습니다.</p>');
      return;
    }

    const proj = projects.find(p => p.id === targetProject);
    const displayPath = (!activeProjectId && proj ? `${proj.name}/` : '/') + (filePath || '');
    setText(filePathEl, displayPath);
    const upDisabled = !filePath && !rootProjects;
    if (fileUpBtn.disabled !== upDisabled) fileUpBtn.disabled = upDisabled;

    if (loading) {
      setFileListHtml('<p class="empty">폴더를 읽는 중입니다.</p>');
      return;
    }

    setFileListHtml((entries || []).map(entry => {
      const dir = Boolean(entry.directory || entry.isDirectory || entry.type === 'directory');
      const rel = entry.path || [filePath, entry.name].filter(Boolean).join('/');
      const label = artifactLabel({ ...entry, directory: dir });
      const isProtected = Boolean(entry.protected);
      const tagHtml = isProtected ? '<span class="file-row-tag" title="보호된 파일 · 위치 열기와 복사만 허용">보호</span>' : '';
      return `<div class="file-row-wrap">`
        + `<button type="button" class="file-row" data-project-id="${esc(targetProject)}" data-file="${esc(rel)}" data-directory="${dir ? 'yes' : 'no'}" data-protected="${isProtected ? '1' : '0'}" title="${esc(label + ' · ' + entry.name)}">`
        + `${artifactIcon({ ...entry, directory: dir })}`
        + `<span class="file-name">${esc(entry.name)}</span>`
        + tagHtml
        + `<span class="sr-only">${esc(label)}</span>`
        + `</button>`
        + `<button type="button" class="row-menu-btn" aria-label="${esc(entry.name)} 파일 메뉴 열기" title="파일 메뉴 열기">${uiIcon('more')}</button>`
        + `</div>`;
    }).join('') || '<p class="empty">빈 폴더입니다.</p>');
  }

  return {
    render(ctx) {
      const isFiles = ctx.mode === 'files';
      setHidden(listEl, isFiles);
      setHidden(filePaneEl, !isFiles);
      if (isFiles) renderFiles(ctx.fileState);
      else renderThreads(ctx);
    },
    tick(ctx) {
      if (ctx.mode === 'files') return;
      const now = Date.now();
      let anyLive = false;
      for (const [id, node] of itemNodes) {
        const thread = ctx.threads.get(id);
        if (thread && isThreadRunning(thread)) {
          anyLive = true;
          updateItemNode(node, thread, { ...ctx, now }, { leaf: node.classList.contains('session-leaf') });
        }
      }
      if (anyLive && sessionNodes.size > 0) {
        for (const [key, sNode] of sessionNodes) {
          if (sNode.dataset.status === 'running' || sNode.dataset.status === 'waiting') {
            const groupThreads = [...ctx.threads.values()].filter(t => t.conversationKey === key && t.kind !== 'conversation');
            const liveThread = groupThreads.find(isThreadRunning);
            if (liveThread) {
              setText(sNode._refs.timeEl, threadRowTime(liveThread, now));
            }
          }
        }
      }
    },
  };
}
