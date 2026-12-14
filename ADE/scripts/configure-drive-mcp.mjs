// Google 공식 Drive MCP를 Pi(ADE의 MCP 설정)와 AGY 전역 mcp_config.json에 등록·확인하고, 한 번 로그인해 보는 도우미.
// Claude 쪽은 claude.ai의 Google Drive 커넥터로 붙이므로 여기서 다루지 않는다.
// 사용: node scripts/configure-drive-mcp.mjs [--check]
//       node scripts/configure-drive-mcp.mjs --apply --client <OAuth 클라이언트 JSON>   (또는 --client-id <ID>, 보안 비밀은 숨김 입력)
//       node scripts/configure-drive-mcp.mjs --login
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { DEFAULT_AGY_MCP_CONFIG } from './configure-agy-mcp.mjs';

export const DRIVE_SCOPES = Object.freeze(['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file']);
// ADE의 MCP 클라이언트는 폼 elicitation을 지원하지 않으므로, Google이 그런 호스트용으로 둔 주소를 쓴다.
export const PI_DRIVE_URL = 'https://drivemcp.googleapis.com/mcp/v1self';
export const AGY_DRIVE_URL = 'https://drivemcp.googleapis.com/mcp/v1';
export const CALLBACK_PORT = 39217;
export const LOCAL_REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}/oauth/callback`;
export const AGY_REDIRECT_URI = 'https://antigravity.google/oauth-callback';
export const ADE_ENTRY = 'google_drive';
export const AGY_ENTRY = 'drive';
export const DEFAULT_CLIENT_FILE = path.join(os.homedir(), '.mcp-auth', 'google-drive-client.json');
export const DEFAULT_MCP_REMOTE = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', 'mcp-remote', 'dist', 'proxy.js');

export async function defaultPaths() {
  const { resolveSettings } = await import('../src/settings.mjs');
  return {
    adeConfig: resolveSettings().mcpConfigPath,
    agyConfig: DEFAULT_AGY_MCP_CONFIG,
    clientFile: DEFAULT_CLIENT_FILE,
    mcpRemote: DEFAULT_MCP_REMOTE,
    nodePath: process.execPath,
  };
}

const BOM = String.fromCharCode(0xfeff);
const withoutBom = text => String(text).startsWith(BOM) ? String(text).slice(1) : String(text);
const readText = file => withoutBom(fs.readFileSync(file, 'utf8'));
// smol-toml은 프로토타입 없는 객체를 돌려주므로 값만 비교한다.
const plain = value => value === undefined ? value : JSON.parse(JSON.stringify(value));
const sameValue = (a, b) => isDeepStrictEqual(plain(a), plain(b));

// V8의 JSON 오류 문구에는 원문 일부가 들어가므로, 보안 비밀이 있을 수 있는 파일은 고정 문구로 알린다.
function parseJsonQuiet(text, what) {
  try { return JSON.parse(withoutBom(text)); }
  catch { throw Error(`${what}이(가) 올바른 JSON이 아닙니다(내용은 표시하지 않음).`); }
}

export function parseGoogleClient(text) {
  const doc = parseJsonQuiet(text, 'OAuth 클라이언트 파일');
  const kind = doc?.web ? 'web' : doc?.installed ? 'installed' : 'plain';
  const body = doc?.web ?? doc?.installed ?? doc;
  return {
    ...googleClient(body?.client_id, body?.client_secret),
    kind,
    redirectUris: Array.isArray(body?.redirect_uris) ? body.redirect_uris : null,
  };
}

export function googleClient(id, secret) {
  const clientId = typeof id === 'string' ? id.trim() : '';
  const clientSecret = typeof secret === 'string' ? secret.trim() : '';
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw Error('클라이언트 ID가 Google OAuth 클라이언트 ID(….apps.googleusercontent.com) 형식이 아닙니다.');
  if (!clientSecret) throw Error('클라이언트 보안 비밀(client_secret)이 비어 있습니다.');
  if (!/^[\x21-\x7e]+$/.test(clientSecret)) throw Error('클라이언트 보안 비밀에 공백이나 제어 문자가 들어 있습니다. 다시 복사해 주세요.');
  return { kind: 'plain', clientId, clientSecret, redirectUris: null };
}

export function clientWarnings(client) {
  if (client.kind === 'installed') return ['데스크톱 앱 클라이언트입니다. AGY는 웹 애플리케이션 클라이언트에 등록된 리디렉션 URI가 있어야 로그인됩니다.'];
  if (client.kind !== 'web') return [];
  const registered = client.redirectUris ?? [];
  return [AGY_REDIRECT_URI, LOCAL_REDIRECT_URI]
    .filter(uri => !registered.includes(uri))
    .map(uri => `승인된 리디렉션 URI에 없습니다: ${uri}`);
}

export function piDriveEntry({ nodePath, mcpRemote, clientFile }) {
  return {
    command: nodePath,
    args: [
      mcpRemote, PI_DRIVE_URL, String(CALLBACK_PORT),
      '--host', '127.0.0.1',
      '--transport', 'http-only',
      '--static-oauth-client-info', '@' + clientFile,
      '--static-oauth-client-metadata', JSON.stringify({ scope: DRIVE_SCOPES.join(' ') }),
      // 웹 애플리케이션 클라이언트는 기본이 온라인 접근이라, 이 두 값이 없으면 갱신 토큰을 받지 못해 한 시간마다 다시 로그인한다.
      '--authorize-param', 'access_type=offline',
      '--authorize-param', 'prompt=consent',
      // mcp-remote는 로그인 창의 응답을 기본 30초만 기다린다.
      '--auth-timeout', '300',
    ],
    // 같은 mcp-remote를 쓰는 eden-chat 항목처럼, 로그인 창을 여는 셸을 찾도록 넘긴다.
    env_vars: ['COMSPEC'],
    startup_timeout_sec: 120,
  };
}

export function agyDriveEntry(previous, client) {
  const prev = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
  // 예전에 명령형(stdio)으로 넣은 항목이면 그 키를 남기지 않는다.
  const { command, args, url, httpUrl, disabled, ...rest } = prev;
  const prevOauth = prev.oauth && typeof prev.oauth === 'object' && !Array.isArray(prev.oauth) ? prev.oauth : {};
  return { ...rest, serverUrl: AGY_DRIVE_URL, oauth: { ...prevOauth, clientId: client.clientId, clientSecret: client.clientSecret } };
}

const tomlString = value => JSON.stringify(String(value));

export function renderTomlTable(name, entry, eol = '\n') {
  return [
    `[mcp_servers.${name}]`,
    `command = ${tomlString(entry.command)}`,
    `args = [ ${entry.args.map(tomlString).join(', ')} ]`,
    `env_vars = [ ${entry.env_vars.map(tomlString).join(', ')} ]`,
    `startup_timeout_sec = ${entry.startup_timeout_sec}`,
  ].join(eol) + eol;
}

// 표 하나만 바꾸고 나머지 글(주석, 줄마다의 줄바꿈, 다른 서버)은 한 글자도 건드리지 않는다. 결과는 다시 읽어 확인한다.
export function upsertTomlTable(text, name, entry) {
  const parts = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const content = part => part.replace(/\r?\n$/, '');
  const ownHeader = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${name}\\s*\\]\\s*(#.*)?$`);
  const ownSubtable = new RegExp(`^\\s*\\[\\[?\\s*mcp_servers\\s*\\.\\s*${name}\\s*\\.`);
  const start = parts.findIndex(part => ownHeader.test(content(part)));
  const eolOf = part => part?.endsWith('\r\n') ? '\r\n' : '\n';
  let next;
  if (start === -1) {
    const eol = eolOf(parts[0]);
    const base = text && !text.endsWith('\n') ? text + eol : text;
    next = base + (base.trim() ? eol : '') + renderTomlTable(name, entry, eol);
  } else {
    let end = start + 1;
    while (end < parts.length) {
      const line = content(parts[end]).trim();
      if (line.startsWith('[') && !ownSubtable.test(line)) break;
      end++;
    }
    while (end > start + 1 && /^\s*(#.*)?$/.test(content(parts[end - 1]))) end--;
    next = parts.slice(0, start).join('') + renderTomlTable(name, entry, eolOf(parts[start])) + parts.slice(end).join('');
  }
  const header = `[mcp_servers.${name}]`;
  const before = text.trim() ? parseToml(text) : {};
  let after;
  try { after = parseToml(next); } catch (error) { throw Error(`고친 TOML을 다시 읽지 못했습니다(파일은 그대로 둠): ${error.message}`); }
  if (!sameValue(after.mcp_servers?.[name], entry)) throw Error(`고친 TOML의 ${header} 내용이 예상과 다릅니다(파일은 그대로 둠). 표 이름을 따옴표로 쓰거나 하위 표를 떨어뜨려 두었는지 확인하세요.`);
  const others = doc => {
    const copy = plain(doc);
    if (copy.mcp_servers) delete copy.mcp_servers[name];
    if (copy.mcp_servers && !Object.keys(copy.mcp_servers).length) delete copy.mcp_servers;
    return copy;
  };
  if (!sameValue(others(before), others(after))) throw Error(`고친 TOML에서 ${header} 밖의 내용이 바뀌었습니다(파일은 그대로 둠).`);
  return next;
}

function readJsonObject(file) {
  if (!fs.existsSync(file)) return { exists: false, doc: {} };
  const raw = readText(file);
  if (!raw.trim()) return { exists: true, doc: {} };
  const doc = parseJsonQuiet(raw, file);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw Error(`${file}의 최상위가 JSON 객체가 아닙니다.`);
  if (doc.mcpServers !== undefined && (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers))) throw Error(`${file}의 mcpServers가 객체가 아닙니다.`);
  return { exists: true, doc };
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// 실행 중인 ADE·AGY나 백신이 파일을 잠깐 잡고 있으면 이름 바꾸기가 EPERM·EBUSY로 실패하므로 몇 번 다시 해 본다.
function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, text, mode ? { encoding: 'utf8', mode } : 'utf8');
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temp, file); break; }
      catch (error) {
        if (attempt >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        pause(50 * (attempt + 1));
      }
    }
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function backup(file, stamp) {
  const target = `${file}.bak.${stamp}`;
  fs.copyFileSync(file, target);
  return target;
}

