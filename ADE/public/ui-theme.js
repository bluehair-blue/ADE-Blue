import { setIcon } from './monitor-icons.js';
const key = 'ade-monitor-theme';
const SPRING_EASING = 'linear(0, 0.0507 5%, 0.1919 11%, 0.3874 18%, 0.6125 27%, 0.8054 38%, 0.9224 50%, 0.9811 64%, 0.9995 78%, 1.0029 90%, 1)';
const lightQuery = matchMedia('(prefers-color-scheme: light)');

let pendingHostAnimate = false;
let pendingHostAnimateTimer = null;

function getHostBridge() {
  const bridge = globalThis.chrome?.webview;
  return bridge && typeof bridge.postMessage === 'function' ? bridge : null;
}

function clearPendingHostAnimate() {
  pendingHostAnimate = false;
  if (pendingHostAnimateTimer) {
    clearTimeout(pendingHostAnimateTimer);
    pendingHostAnimateTimer = null;
  }
}

function armHostAnimate() {
  clearPendingHostAnimate();
  pendingHostAnimate = true;
  pendingHostAnimateTimer = setTimeout(clearPendingHostAnimate, 500);
}

function readSavedTheme() {
  try {
    const value = localStorage.getItem(key);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function systemTheme() {
  return lightQuery.matches ? 'light' : 'dark';
}

function animateThemeIcon(button) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const svg = button.querySelector('svg.ui-icon');
  if (!svg || typeof svg.animate !== 'function') return;
  for (const anim of svg.getAnimations?.() || []) anim.cancel();
  svg.animate(
    [
      { transform: 'rotate(-24deg) scale(0.84)', opacity: 0.65 },
      { transform: 'rotate(0deg) scale(1)', opacity: 1 },
    ],
    { duration: 175, easing: SPRING_EASING },
  );
}

function applyTheme(theme, { animate = false } = {}) {
  const isDark = theme !== 'light';
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  const iconName = isDark ? 'sun' : 'moon';
  const label = isDark ? '밝은 화면으로 전환' : '어두운 화면으로 전환';
  for (const button of document.querySelectorAll('#theme-toggle,[data-theme-toggle]')) {
    setIcon(button, iconName, label);
    button.dataset.themeIcon = iconName;
    if (animate) animateThemeIcon(button);
  }
}

export function toggleTheme() {
  const host = getHostBridge();
  if (host) {
    armHostAnimate();
    host.postMessage({ type: 'ade:theme-toggle' });
    return;
  }
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next, { animate: true });
  try { localStorage.setItem(key, next); } catch {}
}

export function resetThemeToSystem() {
  const host = getHostBridge();
  if (host) {
    // 시스템 테마가 현재 화면과 이미 같으면 change 이벤트가 오지 않으므로 대기 애니메이션 플래그를 걸지 않는다.
    clearPendingHostAnimate();
    host.postMessage({ type: 'ade:theme-preference', preference: 'system' });
    return 'host';
  }
  try { localStorage.removeItem(key); } catch {}
  const next = systemTheme();
  const changed = document.documentElement.dataset.theme !== next;
  applyTheme(next, { animate: changed });
  return 'local';
}

if (getHostBridge()) {
  try { localStorage.removeItem(key); } catch {}
  applyTheme(systemTheme());
} else {
  applyTheme(readSavedTheme() || systemTheme());
}

lightQuery.addEventListener('change', event => {
  const next = event.matches ? 'light' : 'dark';
  if (getHostBridge()) {
    const animate = pendingHostAnimate;
    clearPendingHostAnimate();
    applyTheme(next, { animate });
    return;
  }
  if (!readSavedTheme()) applyTheme(next);
});

addEventListener('storage', event => {
  if (getHostBridge() || (event.key !== key && event.key !== null)) return;
  if (event.newValue === 'light' || event.newValue === 'dark') {
    applyTheme(event.newValue);
  } else {
    applyTheme(readSavedTheme() || systemTheme());
  }
});

for (const button of document.querySelectorAll('[data-theme-toggle]')) button.addEventListener('click', toggleTheme);
