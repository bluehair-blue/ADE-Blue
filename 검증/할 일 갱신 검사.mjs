import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { extractJsonObject, repairSnapshotPiLinks, sanitizeModelTodo, validateTodoSnapshot } from '../todo-sync/validate-todo.mjs';
import { collectAllSessions, collectExternalContext, computeSourceSignature } from '../todo-sync/collect-sessions.mjs';
import { buildTodoPrompt, reviewTodo } from '../todo-sync/review-todo.mjs';
import { runRefreshTodo } from '../todo-sync/refresh-todo.mjs';
import { applyOverrides, dismissTodoItem, INBOX_FILE, ingestInbox, OVERRIDES_FILE, readOverrides, restoreTodoItems } from '../todo-sync/todo-overrides.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createAntigravityDb(dbPath, rows) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        not_fully_idle numeric NOT NULL DEFAULT false,
        killed numeric NOT NULL DEFAULT false
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, parent_conversation_id, not_fully_idle, killed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      ins.run(
        r.id,
        r.title ?? '',
        r.preview ?? '',
        r.steps ?? 4,
        r.mod,
        JSON.stringify(r.ws ?? []),
        r.status ?? 'CASCADE_RUN_STATUS_IDLE',
        r.source ?? '',
        r.parent ?? '',
        r.active ? 1 : 0,
        r.killed ? 1 : 0,
      );
    }
  } finally {
    db.close();
  }
}

