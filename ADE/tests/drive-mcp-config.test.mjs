import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  AGY_DRIVE_URL,
  AGY_REDIRECT_URI,
  LOCAL_REDIRECT_URI,
  agyDriveEntry,
  applyDriveMcp,
  checkDriveMcp,
  clientWarnings,
  googleClient,
  loginDriveMcp,
  main,
  parseGoogleClient,
  piDriveEntry,
  upsertTomlTable,
} from '../scripts/configure-drive-mcp.mjs';

const CLIENT_ID = '123456789012-abcdefg.apps.googleusercontent.com';
const SECRET = 'GOCSPX-test-secret-value';
const BOM = String.fromCharCode(0xfeff);
// smol-toml은 프로토타입 없는 객체를 돌려주므로 값만 비교한다.
const plainOf = value => JSON.parse(JSON.stringify(value));
const backups = dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.includes('.bak.')) : [];

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-drive-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mcpRemote = path.join(root, 'mcp-remote', 'proxy.js');
  fs.mkdirSync(path.dirname(mcpRemote), { recursive: true });
  fs.writeFileSync(mcpRemote, '');
  return {
    root,
    paths: {
      adeConfig: path.join(root, 'ade', 'mcp-config.toml'),
      agyConfig: path.join(root, 'gemini', 'mcp_config.json'),
      clientFile: path.join(root, 'auth', 'google-drive-client.json'),
      mcpRemote,
      nodePath: process.execPath,
    },
  };
}

const ADE_TOML = [
  '# ADE 소유 MCP 설정',
  '[mcp_servers.eden-chat]',
  'command = "node.exe"',
  'args = [ "proxy.js", "https://example.com/api/mcp" ]',
  'env_vars = [ "COMSPEC" ]',
  '',
  '# 다음 서버 설명',
  '[mcp_servers.sts2]',
  "command = 'python.exe'",
  '',
].join('\r\n');

test('OAuth 클라이언트 JSON을 읽고 빠진 리디렉션 URI를 알린다', () => {
  const web = parseGoogleClient(BOM + JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: SECRET, redirect_uris: [AGY_REDIRECT_URI] } }));
  assert.equal(web.kind, 'web');
  assert.equal(web.clientId, CLIENT_ID);
  assert.equal(web.clientSecret, SECRET);
  assert.deepEqual(clientWarnings(web), [`승인된 리디렉션 URI에 없습니다: ${LOCAL_REDIRECT_URI}`]);
  const bare = parseGoogleClient(JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: SECRET } }));
  assert.equal(clientWarnings(bare).length, 2);
  const installed = parseGoogleClient(JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: SECRET, redirect_uris: ['http://localhost'] } }));
  assert.match(clientWarnings(installed)[0], /웹 애플리케이션/);
  assert.deepEqual(clientWarnings(googleClient(CLIENT_ID, SECRET)), []);
  assert.throws(() => parseGoogleClient(JSON.stringify({ web: { client_id: 'abc', client_secret: SECRET } })), /클라이언트 ID/);
  assert.throws(() => googleClient(CLIENT_ID, '  '), /보안 비밀/);
  assert.throws(() => googleClient(CLIENT_ID, 'GOCSPX-a' + String.fromCharCode(0x16) + 'b'), /제어 문자/);
  assert.throws(() => parseGoogleClient(`{"client_secret": "${SECRET}" broken`), error => /JSON이 아닙니다/.test(error.message) && !error.message.includes(SECRET));
});

