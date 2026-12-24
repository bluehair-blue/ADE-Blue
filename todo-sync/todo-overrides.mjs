// 위젯 수동 완료/복원, 클라우드 요청함(읽기 전용) 반영, 30분 자동 갱신 병합의 단일 진실 소스.
// 로컬 상태 파일(data/todo-overrides.json)과 priorities.json 트랜잭션은 짧은 파일 락(.todo-state.lock)으로 직렬화한다.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { redact } from '../ADE/src/prompt.mjs';
import { formatKoreaIsoNow, MAX_SECTION_ACTIONS, normalizePathKey, VALID_CONFIDENCES, VALID_STATUSES, validateTodoSnapshot } from './validate-todo.mjs';

export const OVERRIDES_FILE = 'todo-overrides.json';
export const REGISTERED_PROJECTS_FILE = 'ade-projects.json';
export const INBOX_FILE = 'ADE Blue 요청함.json';
// 클라우드의 Claude가 예전 안내대로 ADE Next 이름으로 쓴 요청도 읽는다. src/TodoCloudSync.cs와 같은 규칙이다.
const INBOX_FILE_RE = /^ade (?:blue|next) 요청함(?: \(\d+\))?\.json$/u;
const INBOX_MAX_FILES = 20;
const INBOX_TRANSIENT_WINDOW_MS = 10 * 60_000;
const STATE_LOCK_FILE = '.todo-state.lock';
const PUBLISH_LOCK_FILE = '.todo-publish.lock';
const LOCK_RETRY_MAX_MS = 10_000;
const STALE_LOCK_MS = 120_000;
const INBOX_MAX_BYTES = 512 * 1024;
const MAX_LOCAL_PROCESSED_HISTORY = 200;
export const MAX_EXPORT_PROCESSED_HISTORY = 50;
const MAX_PROCESSED_ID_RING = 500;
const DISMISSED_TTL_MS = 14 * 86_400_000;
const RESURFACE_GRACE_MS = 5_000;
const WINDOWS_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));

const FIELD_LIMITS = {
  project: 80,
  action: 180,
  reason: 260,
  evidence: 260,
  note: 240,
  id: 120,
};

export function isInboxFileName(name) {
  if (typeof name !== 'string' || !name) return false;
  return INBOX_FILE_RE.test(name.normalize('NFC').toLowerCase());
}

const DUE_ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const DUE_CONTEXT_RE = /(주말|마감|공개|까지|예정|기한|저녁|오전|오후|오늘|내일|\([월화수목금토일]\))/u;
const NON_DEADLINE_KOREAN_RE = /^\s*(?:기준|작성|수정|갱신|생성|기록|확인됨|완료)/u;
const NON_DATE_SUFFIX_RE = /^\s*(?:%|배|배율|확률|비율|단계|버전|승|패|회|개|장|컷|층|막|차|호|쪽|권|명|건)/u;
const KOREAN_DATE_RE = /(?<![0-9A-Za-z._-])(?:(\d{4})년\s*)?(\d{1,2})월\s*(\d{1,2})일?(?:\s*[~\-–]\s*(?:(\d{1,2})월\s*)?(\d{1,2})일)?/gu;
const SLASH_DATE_RE = /(?<![0-9A-Za-z._/\\-])(\d{1,2})\/(\d{1,2})(?:\s*[~\-–]\s*(?:(\d{1,2})\/)?(\d{1,2}))?(?![0-9A-Za-z./\\])/gu;

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function kstDayOrdinal(ms) {
  const kst = new Date(ms + 9 * 3_600_000);
  return {
    year: kst.getUTCFullYear(),
    month: kst.getUTCMonth() + 1,
    day: kst.getUTCDate(),
    ord: Math.floor(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) / 86_400_000),
  };
}

function ordinalOf(year, month, day) {
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export function normalizeDueAt(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = DUE_ISO_DATE_RE.exec(trimmed);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (!isValidCalendarDate(y, mo, d)) return null;
  return trimmed;
}

// 명시적 dueAt을 1순위로 판정하고, 없을 때만 엄격한 달력 유효성 + 시간 문맥 조건을 통과한 날짜 표현으로 마감 임박 여부를 판정한다.
export function isManualDueSoon(item, nowMs = Date.now()) {
  const today = kstDayOrdinal(nowMs);
  const windowStart = today.ord;
  const windowEnd = today.ord + 1; // 오늘~내일(48h) 범위의 마감만 승격

  const explicit = normalizeDueAt(item?.dueAt);
  if (explicit) {
    let dueOrd;
    if (/[T ]/.test(explicit) && /(?:Z|[+-]\d{2}:\d{2})$/.test(explicit)) {
      const parsedMs = Date.parse(explicit);
      if (!Number.isFinite(parsedMs)) return false;
      dueOrd = kstDayOrdinal(parsedMs).ord;
    } else {
      const m = DUE_ISO_DATE_RE.exec(explicit);
      dueOrd = ordinalOf(Number(m[1]), Number(m[2]), Number(m[3]));
    }
    return dueOrd >= today.ord - 1 && dueOrd <= windowEnd;
  }

  const text = `${item?.action ?? ''} ${item?.reason ?? ''}`;
  if (!text.trim()) return false;

  const rangeOverlaps = (explicitYear, sMonth, sDay, eMonth, eDay) => {
    const candidates = explicitYear ? [explicitYear] : [today.year - 1, today.year, today.year + 1];
    for (const yr of candidates) {
      if (!isValidCalendarDate(yr, sMonth, sDay)) continue;
      const startOrd = ordinalOf(yr, sMonth, sDay);
      if (!explicitYear && Math.abs(startOrd - today.ord) > 180) continue;
      let endYear = yr;
      if (eMonth < sMonth || (eMonth === sMonth && eDay < sDay)) endYear = yr + 1;
      if (!isValidCalendarDate(endYear, eMonth, eDay)) continue;
      const endOrd = ordinalOf(endYear, eMonth, eDay);
      if (endOrd < startOrd || endOrd - startOrd > 14) continue;
      if (startOrd <= windowEnd && endOrd >= windowStart) return true;
    }
    return false;
  };

  for (const m of text.matchAll(KOREAN_DATE_RE)) {
    // "12월 19"처럼 '일'이 아예 없는 단독 표현은 제외("12월 19~20일"은 끝 '일'이 있으므로 허용).
    if (!m[0].endsWith('일')) continue;
    const idx = m.index ?? 0;
    const after = text.slice(idx + m[0].length, idx + m[0].length + 14);
    if (NON_DEADLINE_KOREAN_RE.test(after)) continue;
    const explicitYear = m[1] ? Number(m[1]) : null;
    const sm = Number(m[2]), sd = Number(m[3]);
    const em = m[4] ? Number(m[4]) : sm;
    const ed = m[5] ? Number(m[5]) : sd;
    if (rangeOverlaps(explicitYear, sm, sd, em, ed)) return true;
  }

  for (const m of text.matchAll(SLASH_DATE_RE)) {
    const idx = m.index ?? 0;
    const after = text.slice(idx + m[0].length, idx + m[0].length + 14);
    if (NON_DATE_SUFFIX_RE.test(after)) continue;
    const before = text.slice(Math.max(0, idx - 14), idx);
    const hasRange = Boolean(m[4]);
    const insideParen = before.includes('(') && !before.slice(before.lastIndexOf('(')).includes(')');
    const nearContext = DUE_CONTEXT_RE.test(after) || DUE_CONTEXT_RE.test(before);
    // 단순 분수(1/2, 3/4) 오탐을 막기 위해 날짜 범위(12/19~20)이거나 괄호+시간 문맥/마감 단어가 붙을 때만 날짜로 인정한다.
    if (!nearContext && !(hasRange && insideParen)) continue;
    const sm = Number(m[1]), sd = Number(m[2]);
    const em = m[3] ? Number(m[3]) : sm;
    const ed = m[4] ? Number(m[4]) : sd;
    if (rangeOverlaps(null, sm, sd, em, ed)) return true;
  }
  return false;
}

export function normalizeMatchText(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function makeItemKey(section, project, action) {
  const sec = section === 'agent' ? 'agent' : 'user';
  return `${sec}::${normalizeMatchText(project)}::${normalizeMatchText(action)}`;
}

const LOCAL_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

export function normalizeProjectLookupKey(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s()[\]{}_\-·.,/\\]+/g, '')
    .trim();
}