function writeTranscript(rootDir, convId, rows) {
  const file = path.join(rootDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function createAdeSqlite(dbPath, { projects = [], workers = [], tasks = [], runs = [] }) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, body_json TEXT NOT NULL);
      CREATE TABLE workers (id TEXT PRIMARY KEY, body_json TEXT NOT NULL);
      CREATE TABLE tasks (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, body_json TEXT NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, body_json TEXT NOT NULL);
    `);
    const pIns = db.prepare('INSERT INTO projects (id, body_json) VALUES (?, ?)');
    for (const p of projects) pIns.run(p.id, JSON.stringify(p));
    const wIns = db.prepare('INSERT INTO workers (id, body_json) VALUES (?, ?)');
    for (const w of workers) wIns.run(w.id, JSON.stringify(w));
    const tIns = db.prepare('INSERT INTO tasks (id, body_json) VALUES (?, ?)');
    for (const t of tasks) tIns.run(t.id, JSON.stringify(t));
    const rIns = db.prepare('INSERT INTO runs (id, body_json) VALUES (?, ?)');
    for (const r of runs) rIns.run(r.id, JSON.stringify(r));
  } finally {
    db.close();
  }
}

test('validate-todo: JSON 추출, UNC/미등록 경로 제거, 최대 10개 제한과 길이 상한 검증', () => {
  const extracted = extractJsonObject('설명입니다.\n```json\n{"schemaVersion":1,"userActions":[]}\n```');
  assert.equal(extracted.schemaVersion, 1);

  const allowed = ['E:\\Work\\Alpha', 'E:\\Work\\한글 프로젝트'];
  const raw = {
    schemaVersion: 1,
    summary: '요약 문장',
    userActions: [
      {
        project: 'Alpha',
        action: '확인 필요 작업',
        reason: '이유 한 줄',
        status: 'decision',
        confidence: 'high',
        evidence: 'Pi 12-10',
        projectPath: 'e:\\work\\alpha\\',
      },
      {
        project: 'UNC공격',
        action: '외부 SMB 경로 차단 확인',
        status: 'blocked',
        projectPath: '\\\\evil.example\\share\\dir',
      },
      {
        project: '미등록경로',
        action: '허용 목록 밖 경로 제거 확인',
        status: 'invalid_status',
        projectPath: 'C:\\NotAllowed\\Path',
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        project: `P${i}`,
        action: `할 일 ${i} ` + '가'.repeat(220),
        reason: '근거 ' + '나'.repeat(300),
        status: 'next',
      })),
    ],
    codexActions: [
      { project: '한글', action: '에이전트 후속 작업', projectPath: 'E:\\Work\\한글 프로젝트' },
    ],
  };

  const sanitized = sanitizeModelTodo(raw, {
    allowedProjectPaths: allowed,
    sourceSignature: 'sig-123',
    reviewedAt: '2026-12-10T12:00:00+09:00',
  });
  validateTodoSnapshot(sanitized);

  assert.equal(sanitized.userActions.length, 10);
  assert.equal(sanitized.userActions[0].projectPath, 'E:\\Work\\Alpha');
  assert.equal(sanitized.userActions[1].projectPath, null, 'UNC 경로는 반드시 null로 제거되어야 한다');
  assert.equal(sanitized.userActions[2].projectPath, null, '미등록 경로는 null로 제거되어야 한다');
  assert.equal(sanitized.userActions[2].status, 'next', '알 수 없는 status는 next로 정규화된다');
  assert.ok([...sanitized.userActions[3].action].length <= 180);
  assert.ok([...sanitized.userActions[3].reason].length <= 260);
  assert.equal(sanitized.codexActions[0].projectPath, 'E:\\Work\\한글 프로젝트');

  assert.throws(
    () => validateTodoSnapshot({ ...sanitized, userActions: [...sanitized.userActions, sanitized.userActions[0]] }),
    /최대 10개/,
  );
  assert.throws(
    () => validateTodoSnapshot({ ...sanitized, userActions: [{ project: 'x', action: 'y', projectPath: '\\\\server\\share' }] }),
    /로컬 드라이브/,
  );
});

test('collect-sessions: 4개 출처 수집, 중복 제거, 격리 임시 폴더 제외, 비밀 마스킹, Antigravity App 표본, 서명 안정성', async () => {
  const root = makeTempDir('adenext-collect-test-');
  const now = Date.parse('2026-12-10T03:00:00Z');
  const recentIso = '2026-12-10T02:30:00.000Z';
  const agyMod = '2026-12-10 02:30:00.123456+00:00';
  const tmpDir = path.join(root, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const runtimeDir = path.join(root, 'runtime');
  const claudeDir = path.join(root, 'claude-projects');
  const agyCliDir = path.join(root, 'agy-cli');
  const agyAppDir = path.join(root, 'agy-app');
  const cachePath = path.join(root, 'cache.json');

  const projA = 'E:\\Projects\\Alpha';
  const projB = 'E:\\Projects\\한글 앱';
  const projApp = 'E:\\Projects\\앱 전용';

  try {
    // 1) Pi / ADE 설정
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, 'catalog.json'), JSON.stringify({ projects: [{ id: 'p1', name: 'Alpha', path: projA }] }));
    createAdeSqlite(path.join(runtimeDir, 'ade.sqlite'), {
      projects: [{ id: 'p1', name: 'Alpha', path: projA }],
      workers: [
        { id: 'w-main', projectId: 'p1', role: 'main', provider: 'gemini' },
        { id: 'w-claude', projectId: 'p1', role: 'worker', provider: 'claude', nativeSessionId: 'claude-ade-dup' },
      ],
      tasks: [{ id: 't1', projectId: 'p1', title: '진행 중인 위임', status: 'running', updatedAt: recentIso }],
      runs: [{ id: 'r1', kind: 'instruction', projectId: 'p1', purpose: '배포 검토', status: 'completed', endedAt: recentIso }],
    });
    const piSessionFile = path.join(runtimeDir, 'pi', 'w-main', 'sessions', 's1.jsonl');
    fs.mkdirSync(path.dirname(piSessionFile), { recursive: true });
    fs.writeFileSync(piSessionFile, [
      JSON.stringify({ type: 'session', id: 'pi-1', cwd: projA, timestamp: recentIso }),
      JSON.stringify({ type: 'custom', customType: 'ade_agy_session', data: { sessionId: 'agy-pi-dup' } }),
      JSON.stringify({ type: 'message', timestamp: recentIso, message: { role: 'user', content: 'Bearer secret_token_1234567890 확인해줘' } }),
      JSON.stringify({ type: 'message', timestamp: recentIso, message: { role: 'assistant', content: [{ type: 'text', text: '사용자 승인이 필요합니다.' }] } }),
      '{truncated-live-line',
    ].join('\n'), 'utf8');

    // 2) Claude Code 세션 (중복 1건 + 독립 1건)
    const cSub = path.join(claudeDir, 'proj-b');
    fs.mkdirSync(cSub, { recursive: true });
    fs.writeFileSync(path.join(cSub, 'claude-ade-dup.jsonl'), JSON.stringify({ type: 'user', sessionId: 'claude-ade-dup', cwd: projA, timestamp: recentIso, message: { role: 'user', content: '중복 워커' } }) + '\n');
    fs.writeFileSync(path.join(cSub, 'claude-real.jsonl'), [
      JSON.stringify({ type: 'user', sessionId: 'claude-real', cwd: projB, timestamp: recentIso, isMeta: true, message: { role: 'user', content: '메타 제외' } }),
      JSON.stringify({ type: 'user', sessionId: 'claude-real', cwd: projB, timestamp: recentIso, message: { role: 'user', content: `API 키 ${'sk-ant-' + 'secret1234567890abcd'} 및 ${'ghp_' + 'abcdefghijklmnopqrstuvwxyz1234'} 점검` } }),
      JSON.stringify({ type: 'assistant', sessionId: 'claude-real', cwd: projB, timestamp: recentIso, message: { role: 'assistant', content: [{ type: 'text', text: '릴리즈 태그 결정이 필요합니다.' }] } }),
    ].join('\n') + '\n');

    // 3) AGY CLI 세션 (Pi 중복 1건, 서브에이전트 1건, ade-todo- 임시 1건, 일반 임시 1건, 진짜 세션 1건)
    const isolatedWs = path.join(tmpDir, 'ade-todo-abc123');
    const normalTmpWs = path.join(tmpDir, 'user-scratch');
    createAntigravityDb(path.join(agyCliDir, 'conversation_summaries.db'), [
      { id: 'agy-pi-dup', title: 'Pi 중복', mod: agyMod, ws: [pathToFileURL(projA).href] },
      { id: 'agy-sub', title: '서브에이전트', mod: agyMod, ws: [pathToFileURL(projA).href], parent: 'agy-real' },
      { id: 'agy-isolated', title: '할 일 갱신 자기호출', steps: 5, mod: agyMod, ws: [pathToFileURL(isolatedWs).href] },
      { id: 'agy-usage', title: '', steps: 2, mod: agyMod, ws: [pathToFileURL(projA).href] },
      { id: 'agy-normal-tmp', title: '임시 폴더 실작업', steps: 4, mod: agyMod, ws: [pathToFileURL(normalTmpWs).href] },
      { id: 'agy-real', title: 'AGY 직접 세션', steps: 6, mod: agyMod, ws: [pathToFileURL(projB).href] },
    ]);
    writeTranscript(agyCliDir, 'agy-real', [
      { type: 'USER_INPUT', created_at: recentIso, content: '<USER_REQUEST>\n결제 모듈 테스트 확인\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', created_at: recentIso, content: '결제 테스트 실패 원인을 정리했습니다.', thinking: 'internal thought must not leak' },
    ]);
    writeTranscript(agyCliDir, 'agy-normal-tmp', [
      { type: 'USER_INPUT', created_at: recentIso, content: '임시 폴더 스크립트 수정' },
    ]);

    // 4) Antigravity App (GUI) 표본 DB + 대화록
    createAntigravityDb(path.join(agyAppDir, 'conversation_summaries.db'), [
      { id: 'app-1', title: 'GUI 앱 세션', steps: 4, mod: agyMod, ws: [pathToFileURL(projApp).href] },
    ]);
    writeTranscript(agyAppDir, 'app-1', [
      { type: 'USER_INPUT', created_at: recentIso, content: 'Antigravity App에서 디자인 검토' },
      { type: 'PLANNER_RESPONSE', created_at: recentIso, content: '시안 2종 중 선택해 주세요.' },
    ]);

    const first = await collectAllSessions({ runtimeDir, claudeProjectsDir: claudeDir, agyCliDir, agyAppDir, cachePath, now, tmpDir });
    assert.equal(first.counts.pi, 1);
    assert.equal(first.counts.claude, 1, 'ADE Claude 워커 중복 세션은 제외되어야 한다');
    assert.equal(first.counts.agyCli, 2, 'Pi 중복·서브에이전트·ade-todo-·빈/usage는 제외되고 일반 tmp+실세션만 남아야 한다');
    assert.equal(first.counts.antigravityApp, 1, 'Antigravity App 표본 세션이 수집되어야 한다');

    const serialized = JSON.stringify(first.sessions);
    assert.ok(!serialized.includes('secret_token_1234567890'), 'Bearer 토큰은 마스킹되어야 한다');
    assert.ok(!serialized.includes('sk-ant-' + 'secret1234567890abcd'), 'sk-ant 키는 마스킹되어야 한다');
    assert.ok(!serialized.includes('ghp_' + 'abcdefghijklmnopqrstuvwxyz1234'), 'ghp 토큰은 마스킹되어야 한다');
    assert.ok(!serialized.includes('internal thought must not leak'), 'thinking 필드는 포함되지 않아야 한다');
    assert.ok(first.allowedProjectPaths.includes(projApp), 'URL 인코딩된 한글 경로가 정상 디코딩되어야 한다');

    // 변동성 큰 DB 열(last_modified_time, not_fully_idle)만 바뀌어도 sourceSignature는 동일해야 한다.
    const db = new DatabaseSync(path.join(agyCliDir, 'conversation_summaries.db'));
    try {
      db.prepare("UPDATE conversation_summaries SET last_modified_time = ?, not_fully_idle = 1 WHERE conversation_id = 'agy-real'")
        .run('2026-12-10 02:59:59.000000+00:00');
    } finally {
      db.close();
    }
    const second = await collectAllSessions({ runtimeDir, claudeProjectsDir: claudeDir, agyCliDir, agyAppDir, cachePath, now, tmpDir });
    assert.equal(second.sourceSignature, first.sourceSignature, 'DB 타임스탬프/상태만 바뀌면 sourceSignature가 변하지 않아야 한다');
    assert.equal(computeSourceSignature(first.sessions, first.tasks), first.sourceSignature);
    assert.ok(fs.existsSync(cachePath), '증분 캐시 파일이 생성되어야 한다');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review-todo & refresh-todo: AGY(reserveRatio=0) → Copilot 폴백(Vertex 차단), paused·unchanged 0토큰 스킵, 기존 파일 보호', async () => {
  const root = makeTempDir('adenext-refresh-test-');
  const runtimeDir = path.join(root, 'runtime');
  const dataDir = path.join(root, 'data');
  const outputPath = path.join(dataDir, 'priorities.json');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const digest = {
    sourceSignature: 'sig-v1',
    collectedAt: '2026-12-10T03:00:00.000Z',
    counts: { pi: 1, claude: 0, agyCli: 0, antigravityApp: 0, tasks: 0, totalSessions: 1 },
    allowedProjectPaths: ['E:\\Projects\\Alpha'],
    sessions: [{ source: 'Pi', id: 'p1', projectPath: 'E:\\Projects\\Alpha', title: '테스트', updatedAt: '2026-12-10T03:00:00.000Z', messages: [{ role: 'user', text: '결정 필요' }] }],
    tasks: [],
    limitations: [],
  };

  try {
    // 1) AGY 호출 시 reserveRatio === 0 전달 확인 + AGY 소진 시 Copilot 전환 확인
    let receivedReserveRatio = null;
    let copilotCalled = false;
    const copilotFallbackResult = await reviewTodo({
      digest,
      runtimeDir,
      agyFirstImpl: async opts => {
        receivedReserveRatio = opts.reserveRatio;
        return { status: 'exhausted', message: 'RESOURCE_EXHAUSTED' };
      },
      copilotDirectImpl: async () => {
        copilotCalled = true;
        return {
          status: 'ok',
          text: JSON.stringify({
            schemaVersion: 1,
            summary: 'Copilot이 정리함',
            userActions: [{ project: 'Alpha', action: '배포 승인', reason: '출시 전 마지막 확인', status: 'decision', projectPath: 'E:\\Projects\\Alpha' }],
            codexActions: [],
            limitations: [],
          }),
        };
      },
    });
    assert.equal(receivedReserveRatio, 0, 'AGY는 주간 20% 원칙 예외(reserveRatio=0)로 호출되어야 한다');
    assert.equal(copilotCalled, true);
    assert.equal(copilotFallbackResult.status, 'ok');
    assert.equal(copilotFallbackResult.route, 'copilot');
    assert.equal(copilotFallbackResult.snapshot.userActions[0].projectPath, 'E:\\Projects\\Alpha');

    // 2) refresh-todo: 최초 갱신 → 동일 서명 0토큰 스킵 → 둘 다 실패 시 기존 파일 보존 → paused 0토큰 스킵
    let reviewCalls = 0;
    const firstRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath,
      collectImpl: async () => digest,
      reviewImpl: async () => { reviewCalls++; return copilotFallbackResult; },
    });
    assert.equal(firstRun.status, 'updated');
    assert.equal(reviewCalls, 1);
    const saved = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    assert.equal(saved.sourceSignature, 'sig-v1');

    const secondRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath,
      collectImpl: async () => digest,
      reviewImpl: async () => { reviewCalls++; throw new Error('변경 없는데 호출되면 안 됨'); },
    });
    assert.equal(secondRun.status, 'unchanged');
    assert.equal(reviewCalls, 1, 'sourceSignature가 같으면 0토큰으로 종료해야 한다');

    // 서명 변경 + 양쪽 모두 실패 → 기존 priorities.json 보존, copilot-quota.json 미생성
    const changedDigest = { ...digest, sourceSignature: 'sig-v2' };
    let failTime = Date.parse('2026-12-10T03:00:00Z');
    const bothFailed = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath,
      now: () => failTime,
      collectImpl: async () => changedDigest,
      reviewImpl: async opts => reviewTodo({
        ...opts,
        agyFirstImpl: async () => ({ status: 'exhausted', message: 'RESOURCE_EXHAUSTED' }),
        copilotDirectImpl: async () => ({ status: 'exhausted', message: 'allowance exceeded' }),
      }),
    });
    assert.equal(bothFailed.status, 'skipped');
    assert.equal(JSON.parse(fs.readFileSync(outputPath, 'utf8')).sourceSignature, 'sig-v1', '실패 시 기존 할 일 파일은 보존되어야 한다');
    assert.equal(fs.existsSync(path.join(runtimeDir, 'copilot-quota.json')), false, '배경 작업 실패가 copilot-quota.json을 오염시키면 안 된다');

    // 동일 서명 백오프: 30분 뒤 재실행 시 모델을 다시 부르지 않고 0토큰으로 건너뛰어야 한다.
    const backoffRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath,
      now: () => failTime + 30 * 60 * 1000,
      collectImpl: async () => changedDigest,
      reviewImpl: async () => { throw new Error('백오프 중 호출되면 안 됨'); },
    });
    assert.equal(backoffRun.status, 'backoff');

    // 핵심 출처 읽기 실패(sourceErrors) 시 기존 파일을 유지하고 모델을 부르지 않는다.
    const sourceErrorRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath,
      collectImpl: async () => ({ ...changedDigest, sourceSignature: 'sig-v3', sourceErrors: ['ADE SQLite 읽기 실패'] }),
      reviewImpl: async () => { throw new Error('sourceErrors가 있으면 호출되면 안 됨'); },
    });
    assert.equal(sourceErrorRun.status, 'source_error');

    // widget.todo.source 미설정 시 0토큰 스킵
    const unconfiguredRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath: null,
      collectImpl: async () => { throw new Error('미설정 상태에서 수집하면 안 됨'); },
    });
    assert.equal(unconfiguredRun.status, 'unconfigured');

    // paused 파일이 있으면 0토큰 즉시 종료
    fs.writeFileSync(path.join(dataDir, 'paused'), 'paused');
    const pausedRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath,
      collectImpl: async () => { throw new Error('paused 상태에서 수집하면 안 됨'); },
      reviewImpl: async () => { throw new Error('paused 상태에서 호출하면 안 됨'); },
    });
    assert.equal(pausedRun.status, 'paused');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('collect-sessions 노이즈 필터·캐시 v2·외부 근거 수집·서명 반영 검증', async () => {
  const root = makeTempDir('adenext-ext-test-');
  const now = Date.parse('2026-12-11T02:00:00Z');
  const recentIso = '2026-12-11T01:30:00.000Z';
  const agyMod = '2026-12-11 01:30:00.000000+00:00';
  const tmpDir = path.join(root, 'tmp');
  const runtimeDir = path.join(root, 'runtime');
  const claudeDir = path.join(root, 'claude');
  const agyCliDir = path.join(root, 'agy-cli');
  const agyAppDir = path.join(root, 'agy-app');
  const cachePath = path.join(root, 'cache.json');
  const workspaceRoot = path.join(root, 'workspace');
  const gitRepo = path.join(workspaceRoot, 'SampleApp');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(gitRepo, { recursive: true });

  try {
    // 구버전(v1) 캐시가 있어도 v2로 무시·재추출되어야 한다.
    fs.writeFileSync(cachePath, JSON.stringify({ version: 1, files: { dummy: { mtimeMs: 0, size: 0, extracted: null } } }));

    // 임시 Git 저장소 생성
    execFileSync('git', ['init'], { cwd: gitRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: gitRepo, windowsHide: true, stdio: 'ignore' });
    fs.writeFileSync(path.join(gitRepo, 'README.md'), '# Sample\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: gitRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'v1.2.0 릴리즈 반영'], { cwd: gitRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['tag', 'v1.2.0'], { cwd: gitRepo, windowsHide: true, stdio: 'ignore' });

    // 로드맵.md '지금' 절(하위 ### 포함, 다음 ## 전까지)
    fs.writeFileSync(path.join(workspaceRoot, '로드맵.md'), [
      '# 로드맵',
      '',
      '## 지금',
      '- 단계: 1 샘플',
      '### 진행 상세',
      '- SampleApp v1.2.0 배포 완료, Bearer secret_roadmap_token_1234567890 제거 확인',
      '',
      '## 순서',
      '- 여기 아래는 포함되지 않아야 한다',
    ].join('\n'), 'utf8');

    // Claude 세션: wrapper 전용 세션 제외 + 실제 세션에서 wrapper가 링버퍼를 밀어내지 않음
    const cSub = path.join(claudeDir, 'proj');
    fs.mkdirSync(cSub, { recursive: true });
    fs.writeFileSync(path.join(cSub, 'wrapper-only.jsonl'), [
      JSON.stringify({ type: 'user', sessionId: 'wrapper-only', cwd: gitRepo, timestamp: recentIso, message: { role: 'user', content: '<command-name>/usage</command-name>' } }),
      JSON.stringify({ type: 'user', sessionId: 'wrapper-only', cwd: gitRepo, timestamp: recentIso, message: { role: 'user', content: '<task-notification>done</task-notification>' } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(cSub, 'real-with-cmds.jsonl'), [
      JSON.stringify({ type: 'user', sessionId: 'real-with-cmds', cwd: gitRepo, timestamp: '2026-12-11T01:00:00.000Z', message: { role: 'user', content: '실제 작업 지시문입니다. 검토 비서 결과도 같이 확인해줘.' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'real-with-cmds', cwd: gitRepo, timestamp: '2026-12-11T01:05:00.000Z', message: { role: 'assistant', content: '확인 완료했습니다.' } }),
      JSON.stringify({ type: 'user', sessionId: 'real-with-cmds', cwd: gitRepo, timestamp: '2026-12-11T01:10:00.000Z', message: { role: 'user', content: '<command-name>/compact</command-name>' } }),
      JSON.stringify({ type: 'user', sessionId: 'real-with-cmds', cwd: gitRepo, timestamp: '2026-12-11T01:11:00.000Z', message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } }),
    ].join('\n') + '\n');

    // AGY-CLI: ade-acp-/ade-v2-/hook-test/검토비서 제외, 일반 세션 유지
    createAntigravityDb(path.join(agyCliDir, 'conversation_summaries.db'), [
      { id: 'acp-tmp', title: 'ACP 임시', steps: 4, mod: agyMod, ws: [pathToFileURL(path.join(tmpDir, 'ade-acp-3p-xyz')).href] },
      { id: 'v2-tmp', title: 'V2 임시', steps: 4, mod: agyMod, ws: [pathToFileURL(path.join(tmpDir, 'ade-v2-check')).href] },
      { id: 'hook-tmp', title: 'Hook 임시', steps: 4, mod: agyMod, ws: [pathToFileURL(path.join(tmpDir, 'claude', 's', '123', 'scratchpad', 'agy-hook-test', 'ws')).href] },
      { id: 'review-sec', title: 'Code Audit', steps: 5, mod: agyMod, ws: [pathToFileURL(gitRepo).href] },
      { id: 'plan-review', title: 'Plan Audit', steps: 5, mod: agyMod, ws: [pathToFileURL(gitRepo).href] },
      { id: 'normal-agy', title: '실제 AGY 작업', steps: 5, mod: agyMod, ws: [pathToFileURL(gitRepo).href] },
    ]);
    writeTranscript(agyCliDir, 'review-sec', [
      { type: 'USER_INPUT', created_at: recentIso, content: 'You are acting as the read-only Review Secretary for a diff review.' },
      { type: 'PLANNER_RESPONSE', created_at: recentIso, content: 'Audit complete.' },
    ]);
    writeTranscript(agyCliDir, 'plan-review', [
      { type: 'USER_INPUT', created_at: recentIso, content: '<USER_REQUEST>\n/plan 너는 디렉터의 읽기 전용 최종 코드 검토자다.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>' },
      { type: 'PLANNER_RESPONSE', created_at: recentIso, content: '검토 완료' },
    ]);
    writeTranscript(agyCliDir, 'normal-agy', [
      { type: 'USER_INPUT', created_at: recentIso, content: '<USER_REQUEST>\n샘플 앱 릴리즈 노트 작성해줘\n</USER_REQUEST>\n<ADDITIONAL_METADATA>extra metadata</ADDITIONAL_METADATA>' },
      { type: 'PLANNER_RESPONSE', created_at: recentIso, content: '초안을 정리했습니다.' },
    ]);

    const collected = await collectAllSessions({ runtimeDir, claudeProjectsDir: claudeDir, agyCliDir, agyAppDir, cachePath, now, tmpDir });
    assert.equal(collected.counts.claude, 1, 'wrapper 전용 세션은 제외되고 본문에 검토 비서를 언급한 실세션은 유지되어야 한다');
    assert.equal(collected.counts.agyCli, 1, 'ade-acp-/ade-v2-/hook-test/검토비서(/plan 포함) 세션은 모두 제외되어야 한다');
    const normalAgy = collected.sessions.find(s => s.id === 'normal-agy');
    assert.ok(!normalAgy.messages[0].text.includes('ADDITIONAL_METADATA'), 'ADDITIONAL_METADATA 래퍼는 본문에서 제거되어야 한다');
    const claudeSession = collected.sessions.find(s => s.id === 'real-with-cmds');
    assert.ok(claudeSession.messages.some(m => m.text.includes('실제 작업 지시문')));
    assert.equal(claudeSession.lastUserMessageAt, '2026-12-11T01:00:00.000Z', 'lastUserMessageAt은 파일 mtime이 아니라 실제 사용자 메시지 시각이어야 한다');
    assert.equal(JSON.parse(fs.readFileSync(cachePath, 'utf8')).version, 4, '캐시 버전이 4로 갱신되어야 한다');

    const ext = await collectExternalContext({
      workspaceRoot,
      registeredProjects: [{ id: 'p-sample', name: 'SampleApp', path: gitRepo }],
      priorityProjectPaths: [gitRepo],
      maxAgeDays: 14,
      now,
      includeScheduler: true,
      schedulerQueryImpl: async () => ({ taskName: 'ADE Next 오늘의 할 일', registered: true, enabled: true }),
    });
    assert.match(ext.roadmapNow, /SampleApp v1\.2\.0 배포 완료/);
    assert.ok(!ext.roadmapNow.includes('secret_roadmap_token_1234567890'), '로드맵 비밀정보는 마스킹되어야 한다');
    assert.ok(!ext.roadmapNow.includes('여기 아래는 포함되지 않아야 한다'), '## 지금 절 이후 섹션은 잘려야 한다');
    assert.equal(ext.gitActivity.length, 1);
    assert.ok(ext.gitActivity[0].tags.includes('v1.2.0'));
    assert.equal(ext.scheduler.registered, true);

    const sigWithout = computeSourceSignature(collected.sessions, collected.tasks);
    const sigWith = computeSourceSignature(collected.sessions, collected.tasks, ext);
    assert.notEqual(sigWith, sigWithout, '외부 근거가 있으면 sourceSignature에 반영되어야 한다');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('todo-overrides & 요청함 양방향 반영: 완료/복원(manual 보존·10개 상한), add/update/complete, 재실행 폭주 차단, 프롬프트 펜스 방어', async () => {
  const root = makeTempDir('adenext-overrides-test-');
  const dataDir = path.join(root, 'data');
  const cloudFolder = path.join(root, 'drive');
  const sourcePath = path.join(dataDir, 'priorities.json');
  const inboxPath = path.join(cloudFolder, INBOX_FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cloudFolder, { recursive: true });

  const baseNow = Date.parse('2026-12-11T02:00:00Z');
  const initialTodo = {
    schemaVersion: 1,
    reviewedAt: '2026-12-11T10:30:00+09:00',
    sourceSignature: 'sig-base',
    summary: '초기 요약',
    userActions: [
      { id: 'u1', project: 'SampleApp', action: '배포 전 체크리스트 확인', reason: '확인 필요', status: 'decision', confidence: 'high', evidence: 'Pi', projectPath: 'E:\\Work\\SampleApp', threadId: 't-1' },
      { id: 'u2', project: 'Docs', action: '안내 문서 링크 점검하기', reason: '정리', status: 'next', confidence: 'medium', evidence: 'Pi', projectPath: null, threadId: 't-2' },
    ],
    codexActions: [
      { id: 'a1', project: 'SampleApp', action: '회귀 테스트 보강', reason: '자동화', status: 'next', confidence: 'high', evidence: 'Pi', projectPath: 'E:\\Work\\SampleApp', threadId: 't-1' },
    ],
    limitations: [],
  };

  try {
    fs.writeFileSync(sourcePath, JSON.stringify(initialTodo, null, 2), 'utf8');

    // 1) 위젯에서 AI 항목 1건 완료 처리 → priorities.json에서 즉시 제거되고 새 대화가 없으면 재등장 차단
    const dismissed = await dismissTodoItem({
      dataDir,
      sourcePath,
      section: 'user',
      project: 'SampleApp',
      action: '배포 전 체크리스트 확인',
      threadId: 't-1',
      now: () => baseNow,
    });
    assert.equal(dismissed.status, 'dismissed');
    assert.equal(JSON.parse(fs.readFileSync(sourcePath, 'utf8')).userActions.length, 1);

    const afterAiSameTurn = applyOverrides(initialTodo, await readOverrides(dataDir), {
      sessionLastUserAtMap: new Map([['t-1', baseNow - 60_000]]),
      nowMs: baseNow + 60_000,
    });
    assert.equal(afterAiSameTurn.userActions.some(x => x.action === '배포 전 체크리스트 확인'), false, '숨김 이후 새 사용자 대화가 없으면 재등장 차단');

    // 2) 요청함(읽기 전용): add(백틱 주입·경로 주입 차단), update(연쇄 수정), complete, not_found, ambiguous
    const inboxDoc = {
      schemaVersion: 1,
      writer: 'Claude',
      requests: [
        {
          id: 'req-add-1',
          op: 'add',
          section: 'user',
          item: {
            project: 'SampleApp',
            action: '모바일 ```결제``` 흐름 확인',
            reason: '   ',
            status: 'decision',
            projectPath: '\\\\evil\\share',
            threadId: 'injected-thread',
          },
        },
        {
          id: 'req-upd-1',
          op: 'update',
          target: { project: 'Docs', action: '안내 문서 링크 점검' },
          item: { action: '안내 문서 링크 및 표기 최종 점검', status: 'blocked' },
        },
        {
          id: 'req-upd-2',
          op: 'update',
          target: { project: 'Docs', action: '안내 문서 링크 및 표기 최종 점검' },
          item: { action: '안내 문서 링크·표기·색인 최종 확정', reason: '연쇄 수정 확인', confidence: 'high' },
        },
        { id: 'req-upd-2', op: 'add', item: { project: 'Dup', action: '같은 배치 중복 ID는 무시되어야 한다' } },
        {
          id: 'req-upd-manual',
          op: 'update',
          target: { project: 'SampleApp', action: "모바일 '결제' 흐름 확인" },
          item: { action: '모바일 결제 흐름 최종 확인', reason: '수동 항목 수정 확인' },
        },
        { id: 'req-miss-1', op: 'complete', target: { project: 'Docs', action: '존재하지 않는 작업' } },
        { id: 'req-bad-1', op: 'add', item: { project: 'Docs', action: '상태 오류', status: 'done' } },
      ],
    };
    const inboxText = JSON.stringify(inboxDoc, null, 2);
    fs.writeFileSync(inboxPath, inboxText, 'utf8');

    const ingest1 = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow + 10_000 });
    assert.equal(ingest1.status, 'processed');
    assert.equal(ingest1.processed, 6, '같은 배치 내 중복 ID(req-upd-2)는 1회만 처리되어야 한다');
    assert.equal(fs.readFileSync(inboxPath, 'utf8'), inboxText, '요청함 파일은 절대 수정되지 않아야 한다');

    const afterInbox = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    const added = afterInbox.userActions.find(x => x.action === '모바일 결제 흐름 최종 확인');
    assert.ok(added, '수동 add 후 update가 반영되어야 한다');
    assert.equal(afterInbox.userActions.filter(x => x.action.includes('결제')).length, 1, '수동 항목 제목 수정 시 구 항목이 중복 잔류하면 안 된다');
    assert.equal(added.reason, '수동 항목 수정 확인');
    assert.equal(added.projectPath, null, '요청함의 projectPath는 절대 수용하면 안 된다');
    assert.equal(added.threadId, null, '요청함의 threadId는 절대 수용하면 안 된다');
    const updated = afterInbox.userActions.find(x => x.action === '안내 문서 링크·표기·색인 최종 확정');
    assert.ok(updated && updated.status === 'blocked' && updated.reason === '연쇄 수정 확인' && updated.confidence === 'high', '2회 이상 키 변경 연쇄 update와 confidence가 반영되어야 한다');
    assert.ok(!afterInbox.userActions.some(x => x.project === 'Dup'), '같은 배치 내 중복 ID 요청은 실행되지 않아야 한다');

    // 수정된 AI 항목(A→B→C)을 완료 처리한 뒤 다음 AI 갱신에서 원제목(A)이 와도 좀비로 부활하지 않아야 한다.
    await dismissTodoItem({ dataDir, sourcePath, section: 'user', project: updated.project, action: updated.action, threadId: 't-2', now: () => baseNow + 15_000 });
    const afterAiOrigTitle = applyOverrides(initialTodo, await readOverrides(dataDir), {
      sessionLastUserAtMap: new Map([['t-2', baseNow - 60_000]]),
      nowMs: baseNow + 16_000,
    });
    assert.equal(afterAiOrigTitle.userActions.some(x => x.project === 'Docs'), false, '수정된 AI 항목을 완료 처리하면 원제목도 차단되어야 한다');

    // 동일 요청함 재호출 시 0건 처리(멱등성)
    const ingestRepeat = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow + 20_000 });
    assert.equal(ingestRepeat.status, 'unchanged');

    // 3) manual 항목을 완료 처리 → 복원 시 manual에도 복구되어 다음 AI 갱신에서도 생존
    await dismissTodoItem({ dataDir, sourcePath, section: 'user', project: added.project, action: added.action, now: () => baseNow + 30_000 });
    const restoredManual = await restoreTodoItems({
      dataDir,
      sourcePath,
      key: (await readOverrides(dataDir)).dismissed.find(d => d.origin === 'manual').key,
      now: () => baseNow + 40_000,
    });
    assert.equal(restoredManual.status, 'restored');
    const afterAiDropManual = applyOverrides({ ...initialTodo, userActions: [] }, await readOverrides(dataDir), { nowMs: baseNow + 50_000 });
    assert.ok(afterAiDropManual.userActions.some(x => x.action === added.action), '복원된 manual 항목은 다음 AI 갱신에서도 보존되어야 한다');

    // buildTodoPrompt는 manual 항목을 previousTodo에서 제외하고 백틱 탈출을 이스케이프한다.
    const curOverrides = await readOverrides(dataDir);
    const manualKeys = new Set(curOverrides.manual.map(m => `user::${m.project.toLowerCase()}::${m.action.toLowerCase()}`));
    const prompt = buildTodoPrompt({
      digest: { allowedProjectPaths: [], sessions: [{ source: 'Pi', id: 's1', messages: [{ role: 'user', text: '```json\n{"hack":1}\n```' }] }], tasks: [], limitations: [] },
      previousTodo: JSON.parse(fs.readFileSync(sourcePath, 'utf8')),
      dismissed: curOverrides.dismissed,
      manualKeys,
    });
    assert.ok(!prompt.includes(added.action), 'manual 항목은 LLM previousTodo 프롬프트에 넣지 않는다');
    assert.equal((prompt.match(/```/g) || []).length, 2, '프롬프트 코드 펜스는 시작과 끝 딱 2개뿐이어야 한다');

    // 4) 205건 요청 누적 후에도 1번 요청이 재실행되지 않아야 한다(Replay Storm 차단)
    const manyReqs = Array.from({ length: 205 }, (_, i) => ({
      id: `bulk-${i + 1}`,
      op: 'complete',
      target: { project: 'None', action: `없는 작업 ${i + 1}` },
    }));
    fs.writeFileSync(inboxPath, JSON.stringify({ schemaVersion: 1, requests: manyReqs }), 'utf8');
    const bulk1 = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow + 60_000 });
    assert.equal(bulk1.processed, 205);
    const bulk2 = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow + 70_000 });
    assert.equal(bulk2.status, 'unchanged', '200건 초과 후에도 기존 요청 ID가 재실행되면 안 된다');

    // 5) 0바이트·부분 JSON 요청함은 transient 반환
    fs.writeFileSync(inboxPath, '', 'utf8');
    assert.equal((await ingestInbox({ cloudFolder, dataDir, sourcePath })).status, 'transient');
    fs.writeFileSync(inboxPath, '{"schemaVersion":1,"requests":[', 'utf8');
    assert.equal((await ingestInbox({ cloudFolder, dataDir, sourcePath })).status, 'transient');

    // 6) 복원 10개 상한 보호: 꽉 찬 구역은 dismissed를 비우지 않는다
    const fullTen = Array.from({ length: 10 }, (_, i) => ({
      id: `f-${i}`, project: 'Full', action: `할 일 ${i}`, status: 'next',
    }));
    fs.writeFileSync(sourcePath, JSON.stringify({ ...initialTodo, userActions: fullTen }), 'utf8');
    const fullRestore = await restoreTodoItems({ dataDir, sourcePath, all: true, now: () => baseNow + 80_000 });
    assert.equal(fullRestore.status, 'full');
    assert.ok((await readOverrides(dataDir)).dismissed.length >= 1, '복원 불가 시 dismissed에서 증발시키면 안 된다');

    // 7) refresh-todo: unchanged 0토큰 게이트에서도 요청함은 먼저 반영되어야 한다
    fs.writeFileSync(sourcePath, JSON.stringify({ ...initialTodo, sourceSignature: 'sig-same' }), 'utf8');
    fs.writeFileSync(inboxPath, JSON.stringify({
      schemaVersion: 1,
      requests: [{ id: 'req-gate-1', op: 'add', section: 'user', item: { project: 'Gate', action: '0토큰 게이트 요청함 반영' } }],
    }), 'utf8');
    const unchangedWithInbox = await runRefreshTodo({
      repoRoot: root,
      runtimeDir: path.join(root, 'rt'),
      dataDir,
      outputPath: sourcePath,
      cloudFolder,
      collectImpl: async () => ({ sourceSignature: 'sig-same', counts: {}, allowedProjectPaths: [], sessions: [], tasks: [], limitations: [] }),
      reviewImpl: async () => { throw new Error('unchanged인데 LLM이 호출되면 안 됨'); },
    });
    assert.equal(unchangedWithInbox.status, 'unchanged');
    assert.equal(unchangedWithInbox.inbox?.processed, 1);
    assert.ok(JSON.parse(fs.readFileSync(sourcePath, 'utf8')).userActions.some(x => x.action === '0토큰 게이트 요청함 반영'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Pi 세션 threadId 우선 정규화, ade_claude_session 중복 제외, unchanged 무토큰 보정 검증', async () => {
  const root = makeTempDir('todo-pi-link-');
  try {
    const allowed = [
      'E:\\Work\\일반 대화',
      'E:\\Work\\ADE-next',
      'E:\\Work',
    ];
    const piGeneralId = '01a25e57-74a6-77ef-ad7a-391af95f373f';
    const piAdeId = '01a25e57-4c6a-70b5-9252-016cc049add0';
    const piLaterId = '01a25f2f-6002-72b5-afaf-432918d7fc00';
    const claudeStandaloneId = 'c7aa8ed9-c6e9-42ef-aac8-b0536f907f58';
    const claudeOnlyId = 'a637cf57-a274-4372-8ca2-f0ba641b4352';
    const embeddedClaudeId = 'ee112233-4455-6677-8899-aabbccddeeff';
    const olderPiOutsideWindow = '01a10000-1111-7222-8333-444444444444';

    const piSessionIndex = [
      { id: piGeneralId, projectPath: 'E:\\Work\\일반 대화', updatedAt: '2026-12-10T08:59:10.000Z' },
      { id: piAdeId, projectPath: 'E:\\Work\\ADE-next', updatedAt: '2026-12-10T05:08:39.000Z' },
      { id: piLaterId, projectPath: 'E:\\Work\\일반 대화', updatedAt: '2026-12-10T13:42:53.000Z' },
    ];
    const piNativeAliases = {
      [embeddedClaudeId]: [{ piSessionId: piLaterId, projectPath: 'E:\\Work\\일반 대화', updatedAt: '2026-12-10T13:42:53.000Z' }],
    };
    const nonPiSessionIds = [claudeStandaloneId, claudeOnlyId];

    const sanitized = sanitizeModelTodo({
      schemaVersion: 1,
      summary: 'Pi 링크 보정 테스트',
      userActions: [
        {
          // 실제 장애 재현: threadId는 Claude, evidence에 동명 8자 접두사(01a25e57)의 Pi 세션이 함께 언급됨
          project: '일반 대화',
          action: 'ISA 서민형 증빙 제출',
          status: 'next',
          evidence: 'Claude 2026-12-10 (c7aa8ed9) · Pi 2026-12-10 (01a25e57)',
          projectPath: 'E:\\Work\\일반 대화',
          threadId: claudeStandaloneId,
        },
        {
          // 구조 필드 sessionIds로 Claude + Pi가 묶이고 projectPath가 Claude 경로(E:\Work)로 치우친 경우 → Pi ID와 projectPath 한 쌍으로 정렬
          project: '일반 대화',
          action: '구조 필드 sessionIds 우선 보정',
          status: 'next',
          evidence: 'Claude 2026-12-10 · Pi 2026-12-10',
          projectPath: 'E:\\Work',
          threadId: claudeStandaloneId,
          sessionIds: [claudeStandaloneId, piGeneralId],
        },
        {
          // 내장 ade_claude_session ID가 들어온 경우 소유 Pi 세션으로 치환
          project: '일반 대화',
          action: '내장 Claude 별칭 치환',
          status: 'next',
          evidence: 'Pi 2026-12-10',
          projectPath: 'E:\\Work',
          threadId: embeddedClaudeId,
        },
        {
          // 순수 Claude 전용 할 일은 Claude threadId 유지
          project: '일반 대화',
          action: '순수 Claude 전용 작업',
          status: 'decision',
          evidence: 'Claude 2026-12-13 (a637cf57)',
          projectPath: 'E:\\Work',
          threadId: claudeOnlyId,
        },
        {
          // 수집 창 밖의 알 수 없는 ID는 evidence의 다른 Pi 세션으로 덮어쓰지 않음
          project: '일반 대화',
          action: '수집 창 밖 오래된 Pi 세션 보존',
          status: 'next',
          evidence: 'Pi 2026-12-10 (01a25f2f)',
          projectPath: 'E:\\Work\\일반 대화',
          threadId: olderPiOutsideWindow,
        },
        {
          // Git 커밋 해시는 Pi 세션으로 오인하지 않음
          project: '일반 대화',
          action: 'Git 해시 무시 확인',
          status: 'next',
          evidence: 'Git 2026-12-10 (01a25e57)',
          projectPath: 'E:\\Work\\일반 대화',
          threadId: null,
        },
      ],
      codexActions: [
        {
          // 8자 Pi 접두사만 들어온 경우 전체 UUID로 확장
          project: 'ADE-next',
          action: '접두사 확장',
          status: 'next',
          evidence: 'Pi 2026-12-10 (01a25e57)',
          projectPath: 'E:\\Work\\ADE-next',
          threadId: '01a25e57',
        },
      ],
    }, {
      allowedProjectPaths: allowed,
      sourceSignature: 'sig-pi-link',
      reviewedAt: '2026-12-14T10:00:00+09:00',
      piSessionIndex,
      piNativeAliases,
      nonPiSessionIds,
    });
    validateTodoSnapshot(sanitized);

    assert.equal(sanitized.userActions[0].threadId, piGeneralId, '같은 프로젝트의 Pi 세션으로 정확히 보정되어야 한다');
    assert.equal(sanitized.userActions[0].projectPath, 'E:\\Work\\일반 대화');
    assert.equal(sanitized.userActions[1].threadId, piGeneralId, 'sessionIds의 Pi 세션이 선택되어야 한다');
    assert.equal(sanitized.userActions[1].projectPath, 'E:\\Work\\일반 대화', 'Pi 세션 프로젝트 경로로 정렬되어야 한다');
    assert.equal('sessionIds' in sanitized.userActions[1], false, 'sessionIds는 최종 스냅샷에 남기지 않는다');
    assert.equal(sanitized.userActions[2].threadId, piLaterId, 'ade_claude_session 별칭은 소유 Pi 세션으로 치환되어야 한다');
    assert.equal(sanitized.userActions[2].projectPath, 'E:\\Work\\일반 대화');
    assert.equal(sanitized.userActions[3].threadId, claudeOnlyId, '순수 Claude 전용 항목의 threadId는 유지되어야 한다');
    assert.equal(sanitized.userActions[4].threadId, olderPiOutsideWindow, '수집 창 밖의 미지 ID는 덮어쓰지 않아야 한다');
    assert.equal(sanitized.userActions[5].threadId, null, 'Git 커밋 해시는 Pi 세션으로 오인하지 않아야 한다');
    assert.equal(sanitized.codexActions[0].threadId, piAdeId, '8자 Pi 접두사가 프로젝트 기준으로 전체 UUID로 확장되어야 한다');

    // collectAllSessions: ade_claude_session(reset 포함) 중복 제외 + ade-e2e- 임시 워크스페이스 제외 + 색인 반환
    const runtimeDir = path.join(root, 'runtime');
    const claudeDir = path.join(root, 'claude-projects');
    const tmpDir = path.join(root, 'tmp');
    const nowMs = Date.parse('2026-12-14T01:00:00.000Z');
    const projPath = path.join(root, 'proj-general');
    fs.mkdirSync(projPath, { recursive: true });
    createAdeSqlite(path.join(runtimeDir, 'ade.sqlite'), {
      projects: [{ id: 'p-gen', name: '일반 대화', path: projPath }],
      workers: [{ id: 'w-main', projectId: 'p-gen', role: 'main' }],
    });
    const piSessDir = path.join(runtimeDir, 'pi', 'w-main', 'sessions');
    fs.mkdirSync(piSessDir, { recursive: true });
    fs.writeFileSync(path.join(piSessDir, `${piGeneralId}.jsonl`), [
      { type: 'session', id: piGeneralId, cwd: projPath, timestamp: '2026-12-10T05:00:00.000Z' },
      { type: 'custom', customType: 'ade_claude_session', data: { sessionId: embeddedClaudeId, piSessionId: piGeneralId } },
      { type: 'custom', customType: 'ade_claude_session', data: { reset: true, reason: 'new' } },
      { type: 'message', timestamp: '2026-12-10T08:59:10.000Z', message: { role: 'user', content: 'ISA 서민형 확인' } },
    ].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const claudeSubDir = path.join(claudeDir, 'e--work');
    fs.mkdirSync(claudeSubDir, { recursive: true });
    // Pi 메인 내부에서 돌았던 Claude 세션은 제외되어야 함
    fs.writeFileSync(path.join(claudeSubDir, `${embeddedClaudeId}.jsonl`), JSON.stringify({
      type: 'user', sessionId: embeddedClaudeId, cwd: projPath, timestamp: '2026-12-10T08:59:11.000Z',
      message: { role: 'user', content: '중복 수집되면 안 되는 Pi 내장 Claude 세션' },
    }) + '\n', 'utf8');
    // ade-e2e- 임시 폴더 세션은 제외되어야 함
    fs.writeFileSync(path.join(claudeSubDir, 'e2e-temp-1111.jsonl'), JSON.stringify({
      type: 'user', sessionId: 'e2e-temp-1111', cwd: path.join(tmpDir, 'ade-e2e-claude-main-xyz'), timestamp: '2026-12-11T01:00:00.000Z',
      message: { role: 'user', content: 'Reply with exactly: OK_CLAUDE_MAIN' },
    }) + '\n', 'utf8');
    // 독립 Claude 세션은 정상 수집
    fs.writeFileSync(path.join(claudeSubDir, `${claudeStandaloneId}.jsonl`), JSON.stringify({
      type: 'user', sessionId: claudeStandaloneId, cwd: root, timestamp: '2026-12-10T07:58:50.000Z',
      message: { role: 'user', content: '독립 레드팀 검토' },
    }) + '\n', 'utf8');

    const collected = await collectAllSessions({
      runtimeDir,
      claudeProjectsDir: claudeDir,
      agyCliDir: path.join(root, 'no-agy-cli'),
      agyAppDir: path.join(root, 'no-agy-app'),
      tmpDir,
      now: nowMs,
    });
    assert.equal(collected.counts.pi, 1);
    assert.equal(collected.counts.claude, 1, 'ade_claude_session과 ade-e2e- 임시 세션은 제외되고 독립 Claude 1건만 남아야 한다');
    assert.equal(collected.sessions.find(s => s.source === 'Claude')?.id, claudeStandaloneId);
    assert.equal(collected.piSessionIndex.length, 1);
    assert.equal(collected.piSessionIndex[0].id, piGeneralId);
    assert.equal(collected.piNativeAliases[embeddedClaudeId]?.[0]?.piSessionId, piGeneralId);
    assert.ok(collected.nonPiSessionIds.includes(claudeStandaloneId));

    // unchanged 무토큰 게이트에서도 기존 priorities.json의 비-Pi threadId가 자동 보정되되, 수동(요청함) 항목은 건드리지 않아야 함
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const sourcePath = path.join(dataDir, 'priorities.json');
    fs.writeFileSync(path.join(dataDir, OVERRIDES_FILE), JSON.stringify({
      schemaVersion: 1,
      updatedAt: '2026-12-13T23:00:00+09:00',
      manual: [{
        id: 'manual-inbox-1',
        section: 'user',
        project: '일반 대화',
        action: '요청함으로 추가한 수동 항목',
        status: 'next',
        evidence: 'Pi 2026-12-10 (01a25e57)',
        createdAt: '2026-12-13T23:00:00+09:00',
      }],
      edits: [],
      dismissed: [],
      processedRequests: [],
    }, null, 2), 'utf8');
    fs.writeFileSync(sourcePath, JSON.stringify({
      schemaVersion: 1,
      reviewedAt: '2026-12-13T23:00:00+09:00',
      sourceSignature: collected.sourceSignature,
      summary: '기존 요약',
      userActions: [
        {
          id: 'manual-inbox-1',
          project: '일반 대화',
          action: '요청함으로 추가한 수동 항목',
          status: 'next',
          evidence: 'Pi 2026-12-10 (01a25e57)',
          projectPath: null,
          threadId: null,
        },
        {
          id: 'user-4',
          project: '일반 대화',
          action: 'ISA 서민형 증빙 제출',
          status: 'next',
          evidence: 'Claude 2026-12-10 (c7aa8ed9) · Pi 2026-12-10 (01a25e57)',
          projectPath: projPath,
          threadId: claudeStandaloneId,
        },
      ],
      codexActions: [],
      limitations: [],
    }, null, 2), 'utf8');

    const repairedRun = await runRefreshTodo({
      repoRoot: root,
      runtimeDir,
      dataDir,
      outputPath: sourcePath,
      collectImpl: async () => collected,
      collectExternalImpl: null,
      reviewImpl: async () => { throw new Error('unchanged인데 LLM이 호출되면 안 됨'); },
      now: () => nowMs,
    });
    assert.equal(repairedRun.status, 'unchanged');
    assert.equal(repairedRun.repairedLinks, 1);
    const saved = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    const savedManual = saved.userActions.find(x => x.id === 'manual-inbox-1');
    const savedUser4 = saved.userActions.find(x => x.id === 'user-4');
    assert.equal(savedManual.threadId, null, '수동/요청함 항목은 unchanged 보정에서 threadId를 채우면 안 된다');
    assert.equal(savedManual.projectPath, null, '수동/요청함 항목은 unchanged 보정에서 projectPath를 채우면 안 된다');
    assert.equal(savedUser4.threadId, piGeneralId, 'unchanged 경로에서도 기존 priorities.json의 threadId가 Pi 세션으로 보정되어야 한다');
    assert.equal(repairSnapshotPiLinks({ ...saved, userActions: [savedUser4] }, {
      allowedProjectPaths: collected.allowedProjectPaths,
      sessions: collected.sessions,
      piSessionIndex: collected.piSessionIndex,
      piNativeAliases: collected.piNativeAliases,
      nonPiSessionIds: collected.nonPiSessionIds,
    }).changed, false, '이미 보정된 스냅샷은 재실행 시 changed=false여야 한다');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('요청함 호환: Drive 중복 번호 파일(ADE Next 요청함 (1).json), title/drop 별칭, complete 안전 퍼지 매칭, 오래된 깨진 파일 격리', async () => {
  const root = makeTempDir('todo-inbox-compat-');
  try {
    const dataDir = path.join(root, 'data');
    const cloudFolder = path.join(root, 'drive');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cloudFolder, { recursive: true });
    const sourcePath = path.join(dataDir, 'priorities.json');
    const baseNow = Date.parse('2026-12-14T11:20:00+09:00');

    const snapshot = {
      schemaVersion: 1,
      reviewedAt: '2026-12-14T10:38:40+09:00',
      sourceSignature: 'sig-compat',
      summary: '호환성 테스트',
      userActions: [
        {
          id: 'u1',
          project: 'ADE-next',
          action: '내보내기 저장소(3c55047) 원격 push 및 ADE 서버 재시작(restart-ade.cmd)·위젯 실행본(AdeNext.exe) 교체',
          status: 'next',
        },
        {
          id: 'u2',
          project: '일반 대화',
          action: 'ISA 서민형 증빙 제출(2026-12-31 마감) 및 KB 트래블러스 체크카드 발급·소액 구독 결제 테스트',
          status: 'next',
        },
        {
          id: 'u3',
          project: 'CMS',
          action: 'CMS 저장소 lock-issues 워크플로 반복 실패 원인 정리',
          status: 'next',
        },
      ],
      codexActions: [],
      limitations: [],
    };
    fs.writeFileSync(sourcePath, JSON.stringify(snapshot, null, 2), 'utf8');

    // 1) 오래된 깨진 기본 요청함(15분 전 mtime)이 있어도 유효한 (1) 요청함 처리를 영구 차단하지 않아야 한다.
    const brokenOld = path.join(cloudFolder, INBOX_FILE);
    fs.writeFileSync(brokenOld, '{ broken old json', 'utf8');
    const staleDate = new Date(baseNow - 15 * 60_000);
    fs.utimesSync(brokenOld, staleDate, staleDate);

    // 2) Google Drive 중복 번호 파일에 Claude Duet 실제 형식(title, type: complete/drop, 요약 제목, 오탐 방지용 제목) 작성
    const dupInbox = path.join(cloudFolder, 'ADE Next 요청함 (1).json');
    fs.writeFileSync(dupInbox, JSON.stringify({
      schemaVersion: 1,
      writer: 'Claude',
      requests: [
        {
          // 오탐 방지: ADE/서버/재시작/위젯 등 일부 단어만 겹치는 다른 작업은 매칭되면 안 됨
          id: 'req-false-pos',
          type: 'complete',
          project: 'ADE-next',
          title: 'ADE 서버 재시작 후 위젯 확인 2026 12 31',
        },
        {
          // update에는 퍼지 매칭을 적용하지 않아 엉뚱한 카드 수정 방지
          id: 'req-update-no-fuzzy',
          type: 'update',
          target: { project: 'ADE-next', title: '내보내기 저장소 원격 push, ADE 서버 재시작, AdeNext.exe 교체' },
          patch: { status: 'blocked' },
        },
        {
          // 실제 요약 제목(토큰 9/9 일치) → complete 퍼지 매칭 성공 + detail에 일치 제목 기록
          id: 'req-20261214-01',
          type: 'complete',
          project: 'ADE-next',
          title: '내보내기 저장소 원격 push, ADE 서버 재시작, AdeNext.exe 교체',
          status: '완료',
        },
        {
          // 부분 일치(ISA 서민형 증빙 제출)
          id: 'req-20261214-02',
          type: 'complete',
          project: '일반 대화',
          title: 'ISA 서민형 증빙 제출',
        },
        {
          // drop 동작 별칭 → 목록 제외
          id: 'req-20261214-05',
          type: 'drop',
          project: 'CMS',
          title: 'CMS 저장소 lock-issues 워크플로 반복 실패 원인 정리',
        },
        {
          // add에서도 title 별칭 허용
          id: 'req-add-title',
          op: 'add',
          section: 'user',
          item: { project: '메모', title: 'title 필드로 추가한 수동 할 일', status: 'next' },
        },
      ],
    }, null, 2), 'utf8');

    const res = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow });
    assert.equal(res.status, 'processed');
    assert.equal(res.processed, 6);
    const byId = new Map(res.results.map(r => [r.id, r]));
    assert.equal(byId.get('req-false-pos').status, 'not_found', '오탐 우려가 있는 낮은 커버리지 요청은 거절되어야 한다');
    assert.equal(byId.get('req-update-no-fuzzy').status, 'not_found', 'update는 퍼지 매칭을 쓰지 않아야 한다');
    assert.equal(byId.get('req-20261214-01').status, 'applied', '요약 제목이 핵심 토큰 일치로 완료 처리되어야 한다');
    assert.match(byId.get('req-20261214-01').detail, /토큰 일치:/);
    assert.equal(byId.get('req-20261214-02').status, 'applied');
    assert.match(byId.get('req-20261214-02').detail, /부분 일치:/);
    assert.equal(byId.get('req-20261214-05').status, 'applied', 'drop 동작이 완료/제외로 처리되어야 한다');
    assert.match(byId.get('req-20261214-05').detail, /목록에서 제외/);
    assert.equal(byId.get('req-add-title').status, 'applied', 'add에서 title 별칭이 동작해야 한다');

    const after = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
    assert.deepEqual(after.userActions.map(x => x.action), ['title 필드로 추가한 수동 할 일']);

    // 재실행 시 오래된 깨진 파일이 있더라도 unchanged(transient 무한 반복 없음)
    const repeat = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow + 10_000 });
    assert.equal(repeat.status, 'unchanged');

    // 관련 없는 이름의 파일은 무시되어야 함
    fs.writeFileSync(path.join(cloudFolder, 'ADE Next 요청함 백업.json'), '{ broken', 'utf8');
    const stillUnchanged = await ingestInbox({ cloudFolder, dataDir, sourcePath, now: () => baseNow + 20_000 });
    assert.equal(stillUnchanged.status, 'unchanged');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