// 모든 파일을 먼저 읽고 바꿀 내용을 만든 뒤에 쓴다. 기존 설정을 읽지 못하면 아무것도 쓰지 않는다.
export function planDriveMcp({ client, paths }) {
  const secretDoc = JSON.stringify({ client_id: client.clientId, client_secret: client.clientSecret }, null, 2) + '\n';
  const secretChanged = !fs.existsSync(paths.clientFile) || readText(paths.clientFile) !== secretDoc;

  const piEntry = piDriveEntry(paths);
  const adeExists = fs.existsSync(paths.adeConfig);
  const adeText = adeExists ? readText(paths.adeConfig) : '';
  const adeBefore = adeText.trim() ? parseToml(adeText).mcp_servers?.[ADE_ENTRY] : undefined;
  const adeNext = sameValue(adeBefore, piEntry) ? null : upsertTomlTable(adeText, ADE_ENTRY, piEntry);

  const agy = readJsonObject(paths.agyConfig);
  const agyBefore = agy.doc.mcpServers?.[AGY_ENTRY];
  const agyEntry = agyDriveEntry(agyBefore, client);
  const agyNext = sameValue(agyBefore, agyEntry)
    ? null
    : JSON.stringify({ ...agy.doc, mcpServers: { ...(agy.doc.mcpServers ?? {}), [AGY_ENTRY]: agyEntry } }, null, 2) + '\n';

  return {
    secret: { file: paths.clientFile, text: secretChanged ? secretDoc : null },
    ade: { file: paths.adeConfig, exists: adeExists, added: adeBefore === undefined, text: adeNext },
    agy: { file: paths.agyConfig, exists: agy.exists, added: agyBefore === undefined, text: agyNext },
  };
}