function sanitizeRegisteredProjects(projects) {
  if (!Array.isArray(projects)) return [];
  const seen = new Map();
  for (const p of projects) {
    if (!p || typeof p !== 'object') continue;
    const rawPath = typeof p.path === 'string' ? p.path.trim() : '';
    if (!rawPath || !LOCAL_DRIVE_PATH_RE.test(rawPath)) continue;
    const pathKey = normalizePathKey(rawPath);
    if (!pathKey) continue;
    seen.set(pathKey, {
      id: typeof p.id === 'string' && p.id.trim() ? p.id.trim() : null,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : path.basename(rawPath),
      path: rawPath,
      pathKey,
    });
  }
  return [...seen.values()];
}

export async function writeRegisteredProjectsCache(dataDir, projects) {
  const clean = sanitizeRegisteredProjects(projects).map(({ id, name, path: p }) => ({ id, name, path: p }));
  if (!dataDir || clean.length === 0) return;
  await writeJsonAtomic(path.join(dataDir, REGISTERED_PROJECTS_FILE), {
    schemaVersion: 1,
    projects: clean,
  });
}

export async function readRegisteredProjectsCache(dataDir) {
  if (!dataDir) return [];
  const raw = await readJsonSafe(path.join(dataDir, REGISTERED_PROJECTS_FILE));
  return sanitizeRegisteredProjects(raw?.projects);
}

/**
 * 수동(요청함) 할 일의 프로젝트 표기를 로컬 ADE 등록 프로젝트 경로에 안전하게 매칭한다.
 * 외부 요청함의 원시 projectPath는 절대 받지 않으며, 등록 프로젝트 정확 일치 또는
 * 같은 스냅샷 AI 항목의 등록 프로젝트 별칭 일치만 허용한다(모호하면 null).
 */
export function resolveManualProjectPath(projectName, { registeredProjects = null, snapshot = null } = {}) {
  const query = normalizeProjectLookupKey(projectName);
  const regList = sanitizeRegisteredProjects(registeredProjects);
  if (!query || regList.length === 0) return { projectPath: null, source: null };

  const regByPathKey = new Map(regList.map(p => [p.pathKey, p]));

  const directHits = new Map();
  for (const p of regList) {
    const candidates = [p.name, path.basename(p.path), p.id].map(normalizeProjectLookupKey).filter(Boolean);
    if (candidates.includes(query)) directHits.set(p.pathKey, p.path);
  }
  if (directHits.size === 1) return { projectPath: [...directHits.values()][0], source: 'registered' };
  if (directHits.size > 1) return { projectPath: null, source: 'ambiguous' };

  const aliasHits = new Map();
  const allItems = [...(snapshot?.userActions ?? []), ...(snapshot?.codexActions ?? [])];
  for (const item of allItems) {
    if (!item || typeof item !== 'object') continue;
    if (item.origin === 'manual' || (typeof item.id === 'string' && item.id.toLowerCase().startsWith('manual-'))) continue;
    if (!item.projectPath || normalizeProjectLookupKey(item.project) !== query) continue;
    const pk = normalizePathKey(item.projectPath);
    const registered = pk ? regByPathKey.get(pk) : null;
    if (registered) aliasHits.set(registered.pathKey, registered.path);
  }
  if (aliasHits.size === 1) return { projectPath: [...aliasHits.values()][0], source: 'alias' };
  if (aliasHits.size > 1) return { projectPath: null, source: 'ambiguous' };

  return { projectPath: null, source: null };
}

export function backfillManualProjectPaths(overrides, { registeredProjects = null, snapshot = null } = {}) {
  const regList = sanitizeRegisteredProjects(registeredProjects);
  if (!overrides?.manual?.length || regList.length === 0) return { changed: false, updatedCount: 0 };
  const regByPathKey = new Map(regList.map(p => [p.pathKey, p]));
  let updatedCount = 0;

  for (const m of overrides.manual) {
    if (!m || typeof m !== 'object') continue;
    if (m.projectPathSource === 'none') continue;
    const existingKey = normalizePathKey(m.projectPath);
    if (existingKey && regByPathKey.has(existingKey)) {
      const canonical = regByPathKey.get(existingKey).path;
      if (m.projectPath !== canonical) {
        m.projectPath = canonical;
        updatedCount++;
      }
      continue;
    }
    const resolved = resolveManualProjectPath(m.project, { registeredProjects: regList, snapshot });
    const nextPath = resolved.projectPath ?? null;
    const nextSource = resolved.projectPath ? resolved.source : null;
    if ((m.projectPath ?? null) !== nextPath || (m.projectPathSource ?? null) !== nextSource) {
      m.projectPath = nextPath;
      if (nextSource) m.projectPathSource = nextSource;
      else delete m.projectPathSource;
      updatedCount++;
    }
  }
  return { changed: updatedCount > 0, updatedCount };
}

function sanitizeSafeText(raw, limit) {
  if (typeof raw !== 'string') return null;
  // 제어 문자와 프롬프트 코드 펜스 탈출용 연속 백틱을 제거한다.
  let text = raw
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/`{3,}/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  text = redact(text).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : text;
}

function normalizeSection(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  const v = raw.normalize('NFC').trim().toLowerCase();
  if (['user', 'useractions', 'me', '내가 할 일'].includes(v)) return 'user';
  if (['agent', 'agentactions', 'codex', 'codexactions', '에이전트가 이어갈 일'].includes(v)) return 'agent';
  return fallback;
}

function normalizeOp(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (['complete', 'dismiss', 'done', 'hide', 'remove', 'drop', 'cancel', 'delete'].includes(v)) return 'complete';
  if (['add', 'create', 'new'].includes(v)) return 'add';
  if (['update', 'edit', 'modify', 'patch'].includes(v)) return 'update';
  return null;
}

function normalizeStatus(raw, fallback = 'next') {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  return VALID_STATUSES.has(v) ? v : fallback;
}

function normalizeConfidence(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  return VALID_CONFIDENCES.has(v) ? v : fallback;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function withFileLock(lockPath, fn, { timeoutMs = LOCK_RETRY_MAX_MS } = {}) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}-${randomBytes(6).toString('hex')}`;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (error) {
      if (error?.code !== 'EEXIST' && !WINDOWS_BUSY.has(error?.code)) throw error;
      if (error?.code === 'EEXIST') {
        // 소유 프로세스가 죽었거나 비정상적으로 오래된 락만 원자적 rename으로 회수한다.
        let stale = false;
        try {
          const raw = await readFile(lockPath, 'utf8');
          const info = JSON.parse(raw);
          if (info?.pid && !isPidAlive(info.pid)) stale = true;
          else if (Number.isFinite(info?.createdAt) && Date.now() - info.createdAt > STALE_LOCK_MS) stale = true;
        } catch {
          try {
            const st = await stat(lockPath);
            if (Date.now() - st.mtimeMs > STALE_LOCK_MS) stale = true;
          } catch {}
        }
        if (stale) {
          const claimed = `${lockPath}.stale.${token}`;
          try {
            await rename(lockPath, claimed);
            await unlink(claimed).catch(() => {});
          } catch {}
          continue;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`상태 락 대기 시간 초과: ${path.basename(lockPath)}`);
      }
      attempt++;
      await waitMs(Math.min(200, 20 * attempt));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = await readFile(lockPath, 'utf8');
      if (JSON.parse(raw)?.token === token) await unlink(lockPath);
    } catch {}
  }
}

