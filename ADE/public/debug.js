import './ui-theme.js';
import { createNoticeController } from './ui-notice.js';
import { copyTextVerified, markCopyButtonFeedback } from './ui-clipboard.js';
import { decorateWorkspace } from './monitor-icons.js';
import { patchHTML } from './ui-interaction.js';
import { installClientDebug, api } from './client-debug.js';

decorateWorkspace();
const debug = installClientDebug();
debug.context(() => ({ surface: 'debug' }));

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let activeTab = 'logs';
let records = [], selected = null, selectedKey = '', truncated = false, ticket = 0, payloadController;
let historyEvents = [], eventsBefore = null, eventsHasMore = false, eventsTicket = 0;

const time = r => r.at || r.timestamp || r.time || '';
const eventName = r => r.event || r.type || '';
const component = r => r.component || r.source || '';
const level = r => r.level || 'info';

function key(r) {
  return [r._file || '', r.seq ?? r.id ?? '', time(r), r.pid ?? '', component(r), eventName(r)].join('\u001f');
}

function text(value) {
  return typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
}

const noticeCtrl = createNoticeController($('#notice'));
noticeCtrl.bindCopyEvents();
function notice(message, isError = true) {
  noticeCtrl.show(message, isError);
}

async function get(url, options) {
  const response = await api(url, options);
  if (!response.ok) {
    let message = `조회 실패 (${response.status})`;
    try {
      const body = await response.json();
      message = body.error?.message || body.error || message;
    } catch {}
    throw new Error(message);
  }
  return response.json();
}

function updateFiles(files = []) {
  const prev = $('#file').value;
  patchHTML($('#file'), '<option value="">전체 파일</option>' + files.filter(f => /\.jsonl$/i.test(typeof f === 'string' ? f : f.path || '')).map(f => {
    const name = typeof f === 'string' ? f : f.path;
    return `<option value="${html(name)}">${html(name)}</option>`;
  }).join(''));
  if ([...$('#file').options].some(o => o.value === prev)) $('#file').value = prev;
  updateDownload();
}

function updateDownload() {
  const file = $('#file').value;
  $('#file-download').hidden = !file;
  if (file) $('#file-download').href = '/api/debug/file?path=' + encodeURIComponent(file);
  else $('#file-download').removeAttribute('href');
}

function suggestions(id, values) {
  patchHTML($(id), [...new Set(values.filter(Boolean))].sort().map(value => `<option value="${html(value)}"></option>`).join(''));
}

