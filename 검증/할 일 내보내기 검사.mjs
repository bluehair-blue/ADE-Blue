// 위젯 할 일을 Claude가 읽도록 내보내는 두 길(동기화 폴더, 원격 MCP Worker)을 검사한다. 네트워크와 Cloudflare 없이 돈다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '../ADE/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../ADE/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';
import worker from '../todo-connector/worker.mjs';
import { shapeTodo, TodoShapeError } from '../todo-connector/todo-format.mjs';
import { EXPORT_NAME, publishTodo } from '../todo-connector/publish-todo.mjs';

const PUSH_KEY = 'p'.repeat(64);
const READ_KEY = 'r'.repeat(64);

const sampleTodo = () => ({
  schemaVersion: 1,
  reviewedAt: '2026-12-11T09:38:35+09:00',
  sourceSignature: 'abc',
  summary: '요약 한 줄',
  userActions: [
    { id: 'user-1', project: '블로그', action: '휴대폰 실기 확인', reason: '실기 검증 대기', status: 'decision', confidence: 'high', evidence: 'Pi (2026-12-09)', projectPath: 'D:\\Projects\\Blog', threadId: 't-1' },
    { project: '가계부', action: '카드 내역 내려받기' },
  ],
  codexActions: [{ id: 'agent-1', project: 'ADE-next', action: '라우팅 개편', status: 'next', projectPath: 'D:\\Projects\\Agent' }],
});

function fakeKv() {
  const map = new Map();
  return { map, async get(key, type) { const value = map.get(key); return value === undefined ? null : type === 'json' ? JSON.parse(value) : value; }, async put(key, value) { map.set(key, value); } };
}

const env = (kv = fakeKv()) => ({ PUSH_KEY, READ_KEY, TODO: kv });
const call = (e, pathname, init = {}) => worker.fetch(new Request(`https://todo.example${pathname}`, init), e);
const tempDirs = [];
const tempDir = prefix => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
test.after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

test('줄인 문서에는 로컬 경로와 내부 ID가 없고 codexActions는 agentActions가 된다', () => {
  const shaped = shapeTodo(sampleTodo());
  const text = JSON.stringify(shaped);
  for (const banned of ['projectPath', 'threadId', 'user-1', 'sourceSignature', 'Projects']) assert.ok(!text.includes(banned), banned);
  assert.equal(shaped.agentActions.length, 1);
  assert.equal(shaped.userActions[1].status, 'next');
  assert.deepEqual(shapeTodo(shaped), shaped);
  assert.throws(() => shapeTodo({ ...sampleTodo(), userActions: [{ project: 'a', action: 'b', status: 'done' }] }), TodoShapeError);
  assert.throws(() => shapeTodo({ ...sampleTodo(), userActions: Array.from({ length: 11 }, () => ({ project: 'a', action: 'b' })) }), TodoShapeError);
});

test('Worker는 비밀이 비었거나 짧으면 모두 막고, 키를 나눠 검사한다', async () => {
  assert.equal((await call({ PUSH_KEY: 'short', READ_KEY, TODO: fakeKv() }, '/todo', { method: 'PUT', body: '{}' })).status, 503);
  assert.equal((await call({ TODO: fakeKv() }, '/mcp', { method: 'POST', body: '{}' })).status, 503);
  assert.equal((await call({}, '/health')).status, 200);
  const e = env();
  const put = key => call(e, '/todo', { method: 'PUT', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(sampleTodo()) });
  assert.equal((await put(READ_KEY)).status, 401, '읽기 키로는 쓸 수 없다');
  assert.equal((await put('x'.repeat(64))).status, 401);
  assert.equal((await call(e, '/mcp', { method: 'POST', headers: { authorization: `Bearer ${PUSH_KEY}` }, body: '{}' })).status, 401, '쓰기 키로는 읽을 수 없다');
  assert.equal((await call(e, '/mcp', { method: 'GET', headers: { authorization: `Bearer ${READ_KEY}` } })).status, 405);
  const ok = await put(PUSH_KEY);
  assert.equal(ok.status, 200);
  const stored = JSON.parse(e.TODO.map.get('widget-todo'));
  assert.ok(!JSON.stringify(stored).includes('projectPath'));
  const bad = await call(e, '/todo', { method: 'PUT', headers: { authorization: `Bearer ${PUSH_KEY}` }, body: JSON.stringify({ schemaVersion: 2, userActions: [] }) });
  assert.equal(bad.status, 400);
  const huge = await call(e, '/todo', { method: 'PUT', headers: { authorization: `Bearer ${PUSH_KEY}` }, body: 'x'.repeat(70 * 1024) });
  assert.equal(huge.status, 413);
  assert.equal(JSON.parse(e.TODO.map.get('widget-todo')).pushedAt, stored.pushedAt, '거절한 요청은 저장된 것을 바꾸지 않는다');
});