async function readJsonSafe(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      if (!WINDOWS_BUSY.has(error?.code) || attempt >= 10) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      await waitMs(25 * (attempt + 1));
    }
  }
}

export function emptyOverrides() {
  return {
    schemaVersion: 1,
    updatedAt: null,
    dismissed: [],
    manual: [],
    edits: [],
    processedRequests: [],
    processedRequestIds: [],
  };
}

export function normalizeOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyOverrides();
  const dismissed = Array.isArray(raw.dismissed) ? raw.dismissed.filter(x => x && typeof x === 'object' && x.key && x.project && x.action) : [];
  const manual = Array.isArray(raw.manual) ? raw.manual.filter(x => x && typeof x === 'object' && x.id && x.project && x.action) : [];
  const edits = Array.isArray(raw.edits) ? raw.edits.filter(x => x && typeof x === 'object' && x.originalKey && x.currentKey && x.patch) : [];
  const processedRequests = Array.isArray(raw.processedRequests)
    ? raw.processedRequests.filter(x => x && typeof x === 'object' && typeof x.id === 'string' && x.id)
    : [];
  const processedRequestIds = Array.isArray(raw.processedRequestIds)
    ? [...new Set(raw.processedRequestIds.filter(x => typeof x === 'string' && x))]
    : [...new Set(processedRequests.map(r => r.id))];
  return {
    schemaVersion: 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    dismissed,
    manual,
    edits,
    processedRequests,
    processedRequestIds,
  };
}

export async function readOverrides(dataDir) {
  const file = path.join(dataDir, OVERRIDES_FILE);
  return normalizeOverrides(await readJsonSafe(file));
}

export async function readExportedProcessedRequests(dataDir) {
  const overrides = await readOverrides(dataDir);
  return overrides.processedRequests
    .slice(-MAX_EXPORT_PROCESSED_HISTORY)
    .map(r => ({
      id: r.id,
      op: r.op,
      status: r.status,
      appliedAt: r.appliedAt,
      ...(r.detail ? { detail: r.detail } : {}),
    }));
}

function pruneOverrides(overrides, { nowMs = Date.now(), inboxActiveIds = null } = {}) {
  overrides.dismissed = overrides.dismissed.filter(entry => {
    const at = Date.parse(entry.dismissedAt);
    return !Number.isFinite(at) || nowMs - at <= DISMISSED_TTL_MS;
  });
  overrides.edits = overrides.edits.filter(entry => {
    const at = Date.parse(entry.updatedAt);
    return !Number.isFinite(at) || nowMs - at <= DISMISSED_TTL_MS;
  });
  if (overrides.processedRequests.length > MAX_LOCAL_PROCESSED_HISTORY) {
    overrides.processedRequests = overrides.processedRequests.slice(-MAX_LOCAL_PROCESSED_HISTORY);
  }
  // 중복 차단 ID 집합: 현재 요청함에 남아 있는 처리 ID 전체 ∪ 최근 500개 ID를 유지해 재실행 폭주를 막는다.
  const recentIds = overrides.processedRequestIds.slice(-MAX_PROCESSED_ID_RING);
  const keepSet = new Set(recentIds);
  if (inboxActiveIds) {
    for (const id of overrides.processedRequestIds) {
      if (inboxActiveIds.has(id)) keepSet.add(id);
    }
  }
  overrides.processedRequestIds = [...keepSet];
}

function toSnapshotItem(manualEntry, { registeredProjects = null, snapshot = null } = {}) {
  let projectPath = null;
  if (manualEntry.projectPathSource !== 'none') {
    const regList = sanitizeRegisteredProjects(registeredProjects);
    const existingKey = normalizePathKey(manualEntry.projectPath);
    if (regList.length > 0) {
      const regByPathKey = new Map(regList.map(p => [p.pathKey, p]));
      if (existingKey && regByPathKey.has(existingKey)) {
        projectPath = regByPathKey.get(existingKey).path;
      } else {
        projectPath = resolveManualProjectPath(manualEntry.project, { registeredProjects: regList, snapshot }).projectPath;
      }
    } else if (typeof manualEntry.projectPath === 'string' && LOCAL_DRIVE_PATH_RE.test(manualEntry.projectPath.trim())) {
      projectPath = manualEntry.projectPath.trim();
    }
  }
  return {
    id: manualEntry.id,
    project: manualEntry.project,
    action: manualEntry.action,
    reason: manualEntry.reason ?? null,
    status: normalizeStatus(manualEntry.status, 'next'),
    confidence: normalizeConfidence(manualEntry.confidence, null),
    evidence: manualEntry.evidence ?? 'Claude 요청함',
    ...(normalizeDueAt(manualEntry.dueAt) ? { dueAt: normalizeDueAt(manualEntry.dueAt) } : {}),
    projectPath,
    threadId: null,
    origin: 'manual',
  };
}

function applyEditPatch(item, currentSection, editEntry) {
  const patch = editEntry.patch || {};
  const nextSection = normalizeSection(patch.section, currentSection) ?? currentSection;
  const next = {
    ...item,
    project: patch.project ?? item.project,
    action: patch.action ?? item.action,
    status: patch.status ? normalizeStatus(patch.status, item.status ?? 'next') : (item.status ?? 'next'),
    confidence: patch.confidence !== undefined ? normalizeConfidence(patch.confidence, item.confidence ?? null) : (item.confidence ?? null),
    reason: patch.reason !== undefined ? patch.reason : (item.reason ?? null),
    evidence: patch.evidence !== undefined ? patch.evidence : (item.evidence ?? null),
  };
  return { item: next, section: nextSection, priority: patch.priority || null };
}

/**
 * AI 스냅샷(또는 현재 priorities.json)에 edits → dismissed → manual을 결정적 순서로 병합한다.
 * sessionLastUserAtMap: Map<threadId, ms> — 실제 사용자 메시지 타임스탬프(파일 mtime 제외).
 */
