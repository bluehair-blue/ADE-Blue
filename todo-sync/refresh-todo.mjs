// '오늘의 할 일' 갱신 진입점. data/paused와 sourceSignature를 먼저 확인해 변화가 없으면 0토큰으로 종료한다.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { collectAllSessions, collectExternalContext, computeSourceSignature } from './collect-sessions.mjs';
import { reviewTodo, DEFAULT_TODO_MODEL, DEFAULT_TODO_THINKING } from './review-todo.mjs';
import { formatKoreaIsoNow, repairSnapshotPiLinks, validateTodoSnapshot } from './validate-todo.mjs';
import { applyOverrides, backfillManualProjectPaths, ingestInbox, makeItemKey, OVERRIDES_FILE, readOverrides, runPublishSerialized, withFileLock, writeRegisteredProjectsCache } from './todo-overrides.mjs';
import { connectorSettingsPath } from '../todo-connector/publish-todo.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FAILURE_BACKOFF_MS = 2 * 60 * 60 * 1000;
const WINDOWS_BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const waitMs = ms => new Promise(resolve => setTimeout(resolve, ms));

function expandLocalPath(root, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let text = value.trim().replace(/%([^%]+)%/g, (m, key) => process.env[key] ?? m);
  if (text === '~' || /^~[\\/]/.test(text)) {
    text = os.homedir() + text.slice(1);
  }
  return path.resolve(root, text);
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

export async function loadRefreshSettings(repoRoot = REPO_ROOT) {
  const settingsDir = process.env.ADE_SETTINGS_DIR
    ? expandLocalPath(repoRoot, process.env.ADE_SETTINGS_DIR)
    : path.join(repoRoot, 'settings');
  const settingsFile = path.join(settingsDir, 'settings.json');
  const raw = (await readJsonSafe(settingsFile)) ?? {};
  const runtimeDir = expandLocalPath(repoRoot, process.env.ADE_RUNTIME_DIR || raw.runtimeDir || 'runtime');
  const dataDir = path.join(repoRoot, 'data');
  const todoConfig = raw.widget?.todo ?? {};
  const configuredSource = typeof todoConfig.source === 'string' && todoConfig.source.trim() ? expandLocalPath(repoRoot, todoConfig.source) : null;
  const rawWorkspaceRoot = process.env.ADE_LIBRARY_ROOT || raw.projects?.workspaceRoot || null;
  return {
    repoRoot,
    runtimeDir,
    dataDir,
    workspaceRoot: typeof rawWorkspaceRoot === 'string' && rawWorkspaceRoot.trim() ? expandLocalPath(repoRoot, rawWorkspaceRoot) : null,
    outputPath: configuredSource,
    // Claude가 읽도록 할 일 사본을 내보낼 동기화 폴더(Google Drive for desktop 등). 비우면 내보내지 않는다.
    cloudFolder: typeof todoConfig.cloudFolder === 'string' && todoConfig.cloudFolder.trim() ? expandLocalPath(repoRoot, todoConfig.cloudFolder) : null,
    agyExe: raw.agyExe ? expandLocalPath(repoRoot, raw.agyExe) : null,
    model: typeof todoConfig.model === 'string' && todoConfig.model.trim() ? todoConfig.model.trim() : DEFAULT_TODO_MODEL,
    thinking: typeof todoConfig.thinkingLevel === 'string' && todoConfig.thinkingLevel.trim() ? todoConfig.thinkingLevel.trim() : DEFAULT_TODO_THINKING,
    maxAgeDays: Number.isFinite(Number(todoConfig.maxAgeDays)) && Number(todoConfig.maxAgeDays) > 0 ? Number(todoConfig.maxAgeDays) : 14,
  };
}

export async function runRefreshTodo({
  repoRoot = REPO_ROOT,
  force = false,
  dryRun = false,
  ignorePaused = false,
  model = null,
  thinking = null,
  outputPath = null,
  runtimeDir = null,
  dataDir = null,
  cloudFolder = undefined,
  workspaceRoot = undefined,
  collectImpl = collectAllSessions,
  collectExternalImpl = collectExternalContext,
  reviewImpl = reviewTodo,
  now = Date.now,
} = {}) {
  const cfg = await loadRefreshSettings(repoRoot);
  const resolvedRuntimeDir = runtimeDir ?? cfg.runtimeDir;
  const resolvedDataDir = dataDir ?? cfg.dataDir;
  const resolvedOutputPath = outputPath ? expandLocalPath(repoRoot, outputPath) : cfg.outputPath;
  const resolvedCloudFolder = cloudFolder !== undefined ? cloudFolder : cfg.cloudFolder;
  const resolvedWorkspaceRoot = workspaceRoot !== undefined ? workspaceRoot : cfg.workspaceRoot;
  const resolvedModel = model || cfg.model;
  const resolvedThinking = thinking || cfg.thinking;
  const statusPath = path.join(resolvedDataDir, 'todo-refresh-status.json');
  const cachePath = path.join(resolvedDataDir, 'todo-session-cache.json');
  const pausedPath = path.join(resolvedDataDir, 'paused');

  const recordStatus = async entry => {
    if (dryRun) return;
    try {
      await writeJsonAtomic(statusPath, { checkedAt: formatKoreaIsoNow(new Date(now())), intervalMinutes: 30, ...entry });
    } catch {}
  };

  if (!resolvedOutputPath) {
    const out = { status: 'unconfigured', reason: 'settings.json의 widget.todo.source가 비어 있어 갱신을 건너뛰었습니다.' };
    await recordStatus(out);
    return out;
  }

  // LLM 자동 갱신이 일시정지되었거나 세션 변화가 없어도 클라우드 요청함은 먼저 반영한다.
  let inboxResult = null;
  if (!dryRun && resolvedCloudFolder) {
    try {
      inboxResult = await ingestInbox({
        cloudFolder: resolvedCloudFolder,
        dataDir: resolvedDataDir,
        sourcePath: resolvedOutputPath,
        now,
      });
    } catch (error) {
      inboxResult = { status: 'error', reason: error?.message || String(error) };
    }
  }

  if (!ignorePaused && existsSync(pausedPath)) {
    const out = {
      status: 'paused',
      reason: 'data/paused 파일이 있어 갱신을 건너뛰었습니다.',
      ...(inboxResult && inboxResult.processed > 0 ? { inbox: inboxResult } : {}),
    };
    await recordStatus(out);
    return out;
  }

  const previousTodo = await readJsonSafe(resolvedOutputPath);
  const previousStatus = await readJsonSafe(statusPath);
  const overridesBefore = await readOverrides(resolvedDataDir);
  const collected = await collectImpl({
    runtimeDir: resolvedRuntimeDir,
    cachePath: dryRun ? null : cachePath,
    maxAgeDays: cfg.maxAgeDays,
    now: now(),
  });

  if (Array.isArray(collected.sourceErrors) && collected.sourceErrors.length > 0) {
    const out = {
      status: 'source_error',
      errors: collected.sourceErrors,
      counts: collected.counts,
      preservedPrevious: Boolean(previousTodo),
    };
    await recordStatus(out);
    return out;
  }

  let digest = collected;
  const shouldCollectExternal = collectImpl === collectAllSessions || collectExternalImpl !== collectExternalContext;
  if (shouldCollectExternal && collectExternalImpl) {
    const priorityProjectPaths = [
      ...(collected.sessions ?? []).map(s => s.projectPath),
      ...(previousTodo?.userActions ?? []).map(a => a.projectPath),
      ...(previousTodo?.codexActions ?? []).map(a => a.projectPath),
    ].filter(Boolean);
    const recentPiProjectPaths = (collected.sessions ?? [])
      .filter(s => s?.source === 'Pi' && s.projectPath)
      .map(s => s.projectPath);
    const externalContext = await collectExternalImpl({
      workspaceRoot: resolvedWorkspaceRoot,
      registeredProjects: collected.registeredProjects ?? [],
      priorityProjectPaths,
      piSessionIndex: collected.piSessionIndex ?? [],
      recentPiProjectPaths,
      maxAgeDays: cfg.maxAgeDays,
      now: now(),
    });
    digest = {
      ...collected,
      externalContext,
      sourceSignature: computeSourceSignature(collected.sessions ?? [], collected.tasks ?? [], externalContext),
    };
  }

  const makeProtectedChecker = overrides => {
    const manualIds = new Set((overrides?.manual ?? []).map(m => m?.id).filter(Boolean));
    const protectedKeys = new Set();
    for (const m of overrides?.manual ?? []) {
      if (m?.project && m?.action) protectedKeys.add(makeItemKey(m.section === 'agent' ? 'agent' : 'user', m.project, m.action));
    }
    for (const e of overrides?.edits ?? []) {
      if (e?.originalKey) protectedKeys.add(e.originalKey);
      if (e?.currentKey) protectedKeys.add(e.currentKey);
      for (const ak of e?.aliasKeys ?? []) if (typeof ak === 'string' && ak) protectedKeys.add(ak);
    }
    return (section, item) => {
      if (item?.id && manualIds.has(item.id)) return true;
      if (item?.project && item?.action && protectedKeys.has(makeItemKey(section, item.project, item.action))) return true;
      return false;
    };
  };

  const piLinkOptions = {
    allowedProjectPaths: digest.allowedProjectPaths,
    sessions: digest.sessions,
    tasks: digest.tasks,
    piSessionIndex: digest.piSessionIndex,
    piNativeAliases: digest.piNativeAliases,
    nonPiSessionIds: digest.nonPiSessionIds,
  };

  const registeredProjects = digest.registeredProjects ?? [];
  if (!dryRun && registeredProjects.length > 0) {
    await writeRegisteredProjectsCache(resolvedDataDir, registeredProjects).catch(() => {});
  }

  const syncManualSnapshotItems = (snapshot, overrides) => {
    if (!snapshot || !overrides?.manual?.length) return { snapshot, changed: false, count: 0 };
    const manualById = new Map(overrides.manual.map(m => [m.id, m]));
    let count = 0;
    const patchList = list => (list ?? []).map(item => {
      if (!item?.id || !manualById.has(item.id)) return item;
      const m = manualById.get(item.id);
      const nextPath = m.projectPathSource === 'none' ? null : (m.projectPath ?? null);
      const nextOrigin = 'manual';
      if ((item.projectPath ?? null) === nextPath && item.origin === nextOrigin && (item.threadId ?? null) === null) return item;
      count++;
      return { ...item, projectPath: nextPath, threadId: null, origin: nextOrigin };
    });
    const userActions = patchList(snapshot.userActions);
    const codexActions = patchList(snapshot.codexActions);
    if (count === 0) return { snapshot, changed: false, count: 0 };
    return { snapshot: { ...snapshot, userActions, codexActions }, changed: true, count };
  };

  if (!force && previousTodo?.sourceSignature && previousTodo.sourceSignature === digest.sourceSignature) {
    let repairedLinks = 0;
    let repairedManualProjects = 0;
    const probe = repairSnapshotPiLinks(previousTodo, { ...piLinkOptions, skipItem: makeProtectedChecker(overridesBefore) });
    const manualProbeOverrides = structuredClone(overridesBefore);
    const manualBackfillProbe = backfillManualProjectPaths(manualProbeOverrides, { registeredProjects, snapshot: probe.snapshot });
    const manualSyncProbe = syncManualSnapshotItems(probe.snapshot, manualProbeOverrides);
    const needsUnchangedWrite = probe.changed || manualBackfillProbe.changed || manualSyncProbe.changed;
    if (needsUnchangedWrite && !dryRun) {
      const lockPath = path.join(resolvedDataDir, '.todo-state.lock');
      try {
        const applied = await withFileLock(lockPath, async () => {
          const current = await readJsonSafe(resolvedOutputPath);
          if (!current) return { repairedLinks: 0, repairedManualProjects: 0 };
          const latestOverrides = await readOverrides(resolvedDataDir);
          const repaired = repairSnapshotPiLinks(current, { ...piLinkOptions, skipItem: makeProtectedChecker(latestOverrides) });
          const backfilled = backfillManualProjectPaths(latestOverrides, { registeredProjects, snapshot: repaired.snapshot });
          const synced = syncManualSnapshotItems(repaired.snapshot, latestOverrides);
          if (backfilled.changed) {
            latestOverrides.updatedAt = formatKoreaIsoNow(new Date(now()));
            await writeJsonAtomic(path.join(resolvedDataDir, OVERRIDES_FILE), latestOverrides);
          }
          if (repaired.changed || synced.changed) {
            validateTodoSnapshot(synced.snapshot);
            await writeJsonAtomic(resolvedOutputPath, synced.snapshot);
          }
          return { repairedLinks: repaired.repairedCount, repairedManualProjects: synced.count };
        });
        repairedLinks = applied.repairedLinks;
        repairedManualProjects = applied.repairedManualProjects;
      } catch {
        repairedLinks = 0;
        repairedManualProjects = 0;
      }
    } else if (needsUnchangedWrite) {
      repairedLinks = probe.repairedCount;
      repairedManualProjects = manualSyncProbe.count;
    }
    const out = {
      status: 'unchanged',
      sourceSignature: digest.sourceSignature,
      counts: digest.counts,
      outputPath: resolvedOutputPath,
      ...(repairedLinks > 0 ? { repairedLinks } : {}),
      ...(repairedManualProjects > 0 ? { repairedManualProjects } : {}),
      ...(inboxResult && inboxResult.processed > 0 ? { inbox: inboxResult } : {}),
    };
    await recordStatus(out);
    return out;
  }

  if (!force && previousStatus?.failedSignature === digest.sourceSignature && Number(previousStatus.retryAfter) > now()) {
    const out = {
      status: 'backoff',
      failedSignature: previousStatus.failedSignature,
      retryAfter: previousStatus.retryAfter,
      reason: '동일 입력의 직전 실패 백오프 유지 중(0토큰 스킵)',
      counts: digest.counts,
    };
    await recordStatus(out);
    return out;
  }

  const manualKeys = new Set(overridesBefore.manual.map(m => makeItemKey(m.section, m.project, m.action)));
  const promptPreviousTodo = previousTodo ? repairSnapshotPiLinks(previousTodo, { ...piLinkOptions, skipItem: makeProtectedChecker(overridesBefore) }).snapshot : null;
  const reviewed = await reviewImpl({
    digest,
    previousTodo: promptPreviousTodo,
    dismissed: overridesBefore.dismissed,
    manualKeys,
    runtimeDir: resolvedRuntimeDir,
    agyExePath: cfg.agyExe,
    model: resolvedModel,
    thinking: resolvedThinking,
    now,
  });

  if (reviewed.status !== 'ok') {
    const out = {
      status: 'skipped',
      route: reviewed.route,
      reason: reviewed.reason,
      attempts: reviewed.attempts,
      sourceSignature: digest.sourceSignature,
      failedSignature: digest.sourceSignature,
      retryAfter: now() + FAILURE_BACKOFF_MS,
      counts: digest.counts,
      preservedPrevious: Boolean(previousTodo),
    };
    await recordStatus(out);
    return out;
  }

  const sessionLastUserAtMap = new Map();
  for (const s of digest.sessions ?? []) {
    if (!s?.id) continue;
    const ms = Date.parse(s.lastUserMessageAt || '');
    if (Number.isFinite(ms)) sessionLastUserAtMap.set(s.id, ms);
  }

  let finalSnapshot;
  if (!dryRun) {
    // 30초 LLM 호출 도중 들어온 위젯 완료/요청함 변경을 잃지 않도록 락 안에서 최신 overrides를 다시 읽어 병합한다.
    const lockPath = path.join(resolvedDataDir, '.todo-state.lock');
    finalSnapshot = await withFileLock(lockPath, async () => {
      const latestOverrides = await readOverrides(resolvedDataDir);
      const backfilled = backfillManualProjectPaths(latestOverrides, { registeredProjects, snapshot: reviewed.snapshot });
      if (backfilled.changed) {
        latestOverrides.updatedAt = formatKoreaIsoNow(new Date(now()));
        await writeJsonAtomic(path.join(resolvedDataDir, OVERRIDES_FILE), latestOverrides);
      }
      const merged = applyOverrides(reviewed.snapshot, latestOverrides, { sessionLastUserAtMap, nowMs: now(), registeredProjects });
      await writeJsonAtomic(resolvedOutputPath, merged);
      return merged;
    });
  } else {
    finalSnapshot = applyOverrides(reviewed.snapshot, overridesBefore, { sessionLastUserAtMap, nowMs: now(), registeredProjects });
  }

  const allActions = [...(finalSnapshot.userActions ?? []), ...(finalSnapshot.codexActions ?? [])];
  const longTitleCount = allActions.filter(a => [...String(a?.action ?? '')].length > 42).length;
  const out = {
    status: 'updated',
    route: reviewed.route,
    model: reviewed.model,
    elapsedMs: reviewed.elapsedMs,
    usage: reviewed.usage,
    sourceSignature: digest.sourceSignature,
    counts: digest.counts,
    userActionCount: finalSnapshot.userActions.length,
    agentActionCount: finalSnapshot.codexActions.length,
    longTitleCount,
    outputPath: resolvedOutputPath,
    attempts: reviewed.attempts,
    ...(inboxResult && inboxResult.processed > 0 ? { inbox: inboxResult } : {}),
    ...(dryRun ? { snapshot: finalSnapshot } : {}),
  };
  await recordStatus(out);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      force: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'ignore-paused': { type: 'boolean', default: false },
      model: { type: 'string' },
      thinking: { type: 'string' },
      output: { type: 'string' },
    },
    strict: true,
  });
  runRefreshTodo({
    force: values.force,
    dryRun: values['dry-run'],
    ignorePaused: values['ignore-paused'],
    model: values.model,
    thinking: values.thinking,
    outputPath: values.output,
  })
    .then(async result => {
      // 갱신 결과와 상관없이 올린다: 손으로 고친 할 일과 앞서 실패한 전송도 이 주기에 올라간다. 전송 실패는 갱신의 종료 코드를 바꾸지 않는다.
      if (!values['dry-run'] && !values.output) {
        const cfg = await loadRefreshSettings(REPO_ROOT);
        result.cloudExport = await runPublishSerialized({
          sourcePath: cfg.outputPath,
          dataDir: cfg.dataDir,
          cloudFolder: cfg.cloudFolder,
          settingsPath: connectorSettingsPath(REPO_ROOT),
        }).catch(error => ({ status: 'error', reason: error?.message || String(error) }));
      }
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    })
    .catch(error => {
      process.stderr.write(`오늘의 할 일 갱신 실패: ${error?.stack || error?.message || error}\n`);
      process.exitCode = 1;
    });
}
