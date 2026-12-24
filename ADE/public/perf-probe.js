// 관제 스크롤이 끊기는 원인을 가리는 임시 계측. monitor.js가 위젯 창(WebView2)이나 ?perf=1에서만 불러온다.
// 시각, 걸린 시간, 스크립트 파일·함수 이름, 지시 ID만 보내고 화면의 글은 읽지 않는다. 호스트 쪽 짝은 src/StallProbe.cs다.
// 원인을 찾으면 이 파일과 perf-probe-browser.test.mjs, monitor.js의 불러오는 줄을 지운다.
const LOAF_MS = 80;
const STALL_MS = 100;
const WHEEL_WATCH_MS = 1500;
const WHEEL_IDLE_MS = 200;
const FLUSH_IDLE_MS = 1000;
const MAX_ENTRIES = 30;
// clientDebug.record는 1.5초 안에 다시 온 같은 이름의 기록을 버리고, 오류 기록과 분당 60건을 나눠 쓴다.
const MIN_SEND_GAP_MS = 2000;

const round = value => Math.round(value * 10) / 10;
// performance.timeOrigin은 절전 뒤에 실제 시각과 어긋난다. 지금 시각에서 거꾸로 세어 호스트 기록과 맞춘다.
const unixAt = time => Math.round(Date.now() - (performance.now() - time));

function scriptFile(url) {
  try {
    const { protocol, pathname } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? pathname.split('/').pop().slice(0, 60) : protocol;
  } catch {
    return '';
  }
}

function nestedScroller(target, bodyEl) {
  for (let el = target; el instanceof Element && el !== bodyEl; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1) continue;
    const { overflowX, overflowY } = getComputedStyle(el);
    if (/auto|scroll/.test(overflowX + overflowY)) return true;
  }
  return false;
}

export function startPerfProbe({ bodyEl, record, context }) {
  let entries = [];
  let dropped = 0;
  let lastActivity = 0;
  let lastSent = -Infinity;
  let timer = 0;
  let frame = 0;
  let lastFrame = 0;
  let watchUntil = 0;
  let still = null;

  function schedule() {
    if (timer || !entries.length) return;
    const now = performance.now();
    const idle = entries.length >= MAX_ENTRIES ? 0 : lastActivity + FLUSH_IDLE_MS - now;
    timer = setTimeout(flush, Math.max(0, idle, lastSent + MIN_SEND_GAP_MS - now));
  }

  function flush() {
    timer = 0;
    const now = performance.now();
    const waiting = entries.length < MAX_ENTRIES && now - lastActivity < FLUSH_IDLE_MS;
    if (waiting) return schedule();
    lastSent = now;
    record('perf_hitch', { entries, dropped }, 'info');
    entries = [];
    dropped = 0;
  }

  function push(kind, start, ms, detail) {
    lastActivity = performance.now();
    if (entries.length >= MAX_ENTRIES) { dropped++; return; }
    entries.push({ t: unixAt(start), kind, ms: round(ms), ...detail });
    if (entries.length >= MAX_ENTRIES) { clearTimeout(timer); timer = 0; }
    schedule();
  }

  // 휠이 왔는데 본문이 움직이지 않은 구간을 닫는다. 읽는 값이 레이아웃을 부르므로 100ms를 넘긴 뒤에만 부른다.
  function endStill(now, moved) {
    const { at, dir, target, nestedMoved } = still;
    still = null;
    const ms = now - at;
    if (ms <= STALL_MS) return;
    const room = dir > 0 ? bodyEl.scrollHeight - bodyEl.clientHeight - bodyEl.scrollTop : bodyEl.scrollTop;
    if (!moved && room <= 1) return;
    push('stuck', at, ms, { nested: nestedScroller(target, bodyEl), nestedMoved, moved, ...context() });
  }

  function onFrame(time) {
    frame = 0;
    if (lastFrame && time - lastFrame > STALL_MS) push('frame_gap', lastFrame, time - lastFrame, context());
    lastFrame = time;
    const now = performance.now();
    if (still && now - still.last > WHEEL_IDLE_MS) endStill(now, false);
    if (time < watchUntil) frame = requestAnimationFrame(onFrame);
    else lastFrame = 0;
  }

  bodyEl.addEventListener('wheel', event => {
    const now = performance.now();
    lastActivity = now;
    // 합성 이벤트나 시계가 다른 이벤트의 timeStamp는 0, 음수, 미래 값일 수 있다.
    const late = now - event.timeStamp;
    if (event.timeStamp > 0 && late > STALL_MS && late < 60_000) push('wheel_late', event.timeStamp, late, context());

    watchUntil = now + WHEEL_WATCH_MS;
    if (!frame) {
      lastFrame = now;
      frame = requestAnimationFrame(onFrame);
    }

    if (event.ctrlKey || event.shiftKey || event.defaultPrevented || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const dir = Math.sign(event.deltaY);
    if (still && still.dir !== dir) endStill(now, false);
    if (still) still.last = now;
    else still = { at: now, last: now, dir, target: event.target, nestedMoved: false };
  }, { passive: true });

  // scroll은 거품처럼 올라오지 않으므로 잡는 단계에서 본문과 그 안의 스크롤 영역을 함께 본다.
  bodyEl.addEventListener('scroll', event => {
    const now = performance.now();
    lastActivity = now;
    if (!still) return;
    if (event.target === bodyEl) endStill(now, true);
    else still.nestedMoved = true;
  }, { capture: true, passive: true });

  // 가려진 동안에는 프레임이 오지 않는다. 돌아왔을 때의 긴 간격은 끊김이 아니다.
  document.addEventListener('visibilitychange', () => { lastFrame = 0; still = null; });

  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.duration <= LOAF_MS) continue;
        push('loaf', entry.startTime, entry.duration, {
          blockingMs: round(entry.blockingDuration),
          scripts: entry.scripts
            .toSorted((a, b) => b.duration - a.duration)
            .slice(0, 3)
            .map(script => ({ file: scriptFile(script.sourceURL), fn: String(script.sourceFunctionName || '').slice(0, 60), ms: round(script.duration), layoutMs: round(script.forcedStyleAndLayoutDuration) })),
          ...context(),
        });
      }
    }).observe({ type: 'long-animation-frame', buffered: false });
  } catch { /* 이 항목이 없는 브라우저에서는 나머지 세 가지만 잰다. */ }
}