export function applyOverrides(snapshot, overrides, { sessionLastUserAtMap = null, nowMs = Date.now(), registeredProjects = null } = {}) {
  const norm = normalizeOverrides(overrides);
  const manualIds = new Set(norm.manual.map(m => m.id).filter(Boolean));
  const editsByKey = new Map();
  for (const e of norm.edits) {
    editsByKey.set(e.originalKey, e);
    editsByKey.set(e.currentKey, e);
    if (Array.isArray(e.aliasKeys)) {
      for (const ak of e.aliasKeys) if (typeof ak === 'string' && ak) editsByKey.set(ak, e);
    }
  }

  const dismissedByKey = new Map();
  for (const d of norm.dismissed) {
    dismissedByKey.set(d.key, d);
    if (Array.isArray(d.alsoKeys)) {
      for (const ak of d.alsoKeys) if (typeof ak === 'string' && ak) dismissedByKey.set(ak, d);
    }
  }

  const isHardDismissed = (section, item) => {
    const key = makeItemKey(section, item.project, item.action);
    const entry = dismissedByKey.get(key);
    if (!entry) return false;
    // 수동 추가 항목이거나 threadId가 없으면 복원/재추가 전까지 확정 숨김.
    if (entry.origin === 'manual' || !entry.threadId || !sessionLastUserAtMap) return true;
    const lastUserMs = sessionLastUserAtMap.get(entry.threadId);
    const dismissedMs = Date.parse(entry.dismissedAt);
    if (!Number.isFinite(lastUserMs) || !Number.isFinite(dismissedMs)) return true;
    // 숨김 시각 이후 5초 넘게 지난 새 사용자 메시지가 있으면 하드 차단은 풀고 LLM 프롬프트 판단에 맡긴다.
    return lastUserMs <= dismissedMs + RESURFACE_GRACE_MS;
  };

  // 1) edits 적용 (이미 병합돼 있던 manual 사본은 제외하고 아래에서 최신 norm.manual로 다시 합친다)
  const edited = { user: [], agent: [] };
  const processRawSection = (list, sec) => {
    for (const raw of list ?? []) {
      if (raw?.id && manualIds.has(raw.id)) continue;
      const origKey = makeItemKey(sec, raw.project, raw.action);
      const edit = editsByKey.get(origKey);
      if (edit) {
        const res = applyEditPatch(raw, sec, edit);
        if (res.priority === 'top') edited[res.section].unshift(res.item);
        else edited[res.section].push(res.item);
      } else {
        edited[sec].push({ ...raw });
      }
    }
  };
  processRawSection(snapshot.userActions, 'user');
  processRawSection(snapshot.codexActions, 'agent');

  // 2) dismissed 필터링
  const filtered = {
    user: edited.user.filter(item => !isHardDismissed('user', item)),
    agent: edited.agent.filter(item => !isHardDismissed('agent', item)),
  };

  // 3) manual 항목 우선 슬롯 배정 + 중복 제거 + 최대 10개 제한
  const mergeSection = (sec, aiItems) => {
    const result = [];
    const seen = new Set();
    const pushUnique = item => {
      if (result.length >= MAX_SECTION_ACTIONS) return;
      const k = makeItemKey(sec, item.project, item.action);
      if (seen.has(k)) return;
      seen.add(k);
      result.push(item);
    };

    const manualForSec = norm.manual.filter(m => (m.section === 'agent' ? 'agent' : 'user') === sec);
    const manualTop = manualForSec.filter(m => m.priority === 'top' || m.status === 'blocked' || m.status === 'decision');
    const manualTopSet = new Set(manualTop);
    const manualDue = manualForSec.filter(m => !manualTopSet.has(m) && isManualDueSoon(m, nowMs));
    const manualDueSet = new Set(manualDue);
    const manualRest = manualForSec.filter(m => !manualTopSet.has(m) && !manualDueSet.has(m));

    // 수동 항목 슬롯을 먼저 보장(최대 10개)하되, 마감 임박 수동 항목은 AI decision/blocked 바로 뒤·일반 next 앞에 배치한다.
    const manualBudget = Math.min(manualForSec.length, MAX_SECTION_ACTIONS);
    const aiBudget = MAX_SECTION_ACTIONS - manualBudget;
    const aiAlert = aiItems.filter(item => item.status === 'blocked' || item.status === 'decision');
    const aiOther = aiItems.filter(item => item.status !== 'blocked' && item.status !== 'decision');

    const aliasContext = { userActions: filtered.user, codexActions: filtered.agent };
    for (const m of manualTop) pushUnique(toSnapshotItem(m, { registeredProjects, snapshot: aliasContext }));
    let aiAdded = 0;
    for (const item of aiAlert) {
      if (aiAdded >= aiBudget) break;
      const before = result.length;
      pushUnique(item);
      if (result.length > before) aiAdded++;
    }
    for (const m of manualDue) pushUnique(toSnapshotItem(m, { registeredProjects, snapshot: aliasContext }));
    for (const item of aiOther) {
      if (aiAdded >= aiBudget) break;
      const before = result.length;
      pushUnique(item);
      if (result.length > before) aiAdded++;
    }
    for (const m of manualRest) pushUnique(toSnapshotItem(m, { registeredProjects, snapshot: aliasContext }));
    for (const item of aiItems) pushUnique(item);
    return result;
  };

  const merged = {
    schemaVersion: 1,
    reviewedAt: snapshot.reviewedAt ?? formatKoreaIsoNow(new Date(nowMs)),
    sourceSignature: snapshot.sourceSignature ?? null,
    summary: snapshot.summary ?? null,
    userActions: mergeSection('user', filtered.user),
    codexActions: mergeSection('agent', filtered.agent),
    limitations: Array.isArray(snapshot.limitations) ? snapshot.limitations.slice(0, 10) : [],
  };
  return validateTodoSnapshot(merged);
}

/**
 * 요청함 target과 일치하는 항목을 찾는다.
 * project 단독 매칭은 금지하고 ① 정규화 정확 일치, ② 같은 project 내 6자 이상 action 유일 부분 일치만 허용한다.
 */
function tokenizeMatchText(text, excludeSet = null) {
  const tokens = new Set();
  for (const part of normalizeMatchText(text).split(/[^\p{L}\p{N}]+/u)) {
    if (!part || [...part].length < 2) continue;
    if (/^\d+$/.test(part)) continue;
    if (excludeSet?.has(part)) continue;
    tokens.add(part);
  }
  return tokens;
}

function findMatchingTargets(snapshot, { section = null, project = null, action = null, allowFuzzy = false }) {
  const normProj = normalizeMatchText(project);
  const normAct = normalizeMatchText(action);
  if (!normAct) return { status: 'invalid', matches: [] };

  const sections = section ? [section] : ['user', 'agent'];
  const pool = [];
  for (const sec of sections) {
    const list = sec === 'agent' ? (snapshot?.codexActions ?? []) : (snapshot?.userActions ?? []);
    list.forEach((item, index) => pool.push({ section: sec, item, index }));
  }

  // 1) 정확 일치 (project가 주어졌으면 project도 일치해야 함)
  const exact = pool.filter(c => {
    const actOk = normalizeMatchText(c.item.action) === normAct;
    const projOk = !normProj || normalizeMatchText(c.item.project) === normProj;
    return actOk && projOk;
  });
  if (exact.length === 1) return { status: 'found', matchKind: 'exact', matches: exact };
  if (exact.length > 1) return { status: 'ambiguous', matches: exact };

  // 2) 차선: 같은 project 내에서 6자 이상 action 부분 일치(유일할 때만)
  if (normProj && [...normAct].length >= 6) {
    const partial = pool.filter(c => {
      if (normalizeMatchText(c.item.project) !== normProj) return false;
      const candidateAct = normalizeMatchText(c.item.action);
      return candidateAct.includes(normAct) || normAct.includes(candidateAct);
    });
    if (partial.length === 1) return { status: 'found', matchKind: 'partial', matches: partial };
    if (partial.length > 1) return { status: 'ambiguous', matches: partial };
  }

  // 3) complete 전용 퍼지 보조: 같은 project 내에서 숫자·프로젝트명 제외 핵심 토큰 겹침(>=3개, 커버리지 >=0.8 또는 >=0.75 & 후보 절반 이상)
  if (allowFuzzy && normProj) {
    const projTokens = tokenizeMatchText(project);
    const queryTokens = tokenizeMatchText(action, projTokens);
    if (queryTokens.size >= 3) {
      const fuzzy = [];
      for (const c of pool) {
        if (normalizeMatchText(c.item.project) !== normProj) continue;
        const candTokens = tokenizeMatchText(c.item.action, projTokens);
        if (candTokens.size === 0) continue;
        let matched = 0;
        for (const q of queryTokens) {
          if (candTokens.has(q)) matched++;
        }
        const queryCov = matched / queryTokens.size;
        const candCov = matched / candTokens.size;
        if (matched >= 3 && (queryCov >= 0.8 || (queryCov >= 0.75 && candCov >= 0.5))) {
          fuzzy.push(c);
        }
      }
      if (fuzzy.length === 1) return { status: 'found', matchKind: 'fuzzy', matches: fuzzy };
      if (fuzzy.length > 1) return { status: 'ambiguous', matches: fuzzy };
    }
  }

  return { status: 'not_found', matches: [] };
}