test('Pi(ADE)와 AGY 설정에 Drive를 넣고 다른 항목과 줄바꿈은 그대로 둔다', async t => {
  const { paths } = sandbox(t);
  fs.mkdirSync(path.dirname(paths.adeConfig), { recursive: true });
  fs.writeFileSync(paths.adeConfig, ADE_TOML);
  fs.mkdirSync(path.dirname(paths.agyConfig), { recursive: true });
  fs.writeFileSync(paths.agyConfig, JSON.stringify({ mcpServers: { ade: { command: 'node', timeoutSeconds: -1 } } }, null, 2));
  const client = parseGoogleClient(JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: SECRET, redirect_uris: [AGY_REDIRECT_URI, LOCAL_REDIRECT_URI] } }));

  const first = applyDriveMcp({ client, paths, now: new Date('2026-12-11T00:00:00Z') });
  assert.equal(first.secret.status, 'written');
  assert.equal(first.ade.status, 'added');
  assert.equal(first.agy.status, 'added');
  assert.ok(first.ade.backup && fs.existsSync(first.ade.backup));
  assert.ok(first.agy.backup && fs.existsSync(first.agy.backup));
  assert.deepEqual(first.warnings, []);

  const toml = fs.readFileSync(paths.adeConfig, 'utf8');
  assert.ok(toml.startsWith(ADE_TOML), '기존 글은 한 글자도 바뀌지 않는다');
  assert.ok(!/[^\r]\n/.test(toml), 'CRLF 파일에 LF만 있는 줄이 생기면 안 된다');
  const parsed = plainOf(parseToml(toml).mcp_servers);
  assert.deepEqual(parsed.google_drive, piDriveEntry(paths));
  assert.deepEqual(parsed['eden-chat'], { command: 'node.exe', args: ['proxy.js', 'https://example.com/api/mcp'], env_vars: ['COMSPEC'] });
  assert.deepEqual(parsed.sts2, { command: 'python.exe' });
  for (const arg of ['@' + paths.clientFile, 'access_type=offline', '--auth-timeout']) assert.ok(parsed.google_drive.args.includes(arg), arg);

  const agy = JSON.parse(fs.readFileSync(paths.agyConfig, 'utf8'));
  assert.deepEqual(agy.mcpServers.ade, { command: 'node', timeoutSeconds: -1 });
  assert.deepEqual(agy.mcpServers.drive, { serverUrl: AGY_DRIVE_URL, oauth: { clientId: CLIENT_ID, clientSecret: SECRET } });
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.clientFile, 'utf8')), { client_id: CLIENT_ID, client_secret: SECRET });

  const backupCount = backups(path.dirname(paths.adeConfig)).length + backups(path.dirname(paths.agyConfig)).length;
  const second = applyDriveMcp({ client, paths, now: new Date('2026-12-11T00:01:00Z') });
  assert.deepEqual([second.secret.status, second.ade.status, second.agy.status], ['unchanged', 'unchanged', 'unchanged']);
  assert.equal(backups(path.dirname(paths.adeConfig)).length + backups(path.dirname(paths.agyConfig)).length, backupCount);
  assert.deepEqual(checkDriveMcp({ paths }), { mcpRemote: true, clientId: CLIENT_ID, clientError: null, ade: 'current', agy: 'current' });
});

test('이미 있는 Drive 표는 하위 표까지 바꾸고 나머지 줄은 줄바꿈까지 그대로 둔다', () => {
  const entry = piDriveEntry({ nodePath: 'node.exe', mcpRemote: 'proxy.js', clientFile: 'client.json' });
  const head = '[mcp_servers.first]\r\ncommand = "a.exe"\n\n';
  const tail = '# 뒤 서버\r\n[mcp_servers.after]\ncommand = "after.exe"\r\n';
  const text = head + '[ mcp_servers.google_drive ] # 예전 항목\r\ncommand = "old.exe"\r\n\r\n[mcp_servers.google_drive.env]\r\nFOO = "1"\r\n\r\n' + tail;
  const next = upsertTomlTable(text, 'google_drive', entry);
  assert.ok(next.startsWith(head));
  assert.ok(next.endsWith(tail));
  assert.ok(!next.includes('FOO'));
  assert.deepEqual(plainOf(parseToml(next).mcp_servers), { first: { command: 'a.exe' }, google_drive: entry, after: { command: 'after.exe' } });
  assert.throws(() => upsertTomlTable('[mcp_servers."google_drive"]\ncommand = "x"\n', 'google_drive', entry), /파일은 그대로 둠/);
});

test('AGY의 예전 명령형 drive 항목은 원격 주소 항목으로 바뀐다', () => {
  const next = agyDriveEntry({ command: 'npx', args: ['x'], disabled: true, timeoutSeconds: 60, oauth: { scopes: ['a'] } }, googleClient(CLIENT_ID, SECRET));
  assert.deepEqual(next, { timeoutSeconds: 60, serverUrl: AGY_DRIVE_URL, oauth: { scopes: ['a'], clientId: CLIENT_ID, clientSecret: SECRET } });
});

