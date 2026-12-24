// 할 일 JSON 추출·정규화·검증. 위젯(src/Program.cs의 Parse)과 review-schema.json의 계약을 그대로 따른다.
import path from 'node:path';

export const MAX_SECTION_ACTIONS = 10;
export const VALID_STATUSES = new Set(['blocked', 'decision', 'next', 'uncertain']);
export const VALID_CONFIDENCES = new Set(['high', 'medium', 'low']);
const VALID_ORIGINS = new Set(['ai', 'manual']);

const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const LOCAL_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const SESSION_ID_PREFIX_RE = /^[a-f0-9][a-f0-9-]{7,63}$/i;
const UUID_PREFIX8_RE = /^[a-f0-9]{8}-/i;
const UUID_VERSION_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-([a-f0-9])[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const EVIDENCE_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const EVIDENCE_TOKEN_RE = /\b([a-f0-9]{8,64}(?:-[a-f0-9]{4,}){0,4})\b/gi;
const EVIDENCE_PAREN_TOKEN_RE = /\(([a-f0-9]{8,64}(?:-[a-f0-9]{4,}){0,4})\)/gi;

const LIMITS = {
  project: 80,
  action: 180,
  reason: 260,
  evidence: 260,
  summary: 400,
  limitation: 240,
  id: 80,
  threadId: 120,
};

export function formatKoreaIsoNow(date = new Date()) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function normalizePathKey(p) {
  if (typeof p !== 'string' || !LOCAL_DRIVE_PATH_RE.test(p.trim())) return null;
  try {
    const resolved = path.win32.resolve(p.trim());
    return (resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved).toLowerCase();
  } catch {
    return null;
  }
}

function cleanText(value, limit) {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const chars = [...normalized];
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : normalized;
}

/** 모델 자유 응답(코드 펜스나 앞뒤 설명 포함)에서 최상위 JSON 객체를 뽑는다. */
export function extractJsonObject(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) throw new Error('모델 응답이 비어 있습니다.');
  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {}
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const fenced = JSON.parse(fence[1].trim());
      if (fenced && typeof fenced === 'object' && !Array.isArray(fenced)) return fenced;
    } catch {}
  }
  const start = text.indexOf('{');
  if (start < 0) throw new Error('응답에서 JSON 객체를 찾지 못했습니다.');
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const parsed = JSON.parse(text.slice(start, i + 1));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        break;
      }
    }
  }
  throw new Error('응답의 JSON 객체가 완결되지 않았습니다.');
}

function buildAllowedMap(allowedProjectPaths = []) {
  const allowedMap = new Map();
  for (const candidate of allowedProjectPaths) {
    const key = normalizePathKey(candidate);
    if (key && !allowedMap.has(key)) {
      const cleaned = path.win32.resolve(candidate.trim());
      allowedMap.set(key, cleaned.length > 3 ? cleaned.replace(/[\\/]+$/, '') : cleaned);
    }
  }
  return allowedMap;
}