export function applyDriveMcp({ client, paths, now = new Date() }) {
  if (!fs.existsSync(paths.mcpRemote)) throw Error(`mcp-remote가 없습니다: ${paths.mcpRemote}\n설치: npm install -g mcp-remote`);
  const plan = planDriveMcp({ client, paths });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const written = [];
  const outcome = step => {
    if (step.text === null) return { file: step.file, status: 'unchanged', backup: null };
    const saved = step.exists ? backup(step.file, stamp) : null;
    writeAtomic(step.file, step.text);
    written.push(step.file);
    return { file: step.file, status: step.added ? 'added' : 'updated', backup: saved };
  };
  try {
    let secret = { file: plan.secret.file, status: 'unchanged' };
    if (plan.secret.text !== null) {
      writeAtomic(plan.secret.file, plan.secret.text, 0o600);
      written.push(plan.secret.file);
      secret = { file: plan.secret.file, status: 'written' };
    }
    const ade = outcome(plan.ade);
    const agy = outcome(plan.agy);
    return { secret, ade, agy, warnings: clientWarnings(client) };
  } catch (error) {
    throw Error(`${error.message}\n여기까지 반영됨: ${written.join(', ') || '없음'}. 원인을 없앤 뒤 --apply를 다시 실행하면 나머지를 씁니다.`);
  }
}