function renderLogs() {
  const filter = $('#event').value.trim().toLowerCase();
  const visible = records.map((record, index) => ({ record, index })).filter(({ record }) => !filter || eventName(record).toLowerCase().includes(filter));
  $('#record-count').textContent = `${visible.length}개 표시 · ${records.length}개 조회${truncated ? ' · 추가 기록 있음' : ''}`;
  $('#empty').hidden = !!visible.length;
  patchHTML($('#records'), visible.map(({ record: r, index }) => {
    const at = time(r);
    const date = Number.isFinite(Date.parse(at)) ? new Date(at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : at;
    const summary = text(r.message ?? r.error ?? r.data ?? r.context).slice(0, 350);
    return `<tr tabindex="0" data-ui-key="${html(key(r))}" data-record="${index}" class="${key(r) === selectedKey ? 'selected' : ''}" aria-label="${html([date, level(r), component(r), eventName(r)].join(' · '))}"><td class="mono">${html(date)}</td><td><span class="record-level ${html(level(r))}">${html(level(r))}</span></td><td>${html(component(r))}<span class="record-event">${html(eventName(r))}</span></td><td><span class="record-summary">${html(summary)}</span></td></tr>`;
  }).join(''));
}

function selectLog(index) {
  payloadController?.abort();
  $('#payload-load').disabled = false;
  selected = records[index];
  if (!selected) return;
  selectedKey = key(selected);
  $('#record-detail').textContent = JSON.stringify(selected, null, 2);
  $('#record-meta').textContent = [time(selected), component(selected), eventName(selected)].filter(Boolean).join(' · ');
  $('#copy-record').disabled = false;
  $('#payload-actions').hidden = !selected.payload?.path;
  if (selected.payload?.path) $('#payload-download').href = '/api/debug/file?path=' + encodeURIComponent(selected.payload.path);
  renderLogs();
}

async function refreshLogs() {
  payloadController?.abort();
  const current = ++ticket;
  $('#refresh').disabled = true;
  $('#status').textContent = '기록을 조회하는 중입니다.';
  try {
    const status = await get('/api/debug/status');
    if (current !== ticket) return;
    updateFiles(status.files);
    $('#directory').textContent = status.directory || '저장 위치 정보 없음';
    $('#logger-status').textContent = JSON.stringify(status.logger || {}, null, 2);
    $('#write-error').hidden = status.logger?.healthy !== false;
    $('#write-error').textContent = status.logger?.healthy === false ? '로그 저장에 실패했습니다. ' + text(status.logger.lastError || '저장 폴더와 권한을 점검하세요.') : '';
    const query = new URLSearchParams({ limit: $('#limit').value });
    for (const [id, name] of [['file', 'file'], ['query', 'q'], ['component', 'component'], ['level', 'level'], ['event', 'event']]) {
      const value = $('#' + id).value.trim();
      if (value) query.set(name, value);
    }
    const result = await get('/api/debug/records?' + query);
    if (current !== ticket) return;
    records = Array.isArray(result) ? result : result.records || [];
    truncated = !!result.truncated;
    if (result.files) updateFiles(result.files);
    suggestions('#components', records.map(component));
    suggestions('#events', records.map(eventName));
    renderLogs();
    if (selectedKey) {
      const found = records.findIndex(r => key(r) === selectedKey);
      if (found >= 0) selectLog(found);
      else {
        selected = null;
        selectedKey = '';
        $('#record-detail').textContent = '기록을 선택하세요.';
        $('#record-meta').textContent = '';
        $('#payload-actions').hidden = true;
        $('#copy-record').disabled = true;
      }
    }
    $('#status').textContent = `${status.logger?.healthy === false ? '로그 저장 실패' : status.enabled ? '로그 기록 중' : '로그 기록 비활성'} · ${new Date().toLocaleTimeString('ko-KR')} 조회`;
  } catch (error) {
    if (current === ticket) {
      $('#status').textContent = '로그를 조회하지 못했습니다.';
      notice(error.message);
    }
  } finally {
    if (current === ticket) $('#refresh').disabled = false;
  }
}

async function loadExecutionEvents(beforeSeq = null) {
  const mine = ++eventsTicket;
  try {
    const st = await get('/api/state').catch(() => ({ projects: [] }));
    if (mine !== eventsTicket) return;
    const prevProj = $('#events-project').value;
    patchHTML($('#events-project'), '<option value="">전체 프로젝트</option>' + (st.projects || []).map(p => `<option value="${html(p.id)}">${html(p.name)}</option>`).join(''));
    if ([...$('#events-project').options].some(o => o.value === prevProj)) $('#events-project').value = prevProj;

    const params = new URLSearchParams({ limit: '500' });
    if ($('#events-project').value) params.set('projectId', $('#events-project').value);
    if (beforeSeq != null) params.set('beforeSeq', String(beforeSeq));
    const page = await get('/api/history?' + params);
    if (mine !== eventsTicket) return;
    historyEvents = Array.isArray(page) ? page : page.events || [];
    eventsBefore = beforeSeq;
    eventsHasMore = Boolean(page.hasMore);
    renderExecutionEvents();
  } catch (err) {
    if (mine === eventsTicket) notice(err.message);
  }
}

function renderExecutionEvents() {
  const kind = $('#events-kind').value;
  const q = $('#events-query').value.trim().toLowerCase();
  $('#events-older').disabled = !eventsHasMore || !historyEvents.length;
  $('#events-latest').hidden = eventsBefore == null;

  let filtered = historyEvents;
  if (kind === 'tools') filtered = filtered.filter(e => e.type?.startsWith('tool_'));
  else if (kind === 'shared') filtered = filtered.filter(e => e.type === 'shared_message');
  else if (kind === 'terminal') filtered = filtered.filter(e => ['terminal', 'terminal_output', 'runtime_log'].includes(e.type));

  if (q) {
    filtered = filtered.filter(e => JSON.stringify(e).toLowerCase().includes(q));
  }

  if (kind === 'terminal') {
    const out = filtered.map(e => e.text || e.output || JSON.stringify(e)).join('\n');
    $('#events-log').innerHTML = out ? `<pre class="terminal-dump">${html(out)}</pre>` : '<p class="empty">터미널 출력 기록이 없습니다.</p>';
    return;
  }

  if (!filtered.length) {
    $('#events-log').innerHTML = '<p class="empty">조건에 맞는 실행 이벤트가 없습니다.</p>';
    return;
  }

  patchHTML($('#events-log'), filtered.slice().reverse().map((e, i) => {
    const id = String(e.seq || e.id || i);
    const summary = text(e.text ?? e.delta ?? e.error ?? e.message ?? e.name ?? '').slice(0, 300);
    return `<details class="event-row" data-event="${html(id)}">`
      + `<summary><span class="mono">#${html(e.seq ?? '-')}</span><strong>${html(e.type || 'event')}</strong><span class="muted">${html(e.workerId || '')}</span><span class="event-summary">${html(summary)}</span><time>${html(e.at ? new Date(e.at).toLocaleTimeString('ko-KR') : '')}</time></summary>`
      + `<pre>${html(JSON.stringify(e, null, 2))}</pre>`
      + `</details>`;
  }).join(''));
}

async function loadCapabilities() {
  try {
    const [health, st] = await Promise.all([
      get('/api/health').catch(e => ({ error: e.message })),
      get('/api/state').catch(e => ({ error: e.message })),
    ]);
    $('#cap-health').textContent = JSON.stringify(health, null, 2);
    $('#cap-capabilities').textContent = JSON.stringify(st.capabilities || {}, null, 2);
    $('#cap-providers').textContent = JSON.stringify(st.providers || [], null, 2);
  } catch (err) {
    notice(err.message);
  }
}

function switchTab(tab) {
  activeTab = tab;
  for (const btn of $$('[data-debug-tab]')) {
    const active = btn.dataset.debugTab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  $('#panel-logs').hidden = tab !== 'logs';
  $('#panel-events').hidden = tab !== 'events';
  $('#panel-capabilities').hidden = tab !== 'capabilities';

  if (tab === 'logs') void refreshLogs();
  else if (tab === 'events') void loadExecutionEvents(null);
  else if (tab === 'capabilities') void loadCapabilities();
}

for (const btn of $$('[data-debug-tab]')) {
  btn.onclick = () => switchTab(btn.dataset.debugTab);
}

$('#filters').onsubmit = e => { e.preventDefault(); void refreshLogs(); };
$('#refresh').onclick = () => switchTab(activeTab);
$('#file').onchange = updateDownload;
$('#records').onclick = e => { const row = e.target.closest('[data-record]'); if (row) selectLog(Number(row.dataset.record)); };
$('#records').onkeydown = e => { if (['Enter', ' '].includes(e.key)) { const row = e.target.closest('[data-record]'); if (row) { e.preventDefault(); selectLog(Number(row.dataset.record)); } } };
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && noticeCtrl.isVisible()) noticeCtrl.hide();
});