function damerauLevenshtein(a, b, maxDist = 3) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  let prev2 = new Array(n + 1);
  let prev1 = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev1[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let val = Math.min(prev1[j] + 1, curr[j - 1] + 1, prev1[j - 1] + cost);
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        val = Math.min(val, prev2[j - 2] + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[n];
}

function isNonV7Uuid(value) {
  if (typeof value !== 'string') return false;
  const match = value.trim().match(UUID_VERSION_RE);
  return Boolean(match && match[1].toLowerCase() !== '7');
}

function buildPiLinkContext({ allowedProjectPaths = [], sessions = [], tasks = [], piSessionIndex = null, piNativeAliases = null, nonPiSessionIds = null } = {}) {
  const allowedMap = buildAllowedMap(allowedProjectPaths);
  const rawPi = Array.isArray(piSessionIndex) && piSessionIndex.length > 0
    ? piSessionIndex
    : (Array.isArray(sessions) ? sessions.filter(s => s?.source === 'Pi') : []);
  const byId = new Map();
  for (const s of rawPi) {
    const id = typeof s?.id === 'string' ? s.id.trim() : '';
    if (!id) continue;
    const key = id.toLowerCase();
    const updatedAt = typeof s.updatedAt === 'string' ? s.updatedAt : '';
    const prev = byId.get(key);
    if (!prev || updatedAt > prev.updatedAt) {
      byId.set(key, {
        id,
        idLower: key,
        projectPath: typeof s.projectPath === 'string' && s.projectPath.trim() ? s.projectPath.trim() : null,
        projectKey: normalizePathKey(s.projectPath),
        updatedAt,
      });
    }
  }
  const piList = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.idLower.localeCompare(b.idLower));

  const aliasMap = new Map();
  if (piNativeAliases && typeof piNativeAliases === 'object') {
    for (const [aliasKey, entries] of Object.entries(piNativeAliases)) {
      const list = (Array.isArray(entries) ? entries : [entries])
        .map(entry => {
          const piId = typeof entry?.piSessionId === 'string' ? entry.piSessionId.trim() : '';
          if (!piId) return null;
          const resolved = byId.get(piId.toLowerCase());
          return resolved || {
            id: piId,
            idLower: piId.toLowerCase(),
            projectPath: typeof entry.projectPath === 'string' ? entry.projectPath.trim() : null,
            projectKey: normalizePathKey(entry.projectPath),
            updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : '',
          };
        })
        .filter(Boolean)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.idLower.localeCompare(b.idLower));
      if (list.length) aliasMap.set(aliasKey.toLowerCase(), list);
    }
  }

  const nonPiSet = new Set();
  for (const id of nonPiSessionIds ?? []) {
    if (typeof id === 'string' && id.trim()) nonPiSet.add(id.trim().toLowerCase());
  }
  for (const s of sessions ?? []) {
    if (s && s.source && s.source !== 'Pi' && typeof s.id === 'string' && s.id.trim()) {
      nonPiSet.add(s.id.trim().toLowerCase());
    }
  }

  const taskIdSet = new Set();
  for (const t of tasks ?? []) {
    const id = typeof t?.id === 'string' ? t.id.trim().toLowerCase() : '';
    if (!id) continue;
    taskIdSet.add(id);
    if (id.startsWith('task:')) taskIdSet.add(id.slice(5));
  }

  return { allowedMap, piList, byId, aliasMap, nonPiSet, taskIdSet };
}

function resolvePiCandidate(token, { projectKey, dateHint }, ctx) {
  if (typeof token !== 'string') return null;
  const clean = token.trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();

  const exact = ctx.byId.get(lower);
  if (exact) return exact;

  const aliases = ctx.aliasMap.get(lower);
  if (aliases?.length) {
    if (projectKey) {
      const sameProj = aliases.filter(a => a.projectKey === projectKey);
      if (sameProj.length) return sameProj[0];
    }
    const uniqueIds = new Set(aliases.map(a => a.idLower));
    if (uniqueIds.size === 1) return aliases[0];
  }

  const narrowMatches = list => {
    let matches = list;
    if (matches.length > 1 && projectKey) {
      const sameProj = matches.filter(p => p.projectKey === projectKey);
      if (sameProj.length) matches = sameProj;
    }
    if (matches.length > 1 && dateHint) {
      const sameDate = matches.filter(p => {
        if (p.updatedAt.startsWith(dateHint)) return true;
        const ms = Date.parse(p.updatedAt);
        return Number.isFinite(ms) && formatKoreaIsoNow(new Date(ms)).startsWith(dateHint);
      });
      if (sameDate.length) matches = sameDate;
    }
    return matches;
  };

  if (SESSION_ID_PREFIX_RE.test(clean)) {
    const prefixMatches = narrowMatches(ctx.piList.filter(p => p.idLower.startsWith(lower)));
    if (prefixMatches.length === 1) return prefixMatches[0];
    if (prefixMatches.length > 1) return null;
  }

  // LLM이 UUID 일부를 전치·누락·삽입(예: 7499↔4799, 35·37자)한 경우: 앞 8자(UUIDv7 65초 창) + Damerau-Levenshtein <= 3 유일 일치로 복구한다.
  if (clean.length >= 16 && UUID_PREFIX8_RE.test(clean) && !ctx.nonPiSet.has(lower) && !ctx.taskIdSet.has(lower)) {
    const prefix8 = lower.slice(0, 8);
    const nearPool = narrowMatches(ctx.piList.filter(p => p.idLower.startsWith(prefix8)));
    const scored = nearPool
      .map(p => ({ item: p, dist: damerauLevenshtein(lower, p.idLower, 3) }))
      .filter(x => x.dist <= 3)
      .sort((a, b) => a.dist - b.dist);
    if (scored.length === 1 || (scored.length > 1 && scored[0].dist < scored[1].dist)) {
      return scored[0].item;
    }
  }

  return null;
}