function recordDismissed(overrides, { section, item, nowIso, source, requestId = null, note = null }) {
  const sec = section === 'agent' ? 'agent' : 'user';
  const key = makeItemKey(sec, item.project, item.action);
  const manualIdx = overrides.manual.findIndex(m => makeItemKey(m.section, m.project, m.action) === key);
  const origin = manualIdx >= 0 ? 'manual' : 'ai';
  let savedManual = null;
  if (manualIdx >= 0) {
    savedManual = overrides.manual[manualIdx];
    overrides.manual.splice(manualIdx, 1);
  }
  // 동일 키에 걸린 기존 edit을 정리하면서 원제목(originalKey)·중간 키(aliasKeys)를 dismissed에 승계해 재등장을 막는다.
  const inheritedKeys = new Set();
  overrides.edits = overrides.edits.filter(e => {
    const matchesEdit = e.currentKey === key || e.originalKey === key || (Array.isArray(e.aliasKeys) && e.aliasKeys.includes(key));
    if (!matchesEdit) return true;
    if (e.originalKey && e.originalKey !== key) inheritedKeys.add(e.originalKey);
    if (e.currentKey && e.currentKey !== key) inheritedKeys.add(e.currentKey);
    if (Array.isArray(e.aliasKeys)) for (const ak of e.aliasKeys) if (ak && ak !== key) inheritedKeys.add(ak);
    return false;
  });

  overrides.dismissed = overrides.dismissed.filter(d => d.key !== key);
  overrides.dismissed.unshift({
    key,
    ...(inheritedKeys.size > 0 ? { alsoKeys: [...inheritedKeys] } : {}),
    section: sec,
    origin,
    project: item.project,
    action: item.action,
    threadId: item.threadId ?? null,
    projectPath: item.projectPath ?? null,
    dismissedAt: nowIso,
    source,
    requestId,
    note,
    snapshotItem: {
      id: item.id ?? null,
      project: item.project,
      action: item.action,
      reason: item.reason ?? null,
      status: normalizeStatus(item.status, 'next'),
      confidence: normalizeConfidence(item.confidence, null),
      evidence: item.evidence ?? null,
      projectPath: origin === 'manual' ? (savedManual?.projectPath ?? item.projectPath ?? null) : (item.projectPath ?? null),
      threadId: origin === 'manual' ? null : (item.threadId ?? null),
      origin,
    },
    ...(savedManual ? { manualRecord: savedManual } : {}),
  });
}

function ensureSkeletonSnapshot(existing, nowIso) {
  if (existing && typeof existing === 'object' && Array.isArray(existing.userActions)) return existing;
  return {
    schemaVersion: 1,
    reviewedAt: nowIso,
    sourceSignature: null,
    summary: null,
    userActions: [],
    codexActions: [],
    limitations: [],
  };
}

/**
 * 위젯에서 카드 1건을 즉시 완료 처리(숨김)한다.
 */
export async function dismissTodoItem({ dataDir, sourcePath, section, project, action, threadId = null, now = Date.now }) {
  const lockPath = path.join(dataDir, STATE_LOCK_FILE);
  return withFileLock(lockPath, async () => {
    const nowMs = now();
    const nowIso = formatKoreaIsoNow(new Date(nowMs));
    const overrides = await readOverrides(dataDir);
    const snapshot = await readJsonSafe(sourcePath);
    if (!snapshot || !Array.isArray(snapshot.userActions)) {
      return { status: 'no_source', reason: '할 일 파일을 읽을 수 없습니다.' };
    }
    const sec = normalizeSection(section, 'user');
    const list = sec === 'agent' ? (snapshot.codexActions ?? []) : snapshot.userActions;
    const key = makeItemKey(sec, project, action);
    const matched = list.find(item => makeItemKey(sec, item.project, item.action) === key) ?? {
      project: sanitizeSafeText(project, FIELD_LIMITS.project),
      action: sanitizeSafeText(action, FIELD_LIMITS.action),
      threadId: typeof threadId === 'string' && threadId.trim() ? threadId.trim() : null,
      status: 'next',
    };
    if (!matched.project || !matched.action) {
      return { status: 'invalid', reason: '완료 처리할 항목 정보가 비어 있습니다.' };
    }

    recordDismissed(overrides, { section: sec, item: matched, nowIso, source: 'widget' });
    overrides.updatedAt = nowIso;
    pruneOverrides(overrides, { nowMs });

    const registeredProjects = await readRegisteredProjectsCache(dataDir);
    const nextSnapshot = applyOverrides(snapshot, overrides, { nowMs, registeredProjects });
    await writeJsonAtomic(path.join(dataDir, OVERRIDES_FILE), overrides);
    await writeJsonAtomic(sourcePath, nextSnapshot);
    return { status: 'dismissed', key, remainingUser: nextSnapshot.userActions.length, remainingAgent: nextSnapshot.codexActions.length };
  });
}

/**
 * 숨긴 할 일 1건 또는 전체를 복원한다. 구역이 10개로 가득 찬 항목은 dismissed에서 빼지 않고 보존한다.
 */
export async function restoreTodoItems({ dataDir, sourcePath, key = null, all = false, now = Date.now }) {
  const lockPath = path.join(dataDir, STATE_LOCK_FILE);
  return withFileLock(lockPath, async () => {
    const nowMs = now();
    const nowIso = formatKoreaIsoNow(new Date(nowMs));
    const overrides = await readOverrides(dataDir);
    const snapshot = ensureSkeletonSnapshot(await readJsonSafe(sourcePath), nowIso);

    const targets = all
      ? [...overrides.dismissed]
      : overrides.dismissed.filter(d => d.key === key);
    if (!targets.length) {
      return { status: 'not_found', restoredCount: 0, skippedFullCount: 0 };
    }

    const userList = [...(snapshot.userActions ?? [])];
    const agentList = [...(snapshot.codexActions ?? [])];
    const restoredKeys = new Set();
    let skippedFullCount = 0;

    for (const entry of targets) {
      const sec = entry.section === 'agent' ? 'agent' : 'user';
      const targetList = sec === 'agent' ? agentList : userList;
      const alreadyExists = targetList.some(item => makeItemKey(sec, item.project, item.action) === entry.key);
      if (!alreadyExists && targetList.length >= MAX_SECTION_ACTIONS) {
        skippedFullCount++;
        continue;
      }
      if (!alreadyExists) {
        const restoredItem = entry.snapshotItem ? { ...entry.snapshotItem } : {
          id: `${sec}-restored-${createHash('sha1').update(entry.key).digest('hex').slice(0, 8)}`,
          project: entry.project,
          action: entry.action,
          reason: null,
          status: 'next',
          confidence: null,
          evidence: null,
          projectPath: entry.projectPath ?? null,
          threadId: entry.threadId ?? null,
        };
        if (entry.origin === 'manual') {
          const manualRec = entry.manualRecord ?? {
            id: restoredItem.id || `manual-${createHash('sha1').update(entry.key).digest('hex').slice(0, 8)}`,
            section: sec,
            project: entry.project,
            action: entry.action,
            reason: restoredItem.reason ?? null,
            status: normalizeStatus(restoredItem.status, 'next'),
            confidence: normalizeConfidence(restoredItem.confidence, null),
            evidence: restoredItem.evidence ?? 'Claude 요청함',
            createdAt: nowIso,
            updatedAt: nowIso,
            source: 'restore',
          };
          if (!overrides.manual.some(m => makeItemKey(m.section, m.project, m.action) === entry.key)) {
            overrides.manual.push(manualRec);
          }
          restoredItem.projectPath = manualRec.projectPath ?? restoredItem.projectPath ?? null;
          restoredItem.threadId = null;
          restoredItem.origin = 'manual';
        }
        targetList.unshift(restoredItem);
      }
      restoredKeys.add(entry.key);
    }

    if (restoredKeys.size === 0) {
      return {
        status: 'full',
        restoredCount: 0,
        skippedFullCount,
        reason: `구역이 최대 ${MAX_SECTION_ACTIONS}개로 가득 차 복원할 수 없습니다.`,
      };
    }

    overrides.dismissed = overrides.dismissed.filter(d => !restoredKeys.has(d.key));
    overrides.updatedAt = nowIso;
    pruneOverrides(overrides, { nowMs });

    const updated = validateTodoSnapshot({
      ...snapshot,
      userActions: userList.slice(0, MAX_SECTION_ACTIONS),
      codexActions: agentList.slice(0, MAX_SECTION_ACTIONS),
    });
    await writeJsonAtomic(path.join(dataDir, OVERRIDES_FILE), overrides);
    await writeJsonAtomic(sourcePath, updated);
    return {
      status: skippedFullCount > 0 ? 'partial' : 'restored',
      restoredCount: restoredKeys.size,
      skippedFullCount,
    };
  });
}