test('Worker MCP: 알림은 202, 모르는 메서드는 -32601, 지원하지 않는 프로토콜 헤더는 400, 옛 버전에는 structuredContent가 없다', async () => {
  const e = env();
  const mcp = (body, headers = {}) => call(e, '/mcp', { method: 'POST', headers: { authorization: `Bearer ${READ_KEY}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await (await mcp({ jsonrpc: '2.0', id: 1, method: 'nope' })).json()).error.code, -32601);
  assert.equal((await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
  const parse = await call(e, '/mcp', { method: 'POST', headers: { authorization: `Bearer ${READ_KEY}` }, body: '{' });
  assert.equal((await parse.json()).error.code, -32700);
  const empty = await (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_widget_todos', arguments: {} } })).json();
  assert.match(empty.result.content[0].text, /아직 올라온 할 일이 없습니다/);
  await call(e, '/todo', { method: 'PUT', headers: { authorization: `Bearer ${PUSH_KEY}` }, body: JSON.stringify(sampleTodo()) });
  const old = await (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_widget_todos', arguments: {} } })).json();
  assert.equal(old.result.structuredContent, undefined);
  const unknownTool = await (await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'other' } })).json();
  assert.equal(unknownTool.error.code, -32602);
  assert.equal((await mcp([])).status, 400, '빈 배치는 거절한다');
  assert.equal((await (await mcp({ jsonrpc: '2.0', id: null, method: 'ping' })).json()).error.code, -32600, 'id가 null인 요청은 알림이 아니다');
  assert.equal((await mcp({ jsonrpc: '2.0', id: 9, result: {} })).status, 202, '클라이언트의 응답은 받기만 한다');
});

test('공식 MCP SDK 클라이언트가 Worker에 붙어 도구를 찾고 할 일을 읽는다', async t => {
  const e = env();
  await call(e, '/todo', { method: 'PUT', headers: { authorization: `Bearer ${PUSH_KEY}` }, body: JSON.stringify(sampleTodo()) });
  // Node의 HTTP 요청을 Worker의 fetch로 넘기는 얇은 다리. wrangler 없이 SDK의 실제 전송 계층을 쓴다.
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
    const response = await worker.fetch(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }), e);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);

  const denied = new Client({ name: 'test', version: '1' });
  await assert.rejects(denied.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${PUSH_KEY}` } } })));

  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${READ_KEY}` } } }));
  t.after(() => client.close());
  assert.equal(client.getServerVersion().name, 'ade-next-widget-todo');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name), ['get_widget_todos']);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  const result = await client.callTool({ name: 'get_widget_todos', arguments: {} });
  const text = result.content[0].text;
  assert.match(text, /## 내가 할 일 \(2\)/);
  assert.match(text, /\[확인 필요\] 블로그 — 휴대폰 실기 확인/);
  assert.match(text, /## 에이전트가 이어갈 일 \(1\)/);
  assert.match(text, /올린 시각: .+분 전\)/);
  assert.ok(!text.includes('## 요청함 작성 안내'), 'Worker MCP 읽기 전용 출력에는 폴더 요청함 안내를 붙이지 않는다');
  assert.ok(!text.includes('Projects'), '로컬 경로가 글에 실리지 않는다');
  assert.equal(result.structuredContent.todo.userActions.length, 2, '협상한 버전(2025-06-18 이후)에는 structuredContent가 붙는다');
});

test('동기화 폴더로 내보내기: 줄인 .json과 읽기용 .md를 쓰고, 같으면 다시 쓰지 않고, 지워졌거나 폴더가 없으면 알맞게 다룬다', async () => {
  const root = tempDir('todo-export-');
  const source = path.join(root, 'priorities.json');
  const dataDir = path.join(root, 'data');
  const drive = path.join(root, 'drive');
  fs.mkdirSync(drive);
  fs.writeFileSync(source, JSON.stringify(sampleTodo()));
  const folder = path.join(drive, 'ADE Next');
  const settingsPath = path.join(root, 'none.json');
  const run = (extra = {}) => publishTodo({ sourcePath: source, dataDir, cloudFolder: folder, settingsPath, ...extra });

  const first = await run();
  assert.equal(first.folder.status, 'written');
  assert.equal(first.worker.status, 'unconfigured');
  const json = JSON.parse(fs.readFileSync(path.join(folder, `${EXPORT_NAME}.json`), 'utf8'));
  assert.equal(json.todo.userActions.length, 2);
  assert.ok(!JSON.stringify(json).includes('projectPath'));
  const md = fs.readFileSync(path.join(folder, `${EXPORT_NAME}.md`), 'utf8');
  assert.match(md, /^# ADE Next 위젯의 '오늘의 할 일'/);
  assert.match(md, /## 요청함 작성 안내/);
  assert.match(md, /ADE Next 요청함\.json/);
  assert.ok(!md.includes('분 전'), '파일에는 지난 시간을 적지 않는다');
  assert.deepEqual(fs.readdirSync(folder).sort(), [`${EXPORT_NAME}.json`, `${EXPORT_NAME}.md`], '임시 파일이 남지 않는다');

  assert.equal((await run()).folder.status, 'unchanged');
  fs.rmSync(path.join(folder, `${EXPORT_NAME}.md`));
  assert.equal((await run()).folder.status, 'written', '지워진 파일은 다시 쓴다');
  const changed = sampleTodo();
  changed.userActions.pop();
  fs.writeFileSync(source, JSON.stringify(changed));
  assert.equal((await run()).folder.status, 'written');

  const missing = await publishTodo({ sourcePath: source, dataDir, cloudFolder: path.join(root, 'no-drive', 'ADE Next'), settingsPath });
  assert.equal(missing.status, 'error');
  assert.match(missing.folder.reason, /상위가 없습니다/);
  assert.ok(!fs.existsSync(path.join(root, 'no-drive')), '동기화 드라이브가 없으면 폴더를 만들지 않는다');

  const statusFile = path.join(dataDir, 'todo-connector-status.json');
  await run();
  const steady = fs.statSync(statusFile).mtimeMs;
  assert.equal((await run()).folder.status, 'unchanged');
  assert.equal(fs.statSync(statusFile).mtimeMs, steady, '바뀐 것이 없으면 상태 파일을 다시 쓰지 않는다');

  fs.writeFileSync(source, '{ broken');
  assert.equal((await run()).status, 'invalid');
  fs.writeFileSync(source, '﻿' + JSON.stringify(changed));
  const recovered = await run();
  assert.equal(recovered.status, 'ok', 'BOM이 붙은 파일도 읽는다');
  assert.equal(recovered.folder.status, 'unchanged');
  assert.equal(JSON.parse(fs.readFileSync(statusFile, 'utf8')).status, 'ok', '같은 내용으로 돌아와도 invalid에 머물지 않는다');

  fs.writeFileSync(path.join(root, 'broken.json'), '{ not json');
  const isolated = await publishTodo({ sourcePath: source, dataDir, cloudFolder: folder, settingsPath: path.join(root, 'broken.json'), force: true });
  assert.equal(isolated.folder.status, 'written', 'Worker 설정이 깨져도 폴더 내보내기는 돈다');
  assert.equal(isolated.worker.status, 'error');

  assert.deepEqual(await publishTodo({ sourcePath: source, dataDir, settingsPath }), { folder: { status: 'unconfigured' }, worker: { status: 'unconfigured' } }, '둘 다 설정이 없으면 파일도 읽지 않는다');
});

test('Worker로 올리기: 같은 내용은 건너뛰고, 주소가 바뀌거나 앞서 실패했으면 다시 올린다', async () => {
  const root = tempDir('todo-push-');
  const source = path.join(root, 'priorities.json');
  const dataDir = path.join(root, 'data');
  const settingsPath = path.join(root, 'todo-connector.json');
  fs.writeFileSync(source, JSON.stringify(sampleTodo()));
  const e = env();
  let calls = 0;
  let failNext = false;
  const fetchImpl = async (url, init) => {
    calls++;
    if (failNext) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    return worker.fetch(new Request(url, init), e);
  };
  const writeSettings = url => fs.writeFileSync(settingsPath, JSON.stringify({ enabled: true, url, pushKey: PUSH_KEY }));
  const run = () => publishTodo({ sourcePath: source, dataDir, settingsPath, fetchImpl });

  writeSettings('https://a.example');
  assert.equal((await run()).worker.status, 'pushed');
  assert.ok(e.TODO.map.has('widget-todo'));
  assert.equal((await run()).worker.status, 'unchanged');
  assert.equal(calls, 1);
  writeSettings('https://b.example');
  assert.equal((await run()).worker.status, 'pushed', '주소가 바뀌면 다시 올린다');
  assert.equal(calls, 2);

  const changed = sampleTodo();
  changed.summary = '바뀐 요약';
  fs.writeFileSync(source, JSON.stringify(changed));
  failNext = true;
  const failed = await run();
  assert.equal(failed.status, 'error');
  assert.equal(failed.worker.httpStatus, 401);
  failNext = false;
  assert.equal((await run()).worker.status, 'pushed', '실패한 내용은 다음 주기에 다시 올린다');

  fs.writeFileSync(settingsPath, JSON.stringify({ enabled: true, url: 'http://remote.example', pushKey: PUSH_KEY }));
  const plain = await run();
  assert.equal(plain.worker.status, 'error');
  assert.match(plain.worker.reason, /https여야/, '쓰기 키를 평문 주소로 보내지 않는다');
  fs.writeFileSync(settingsPath, JSON.stringify({ enabled: false }));
  assert.equal((await run()).worker.status, 'disabled');
});

test('요청함 처리 결과(processedRequests) 내보내기 및 folderHash/workerHash 분리 검증', async () => {
  const root = tempDir('todo-processed-');
  const source = path.join(root, 'priorities.json');
  const dataDir = path.join(root, 'data');
  const drive = path.join(root, 'drive');
  const folder = path.join(drive, 'ADE Next');
  const settingsPath = path.join(root, 'todo-connector.json');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(drive, { recursive: true });
  fs.writeFileSync(source, JSON.stringify(sampleTodo()));
  fs.writeFileSync(settingsPath, JSON.stringify({ enabled: true, url: 'https://todo.example', pushKey: PUSH_KEY }));

  const e = env();
  let workerPuts = 0;
  const fetchImpl = async (url, init) => {
    workerPuts++;
    return worker.fetch(new Request(url, init), e);
  };

  // 최초 내보내기(처리 결과 없음)
  const first = await publishTodo({ sourcePath: source, dataDir, cloudFolder: folder, settingsPath, fetchImpl });
  assert.equal(first.folder.status, 'written');
  assert.equal(first.worker.status, 'pushed');
  assert.equal(workerPuts, 1);
  const firstJson = JSON.parse(fs.readFileSync(path.join(folder, `${EXPORT_NAME}.json`), 'utf8'));
  assert.equal(firstJson.processedRequests, undefined, '처리 이력이 비어 있으면 필드를 생략한다');

  // todo 본문은 그대로이고 processedRequests만 추가(not_found 등) → folder만 다시 쓰고 Worker는 재전송하지 않는다.
  fs.writeFileSync(path.join(dataDir, 'todo-overrides.json'), JSON.stringify({
    schemaVersion: 1,
    processedRequests: [
      { id: 'req-1', op: 'complete', status: 'not_found', appliedAt: '2026-12-11T11:00:00+09:00', detail: '현재 목록에서 일치하는 할 일을 찾지 못했습니다.' },
    ],
  }));
  const second = await publishTodo({ sourcePath: source, dataDir, cloudFolder: folder, settingsPath, fetchImpl });
  assert.equal(second.folder.status, 'written', '처리 결과가 생기면 폴더 파일은 즉시 갱신되어야 한다');
  assert.equal(second.worker.status, 'unchanged', 'todo가 같으면 Worker에는 중복 전송하지 않아야 한다');
  assert.equal(workerPuts, 1);

  const secondJson = JSON.parse(fs.readFileSync(path.join(folder, `${EXPORT_NAME}.json`), 'utf8'));
  assert.equal(secondJson.processedRequests.length, 1);
  assert.equal(secondJson.processedRequests[0].id, 'req-1');
  const secondMd = fs.readFileSync(path.join(folder, `${EXPORT_NAME}.md`), 'utf8');
  assert.match(secondMd, /## 최근 요청함 처리 결과 \(1\)/);
  assert.match(secondMd, /\[대상 없음\] `req-1` \(complete\)/);
});
