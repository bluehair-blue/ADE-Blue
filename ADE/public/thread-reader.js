// 오른쪽 집중 보기(.session-reader)와 1600px 이상 고정 미리보기(.preview-pane).
// 참여자 전환 칩, 의견 2열 비교, 4탭(응답 / 지시 · 도구 / 결과물 / 대화), 200ms 스트리밍 마크다운 배칭을 맡는다.
import { setMarkdown, showMarkdownPreview, isMarkdownArtifact } from './markdown.js';
import { copyTextVerified, markCopyButtonFeedback } from './ui-clipboard.js';
import { statusMark, STATUS_NAMES, uiIcon } from './monitor-icons.js';
import { artifactIcon } from './artifact-icons.js';
import { showImagePreview, patchHTML } from './ui-interaction.js';
import {
  displayText,
  sessionDurationLong,
  sessionWait,
  monitorOperation,
  pacingText,
  retryText,
  operationHistory,
  responseStatusText,
  toolGroups,
  toolPreview,
} from './monitor-data.js';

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

function setHidden(el, flag) {
  const next = Boolean(flag);
  if (el && el.hidden !== next) el.hidden = next;
}

function setTitle(el, value) {
  const next = String(value ?? '');
  if (el && el.title !== next) el.title = next;
}

function safeURL(value) {
  try {
    const u = new URL(value, location.href);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

function whenClock(at) {
  const t = stamp(at);
  return t ? new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
}

function formatInterventions(interventions = []) {
  return interventions.map(entry => ({
    kind: ({ message: '추가 지시', replace: '지시 교체' })[entry?.type] || '지시 변경',
    at: entry?.at || entry?.timestamp || '',
    text: typeof entry === 'string' ? entry : String(entry?.text ?? entry?.message ?? JSON.stringify(entry)),
  }));
}

function rawJson(value) {
  return JSON.stringify(value, (k, item) => k === 'data' && typeof item === 'string' && item.length > 1000 ? '[binary data]' : item, 2);
}

export function createThreadReader({
  readerEl,
  titleEl,
  resumeBtnEl,
  metaEl,
  participantsBarEl,
  participantChipsEl,
  compareBtnEl,
  tabsEl,
  tabCountToolsEl,
  tabCountArtifactsEl,
  tabCountConvEl,
  bodyEl,
  previewPaneEl,
  pinnedNameEl,
  pinnedExternalEl,
  pinnedRefreshEl,
  pinnedCloseEl,
  pinnedContentEl,
  pinnedPathEl,
  pinnedCopyPathEl,
  apiFetch,
  onSelectParticipant,
  onSelectTab,
  onToggleCompare,
  onOpenArtifact,
  onOpenFileLink,
  onFileFallback,
  onOpenFileMenu,
  onCloseFile,
  onResumeSession,
  onNotice,
}) {
  let detail = null;
  let detailSeq = null;
  let stateRef = null;
  let inlineArtifact = null;
  let inlineRenderedKey = '';
  let inlineController = null;
  let inlineOpenTicket = 0;
  let inlineManualRefreshId = null;
  let pinnedArtifact = null;
  let pinnedRenderedKey = '';
  let pinnedController = null;
  let pinnedOpenTicket = 0;
  let pinnedManualRefreshId = null;
  let standaloneFile = null;
  let standaloneRenderedKey = '';
  let standaloneController = null;
  let standaloneOpenTicket = 0;
  let standaloneReturnScroll = null;
  let streamTimer = null;
  let renderedSignature = '';
  let toolNodes = new Map();
  let activeProseEl = null;
  const CONV_STEP = 100;
  let convVisibleCount = CONV_STEP;
  let indicatorTab = null;
  let indicatorThreadId = null;
  let pendingSlideTab = null;
  let lastTabX = null;
  let lastTabW = null;
  let slideGen = 0;
  let slideResetTimer = null;
  let disposed = false;

  function clearTabSlide() {
    if (slideResetTimer) {
      clearTimeout(slideResetTimer);
      slideResetTimer = null;
    }
    delete tabsEl.dataset.indicatorSlide;
  }

  function syncTabIndicator({ forceSnap = false, fromObserver = false } = {}) {
    if (disposed || !tabsEl || tabsEl.hidden) return;
    const activeBtn = tabsEl.querySelector('.r-tab.active');
    if (!activeBtn) return;
    const navRect = tabsEl.getBoundingClientRect();
    const btnRect = activeBtn.getBoundingClientRect();
    if (!btnRect.width) return;
    const x = Math.round((btnRect.left - navRect.left + tabsEl.scrollLeft) * 100) / 100;
    const w = Math.round(btnRect.width * 100) / 100;
    const nextTab = activeBtn.dataset.tab || null;
    const wasPending = !fromObserver && pendingSlideTab !== null && pendingSlideTab === nextTab;
    if (!fromObserver) pendingSlideTab = null;

    const alreadyReady = tabsEl.dataset.indicatorReady === '1';
    const tabChanged = indicatorTab !== null && nextTab !== indicatorTab;
    const geomChanged = x !== lastTabX || w !== lastTabW;

    if (!forceSnap && !tabChanged && !geomChanged && alreadyReady) return;

    // 굵기(500→600) 전환 직후 ResizeObserver가 미세 폭 변화(<=2px)를 알려도 진행 중인 클릭 슬라이드를 끊지 않는다.
    if (fromObserver && !forceSnap && !tabChanged && tabsEl.dataset.indicatorSlide === '1'
      && lastTabX !== null && lastTabW !== null
      && Math.abs(x - lastTabX) <= 2 && Math.abs(w - lastTabW) <= 2) {
      tabsEl.style.setProperty('--tab-x', `${x}px`);
      tabsEl.style.setProperty('--tab-w', String(w));
      lastTabX = x;
      lastTabW = w;
      return;
    }

    const shouldSlide = !forceSnap
      && alreadyReady
      && wasPending
      && tabChanged
      && !matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (shouldSlide) {
      if (slideResetTimer) clearTimeout(slideResetTimer);
      const gen = ++slideGen;
      tabsEl.dataset.indicatorSlide = '1';
      slideResetTimer = setTimeout(() => {
        if (slideGen === gen) {
          delete tabsEl.dataset.indicatorSlide;
          slideResetTimer = null;
        }
      }, 260);
    } else {
      slideGen += 1;
      clearTabSlide();
    }

    tabsEl.style.setProperty('--tab-x', `${x}px`);
    tabsEl.style.setProperty('--tab-w', String(w));
    tabsEl.dataset.indicatorReady = '1';
    indicatorTab = nextTab;
    lastTabX = x;
    lastTabW = w;
  }

  const onTabTransitionEnd = event => {
    if (event.target === tabsEl && event.pseudoElement === '::after') clearTabSlide();
  };
  tabsEl?.addEventListener('transitionend', onTabTransitionEnd);

  const tabsResizeObserver = typeof ResizeObserver === 'function' && tabsEl
    ? new ResizeObserver(() => syncTabIndicator({ fromObserver: true }))
    : null;
  if (tabsResizeObserver && tabsEl) {
    tabsResizeObserver.observe(tabsEl);
    for (const btn of tabsEl.querySelectorAll('.r-tab[data-tab]')) {
      tabsResizeObserver.observe(btn);
    }
  }
  document.fonts?.ready?.then(() => { if (!disposed) syncTabIndicator({ fromObserver: true }); }).catch(() => {});

  function workerOf(workerId) {
    return (stateRef?.workers || []).find(w => w.id === workerId);
  }

  // 지시의 응답은 그 실행에서 나온 메시지들이다(participant.responses). 서버가 실행 기록에서 나눠 주고,
  // 실행 중에는 출력 조각을 마지막 메시지에 붙이다가 메시지가 끝났다는 알림(usage)에서 닫는다.
  // 위임 작업은 responses가 없고 output 하나가 응답이다.
  function appendResponseDelta(p, delta, at) {
    let last = p.responses.at(-1);
    if (!last?.open) {
      delta = delta.trimStart();
      if (!delta) return;
      last = { text: '', at, open: true };
      p.responses.push(last);
    }
    last.text += delta;
  }

  function closeResponse(p) {
    const last = p.responses.at(-1);
    if (!last?.open) return;
    delete last.open;
    last.text = last.text.trimEnd();
    if (!last.text) p.responses.pop();
  }

  function responseParts(p) {
    if (p.responses?.length) return p.responses;
    return p.output ? [{ text: p.output }] : [];
  }

  function syncResponseParts(container, p) {
    const parts = responseParts(p);
    if (!parts.length) {
      container.classList.remove('multi');
      container.innerHTML = p.error ? '' : `<p class="muted">${live.has(p.status) ? '응답을 기다리는 중입니다.' : '기록된 응답이 없습니다.'}</p>`;
      return;
    }
    container.querySelector(':scope > .muted')?.remove();
    container.classList.toggle('multi', parts.length > 1);
    parts.forEach((part, index) => {
      let node = container.children[index];
      if (!node) {
        node = document.createElement('section');
        node.className = 'response-part';
        node.innerHTML = '<time class="response-part-time" data-copy-skip=""></time><div></div>';
        container.append(node);
      }
      setText(node.firstElementChild, whenClock(part.at));
      setMarkdown(node.lastElementChild, part.text);
    });
    while (container.children.length > parts.length) container.lastElementChild.remove();
    syncCommandBlockStates();
  }

  function syncCommandBlockStates() {
    if (!activeProseEl || !detail?.thread) return;
    const thread = detail.thread;
    const tracked = !live.has(thread.status) && Array.isArray(thread.commandKeys) && thread.commandKeys.length > 0
      ? new Set(thread.commandKeys)
      : null;
    const copied = new Set(thread.copiedKeys || []);
    for (const block of activeProseEl.querySelectorAll('.markdown-code[data-shell-command="1"]')) {
      const key = block.dataset.commandKey;
      const btn = block.querySelector('[data-code-copy]');
      if (!tracked || !key || !tracked.has(key)) {
        if ('shellCopy' in block.dataset) delete block.dataset.shellCopy;
        if (btn) {
          if (btn.dataset.copyDefaultTitle !== '명령 코드 복사') btn.dataset.copyDefaultTitle = '명령 코드 복사';
          setAttr(btn, 'aria-label', '명령 코드 복사');
          if (!btn.dataset.copyState) setTitle(btn, '명령 코드 복사');
        }
        continue;
      }
      const done = copied.has(key);
      const nextState = done ? 'done' : 'pending';
      if (block.dataset.shellCopy !== nextState) block.dataset.shellCopy = nextState;
      if (btn) {
        const label = done ? '명령 코드 다시 복사 (복사됨)' : '명령 코드 복사 (미복사)';
        if (btn.dataset.copyDefaultTitle !== label) btn.dataset.copyDefaultTitle = label;
        setAttr(btn, 'aria-label', label);
        if (!btn.dataset.copyState) setTitle(btn, label);
      }
    }
  }

  // 응답이 여럿이면 마지막 응답의 머리부터 보인다. 마지막이 짧으면 브라우저가 맨 아래에 맞춰 앞 응답의 끝이 함께 보인다.
  function showLatestResponse() {
    const parts = bodyEl.querySelectorAll('.run-output-stream > .response-part');
    if (parts.length < 2) return;
    bodyEl.scrollTop += parts[parts.length - 1].getBoundingClientRect().top - bodyEl.getBoundingClientRect().top - 16;
  }

  function providerLabel(id) {
    return (stateRef?.providers || []).find(p => p.id === id)?.name
      || ({ gpt: 'GPT', gemini: 'Gemini', claude: 'Claude', copilot: 'Copilot' })[id]
      || id || '';
  }

  function projectNameOf(id) {
    return (stateRef?.projects || []).find(p => p.id === id)?.name || '';
  }

  async function copyText(text, okMessage = '복사되었습니다.', button = null) {
    await copyTextVerified(String(text ?? ''), { label: okMessage, okMessage, source: 'reader', button });
  }

  async function copyArtifactPath(artifact, button = null) {
    const targetPath = String(artifact?.path || artifact?.name || '').trim();
    if (!targetPath) {
      markCopyButtonFeedback(button, false, 'EMPTY_PATH');
      onNotice?.({ kind: 'error', title: '복사할 파일 경로가 없습니다.', code: 'EMPTY_PATH' });
      return;
    }
    await copyTextVerified(targetPath, {
      label: '파일 경로',
      okMessage: '파일 경로를 복사했습니다.',
      okHint: targetPath,
      source: 'path',
      button,
    });
  }

  function notifyRefreshResult(result, error = null) {
    if (error) {
      onNotice?.({
        kind: 'error',
        title: '파일을 새로고침하지 못했습니다.',
        hint: error.message || '잠시 후 다시 시도해 주세요.',
      });
      return;
    }
    if (!result || result.status === 'aborted') return;
    if (result.status === 'ok') {
      onNotice?.({ kind: 'ok', title: '파일을 새로고침했습니다.' });
    } else if (result.status === 'loading') {
      onNotice?.({ kind: 'info', title: '미리보기를 다시 불러옵니다.' });
    } else {
      onNotice?.({
        kind: 'error',
        title: '파일을 새로고침하지 못했습니다.',
        hint: result.error || '파일을 읽지 못했습니다.',
      });
    }
  }

  async function renderArtifactInto(box, artifact, { force = false, controllerRef, reportError = true }) {
    controllerRef.current?.abort();
    const controller = controllerRef.current = new AbortController();
    box.replaceChildren();
    if (!artifact) {
      box.innerHTML = '<p class="empty">결과물을 선택하면 미리보기가 열립니다.</p>';
      return { status: 'error', error: '표시할 파일이 없습니다.' };
    }
    const url = safeURL(artifact.url);
    if (!url) {
      box.innerHTML = '<p class="empty">파일 주소를 준비하는 중입니다.</p>';
      return { status: 'error', error: '파일 주소를 준비하는 중입니다.' };
    }
    const u = new URL(url);
    u.searchParams.set('_ade_v', String(force ? Date.now() : artifact.version || ''));
    const name = (artifact.path || artifact.name || '').toLowerCase();

    if (artifact.kind === 'image' || /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/.test(name)) {
      const img = document.createElement('img');
      img.alt = artifact.name || '결과 이미지';
      const settled = new Promise(resolve => {
        const done = res => {
          img.onload = null;
          img.onerror = null;
          controller.signal.removeEventListener('abort', onAbort);
          resolve(res);
        };
        const onAbort = () => done({ status: 'aborted' });
        controller.signal.addEventListener('abort', onAbort, { once: true });
        img.onload = () => done({ status: 'ok' });
        img.onerror = () => {
          if (!controller.signal.aborted && reportError) onNotice?.('이미지를 불러오지 못했습니다.', true);
          done({ status: 'error', error: '이미지를 불러오지 못했습니다.' });
        };
      });
      img.src = u.href;
      showImagePreview(box, img);
      return settled;
    }
    if (['audio', 'video'].includes(artifact.kind) || /\.(mp4|webm|mp3|wav|ogg)$/.test(name)) {
      const media = document.createElement(artifact.kind === 'audio' || /\.(mp3|wav|ogg)$/.test(name) ? 'audio' : 'video');
      media.controls = true;
      media.preload = 'metadata';
      media.src = u.href;
      box.append(media);
      return { status: 'loading' };
    }
    if (['program', 'html', 'web', 'app', 'pdf'].includes(artifact.kind) || /\.(html?|pdf)$/.test(name)) {
      const frame = document.createElement('iframe');
      frame.title = artifact.name || '결과물 미리보기';
      frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups' + (u.origin !== location.origin ? ' allow-same-origin' : ''));
      frame.src = u.href;
      box.append(frame);
      return { status: 'loading' };
    }

    const pre = document.createElement('pre');
    pre.textContent = '파일을 읽는 중입니다.';
    box.append(pre);
    try {
      const res = await apiFetch(u.href, { method: 'GET', signal: controller.signal });
      if (!res.ok) throw new Error(`파일 읽기 실패 (${res.status})`);
      const text = await res.text();
      if (controller.signal.aborted) return { status: 'aborted' };
      if (isMarkdownArtifact(artifact, res)) {
        showMarkdownPreview(box, text, u.href);
        return { status: 'ok' };
      }
      let formatted = text;
      if (/\.json$/i.test(name)) {
        try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      }
      pre.textContent = formatted;
      return { status: 'ok' };
    } catch (err) {
      if (controller.signal.aborted) return { status: 'aborted' };
      pre.textContent = err.message;
      return { status: 'error', error: err.message };
    }
  }

  const inlineCtrlHolder = { get current() { return inlineController; }, set current(v) { inlineController = v; } };
  const pinnedCtrlHolder = { get current() { return pinnedController; }, set current(v) { pinnedController = v; } };
  const standaloneCtrlHolder = { get current() { return standaloneController; }, set current(v) { standaloneController = v; } };

  async function openAndSyncArtifact(artifact, { throwOnError = false } = {}) {
    if (!artifact?.projectId || !artifact?.path) return artifact;
    try {
      const opened = await onOpenArtifact?.(artifact.projectId, artifact.path);
      return opened || artifact;
    } catch (err) {
      if (throwOnError) throw err;
      return artifact;
    }
  }

  async function setPinned(artifact, { force = false, notifyServer = true, throwOnError = false, reportError = true } = {}) {
    const ticket = ++pinnedOpenTicket;
    if (!artifact) {
      pinnedArtifact = null;
      pinnedRenderedKey = '';
      pinnedController?.abort();
      delete document.body.dataset.preview;
      pinnedContentEl.replaceChildren();
      return { status: 'ok' };
    }
    document.body.dataset.preview = 'open';
    const target = notifyServer ? await openAndSyncArtifact(artifact, { throwOnError }) : artifact;
    if (ticket !== pinnedOpenTicket) return { status: 'aborted' };
    pinnedArtifact = target;
    setText(pinnedNameEl, target.name || target.path || '결과물');
    setText(pinnedPathEl, target.path || target.name || '');
    const href = safeURL(target.url);
    if (href) pinnedExternalEl.href = href;
    else pinnedExternalEl.removeAttribute('href');
    const renderKey = `${target.id}:${force ? Date.now() : target.version || ''}`;
    if (!force && pinnedRenderedKey === renderKey) return { status: 'ok' };
    pinnedRenderedKey = renderKey;
    return renderArtifactInto(pinnedContentEl, target, { force, controllerRef: pinnedCtrlHolder, reportError });
  }

  pinnedCloseEl.onclick = () => { void setPinned(null); };
  pinnedRefreshEl.onclick = async () => {
    if (!pinnedArtifact) return;
    const targetId = pinnedArtifact.id;
    pinnedManualRefreshId = targetId;
    try {
      const result = await setPinned(pinnedArtifact, { force: true, notifyServer: true, throwOnError: true, reportError: false });
      if (pinnedArtifact?.id === targetId) notifyRefreshResult(result);
    } catch (err) {
      if (pinnedArtifact?.id === targetId) notifyRefreshResult(null, err);
    } finally {
      if (pinnedManualRefreshId === targetId) pinnedManualRefreshId = null;
    }
  };
  pinnedCopyPathEl.onclick = () => { if (pinnedArtifact) void copyArtifactPath(pinnedArtifact, pinnedCopyPathEl); };
  pinnedPathEl?.addEventListener('click', event => {
    if (!pinnedArtifact) return;
    onOpenFileMenu?.({
      target: { projectId: pinnedArtifact.projectId, path: pinnedArtifact.path },
      anchorEl: pinnedPathEl,
      byKeyboard: event.detail === 0,
    });
  });
  pinnedPathEl?.addEventListener('contextmenu', event => {
    if (!pinnedArtifact || event.shiftKey || !getSelection().isCollapsed) return;
    event.preventDefault();
    onOpenFileMenu?.({
      target: { projectId: pinnedArtifact.projectId, path: pinnedArtifact.path },
      anchorEl: pinnedPathEl,
      x: event.clientX,
      y: event.clientY,
      byKeyboard: false,
    });
  });

  function openStandalone(artifact) {
    standaloneOpenTicket += 1;
    inlineOpenTicket += 1;
    if (!standaloneFile) standaloneReturnScroll = bodyEl.scrollTop;
    standaloneFile = artifact;
    renderedSignature = '';
    renderHeader();
    renderBody();
    bodyEl.scrollTop = 0;
  }

  // 응답이나 문서에 걸린 파일 링크의 프로젝트·기준 문서 계산 (좌클릭·우클릭 공용)
  function fileLinkTarget(anchor) {
    const inDocument = anchor.closest('.markdown-preview');
    const source = !inDocument ? null : pinnedContentEl.contains(anchor) ? pinnedArtifact : standaloneFile || inlineArtifact;
    const projectId = source?.projectId || activeParticipant()?.projectId || detail?.thread?.projectId || null;
    const link = anchor.dataset.fileLink || '';
    return {
      ...(projectId ? { projectId } : {}),
      link,
      ...(source?.path ? { from: source.path } : {}),
    };
  }

  function resolveContextTarget(el) {
    const anchor = el.closest?.('a[data-file-link]');
    if (anchor) return { target: fileLinkTarget(anchor), anchorEl: anchor };

    const targetBtn = el.closest?.('.target-file-btn[data-file-target]');
    if (targetBtn) {
      const projectId = activeParticipant()?.projectId || detail?.thread?.projectId || null;
      return { target: { ...(projectId ? { projectId } : {}), link: targetBtn.dataset.fileTarget }, anchorEl: targetBtn };
    }

    const artRow = el.closest?.('.artifact-row[data-artifact]') || el.closest?.('.artifact-row-wrap')?.querySelector('.artifact-row[data-artifact]');
    if (artRow) {
      const chosen = (detail?.artifacts || []).find(a => a.id === artRow.dataset.artifact);
      if (chosen) return { target: { projectId: chosen.projectId, path: chosen.path }, anchorEl: el.closest?.('.row-menu-btn') || artRow };
    }

    const pathBtn = el.closest?.('.inline-preview-title[data-file-path]');
    if (pathBtn) {
      const art = standaloneFile || inlineArtifact;
      if (art?.path) return { target: { projectId: art.projectId, path: art.path }, anchorEl: pathBtn };
    }
    return null;
  }

  // 응답이나 문서에 걸린 파일 링크. 옆 미리보기 열이 있는 폭이면 거기에, 아니면 이 보기 자리에 연다.
  // 문서 미리보기 안의 링크는 그 문서가 있는 폴더를 기준으로 푼다.
  async function openFileTarget(target, anchorEl = null) {
    const looksAbsolute = typeof target?.link === 'string' && (/^file:/i.test(target.link) || /^[a-z]:[\\/]/i.test(target.link));
    try {
      if (!target?.projectId && !looksAbsolute) throw new Error('이 링크가 속한 프로젝트를 알 수 없습니다.');
      const opened = await onOpenFileLink?.(target);
      if (!opened?.id) throw new Error('이 파일은 미리보기로 열 수 없습니다.');
      if (matchMedia('(min-width: 1600px)').matches) await setPinned(opened, { notifyServer: false });
      else openStandalone(opened);
    } catch (err) {
      if (err?.inspect && onFileFallback) {
        if (err.inspect.code === 'NOT_FOUND' || !err.inspect.actions?.reveal?.allowed) {
          onNotice?.(err.message, true);
        }
        onFileFallback({ inspect: err.inspect, target, anchorEl });
      } else {
        onNotice?.(err.message, true);
      }
    }
  }

  for (const root of [bodyEl, pinnedContentEl]) {
    const activate = event => {
      const anchor = event.target.closest?.('a[data-file-link]');
      if (!anchor) return;
      // 링크의 글을 끌어서 고른 것은 누른 것이 아니다.
      if (event.type === 'keydown' ? event.key !== 'Enter' : !getSelection().isCollapsed) return;
      event.preventDefault();
      void openFileTarget(fileLinkTarget(anchor), anchor);
    };
    const openMenuByContext = event => {
      if (event.shiftKey || !getSelection().isCollapsed) return;
      const found = resolveContextTarget(event.target);
      if (!found) return;
      event.preventDefault();
      const byKeyboard = event.button !== 2 || (event.clientX === 0 && event.clientY === 0);
      onOpenFileMenu?.({ target: found.target, anchorEl: found.anchorEl, x: byKeyboard ? null : event.clientX, y: byKeyboard ? null : event.clientY, byKeyboard });
    };
    const openMenuByKey = event => {
      // ContextMenu 키는 브라우저가 contextmenu 이벤트를 직접 내므로 Shift+F10만 처리해 이중 요청을 막는다.
      if (!(event.shiftKey && event.key === 'F10')) return;
      const found = resolveContextTarget(event.target);
      if (!found) return;
      event.preventDefault();
      onOpenFileMenu?.({ target: found.target, anchorEl: found.anchorEl, byKeyboard: true });
    };
    root.addEventListener('click', activate);
    root.addEventListener('keydown', activate);
    root.addEventListener('contextmenu', openMenuByContext);
    root.addEventListener('keydown', openMenuByKey);
  }

  participantChipsEl.addEventListener('click', event => {
    const btn = event.target.closest('.p-chip[data-participant-id]');
    if (btn) onSelectParticipant?.(btn.dataset.participantId);
  });

  compareBtnEl.addEventListener('click', () => onToggleCompare?.());
  resumeBtnEl?.addEventListener('click', () => {
    if (!detail?.conversation?.resumable || !detail.conversation?.key) return;
    onResumeSession?.({
      projectId: detail.conversation.projectId || detail.thread?.projectId || undefined,
      conversationKey: detail.conversation.key,
    });
  });

  tabsEl.addEventListener('click', event => {
    const btn = event.target.closest('.r-tab[data-tab]');
    if (btn) {
      pendingSlideTab = btn.dataset.tab || null;
      onSelectTab?.(btn.dataset.tab);
    }
  });

  function activeParticipant() {
    if (!detail?.participants?.length) return null;
    return detail.participants.find(p => p.id === stateRef?.participantId) || detail.participants[0];
  }

  function renderHeader(now = Date.now()) {
    if (standaloneFile) {
      setText(titleEl, standaloneFile.name || standaloneFile.path || '파일 미리보기');
      setHidden(resumeBtnEl, true);
      const pName = !stateRef?.projectId || standaloneFile.projectId !== stateRef.projectId
        ? projectNameOf(standaloneFile.projectId)
        : '';
      metaEl._html = null;
      setText(metaEl, [pName, standaloneFile.path].filter(Boolean).join(' · '));
      setHidden(participantsBarEl, true);
      setHidden(tabsEl, true);
      clearTabSlide();
      pendingSlideTab = null;
      return;
    }
    setHidden(tabsEl, false);
    if (!detail?.thread) {
      setText(titleEl, '지시를 선택하면 상세 내용이 표시됩니다');
      setHidden(resumeBtnEl, true);
      metaEl._html = null;
      setText(metaEl, '');
      setHidden(participantsBarEl, true);
      setText(tabCountToolsEl, '');
      setText(tabCountArtifactsEl, '');
      setText(tabCountConvEl, '');
      indicatorThreadId = null;
      pendingSlideTab = null;
      syncTabIndicator({ forceSnap: true });
      return;
    }

    const thread = detail.thread;
    const p = activeParticipant();
    setText(titleEl, thread.title || (thread.kind === 'conversation' ? '이전 대화' : '지시 준비 중'));
    if (resumeBtnEl) {
      const canResume = Boolean(detail.conversation?.resumable && detail.conversation?.key);
      setHidden(resumeBtnEl, !canResume);
      if (canResume) {
        const convLabel = detail.conversation.title || thread.title || '선택한 세션';
        setTitle(resumeBtnEl, `새 Pi 콘솔에서 이어가기 · ${convLabel}`);
      }
    }

    const metaParts = [];
    if (p) {
      const roleLabel = p.role === 'director' ? '디렉터' : p.role === 'opinion' ? '의견' : '보조';
      const prov = providerLabel(p.provider);
      const modelInfo = [prov, p.model && p.model !== prov ? p.model : '', p.thinkingLevel || ''].filter(Boolean).join(' · ');
      metaParts.push([roleLabel, modelInfo].filter(Boolean).join(' · '));
      const dur = sessionDurationLong(p, now);
      if (dur) metaParts.push((live.has(p.status) ? '경과 ' : '소요 ') + dur);
    } else if (thread.kind === 'conversation') {
      metaParts.push('이전 대화');
    }
    const projName = !stateRef?.projectId || thread.projectId !== stateRef.projectId
      ? projectNameOf(thread.projectId)
      : '';
    const convTitle = detail.conversation?.title || '';
    const titleNorm = String(thread.title || '').trim();
    const convNorm = String(convTitle).trim();
    const convDistinct = convNorm && titleNorm && !convNorm.startsWith(titleNorm) && !titleNorm.startsWith(convNorm);
    const contextText = projName && convDistinct ? `${projName} › ${convNorm}` : (projName || (convDistinct ? convNorm : ''));
    const metaHtml = metaParts.map(item => `<span>${esc(item)}</span>`);
    if (contextText) metaHtml.push(`<span class="meta-context" title="${esc(contextText)}">${esc(contextText)}</span>`);
    const nextMetaHtml = metaHtml.join('');
    if (metaEl._html !== nextMetaHtml) {
      metaEl._html = nextMetaHtml;
      metaEl.innerHTML = nextMetaHtml;
    }

    const participants = detail.participants || [];
    if (participants.length > 1) {
      setHidden(participantsBarEl, false);
      let opIdx = 0;
      const chipsHtml = participants.map(item => {
        if (item.role === 'opinion') opIdx++;
        const label = item.role === 'director'
          ? `디렉터 · ${providerLabel(item.provider) || item.model || '메인'}`
          : item.role === 'opinion'
            ? `의견 ${opIdx} · ${providerLabel(item.provider) || item.model || ''}`
            : `보조 · ${providerLabel(item.provider) || item.title || ''}`;
        const w = item.status === 'waiting' ? sessionWait(item, workerOf(item.workerId), now) : null;
        const isActive = !stateRef?.compareOpinions && p?.id === item.id;
        return `<button type="button" class="p-chip${isActive ? ' active' : ''}${item.status === 'failed' ? ' failed' : ''}" data-participant-id="${esc(item.id)}">`
          + `${statusMark(item.status || 'completed', { remaining: w?.fraction })}`
          + `<span>${esc(label)}</span>`
          + `</button>`;
      }).join('');
      if (participantChipsEl._html !== chipsHtml) {
        participantChipsEl._html = chipsHtml;
        participantChipsEl.innerHTML = chipsHtml;
      }
      const opinions = participants.filter(item => item.role === 'opinion');
      setHidden(compareBtnEl, opinions.length < 2);
      compareBtnEl.classList.toggle('active', Boolean(stateRef?.compareOpinions && opinions.length >= 2));
    } else {
      setHidden(participantsBarEl, true);
    }

    let toolTotal = 0;
    if (p) {
      const evs = p.events || [];
      if (p._toolGroupCountLen !== evs.length) {
        p._toolGroupCountLen = evs.length;
        p._toolGroupCount = toolGroups(evs).size;
      }
      toolTotal = Math.max(Number(p.toolCount) || 0, p._toolGroupCount);
    }
    const artTotal = (detail.artifacts || []).length;
    const convTotal = Number(detail.totalMessages) || (detail.messages || []).length;
    setText(tabCountToolsEl, toolTotal ? String(toolTotal) : '');
    setText(tabCountArtifactsEl, artTotal ? String(artTotal) : '');
    setText(tabCountConvEl, convTotal ? String(convTotal) : '');

    for (const btn of tabsEl.querySelectorAll('.r-tab[data-tab]')) {
      btn.classList.toggle('active', btn.dataset.tab === stateRef?.tab);
    }
    const threadSwitched = detail.thread.id !== indicatorThreadId;
    indicatorThreadId = detail.thread.id;
    if (threadSwitched) pendingSlideTab = null;
    // 1초 tick·200ms 스트리밍 flush에서는 강제 동기 레이아웃을 피하고, 실제 탭 전환·초기 배치만 즉시 계산한다.
    // SSE 카운트 자릿수 변화로 폭이 바뀐 경우는 각 .r-tab의 ResizeObserver가 레이아웃 완료 후 무리플로 스냅한다.
    if (tabsEl.dataset.indicatorReady !== '1' || stateRef?.tab !== indicatorTab || pendingSlideTab !== null) {
      syncTabIndicator({ forceSnap: threadSwitched });
    }
  }

  function bindRequestViewer(detailsEl, participant) {
    const select = detailsEl.querySelector('.request-select');
    const pre = detailsEl.querySelector('pre');
    const note = detailsEl.querySelector('.request-note');
    let ticket = 0, list = [];

    async function loadOne() {
      const item = list[Number(select.value)];
      if (!item || !participant?.workerId) return;
      const mine = ++ticket;
      setText(pre, '요청 원문을 읽는 중입니다.');
      try {
        const res = await apiFetch(`/api/requests?workerId=${encodeURIComponent(participant.workerId)}&id=${encodeURIComponent(item.id)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `요청 조회 실패 (${res.status})`);
        if (mine === ticket) setText(pre, rawJson(data));
      } catch (err) {
        if (mine === ticket) setText(pre, err.message);
      }
    }

    select.onchange = loadOne;
    detailsEl.addEventListener('toggle', async () => {
      const mine = ++ticket;
      list = [];
      select.replaceChildren();
      select.hidden = true;
      setText(pre, '');
      setText(note, '');
      if (!detailsEl.open) return;
      if (!participant?.workerId) {
        setText(note, '워커 정보가 없어 요청 원문을 찾을 수 없습니다.');
        return;
      }
      setText(note, '요청 기록을 찾는 중입니다.');
      try {
        const res = await apiFetch(`/api/requests?workerId=${encodeURIComponent(participant.workerId)}&summary=1`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `요청 목록 조회 실패 (${res.status})`);
        if (mine !== ticket) return;
        list = Array.isArray(data) ? data : data.requests || [];
      } catch (err) {
        if (mine === ticket) setText(note, '요청 기록을 불러오지 못했습니다: ' + err.message);
        return;
      }
      if (!list.length) {
        setText(note, '이 워커가 보낸 요청 기록이 없습니다.');
        return;
      }
      select.replaceChildren(...list.map((item, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = item.at ? whenClock(item.at) : item.id || `요청 ${idx + 1}`;
        return opt;
      }));
      const start = stamp(participant.startedAt), end = stamp(participant.endedAt);
      let chosen = list.length - 1;
      if (start) {
        for (let i = list.length - 1; i >= 0; i--) {
          const at = stamp(list[i].at);
          if (at && at >= start - 1000 && (!end || at <= end + 5000)) { chosen = i; break; }
        }
      }
      select.value = String(chosen);
      select.hidden = list.length < 2;
      setText(note, `이 워커가 보낸 요청 ${list.length}건 · 인증 비밀값 제외`);
      await loadOne();
    });
  }

  function updateToolsList(container, participant) {
    const groups = toolGroups(participant?.events || []);
    const validKeys = new Set(groups.keys());
    for (const [k, node] of toolNodes) {
      if (!validKeys.has(k)) {
        node.remove();
        toolNodes.delete(k);
      }
    }
    if (!groups.size) {
      if (!container.querySelector('.empty')) container.innerHTML = '<p class="empty">기록된 도구 호출이 없습니다.</p>';
      return;
    }
    container.querySelector('.empty')?.remove();
    let prev = null;
    for (const [k, group] of groups) {
      let node = toolNodes.get(k);
      if (!node) {
        node = document.createElement('details');
        node.className = 'tool-line';
        node.dataset.toolKey = k;
        node.innerHTML = '<summary><span class="tool-name"></span><span class="tool-preview"></span><span class="tool-status"></span></summary><pre></pre>';
        node._refs = {
          nameEl: node.querySelector('.tool-name'),
          prevEl: node.querySelector('.tool-preview'),
          statusEl: node.querySelector('.tool-status'),
          preEl: node.querySelector('pre'),
        };
        node.addEventListener('toggle', () => {
          setText(node._refs.preEl, node.open ? displayText(node._payload) : '');
        });
        toolNodes.set(k, node);
      }
      const { nameEl, prevEl, statusEl, preEl } = node._refs;
      const { start, end } = group;
      node._payload = { input: start?.args ?? start?.input, output: end?.result ?? end?.output, error: end?.error };
      const failed = Boolean(end && (end.isError || end.error || end.type === 'tool_error' || end.result?.isError || end.result?.details?.isError));
      const name = start?.name || end?.name || start?.tool || end?.tool || '도구';
      setText(nameEl, name);
      const preview = toolPreview(group);
      setText(prevEl, preview);
      setTitle(prevEl, preview);
      statusEl.classList.toggle('failed', failed);
      const durSeconds = start?.at && end?.at ? Math.max(0, Math.round((stamp(end.at) - stamp(start.at)) / 1000)) : null;
      const label = end ? (failed ? '실패' : '종료') : '실행 중';
      const statusHtml = `${durSeconds != null ? `${durSeconds}초 · ` : ''}${uiIcon(end ? (failed ? 'error' : 'check') : 'running')}<span>${label}</span>`;
      if (statusEl._html !== statusHtml) {
        statusEl._html = statusHtml;
        patchHTML(statusEl, statusHtml);
      }
      if (node.open) setText(preEl, displayText(node._payload));

      const expected = prev ? prev.nextElementSibling : container.firstElementChild;
      if (expected !== node) container.insertBefore(node, expected);
      prev = node;
    }
  }

  function updateRetryBanner(root, participant, now = Date.now()) {
    const retryBox = root.querySelector('.run-retry');
    const historyBox = root.querySelector('.retry-history');
    if (!retryBox || !historyBox || !participant) return;
    const worker = workerOf(participant.workerId);
    const op = monitorOperation(worker);
    const wait = participant.status === 'waiting' ? sessionWait(participant, worker, now) : null;
    const activeOp = op && (!op.runId || op.runId === participant.runId) && live.has(participant.status);
    if (activeOp) {
      setHidden(retryBox, false);
      setText(retryBox.querySelector('.retry-status'), op.kind === 'pacing' ? pacingText(op, now) : retryText(op, now));
    } else if (wait) {
      setHidden(retryBox, false);
      setText(retryBox.querySelector('.retry-status'), `${wait.kind === 'pacing' ? '호출 간격 조절' : '자동 재시도'} · ${wait.seconds}초 후`);
    } else {
      setHidden(retryBox, true);
    }

    const hist = operationHistory({ events: participant.events || [] });
    setHidden(historyBox, !hist.length);
    if (hist.length) {
      const sig = JSON.stringify(hist);
      if (historyBox._sig !== sig) {
        historyBox._sig = sig;
        historyBox.querySelector('ul').replaceChildren(...hist.map(entry => {
          const li = document.createElement('li');
          li.textContent = [whenClock(entry.at), entry.text, entry.reason].filter(Boolean).join(' · ');
          return li;
        }));
      }
    }
  }

  function renderResponseBody() {
    const participants = detail.participants || [];
    const opinions = participants.filter(p => p.role === 'opinion');
    if (stateRef?.compareOpinions && opinions.length >= 2) {
      activeProseEl = null;
      const wrap = document.createElement('div');
      wrap.className = 'opinion-compare';
      opinions.forEach((op, idx) => {
        const col = document.createElement('section');
        col.className = 'opinion-col';
        col.dataset.opinionId = op.id;
        const head = document.createElement('div');
        head.className = 'opinion-col-head';
        const label = document.createElement('span');
        label.textContent = [`의견 ${idx + 1}`, providerLabel(op.provider), op.model, STATUS_NAMES[op.status] || '', op.route].filter(Boolean).join(' · ');
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'copy-btn ghost-btn';
        copyBtn.dataset.markdownCopy = '';
        copyBtn.textContent = '마크다운 원문 복사';
        copyBtn.onclick = () => void copyText(op.output || '', '마크다운 원문을 복사했습니다.', copyBtn);
        head.append(label, copyBtn);
        col.append(head);
        if (op.error) {
          const err = document.createElement('p');
          err.className = 'failure-banner';
          err.textContent = op.error;
          col.append(err);
        }
        const md = document.createElement('div');
        if (op.output) setMarkdown(md, op.output);
        else {
          md.className = 'muted';
          md.textContent = live.has(op.status) ? '의견을 작성하는 중입니다.' : '기록된 응답이 없습니다.';
        }
        col.append(md);
        wrap.append(col);
      });
      bodyEl.replaceChildren(wrap);
      return;
    }

    const p = activeParticipant();
    if (!p) {
      activeProseEl = null;
      const msgs = detail.messages || [];
      const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
      if (lastAssistant) {
        const article = document.createElement('article');
        article.className = 'prose';
        const bar = document.createElement('div');
        bar.className = 'prose-toolbar';
        const info = document.createElement('span');
        info.textContent = '이전 대화의 마지막 응답';
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'copy-btn ghost-btn';
        copyBtn.dataset.markdownCopy = '';
        copyBtn.textContent = '마크다운 원문 복사';
        copyBtn.onclick = () => void copyText(lastAssistant.text, '마크다운 원문을 복사했습니다.', copyBtn);
        bar.append(info, copyBtn);
        const content = document.createElement('div');
        setMarkdown(content, lastAssistant.text);
        article.append(bar, content);
        bodyEl.replaceChildren(article);
      } else {
        bodyEl.innerHTML = '<p class="empty">표시할 응답이 없습니다. 대화 탭에서 전체 기록을 볼 수 있습니다.</p>';
      }
      return;
    }

    const article = document.createElement('article');
    article.className = 'prose';
    if (p.status === 'failed' || p.error) {
      const banner = document.createElement('div');
      banner.className = 'failure-banner';
      banner.setAttribute('role', 'alert');
      banner.textContent = p.error || '실행 중 오류가 발생했습니다.';
      article.append(banner);
    }

    const toolbar = document.createElement('div');
    toolbar.className = 'prose-toolbar';
    const statusInfo = document.createElement('span');
    statusInfo.className = 'stream-status-text';
    statusInfo.textContent = responseStatusText(p, STATUS_NAMES[p.status]);
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-btn ghost-btn';
    copyBtn.dataset.markdownCopy = '';
    copyBtn.textContent = '마크다운 원문 복사';
    copyBtn.onclick = () => void copyText(activeParticipant()?.output || '', '마크다운 원문을 복사했습니다.', copyBtn);
    toolbar.append(statusInfo, copyBtn);

    const content = document.createElement('div');
    content.className = 'run-output-stream';
    activeProseEl = content;
    syncResponseParts(content, p);
    article.append(toolbar, content);
    bodyEl.replaceChildren(article);
  }

  function renderToolsBody() {
    activeProseEl = null;
    toolNodes = new Map();
    const p = activeParticipant();
    if (!p) {
      bodyEl.innerHTML = '<p class="empty">실행 기록이 없는 이전 대화입니다.</p>';
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'tools-tab-root';
    wrap.innerHTML = `
      <div class="run-retry" hidden><span class="retry-status" role="status"></span></div>
      <details class="retry-history" hidden><summary>호출 대기·재시도 기록</summary><ul></ul></details>
      <section class="detail-section instruction-section">
        <div class="section-head">
          <h3>전달된 지시 원문</h3>
          <button type="button" class="copy-btn inst-copy-btn" data-markdown-copy="">마크다운 원문 복사</button>
        </div>
        <div class="run-instruction"></div>
      </section>
      <section class="detail-section files-section" hidden>
        <div class="section-head"><h3>대상 파일</h3></div>
        <ul class="target-files-list"></ul>
      </section>
      <section class="detail-section interventions-section" hidden>
        <div class="section-head"><h3>추가 지시 이력</h3></div>
        <ol class="interventions-list"></ol>
      </section>
      <section class="detail-section tool-calls-section">
        <div class="section-head"><h3>도구 실행</h3></div>
        <div class="run-tools"></div>
      </section>
      <details class="detail-section run-requests">
        <summary>실제 요청 원문</summary>
        <p class="request-note"></p>
        <select class="request-select" aria-label="요청 선택" hidden></select>
        <pre></pre>
      </details>
    `;

    const instCopyBtn = wrap.querySelector('.inst-copy-btn');
    instCopyBtn.onclick = () => void copyText(p.instruction || '', '지시 원문을 복사했습니다.', instCopyBtn);
    const instEl = wrap.querySelector('.run-instruction');
    if (p.instruction) setMarkdown(instEl, p.instruction);
    else instEl.innerHTML = '<p class="muted">기록된 지시 원문이 없습니다.</p>';

    const files = Array.isArray(p.files) ? p.files : [];
    const filesSec = wrap.querySelector('.files-section');
    filesSec.hidden = !files.length;
    if (files.length) {
      const projectId = p.projectId || detail?.thread?.projectId || null;
      filesSec.querySelector('ul').replaceChildren(...files.map(f => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'target-file-btn mono';
        btn.dataset.fileTarget = String(f);
        const label = document.createElement('span');
        label.className = 'target-file-label';
        label.textContent = String(f);
        btn.append(label);
        btn.title = '클릭: 미리보기 또는 열기 선택 · 우클릭: 파일 메뉴';
        btn.onclick = () => void openFileTarget({ ...(projectId ? { projectId } : {}), link: String(f) }, btn);
        li.append(btn);
        return li;
      }));
    }

    const interventions = formatInterventions(p.interventions);
    const intSec = wrap.querySelector('.interventions-section');
    intSec.hidden = !interventions.length;
    if (interventions.length) {
      intSec.querySelector('ol').replaceChildren(...interventions.map(entry => {
        const li = document.createElement('li');
        li.textContent = [entry.kind, entry.at ? whenClock(entry.at) : '', entry.text].filter(Boolean).join(' · ');
        return li;
      }));
    }

    updateRetryBanner(wrap, p);
    updateToolsList(wrap.querySelector('.run-tools'), p);
    bindRequestViewer(wrap.querySelector('.run-requests'), p);
    bodyEl.replaceChildren(wrap);
  }

  async function selectInlineArtifact(artifact, { force = false, notifyServer = true, throwOnError = false, reportError = true } = {}) {
    const ticket = ++inlineOpenTicket;
    if (!artifact) return { status: 'error', error: '표시할 파일이 없습니다.' };
    const target = notifyServer ? await openAndSyncArtifact(artifact, { throwOnError }) : artifact;
    if (ticket !== inlineOpenTicket) return { status: 'aborted' };
    inlineArtifact = target;
    const listRoot = bodyEl.querySelector('.artifact-rows');
    if (listRoot) {
      for (const row of listRoot.querySelectorAll('.artifact-row')) {
        row.classList.toggle('selected', row.dataset.artifact === target.id);
      }
    }
    const titleNode = bodyEl.querySelector('.inline-preview-title');
    const extLink = bodyEl.querySelector('.inline-external-link');
    const box = bodyEl.querySelector('.preview-box');
    if (!box) return { status: 'aborted' };
    setText(titleNode, target.path || target.name || '결과물');
    const href = safeURL(target.url);
    if (href) extLink.href = href;
    else extLink.removeAttribute('href');

    const renderKey = `${target.id}:${force ? Date.now() : target.version || ''}`;
    if (!force && inlineRenderedKey === renderKey && box.childElementCount > 0) return { status: 'ok' };
    inlineRenderedKey = renderKey;
    return renderArtifactInto(box, target, { force, controllerRef: inlineCtrlHolder, reportError });
  }

  function renderArtifactListRows(container) {
    const items = detail?.artifacts || [];
    const html = items.map(a => (
      `<div class="artifact-row-wrap">`
      + `<button type="button" class="artifact-row" data-artifact="${esc(a.id)}" title="${esc(a.path || a.name)}">`
      + `${artifactIcon(a)}`
      + `<span class="artifact-name">${esc(a.name || a.path)}</span>`
      + `<span class="artifact-path-note mono">${esc(a.path || '')}</span>`
      + `</button>`
      + `<button type="button" class="row-menu-btn" aria-label="${esc(a.name || a.path)} 파일 메뉴 열기" title="파일 메뉴 열기">${uiIcon('more')}</button>`
      + `</div>`
    )).join('');
    if (container._html !== html) {
      container._html = html;
      container.innerHTML = html;
    }
    const selectedId = inlineArtifact?.id || '';
    for (const row of container.querySelectorAll('.artifact-row')) {
      row.classList.toggle('selected', row.dataset.artifact === selectedId);
    }
  }

  function renderArtifactsBody() {
    activeProseEl = null;
    const items = detail?.artifacts || [];
    if (!items.length) {
      inlineArtifact = null;
      inlineRenderedKey = '';
      bodyEl.innerHTML = '<p class="empty">이 지시에서 등록된 결과물이 없습니다. 왼쪽 [파일] 모드에서 프로젝트 파일을 직접 열 수 있습니다.</p>';
      return;
    }
    if (!inlineArtifact || !items.some(a => a.id === inlineArtifact.id)) {
      inlineArtifact = items[0];
      inlineRenderedKey = '';
    }
    const shell = document.createElement('div');
    shell.className = 'artifacts-layout';
    shell.innerHTML = `
      <div class="artifact-rows scroll-cue" aria-label="결과물 목록"></div>
      <div class="inline-preview-shell">
        <div class="inline-preview-bar">
          <button type="button" class="inline-preview-title mono path-trigger" data-file-path="" title="우클릭하거나 눌러 파일 메뉴 열기"></button>
          <div class="inline-preview-actions">
            <button type="button" class="copy-btn ghost-btn pin-preview-btn">옆에 고정</button>
            <a class="copy-btn ghost-btn inline-external-link" target="_blank" rel="noopener">새 창</a>
            <button type="button" class="copy-btn ghost-btn inline-refresh-btn">새로고침</button>
            <button type="button" class="copy-btn ghost-btn inline-copy-path-btn">경로 복사</button>
          </div>
        </div>
        <div class="preview-box" id="preview"></div>
      </div>
    `;
    const listRoot = shell.querySelector('.artifact-rows');
    renderArtifactListRows(listRoot);
    listRoot.addEventListener('click', event => {
      const menuBtn = event.target.closest('.row-menu-btn');
      if (menuBtn) {
        event.preventDefault();
        event.stopPropagation();
        const found = resolveContextTarget(menuBtn);
        if (found) onOpenFileMenu?.({ target: found.target, anchorEl: menuBtn, byKeyboard: event.detail === 0 });
        return;
      }
      const btn = event.target.closest('.artifact-row[data-artifact]');
      if (!btn) return;
      const chosen = (detail?.artifacts || []).find(a => a.id === btn.dataset.artifact);
      if (chosen) void selectInlineArtifact(chosen, { force: false, notifyServer: true });
    });
    const titleTrigger = shell.querySelector('.inline-preview-title');
    titleTrigger.onclick = event => {
      if (!inlineArtifact?.path) return;
      onOpenFileMenu?.({
        target: { projectId: inlineArtifact.projectId, path: inlineArtifact.path },
        anchorEl: titleTrigger,
        byKeyboard: event.detail === 0,
      });
    };
    shell.querySelector('.inline-refresh-btn').onclick = async () => {
      if (!inlineArtifact) return;
      const targetId = inlineArtifact.id;
      inlineManualRefreshId = targetId;
      try {
        const result = await selectInlineArtifact(inlineArtifact, { force: true, notifyServer: true, throwOnError: true, reportError: false });
        if (inlineArtifact?.id === targetId && shell.isConnected) notifyRefreshResult(result);
      } catch (err) {
        if (inlineArtifact?.id === targetId && shell.isConnected) notifyRefreshResult(null, err);
      } finally {
        if (inlineManualRefreshId === targetId) inlineManualRefreshId = null;
      }
    };
    const inlineCopyBtn = shell.querySelector('.inline-copy-path-btn');
    inlineCopyBtn.onclick = () => {
      if (inlineArtifact) void copyArtifactPath(inlineArtifact, inlineCopyBtn);
    };
    shell.querySelector('.pin-preview-btn').onclick = () => {
      if (inlineArtifact) void setPinned(inlineArtifact, { force: false, notifyServer: true });
    };
    bodyEl.replaceChildren(shell);
    void selectInlineArtifact(inlineArtifact, { force: false, notifyServer: true });
  }

  function renderConversationBody() {
    activeProseEl = null;
    const messages = detail?.messages || [];
    if (!messages.length) {
      bodyEl.innerHTML = '<p class="empty">연결된 대화 메시지 기록이 없습니다.</p>';
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'conversation-list';
    const startIdx = Math.max(0, messages.length - convVisibleCount);
    if (startIdx > 0) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'list-more-btn conv-more-btn';
      moreBtn.textContent = `이전 대화 더 보기 (${startIdx}건 남음)`;
      moreBtn.onclick = () => {
        const prevBottom = bodyEl.scrollHeight - bodyEl.scrollTop;
        convVisibleCount += CONV_STEP;
        renderConversationBody();
        bodyEl.scrollTop = Math.max(0, bodyEl.scrollHeight - prevBottom);
      };
      wrap.append(moreBtn);
    } else if (detail?.truncatedMessages) {
      const note = document.createElement('p');
      note.className = 'muted';
      note.textContent = `최근 ${messages.length}건만 표시합니다 (전체 ${Number(detail.totalMessages) || messages.length}건).`;
      wrap.append(note);
    }
    for (const msg of messages.slice(startIdx)) {
      const turn = document.createElement('article');
      turn.className = 'conv-turn';
      const head = document.createElement('div');
      head.className = 'conv-turn-head';
      const role = document.createElement('span');
      role.className = 'conv-role';
      const isUser = msg.role === 'user';
      role.textContent = isUser ? '사용자' : '어시스턴트';
      head.append(role);
      if (msg.at) {
        const timeEl = document.createElement('time');
        timeEl.textContent = whenClock(msg.at);
        head.append(timeEl);
      }
      if (!isUser) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'copy-btn ghost-btn';
        copyBtn.dataset.markdownCopy = '';
        copyBtn.textContent = '마크다운 원문 복사';
        copyBtn.onclick = () => void copyText(msg.text || '', '응답 원문을 복사했습니다.', copyBtn);
        head.append(copyBtn);
      }
      turn.append(head);
      if (isUser) {
        const p = document.createElement('p');
        p.className = 'conv-user-text';
        p.textContent = msg.text || '';
        turn.append(p);
      } else {
        const md = document.createElement('div');
        setMarkdown(md, msg.text || '');
        turn.append(md);
      }
      wrap.append(turn);
    }
    bodyEl.replaceChildren(wrap);
  }

  function renderStandaloneFileBody() {
    activeProseEl = null;
    const artifact = standaloneFile;
    if (!artifact) return;
    const shell = document.createElement('div');
    shell.className = 'inline-preview-shell';
    shell.innerHTML = `
      <div class="inline-preview-bar">
        <button type="button" class="inline-preview-title mono path-trigger" data-file-path="${esc(artifact.path || '')}" title="우클릭하거나 눌러 파일 메뉴 열기">${esc(artifact.path || artifact.name || '')}</button>
        <div class="inline-preview-actions">
          <button type="button" class="copy-btn ghost-btn pin-preview-btn">옆에 고정</button>
          <a class="copy-btn ghost-btn inline-external-link" target="_blank" rel="noopener">새 창</a>
          <button type="button" class="copy-btn ghost-btn inline-refresh-btn">새로고침</button>
          <button type="button" class="copy-btn ghost-btn inline-copy-path-btn">경로 복사</button>
          <span class="toolbar-sep" aria-hidden="true"></span>
          <button type="button" class="copy-btn ghost-btn file-close-btn">닫기</button>
        </div>
      </div>
      <div class="preview-box" id="preview"></div>
    `;
    const standaloneTitleTrigger = shell.querySelector('.inline-preview-title');
    standaloneTitleTrigger.onclick = event => {
      if (!standaloneFile?.path) return;
      onOpenFileMenu?.({
        target: { projectId: standaloneFile.projectId, path: standaloneFile.path },
        anchorEl: standaloneTitleTrigger,
        byKeyboard: event.detail === 0,
      });
    };
    const href = safeURL(artifact.url);
    const extLink = shell.querySelector('.inline-external-link');
    if (href) extLink.href = href;
    // 돌아갈 지시가 있을 때만 닫을 수 있다.
    const closeBtn = shell.querySelector('.file-close-btn');
    closeBtn.hidden = !detail?.thread;
    closeBtn.onclick = () => onCloseFile?.();
    shell.querySelector('.pin-preview-btn').onclick = () => { void setPinned(artifact, { force: false, notifyServer: false }); };
    shell.querySelector('.inline-refresh-btn').onclick = async () => {
      if (!standaloneFile) return;
      const ticket = ++standaloneOpenTicket;
      const targetId = standaloneFile.id;
      try {
        const refreshed = await openAndSyncArtifact(standaloneFile, { throwOnError: true });
        if (ticket !== standaloneOpenTicket || standaloneFile?.id !== targetId || !shell.isConnected) return;
        standaloneFile = refreshed;
        standaloneRenderedKey = '';
        const result = await renderArtifactInto(shell.querySelector('.preview-box'), refreshed, {
          force: true,
          controllerRef: standaloneCtrlHolder,
          reportError: false,
        });
        if (ticket === standaloneOpenTicket && standaloneFile?.id === targetId && shell.isConnected) notifyRefreshResult(result);
      } catch (err) {
        if (ticket === standaloneOpenTicket && standaloneFile?.id === targetId && shell.isConnected) notifyRefreshResult(null, err);
      }
    };
    const standaloneCopyBtn = shell.querySelector('.inline-copy-path-btn');
    standaloneCopyBtn.onclick = () => {
      void copyArtifactPath(standaloneFile, standaloneCopyBtn);
    };
    bodyEl.replaceChildren(shell);
    standaloneRenderedKey = `${artifact.id}:${artifact.version || ''}`;
    void renderArtifactInto(shell.querySelector('.preview-box'), artifact, { force: false, controllerRef: standaloneCtrlHolder });
  }

  function renderBody() {
    if (standaloneFile) {
      const sig = `file:${standaloneFile.id}`;
      if (renderedSignature !== sig) {
        renderedSignature = sig;
        renderStandaloneFileBody();
      }
      return;
    }
    if (!detail?.thread) {
      const emptyText = (stateRef?.threads?.size || 0) ? '왼쪽 목록에서 지시를 선택하세요.' : 'Pi 콘솔에 지시하면 여기에 나타납니다';
      const emptySig = `empty:${emptyText}`;
      if (renderedSignature !== emptySig) {
        renderedSignature = emptySig;
        activeProseEl = null;
        bodyEl.innerHTML = `<p class="empty">${emptyText}</p>`;
      }
      return;
    }
    const p = activeParticipant();
    const sig = [
      detail.thread.id,
      p?.id || 'none',
      stateRef?.tab || 'response',
      stateRef?.compareOpinions ? 'compare' : 'single',
    ].join('|');

    if (renderedSignature !== sig) {
      renderedSignature = sig;
      bodyEl.scrollTop = 0;
      if (stateRef?.tab === 'tools') renderToolsBody();
      else if (stateRef?.tab === 'artifacts') renderArtifactsBody();
      else if (stateRef?.tab === 'conversation') renderConversationBody();
      else {
        renderResponseBody();
        showLatestResponse();
      }
      return;
    }

    // 같은 탭·참여자에서 상태나 도구만 갱신된 경우 DOM 전체를 갈아끼우지 않고 필요한 부분만 갱신한다.
    if (stateRef?.tab === 'response') {
      if (stateRef?.compareOpinions) {
        for (const op of (detail.participants || []).filter(x => x.role === 'opinion')) {
          const col = bodyEl.querySelector(`.opinion-col[data-opinion-id="${CSS.escape(op.id)}"]`);
          const md = col?.querySelector('.markdown-body');
          if (md && op.output) setMarkdown(md, op.output);
        }
      } else if (p) {
        const statusInfo = bodyEl.querySelector('.stream-status-text');
        if (statusInfo) {
          setText(statusInfo, responseStatusText(p, STATUS_NAMES[p.status]));
        }
        let banner = bodyEl.querySelector('.failure-banner');
        if (p.status === 'failed' || p.error) {
          if (!banner) {
            banner = document.createElement('div');
            banner.className = 'failure-banner';
            banner.setAttribute('role', 'alert');
            bodyEl.querySelector('.prose')?.prepend(banner);
          }
          setText(banner, p.error || '실행 중 오류가 발생했습니다.');
        } else if (banner) {
          banner.remove();
        }
        if (activeProseEl && p.output && !streamTimer) {
          syncResponseParts(activeProseEl, p);
        }
      }
    } else if (stateRef?.tab === 'tools' && p) {
      const root = bodyEl.querySelector('.tools-tab-root');
      if (root) {
        updateRetryBanner(root, p);
        updateToolsList(root.querySelector('.run-tools'), p);
      }
    } else if (stateRef?.tab === 'artifacts') {
      const listRoot = bodyEl.querySelector('.artifact-rows');
      if (listRoot) renderArtifactListRows(listRoot);
      else if ((detail.artifacts || []).length) {
        renderedSignature = '';
        renderArtifactsBody();
      }
    }
  }

  function flushStream() {
    if (streamTimer) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    if (!detail || standaloneFile || stateRef?.tab !== 'response') return;
    const atBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 60;
    if (stateRef?.compareOpinions) {
      for (const op of (detail.participants || []).filter(x => x.role === 'opinion')) {
        const col = bodyEl.querySelector(`.opinion-col[data-opinion-id="${CSS.escape(op.id)}"]`);
        const md = col?.querySelector('.markdown-body') || col?.lastElementChild;
        if (md && op.output) setMarkdown(md, op.output);
      }
    } else {
      const p = activeParticipant();
      if (p && activeProseEl && p.output) {
        syncResponseParts(activeProseEl, p);
      }
    }
    if (atBottom && !document.querySelector('#file-menu:not([hidden])')) bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  return {
    setDetail(nextDetail, state) {
      if (streamTimer) {
        clearTimeout(streamTimer);
        streamTimer = null;
      }
      standaloneOpenTicket += 1;
      standaloneFile = null;
      standaloneReturnScroll = null;
      standaloneController?.abort();
      const prevThreadId = detail?.thread?.id;
      detail = nextDetail;
      detailSeq = typeof nextDetail?.seq === 'number' ? nextDetail.seq : null;
      stateRef = state;
      if (prevThreadId !== nextDetail?.thread?.id) {
        inlineOpenTicket += 1;
        inlineArtifact = null;
        inlineRenderedKey = '';
        convVisibleCount = CONV_STEP;
      }
      // 같은 지시를 다시 불러온 경우에도 서버에서 새로 읽은 전문·도구·메시지를 즉시 반영한다.
      const shown = renderedSignature, readingAt = bodyEl.scrollTop;
      renderedSignature = '';
      if (nextDetail) {
        readerEl.dataset.loadedKey = nextDetail.requestedId || nextDetail.thread?.id || '';
      }
      renderHeader();
      renderBody();
      // 보던 화면(같은 지시·참여자·탭)을 다시 읽은 것이면 읽던 자리를 지킨다.
      if (shown && shown === renderedSignature) bodyEl.scrollTop = readingAt;
    },

    showStandaloneFile(artifact, state) {
      stateRef = state;
      openStandalone(artifact);
    },

    pinArtifact(artifact, state) {
      if (state) stateRef = state;
      return setPinned(artifact, { force: false, notifyServer: false });
    },

    isShowingStandaloneFile() {
      return Boolean(standaloneFile);
    },

    currentThreadId() {
      return detail?.thread?.id || null;
    },

    closeStandaloneFile(state) {
      if (!standaloneFile) return;
      standaloneOpenTicket += 1;
      standaloneFile = null;
      standaloneController?.abort();
      stateRef = state;
      renderedSignature = '';
      renderHeader();
      renderBody();
      // 파일을 열기 전에 읽던 자리로 돌아간다.
      if (standaloneReturnScroll !== null) bodyEl.scrollTop = standaloneReturnScroll;
      standaloneReturnScroll = null;
    },

    flush() {
      flushStream();
    },

    sync(state) {
      stateRef = state;
      renderHeader();
      renderBody();
    },

    appendOutput(workerId, runId, delta, { final = false, fullText = null, seq = null, at = null } = {}) {
      if (detailSeq !== null && typeof seq === 'number' && seq <= detailSeq) return false;
      if (!detail?.participants?.length) return false;
      const targets = detail.participants.filter(p => p.workerId === workerId && (!runId || !p.runId || p.runId === runId));
      if (!targets.length) return false;
      for (const p of targets) {
        if (Array.isArray(p.responses)) {
          if (final) {
            // 끝날 때 오는 글은 마지막 메시지 하나다. 이미 받은 메시지들을 그것으로 덮지 않고, 흘러나오지 않은 글일 때만 덧붙인다.
            closeResponse(p);
            const text = String(fullText ?? '').trim();
            if (text && p.responses.at(-1)?.text !== text) p.responses.push({ text, at });
          } else {
            appendResponseDelta(p, String(delta || ''), at);
          }
          p.output = p.responses.map(part => part.text).join('\n\n');
        } else if (fullText !== null) p.output = String(fullText);
        else p.output = (p.output || '') + String(delta || '');
      }
      if (final) {
        flushStream();
        renderHeader();
        renderBody();
      } else if (stateRef?.tab === 'response' && !standaloneFile && !streamTimer) {
        streamTimer = setTimeout(flushStream, 200);
      }
      return true;
    },

    // 어시스턴트 메시지 하나가 끝났다. 다음 출력은 새 응답으로 시작한다.
    endResponse(workerId, runId, seq = null) {
      if (detailSeq !== null && typeof seq === 'number' && seq <= detailSeq) return;
      for (const p of detail?.participants || []) {
        if (p.workerId === workerId && (!runId || !p.runId || p.runId === runId) && Array.isArray(p.responses)) closeResponse(p);
      }
    },

    appendToolEvent(event) {
      if (detailSeq !== null && typeof event?.seq === 'number' && event.seq <= detailSeq) return false;
      if (!detail?.participants?.length) return false;
      const workerId = event.workerId || event.worker?.id;
      const runId = event.runId || event.worker?.runId;
      const targets = detail.participants.filter(p => p.workerId === workerId && (!runId || !p.runId || p.runId === runId));
      if (!targets.length) return false;
      for (const p of targets) {
        p.events ??= [];
        p.events.push(event);
        p._toolGroupCount = toolGroups(p.events).size;
        p._toolGroupCountLen = p.events.length;
        // 서버가 events를 300건으로 자른 경우에도 전체 toolCount가 줄어들지 않게 유지한다.
        const prevCount = Number(p.toolCount) || 0;
        p.toolCount = Math.max(prevCount + (event.type === 'tool_start' ? 1 : 0), p._toolGroupCount);
      }
      renderHeader();
      if (stateRef?.tab === 'tools' && !standaloneFile) renderBody();
      return true;
    },

    syncParticipantSession(session, seq = null) {
      if (detailSeq !== null && typeof seq === 'number' && seq <= detailSeq) return;
      if (!detail || !session) return;
      if (detail.thread?.id === session.id) {
        const nextCmdKeys = Array.isArray(session.commandKeys) ? session.commandKeys : detail.thread.commandKeys;
        const copiedKeys = Array.isArray(nextCmdKeys)
          ? nextCmdKeys.filter(k => (detail.thread.copiedKeys || []).includes(k))
          : detail.thread.copiedKeys;
        Object.assign(detail.thread, {
          status: session.status,
          title: session.purpose || session.title || detail.thread.title,
          provider: session.provider ?? detail.thread.provider,
          model: session.model ?? detail.thread.model,
          thinkingLevel: session.thinkingLevel ?? detail.thread.thinkingLevel,
          error: session.error ?? detail.thread.error,
          waitUntil: session.waitUntil ?? null,
          endedAt: session.endedAt ?? detail.thread.endedAt,
          tokens: session.tokens ?? detail.thread.tokens,
          ...(Array.isArray(nextCmdKeys) ? { commandKeys: nextCmdKeys, copiedKeys: copiedKeys || [], uncopiedCommands: Math.max(0, nextCmdKeys.length - (copiedKeys?.length || 0)) } : {}),
        });
        syncCommandBlockStates();
      }
      if (!detail.participants) return;
      const idx = detail.participants.findIndex(p => p.id === session.id);
      if (idx >= 0) {
        const p = detail.participants[idx];
        Object.assign(p, {
          status: session.status,
          title: session.purpose || session.title || p.title,
          provider: session.provider ?? p.provider,
          model: session.model ?? p.model,
          thinkingLevel: session.thinkingLevel ?? p.thinkingLevel,
          error: session.error ?? p.error,
          waitUntil: session.waitUntil ?? null,
          endedAt: session.endedAt ?? p.endedAt,
          tokens: session.tokens ?? p.tokens,
          route: 'route' in session ? session.route : p.route,
        });
        if (!live.has(session.status) && !p.output && session.lastResponse) {
          p.output = session.lastResponse;
        }
      } else if (session.parentId && detail.thread?.id === session.parentId) {
        detail.participants.push({
          ...session,
          title: session.purpose || session.title || '',
          role: session.kind === 'opinion' ? 'opinion' : 'task',
          instruction: '',
          output: session.lastResponse || '',
          files: [],
          interventions: [],
          toolCount: 0,
          events: [],
        });
      }
    },

    syncCommandMarks(threadId, { copiedKeys, commandKeys, uncopiedCommands } = {}) {
      if (!detail?.thread || detail.thread.id !== threadId) return;
      if (Array.isArray(commandKeys) && commandKeys.length) detail.thread.commandKeys = commandKeys;
      if (Array.isArray(copiedKeys)) detail.thread.copiedKeys = copiedKeys;
      if (typeof uncopiedCommands === 'number') detail.thread.uncopiedCommands = uncopiedCommands;
      else if (Array.isArray(detail.thread.commandKeys)) {
        const set = new Set(detail.thread.copiedKeys || []);
        detail.thread.uncopiedCommands = detail.thread.commandKeys.filter(k => !set.has(k)).length;
      }
      syncCommandBlockStates();
    },

    onArtifactEvent(artifact, runId) {
      // 보고 있는 미리보기를 다른 파일로 바꾸지 않는다. 같은 id의 version이 바뀌었을 때만 다시 읽는다.
      if (detail) {
        const runIds = new Set([detail.thread?.runId, ...(detail.participants || []).map(p => p.runId)].filter(Boolean));
        const list = detail.artifacts || (detail.artifacts = []);
        const existingIdx = list.findIndex(a => a.id === artifact.id);
        if (existingIdx >= 0) {
          list[existingIdx] = artifact;
        } else if (runId && runIds.has(runId)) {
          list.unshift(artifact);
        }
        renderHeader();
        if (stateRef?.tab === 'artifacts' && !standaloneFile) {
          const listRoot = bodyEl.querySelector('.artifact-rows');
          if (listRoot) renderArtifactListRows(listRoot);
        }
      }

      if (inlineArtifact && inlineArtifact.id === artifact.id && inlineArtifact.version !== artifact.version) {
        inlineArtifact = artifact;
        // 동일 파일의 수동 새로고침이 진행 중이면 SSE 자동 갱신이 그 티켓을 가로채지 않게 양보한다.
        if (inlineManualRefreshId === artifact.id) {
          inlineRenderedKey = '';
        } else if (stateRef?.tab === 'artifacts' && !standaloneFile) {
          void selectInlineArtifact(artifact, { force: false, notifyServer: false });
        } else {
          inlineRenderedKey = '';
        }
      }

      if (pinnedArtifact && pinnedArtifact.id === artifact.id && pinnedArtifact.version !== artifact.version) {
        if (pinnedManualRefreshId === artifact.id) {
          pinnedArtifact = artifact;
          pinnedRenderedKey = '';
        } else {
          void setPinned(artifact, { force: false, notifyServer: false });
        }
      }

      if (standaloneFile && standaloneFile.id === artifact.id && standaloneFile.version !== artifact.version) {
        standaloneFile = artifact;
        const box = bodyEl.querySelector('.preview-box');
        if (box) void renderArtifactInto(box, artifact, { force: false, controllerRef: standaloneCtrlHolder });
      }
    },

    tick(now = Date.now()) {
      if (!detail || standaloneFile) return;
      const p = activeParticipant();
      if (p && (live.has(p.status) || (detail.participants || []).some(x => live.has(x.status)))) {
        renderHeader(now);
        if (stateRef?.tab === 'tools') {
          const root = bodyEl.querySelector('.tools-tab-root');
          if (root) updateRetryBanner(root, p, now);
        }
      }
    },

    dispose() {
      disposed = true;
      clearTabSlide();
      tabsResizeObserver?.disconnect();
      tabsEl?.removeEventListener('transitionend', onTabTransitionEnd);
      if (streamTimer) clearTimeout(streamTimer);
      inlineController?.abort();
      pinnedController?.abort();
      standaloneController?.abort();
    },
  };
}
