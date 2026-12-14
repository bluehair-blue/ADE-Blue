// 위젯 할 일을 Claude가 읽을 수 있는 곳으로 내보낸다. 두 곳이고 각각 설정이 없으면 건너뛴다.
// - 폴더: settings.json의 widget.todo.cloudFolder(Google Drive for desktop 같은 동기화 폴더)에 .json과 .md를 쓴다.
// - Worker: settings/todo-connector.json이 있으면 원격 MCP 커넥터 Worker에 올린다(Deploy-TodoConnector.ps1이 만든다).
// 줄인 문서가 그곳에 마지막으로 낸 것과 같으면 다시 내지 않는다.
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { TodoShapeError, renderTodo, shapeTodo } from './todo-format.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const STATUS_FILE = 'todo-connector-status.json';
export const EXPORT_NAME = 'ADE Next 할 일';
const FOLDER_FORMAT_VERSION = 2;
const TIMEOUT_MS = 20_000;
const WINDOWS_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const QUIET = new Set(['unchanged', 'unconfigured', 'disabled']);

async function readJson(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeAtomic(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  await writeFile(temp, text, 'utf8');
  // 동기화 앱(GoogleDriveFS 등)이나 위젯이 파일을 읽는 순간에는 Windows가 이름 바꾸기를 잠깐 막는다.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      if (!WINDOWS_BUSY.has(error?.code) || attempt >= 18) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

const exists = file => access(file).then(() => true, () => false);

export function connectorSettingsPath(repoRoot = REPO_ROOT) {
  const dir = process.env.ADE_SETTINGS_DIR ? path.resolve(repoRoot, process.env.ADE_SETTINGS_DIR) : path.join(repoRoot, 'settings');
  return path.join(dir, 'todo-connector.json');
}

export async function loadConnectorSettings(file) {
  const raw = await readJson(file);
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object') throw new Error(`${file}: 객체가 아닙니다`);
  if (raw.enabled === false) return { enabled: false };
  let url;
  try {
    url = new URL(raw.url);
  } catch {
    throw new Error(`${file}: url이 주소가 아닙니다`);
  }
  // 쓰기 키가 평문으로 나가지 않게 https만 받는다. 로컬 검사용 Worker(wrangler dev)만 예외다.
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error(`${file}: url은 https여야 합니다`);
  if (typeof raw.pushKey !== 'string' || raw.pushKey.length < 32) throw new Error(`${file}: pushKey가 없거나 짧습니다`);
  return { enabled: true, todoUrl: new URL('/todo', url).href, pushKey: raw.pushKey };
}

async function loadRecentProcessedRequests(dataDir) {
  if (!dataDir) return [];
  try {
    const raw = await readJson(path.join(dataDir, 'todo-overrides.json'));
    if (!Array.isArray(raw?.processedRequests)) return [];
    return raw.processedRequests
      .filter(r => r && typeof r.id === 'string' && r.id)
      .slice(-50)
      .map(r => ({
        id: r.id,
        op: r.op ?? 'unknown',
        status: r.status ?? 'applied',
        appliedAt: r.appliedAt ?? null,
        ...(typeof r.detail === 'string' && r.detail ? { detail: r.detail } : {}),
      }));
  } catch {
    return [];
  }
}

async function exportToFolder({ todo, processedRequests = [], hash, folder, previous, force, publishedAt }) {
  const jsonFile = path.join(folder, `${EXPORT_NAME}.json`);
  const mdFile = path.join(folder, `${EXPORT_NAME}.md`);
  // 사용자가 클라우드 쪽에서 파일을 지웠으면 같은 내용이어도 다시 쓴다.
  if (!force && ['written', 'unchanged'].includes(previous?.status) && previous.lastHash === hash && previous.folder === folder && await exists(jsonFile) && await exists(mdFile)) {
    return { status: 'unchanged', folder, lastHash: hash, lastWrittenAt: previous.lastWrittenAt };
  }
  // 동기화 앱이 꺼져 드라이브 자체가 없을 때 엉뚱한 곳에 만들지 않도록 폴더의 부모가 있어야 쓴다.
  if (!await exists(path.dirname(folder))) {
    return { status: 'error', folder, reason: `폴더의 상위가 없습니다(동기화 앱이 꺼져 있는지 확인): ${path.dirname(folder)}`, lastHash: previous?.lastHash ?? null, lastWrittenAt: previous?.lastWrittenAt ?? null };
  }
  try {
    const envelope = processedRequests.length > 0 ? { publishedAt, todo, processedRequests } : { publishedAt, todo };
    await writeAtomic(jsonFile, JSON.stringify(envelope, null, 2) + '\n');
    await writeAtomic(mdFile, renderTodo(todo, { publishedAt, processedRequests, includeInboxGuide: true }));
  } catch (error) {
    return { status: 'error', folder, reason: error?.message ?? String(error), lastHash: previous?.lastHash ?? null, lastWrittenAt: previous?.lastWrittenAt ?? null };
  }
  return { status: 'written', folder, lastHash: hash, lastWrittenAt: publishedAt };
}

async function pushToWorker({ body, hash, settings, previous, force, fetchImpl, publishedAt }) {
  // Worker를 다시 만들어 주소가 바뀌면 내용이 같아도 새 곳에 올린다.
  if (!force && ['pushed', 'unchanged'].includes(previous?.status) && previous.lastHash === hash && previous.url === settings.todoUrl) {
    return { status: 'unchanged', url: settings.todoUrl, lastHash: hash, lastPushedAt: previous.lastPushedAt };
  }
  const kept = { url: settings.todoUrl, lastHash: previous?.lastHash ?? null, lastPushedAt: previous?.lastPushedAt ?? null };
  let response;
  try {
    response = await fetchImpl(settings.todoUrl, {
      method: 'PUT',
      headers: { authorization: `Bearer ${settings.pushKey}`, 'content-type': 'application/json; charset=utf-8' },
      body,
      // 쓰기 키를 다른 곳으로 따라 보내지 않는다.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { status: 'error', reason: `연결 실패: ${error?.name === 'TimeoutError' ? `${TIMEOUT_MS / 1000}초 안에 답이 없음` : error?.message ?? error}`, ...kept };
  }
  const reply = await response.json().catch(() => ({}));
  if (!response.ok) return { status: 'error', httpStatus: response.status, reason: reply?.error ?? response.statusText, ...kept };
  return { status: 'pushed', url: settings.todoUrl, lastHash: hash, lastPushedAt: reply.pushedAt ?? publishedAt };
}

export async function publishTodo({ sourcePath, dataDir, cloudFolder = null, settingsPath = connectorSettingsPath(), force = false, processedRequests = null, fetchImpl = fetch, now = () => new Date() }) {
  // Worker 설정이 깨져도 폴더 내보내기는 따로 돈다.
  let worker;
  let workerProblem = null;
  try {
    worker = await loadConnectorSettings(settingsPath);
  } catch (error) {
    workerProblem = { status: 'error', reason: error?.message ?? String(error) };
  }
  if (!cloudFolder && !workerProblem && !worker?.enabled) return { folder: { status: 'unconfigured' }, worker: { status: worker ? 'disabled' : 'unconfigured' } };
  if (!sourcePath) return { status: 'no_source', reason: 'widget.todo.source가 비어 있습니다' };

  const statusPath = path.join(dataDir, STATUS_FILE);
  const previous = (await readJson(statusPath).catch(() => undefined)) ?? {};
  const checkedAt = now().toISOString();

  let todo;
  try {
    const source = await readJson(sourcePath);
    if (source === undefined) return { status: 'no_source', reason: `할 일 파일이 없습니다: ${sourcePath}` };
    todo = shapeTodo(source);
  } catch (error) {
    if (!(error instanceof TodoShapeError || error instanceof SyntaxError)) throw error;
    const result = { ...previous, checkedAt, status: 'invalid', reason: error.message };
    await writeAtomic(statusPath, JSON.stringify(result, null, 2) + '\n');
    return result;
  }
  const cleanProcessed = Array.isArray(processedRequests) ? processedRequests : await loadRecentProcessedRequests(dataDir);
  const body = JSON.stringify(todo);
  const workerHash = createHash('sha256').update(body).digest('hex');
  const folderHash = createHash('sha256')
    .update(JSON.stringify({ formatVersion: FOLDER_FORMAT_VERSION, todo, ...(cleanProcessed.length > 0 ? { processedRequests: cleanProcessed } : {}) }))
    .digest('hex');

  const result = {
    checkedAt,
    status: 'ok',
    folder: cloudFolder ? await exportToFolder({ todo, processedRequests: cleanProcessed, hash: folderHash, folder: cloudFolder, previous: previous.folder, force, publishedAt: checkedAt }) : { status: 'unconfigured' },
    worker: workerProblem ?? (worker?.enabled ? await pushToWorker({ body, hash: workerHash, settings: worker, previous: previous.worker, force, fetchImpl, publishedAt: checkedAt }) : { status: worker ? 'disabled' : 'unconfigured' }),
  };
  if (result.folder.status === 'error' || result.worker.status === 'error') result.status = 'error';
  // 아무 데도 새로 내지 않았고 전체 상태도 그대로면 30분마다 상태 파일을 다시 쓰지 않는다. invalid에서 돌아온 것은 쓴다.
  const quiet = QUIET.has(result.folder.status) && QUIET.has(result.worker.status) && previous.status === result.status;
  if (!quiet) await writeAtomic(statusPath, JSON.stringify(result, null, 2) + '\n');
  return result;
}

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { force: { type: 'boolean', default: false } }, strict: true });
  // refresh-todo.mjs가 이 파일을 가져오므로 맨 위 await로 가져오면 순환 대기에 걸린다. 이 모듈의 평가가 끝난 뒤에 가져온다.
  const { loadRefreshSettings } = await import('../todo-sync/refresh-todo.mjs');
  const cfg = await loadRefreshSettings(REPO_ROOT);
  const result = await publishTodo({ sourcePath: cfg.outputPath, dataDir: cfg.dataDir, cloudFolder: cfg.cloudFolder, settingsPath: connectorSettingsPath(REPO_ROOT), force: values.force });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (['error', 'invalid'].includes(result.status)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`할 일 내보내기 실패: ${error?.message || error}\n`);
    process.exitCode = 1;
  });
}