function parseRequestItem(rawItem, { requireProjectAndAction = true } = {}) {
  if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
    return { error: '요청 항목 형식이 올바르지 않습니다.' };
  }
  const project = sanitizeSafeText(rawItem.project, FIELD_LIMITS.project);
  const action = sanitizeSafeText(rawItem.action ?? rawItem.title, FIELD_LIMITS.action);
  if (requireProjectAndAction && (!project || !action)) {
    return { error: '프로젝트명과 할 일 내용이 모두 필요합니다.' };
  }
  if (rawItem.status !== undefined && rawItem.status !== null) {
    if (typeof rawItem.status !== 'string' || !VALID_STATUSES.has(rawItem.status.trim().toLowerCase())) {
      return { error: '허용되지 않은 상태 값입니다.' };
    }
  }
  if (rawItem.confidence !== undefined && rawItem.confidence !== null) {
    if (typeof rawItem.confidence !== 'string' || !VALID_CONFIDENCES.has(rawItem.confidence.trim().toLowerCase())) {
      return { error: '허용되지 않은 신뢰도 값입니다.' };
    }
  }
  return {
    value: {
      ...(project ? { project } : {}),
      ...(action ? { action } : {}),
      ...(rawItem.status !== undefined && rawItem.status !== null ? { status: normalizeStatus(rawItem.status) } : {}),
      ...(rawItem.confidence !== undefined && rawItem.confidence !== null ? { confidence: normalizeConfidence(rawItem.confidence) } : {}),
      ...(rawItem.reason !== undefined ? { reason: sanitizeSafeText(rawItem.reason, FIELD_LIMITS.reason) } : {}),
      ...(rawItem.evidence !== undefined ? { evidence: sanitizeSafeText(rawItem.evidence, FIELD_LIMITS.evidence) } : {}),
      ...(rawItem.dueAt !== undefined && rawItem.dueAt !== null && normalizeDueAt(rawItem.dueAt) ? { dueAt: normalizeDueAt(rawItem.dueAt) } : {}),
      ...(rawItem.priority === 'top' ? { priority: 'top' } : {}),
    },
  };
}

/**
 * Google Drive 동기화 폴더의 `ADE Blue 요청함.json`(및 Google Drive 중복 번호 `ADE Blue 요청함 (N).json`)을
 * 읽기 전용으로 읽어 미처리 요청만 1회 반영한다.
 * 파일별로 독립 파싱해 오래된 깨진 중복 파일 하나가 유효한 요청함 전체를 영구 차단하지 않게 한다.
 */