function isKnownNonPiId(threadId, ctx) {
  if (!threadId) return false;
  const lower = threadId.toLowerCase();
  if (ctx.nonPiSet.has(lower) || ctx.aliasMap.has(lower)) return true;
  if (SESSION_ID_PREFIX_RE.test(threadId)) {
    for (const id of ctx.nonPiSet) {
      if (id.startsWith(lower)) return true;
    }
  }
  return false;
}

function pickBestPi(candidates, projectKey) {
  if (!candidates.length) return null;
  if (projectKey) {
    const sameProj = candidates.filter(c => c.projectKey === projectKey);
    if (sameProj.length) {
      return [...sameProj].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.idLower.localeCompare(b.idLower))[0];
    }
  }
  return [...candidates].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.idLower.localeCompare(b.idLower))[0];
}

function extractEvidenceCandidates(evidence) {
  if (typeof evidence !== 'string' || !evidence.trim()) return { piHinted: [], generic: [] };
  const segments = evidence.split(/[·|;\n]+/).map(s => s.trim()).filter(Boolean);
  const piHinted = [];
  const generic = [];
  for (const seg of segments) {
    if (/^git\b/i.test(seg)) continue;
    const dateMatch = seg.match(EVIDENCE_DATE_RE);
    const dateHint = dateMatch ? dateMatch[1] : null;
    const isPiSeg = /\bpi\b/i.test(seg);
    if (isPiSeg) {
      for (const m of seg.matchAll(EVIDENCE_TOKEN_RE)) {
        piHinted.push({ token: m[1], dateHint });
      }
    } else {
      for (const m of seg.matchAll(EVIDENCE_PAREN_TOKEN_RE)) {
        generic.push({ token: m[1], dateHint });
      }
    }
  }
  return { piHinted, generic };
}

function alignProjectPathForPi(currentProjectPath, matchedPi, ctx) {
  if (!matchedPi?.projectKey || ctx.allowedMap.size === 0) return currentProjectPath;
  const allowed = ctx.allowedMap.get(matchedPi.projectKey);
  return allowed ?? currentProjectPath;
}

function resolvePreferredPiLink({ threadId, projectPath, evidence, sessionIds = null }, ctx) {
  if (ctx.piList.length === 0 && ctx.aliasMap.size === 0) {
    return { threadId, projectPath };
  }
  const projectKey = normalizePathKey(projectPath);

  // 1) threadId 자체가 Pi 세션(전체·8자 이상 접두사·내장 alias)이면 그 Pi 세션과 프로젝트 경로를 한 쌍으로 맞춘다.
  if (threadId) {
    const direct = resolvePiCandidate(threadId, { projectKey, dateHint: null }, ctx);
    if (direct) {
      return { threadId: direct.id, projectPath: alignProjectPathForPi(projectPath, direct, ctx) };
    }
  }

  // 2) 미지 UUIDv7·ADE 작업 ID는 보존하고, null·알려진 비-Pi ID·미지 비-v7 UUID(예: 14일 창 밖 Claude/AGY v4)만 sessionIds/evidence로 Pi 승격을 시도한다.
  const lowerThread = threadId ? threadId.toLowerCase() : '';
  const isUnknownExternalUuid = Boolean(threadId && isNonV7Uuid(threadId) && !ctx.taskIdSet.has(lowerThread));
  const canRemap = !threadId || isKnownNonPiId(threadId, ctx) || isUnknownExternalUuid;
  if (!canRemap) return { threadId, projectPath };

  // 3) 모델이 구조 필드 sessionIds를 줬으면 그중 Pi 세션을 우선 선택한다.
  if (Array.isArray(sessionIds) && sessionIds.length > 0) {
    const hits = [];
    for (const rawId of sessionIds) {
      if (typeof rawId !== 'string') continue;
      const hit = resolvePiCandidate(rawId, { projectKey, dateHint: null }, ctx);
      if (hit) hits.push(hit);
    }
    const picked = pickBestPi(hits, projectKey);
    if (picked) {
      return { threadId: picked.id, projectPath: alignProjectPathForPi(projectPath, picked, ctx) };
    }
  }

  // 4) 보조: evidence 안의 Pi 세그먼트(우선) → 일반 괄호 토큰에서 유일하게 식별되는 Pi 세션을 찾는다.
  const { piHinted, generic } = extractEvidenceCandidates(evidence);
  for (const group of [piHinted, generic]) {
    const hits = [];
    for (const { token, dateHint } of group) {
      const hit = resolvePiCandidate(token, { projectKey, dateHint }, ctx);
      if (hit) hits.push(hit);
    }
    const picked = pickBestPi(hits, projectKey);
    if (picked) {
      return { threadId: picked.id, projectPath: alignProjectPathForPi(projectPath, picked, ctx) };
    }
  }

  return { threadId, projectPath };
}

