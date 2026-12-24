// Claude Code, Pi/ADE, AGY CLI, Antigravity App 세션을 읽어 중복을 제거하고 안정된 변경 지문(sourceSignature)과 요약을 만든다.
import { execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { redact } from '../ADE/src/prompt.mjs';
import { normalizePathKey } from './validate-todo.mjs';

const execFileAsync = promisify(execFile);
const CACHE_VERSION = 4;
const DEFAULT_MAX_AGE_DAYS = 14;
const MAX_MESSAGES_PER_ROLE = 3;
const MAX_MESSAGE_CHARS = 1200;
const HALF_MESSAGE_CHARS = Math.floor(MAX_MESSAGE_CHARS / 2);
const MAX_SESSIONS = 40;
const MAX_TASKS = 30;
const MAX_DIGEST_CHARS = 120_000;
const MAX_ROADMAP_CHARS = 3_000;
const MAX_GIT_PROJECTS = 25;
const GIT_CONCURRENCY = 4;
const GIT_TIMEOUT_MS = 2_000;
const SCHTASKS_TIMEOUT_MS = 2_500;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
// 헤드리스 검토·할 일 갱신·자동화 임시 격리 워크스페이스만 제외한다(일반 임시 폴더 세션은 유지).
const TEMP_ISOLATED_PREFIXES = ['ade-agy-', 'ade-todo-', 'ade-acp-', 'ade-v2-', 'ade-e2e-'];
const CLAUDE_WRAPPER_RE = /^\s*(?:<(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|task-notification|system-reminder)\b[\s\S]*?>[\s\S]*?<\/(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|task-notification|system-reminder)>\s*)+$/i;
const AUTOMATED_PREAMBLE_RE = /^(?:\/[a-z_-]+\s+)?(?:You are acting as the read-only Review Secretary|You are running as a delegated worker of the ADE director|너는\s+.{0,40}읽기 전용(?:\s+\S+){0,3}\s*검토)/i;

const MAX_EXTERNAL_PI_PROJECTS = 12;
const MAX_EXTERNAL_PI_PER_PROJECT = 2;

const EXTRA_SECRET_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|ya29\.[A-Za-z0-9._-]{20,})\b/g;

export function sanitizeText(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  text = redact(text);
  text = text.replace(EXTRA_SECRET_RE, '[redacted]');
  if (text.length > MAX_MESSAGE_CHARS) {
    text = text.slice(0, HALF_MESSAGE_CHARS).trimEnd() + ' … ' + text.slice(-HALF_MESSAGE_CHARS).trimStart();
  }
  return text;
}

function stripUserRequestWrapper(raw) {
  if (typeof raw !== 'string') return '';
  const matched = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const inner = matched ? matched[1] : raw;
  return inner
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/^<USER_REQUEST>\s*/i, '')
    .replace(/\s*<\/USER_REQUEST>\s*$/i, '')
    .replace(/\s*Current date:\s*\d{4}-\d{2}-\d{2}\s*$/i, '')
    .trim();
}

function cleanLocalPath(candidate) {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  let local = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try { local = fileURLToPath(trimmed); } catch { return null; }
  }
  if (!/^[A-Za-z]:[\\/]/.test(local)) return null;
  try {
    const resolved = path.win32.resolve(local);
    return resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved;
  } catch {
    return null;
  }
}

function isIsolatedTempWorkspace(localPath, tmpDir = os.tmpdir()) {
  if (!localPath) return false;
  const norm = normalizePathKey(localPath);
  const tmpNorm = normalizePathKey(tmpDir);
  if (!norm || !tmpNorm) return false;
  if (!norm.startsWith(tmpNorm + '\\')) return false;
  if (norm.includes('\\scratchpad\\agy-hook-test')) return true;
  const rel = norm.slice(tmpNorm.length + 1);
  const firstSeg = rel.split('\\')[0];
  return TEMP_ISOLATED_PREFIXES.some(prefix => firstSeg.startsWith(prefix));
}

function isAutomatedReviewSession(messages) {
  const firstUser = (messages ?? []).find(m => m.role === 'user')?.text || '';
  return AUTOMATED_PREAMBLE_RE.test(firstUser.trim());
}

function computeLastUserMessageAt(messages) {
  const stamps = (messages ?? [])
    .filter(m => m.role === 'user')
    .map(m => parseTimestampMs(m.at))
    .filter(Number.isFinite);
  return stamps.length ? new Date(Math.max(...stamps)).toISOString() : null;
}

function computeMessageUpdatedMs(messages, fallbackMs) {
  const stamps = (messages ?? []).map(m => parseTimestampMs(m.at)).filter(Number.isFinite);
  return stamps.length ? Math.max(...stamps) : fallbackMs;
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const direct = Date.parse(value);
  if (Number.isFinite(direct)) return direct;
  // AGY SQLite datetime: "2026-12-10 03:00:13.0279054+00:00"
  const isoLike = value.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  return Date.parse(isoLike);
}