export async function ingestInbox({ cloudFolder, dataDir, sourcePath, registeredProjects = null, now = Date.now }) {
  if (!cloudFolder || !sourcePath) return { status: 'unconfigured', processed: 0 };

  let entries;
  try {
    entries = await readdir(cloudFolder, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'no_inbox', processed: 0 };
    if (WINDOWS_BUSY.has(error?.code)) return { status: 'transient', processed: 0, reason: '요청함 폴더 접근 대기 중' };
    return { status: 'error', processed: 0, reason: '요청함 폴더를 확인할 수 없습니다.' };
  }

  const nowMsInitial = now();
  const candidates = [];
  let hasTransient = false;
  let transientReason = null;
  let hasInvalid = false;
  let invalidReason = null;

  for (const entry of entries) {
    if (!isInboxFileName(entry.name)) continue;
    const filePath = path.join(cloudFolder, entry.name);
    let st;
    try {
      st = await lstat(filePath);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      if (WINDOWS_BUSY.has(error?.code)) {
        hasTransient = true;
        transientReason ??= '요청함 파일 접근 대기 중';
      } else {
        hasInvalid = true;
        invalidReason ??= '요청함 상태를 확인할 수 없습니다.';
      }
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      hasInvalid = true;
      invalidReason ??= '요청함이 일반 파일이 아닙니다.';
      continue;
    }
    candidates.push({ name: entry.name, filePath, st });
  }

  if (candidates.length === 0) {
    if (hasTransient) return { status: 'transient', processed: 0, reason: transientReason };
    if (hasInvalid) return { status: 'invalid_inbox', processed: 0, reason: invalidReason };
    return { status: 'no_inbox', processed: 0 };
  }

  candidates.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs || a.name.localeCompare(b.name));
  const boundedCandidates = candidates.slice(-INBOX_MAX_FILES);

  const validDocs = [];
  const skippedFiles = [];
  let hasEmptyValid = false;
  for (const { name, filePath, st } of boundedCandidates) {
    const isRecent = !Number.isFinite(st.mtimeMs) || (nowMsInitial - st.mtimeMs <= INBOX_TRANSIENT_WINDOW_MS);
    if (st.size === 0) {
      if (isRecent) {
        hasTransient = true;
        transientReason ??= `요청함 동기화 진행 중(빈 파일: ${name})`;
      } else {
        hasInvalid = true;
        const reason = `오래된 빈 요청함 파일 건너뜀: ${name}`;
        invalidReason ??= reason;
        skippedFiles.push({ name, reason });
      }
      continue;
    }
    if (st.size > INBOX_MAX_BYTES) {
      hasInvalid = true;
      const reason = `요청함 파일 크기가 상한을 초과했습니다: ${name}`;
      invalidReason ??= reason;
      skippedFiles.push({ name, reason });
      continue;
    }

    let rawText;
    try {
      rawText = await readFile(filePath, 'utf8');
    } catch (error) {
      if (WINDOWS_BUSY.has(error?.code) && isRecent) {
        hasTransient = true;
        transientReason ??= `요청함 파일 읽기 대기 중: ${name}`;
      } else {
        hasInvalid = true;
        const reason = `요청함 파일을 읽을 수 없습니다: ${name}`;
        invalidReason ??= reason;
        skippedFiles.push({ name, reason });
      }
      continue;
    }

    let doc;
    try {
      doc = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    } catch {
      if (isRecent) {
        hasTransient = true;
        transientReason ??= `요청함 JSON 구문 확인 대기 중: ${name}`;
      } else {
        hasInvalid = true;
        const reason = `손상된 요청함 파일 건너뜀: ${name}`;
        invalidReason ??= reason;
        skippedFiles.push({ name, reason });
      }
      continue;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schemaVersion !== 1 || !Array.isArray(doc.requests)) {
      hasInvalid = true;
      const reason = `요청함 스키마 형식이 올바르지 않습니다: ${name}`;
      invalidReason ??= reason;
      skippedFiles.push({ name, reason });
      continue;
    }
    if (doc.requests.length === 0) {
      hasEmptyValid = true;
      continue;
    }
    validDocs.push({ name, doc });
  }

  if (validDocs.length === 0) {
    if (hasTransient) return { status: 'transient', processed: 0, reason: transientReason };
    if (hasEmptyValid) return { status: 'empty', processed: 0 };
    if (hasInvalid) return { status: 'invalid_inbox', processed: 0, reason: invalidReason };
    return { status: 'no_inbox', processed: 0 };
  }

  const lockPath = path.join(dataDir, STATE_LOCK_FILE);
  return withFileLock(lockPath, async () => {
    const nowMs = now();
    const nowIso = formatKoreaIsoNow(new Date(nowMs));
    const overrides = await readOverrides(dataDir);
    const processedSet = new Set(overrides.processedRequestIds);
    const inboxActiveIds = new Set();
    const pending = [];
    for (const { doc } of validDocs) {
      for (const req of doc.requests) {
        const id = sanitizeSafeText(req?.id, FIELD_LIMITS.id);
        if (!id) continue;
        inboxActiveIds.add(id);
        if (processedSet.has(id)) continue;
        processedSet.add(id);
        pending.push({ raw: req, id });
      }
    }
    if (pending.length === 0) {
      if (hasTransient) return { status: 'transient', processed: 0, reason: transientReason };
      return { status: 'unchanged', processed: 0 };
    }

    const resolvedRegProjects = registeredProjects !== null
      ? sanitizeRegisteredProjects(registeredProjects)
      : await readRegisteredProjectsCache(dataDir);
    let snapshot = ensureSkeletonSnapshot(await readJsonSafe(sourcePath), nowIso);
    let snapshotDirty = false;
    const results = [];

    for (const { raw, id } of pending) {
      const rawOpText = typeof (raw.op ?? raw.actionType ?? raw.type) === 'string'
        ? String(raw.op ?? raw.actionType ?? raw.type).trim().toLowerCase()
        : '';
      const op = normalizeOp(rawOpText);
      const section = normalizeSection(raw.section, null);
      const note = sanitizeSafeText(raw.note, FIELD_LIMITS.note);
      let outcome;

      if (!op) {
        outcome = { id, op: 'unknown', status: 'invalid', appliedAt: nowIso, detail: '지원하지 않는 요청 종류입니다.' };
      } else if (op === 'complete') {
        const targetProj = sanitizeSafeText(raw.target?.project ?? raw.project, FIELD_LIMITS.project);
        const targetAct = sanitizeSafeText(raw.target?.action ?? raw.target?.title ?? raw.action ?? raw.title, FIELD_LIMITS.action);
        const found = findMatchingTargets(snapshot, { section, project: targetProj, action: targetAct, allowFuzzy: true });
        if (found.status === 'found') {
          const hit = found.matches[0];
          recordDismissed(overrides, { section: hit.section, item: hit.item, nowIso, source: 'inbox', requestId: id, note });
          snapshot = applyOverrides(snapshot, overrides, { nowMs, registeredProjects: resolvedRegProjects });
          snapshotDirty = true;
          const verb = ['drop', 'cancel', 'delete'].includes(rawOpText) ? '목록에서 제외했습니다' : '완료 처리했습니다';
          const matchedNote = found.matchKind && found.matchKind !== 'exact'
            ? ` (${found.matchKind === 'fuzzy' ? '토큰 일치' : '부분 일치'}: ${sanitizeSafeText(hit.item.action, 60)})`
            : '';
          outcome = { id, op, status: 'applied', appliedAt: nowIso, detail: `할 일을 ${verb}.${matchedNote}` };
        } else if (found.status === 'ambiguous') {
          outcome = { id, op, status: 'ambiguous', appliedAt: nowIso, detail: '일치하는 할 일이 여러 건 있어 대상을 특정하지 못했습니다.' };
        } else if (found.status === 'invalid') {
          outcome = { id, op, status: 'invalid', appliedAt: nowIso, detail: '완료할 대상 할 일 제목이 비어 있습니다.' };
        } else {
          outcome = { id, op, status: 'not_found', appliedAt: nowIso, detail: '현재 목록에서 일치하는 할 일을 찾지 못했습니다.' };
        }
      } else if (op === 'add') {
        const parsed = parseRequestItem(raw.item ?? raw, { requireProjectAndAction: true });
        if (parsed.error) {
          outcome = { id, op, status: 'invalid', appliedAt: nowIso, detail: parsed.error };
        } else {
          const sec = section ?? 'user';
          const item = parsed.value;
          const key = makeItemKey(sec, item.project, item.action);
          const currentManual = overrides.manual.filter(m => (m.section === 'agent' ? 'agent' : 'user') === sec);
          const alreadyManual = overrides.manual.some(m => makeItemKey(m.section, m.project, m.action) === key);
          const alreadyInSnapshot = (sec === 'agent' ? snapshot.codexActions : snapshot.userActions)
            .some(x => makeItemKey(sec, x.project, x.action) === key);
          if (alreadyManual || alreadyInSnapshot) {
            outcome = { id, op, status: 'applied', appliedAt: nowIso, detail: '동일한 할 일이 이미 목록에 있습니다.' };
          } else if (currentManual.length >= MAX_SECTION_ACTIONS) {
            outcome = { id, op, status: 'invalid', appliedAt: nowIso, detail: `수동 할 일은 구역당 최대 ${MAX_SECTION_ACTIONS}개까지 추가할 수 있습니다.` };
          } else {
            // 이전에 숨겼던 항목을 명시적으로 다시 추가하면 숨김 해제
            overrides.dismissed = overrides.dismissed.filter(d => d.key !== key);
            const matchedProject = resolveManualProjectPath(item.project, { registeredProjects: resolvedRegProjects, snapshot });
            overrides.manual.push({
              id: `manual-${createHash('sha1').update(`${id}:${key}`).digest('hex').slice(0, 10)}`,
              section: sec,
              project: item.project,
              action: item.action,
              reason: item.reason ?? note ?? null,
              status: item.status ?? 'next',
              confidence: item.confidence ?? 'high',
              evidence: item.evidence ?? 'Claude 요청함',
              priority: item.priority ?? null,
              ...(item.dueAt ? { dueAt: item.dueAt } : {}),
              projectPath: matchedProject.projectPath,
              ...(matchedProject.projectPath ? { projectPathSource: matchedProject.source } : {}),
              createdAt: nowIso,
              updatedAt: nowIso,
              source: 'inbox',
              requestId: id,
            });
            snapshot = applyOverrides(snapshot, overrides, { nowMs, registeredProjects: resolvedRegProjects });
            snapshotDirty = true;
            outcome = { id, op, status: 'applied', appliedAt: nowIso, detail: '새 할 일을 추가했습니다.' };
          }
        }
      } else if (op === 'update') {
        const targetProj = sanitizeSafeText(raw.target?.project, FIELD_LIMITS.project);
        const targetAct = sanitizeSafeText(raw.target?.action ?? raw.target?.title, FIELD_LIMITS.action);
        const patchSource = raw.patch ?? raw.item;
        const parsed = parseRequestItem(patchSource, { requireProjectAndAction: false });
        if (parsed.error) {
          outcome = { id, op, status: 'invalid', appliedAt: nowIso, detail: parsed.error };
        } else {
          const nextSection = normalizeSection(patchSource?.section, null);
          const patch = { ...parsed.value, ...(nextSection ? { section: nextSection } : {}) };
          if (Object.keys(patch).length === 0) {
            outcome = { id, op, status: 'invalid', appliedAt: nowIso, detail: '수정할 필드가 비어 있습니다.' };
          } else {
            const found = findMatchingTargets(snapshot, { section, project: targetProj, action: targetAct, allowFuzzy: false });
            if (found.status === 'found') {
              const hit = found.matches[0];
              const hitKey = makeItemKey(hit.section, hit.item.project, hit.item.action);
              const manualIdx = overrides.manual.findIndex(m => (hit.item.id && m.id === hit.item.id) || makeItemKey(m.section, m.project, m.action) === hitKey);
              if (manualIdx >= 0) {
                const cur = overrides.manual[manualIdx];
                const nextProject = patch.project ?? cur.project;
                let nextProjectPath = cur.projectPath ?? null;
                let nextProjectPathSource = cur.projectPathSource ?? null;
                if (patch.project && normalizeProjectLookupKey(patch.project) !== normalizeProjectLookupKey(cur.project) && cur.projectPathSource !== 'none') {
                  const rematched = resolveManualProjectPath(nextProject, { registeredProjects: resolvedRegProjects, snapshot });
                  nextProjectPath = rematched.projectPath;
                  nextProjectPathSource = rematched.projectPath ? rematched.source : null;
                }
                overrides.manual[manualIdx] = {
                  ...cur,
                  section: patch.section ?? cur.section,
                  project: nextProject,
                  action: patch.action ?? cur.action,
                  status: patch.status ?? cur.status,
                  confidence: patch.confidence !== undefined ? patch.confidence : (cur.confidence ?? 'high'),
                  reason: patch.reason !== undefined ? patch.reason : cur.reason,
                  evidence: patch.evidence !== undefined ? patch.evidence : cur.evidence,
                  priority: patch.priority ?? cur.priority ?? null,
                  ...(patch.dueAt !== undefined ? { dueAt: patch.dueAt } : (cur.dueAt ? { dueAt: cur.dueAt } : {})),
                  projectPath: nextProjectPath,
                  ...(nextProjectPathSource ? { projectPathSource: nextProjectPathSource } : {}),
                  updatedAt: nowIso,
                  requestId: id,
                };
                if (!nextProjectPathSource) delete overrides.manual[manualIdx].projectPathSource;
              } else {
                const existingEdit = overrides.edits.find(e => e.currentKey === hitKey || e.originalKey === hitKey || (Array.isArray(e.aliasKeys) && e.aliasKeys.includes(hitKey)));
                const newSec = patch.section ?? hit.section;
                const newProj = patch.project ?? hit.item.project;
                const newAct = patch.action ?? hit.item.action;
                const newKey = makeItemKey(newSec, newProj, newAct);
                if (existingEdit) {
                  const aliases = new Set(Array.isArray(existingEdit.aliasKeys) ? existingEdit.aliasKeys : []);
                  aliases.add(existingEdit.currentKey);
                  aliases.add(hitKey);
                  aliases.delete(existingEdit.originalKey);
                  aliases.delete(newKey);
                  existingEdit.aliasKeys = [...aliases];
                  existingEdit.currentKey = newKey;
                  existingEdit.patch = { ...existingEdit.patch, ...patch };
                  existingEdit.updatedAt = nowIso;
                  existingEdit.requestId = id;
                } else {
                  overrides.edits.push({
                    section: hit.section,
                    originalKey: hitKey,
                    currentKey: newKey,
                    aliasKeys: [],
                    patch,
                    updatedAt: nowIso,
                    requestId: id,
                  });
                }
              }
              snapshot = applyOverrides(snapshot, overrides, { nowMs, registeredProjects: resolvedRegProjects });
              snapshotDirty = true;
              outcome = { id, op, status: 'applied', appliedAt: nowIso, detail: '할 일을 수정했습니다.' };
            } else if (found.status === 'ambiguous') {
              outcome = { id, op, status: 'ambiguous', appliedAt: nowIso, detail: '일치하는 할 일이 여러 건 있어 대상을 특정하지 못했습니다.' };
            } else if (found.status === 'invalid') {
              outcome = { id, op, status: 'invalid', appliedAt: nowIso, detail: '수정할 대상 할 일 제목이 비어 있습니다.' };
            } else {
              outcome = { id, op, status: 'not_found', appliedAt: nowIso, detail: '현재 목록에서 일치하는 할 일을 찾지 못했습니다.' };
            }
          }
        }
      }

      processedSet.add(id);
      overrides.processedRequestIds.push(id);
      overrides.processedRequests.push(outcome);
      results.push(outcome);
    }

    overrides.updatedAt = nowIso;
    pruneOverrides(overrides, { nowMs, inboxActiveIds });
    await writeJsonAtomic(path.join(dataDir, OVERRIDES_FILE), overrides);
    if (snapshotDirty) {
      await writeJsonAtomic(sourcePath, snapshot);
    }
    return {
      status: 'processed',
      processed: results.length,
      snapshotUpdated: snapshotDirty,
      results,
      ...(hasTransient ? { hasTransient: true, transientReason } : {}),
      ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
    };
  });
}