/**
 * 기존 할 일 스냅샷의 비-Pi threadId(또는 접두사)를 수집된 Pi 세션 색인 기준으로 무토큰 정규화한다.
 */
export function repairSnapshotPiLinks(snapshot, linkOptions = {}) {
  if (!snapshot || typeof snapshot !== 'object') return { snapshot, changed: false, repairedCount: 0 };
  const ctx = buildPiLinkContext(linkOptions);
  if (ctx.piList.length === 0 && ctx.aliasMap.size === 0) {
    return { snapshot, changed: false, repairedCount: 0 };
  }
  const skipItem = typeof linkOptions.skipItem === 'function' ? linkOptions.skipItem : null;
  let repairedCount = 0;
  const repairList = (list, section) => (Array.isArray(list) ? list : []).map(item => {
    if (!item || typeof item !== 'object') return item;
    if (skipItem && skipItem(section, item)) return item;
    const prevThread = item.threadId ?? null;
    const prevPath = item.projectPath ?? null;
    const next = resolvePreferredPiLink({
      threadId: prevThread,
      projectPath: prevPath,
      evidence: item.evidence ?? null,
    }, ctx);
    const pathChanged = normalizePathKey(next.projectPath) !== normalizePathKey(prevPath);
    if (next.threadId !== prevThread || pathChanged) {
      repairedCount++;
      return { ...item, threadId: next.threadId, projectPath: pathChanged ? next.projectPath : prevPath };
    }
    return item;
  });
  const userActions = repairList(snapshot.userActions, 'user');
  const codexActions = repairList(snapshot.codexActions, 'agent');
  if (repairedCount === 0) return { snapshot, changed: false, repairedCount: 0 };
  return {
    snapshot: { ...snapshot, userActions, codexActions },
    changed: true,
    repairedCount,
  };
}

/**
 * 모델이 만든 원시 결과를 위젯 계약과 보안 경계(UNC 경로 제거, 허용 경로 목록 대조, 길이 상한)에 맞춰 정리한다.
 */