export function configuredPiEntry(paths) {
  if (!fs.existsSync(paths.adeConfig)) return undefined;
  return plain(parseToml(readText(paths.adeConfig)).mcp_servers?.[ADE_ENTRY]);
}

export function checkDriveMcp({ paths }) {
  let client = null, clientError = null;
  if (fs.existsSync(paths.clientFile)) {
    try { const doc = parseJsonQuiet(readText(paths.clientFile), 'OAuth 클라이언트 파일'); client = googleClient(doc.client_id, doc.client_secret); }
    catch (error) { clientError = error.message; }
  }
  let ade = 'absent';
  try {
    if (!fs.existsSync(paths.adeConfig)) ade = 'no-file';
    else {
      const current = configuredPiEntry(paths);
      ade = current === undefined ? 'absent' : sameValue(current, piDriveEntry(paths)) ? 'current' : 'stale';
    }
  } catch (error) { ade = 'unreadable: ' + error.message; }
  let agy = 'absent';
  try {
    const current = readJsonObject(paths.agyConfig).doc.mcpServers?.[AGY_ENTRY];
    if (current !== undefined) agy = client && sameValue(current, agyDriveEntry(current, client)) ? 'current' : 'stale';
  } catch (error) { agy = 'unreadable: ' + error.message; }
  return { mcpRemote: fs.existsSync(paths.mcpRemote), clientId: client?.clientId ?? null, clientError, ade, agy };
}

// Pi의 MCP 설정에 들어 있는 명령을 ADE와 같은 환경으로 띄워 읽기 도구를 한 번 부른다.
// Drive는 initialize를 열어 두고 도구 호출에서만 로그인을 요구하며, mcp-remote는 그때 로그인을 마친 뒤 같은 호출을 다시 보낸다.
export async function loginDriveMcp({ paths, timeoutMs = 600_000, log = console.log }) {
  if (!fs.existsSync(paths.clientFile)) throw Error(`OAuth 클라이언트 파일이 없습니다: ${paths.clientFile}\n먼저 --apply를 실행하세요.`);
  const entry = configuredPiEntry(paths);
  if (!entry?.command) throw Error(`Pi의 MCP 설정에 ${ADE_ENTRY}가 없습니다: ${paths.adeConfig}\n먼저 --apply를 실행하세요.`);
  if (entry.args?.[0] && !fs.existsSync(entry.args[0])) throw Error(`mcp-remote가 없습니다: ${entry.args[0]}\n설치: npm install -g mcp-remote`);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const passed = Object.fromEntries((entry.env_vars ?? []).filter(key => process.env[key] != null).map(key => [key, process.env[key]]));
  const transport = new StdioClientTransport({ command: entry.command, args: entry.args ?? [], env: { ...getDefaultEnvironment(), ...passed, ...entry.env }, stderr: 'inherit' });
  const client = new Client({ name: 'ade-drive-login', version: '1.0.0' }, { capabilities: {} });
  log('처음이면 브라우저에 Google 로그인 창이 열립니다. Drive를 연결할 계정으로 로그인하고 허용을 누르세요(5분 안에).');
  try {
    await client.connect(transport, { timeout: (entry.startup_timeout_sec ?? 60) * 1000 });
    const result = await client.callTool({ name: 'list_recent_files', arguments: { pageSize: 1, excludeContentSnippets: true } }, undefined, { timeout: timeoutMs });
    if (result.isError) {
      const text = (result.content ?? []).map(part => part.text ?? '').join(' ').slice(0, 300);
      throw Error('Drive가 오류를 돌려줬습니다: ' + text);
    }
    return { ok: true };
  } finally {
    await client.close().catch(() => {});
  }
}

