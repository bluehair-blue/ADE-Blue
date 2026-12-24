// 클립보드 쓰기 검증, 버튼 시각 피드백(data-copy-state), ade:copy 이벤트 발행을 담당하는 경량 공용 모듈.
import { createIconSvg } from './monitor-icons.js';

const copyResetTimers = new WeakMap();
const copyAnims = new WeakMap();
const SPRING_EASING = 'linear(0, 0.0507 5%, 0.1919 11%, 0.3874 18%, 0.6125 27%, 0.8054 38%, 0.9224 50%, 0.9811 64%, 0.9995 78%, 1.0029 90%, 1)';
const normalizeLines = value => String(value ?? '').replace(/\r\n?/g, '\n');

function swapCopyIcon(button, iconName) {
  if (!button.classList.contains('icon-control')) return;
  const current = button.querySelector('svg.ui-icon');
  if (!current) return;
  current.replaceWith(createIconSvg(iconName));
}

function animateCopyDetent(button) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (typeof button.animate !== 'function') return;
  copyAnims.get(button)?.cancel();
  const anim = button.animate(
    [
      { transform: 'scale(0.96)' },
      { transform: 'scale(1.015)', offset: 0.45 },
      { transform: 'scale(1)' },
    ],
    { duration: 155, easing: SPRING_EASING },
  );
  copyAnims.set(button, anim);
  const cleanup = () => { if (copyAnims.get(button) === anim) copyAnims.delete(button); };
  anim.onfinish = cleanup;
  anim.oncancel = cleanup;
}

function sanitizeCopyErrorCode(error) {
  const name = String(error?.name || '');
  return /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name) ? name : 'CLIPBOARD_ERROR';
}

function copyErrorGuide(code) {
  if (code === 'NotAllowedError') return '브라우저 클립보드 쓰기 권한이 거부되었거나 창에 포커스가 없습니다. 내용을 선택해 Ctrl+C로 복사하세요.';
  if (code === 'SecurityError') return '보안 컨텍스트 제한으로 클립보드에 접근할 수 없습니다. 내용을 선택해 Ctrl+C로 복사하세요.';
  if (code === 'CLIPBOARD_MISMATCH') return '클립보드에 저장된 값이 원본과 다릅니다. 내용을 선택해 Ctrl+C로 복사하세요.';
  if (code === 'CLIPBOARD_UNAVAILABLE') return '이 환경에서 클립보드 API를 사용할 수 없습니다. 내용을 선택해 Ctrl+C로 복사하세요.';
  return '클립보드에 복사하지 못했습니다. 내용을 선택해 Ctrl+C로 복사하세요.';
}

export function markCopyButtonFeedback(button, ok, code) {
  if (!button) return;
  const prev = copyResetTimers.get(button);
  if (prev) clearTimeout(prev);
  if (button.dataset.copyHadTitle === undefined) {
    button.dataset.copyHadTitle = button.hasAttribute('title') ? '1' : '0';
    button.dataset.copyDefaultTitle = button.getAttribute('title') || '';
  }
  button.dataset.copyState = ok ? 'ok' : 'err';
  button.title = ok ? '복사되었습니다' : `복사 실패 (${code || 'CLIPBOARD_ERROR'})`;
  if (ok) {
    if (button.classList.contains('icon-control')) {
      swapCopyIcon(button, 'check');
      button.dataset.copyIconSwapped = '1';
    }
    animateCopyDetent(button);
  } else if (button.dataset.copyIconSwapped === '1') {
    swapCopyIcon(button, 'copy');
    delete button.dataset.copyIconSwapped;
  }
  const timer = setTimeout(() => {
    delete button.dataset.copyState;
    if (button.dataset.copyIconSwapped === '1') {
      swapCopyIcon(button, 'copy');
      delete button.dataset.copyIconSwapped;
    }
    if (button.dataset.copyHadTitle === '1') {
      button.title = button.dataset.copyDefaultTitle || '';
    } else if (button.dataset.copyDefaultTitle) {
      button.title = button.dataset.copyDefaultTitle;
    } else {
      button.removeAttribute('title');
    }
    copyResetTimers.delete(button);
  }, ok ? 1800 : 2600);
  copyResetTimers.set(button, timer);
}

function fallbackExecCopy(raw) {
  const prevFocus = document.activeElement;
  try {
    const ta = document.createElement('textarea');
    ta.value = raw;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.append(ta);
    ta.select();
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    ta.remove();
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      prevFocus.focus({ preventScroll: true });
    }
    return Boolean(ok);
  } catch {
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      prevFocus.focus({ preventScroll: true });
    }
    return false;
  }
}

/** 클립보드 쓰기 결과를 검증하고(읽기 권한이 허용된 경우 일치까지 확인) ade:copy 이벤트를 발행한다. */
export async function copyTextVerified(
  text,
  {
    label = '내용',
    okMessage = '',
    okHint = '',
    source = 'text',
    button = null,
    shellCommand = false,
    commandKey = null,
  } = {},
) {
  const raw = String(text ?? '');
  let result;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(raw);
      let verified = 'write';
      if (typeof navigator.clipboard.readText === 'function') {
        let canRead = false;
        try {
          const perm = await navigator.permissions?.query({ name: 'clipboard-read' });
          canRead = perm?.state === 'granted';
        } catch {
          canRead = false;
        }
        if (canRead) {
          try {
            const actual = await navigator.clipboard.readText();
            if (normalizeLines(actual) !== normalizeLines(raw)) {
              result = { ok: false, code: 'CLIPBOARD_MISMATCH', message: copyErrorGuide('CLIPBOARD_MISMATCH') };
            } else {
              verified = 'read';
            }
          } catch {
            verified = 'write';
          }
        }
      }
      if (!result) result = { ok: true, verified };
    } catch (error) {
      const code = sanitizeCopyErrorCode(error);
      result = { ok: false, code, message: copyErrorGuide(code) };
    }
  } else if (fallbackExecCopy(raw)) {
    result = { ok: true, verified: 'exec' };
  } else {
    result = { ok: false, code: 'CLIPBOARD_UNAVAILABLE', message: copyErrorGuide('CLIPBOARD_UNAVAILABLE') };
  }
  markCopyButtonFeedback(button, result.ok, result.code);
  const detail = {
    ...result,
    label,
    okMessage,
    okHint: String(okHint ?? ''),
    source,
    button,
    shellCommand: Boolean(shellCommand),
    commandKey: commandKey || null,
  };
  document.dispatchEvent(new CustomEvent('ade:copy', { detail }));
  return detail;
}