export function sanitizeModelTodo(raw, {
  allowedProjectPaths = [],
  sourceSignature = null,
  reviewedAt = formatKoreaIsoNow(),
  sessions = [],
  tasks = [],
  piSessionIndex = null,
  piNativeAliases = null,
  nonPiSessionIds = null,
} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('할 일 결과의 최상위가 객체가 아닙니다.');
  }
  if (!Array.isArray(raw.userActions)) {
    throw new Error('userActions가 배열이 아닙니다.');
  }
  const linkCtx = buildPiLinkContext({ allowedProjectPaths, sessions, tasks, piSessionIndex, piNativeAliases, nonPiSessionIds });
  const allowedMap = linkCtx.allowedMap;
  const resolveAllowedPath = value => {
    const key = normalizePathKey(value);
    if (!key) return null;
    return allowedMap.get(key) ?? null;
  };
  const sanitizeList = (list, prefix) => {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const result = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const project = cleanText(item.project, LIMITS.project);
      const action = cleanText(item.action, LIMITS.action);
      if (!project || !action) continue;
      const dedupeKey = `${project.toLowerCase()}::${action.toLowerCase()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : null;
      const status = rawStatus && VALID_STATUSES.has(rawStatus) ? rawStatus : 'next';
      const rawConfidence = typeof item.confidence === 'string' ? item.confidence.trim().toLowerCase() : null;
      const confidence = rawConfidence && VALID_CONFIDENCES.has(rawConfidence) ? rawConfidence : null;
      const evidence = cleanText(item.evidence, LIMITS.evidence);
      const initialProjectPath = resolveAllowedPath(item.projectPath);
      const initialThreadId = cleanText(item.threadId, LIMITS.threadId);
      const rawSessionIds = Array.isArray(item.sessionIds)
        ? item.sessionIds.map(v => cleanText(v, LIMITS.threadId)).filter(Boolean)
        : null;
      const resolvedLink = resolvePreferredPiLink({
        threadId: initialThreadId,
        projectPath: initialProjectPath,
        evidence,
        sessionIds: rawSessionIds,
      }, linkCtx);
      const rawId = cleanText(item.id, LIMITS.id);
      const safeId = rawId && !rawId.toLowerCase().startsWith('manual-') ? rawId : `${prefix}-${result.length + 1}`;
      result.push({
        id: safeId,
        project,
        action,
        reason: cleanText(item.reason, LIMITS.reason),
        status,
        confidence,
        evidence,
        projectPath: resolvedLink.projectPath,
        threadId: resolvedLink.threadId,
        origin: 'ai',
      });
      if (result.length >= MAX_SECTION_ACTIONS) break;
    }
    return result;
  };

  const limitations = Array.isArray(raw.limitations)
    ? raw.limitations.map(x => cleanText(x, LIMITS.limitation)).filter(Boolean).slice(0, 10)
    : [];

  return {
    schemaVersion: 1,
    reviewedAt: typeof reviewedAt === 'string' && ISO_TIME_RE.test(reviewedAt) ? reviewedAt : formatKoreaIsoNow(),
    sourceSignature: cleanText(sourceSignature ?? raw.sourceSignature, 128),
    summary: cleanText(raw.summary, LIMITS.summary),
    userActions: sanitizeList(raw.userActions, 'user'),
    codexActions: sanitizeList(raw.codexActions, 'agent'),
    limitations,
  };
}

/** 위젯(Program.Parse)에 넘기기 직전 최종 스냅샷 계약을 엄격히 검증한다. */
export function validateTodoSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('스냅샷이 객체가 아닙니다.');
  }
  if (snapshot.schemaVersion !== 1) throw new Error('schemaVersion은 1이어야 합니다.');
  if (snapshot.reviewedAt !== null && snapshot.reviewedAt !== undefined) {
    if (typeof snapshot.reviewedAt !== 'string' || !ISO_TIME_RE.test(snapshot.reviewedAt) || Number.isNaN(Date.parse(snapshot.reviewedAt))) {
      throw new Error('reviewedAt 형식이 잘못되었습니다.');
    }
  }
  if (!Array.isArray(snapshot.userActions) || snapshot.userActions.length > MAX_SECTION_ACTIONS) {
    throw new Error(`userActions는 최대 ${MAX_SECTION_ACTIONS}개의 배열이어야 합니다.`);
  }
  const agent = snapshot.codexActions ?? [];
  if (!Array.isArray(agent) || agent.length > MAX_SECTION_ACTIONS) {
    throw new Error(`codexActions는 최대 ${MAX_SECTION_ACTIONS}개의 배열이어야 합니다.`);
  }
  const checkItem = (item, label) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`${label}: 객체가 아닙니다.`);
    if (typeof item.project !== 'string' || !item.project.trim()) throw new Error(`${label}: project가 비어 있습니다.`);
    if (typeof item.action !== 'string' || !item.action.trim()) throw new Error(`${label}: action이 비어 있습니다.`);
    for (const opt of ['reason', 'evidence']) {
      if (item[opt] !== null && item[opt] !== undefined && (typeof item[opt] !== 'string' || !item[opt].trim())) {
        throw new Error(`${label}: ${opt}가 빈 문자열입니다.`);
      }
    }
    if (item.projectPath !== null && item.projectPath !== undefined) {
      if (typeof item.projectPath !== 'string' || !LOCAL_DRIVE_PATH_RE.test(item.projectPath)) {
        throw new Error(`${label}: projectPath는 로컬 드라이브 절대경로여야 합니다.`);
      }
    }
    if (item.status !== null && item.status !== undefined && !VALID_STATUSES.has(item.status)) {
      throw new Error(`${label}: 허용되지 않은 status(${item.status})`);
    }
    if (item.confidence !== null && item.confidence !== undefined && !VALID_CONFIDENCES.has(item.confidence)) {
      throw new Error(`${label}: 허용되지 않은 confidence(${item.confidence})`);
    }
    if (item.origin !== null && item.origin !== undefined && !VALID_ORIGINS.has(item.origin)) {
      throw new Error(`${label}: 허용되지 않은 origin(${item.origin})`);
    }
  };
  snapshot.userActions.forEach((item, i) => checkItem(item, `userActions[${i}]`));
  agent.forEach((item, i) => checkItem(item, `codexActions[${i}]`));
  return snapshot;
}