// 붙여 넣는 동안 화면에 보이지 않게 받는다. 숨길 수 없는 창이면 받지 않는다.
async function promptHidden(question) {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw Error('이 창에서는 입력을 숨길 수 없습니다. PowerShell 창에서 실행하거나 --client <JSON 파일>을 쓰세요.');
  }
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error, result) => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', finish);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error); else resolve(result);
    };
    const onEnd = () => finish(Error('입력이 끝났습니다.'));
    const onData = chunk => {
      // 붙여 넣기 표시와 방향키가 보내는 이스케이프 열은 버린다.
      const text = String(chunk).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') return finish(null, value);
        if (ch === '\x03' || ch === '\x04' || ch === '\x1a') return finish(Error('입력을 취소했습니다.'));
        if (ch === '\b' || ch === '\x7f') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('error', finish);
    stdin.resume();
  });
}

function printRedirects(log) {
  log('OAuth 클라이언트(웹 애플리케이션)의 승인된 리디렉션 URI에 둘 다 있어야 합니다:');
  log(`  ${AGY_REDIRECT_URI}`);
  log(`  ${LOCAL_REDIRECT_URI}`);
}

const STATUS_LABEL = { added: '추가', updated: '갱신', unchanged: '그대로', written: '저장' };

export async function main(argv = process.argv.slice(2), { paths: given, log = console.log, prompt = promptHidden } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
      login: { type: 'boolean', default: false },
      client: { type: 'string' },
      'client-id': { type: 'string' },
      'mcp-remote': { type: 'string' },
    },
    strict: true,
  });
  if ([values.check, values.apply, values.login].filter(Boolean).length > 1) throw Error('--check, --apply, --login 중 하나만 쓰세요.');
  const paths = { ...(given ?? await defaultPaths()) };
  if (values['mcp-remote']) paths.mcpRemote = path.resolve(values['mcp-remote']);
  if (values.apply) {
    let client;
    if (values.client) client = parseGoogleClient(fs.readFileSync(path.resolve(values.client), 'utf8'));
    else if (values['client-id']) client = googleClient(values['client-id'], await prompt('클라이언트 보안 비밀(붙여 넣어도 보이지 않습니다): '));
    else throw Error('--apply에는 --client <OAuth 클라이언트 JSON 파일> 또는 --client-id <ID>가 필요합니다.');
    const result = applyDriveMcp({ client, paths });
    log(`OAuth 클라이언트 정보: ${STATUS_LABEL[result.secret.status]} (${result.secret.file})`);
    for (const [label, step] of [['Pi(ADE) MCP 설정', result.ade], ['AGY 전역 MCP 설정', result.agy]]) {
      log(`${label}: ${STATUS_LABEL[step.status]} (${step.file})${step.backup ? `, 기존 백업: ${step.backup}` : ''}`);
    }
    for (const warning of result.warnings) log(`주의: ${warning}`);
    printRedirects(log);
    log('다음: Pi 쪽 로그인은 --login, AGY는 agy에서 /mcp로 drive를 인증합니다.');
    return 0;
  }
  if (values.login) {
    await loginDriveMcp({ paths, log });
    log('로그인 확인: Drive 읽기 도구가 응답했습니다. Pi가 같은 로그인을 씁니다.');
    return 0;
  }
  const state = checkDriveMcp({ paths });
  const label = { current: '등록됨', stale: '다름(--apply로 갱신)', absent: '없음', 'no-file': '설정 파일 없음' };
  log(`mcp-remote: ${state.mcpRemote ? '있음' : `없음(npm install -g mcp-remote) ${paths.mcpRemote}`}`);
  log(`OAuth 클라이언트: ${state.clientId ?? (state.clientError ? `읽지 못함(${state.clientError})` : '없음')}`);
  log(`Pi(ADE) MCP 설정 ${paths.adeConfig}: ${label[state.ade] ?? state.ade}`);
  log(`AGY 전역 MCP 설정 ${paths.agyConfig}: ${label[state.agy] ?? state.agy}`);
  printRedirects(log);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`실패: ${error.message}`); process.exitCode = 1; }
}
