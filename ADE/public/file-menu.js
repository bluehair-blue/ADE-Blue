// 파일 링크·목록 우클릭 컨텍스트 메뉴 및 미리보기 불가 링크 폴백 팝오버.
// <dialog>를 쓰지 않고 div[popover="manual"]과 textContent/createElement만 사용해 위젯 계약(dialog[open])과 XSS 계약을 동시에 지킨다.
import { createIconSvg } from './monitor-icons.js';
import { copyTextVerified } from './ui-clipboard.js';

const REVEAL_DEBOUNCE_MS = 1200;

function isTouchSheetMode() {
  return matchMedia('(pointer: coarse)').matches || innerWidth < 720;
}

function clamp(min, value, max) {
  return Math.max(min, Math.min(value, max));
}

export function createFileMenu({
  menuEl,
  inspectFile,
  revealFile,
  openDefaultFile,
  openPreview,
  pinPreview,
  browseDirectory,
  onNotice,
}) {
  let openState = null;
  let requestTicket = 0;
  const recentLaunch = new Map();

  function isOpen() {
    return Boolean(openState && menuEl && !menuEl.hidden);
  }

  function restoreTriggerFocus(state) {
    if (!state) return;
    const { anchorEl, linkAttr } = state;
    if (anchorEl && anchorEl.isConnected && typeof anchorEl.focus === 'function') {
      anchorEl.focus({ preventScroll: true });
      return;
    }
    if (linkAttr) {
      const refound = document.querySelector(`a[data-file-link="${CSS.escape(linkAttr)}"]`);
      if (refound && typeof refound.focus === 'function') {
        refound.focus({ preventScroll: true });
        return;
      }
    }
    const fallback = document.querySelector('#reader-body');
    if (fallback) {
      fallback.tabIndex = -1;
      fallback.focus({ preventScroll: true });
    }
  }

  function close({ restoreFocus = false } = {}) {
    if (!menuEl) return;
    const prev = openState;
    openState = null;
    requestTicket += 1;
    menuEl.classList.remove('is-sheet');
    try {
      if (typeof menuEl.hidePopover === 'function' && menuEl.matches(':popover-open')) {
        menuEl.hidePopover();
      }
    } catch { /* popover API 미지원 환경은 hidden으로 제어 */ }
    menuEl.hidden = true;
    menuEl.replaceChildren();
    if (restoreFocus && prev) restoreTriggerFocus(prev);
  }

  function showOverlay() {
    menuEl.hidden = false;
    try {
      if (typeof menuEl.showPopover === 'function' && !menuEl.matches(':popover-open')) {
        menuEl.showPopover();
      }
    } catch { /* fallback: fixed overlay */ }
  }

  function positionMenu({ x, y, anchorEl, sheet }) {
    menuEl.classList.toggle('is-sheet', sheet);
    if (sheet) {
      menuEl.style.left = '';
      menuEl.style.top = '';
      menuEl.style.removeProperty('--menu-origin');
      return;
    }
    const prevVis = menuEl.style.visibility;
    menuEl.style.visibility = 'hidden';
    menuEl.style.left = '8px';
    menuEl.style.top = '8px';
    const rect = menuEl.getBoundingClientRect();
    const vv = window.visualViewport;
    const vw = vv ? vv.width : innerWidth;
    const vh = vv ? vv.height : innerHeight;
    const ox = vv ? vv.offsetLeft : 0;
    const oy = vv ? vv.offsetTop : 0;
    const margin = 8;

    let baseX = x;
    let baseY = y;
    let anchorRect = null;
    if ((baseX == null || baseY == null) && anchorEl && anchorEl.isConnected) {
      anchorRect = anchorEl.getBoundingClientRect();
      baseX = anchorRect.left;
      baseY = anchorRect.bottom + 4;
    }
    baseX = Number.isFinite(baseX) ? baseX : margin;
    baseY = Number.isFinite(baseY) ? baseY : margin;

    let flipX = false;
    let flipY = false;
    let left = baseX;
    let top = baseY;

    if (left + rect.width > ox + vw - margin) {
      left = Math.max(ox + margin, baseX - rect.width);
      flipX = true;
    }
    if (top + rect.height > oy + vh - margin) {
      const above = anchorRect ? anchorRect.top - rect.height - 4 : baseY - rect.height;
      if (above >= oy + margin) {
        top = above;
        flipY = true;
      } else {
        top = clamp(oy + margin, top, Math.max(oy + margin, oy + vh - rect.height - margin));
      }
    }
    left = clamp(ox + margin, left, Math.max(ox + margin, ox + vw - rect.width - margin));
    top = clamp(oy + margin, top, Math.max(oy + margin, oy + vh - rect.height - margin));

    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;
    menuEl.style.setProperty('--menu-origin', `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`);
    menuEl.style.visibility = prevVis;
  }

  function highlightAnchor(anchorEl) {
    if (!anchorEl || !anchorEl.isConnected || !anchorEl.matches?.('a[data-file-link]')) return;
    anchorEl.dataset.linkState = 'revealed';
    setTimeout(() => {
      if (anchorEl.dataset.linkState === 'revealed') delete anchorEl.dataset.linkState;
    }, 1600);
  }

  function isLaunchDebounced(key) {
    const now = Date.now();
    const prev = recentLaunch.get(key) || 0;
    if (now - prev < REVEAL_DEBOUNCE_MS) return true;
    recentLaunch.set(key, now);
    return false;
  }

  function makeSeparator() {
    const sep = document.createElement('div');
    sep.className = 'file-menu-sep';
    sep.setAttribute('role', 'separator');
    return sep;
  }

  function makeItem({ id, icon, label, note = '', shortcut = '', disabled = false, onRun }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.dataset.action = id;
    if (shortcut) btn.dataset.shortcut = shortcut.toLowerCase();
    if (disabled) btn.setAttribute('aria-disabled', 'true');

    btn.append(createIconSvg(icon));

    const body = document.createElement('span');
    body.className = 'file-menu-item-body';
    const text = document.createElement('span');
    text.className = 'file-menu-item-label';
    text.textContent = label;
    body.append(text);
    if (note) {
      const sub = document.createElement('span');
      sub.className = 'file-menu-item-note';
      sub.textContent = note;
      body.append(sub);
    }
    btn.append(body);

    const kbd = document.createElement('span');
    kbd.className = 'file-menu-kbd';
    kbd.setAttribute('aria-hidden', 'true');
    kbd.textContent = shortcut;
    btn.append(kbd);

    btn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (disabled) return;
      void onRun?.();
    });
    return btn;
  }

  function buildHeader(info, { fallbackMode = false } = {}) {
    const head = document.createElement('div');
    head.className = 'file-menu-head';
    head.setAttribute('role', 'presentation');

    const titleRow = document.createElement('div');
    titleRow.className = 'file-menu-title-row';
    const nameEl = document.createElement('span');
    nameEl.className = 'file-menu-name';
    nameEl.textContent = info.name || info.absolute || '파일';
    titleRow.append(nameEl);

    if (info.line) {
      const posEl = document.createElement('span');
      posEl.className = 'file-menu-pos mono';
      posEl.textContent = info.col ? `L${info.line}:${info.col}` : `L${info.line}`;
      titleRow.append(posEl);
    }
    head.append(titleRow);

    const subPath = info.relative || info.dirDisplay || info.absolute || '';
    if (subPath) {
      const pathEl = document.createElement('span');
      pathEl.className = 'file-menu-path mono';
      pathEl.textContent = subPath;
      pathEl.title = info.absolute || subPath;
      head.append(pathEl);
    }

    if (Array.isArray(info.tags) && info.tags.length) {
      const tagsEl = document.createElement('div');
      tagsEl.className = 'file-menu-tags';
      for (const tag of info.tags) {
        const chip = document.createElement('span');
        chip.className = 'file-menu-tag';
        chip.textContent = tag;
        tagsEl.append(chip);
      }
      head.append(tagsEl);
    }

    if (fallbackMode && info.reason) {
      const reasonEl = document.createElement('div');
      reasonEl.className = 'file-menu-reason';
      reasonEl.textContent = info.reason;
      head.append(reasonEl);
    }

    return head;
  }

  function renderInspectMenu(info, { target, anchorEl, x, y, fallbackMode = false, restoreFocusOnAction = false }) {
    if (!menuEl) return;
    menuEl.replaceChildren();
    menuEl.dataset.mode = fallbackMode ? 'fallback' : 'context';
    menuEl.append(buildHeader(info, { fallbackMode }));

    const actions = info.actions || {};
    const primaryItems = [];
    const copyItems = [];

    const runReveal = async () => {
      const anchor = anchorEl;
      const launchKey = `reveal:${info.absolute || info.parentFallback || ''}`;
      close({ restoreFocus: restoreFocusOnAction });
      if (isLaunchDebounced(launchKey)) return;
      try {
        const res = await revealFile(target);
        highlightAnchor(anchor);
        const title = res?.parentFallback
          ? '상위 폴더를 탐색기에서 열었습니다.'
          : res?.directory
            ? '탐색기에서 폴더를 열었습니다.'
            : '탐색기에서 파일 위치를 표시했습니다.';
        onNotice?.({ kind: 'info', title, hint: res?.path || info.absolute || '', duration: 3600 });
      } catch (err) {
        onNotice?.({ kind: 'error', title: '탐색기로 열지 못했습니다.', hint: err?.message || '' });
      }
    };

    const runOpenDefault = async () => {
      const launchKey = `default:${info.absolute || ''}`;
      close({ restoreFocus: restoreFocusOnAction });
      if (isLaunchDebounced(launchKey)) return;
      try {
        const res = await openDefaultFile(target);
        onNotice?.({ kind: 'info', title: '기본 연결 앱으로 열었습니다.', hint: res?.path || info.absolute || '', duration: 3200 });
      } catch (err) {
        onNotice?.({ kind: 'error', title: '기본 앱으로 열지 못했습니다.', hint: err?.message || '' });
      }
    };

    const runVscode = () => {
      const uri = info.vscodeUri;
      close({ restoreFocus: restoreFocusOnAction });
      if (!uri || !/^vscode:\/\/file\//i.test(uri)) return;
      const link = document.createElement('a');
      link.href = uri;
      link.rel = 'noopener';
      link.click();
      onNotice?.({ kind: 'info', title: 'VS Code로 열기를 요청했습니다.', hint: info.relative || info.name || '', duration: 2800 });
    };

    if (!fallbackMode && actions.preview?.allowed) {
      primaryItems.push(makeItem({
        id: 'preview',
        icon: 'eye',
        label: '미리보기로 열기',
        shortcut: 'Enter',
        onRun: async () => {
          close({ restoreFocus: false });
          await openPreview?.(target);
        },
      }));
      if (matchMedia('(min-width: 1600px)').matches) {
        primaryItems.push(makeItem({
          id: 'pin',
          icon: 'pin',
          label: '옆 패널에 고정',
          onRun: async () => {
            close({ restoreFocus: false });
            await pinPreview?.(target);
          },
        }));
      }
    }

    if (actions.browse?.allowed) {
      primaryItems.push(makeItem({
        id: 'browse',
        icon: 'folderOpen',
        label: '파일 탭에서 열기',
        onRun: () => {
          close({ restoreFocus: false });
          browseDirectory?.(info.projectId, info.relative || '');
        },
      }));
    }

    if (actions.reveal?.allowed) {
      primaryItems.push(makeItem({
        id: 'reveal',
        icon: 'folderOpen',
        label: actions.reveal.label || '탐색기에서 위치 열기',
        shortcut: 'E',
        onRun: runReveal,
      }));
    } else if (info.kind !== 'invalid') {
      primaryItems.push(makeItem({
        id: 'reveal',
        icon: 'folderOpen',
        label: actions.reveal?.label || '탐색기에서 위치 열기',
        note: actions.reveal?.reason || '이 경로는 탐색기로 열 수 없습니다.',
        disabled: true,
      }));
    }

    if (info.kind === 'file' || info.kind === 'directory') {
      const lineSuffix = info.line ? (info.col ? ` · ${info.line}번째 줄 ${info.col}열` : ` · ${info.line}번째 줄`) : '';
      if (actions.vscode?.allowed) {
        primaryItems.push(makeItem({
          id: 'vscode',
          icon: 'raw',
          label: `VS Code로 열기${lineSuffix}`,
          shortcut: 'V',
          onRun: runVscode,
        }));
      } else if (!fallbackMode && (info.outsideProject || info.hidden || !info.vscodeAvailable)) {
        primaryItems.push(makeItem({
          id: 'vscode',
          icon: 'raw',
          label: 'VS Code로 열기',
          note: actions.vscode?.reason || '',
          disabled: true,
        }));
      }
    }

    if (info.kind === 'file') {
      if (actions.openDefault?.allowed) {
        primaryItems.push(makeItem({
          id: 'open-default',
          icon: 'appOpen',
          label: '기본 앱으로 열기',
          onRun: runOpenDefault,
        }));
      } else if (!fallbackMode) {
        primaryItems.push(makeItem({
          id: 'open-default',
          icon: 'appOpen',
          label: '기본 앱으로 열기',
          note: actions.openDefault?.reason || '',
          disabled: true,
        }));
      }
    }

    if (actions.copyFull?.allowed && actions.copyFull.value) {
      copyItems.push(makeItem({
        id: 'copy-full',
        icon: 'copy',
        label: '전체 경로 복사',
        shortcut: 'C',
        onRun: async () => {
          close({ restoreFocus: restoreFocusOnAction });
          await copyTextVerified(actions.copyFull.value, {
            label: '전체 경로',
            okMessage: '전체 경로를 복사했습니다.',
            okHint: actions.copyFull.value,
            source: 'path',
          });
        },
      }));
    }
    if (actions.copyRelative?.allowed && actions.copyRelative.value) {
      copyItems.push(makeItem({
        id: 'copy-relative',
        icon: 'copy',
        label: '프로젝트 상대 경로 복사',
        shortcut: 'R',
        onRun: async () => {
          close({ restoreFocus: restoreFocusOnAction });
          await copyTextVerified(actions.copyRelative.value, {
            label: '상대 경로',
            okMessage: '프로젝트 상대 경로를 복사했습니다.',
            okHint: actions.copyRelative.value,
            source: 'path',
          });
        },
      }));
    }
    if (actions.copyName?.allowed && actions.copyName.value) {
      copyItems.push(makeItem({
        id: 'copy-name',
        icon: 'copy',
        label: '파일 이름만 복사',
        shortcut: 'N',
        onRun: async () => {
          close({ restoreFocus: restoreFocusOnAction });
          await copyTextVerified(actions.copyName.value, {
            label: '파일 이름',
            okMessage: '파일 이름을 복사했습니다.',
            okHint: actions.copyName.value,
            source: 'path',
          });
        },
      }));
    }

    for (const item of primaryItems) menuEl.append(item);
    if (primaryItems.length && copyItems.length) menuEl.append(makeSeparator());
    for (const item of copyItems) menuEl.append(item);

    showOverlay();
    positionMenu({ x, y, anchorEl, sheet: isTouchSheetMode() });

    // 폴백 팝오버·키보드 호출 시 첫 활성 동작에 포커스해 클릭 → Enter 2단계로 즉시 이어지게 한다.
    const firstEnabled = menuEl.querySelector('.file-menu-item:not([aria-disabled="true"])') || menuEl.querySelector('.file-menu-item');
    firstEnabled?.focus({ preventScroll: true });
  }

  async function openContextMenu({ target, anchorEl = null, x = null, y = null, byKeyboard = false }) {
    if (!menuEl || !target) return;
    const ticket = ++requestTicket;
    openState = {
      anchorEl,
      linkAttr: anchorEl?.dataset?.fileLink || null,
      byKeyboard,
    };

    // 먼저 가벼운 로딩 상태를 띄우지 않고 즉시 inspect 응답을 받아 1프레임에 정확한 메뉴를 표시한다.
    try {
      const info = await inspectFile(target);
      if (ticket !== requestTicket || !openState) return;
      renderInspectMenu(info, {
        target,
        anchorEl,
        x: byKeyboard ? null : x,
        y: byKeyboard ? null : y,
        fallbackMode: false,
        restoreFocusOnAction: byKeyboard,
      });
    } catch (err) {
      if (ticket !== requestTicket) return;
      close({ restoreFocus: byKeyboard });
      onNotice?.({ kind: 'error', title: '파일 정보를 불러오지 못했습니다.', hint: err?.message || '' });
    }
  }

  function openFallback({ inspect, target, anchorEl = null }) {
    if (!menuEl || !inspect) return;
    requestTicket += 1;
    openState = {
      anchorEl,
      linkAttr: anchorEl?.dataset?.fileLink || null,
      byKeyboard: true,
    };
    renderInspectMenu(inspect, {
      target,
      anchorEl,
      x: null,
      y: null,
      fallbackMode: true,
      restoreFocusOnAction: true,
    });
  }

  // 메뉴 내부 키보드 탐색 (전역 가로채기 금지: menuEl에 포커스가 있을 때만 처리)
  menuEl?.addEventListener('keydown', event => {
    if (!isOpen()) return;
    const items = [...menuEl.querySelectorAll('.file-menu-item')];
    if (!items.length) return;
    const currentIdx = items.indexOf(document.activeElement);

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close({ restoreFocus: true });
      return;
    }
    if (event.key === 'Tab') {
      // 트리거로 포커스를 되돌린 뒤 브라우저 기본 Tab 이동이 트리거 인접 요소로 이어지게 한다.
      close({ restoreFocus: true });
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = items[(currentIdx + 1 + items.length) % items.length];
      next?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = items[(currentIdx - 1 + items.length) % items.length];
      prev?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
      return;
    }
    if (!event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1) {
      const k = event.key.toLowerCase();
      const hit = items.find(el => el.dataset.shortcut === k && el.getAttribute('aria-disabled') !== 'true');
      if (hit) {
        event.preventDefault();
        hit.click();
      }
    }
  });

  // 바깥 클릭·바깥 스크롤·창 이탈 시 즉시 닫는다.
  const onPointerDown = event => {
    if (!isOpen()) return;
    if (!menuEl.contains(event.target)) close({ restoreFocus: false });
  };
  const onScroll = event => {
    if (!isOpen()) return;
    if (event.target === menuEl || (event.target instanceof Node && menuEl.contains(event.target))) return;
    close({ restoreFocus: false });
  };
  const onDismiss = () => {
    if (isOpen()) close({ restoreFocus: false });
  };

  document.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('scroll', onScroll, { capture: true, passive: true });
  window.addEventListener('resize', onDismiss, { passive: true });
  window.addEventListener('blur', onDismiss);
  document.addEventListener('visibilitychange', onDismiss);

  return {
    openContextMenu,
    openFallback,
    close,
    isOpen,
    dispose() {
      close({ restoreFocus: false });
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('blur', onDismiss);
      document.removeEventListener('visibilitychange', onDismiss);
    },
  };
}