async function readJsonSafe(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

const WINDOWS_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), 'utf8');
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

async function loadCache(cachePath) {
  if (!cachePath) return { version: CACHE_VERSION, files: {} };
  const parsed = await readJsonSafe(cachePath);
  if (parsed?.version === CACHE_VERSION && parsed.files && typeof parsed.files === 'object') return parsed;
  return { version: CACHE_VERSION, files: {} };
}

function openSqliteReadOnly(dbPath) {
  if (!existsSync(dbPath)) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { db.exec('PRAGMA busy_timeout = 3000;'); } catch {}
      return db;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  return null;
}

function pushBounded(list, entry, max = MAX_MESSAGES_PER_ROLE) {
  list.push(entry);
  if (list.length > max) list.shift();
}

async function cachedExtract(filePath, fileStat, cache, nextCache, extractor) {
  const key = filePath.toLowerCase();
  const hit = cache.files[key];
  if (hit && hit.mtimeMs === fileStat.mtimeMs && hit.size === fileStat.size) {
    nextCache.files[key] = hit;
    return hit.extracted;
  }
  const extracted = await extractor(filePath);
  nextCache.files[key] = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, extracted };
  return extracted;
}

async function extractPiSessionFile(filePath) {
  const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  let header = null;
  const byRole = { user: [], assistant: [] };
  const agySessionIds = [];
  const claudeSessionIds = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { break; } // 실행 중인 세션의 마지막 미완성 줄 허용
    if (!header) {
      if (row.type !== 'session' || !row.id) return null;
      header = { id: row.id, cwd: cleanLocalPath(row.cwd), timestamp: row.timestamp || null };
      continue;
    }
    if (row.type === 'custom' && row.customType === 'ade_agy_session' && typeof row.data?.sessionId === 'string' && row.data.sessionId) {
      agySessionIds.push(row.data.sessionId);
      continue;
    }
    if (row.type === 'custom' && row.customType === 'ade_claude_session' && typeof row.data?.sessionId === 'string' && row.data.sessionId) {
      claudeSessionIds.push(row.data.sessionId);
      continue;
    }
    const m = row.message;
    if (row.type !== 'message' || !['user', 'assistant'].includes(m?.role)) continue;
    const rawText = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
        : '';
    const text = sanitizeText(rawText);
    if (!text) continue;
    pushBounded(byRole[m.role], { at: row.timestamp || header.timestamp || '', role: m.role, text });
  }
  if (!header) return null;
  const messages = [...byRole.user, ...byRole.assistant].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    id: header.id,
    cwd: header.cwd,
    agySessionIds: [...new Set(agySessionIds)],
    claudeSessionIds: [...new Set(claudeSessionIds)],
    messages,
  };
}

async function extractClaudeSessionFile(filePath) {
  const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  let sessionId = path.basename(filePath, '.jsonl');
  let cwd = null;
  let lastTimestamp = null;
  const byRole = { user: [], assistant: [] };
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { break; }
    if (typeof row.sessionId === 'string' && row.sessionId) sessionId = row.sessionId;
    if (!cwd && typeof row.cwd === 'string') cwd = cleanLocalPath(row.cwd);
    if (typeof row.timestamp === 'string' && row.timestamp) lastTimestamp = row.timestamp;
    if (row.isMeta || row.isSidechain) continue;
    if (row.type !== 'user' && row.type !== 'assistant') continue;
    const role = row.message?.role ?? row.type;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = row.message?.content;
    const rawText = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
        : '';
    const cleaned = sanitizeText(rawText);
    if (!cleaned || cleaned === 'No response requested.') continue;
    if (role === 'user' && CLAUDE_WRAPPER_RE.test(rawText)) continue;
    pushBounded(byRole[role], { at: row.timestamp || lastTimestamp || '', role, text: cleaned });
  }
  const messages = [...byRole.user, ...byRole.assistant].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { id: sessionId, cwd, lastTimestamp, messages };
}

async function extractAntigravityTranscript(filePath) {
  const lines = createInterface({ input: createReadStream(filePath, { encoding: 'utf8' }), crlfDelay: Infinity });
  const byRole = { user: [], assistant: [] };
  let lastTimestamp = null;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { break; }
    if (typeof row.created_at === 'string' && row.created_at) lastTimestamp = row.created_at;
    if (row.type === 'USER_INPUT' && typeof row.content === 'string') {
      const cleaned = sanitizeText(stripUserRequestWrapper(row.content));
      if (!cleaned) continue;
      pushBounded(byRole.user, { at: row.created_at || '', role: 'user', text: cleaned });
    } else if (row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string') {
      const cleaned = sanitizeText(row.content);
      if (!cleaned) continue;
      pushBounded(byRole.assistant, { at: row.created_at || '', role: 'assistant', text: cleaned });
    }
  }
  const messages = [...byRole.user, ...byRole.assistant].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { lastTimestamp, messages };
}