/**
 * 로컬 상태 락 밖에서 클라우드 내보내기(publishTodo)를 직렬 실행한다.
 */
export async function runPublishSerialized({ dataDir, sourcePath, cloudFolder, settingsPath, force = false }) {
  const { publishTodo } = await import('../todo-connector/publish-todo.mjs');
  const lockPath = path.join(dataDir, PUBLISH_LOCK_FILE);
  return withFileLock(lockPath, async () => {
    const processedRequests = await readExportedProcessedRequests(dataDir);
    return publishTodo({ sourcePath, dataDir, cloudFolder, settingsPath, force, processedRequests });
  }, { timeoutMs: 25_000 });
}

async function runCli() {
  const cmd = process.argv[2];
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      'data-dir': { type: 'string' },
      'todo-path': { type: 'string' },
      'cloud-folder': { type: 'string' },
      'settings-dir': { type: 'string' },
      section: { type: 'string' },
      project: { type: 'string' },
      action: { type: 'string' },
      'thread-id': { type: 'string' },
      key: { type: 'string' },
      all: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      'no-publish': { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (values['settings-dir']) process.env.ADE_SETTINGS_DIR = values['settings-dir'];
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const { loadRefreshSettings } = await import('./refresh-todo.mjs');
  const { connectorSettingsPath } = await import('../todo-connector/publish-todo.mjs');
  const cfg = await loadRefreshSettings(repoRoot);
  const dataDir = values['data-dir'] ? path.resolve(values['data-dir']) : cfg.dataDir;
  const sourcePath = values['todo-path'] ? path.resolve(values['todo-path']) : cfg.outputPath;
  const noPublish = Boolean(values['no-publish']);
  const cloudFolder = noPublish
    ? null
    : (values['cloud-folder'] !== undefined
        ? (values['cloud-folder'] ? path.resolve(values['cloud-folder']) : null)
        : cfg.cloudFolder);
  const settingsPath = connectorSettingsPath(repoRoot);
  const canPublish = !noPublish && Boolean(cloudFolder || existsSync(settingsPath));

  let result;
  if (cmd === 'dismiss') {
    result = await dismissTodoItem({
      dataDir,
      sourcePath,
      section: values.section,
      project: values.project,
      action: values.action,
      threadId: values['thread-id'] || null,
    });
    if (result.status === 'dismissed' && canPublish) {
      result.cloudExport = await runPublishSerialized({ dataDir, sourcePath, cloudFolder, settingsPath }).catch(e => ({ status: 'error', reason: e?.message || String(e) }));
    }
  } else if (cmd === 'restore') {
    result = await restoreTodoItems({ dataDir, sourcePath, key: values.key || null, all: Boolean(values.all) });
    if (['restored', 'partial'].includes(result.status) && canPublish) {
      result.cloudExport = await runPublishSerialized({ dataDir, sourcePath, cloudFolder, settingsPath }).catch(e => ({ status: 'error', reason: e?.message || String(e) }));
    }
  } else if (cmd === 'sync') {
    const inbox = noPublish ? { status: 'isolated', processed: 0 } : await ingestInbox({ cloudFolder, dataDir, sourcePath });
    const cloudExport = canPublish
      ? await runPublishSerialized({ dataDir, sourcePath, cloudFolder, settingsPath, force: Boolean(values.force) }).catch(e => ({ status: 'error', reason: e?.message || String(e) }))
      : { folder: { status: 'unconfigured' }, worker: { status: 'unconfigured' } };
    result = { status: 'ok', inbox, cloudExport };
  } else if (cmd === 'list-dismissed') {
    const overrides = await readOverrides(dataDir);
    result = { dismissed: overrides.dismissed.slice(0, 20) };
  } else {
    throw new Error(`알 수 없는 명령입니다: ${cmd || '(없음)'}`);
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch(error => {
    process.stderr.write(`할 일 상태 처리 실패: ${error?.message || error}\n`);
    process.exitCode = 1;
  });
}