test('기존 설정을 읽지 못하거나 mcp-remote가 없으면 아무것도 쓰지 않는다', async t => {
  const { paths } = sandbox(t);
  const client = googleClient(CLIENT_ID, SECRET);
  fs.mkdirSync(path.dirname(paths.agyConfig), { recursive: true });
  fs.writeFileSync(paths.agyConfig, `{ "mcpServers": { "drive": { "oauth": { "clientSecret": "${SECRET}" } } broken`);
  assert.throws(() => applyDriveMcp({ client, paths }), error => /JSON이 아닙니다/.test(error.message) && !error.message.includes(SECRET));
  assert.equal(fs.existsSync(paths.clientFile), false);
  assert.equal(fs.existsSync(paths.adeConfig), false);
  assert.match(checkDriveMcp({ paths }).agy, /^unreadable/);
  assert.ok(!checkDriveMcp({ paths }).agy.includes(SECRET));

  fs.writeFileSync(paths.agyConfig, '{}');
  fs.mkdirSync(path.dirname(paths.adeConfig), { recursive: true });
  fs.writeFileSync(paths.adeConfig, '[mcp_servers.x\ncommand = 1\n');
  assert.throws(() => applyDriveMcp({ client, paths }));
  assert.equal(fs.existsSync(paths.clientFile), false);

  fs.rmSync(paths.adeConfig);
  fs.rmSync(paths.mcpRemote);
  assert.throws(() => applyDriveMcp({ client, paths }), /mcp-remote가 없습니다/);
  assert.equal(fs.existsSync(paths.clientFile), false);
  assert.equal(fs.readFileSync(paths.agyConfig, 'utf8'), '{}');
});

test('명령 출력에 보안 비밀이 나오지 않는다', async t => {
  const { paths, root } = sandbox(t);
  const lines = [];
  const log = line => lines.push(String(line));
  assert.equal(await main(['--apply', '--client-id', CLIENT_ID], { paths, log, prompt: async () => SECRET }), 0);
  const file = path.join(root, 'client.json');
  fs.writeFileSync(file, JSON.stringify({ web: { client_id: CLIENT_ID, client_secret: SECRET, redirect_uris: [AGY_REDIRECT_URI, LOCAL_REDIRECT_URI] } }));
  assert.equal(await main(['--apply', '--client', file], { paths, log }), 0);
  assert.equal(await main(['--check'], { paths, log }), 0);
  const output = lines.join('\n');
  assert.ok(!output.includes(SECRET));
  assert.match(output, /Pi\(ADE\) MCP 설정 .*: 등록됨/);
  assert.match(output, /AGY 전역 MCP 설정 .*: 등록됨/);
  assert.match(output, new RegExp(LOCAL_REDIRECT_URI.replace(/[.]/g, '\\.')));
  await assert.rejects(() => main(['--apply'], { paths, log }), /--client/);
  await assert.rejects(() => main(['--apply', '--login'], { paths, log }), /하나만/);
});

test('--login은 Pi 설정에 들어간 명령을 띄워 읽기 도구를 부른다', async t => {
  const { paths, root } = sandbox(t);
  const seen = path.join(root, 'seen.json');
  // 가짜 mcp-remote: 받은 인자와 환경을 남기고, 줄 단위 JSON-RPC로 initialize와 list_recent_files에 답한다.
  const fake = path.join(root, 'mcp-remote', 'fake.cjs');
  fs.writeFileSync(fake, `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), comspec: process.env.COMSPEC ?? null }));
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  let i;
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    let result;
    if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } };
    else if (msg.method === 'tools/call') result = { content: [{ type: 'text', text: msg.params.name + ':' + msg.params.arguments.pageSize }] };
    else result = {};
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  }
});
`);
  const loginPaths = { ...paths, mcpRemote: fake };
  await assert.rejects(() => loginDriveMcp({ paths: loginPaths }), /--apply/);
  applyDriveMcp({ client: googleClient(CLIENT_ID, SECRET), paths: loginPaths });
  const messages = [];
  assert.deepEqual(await loginDriveMcp({ paths: loginPaths, log: line => messages.push(line), timeoutMs: 10_000 }), { ok: true });
  const recorded = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.deepEqual(recorded.args, piDriveEntry(loginPaths).args.slice(1));
  assert.equal(recorded.comspec, process.env.COMSPEC ?? null);
  assert.match(messages.join('\n'), /로그인/);
});
