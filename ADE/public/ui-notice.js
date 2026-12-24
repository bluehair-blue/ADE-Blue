// 관제·진단 화면 공용 하단 알림 팝업(#notice) 컨트롤러.
// 모달 <dialog>가 열려 있으면 최상위 모달 안으로 옮겨 클릭·접근성을 유지하고, 닫히면 body로 되돌린다.
function activeModalDialog() {
  try {
    const modals = document.querySelectorAll('dialog:modal');
    if (modals.length) return modals[modals.length - 1];
  } catch {
    // :modal 미지원 환경에서는 열린 dialog로 폴백한다.
  }
  const openDialogs = document.querySelectorAll('dialog[open]');
  return openDialogs.length ? openDialogs[openDialogs.length - 1] : null;
}

export function createNoticeController(element) {
  let timer = null;
  let hostDialog = null;

  function detachDialogListener() {
    if (!hostDialog) return;
    hostDialog.removeEventListener('close', onHostDialogClose);
    hostDialog = null;
  }

  function restoreToBody() {
    detachDialogListener();
    if (element && document.body && element.parentElement !== document.body) {
      document.body.append(element);
    }
  }

  function onHostDialogClose() {
    // 대화상자가 닫혀도 아직 남아 있는 알림이 있으면 body로 복귀시켜 계속 보이게 한다.
    restoreToBody();
  }

  function mountForVisibility() {
    if (!element || !document.body) return;
    const modal = activeModalDialog();
    if (modal) {
      if (element.parentElement !== modal) {
        detachDialogListener();
        modal.append(element);
        hostDialog = modal;
        hostDialog.addEventListener('close', onHostDialogClose);
      }
      return;
    }
    restoreToBody();
  }

  function hide() {
    if (!element) return;
    clearTimeout(timer);
    timer = null;
    element.hidden = true;
    restoreToBody();
  }

  function show(message, isError = false) {
    if (!element) return;
    clearTimeout(timer);
    timer = null;

    const payload = message && typeof message === 'object'
      ? message
      : { kind: isError ? 'error' : 'info', title: String(message ?? '') };

    const kind = payload.kind === 'error' ? 'error' : payload.kind === 'ok' ? 'ok' : 'info';
    element.replaceChildren();
    element.className = kind === 'info' ? '' : kind;
    element.setAttribute('role', kind === 'error' ? 'alert' : 'status');

    const icon = document.createElement('span');
    icon.className = 'notice-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = kind === 'error' ? '!' : kind === 'ok' ? '✓' : 'i';

    const body = document.createElement('div');
    body.className = 'notice-body';

    const head = document.createElement('div');
    head.className = 'notice-head';
    const title = document.createElement('span');
    title.className = 'notice-title';
    title.textContent = String(payload.title ?? '');
    head.append(title);

    if (payload.code) {
      const code = document.createElement('code');
      code.className = 'notice-code';
      code.textContent = String(payload.code);
      head.append(code);
    }
    body.append(head);

    if (payload.hint) {
      const hint = document.createElement('span');
      hint.className = 'notice-hint';
      hint.textContent = String(payload.hint);
      body.append(hint);
    }

    element.append(icon, body);
    mountForVisibility();

    const wasVisible = !element.hidden;
    element.hidden = false;
    if (wasVisible) {
      // 이미 떠 있는 상태에서 연속 호출되면 진입 애니메이션을 다시 돌려 새 반응을 알린다.
      element.style.animation = 'none';
      void element.offsetWidth;
      element.style.animation = '';
    }

    const defaultDuration = kind === 'error' ? 6000 : kind === 'ok' ? 2400 : 3600;
    const duration = Number(payload.duration) || defaultDuration;
    timer = setTimeout(hide, duration);
  }

  function handleCopyEvent(event, { onSuccess } = {}) {
    const info = event.detail;
    if (!info) return;
    if (info.ok) {
      show({
        kind: 'ok',
        title: info.okMessage || '클립보드에 복사되었습니다.',
        ...(info.okHint ? { hint: info.okHint } : {}),
        duration: info.okHint ? 2800 : 2400,
      });
      onSuccess?.(info);
    } else {
      show({
        kind: 'error',
        title: '클립보드 복사에 실패했습니다.',
        code: info.code || 'CLIPBOARD_ERROR',
        hint: info.message || '내용을 직접 선택해 Ctrl+C로 복사하세요.',
        duration: 6000,
      });
    }
  }

  if (element) {
    element.addEventListener('click', event => {
      event.stopPropagation();
      hide();
    });
  }

  return {
    show,
    hide,
    isVisible: () => Boolean(element && !element.hidden),
    bindCopyEvents({ onSuccess } = {}) {
      const listener = event => handleCopyEvent(event, { onSuccess });
      document.addEventListener('ade:copy', listener);
      return () => document.removeEventListener('ade:copy', listener);
    },
  };
}