async function collectPiAndAde({ runtimeDir, cutoffMs, cache, nextCache, limitations, sourceErrors }) {
  const sessions = [];
  const tasks = [];
  const projectPaths = new Set();
  const adeNativeSessionIds = new Set();
  const adeAgySessionIds = new Set();
  const piSessionIndex = [];
  const piNativeAliases = Object.create(null);

  if (!runtimeDir || !existsSync(runtimeDir)) {
    return { sessions, tasks, projectPaths, registeredProjects: [], adeNativeSessionIds, adeAgySessionIds, piSessionIndex, piNativeAliases };
  }

  const catalog = await readJsonSafe(path.join(runtimeDir, 'catalog.json'));
  const projects = new Map();
  for (const p of catalog?.projects ?? []) {
    const clean = cleanLocalPath(p?.path);
    if (p?.id && clean) {
      projects.set(p.id, { ...p, path: clean });
      projectPaths.add(clean);
    }
  }

  let workers = [];
  let rawTasks = [];
  let workSessions = [];
  let dbPiConversations = [];
  const adeDbPath = path.join(runtimeDir, 'ade.sqlite');
  if (existsSync(adeDbPath)) {
    let db;
    try {
      db = openSqliteReadOnly(adeDbPath);
      const bodies = table => db.prepare(`SELECT body_json FROM ${table}`).all().map(r => JSON.parse(r.body_json));
      for (const p of bodies('projects')) {
        const clean = cleanLocalPath(p?.path);
        if (p?.id && clean) {
          projects.set(p.id, { ...p, path: clean });
          projectPaths.add(clean);
        }
      }
      workers = bodies('workers');
      rawTasks = db.prepare('SELECT body_json FROM tasks ORDER BY seq').all().map(r => JSON.parse(r.body_json));
      workSessions = bodies('runs');
      try {
        dbPiConversations = db.prepare(
          "SELECT native_session_id, owner, project_id, cwd, title, transcript_path, updated_at FROM conversations WHERE store = 'pi'"
        ).all();
      } catch {
        // 구형/테스트 픽스처 SQLite에 conversations 테이블이 없을 수 있다.
        dbPiConversations = [];
      }
    } catch (error) {
      const msg = `ADE SQLite 읽기 실패: ${error.message}`;
      limitations.push(msg);
      sourceErrors.push(msg);
    } finally {
      db?.close();
    }
  }

  const workerById = new Map();
  for (const w of workers) {
    if (!w?.id) continue;
    workerById.set(w.id, w);
    // 연결 ID는 설치마다 다를 수 있고 nativeSessionId는 UUID이므로 공급자 이름과 무관하게 중복 제외 목록에 넣는다.
    const nativeId = w.nativeSessionId || w.native_session_id;
    if (typeof nativeId === 'string' && nativeId) {
      adeNativeSessionIds.add(nativeId);
      adeAgySessionIds.add(nativeId);
    }
  }

  const piIndexById = new Map();
  const upsertPiIndex = entry => {
    const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
    if (!id) return;
    const key = id.toLowerCase();
    const prev = piIndexById.get(key);
    if (!prev || String(entry.updatedAt || '') > String(prev.updatedAt || '')) {
      piIndexById.set(key, {
        id,
        projectPath: entry.projectPath || prev?.projectPath || null,
        title: entry.title || prev?.title || '',
        updatedAt: entry.updatedAt || prev?.updatedAt || '',
      });
    }
  };

  // Pi 메인 세션만 읽는다(위임 워커 대화록은 메인 도구 결과와 아래 tasks/runs로 이미 요약된다).
  const piRoot = path.join(runtimeDir, 'pi');
  if (existsSync(piRoot)) {
    const owners = (await readdir(piRoot, { withFileTypes: true })).filter(d => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
    for (const owner of owners) {
      const worker = workerById.get(owner.name);
      const project = projects.get(worker?.projectId);
      const sessionsDir = path.join(piRoot, owner.name, 'sessions');
      if (!existsSync(sessionsDir)) continue;
      const files = (await readdir(sessionsDir, { withFileTypes: true })).filter(f => f.isFile() && f.name.endsWith('.jsonl')).sort((a, b) => a.name.localeCompare(b.name));
      for (const f of files) {
        const fullPath = path.join(sessionsDir, f.name);
        let st;
        try { st = await stat(fullPath); } catch { continue; }
        if (st.mtimeMs < cutoffMs) continue;
        let extracted;
        try { extracted = await cachedExtract(fullPath, st, cache, nextCache, extractPiSessionFile); } catch { continue; }
        if (!extracted) continue;
        for (const agyId of extracted.agySessionIds ?? []) adeAgySessionIds.add(agyId);
        for (const claudeId of extracted.claudeSessionIds ?? []) adeNativeSessionIds.add(claudeId);
        if (!extracted.messages?.length) continue;
        const projectPath = project?.path || extracted.cwd || null;
        if (projectPath) projectPaths.add(projectPath);
        const updatedMs = computeMessageUpdatedMs(extracted.messages, st.mtimeMs);
        const updatedAt = new Date(updatedMs).toISOString();
        const title = sanitizeText(extracted.messages.find(m => m.role === 'user')?.text || '').slice(0, 100);
        upsertPiIndex({ id: extracted.id, projectPath, title, updatedAt });
        for (const nativeId of [...(extracted.agySessionIds ?? []), ...(extracted.claudeSessionIds ?? [])]) {
          const aliasKey = String(nativeId).toLowerCase();
          if (!piNativeAliases[aliasKey]) piNativeAliases[aliasKey] = [];
          piNativeAliases[aliasKey].push({ piSessionId: extracted.id, projectPath, updatedAt });
        }
        sessions.push({
          source: 'Pi',
          id: extracted.id,
          projectPath,
          title,
          updatedAt,
          lastUserMessageAt: computeLastUserMessageAt(extracted.messages),
          messages: extracted.messages,
        });
      }
    }
  }

  // 14일 수집 창 밖의 Pi 세션도 서버 isValidPiRow 기준(등록 프로젝트 + 메인 워커 소유 + cwd 일치 + 파일 실존)을 만족하는 행만 색인에 합친다.
  for (const row of dbPiConversations) {
    const id = typeof row?.native_session_id === 'string' ? row.native_session_id.trim() : '';
    const transcriptPath = typeof row?.transcript_path === 'string' ? row.transcript_path.trim() : '';
    if (!id || !transcriptPath || !existsSync(transcriptPath)) continue;
    const ownerWorker = workerById.get(row.owner);
    if (!ownerWorker || ownerWorker.role !== 'main') continue;
    const project = projects.get(ownerWorker.projectId);
    const rowCwdKey = normalizePathKey(cleanLocalPath(row.cwd));
    const projectKey = normalizePathKey(project?.path);
    if (!project?.path || !rowCwdKey || rowCwdKey !== projectKey) continue;
    const updatedMs = parseTimestampMs(row.updated_at);
    const updatedAt = Number.isFinite(updatedMs) ? new Date(updatedMs).toISOString() : '';
    const title = sanitizeText(row.title || '').slice(0, 100);
    upsertPiIndex({ id, projectPath: project.path, title, updatedAt });
  }
  for (const entry of piIndexById.values()) {
    piSessionIndex.push(entry);
  }

  const keepByAge = (status, ...timestamps) => {
    if (!TERMINAL_STATUSES.has(status)) return true;
    return timestamps.some(ts => {
      const ms = parseTimestampMs(ts);
      return Number.isFinite(ms) && ms >= cutoffMs;
    });
  };

  for (const t of rawTasks) {
    if (!t?.id || !keepByAge(t.status, t.updatedAt, t.finishedAt, t.createdAt)) continue;
    const p = projects.get(t.projectId);
    if (!p) continue;
    tasks.push({
      source: 'ADE',
      id: t.id,
      projectPath: p.path,
      title: sanitizeText(t.title || ''),
      status: String(t.status || 'unknown'),
      updatedAt: t.updatedAt || t.finishedAt || t.createdAt || '',
    });
  }

  for (const run of workSessions) {
    if (run?.kind !== 'instruction' || !run.id) continue;
    if (!keepByAge(run.status, run.endedAt, run.updatedAt, run.startedAt)) continue;
    const p = projects.get(run.projectId);
    if (!p || !run.purpose) continue;
    tasks.push({
      source: 'ADE-Instruction',
      id: run.id,
      projectPath: p.path,
      title: sanitizeText(run.purpose),
      status: String(run.status || 'unknown'),
      updatedAt: run.endedAt || run.updatedAt || run.startedAt || '',
    });
  }

  return { sessions, tasks, projectPaths, registeredProjects: [...projects.values()], adeNativeSessionIds, adeAgySessionIds, piSessionIndex, piNativeAliases };
}

async function collectClaudeSessions({ claudeProjectsDir, cutoffMs, skipSessionIds, cache, nextCache, limitations, sourceErrors, tmpDir = os.tmpdir() }) {
  const sessions = [];
  const projectPaths = new Set();
  if (!claudeProjectsDir || !existsSync(claudeProjectsDir)) return { sessions, projectPaths };

  let projectDirs;
  try {
    projectDirs = (await readdir(claudeProjectsDir, { withFileTypes: true })).filter(d => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    const msg = `Claude 세션 폴더 읽기 실패: ${error.message}`;
    limitations.push(msg);
    sourceErrors.push(msg);
    return { sessions, projectPaths };
  }

  for (const dir of projectDirs) {
    const dirPath = path.join(claudeProjectsDir, dir.name);
    let entries;
    try { entries = await readdir(dirPath, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const stem = entry.name.slice(0, -'.jsonl'.length);
      if (skipSessionIds.has(stem)) continue;
      const fullPath = path.join(dirPath, entry.name);
      let st;
      try { st = await stat(fullPath); } catch { continue; }
      if (st.mtimeMs < cutoffMs) continue;
      let extracted;
      try { extracted = await cachedExtract(fullPath, st, cache, nextCache, extractClaudeSessionFile); } catch { continue; }
      if (!extracted || skipSessionIds.has(extracted.id) || !extracted.messages?.length) continue;
      if (isIsolatedTempWorkspace(extracted.cwd, tmpDir)) continue;
      if (isAutomatedReviewSession(extracted.messages)) continue;
      if (extracted.cwd) projectPaths.add(extracted.cwd);
      const updatedMs = computeMessageUpdatedMs(extracted.messages, st.mtimeMs);
      sessions.push({
        source: 'Claude',
        id: extracted.id,
        projectPath: extracted.cwd,
        title: sanitizeText(extracted.messages.find(m => m.role === 'user')?.text || '').slice(0, 100),
        updatedAt: new Date(updatedMs).toISOString(),
        lastUserMessageAt: computeLastUserMessageAt(extracted.messages),
        messages: extracted.messages,
      });
    }
  }
  return { sessions, projectPaths };
}

export async function collectAntigravityStore({ rootDir, sourceLabel, cutoffMs, skipSessionIds, cache, nextCache, limitations, sourceErrors = [], tmpDir = os.tmpdir() }) {
  const sessions = [];
  const projectPaths = new Set();
  if (!rootDir || !existsSync(rootDir)) return { sessions, projectPaths };

  const dbPath = path.join(rootDir, 'conversation_summaries.db');
  const brainDir = path.join(rootDir, 'brain');
  let rows = [];
  if (existsSync(dbPath)) {
    let db;
    try {
      db = openSqliteReadOnly(dbPath);
      rows = db.prepare(`
        SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, not_fully_idle, killed
        FROM conversation_summaries
        ORDER BY last_modified_time DESC
      `).all();
    } catch (error) {
      const msg = `${sourceLabel} DB 읽기 실패: ${error.message}`;
      limitations.push(msg);
      sourceErrors.push(msg);
      return { sessions, projectPaths };
    } finally {
      db?.close();
    }
  }

  for (const row of rows) {
    const id = row.conversation_id;
    if (!id || skipSessionIds.has(id)) continue;
    if (row.parent_conversation_id) continue; // 서브에이전트 제외
    const title = sanitizeText(row.title || '');
    const preview = sanitizeText(row.preview || '');
    if (!title && Number(row.step_count || 0) <= 2) continue; // /usage 등 1~2스텝 빈 조회 제외

    let workspaces = [];
    try {
      const parsed = JSON.parse(row.workspace_uris || '[]');
      if (Array.isArray(parsed)) workspaces = parsed.map(cleanLocalPath).filter(Boolean);
    } catch {}
    if (workspaces.some(ws => isIsolatedTempWorkspace(ws, tmpDir))) continue;

    const modMs = parseTimestampMs(row.last_modified_time);
    const active = Boolean(row.not_fully_idle) && !Boolean(row.killed);
    if (!active && (!Number.isFinite(modMs) || modMs < cutoffMs)) continue;

    const projectPath = workspaces[0] || null;
    const transcriptPath = path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    let messages = [];
    let latestMs = Number.isFinite(modMs) ? modMs : 0;
    if (existsSync(transcriptPath)) {
      try {
        const st = await stat(transcriptPath);
        const extracted = await cachedExtract(transcriptPath, st, cache, nextCache, extractAntigravityTranscript);
        if (extracted?.messages?.length) {
          messages = extracted.messages;
          const msgMs = Math.max(...messages.map(m => parseTimestampMs(m.at)).filter(Number.isFinite), 0);
          if (msgMs > 0) latestMs = msgMs;
        }
      } catch {}
    }
    if (!messages.length && !title && !preview) continue;
    if (!messages.length && preview) {
      messages = [{ at: Number.isFinite(modMs) ? new Date(modMs).toISOString() : '', role: 'user', text: preview }];
    }
    if (isAutomatedReviewSession(messages)) continue;
    if (projectPath) projectPaths.add(projectPath);
    sessions.push({
      source: sourceLabel,
      id,
      projectPath,
      title: title || sanitizeText(messages.find(m => m.role === 'user')?.text || '').slice(0, 100),
      updatedAt: latestMs > 0 ? new Date(latestMs).toISOString() : '',
      lastUserMessageAt: computeLastUserMessageAt(messages),
      messages,
    });
  }
  return { sessions, projectPaths };
}

function dedupeAndSortSessions(rawSessions) {
  const seen = new Map();
  for (const s of rawSessions) {
    const key = `${s.source}:${s.id}`;
    const prev = seen.get(key);
    if (!prev || String(s.updatedAt || '') > String(prev.updatedAt || '')) seen.set(key, s);
  }
  return [...seen.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || `${a.source}:${a.id}`.localeCompare(`${b.source}:${b.id}`));
}

function trimToBudget(sessions, tasks, maxChars = MAX_DIGEST_CHARS, reservedChars = 0) {
  const keptSessions = [];
  const keptTasks = tasks.slice(0, MAX_TASKS);
  let budget = Math.max(20_000, maxChars - reservedChars - JSON.stringify(keptTasks).length);
  for (const session of sessions.slice(0, MAX_SESSIONS)) {
    const size = JSON.stringify(session).length + 2;
    if (keptSessions.length > 0 && size > budget) break;
    keptSessions.push(session);
    budget -= size;
  }
  return { sessions: keptSessions, tasks: keptTasks };
}

function sanitizeBlockText(raw, limit) {
  if (typeof raw !== 'string') return null;
  let text = raw.replace(/\r\n?/g, '\n').replace(/`{3,}/g, "'").trim();
  if (!text) return null;
  text = redact(text).replace(EXTRA_SECRET_RE, '[redacted]').trim();
  const chars = [...text];
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : text;
}

async function readRoadmapNowSection(workspaceRoot) {
  if (!workspaceRoot) return null;
  const file = path.join(workspaceRoot, '로드맵.md');
  if (!existsSync(file)) return null;
  try {
    const content = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const match = content.match(/^##\s+지금\s*$/m);
    if (!match || match.index === undefined) return null;
    const afterHeading = content.slice(match.index + match[0].length);
    const nextHeading = afterHeading.match(/\n#{1,2}\s+/);
    const body = nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading;
    return sanitizeBlockText(body, MAX_ROADMAP_CHARS);
  } catch {
    return null;
  }
}

async function readProjectGitSummary(project, cutoffIso) {
  if (!project?.path || !existsSync(path.join(project.path, '.git'))) return null;
  const gitBase = ['-c', 'core.fsmonitor=false', '--no-pager', '-C', project.path];
  const opts = { timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 };
  let commits = [];
  let tags = [];
  try {
    const { stdout } = await execFileAsync('git', [...gitBase, 'log', `--since=${cutoffIso}`, '-n', '5', '--format=%h|%cI|%s'], opts);
    commits = stdout
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        const [hash, at, ...rest] = line.split('|');
        return { hash: hash || '', at: at || '', subject: sanitizeText(rest.join('|')).slice(0, 140) };
      })
      .filter(c => c.hash);
  } catch {}
  try {
    const { stdout } = await execFileAsync('git', [...gitBase, 'tag', '--sort=-creatordate'], opts);
    tags = stdout.split(/\r?\n/).map(t => t.trim()).filter(Boolean).slice(0, 3);
  } catch {}
  if (commits.length === 0 && tags.length === 0) return null;
  return {
    name: project.name || path.win32.basename(project.path),
    projectPath: project.path,
    commits,
    tags,
  };
}

function decodeSchtasksXml(buffer) {
  if (!buffer || buffer.length === 0) return '';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  // BOM 없는 UTF-16LE 탐지(널 바이트 비율)
  let nulls = 0;
  const sample = Math.min(buffer.length, 200);
  for (let i = 1; i < sample; i += 2) if (buffer[i] === 0) nulls++;
  if (sample >= 20 && nulls > sample / 4) return buffer.toString('utf16le');
  return buffer.toString('utf8');
}

export async function queryTodoSchedulerStatus(taskName = 'ADE Blue 오늘의 할 일') {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync('schtasks.exe', ['/Query', '/TN', taskName, '/XML'], {
      timeout: SCHTASKS_TIMEOUT_MS,
      windowsHide: true,
      encoding: 'buffer',
      maxBuffer: 256 * 1024,
    });
    const xml = decodeSchtasksXml(stdout);
    const disabled = /<Enabled>\s*false\s*<\/Enabled>/i.test(xml);
    return { taskName, registered: true, enabled: !disabled };
  } catch {
    return { taskName, registered: false, enabled: false };
  }
}

/**
 * 채팅 밖 완료 근거(로드맵 '지금' 절, 등록 프로젝트 최근 Git 커밋·태그, 작업 스케줄러 등록 상태)를 수집한다.
 */
export async function collectExternalContext({
  workspaceRoot = null,
  registeredProjects = [],
  priorityProjectPaths = [],
  piSessionIndex = [],
  recentPiProjectPaths = [],
  maxAgeDays = DEFAULT_MAX_AGE_DAYS,
  now = Date.now(),
  includeScheduler = true,
  taskName = 'ADE Blue 오늘의 할 일',
  schedulerQueryImpl = queryTodoSchedulerStatus,
} = {}) {
  const cutoffIso = new Date(now - maxAgeDays * 86_400_000).toISOString();
  const roadmapNow = await readRoadmapNowSection(workspaceRoot);

  // 최근 세션·이전 할 일에 등장한 프로젝트를 우선 배정해 25개 상한에 맞춘다.
  const prioritySet = new Set(priorityProjectPaths.map(normalizePathKey).filter(Boolean));
  const uniqueByPath = new Map();
  for (const p of registeredProjects ?? []) {
    const key = normalizePathKey(p?.path);
    if (key && !uniqueByPath.has(key)) uniqueByPath.set(key, p);
  }
  const orderedProjects = [...uniqueByPath.values()]
    .sort((a, b) => {
      const aPri = prioritySet.has(normalizePathKey(a.path)) ? 0 : 1;
      const bPri = prioritySet.has(normalizePathKey(b.path)) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return String(a.name || '').localeCompare(String(b.name || ''));
    })
    .slice(0, MAX_GIT_PROJECTS);

  const gitActivity = [];
  for (let i = 0; i < orderedProjects.length; i += GIT_CONCURRENCY) {
    const batch = orderedProjects.slice(i, i + GIT_CONCURRENCY);
    const settled = await Promise.all(batch.map(p => readProjectGitSummary(p, cutoffIso)));
    for (const entry of settled) if (entry) gitActivity.push(entry);
  }

  // 14일 창에 Pi 세션이 없지만 Git·이전 할 일에 등장한 프로젝트는 최근 Pi 세션 메타(최대 2건)만 전달해 로드맵·Git 할 일과 이어지게 한다.
  const recentPiSet = new Set(recentPiProjectPaths.map(normalizePathKey).filter(Boolean));
  const candidateProjectKeys = new Set([
    ...gitActivity.map(g => normalizePathKey(g.projectPath)).filter(Boolean),
    ...prioritySet,
  ]);
  const archivedByProject = new Map();
  for (const entry of piSessionIndex ?? []) {
    const key = normalizePathKey(entry?.projectPath);
    if (!key || recentPiSet.has(key) || !candidateProjectKeys.has(key)) continue;
    if (!archivedByProject.has(key)) archivedByProject.set(key, []);
    archivedByProject.get(key).push(entry);
  }
  const projectLatestPiSessions = [...archivedByProject.entries()]
    .map(([key, list]) => {
      const sorted = [...list].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || String(a.id || '').localeCompare(String(b.id || '')));
      const latest = sorted[0];
      const projectMeta = uniqueByPath.get(key);
      return {
        project: projectMeta?.name || path.win32.basename(latest.projectPath || key),
        projectPath: projectMeta?.path || latest.projectPath,
        latestUpdatedAt: latest.updatedAt || '',
        sessions: sorted.slice(0, MAX_EXTERNAL_PI_PER_PROJECT).map(s => ({
          id: s.id,
          updatedAt: s.updatedAt || '',
          ...(s.title ? { title: s.title } : {}),
        })),
      };
    })
    .sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt) || a.project.localeCompare(b.project))
    .slice(0, MAX_EXTERNAL_PI_PROJECTS)
    .map(({ latestUpdatedAt: _ignored, ...rest }) => rest);

  const scheduler = includeScheduler ? await schedulerQueryImpl(taskName) : null;
  return {
    roadmapNow,
    gitActivity,
    ...(projectLatestPiSessions.length > 0 ? { projectLatestPiSessions } : {}),
    scheduler,
  };
}

function stableExternalForSignature(externalContext) {
  if (!externalContext || typeof externalContext !== 'object') return null;
  const roadmapNow = typeof externalContext.roadmapNow === 'string' && externalContext.roadmapNow ? externalContext.roadmapNow : null;
  const gitActivity = Array.isArray(externalContext.gitActivity)
    ? externalContext.gitActivity
        .map(g => ({
          projectPath: normalizePathKey(g.projectPath) || null,
          commits: (g.commits || []).map(c => c.hash),
          tags: g.tags || [],
        }))
        .sort((a, b) => String(a.projectPath || '').localeCompare(String(b.projectPath || '')))
    : [];
  const scheduler = externalContext.scheduler && typeof externalContext.scheduler === 'object'
    ? {
        taskName: externalContext.scheduler.taskName || '',
        registered: Boolean(externalContext.scheduler.registered),
        enabled: Boolean(externalContext.scheduler.enabled),
      }
    : null;
  if (!roadmapNow && gitActivity.length === 0 && !scheduler) return null;
  return { roadmapNow, gitActivity, scheduler };
}

/**
 * 안정된 입력 지문(sourceSignature): 변동성 큰 DB 상태/mtime 열을 빼고 정규화된 본문과 작업 상태(및 외부 근거)만으로 계산한다.
 */
export function computeSourceSignature(sessions, tasks, externalContext = null) {
  const stableSessions = [...sessions]
    .map(s => ({
      source: s.source,
      id: s.id,
      projectPath: normalizePathKey(s.projectPath) || null,
      title: s.title || '',
      messages: (s.messages || []).map(m => ({ role: m.role, text: m.text })),
    }))
    .sort((a, b) => `${a.source}:${a.id}`.localeCompare(`${b.source}:${b.id}`));
  const stableTasks = [...tasks]
    .map(t => ({
      source: t.source,
      id: t.id,
      projectPath: normalizePathKey(t.projectPath) || null,
      title: t.title || '',
      status: t.status || '',
    }))
    .sort((a, b) => `${a.source}:${a.id}`.localeCompare(`${b.source}:${b.id}`));
  const stableExt = stableExternalForSignature(externalContext);
  const payload = stableExt ? { sessions: stableSessions, tasks: stableTasks, externalContext: stableExt } : { sessions: stableSessions, tasks: stableTasks };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function collectAllSessions({
  runtimeDir,
  claudeProjectsDir = path.join(os.homedir(), '.claude', 'projects'),
  agyCliDir = path.join(os.homedir(), '.gemini', 'antigravity-cli'),
  agyAppDir = path.join(os.homedir(), '.gemini', 'antigravity'),
  cachePath = null,
  maxAgeDays = DEFAULT_MAX_AGE_DAYS,
  now = Date.now(),
  tmpDir = os.tmpdir(),
} = {}) {
  const cutoffMs = now - maxAgeDays * 86_400_000;
  const cache = await loadCache(cachePath);
  const nextCache = { version: CACHE_VERSION, files: {} };
  const limitations = [];
  const sourceErrors = [];

  const piAde = await collectPiAndAde({ runtimeDir, cutoffMs, cache, nextCache, limitations, sourceErrors });
  const claude = await collectClaudeSessions({
    claudeProjectsDir,
    cutoffMs,
    skipSessionIds: piAde.adeNativeSessionIds,
    cache,
    nextCache,
    limitations,
    sourceErrors,
    tmpDir,
  });
  const agyCli = await collectAntigravityStore({
    rootDir: agyCliDir,
    sourceLabel: 'AGY-CLI',
    cutoffMs,
    skipSessionIds: piAde.adeAgySessionIds,
    cache,
    nextCache,
    limitations,
    sourceErrors,
    tmpDir,
  });
  const agyApp = await collectAntigravityStore({
    rootDir: agyAppDir,
    sourceLabel: 'Antigravity',
    cutoffMs,
    skipSessionIds: new Set([...piAde.adeAgySessionIds, ...agyCli.sessions.map(s => s.id)]),
    cache,
    nextCache,
    limitations,
    sourceErrors,
    tmpDir,
  });

  if (cachePath) {
    try { await writeJsonAtomic(cachePath, nextCache); } catch {}
  }

  const allSessions = dedupeAndSortSessions([
    ...piAde.sessions,
    ...claude.sessions,
    ...agyCli.sessions,
    ...agyApp.sessions,
  ]);
  const sortedTasks = [...piAde.tasks].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.id.localeCompare(b.id));
  const trimmed = trimToBudget(allSessions, sortedTasks);
  const allowedProjectPaths = [...new Set([
    ...piAde.projectPaths,
    ...claude.projectPaths,
    ...agyCli.projectPaths,
    ...agyApp.projectPaths,
  ])].sort();

  const sourceSignature = computeSourceSignature(trimmed.sessions, trimmed.tasks);
  const counts = {
    pi: piAde.sessions.length,
    claude: claude.sessions.length,
    agyCli: agyCli.sessions.length,
    antigravityApp: agyApp.sessions.length,
    tasks: trimmed.tasks.length,
    totalSessions: trimmed.sessions.length,
  };

  const nonPiSessionIds = [...new Set([
    ...claude.sessions.map(s => s.id),
    ...agyCli.sessions.map(s => s.id),
    ...agyApp.sessions.map(s => s.id),
  ].filter(Boolean))];

  return {
    sourceSignature,
    collectedAt: new Date(now).toISOString(),
    counts,
    allowedProjectPaths,
    registeredProjects: piAde.registeredProjects,
    sessions: trimmed.sessions,
    tasks: trimmed.tasks,
    piSessionIndex: piAde.piSessionIndex,
    piNativeAliases: piAde.piNativeAliases,
    nonPiSessionIds,
    limitations,
    sourceErrors,
  };
}
