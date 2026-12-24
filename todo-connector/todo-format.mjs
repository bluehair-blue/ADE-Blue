// 위젯 할 일 파일에서 클라우드로 내보낼 키만 남기고, Claude가 읽을 글로 옮긴다.
// 로컬 경로(projectPath)와 내부 ID(id, threadId)는 PC 밖으로 내보내지 않는다. PC의 publish-todo.mjs와 Worker가 같은 규칙을 쓴다.

export const LIMITS = { items: 10, name: 500, text: 2000, summary: 4000, bodyBytes: 64 * 1024 };
export const STATUS_LABELS = { next: '다음', decision: '확인 필요', blocked: '막힘', uncertain: '검토 필요' };
const CONFIDENCES = new Set(['high', 'medium', 'low']);

export class TodoShapeError extends Error {}

function optionalText(value, max, where) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TodoShapeError(`${where}: 글이 아닙니다`);
  const text = value.trim();
  if (!text) return null;
  if (text.length > max) throw new TodoShapeError(`${where}: ${max}자를 넘습니다`);
  return text;
}

function requiredText(value, max, where) {
  const text = optionalText(value, max, where);
  if (!text) throw new TodoShapeError(`${where}: 비어 있습니다`);
  return text;
}

function shapeItems(list, where) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new TodoShapeError(`${where}: 목록이 아닙니다`);
  if (list.length > LIMITS.items) throw new TodoShapeError(`${where}: ${LIMITS.items}개를 넘습니다`);
  return list.map((item, index) => {
    const at = `${where}[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TodoShapeError(`${at}: 항목이 아닙니다`);
    const status = item.status ?? 'next';
    if (!Object.hasOwn(STATUS_LABELS, status)) throw new TodoShapeError(`${at}.status: 모르는 값입니다`);
    const confidence = item.confidence ?? null;
    if (confidence !== null && !CONFIDENCES.has(confidence)) throw new TodoShapeError(`${at}.confidence: 모르는 값입니다`);
    const shaped = { project: requiredText(item.project, LIMITS.name, `${at}.project`), action: requiredText(item.action, LIMITS.name, `${at}.action`), status };
    const reason = optionalText(item.reason, LIMITS.text, `${at}.reason`);
    const evidence = optionalText(item.evidence, LIMITS.text, `${at}.evidence`);
    if (reason) shaped.reason = reason;
    if (evidence) shaped.evidence = evidence;
    if (confidence) shaped.confidence = confidence;
    return shaped;
  });
}

// 위젯 파일(userActions·codexActions)이든 이미 줄인 문서(userActions·agentActions)든 같은 모양으로 만든다.
export function shapeTodo(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new TodoShapeError('할 일 문서가 객체가 아닙니다');
  if (doc.schemaVersion !== 1) throw new TodoShapeError('schemaVersion이 1이 아닙니다');
  if (!Array.isArray(doc.userActions)) throw new TodoShapeError('userActions가 없습니다');
  return {
    schemaVersion: 1,
    reviewedAt: optionalText(doc.reviewedAt, 64, 'reviewedAt'),
    summary: optionalText(doc.summary, LIMITS.summary, 'summary'),
    userActions: shapeItems(doc.userActions, 'userActions'),
    agentActions: shapeItems(doc.agentActions ?? doc.codexActions, doc.agentActions !== undefined ? 'agentActions' : 'codexActions'),
  };
}

function renderSection(title, items) {
  if (items.length === 0) return [`## ${title} (0)`, '없음'];
  const lines = [`## ${title} (${items.length})`];
  items.forEach((item, index) => {
    lines.push(`${index + 1}. [${STATUS_LABELS[item.status]}] ${item.project} — ${item.action}`);
    if (item.reason) lines.push(`   이유: ${item.reason}`);
    if (item.evidence) lines.push(`   근거: ${item.evidence}`);
  });
  return lines;
}

const REQUEST_STATUS_LABELS = { applied: '반영됨', not_found: '대상 없음', ambiguous: '대상 모호', invalid: '형식 오류' };

function renderProcessedRequests(processedRequests) {
  if (!Array.isArray(processedRequests) || processedRequests.length === 0) return [];
  const recent = processedRequests.slice(-10).reverse();
  const lines = [`## 최근 요청함 처리 결과 (${recent.length})`];
  for (const r of recent) {
    const label = REQUEST_STATUS_LABELS[r.status] ?? r.status ?? '처리됨';
    const detail = r.detail ? ` — ${r.detail}` : '';
    lines.push(`- [${label}] \`${r.id}\` (${r.op})${detail}`);
  }
  return lines;
}

const INBOX_GUIDE_LINES = [
  '## 요청함 작성 안내 (Claude → 위젯)',
  '- 같은 폴더에 `ADE Blue 요청함.json`으로 쓴다. 파일 수정 도구가 없으면 기존 `ADE Blue 요청함.json`을 휴지통으로 보낸 뒤 새로 만든다(이미 처리된 요청은 빼고 새 요청만 담아도 되고, `id`는 날짜·시각을 넣어 매번 새로 짓는다).',
  '- `op`는 `complete`·`add`·`update`를 쓰고, `target.action`에는 위 목록의 할 일 문구를 그대로 복사한다.',
  '- 완료 예: `{"schemaVersion":1,"requests":[{"id":"req-20261214-1200-01","op":"complete","target":{"project":"프로젝트명","action":"위 목록 문구 그대로"}}]}`',
  '- 추가·수정: `add`는 `item:{project,action,status,reason}`, `update`는 `target:{project,action}` + `patch:{action,status,reason}` 형식을 쓴다.',
];

// now를 주면 올린 지 몇 분 지났는지 붙인다(Worker가 읽어 줄 때). 파일로 내보낼 때는 시각만 적는다.
export function renderTodo(todo, { publishedAt, now = null, processedRequests = [], includeInboxGuide = false } = {}) {
  const at = Date.parse(publishedAt);
  const ago = now !== null && Number.isFinite(at) ? ` (${Math.max(0, Math.round((now - at) / 60000))}분 전)` : '';
  const lines = [
    "# ADE Blue 위젯의 '오늘의 할 일'",
    `할 일을 만든 시각: ${todo.reviewedAt ?? '알 수 없음'} · 올린 시각: ${publishedAt}${ago}`,
    "status: 다음=다음 작업, 확인 필요=사용자 결정 필요, 막힘=진행 불가, 검토 필요=불확실. 사용자의 PC가 Claude Code·Pi·AGY 작업 기록으로 30분마다 다시 만든다.",
  ];
  if (todo.summary) lines.push(`요약: ${todo.summary}`);
  lines.push('', ...renderSection('내가 할 일', todo.userActions), '', ...renderSection('에이전트가 이어갈 일', todo.agentActions));
  const reqLines = renderProcessedRequests(processedRequests);
  if (reqLines.length > 0) lines.push('', ...reqLines);
  if (includeInboxGuide) lines.push('', ...INBOX_GUIDE_LINES);
  return lines.join('\n') + '\n';
}
