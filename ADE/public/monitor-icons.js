import { patchHTML } from './ui-interaction.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const sunShape = [['circle', { cx: '12', cy: '12', r: '4' }], ['path', { d: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5' }]];

// 신규 JS 모듈(file-menu.js 등)에서 innerHTML 없이 안전하게 SVG 노드를 생성할 수 있도록 원시 도형 목록을 함께 관리한다.
const shapeSpecs = {
  back: [['path', { d: 'M20 12H4m7-7-7 7 7 7' }]],
  copy: [['rect', { x: '8', y: '8', width: '13', height: '13', rx: '1' }], ['path', { d: 'M16 8V3H3v13h5' }]],
  sun: sunShape,
  moon: [['path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' }]],
  theme: sunShape,
  settings: [['path', { d: 'm10 3-1 3-3-1-2 4 2 2v2l-2 2 2 4 3-1 1 3h4l1-3 3 1 2-4-2-2v-2l2-2-2-4-3 1-1-3z' }], ['circle', { cx: '12', cy: '12', r: '3' }]],
  add: [['path', { d: 'M12 5v14M5 12h14' }]],
  refresh: [['path', { d: 'M20 7a9 9 0 1 0 1 7M20 2v6h-6' }]],
  download: [['path', { d: 'M12 3v12m-5-5 5 5 5-5M3 16v5h18v-5' }]],
  external: [['path', { d: 'M14 3h7v7m0-7L10 14M10 4H3v17h17v-7' }]],
  close: [['path', { d: 'm5 5 14 14M5 19 19 5' }]],
  parent: [['path', { d: 'M12 21V5m-6 6 6-6 6 6M4 3h16' }]],
  raw: [['path', { d: 'm8 6-6 6 6 6m8-12 6 6-6 6M14 3l-4 18' }]],
  check: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'm7 12 3 3 7-7' }]],
  running: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'm10 8 6 4-6 4z' }]],
  waiting: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 6v6l4 2' }]],
  error: [['circle', { cx: '12', cy: '12', r: '9' }], ['path', { d: 'M12 6v7m0 4h.01' }]],
  folderOpen: [['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3V7z' }], ['path', { d: 'M3 10h18l-1.5 8a2 2 0 0 1-2 1.6H6.5a2 2 0 0 1-2-1.6L3 10z' }]],
  eye: [['path', { d: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z' }], ['circle', { cx: '12', cy: '12', r: '3' }]],
  pin: [['path', { d: 'M9 4h6l1 6 3 2v2H5v-2l3-2 1-6zM12 14v7' }]],
  appOpen: [['rect', { x: '3', y: '4', width: '18', height: '16', rx: '2' }], ['path', { d: 'M3 9h18m-7 3 3 3-3 3m-4-3h7' }]],
  more: [['circle', { cx: '6', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '12', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }], ['circle', { cx: '18', cy: '12', r: '1.5', fill: 'currentColor', stroke: 'none' }]],
  lock: [['rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' }], ['path', { d: 'M8 11V7a4 4 0 1 1 8 0v4' }]],
};

const paths = Object.fromEntries(
  Object.entries(shapeSpecs).map(([key, specs]) => [
    key,
    specs.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`).join(''),
  ])
);

// 색을 지워도 다섯 상태가 모양만으로 구분된다(진행 고리, 대기 채움 고리, 완료 원, 실패 세모, 취소 가로줄 원).
export const STATUS_NAMES = { running: '진행 중', waiting: '대기', completed: '완료', failed: '실패', cancelled: '취소' };
const RING = 2 * Math.PI * 6;
const markShapes = {
  running: () => `<circle cx="8" cy="8" r="6" stroke-dasharray="${(RING * 0.72).toFixed(1)} ${(RING * 0.28).toFixed(1)}"/>`,
  waiting: remaining => `<circle cx="8" cy="8" r="6" opacity=".3"/><circle cx="8" cy="8" r="6" transform="rotate(-90 8 8)" stroke-dasharray="${(RING * Math.max(0.04, Math.min(1, remaining ?? 0.5))).toFixed(1)} ${RING.toFixed(1)}"/>`,
  completed: () => '<circle cx="8" cy="8" r="5.25" fill="currentColor"/>',
  failed: () => '<path d="M8 2.5 14 13.5H2Z"/>',
  cancelled: () => '<circle cx="8" cy="8" r="6"/><path d="M4.5 8h7"/>',
};

export function statusMark(status, { remaining } = {}) {
  const name = markShapes[status] ? status : 'running';
  return `<svg class="status-mark mark-${name}" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="${STATUS_NAMES[name]}"><title>${STATUS_NAMES[name]}</title>${markShapes[name](remaining)}</svg>`;
}

export function uiIcon(name) {
  return `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name] || paths.raw}</svg>`;
}

export function createIconSvg(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'ui-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const [tag, attrs] of shapeSpecs[name] || shapeSpecs.raw) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}

export function setIcon(element, name, label) {
  if (!element) return;
  element.title = label;
  element.setAttribute('aria-label', label);
  element.classList.add(element.matches('button,a') ? 'icon-control' : 'icon-label');
  if (!element.matches('button,a,summary')) element.setAttribute('role', 'img');
  const text = String(label).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  patchHTML(element, uiIcon(name) + `<span class="sr-only">${text}</span>`);
}

export function decorateWorkspace(root = document) {
  const mappings = [
    ['.app-header>a:first-child', 'back', '관제로 돌아가기'],
    ['#refresh', 'refresh', '새로고침'],
    ['#bundle-download', 'download', '진단 묶음 다운로드'],
    ['#copy-record', 'copy', '기록 복사'],
  ];
  for (const [selector, name, label] of mappings) {
    for (const element of root.querySelectorAll(selector)) setIcon(element, name, label);
  }
}