$('#copy-record').onclick = async () => {
  const button = $('#copy-record');
  const raw = $('#record-detail').textContent || '';
  if (!selected || !raw) {
    markCopyButtonFeedback(button, false, 'EMPTY_RECORD');
    notice({ kind: 'error', title: '복사할 기록이 없습니다.', code: 'EMPTY_RECORD' });
    return;
  }
  await copyTextVerified(raw, {
    label: '선택한 기록',
    okMessage: '선택한 기록을 복사했습니다.',
    source: 'debug',
    button,
  });
};
$('#payload-load').onclick = async () => {
  const current = selected, p = current?.payload?.path;
  if (!p) return;
  payloadController?.abort();
  const controller = payloadController = new AbortController();
  $('#payload-load').disabled = true;
  try {
    const value = await get('/api/debug/file?path=' + encodeURIComponent(p), { signal: controller.signal });
    if (selected === current) {
      $('#record-detail').textContent = JSON.stringify(value, null, 2);
      $('#record-meta').textContent = [time(current), component(current), eventName(current), '전체 기록'].filter(Boolean).join(' · ');
      notice({ kind: 'ok', title: '전체 기록을 불러왔습니다.' });
    }
  } catch (error) {
    if (error.name !== 'AbortError') notice(error.message);
  } finally {
    if (selected === current) $('#payload-load').disabled = false;
  }
};

$('#events-project').onchange = () => void loadExecutionEvents(null);
$('#events-kind').onchange = renderExecutionEvents;
$('#events-query').oninput = renderExecutionEvents;
$('#events-older').onclick = () => { if (historyEvents.length) void loadExecutionEvents(historyEvents[0].seq); };
$('#events-latest').onclick = () => void loadExecutionEvents(null);

void refreshLogs();
