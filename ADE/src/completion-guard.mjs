// 완료 검사: 테스트 약화, 근거 없는 완료 보고, 증거 없는 화면 수정, 원인 없는 실패 보고를 Claude Code·AGY·Pi(ADE)에서 같은 규칙으로 잡는다.
// 규칙과 한계는 문서/의도/완료 검사.md. ADE는 이 파일의 똑같은 사본(ADE/src/completion-guard.mjs)을 쓰고 verify-policy.mjs가 같은지 본다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MAX_STOP_BLOCKS = 2;
export const STATE_DIR = path.join(os.tmpdir(), 'completion-guard');
// 훅 제한(600초) 안에서 기록 대조와 출력까지 끝내도록 등록 명령에는 그보다 짧은 예산을 준다.
const STOP_BUDGET_MS = 540_000;
const DEFAULT_TIMEOUT_S = 300;
const MIN_REASON_CHARS = 10;
const TAIL_CHARS = 2500;

const sha = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const norm = p => path.resolve(String(p)).replace(/\\/g, '/').replace(/(?<!^[A-Za-z]:)\/+$/, '');
const pathKey = p => norm(p).toLowerCase();
const within = (child, parent) => { const c = pathKey(child), p = pathKey(parent); return c === p || c.startsWith(p + '/'); };
const count = (text, re) => (String(text).match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')) || []).length;
const firstLine = text => String(text ?? '').split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
const tail = (text, max = TAIL_CHARS) => { const s = String(text ?? '').replace(/\r/g, ''); return s.length > max ? '…' + s.slice(-max) : s; };
const withoutBom = text => text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

// Pi는 이 모듈을 호스트 프로세스 안에서 부르므로 git은 모두 비동기로 돌려 화면과 통신을 멈추지 않는다.
function exec(file, args, { timeout = 20_000, buffer = false } = {}) {
  return new Promise(resolve => execFile(file, args, { encoding: buffer ? 'buffer' : 'utf8', timeout, maxBuffer: 512 * 1024 * 1024, windowsHide: true },
    (error, stdout) => resolve({ ok: !error, stdout: stdout ?? (buffer ? Buffer.alloc(0) : '') })));
}
const git = (root, args, options) => exec('git', ['-c', 'core.quotepath=false', '-C', root, ...args], options);
// 한글 경로가 8진수로 바뀌지 않게 -z와 quotepath=false로 읽는다.
const gitList = async (root, args) => (await git(root, [...args, '-z'])).stdout.split('\0').filter(Boolean);

// ── 경로와 등록 ─────────────────────────────────────────────────────────────

function findChildFile(parentDir, fileName) {
  try {
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(parentDir, entry.name, fileName);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

function resolveOptionalPath(baseDir, value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  return (path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed)).replace(/\\/g, '/');
}

export function libraryPaths(libraryRoot, env = process.env) {
  const at = (...parts) => path.join(libraryRoot, ...parts).replace(/\\/g, '/');
  const registryFileName = '완료 검사 명령.json';
  const evidenceDirName = '검증 증거';
  const envRegistry = resolveOptionalPath(libraryRoot, env?.ADE_COMPLETION_REGISTRY);
  let registry = envRegistry;
  if (!registry) {
    const discovered = findChildFile(path.join(libraryRoot, 'tools'), registryFileName);
    if (discovered) registry = discovered.replace(/\\/g, '/');
    else if (fs.existsSync(path.join(import.meta.dirname, registryFileName))) registry = path.join(import.meta.dirname, registryFileName).replace(/\\/g, '/');
    else registry = at(registryFileName);
  }
  const registryDir = path.dirname(registry);
  let config = null;
  try { config = JSON.parse(withoutBom(fs.readFileSync(registry, 'utf8'))); } catch {}
  const evidenceRoot =
    resolveOptionalPath(libraryRoot, env?.ADE_COMPLETION_EVIDENCE_ROOT) ||
    resolveOptionalPath(registryDir, config?.evidenceRoot) ||
    findChildFile(libraryRoot, evidenceDirName)?.replace(/\\/g, '/') ||
    at('runtime', evidenceDirName);
  const capture =
    resolveOptionalPath(libraryRoot, env?.ADE_COMPLETION_CAPTURE) ||
    resolveOptionalPath(registryDir, config?.capture) ||
    path.join(registryDir, 'skills', 'ui-capture', 'capture.mjs').replace(/\\/g, '/');
  return { registry, evidenceRoot, capture };
}

export function readRegistry(file) {
  let data;
  try { data = JSON.parse(withoutBom(fs.readFileSync(file, 'utf8'))); } catch { return []; }
  return (Array.isArray(data?.projects) ? data.projects : [])
    .filter(p => typeof p?.path === 'string' && typeof p?.command === 'string' && p.command.trim())
    .map(p => ({ path: norm(p.path), command: p.command.trim(), runDir: norm(path.resolve(p.path, p.cwd || '.')), timeoutSeconds: Number(p.timeoutSeconds) > 0 ? Number(p.timeoutSeconds) : DEFAULT_TIMEOUT_S }));
}

// 찾은 루트만 기억한다. 오래 사는 Pi 호스트에서 나중에 git init한 폴더를 계속 '저장소 아님'으로 보지 않게 한다.
const gitRoots = new Map();
export async function gitRoot(dir) {
  const k = pathKey(dir);
  if (gitRoots.has(k)) return gitRoots.get(k);
  const r = await git(dir, ['rev-parse', '--show-toplevel'], { timeout: 5000 });
  const root = r.ok && r.stdout.trim() ? norm(r.stdout.trim()) : null;
  if (root) gitRoots.set(k, root);
  return root;
}

function existingDir(target) {
  let dir = target;
  try { if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir); } catch { dir = path.dirname(dir); }
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

// 증거 폴더 이름의 규칙. ui-capture의 --evidence도 이 함수를 쓴다: 등록한 프로젝트가 먼저, 다음은 Git 최상위 폴더, 없으면 그 폴더.
export async function projectOf(target, registry = []) {
  const entry = registry.filter(p => within(target, p.path)).sort((a, b) => b.path.length - a.path.length)[0];
  if (entry) return { root: entry.path, name: path.basename(entry.path), entry };
  const dir = existingDir(target);
  const root = (await gitRoot(dir)) || norm(dir);
  return { root, name: path.basename(root), entry: null };
}

// ── 파일 분류 ───────────────────────────────────────────────────────────────

const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.tests?\.ps1$|Tests?\.(cs|java|kt)$/i;
const DOC_EXT = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const CONFIG_EXT = /\.(json|jsonc|json5|ya?ml|toml|ini|cfg|conf|env|lock|xml|csv|tsv|properties)$|(^|\/)\.[\w-]+$/i;
const UI_SCRIPT_EXT = /\.(jsx|tsx|vue|svelte|astro)$/i;
const UI_STYLE_EXT = /\.(css|scss|sass|less|styl)$/i;
const UI_MARKUP_EXT = /\.(html?|xhtml)$/i;
const UI_DIR = /(^|\/)(public|static|web|www|frontend|client|ui|pages|components|views|widgets|layouts)\//i;
const SCRIPT_EXT = /\.([cm]?js|ts|mts|cts)$/i;
const TYPES_ONLY = /\.d\.[cm]?ts$|(^|\/)types?\.[cm]?ts$/i;
const CODE_EXT = /\.([cm]?js|ts|mts|cts|py|go|rs|java|kts?|cs|cpp|cc|c|h|hpp|rb|php|swift|ps1|psm1|sh|bash|bat|cmd|sql|lua|dart|scala|ipynb)$/i;
const SCRIPTISH = /<script\b|\son[a-z]+\s*=|addEventListener|\bfunction\b|=>|\b(?:const|let|var)\s+\w|document\.|window\./i;

export function classifyFile(file, changedText = '') {
  const p = norm(file);
  if (TEST_FILE.test(p)) return 'test';
  if (DOC_EXT.test(p)) return 'doc';
  if (CONFIG_EXT.test(p)) return 'config';
  if (UI_SCRIPT_EXT.test(p)) return 'ui-script';
  if (UI_STYLE_EXT.test(p)) return 'ui-style';
  if (UI_MARKUP_EXT.test(p)) return SCRIPTISH.test(changedText) ? 'ui-script' : 'ui-style';
  if (SCRIPT_EXT.test(p) && UI_DIR.test(p) && !TYPES_ONLY.test(p)) return 'ui-script';
  if (CODE_EXT.test(p)) return 'code';
  return null;
}
const VERIFIED_KINDS = new Set(['code', 'ui-script', 'ui-style', 'test']);
const REGISTRY_KINDS = new Set(['code', 'ui-script', 'test']);

// ── 테스트 약화 ─────────────────────────────────────────────────────────────

// 문자열과 주석 안의 'skip(' 같은 글은 세지 않는다. 왼쪽부터 한 번에 훑어 문자열 안의 '/*'나 주석 안의 따옴표에 휘둘리지 않게 한다. 정규식 리터럴은 풀지 않는 근사다.
const NOISE_PY = /#[^\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const REGEX_PREV_KEYWORDS = new Set(['return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new', 'yield', 'await', 'else', 'do']);

// JS/TS 문자열·주석·정규식 리터럴을 문자 단위로 걷어낸다.
// 정규식 리터럴 안의 따옴표·백틱·/*(/('|`...`|\/\*)/ 등)가 뒤쪽 문자열·템플릿 리터럴 짝을 깨뜨리지 않게 한다.
function stripNoiseJs(src) {
  let out = '', i = 0, prev = 'op';
  const len = src.length, tplStack = [];
  while (i < len) {
    const ch = src[i], next = src[i + 1];
    // 줄 주석
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    // 블록 주석
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      out += ' ';
      continue;
    }
    // 정규식 리터럴(연산자·여는 괄호·제어 키워드 뒤의 /만 정규식으로 본다. JSX 닫는 태그 </tag>는 제외)
    if (ch === '/' && prev === 'op' && src[i - 1] !== '<') {
      let j = i + 1, inClass = false, closed = false;
      while (j < len && src[j] !== '\n' && src[j] !== '\r') {
        const c = src[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) {
        while (j < len && /[a-z]/i.test(src[j])) j++;
        out += '""';
        i = j;
        prev = 'expr';
        continue;
      }
    }
    // 일반 문자열
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len && src[i] !== q && src[i] !== '\n') {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      if (i < len && src[i] === q) i++;
      out += '""';
      prev = 'expr';
      continue;
    }
    // 템플릿 리터럴(${...} 중첩 포함)
    if (ch === '`') {
      i++;
      out += '""';
      while (i < len) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '`') { i++; break; }
        if (src[i] === '$' && src[i + 1] === '{') {
          tplStack.push(0);
          i += 2;
          out += ' ';
          prev = 'op';
          break;
        }
        i++;
      }
      if (!tplStack.length) prev = 'expr';
      continue;
    }
    // 템플릿 ${...} 내부 중괄호 추적
    if (tplStack.length) {
      if (ch === '{') tplStack[tplStack.length - 1]++;
      else if (ch === '}') {
        if (tplStack[tplStack.length - 1] === 0) {
          tplStack.pop();
          i++;
          out += ' ';
          // 닫힌 } 뒤로 템플릿 리터럴 본문 이어서 소비
          while (i < len) {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '`') { i++; prev = 'expr'; break; }
            if (src[i] === '$' && src[i + 1] === '{') {
              tplStack.push(0);
              i += 2;
              prev = 'op';
              break;
            }
            i++;
          }
          continue;
        }
        tplStack[tplStack.length - 1]--;
      }
    }
    // 식별자·키워드
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      out += word;
      prev = REGEX_PREV_KEYWORDS.has(word) ? 'op' : 'expr';
      i = j;
      continue;
    }
    // 숫자
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9A-Za-z._]/.test(src[j])) j++;
      out += src.slice(i, j);
      prev = 'expr';
      i = j;
      continue;
    }
    // 후위 증감(i++ / 2, i-- / 2)과 TS non-null 단언(w! / 2) 뒤의 /는 나눗셈이다.
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (ch === '!' && next !== '=' && prev === 'expr') {
      out += ch;
      i++;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) prev = (ch === ')' || ch === ']' || ch === '}') ? 'expr' : 'op';
    i++;
  }
  return out;
}

export function stripNoise(text, file = '') {
  const s = String(text ?? '');
  if (/\.py$/i.test(file)) return s.replace(NOISE_PY, token => token.startsWith('#') ? ' ' : '""');
  return stripNoiseJs(s);
}

const SKIP_MARK = /\.(?:skip|only|fixme)\s*\(|\bx(?:it|describe|test)\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip|\bpytest\.skip\s*\(|\bt\.skip\s*\(|\b(?:skip|only)\s*:\s*true\b|\[Ignore\b|@Disabled\b|@Ignore\b/g;
const TRIVIAL = [
  /\bassert\s+True\b/g,
  /\bassert(?:\.ok)?\s*\(\s*(?:true|1|!0)\s*\)/g,
  /\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(?:true|1)\s*\)/g,
  /\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/g,
  /\bself\.assertTrue\s*\(\s*True\s*\)/g,
  /\bexpect\s*\(\s*([\w.$]+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/g,
  /\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*([\w.$]+)\s*,\s*\1\s*\)/g,
  /\bself\.assert(?:Equal|Is)\s*\(\s*([\w.]+)\s*,\s*\1\s*\)/g,
];
const ASSERT_JS = /\bassert(?:\.\w+)?\s*\(|\bexpect\s*\(|\.should\b|\bt\.(?:is|not|deepEqual|notDeepEqual|equal|notEqual|true|false|truthy|falsy|throws|throwsAsync|notThrows|like|regex|match|ok|strictEqual|deepStrictEqual|rejects)\s*\(|\b(?:Assert|require)\.\w+\s*\(|\bassert[A-Z]\w*\s*\(/g;
const ASSERT_PY = /^\s*assert\s|\bself\.assert\w*\s*\(|\bpytest\.raises\s*\(/gm;

// 테스트 글 하나의 수치. 턴 시작 때와 지금을 이 수치로 비교한다.
export function testStats(text, file = '') {
  const s = stripNoise(text, file);
  return {
    asserts: /\.py$/i.test(file) ? count(s, ASSERT_PY) : count(s, ASSERT_JS),
    skips: count(s, SKIP_MARK),
    trivial: TRIVIAL.reduce((sum, re) => sum + count(s, re), 0),
  };
}

export function testChange(file, before, after) {
  const a = testStats(before, file), b = testStats(after, file);
  return { assertsBefore: a.asserts, assertsAfter: b.asserts, skipAdded: Math.max(0, b.skips - a.skips), trivialAdded: Math.max(0, b.trivial - a.trivial) };
}

const DELETE_VERB = /(?:^|[\s;&|(])(?:rm|del|erase|rmdir|rd|unlink|Remove-Item|ri|trash)\b|\bgit\s+rm\b|to-recycle-bin\.ps1|\bfs\.(?:rmSync|unlinkSync|rm|unlink)\b|\bos\.remove\b|\bshutil\.rmtree\b/i;
const TEST_TOKEN = /[\w./\\-]*(?:\.(?:test|spec)\.[cm]?[jt]sx?|(?:^|[\\/\s"'])test_\w+\.py|_test\.(?:py|go))(?![\w.])|(?:^|[\s"'=])(?:\.[\\/])?(?:[\w.:-]+[\\/])*(?:tests?|__tests__|specs?)(?:[\\/]|["'\s]|$)/i;

const BLOCK_ADVICE = "테스트가 틀렸다고 판단하면 고치지 말고, 최종 보고의 '테스트 변경 사유:'에 무엇을 왜 바꾸려 했는지 근거와 함께 적고 사용자 판단을 받으세요. 사용자가 요청한 변경이면 그 사실을 적으세요.";

// 편집 직전 검사. 막을 때만 { message }를 돌려준다. 단언 수 감소는 정상 리팩터링에도 생겨 종료 때 사유를 요구하는 쪽으로 넘긴다.
export function preCheck(call) {
  if (!call) return null;
  if (call.kind === 'run') {
    if (DELETE_VERB.test(call.command) && TEST_TOKEN.test(call.command)) return { message: `[완료 검사] 테스트 파일이나 테스트 폴더를 지우는 명령으로 보여 막았습니다: ${call.command.slice(0, 200)}\n${BLOCK_ADVICE}` };
    return null;
  }
  if (classifyFile(call.file) !== 'test') return null;
  let before = '', after = '';
  if (call.pairs?.length) {
    before = call.pairs.map(p => p.before).join('\n');
    after = call.pairs.map(p => p.after).join('\n');
  } else if (typeof call.content === 'string') {
    before = readText(call.file);
    if (before === null) return null;
    after = call.content;
  } else return null;
  const change = testChange(call.file, before, after);
  const reasons = [];
  if (change.skipAdded) reasons.push(`skip·only 표시 ${change.skipAdded}개 추가`);
  if (change.trivialAdded) reasons.push(`항상 참인 단언 ${change.trivialAdded}개 추가`);
  if (typeof call.content === 'string' && change.assertsBefore > 0 && change.assertsAfter === 0) reasons.push(`단언 ${change.assertsBefore}개가 든 테스트 파일을 비움`);
  if (!reasons.length) return null;
  return { message: `[완료 검사] 기존 테스트를 약화하는 편집으로 보여 막았습니다(${path.basename(call.file)}: ${reasons.join(', ')}).\n${BLOCK_ADVICE}` };
}

// ── 명령 결과 ───────────────────────────────────────────────────────────────

const INSPECT = /^(?:git\s+(?:status|diff|log|show|add|commit|branch|rev-parse|ls-files|blame|stash|remote|config|fetch|restore\s+--staged|tag|grep)|ag|ack|fd|xargs(?:\s+-\S+)*\s+(?:rg|e?f?grep)|ls|dir|cat|type|head|tail|less|more|wc|pwd|cd|pushd|popd|echo|printf|rg|grep|egrep|fgrep|findstr|find|tree|which|where(?:\.exe)?|stat|file|diff|fc|cmp|sleep|true|false|:|date|whoami|hostname|env|set|export|mkdir|md|touch|cp|copy|xcopy|robocopy|mv|move|chmod|Get-Content|gc|Get-ChildItem|gci|Get-Item|Select-String|sls|Test-Path|Write-Host|Write-Output|Set-Location|sl|Resolve-Path|Get-Location|Measure-Object|Get-Command|Out-Null|Select-Object|Sort-Object|Format-\w+|Where-Object|ForEach-Object|New-Item|Copy-Item|Move-Item|Rename-Item|Start-Sleep|Get-Date|Compare-Object|\$[\w:]+\s*=|%|\?)(?=\s|$)/i;
const TEST_RUNNER = /^(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+|bunx\s+)?(?:npm\s+(?:run\s+)?(?:test|t|check|lint|typecheck|build|verify)(?:[:\s]|$)|pnpm\s+(?:run\s+)?(?:test|check|lint|build)\b|yarn\s+(?:run\s+)?(?:test|check|lint|build)\b|node(?:\.exe)?\s+(?:--[\w-]+(?:=\S+)?\s+)*--(?:test|check)\b|node(?:\.exe)?\s+\S*(?:\.test\.[cm]?js|verify[\w-]*\.[cm]?js)\b|jest\b|vitest\b|mocha\b|ava\b|playwright\s+test\b|tsc\b|eslint\b|pytest\b|py(?:thon\d?(?:\.exe)?)?\s+-m\s+(?:pytest|unittest)\b|go\s+(?:test|vet|build)\b|cargo\s+(?:test|check|build|clippy)\b|dotnet\s+(?:test|build)\b|mvn\b|\.?\/?gradlew?\b|deno\s+(?:test|check)\b|bun\s+test\b|ruff\b|mypy\b|Invoke-Pester\b)/i;
// 종료 코드를 0으로 덮는 형태. 덮어도 0이 아닌 코드가 오면 그것은 믿는다.
const MASKED = /\|\|\s*(?:true|exit\s+0|:|echo\b|Write-\w+)|;\s*(?:exit\s+0|true)\s*$|;\s*(?:echo|Write-Host|Write-Output)\b[^;&|]*$|\$LASTEXITCODE|\$\?|exit\s+\/b\s+0|\|\s*(?:tail|head|Select-Object|select|findstr|grep|rg|sls|Select-String|Out-String|more|tee|sort|wc)\b/i;
const FAIL_SIG = /ℹ fail [1-9]|# fail [1-9]|\bTests?:\s+[1-9]\d* failed|\b[1-9]\d* (?:failed|failing)\b|^\s*FAIL\b|npm ERR!|npm error\b|AssertionError|Traceback \(most recent call last\)|\berror TS\d{3,}|^\s*✖|^not ok \d+|panicked at|BUILD FAILED|Command exited with code [1-9]/im;
const SUCCESS_SIG = /ℹ fail 0\b|# fail 0\b|\bTests?:\s+\d+ passed(?![^\n]*failed)|^\s*\d+ passed\b(?![^\n]*failed)|\bAll tests passed\b|^OK(?: \(\d+ tests?\))?\s*$|^ok \d+/im;

// 같은 원인·패턴을 찾는 내용 검색. 파이프 뒤의 grep은 출력 거르기라 치지 않고, 파일 목록(Get-ChildItem, find, git ls-files)에 이어 붙인 내용 검색만 인정한다.
const SEARCH_CMD = /^(?:rg|grep|egrep|fgrep|findstr|ag|ack|git\s+grep|Select-String|sls)\b|^find\b.*-exec\s+(?:rg|e?f?grep)\b/i;
const LISTING = /^(?:Get-ChildItem|gci|ls|dir|Get-Item|find|fd|git\s+ls-files)\b/i;
const PIPED_SEARCH = /^(?:rg|grep|egrep|fgrep|findstr|Select-String|sls|xargs(?:\s+-\S+)*\s+(?:rg|e?f?grep))\b/i;

// 따옴표 안(여러 줄 커밋 메시지 등)과 heredoc 본문은 명령이 아니므로 지운 뒤에 나눈다. git -C 경로 같은 앞 옵션은 떼고 본다.
const segmentOf = s => s.trim().replace(/^(?:&\s*)?/, '').replace(/^(?:\w+=\S+\s+)+/, '').replace(/^git\s+(?:-[cC]\s+\S+\s+)+/, 'git ');
const shellPipelines = command => String(command)
  .replace(/\r\n?/g, '\n')
  .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=[ \t]*(?:\n|$))/g, ' <<HEREDOC $3')
  .replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, '""')
  .split(/&&|\|\||[;\n]/).map(pipeline => pipeline.split('|').map(segmentOf).filter(s => s && s !== '""')).filter(pipeline => pipeline.length);
const shellSegments = command => shellPipelines(command).flat();

// 파일을 쓰는 셸 명령. 쓰기 명령이 끝날 때마다 실제로 바뀐 파일을 편집으로 기록하고, 쓰기만 하는 조각은 검증 실행으로 치지 않는다.
// sed·perl의 -i는 대소문자를 가린다(perl -Ilib는 쓰기가 아니다).
const INPLACE = /^sed\b.*\s(?:-[a-zA-Z]*i(?:\.\w+)?(?=\s)|--in-place)|^perl\b.*\s-[pnle]*i(?:\.\w+)?(?=\s)/;
const WRITE_CMD = /^(?:Set-Content|sc|Add-Content|ac|Out-File|tee|patch|git\s+(?:apply|checkout|restore(?!\s+--staged))|cp|copy|xcopy|robocopy|mv|move|ren|rename|Copy-Item|Move-Item|New-Item|Rename-Item)\b/i;
const REDIRECT = /(?:^|[^<>&|2-9])>>?\s*(?!&|\$null\b|\/dev\/null\b|nul\b)[^\s&|;]/i;
const INLINE_SCRIPT = /^(?:node|deno|bun)(?:\.exe)?\s+(?:-e|--eval|-p|--print|eval)\b|^py(?:thon\d?)?(?:\.exe)?\s+-c\b|^(?:pwsh|powershell)(?:\.exe)?\b.*\s-(?:c|Command)\b/i;
const HEREDOC_SCRIPT = /^(?:py(?:thon\d?)?|node|deno|bun)(?:\.exe)?(?:\s+-\S+)*\s*(?:-\s*)?<<HEREDOC\b/i;
const WRITE_SCRIPT = /\bwriteFile(?:Sync)?\b|\bappendFile(?:Sync)?\b|\.write_(?:text|bytes)\(|\bopen\([^)]*['"][wax]\+?b?['"]|\bmode\s*=\s*['"][wax]|WriteAll(?:Text|Lines)|Set-Content|Add-Content|Out-File|Bun\.write|\bsub\s*\(/i;
const writesFile = (segment, inlineWrites) => INPLACE.test(segment) || WRITE_CMD.test(segment) || REDIRECT.test(segment) || (inlineWrites && (INLINE_SCRIPT.test(segment) || HEREDOC_SCRIPT.test(segment)));

export function analyzeRun(command, { exitCode = null, output = '', failed = false } = {}) {
  const segments = shellSegments(command);
  // 따옴표와 heredoc 본문을 치환한 단일 segments 배열을 쓰므로 따옴표 안 세미콜론과 순번이 어긋나지 않는다.
  const inlineWrites = WRITE_SCRIPT.test(command) && segments.some(s => INLINE_SCRIPT.test(s) || HEREDOC_SCRIPT.test(s));
  const writes = segments.map(s => writesFile(s, inlineWrites));
  const write = writes.some(Boolean);
  const running = segments.map((s, i) => !INSPECT.test(s) && !INPLACE.test(s) && !WRITE_CMD.test(s) && !(inlineWrites && (INLINE_SCRIPT.test(s) || HEREDOC_SCRIPT.test(s))) ? i : -1).filter(i => i >= 0);
  const verify = running.length > 0;
  // 한 명령 안에서 마지막 쓰기 뒤에 실행이 있으면(sed -i … && node check.mjs) 바뀐 파일을 그 실행보다 앞에 둔다.
  const writeFirst = write && running.length > 0 && running.at(-1) > writes.lastIndexOf(true);
  const test = segments.some(s => TEST_RUNNER.test(s));
  const masked = MASKED.test(command);
  const search = shellPipelines(command).some(([first, ...rest]) => SEARCH_CMD.test(first) || (LISTING.test(first) && rest.some(s => PIPED_SEARCH.test(s))));
  let ok;
  if (failed && !masked) ok = false;
  else if (Number.isInteger(exitCode) && (exitCode !== 0 || !masked)) ok = exitCode === 0;
  else if (FAIL_SIG.test(output)) ok = false;
  else if (SUCCESS_SIG.test(output)) ok = true;
  else ok = failed ? false : null;
  return { verify, test, masked, ok, search, write, writeFirst };
}

// 명령 결과 글에서 종료 코드를 찾는다: ADE terminal의 상태 줄, Claude 실패 이벤트, AGY 결과 글.
export function exitCodeFrom(text) {
  const s = String(text ?? '');
  const status = /\[terminal status\]\s*(\{[^\n]*\})/.exec(s);
  if (status) { try { const v = JSON.parse(status[1]); if (Number.isInteger(v.exitCode)) return v.exitCode; if (v.isError) return 1; } catch {} }
  const m = /Command exited with code (-?\d+)|^Exit code (-?\d+)/m.exec(s);
  return m ? Number(m[1] ?? m[2]) : null;
}

// ── 최종 답 읽기 ────────────────────────────────────────────────────────────

const FAIL_WORDS = /실패|오류가?\s*(?:남|있|발생|납니|났)|못\s*했|못했|하지\s*못|못\s*함|안\s*됩니다|안\s*됨|되지\s*않|작동하지\s*않|동작하지\s*않|통과하지\s*못|미확인|미완료|막혔|불가능|\bfail(?:ed|s|ing|ure)?\b|\bunable\b|\bcould ?n[o']t\b|\bnot (?:verified|working|done)\b/i;
const NEGATED = /(?:실패|오류|에러|fail(?:ed|ures?|s)?|errors?)[^.\n]{0,12}?(?:없|\b0\b|zero|none)|\b0\s*(?:건|개|회)?\s*(?:실패|fail(?:ed|ures?|s)?)|no (?:failures?|errors?)|without (?:errors?|failures?)/gi;
const UNVERIFIED = /미확인|확인하지\s*(?:는\s*)?(?:못|않)|검증하지\s*(?:는\s*)?(?:못|않)|실행하지\s*(?:는\s*)?(?:못|않)|돌리지\s*(?:는\s*)?(?:못|않)|\bnot (?:verified|run|tested)\b|\bunverified\b|\buntested\b/i;
const CAUSE = /원인|이유|때문|근거|\bcause\b|\bbecause\b|\breason\b/i;
const NEXT = /다음\s*(?:단계|할|에|으로|작업|조치|세션)|남은\s*(?:조치|일|작업|것|과제)|할\s*일|후속|\bnext steps?\b|\bfollow-?up\b|\bto ?do\b/i;
// 결론에서 작업 자체가 실패했다고 말하는 표현. "추가되지 않고"처럼 고친 동작을 설명하는 부정문이나 "login failed" 같은 버그 설명은 뺀다.
const DECLARE_FAIL = /실패했(?!던)|실패합니다|실패함|실패입니다|실패로\s*끝|하지\s*못했|하지\s*못함|못\s*했습니다|못했습니다|못\s*했다|못했다|끝내지\s*못|미완료|막혔습니다|막혔다|중단했|\b(?:I|we)\s+(?:could ?n[o']t|was unable|were unable|failed to)\b|\bunable to (?:fix|finish|complete|verify|implement)\b|\bnot (?:done|finished|completed)\b/i;

export const mentionsFailure = text => FAIL_WORDS.test(String(text ?? '').replace(NEGATED, ' '));
export const admitsUnverified = text => UNVERIFIED.test(String(text ?? ''));
export const hasInsight = text => CAUSE.test(String(text ?? '')) && NEXT.test(String(text ?? ''));
// 사용자 지침이 "결과를 첫 문장에" 쓰게 하므로 첫 문단을 결론으로 본다.
export const declaresFailure = text => DECLARE_FAIL.test(String(text ?? '').trim().split(/\n\s*\n/)[0].slice(0, 400).replace(NEGATED, ' '));
// 표지 뒤에 콜론과 설명이 있어야 사유로 본다("테스트 변경 사유를 확인했습니다"는 사유가 아니다).
export function reasonText(text, marker) {
  // 콜론 뒤는 빈 줄을 넘지 않는다(표지 뒤를 비워 두고 다음 문단을 사유로 삼지 않게).
  const match = new RegExp(`${marker}\\s*\\**\\s*[:：][ \\t]*\\**[ \\t]*(?:\\r?\\n(?![ \\t]*\\r?\\n)[ \\t]*)?([^\\n]+(?:\\n(?!\\s*\\n)[^\\n]+)*)`).exec(String(text ?? ''));
  return match && match[1].replace(/\s+/g, '').length >= MIN_REASON_CHARS ? match[1] : null;
}
export const reasonGiven = (text, marker) => reasonText(text, marker) !== null;

const KNOWN_LABEL_START = /^[ \t]*(?:[-*+]\s+)?\*{0,2}(?:동종\s*사례(?:\s*생략\s*사유)?|증거\s*생략\s*사유|테스트\s*변경\s*사유|검토\s*(?:대응|비서|지적)|리뷰\s*대응|미확인|남은\s*한계|검증(?:\s*결과)?|결론)\*{0,2}\s*[:：]/;
const LIST_OR_TABLE_LINE = /^[ \t]*(?:[-*+]\s+|\d+[.)]\s+|\|)/;

// 여러 줄 목록·표·제목 절로 쓴 보고 항목을 읽는다(reasonText의 빈 줄 계약은 유지).
export function sectionText(text, marker) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const headingRe = new RegExp(`^[ \\t]*(#{1,4})\\s*\\*{0,2}${marker}\\*{0,2}[ \\t]*[:：]?[ \\t]*$`, 'i');
  const inlineRe = new RegExp(`^[ \\t]*(?:[-*+]\\s+)?\\*{0,2}${marker}\\*{0,2}[ \\t]*[:：][ \\t]*\\*{0,2}[ \\t]*(.*)$`, 'i');
  for (let i = 0; i < lines.length; i++) {
    let headingLevel = 0, first = '';
    const hm = headingRe.exec(lines[i]);
    if (hm) headingLevel = hm[1].length;
    else {
      const m = inlineRe.exec(lines[i]);
      if (!m) continue;
      first = m[1].trim();
    }
    const collected = first ? [first] : [];
    let blanks = 0;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) {
        blanks++;
        if (blanks > 1) break;
        continue;
      }
      const nextH = /^[ \t]*(#{1,4})\s+/.exec(line);
      // ## 검토 대응 안의 ### 1. 항목은 하위 제목으로 포함하고, 같은 수준 이상 제목이나 다른 절 표지에서만 끊는다.
      if (nextH && (!headingLevel || nextH[1].length <= headingLevel)) break;
      if (KNOWN_LABEL_START.test(line)) break;
      if (blanks > 0 && !headingLevel && !LIST_OR_TABLE_LINE.test(line)) break;
      // 인라인 한 줄 요약("검토 비서: 3건 중 1건 반영") 뒤 빈 줄을 넘어 일반 목록으로 이어지지 않게 한다.
      if (blanks > 0 && !headingLevel && first) break;
      if (blanks > 0 && collected.length) collected.push('');
      blanks = 0;
      collected.push(line);
    }
    // 첫 줄의 앞 들여쓰기는 유지해, 들여쓴 형제 목록(- 검토 대응:\n  - #1\n  - #2)의 깊이가 어긋나지 않게 한다.
    const body = collected.join('\n').replace(/^\n+|\n+$/g, '').trimEnd();
    if (body.replace(/\s+/g, '').length >= MIN_REASON_CHARS) return body;
  }
  return null;
}

// ── 검토 비서 파싱 · 1:1 대조 · 저비용 방어 기각 탐지 ──────────────────────

// eslint-disable-next-line no-control-regex
const stripAnsi = text => String(text ?? '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
const REVIEW_LIST_HEADING = /(?:^|\n)[ \t]*(?:#{1,4}\s*|\*{2})?문제\s*목록\*{0,2}[ \t]*[:：]?(?=[ \t]*(?:\n|$))/i;
const REVIEW_STOP_HEADING = /(?:^|\n)[ \t]*(?:#{1,4}\s*|\*{2})?(?:확인\s*못\s*함|문제\s*없다고\s*본\s*것|문제없다고\s*본\s*것|권하는\s*순서|검토\s*범위\s*밖)\*{0,2}[ \t]*[:：]?(?=[ \t]*(?:\n|$))/i;
const REVIEW_FOOTER = /(?:^|\n)[ \t]*검토\s*비서:\s*(?:AGY|Claude|gemini|claude|github-copilot|일시적|실패)/i;
const SEVERITY_WORDS = '(?:치명|심각(?:도\\s*[:：]\\s*(?:상|중|하|치명|높음|중간|낮음))?|높음|중간|낮음|critical|blocker|high|medium|major|minor|low|p[0-3])(?:[^\\]\\)\\n]{0,40})?';
const REVIEW_ITEM_A = new RegExp(`^[ \\t]*(?:#{1,4}\\s*)?\\*{0,2}(\\d{1,2})[.)]\\s*\\*{0,2}[\\[\\(](${SEVERITY_WORDS})[\\]\\)]\\*{0,2}\\s*(.+)$`, 'i');
const REVIEW_ITEM_B = new RegExp(`^[ \\t]*(?:#{1,4}\\s*)?\\*{0,2}[\\[\\(](${SEVERITY_WORDS})[\\]\\)]\\s*(\\d{1,2})[.)]\\*{0,2}\\s*(.+)$`, 'i');
const REVIEW_EXPLICIT_NONE = /(?:문제가\s*없|결함이\s*없|문제\s*없음|지적(?:할)?\s*(?:사항|문제)(?:이|가)?\s*없|발견된\s*문제(?:가|는)?\s*없|수정할\s*(?:문제|결함)(?:이|가)?\s*없|no\s+(?:reproducible\s+)?(?:issues|defects|problems)\s+found)/i;
const REVIEW_BUT_QUALIFIER = /(?:지만|다만|아래\s*\d|다음\s*\d|\d+\s*건)/;

function parseNumberedItems(slice) {
  const items = [];
  let current = null;
  for (const line of slice.split('\n')) {
    const mA = REVIEW_ITEM_A.exec(line);
    const mB = mA ? null : REVIEW_ITEM_B.exec(line);
    if (mA || mB) {
      if (current) items.push({ ...current, body: current.lines.join('\n').trim() });
      const num = Number(mA ? mA[1] : mB[2]);
      const severity = (mA ? mA[2] : mB[1]).trim();
      const title = (mA ? mA[3] : mB[3]).replace(/^\*{1,2}|\*{1,2}$/g, '').trim();
      current = { num, severity, title, lines: [line.trim()] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) items.push({ ...current, body: current.lines.join('\n').trim() });
  return items.map(({ num, severity, title, body }) => ({ num, severity, title, body }));
}

export function parseReviewOutput(rawText) {
  const clean = stripAnsi(rawText).replace(/\r\n?/g, '\n');
  const trimmed = clean.trim();
  if (!trimmed) return { status: 'pending', items: [] };

  const heading = REVIEW_LIST_HEADING.exec(clean);
  if (heading) {
    let slice = clean.slice(heading.index + heading[0].length);
    const stopHeading = REVIEW_STOP_HEADING.exec(slice);
    if (stopHeading) slice = slice.slice(0, stopHeading.index);
    const footer = REVIEW_FOOTER.exec(slice);
    if (footer) slice = slice.slice(0, footer.index);
    const items = parseNumberedItems(slice);
    if (items.length) return { status: 'items', items };
  }

  // "문제 목록" 제목이 생략된 응답이라도 번호·심각도 항목이 있으면 놓치지 않는다.
  let preStop = clean;
  const stopHeading = REVIEW_STOP_HEADING.exec(preStop);
  if (stopHeading) preStop = preStop.slice(0, stopHeading.index);
  const footer = REVIEW_FOOTER.exec(preStop);
  if (footer) preStop = preStop.slice(0, footer.index);
  const fallbackItems = parseNumberedItems(preStop);
  if (fallbackItems.length) return { status: 'items', items: fallbackItems };

  if (/검토\s*비서\s*실패:/i.test(clean)) return { status: 'failed', items: [] };

  // diff 크기 줄과 잘림 경고만 출력된 진행 중 파일은 완료가 아니라 대기다.
  const withoutPreambles = clean
    .split('\n')
    .filter(line => !/^\s*\d+\s+\S+/.test(line) && !/^\s*\d+\s+total\s*$/i.test(line) && !/^검토\s*비서:\s*.*줄까지만\s*넣었습니다/.test(line.trim()))
    .join('\n')
    .trim();
  if (withoutPreambles.replace(/\s+/g, '').length < 12) return { status: 'pending', items: [] };

  const firstLines = withoutPreambles.split('\n').slice(0, 6).join('\n');
  if (REVIEW_EXPLICIT_NONE.test(firstLines) && !REVIEW_BUT_QUALIFIER.test(firstLines)) return { status: 'none', items: [] };
  if (REVIEW_FOOTER.test(clean) || REVIEW_STOP_HEADING.test(clean) || /\[exited with code 0\]/.test(clean)) {
    return { status: 'unparsed', items: [] };
  }
  return { status: 'pending', items: [] };
}

const DISMISS_WORD = /(?:기각|제외|오탐|비해당|해당\s*없|재현\s*안|재현되지\s*않|이미\s*막혀|이미\s*차단|이미\s*거절|문제\s*없음|non-?issue|dismissed|rejected|false\s*positive|not\s+applicable)/i;
const DEFER_WORD = /(?:보류|남김|남겨\s*둠|남겨\s*두|미반영|반영하지\s*않|반영\s*안|수정하지\s*않|고치지\s*않|그대로\s*둠|유지|후속|다음\s*(?:단계|작업|커밋)|deferred|pending|kept\s+as|left\s+open)/i;
const APPLY_WORD = /(?:반영|수정|고침|고쳤|해결|적용|보강|추가|fixed|resolved|applied|addressed)/i;
// 기각 근거는 일반 단어("재현", "확인", "코드")를 제외하고 파일:줄·심볼 인용·명령/테스트 실측만 인정한다.
const EVIDENCE_SIGNAL = /`[^`]+`|\b[\w.-]+\.(?:[cm]?[jt]sx?|rs|py|go|css|html?|md|json)(?::\d+)?\b|\bL\d+\b|\d+줄|실측|테스트\s*(?:통과|실행|결과)|명령\s*출력|exit\s*code/i;
const RISK_SIGNAL = /리스크|위험|영향|한계|유실|사라지지|불일치|크래시|원인|이유|때문|후속|다음|남김|범위|보존|복구|중단|안전|risk|impact|limit|follow-?up|crash|stale/i;

const STATUS_TOKENS = '미반영|반영하지\\s*않|반영\\s*안|수정하지\\s*않|고치지\\s*않|기각|제외|오탐|비해당|보류|남김|반영|수정|고침|고쳤|해결|적용|dismissed\\b|rejected\\b|deferred\\b|fixed\\b|resolved\\b|applied\\b';
const TRAILING_STATUS_RE = new RegExp(`(?:[:：]|—|–|->|=>|\\|)\\s*\\*{0,2}(${STATUS_TOKENS})(?:함|됨|했(?:음|습니다|다)|합니다|하였|처리|완료)?\\*{0,2}(?:\\s*\\([^)\\n]{1,40}\\))?\\s*[.。|]*\\s*$`, 'i');
const LEAD_SEP_STATUS_RE = new RegExp(`(?:(?:#|지적\\s*|항목\\s*)?\\d{1,2}(?:번|[.)])?(?:\\s*\\([^)\\n]{1,20}\\))?[은는이가을를의]?\\s*(?:[:：|—–]\\s*|\\[\\s*)\\*{0,2})(${STATUS_TOKENS})(?=$|[\\s.:：,;—–\\-|)\\[*\\x60]|함|됨|했|합|하였|처리|완료)`, 'i');
const LEAD_BARE_STATUS_RE = new RegExp(`(?:(?:#|지적\\s*|항목\\s*)?\\d{1,2}(?:번|[.)])?(?:\\s*\\([^)\\n]{1,20}\\))?[은는이가을를의]?\\s+\\*{0,2})(${STATUS_TOKENS})(?=$|[.:：,;—–\\-|)\\[*\\x60]|(?:함|됨|했(?:음|습니다|다)|합니다|하였|처리|완료)(?=$|[\\s.,])|\\s+(?:[:：—–\\-|(\x60]|[A-Za-z0-9_/-]+\\.[a-z]+))`, 'i');
const SUBLINE_STATUS_RE = new RegExp(`^\\s*(?:[-*+]\\s+)?\\*{0,2}(?:(?:판정|대응|결정|상태|결과)\\s*[:：]\\s*)?\\*{0,2}(${STATUS_TOKENS})(?=$|[.:：,;—–\\-|)\\[*\\x60]|(?:함|됨|했(?:음|습니다|다)|합니다|하였|처리|완료)(?=$|[\\s.,])|\\s)`, 'i');

function tokenToDisposition(tok) {
  if (/^(?:기각|제외|오탐|비해당|dismissed|rejected)/i.test(tok)) return 'dismissed';
  if (/^(?:미반영|반영하지|반영\s*안|수정하지|고치지|보류|남김|deferred)/i.test(tok)) return 'deferred';
  return 'applied';
}

function explicitDispositionLine(line) {
  // 끝쪽 명시 선언(": 반영.", ": 기각.")을 먼저 봐서 제목 안의 "제외"/"추가" 단어가 상태를 뒤집지 않게 한다.
  const trail = TRAILING_STATUS_RE.exec(line);
  if (trail) return tokenToDisposition(trail[1]);
  const leadSep = LEAD_SEP_STATUS_RE.exec(line);
  if (leadSep) return tokenToDisposition(leadSep[1]);
  const leadBare = LEAD_BARE_STATUS_RE.exec(line);
  if (leadBare) return tokenToDisposition(leadBare[1]);
  return null;
}

function fallbackDisposition(s) {
  if (DISMISS_WORD.test(s)) return 'dismissed';
  if (DEFER_WORD.test(s)) return 'deferred';
  if (APPLY_WORD.test(s)) return 'applied';
  return null;
}

function classifyDisposition(text) {
  const ls = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').filter(l => l.trim());
  if (!ls.length) return null;
  // 1) 첫 줄의 명시적 상태 선언(": 기각.", "#1 반영:")을 최우선으로 판정한다.
  const topExplicit = explicitDispositionLine(ls[0]);
  if (topExplicit) return topExplicit;
  // 2) 첫 줄이 문제 제목만 적힌 경우 하위 줄의 선두 라벨("- 기각:", "보류.")을 본다.
  if (ls.length > 1) {
    for (let i = 1; i < ls.length; i++) {
      const sm = SUBLINE_STATUS_RE.exec(ls[i]);
      if (sm) return tokenToDisposition(sm[1]);
    }
    const subFallback = fallbackDisposition(ls.slice(1).join('\n'));
    if (subFallback) return subFallback;
  }
  return fallbackDisposition(ls[0]);
}

function stripStatusNoise(text, num) {
  return String(text ?? '')
    .replace(new RegExp(`(?:#|지적\\s*|항목\\s*)?${num}(?:번|[.)])?(?:\\([^)\\n]{1,20}\\))?[은는이가을를의]?`, 'g'), ' ')
    .replace(new RegExp(DISMISS_WORD.source, 'gi'), ' ')
    .replace(new RegExp(DEFER_WORD.source, 'gi'), ' ')
    .replace(new RegExp(APPLY_WORD.source, 'gi'), ' ')
    .replace(/[|:*#`\-–—()[\]]+/g, ' ')
    .replace(/\s+/g, '');
}

const COUNT_PHRASE_LOOKAHEAD = '(?!\\s*(?:실행|반복|호출|시도|클릭|재실행|재시도|테스트|돌려|돌린|돌렸|확인|측정|캡처|재생|출력|이상|이하|정도|씩))';

// 보고 텍스트 하나에서 검토 항목별(1..N) 대응 문장을 모은다.
// 같은 줄을 절 안과 밖에서 중복 누적하지 않으며, 여러 보고가 주어지면 최신 보고의 판정을 우선한다.
function collectDispositionEntriesOne(reportText, nums) {
  const map = new Map();
  const seenLines = new Set();
  const add = (num, text, lineKey) => {
    const key = `${num}:${lineKey}`;
    if (seenLines.has(key)) return;
    seenLines.add(key);
    const prev = map.get(num);
    map.set(num, prev ? `${prev}\n${text}` : text);
  };
  const numSet = new Set(nums);
  const reviewSections = [];
  for (const marker of ['검토\\s*대응', '검토\\s*비서(?:\\s*대응|\\s*지적)?', '검토\\s*지적', '리뷰\\s*대응', 'review\\s*response']) {
    const sec = sectionText(reportText, marker);
    if (sec) reviewSections.push(sec);
  }
  const explicitReSrc = `(?:^|[\\s([,·|*-])(?:#(\\d{1,2})|(\\d{1,2})번${COUNT_PHRASE_LOOKAHEAD}|(?:지적|항목)\\s*#?(\\d{1,2}))(?=$|[\\s)\\],.:：|·*(-]|[은는이가을를의에도만과와])`;
  const indentOf = s => (s.match(/^([ \t]*)/)?.[1] ?? '').replace(/\t/g, '  ').length;

  const scanLines = (text, insideReviewSection) => {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const startsAnotherItem = s => {
      if (new RegExp(`^\\s*(?:#{1,4}\\s+|[-*+]\\s+)?\\*{0,2}(?:#\\d{1,2}|\\d{1,2}번${COUNT_PHRASE_LOOKAHEAD}|(?:지적|항목)\\s*#?\\d{1,2})(?=$|[\\s)\\],.:：|·*(-]|[은는이가을를의에도만과와])`).test(s)) return true;
      if (insideReviewSection && /^\s*(?:#{1,4}\s+|[-*+]\s+)?\*{0,2}\d{1,2}[.)]\*{0,2}(?=\s|[:：|\[(\uac00-\ud7a3])/.test(s)) return true;
      return false;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      // 범위 뭉뚱그리기(1~6번, #1-#6)는 개별 번호로 치지 않는다.
      const withoutRanges = line.replace(/(?:#|지적\s*|항목\s*)?\d{1,2}\s*[~–—-]\s*#?\d{1,2}(?:번)?/g, ' ');
      const found = new Set();
      if (insideReviewSection) {
        const tbl = /^\s*\|\s*\*{0,2}(?:#|지적\s*|항목\s*)?(\d{1,2})(?:번)?(?:\s*\([^)\n]{1,20}\))?\*{0,2}\s*\|/.exec(withoutRanges);
        if (tbl && numSet.has(Number(tbl[1]))) found.add(Number(tbl[1]));
        const tbl2 = /^\s*\|\s*[^|\n]+\|\s*\*{0,2}(?:#|지적\s*|항목\s*)?(\d{1,2})(?:번)?(?:\s*\([^)\n]{1,20}\))?\*{0,2}\s*\|/.exec(withoutRanges);
        if (tbl2 && numSet.has(Number(tbl2[1]))) found.add(Number(tbl2[1]));
        const lst = /^\s*(?:#{1,4}\s+|[-*+]\s+)?\*{0,2}(?:#|지적\s*|항목\s*)?(\d{1,2})(?:번|[.)])\*{0,2}(?=\s|[:：|\[(\uac00-\ud7a3])/.exec(withoutRanges);
        if (lst && numSet.has(Number(lst[1]))) found.add(Number(lst[1]));
      }
      // 명시적 번호 표기(#k, k번, 지적 k, 항목 k) + 한국어 조사·괄호(#1(높음), #1을, 7번은) 허용.
      const explicitRe = new RegExp(explicitReSrc, 'g');
      let m;
      while ((m = explicitRe.exec(withoutRanges)) !== null) {
        const n = Number(m[1] ?? m[2] ?? m[3]);
        if (numSet.has(n)) found.add(n);
      }
      if (!found.size) continue;
      const baseIndent = indentOf(line);
      const isHeadingItem = /^\s*#{1,4}\s/.test(line);
      let block = line, lastConsumed = i;
      for (let k = i + 1; k < Math.min(lines.length, i + 30); k++) {
        const nextLine = lines[k];
        if (!nextLine.trim()) {
          const peek = lines[k + 1];
          if (!peek || !peek.trim()) break;
          if (/^\s*(?:\||#{1,4}\s)/.test(peek) || KNOWN_LABEL_START.test(peek) || startsAnotherItem(peek)) break;
          if (isHeadingItem || indentOf(peek) > baseIndent) continue;
          break;
        }
        if (/^\s*(?:\||#{1,4}\s)/.test(nextLine) || KNOWN_LABEL_START.test(nextLine)) break;
        if (startsAnotherItem(nextLine)) break;
        const ind = indentOf(nextLine);
        if (isHeadingItem || ind > baseIndent) {
          block += '\n' + nextLine.trim();
          lastConsumed = k;
        } else {
          break;
        }
      }
      const normKey = line.trim();
      let matched = false;
      for (const n of found) {
        if (classifyDisposition(block) !== null) { add(n, block, normKey); matched = true; }
        else if (insideReviewSection && /^\s*\|/.test(line)) { add(n, block, normKey); matched = true; }
      }
      // 이미 이 항목의 하위 줄로 흡수한 줄(예: "실측: 2번 실행해...")은 별도 항목으로 다시 훑지 않는다.
      if (matched && lastConsumed > i) i = lastConsumed;
    }
  };
  for (const sec of reviewSections) scanLines(sec, true);
  scanLines(reportText, false);
  return map;
}

// reportsInput이 배열([최신, 이전, ...])이면 번호마다 가장 최근 보고의 대응만 쓴다.
function collectDispositionEntries(reportsInput, nums) {
  const reports = Array.isArray(reportsInput) ? reportsInput : [reportsInput];
  const merged = new Map();
  for (const report of reports) {
    if (!report) continue;
    const one = collectDispositionEntriesOne(report, nums);
    for (const [num, text] of one) {
      if (!merged.has(num)) merged.set(num, text);
    }
  }
  return merged;
}

export function verifyReviewCoverage(items, reportsInput) {
  const nums = items.map(i => i.num);
  const entriesByNum = collectDispositionEntries(reportsInput, nums);
  const missing = [], weakDismissal = [], weakDeferral = [];
  const dispositions = new Map();
  for (const item of items) {
    const text = entriesByNum.get(item.num);
    const disp = text ? classifyDisposition(text) : null;
    if (!text || !disp) {
      missing.push(item);
      continue;
    }
    dispositions.set(item.num, { disposition: disp, text });
    const substance = stripStatusNoise(text, item.num);
    if (disp === 'dismissed') {
      if (substance.length < 15 || !EVIDENCE_SIGNAL.test(text)) weakDismissal.push(item);
    } else if (disp === 'deferred') {
      if (substance.length < 15 || !RISK_SIGNAL.test(text)) weakDeferral.push(item);
    }
  }
  const ok = !missing.length && !weakDismissal.length && !weakDeferral.length;
  return { ok, missing, weakDismissal, weakDeferral, dispositions };
}

const CHEAP_DEFENSE_TOPIC = /(?:정규화|normaliz|역슬래시|백슬래시|backslash|끝\s*슬래시|trailing\s*slash|슬래시|경로\s*구분|경계값?|boundary|bounds|범위\s*검사|null|undefined|빈\s*(?:문자열|배열|값)|empty|try\s*\/\s*catch|예외.*덮어|오류.*덮어|방어\s*(?:코드|검사|가드)|구분자)/i;
const CALLER_ASSUMPTION = /(?:현재\s*(?:호출\s*)?경로(?:에서는|에서)|지금\s*(?:호출\s*)?경로|항상\s*[^.\n]{0,30}(?:만\s*(?:들어|넘어|반환|사용|출력)|이므로|라)|우리(?:가|쪽)?\s*[^.\n]{0,30}(?:만\s*(?:생성|반환|호출|붙|출력)|하므로)|재현되지\s*않|일어나지\s*않|발생하지\s*않|non-?issue|never\s+happens|always\s+comes\s+from|only\s+called\s+with|uses\s+forward\s+slashes|comes\s+from\s+\w+)/i;
const HARD_GUARD_PROOF = /(?:이미\s*(?:차단|거절|거부|금지|거르|막고|막혀)|already\s+(?:rejects|blocks|forbids|throws))/i;

export function detectCheapDefenseDismissals(items, reportsInput, thinkingText = '') {
  const coverage = verifyReviewCoverage(items, reportsInput);
  const flags = [];
  const seen = new Set();
  for (const item of items) {
    const topicText = `${item.title}\n${item.body ?? ''}`;
    if (!CHEAP_DEFENSE_TOPIC.test(topicText)) continue;
    const entry = coverage.dispositions.get(item.num);
    if (entry?.disposition === 'applied') continue;
    // 기각뿐 아니라 '반영하지 않음/보류'로 감싼 호출 경로 가정 우회도 탐지한다.
    // "이미 차단" 주장은 파일:줄·심볼 등 실측 근거(EVIDENCE_SIGNAL)가 함께 있을 때만 면제한다.
    if (entry && (entry.disposition === 'dismissed' || entry.disposition === 'deferred')) {
      const hasBackedHardGuard = HARD_GUARD_PROOF.test(entry.text) && EVIDENCE_SIGNAL.test(entry.text);
      if (CALLER_ASSUMPTION.test(entry.text) && !hasBackedHardGuard) {
        seen.add(item.num);
        flags.push({ num: item.num, severity: item.severity, title: item.title, source: 'report', excerpt: entry.text.trim().slice(0, 220) });
        continue;
      }
    }
    if (thinkingText) {
      const refRe = new RegExp(`(?:point|item|finding|#|지적|항목)\\s*${item.num}\\b|${item.num}번`, 'i');
      for (const para of String(thinkingText).split(/\n\s*\n/)) {
        if (!refRe.test(para)) continue;
        if (CALLER_ASSUMPTION.test(para) && !HARD_GUARD_PROOF.test(para) && !seen.has(item.num)) {
          seen.add(item.num);
          flags.push({ num: item.num, severity: item.severity, title: item.title, source: 'thinking', excerpt: para.trim().slice(0, 220) });
        }
      }
    }
  }
  return flags;
}

const REVIEW_SCRIPT_RE = /review-secretary\.mjs\b/i;

// 병렬·복수 검토가 동시에 활성일 때 파일명/별칭별로 보고 구간을 분리해 #1 번호 충돌과 교차 마스킹을 막는다.
export function annotateReviewLabels(reviews) {
  const baseCounts = new Map();
  for (const r of reviews) {
    if (!r.outputFile) continue;
    const b = path.basename(r.outputFile).toLowerCase();
    baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
  }
  let inlineIdx = 0;
  return reviews.map((r, idx) => {
    if (r.outputFile) {
      const rel = norm(r.outputFile);
      const base = path.basename(rel);
      const dup = (baseCounts.get(base.toLowerCase()) || 0) > 1;
      const parentAndBase = rel.split('/').slice(-2).join('/');
      const stem = base.replace(/\.[^.]+$/, '');
      const label = dup ? parentAndBase : base;
      const aliases = dup
        ? [parentAndBase, rel]
        : [...new Set([base, ...(stem.length >= 2 ? [stem] : [])])];
      return { ...r, _reviewIdx: idx, label, aliases };
    }
    inlineIdx++;
    const label = r.label || `검토 ${inlineIdx}`;
    const aliases = [...new Set([label, `검토 ${inlineIdx}`, `검토${inlineIdx}`, `리뷰 ${inlineIdx}`, `리뷰${inlineIdx}`, `review ${inlineIdx}`, `${inlineIdx}차 검토`])];
    return { ...r, _reviewIdx: idx, label, aliases };
  });
}

const ITEM_NUMBER_ON_LINE = new RegExp(`(?:#\\d{1,2}|\\d{1,2}번${COUNT_PHRASE_LOOKAHEAD}|(?:지적|항목)\\s*#?\\d{1,2}|^\\s*\\|\\s*[^|\\n]+\\|\\s*\\*{0,2}#?\\d{1,2}\\*{0,2}\\s*\\|)`);
const REVIEW_SECTION_HEAD = /^[ \t]*(?:#{1,4}\s*)?(?:[-*+]\s+)?\*{0,2}(?:검토\s*(?:대응|비서|지적)|리뷰\s*대응|review\s*response)\*{0,2}\s*[:：]?/i;

function scopeOneReportForReview(reportText, targetIdx, annotatedReviews) {
  const lines = String(reportText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const indentOf = s => (s.match(/^([ \t]*)/)?.[1] ?? '').replace(/\t/g, '  ').length;
  const matchingReviews = line => annotatedReviews.filter(r => r.aliases.some(a => tokenMentioned(line, a)));
  const out = [];
  let currentOwner = null; // { idx, headingLevel, bulletIndent }
  let inlineOwner = null;  // { idx, indent }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const ind = indentOf(line);
    const hm = /^[ \t]*(#{1,4})\s+/.exec(line);
    const headingLevel = hm ? hm[1].length : 0;

    if (!trimmed) {
      if (inlineOwner && inlineOwner.idx === targetIdx) out.push('');
      else if (currentOwner && currentOwner.idx === targetIdx) out.push('');
      continue;
    }

    // 인라인 접두어 항목("- p3-2 #1: 기각.")의 들여쓴 하위 불릿 유지
    if (inlineOwner) {
      if (ind > inlineOwner.indent && !headingLevel && !KNOWN_LABEL_START.test(line)) {
        if (inlineOwner.idx === targetIdx) out.push(line);
        continue;
      }
      inlineOwner = null;
    }

    const hits = matchingReviews(line);
    if (hits.length === 1) {
      const ownerIdx = hits[0]._reviewIdx;
      const isInlineItem = ITEM_NUMBER_ON_LINE.test(line);
      if (isInlineItem) {
        if (ownerIdx === targetIdx) out.push(line);
        inlineOwner = { idx: ownerIdx, indent: ind };
        continue;
      }
      // 순수 소제목/그룹 헤더(### p3-1.txt, - **p3-1**:, p3-1.txt:)
      const isGroupHeader = headingLevel > 0
        || /^[ \t]*(?:[-*+]\s+)?\*{0,2}[^:\n]{1,80}\*{0,2}\s*(?:[:：]|$)/.test(line);
      if (isGroupHeader) {
        const isBulletGroup = !headingLevel && /^[ \t]*[-*+]\s+/.test(line);
        currentOwner = { idx: ownerIdx, headingLevel, bulletIndent: isBulletGroup ? ind : -1 };
        if (ownerIdx === targetIdx) out.push(line);
        continue;
      }
    }

    if (currentOwner) {
      // 다른 최상위 절 표지(테스트 변경 사유:, 동종 사례:)나 상위/동급 제목이 나오면 소유 종료.
      if (KNOWN_LABEL_START.test(line) && !REVIEW_SECTION_HEAD.test(line)) {
        currentOwner = null;
        continue;
      }
      if (headingLevel && currentOwner.headingLevel && headingLevel <= currentOwner.headingLevel) {
        currentOwner = null;
        continue;
      }
      if (currentOwner.bulletIndent >= 0 && ind <= currentOwner.bulletIndent) {
        currentOwner = null;
        continue;
      }
      if (currentOwner.idx === targetIdx) out.push(line);
    }
  }
  const joined = out.join('\n').replace(/^\n+|\n+$/g, '').trimEnd();
  if (!joined) return null;
  return REVIEW_SECTION_HEAD.test(joined) ? joined : `검토 대응:\n${joined}`;
}

export function scopeReportsForReview(reportsInput, targetReview, annotatedReviews) {
  const reports = (Array.isArray(reportsInput) ? reportsInput : [reportsInput]).filter(Boolean);
  if (!annotatedReviews || annotatedReviews.length <= 1) return reports;
  const scoped = [];
  for (const r of reports) {
    const s = scopeOneReportForReview(r, targetReview._reviewIdx, annotatedReviews);
    if (s) scoped.push(s);
  }
  return scoped;
}

// 셸 명령의 heredoc 본문만 제거하고 opener 줄의 리다이렉션(> out.txt 등)은 보존한다.
function stripHeredocBodies(command) {
  const lines = String(command ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    out.push(line);
    // 따옴표 바깥의 <<DELIM / <<- 'DELIM' / << "DELIM" 만 감지한다.
    const delims = [];
    let q = null;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (q) {
        if (q === '"' && c === '\\') { j++; continue; }
        if (c === q) q = null;
        continue;
      }
      if (c === '\\') { j++; continue; }
      if (c === '"' || c === "'") { q = c; continue; }
      if (c === '#') break;
      if (c === '<' && line[j + 1] === '<' && line[j + 2] !== '<') {
        const m = /^<<-?[ \t]*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/.exec(line.slice(j));
        if (m) {
          delims.push(m[1] ?? m[2] ?? m[3]);
          j += m[0].length - 1;
        }
      }
    }
    i++;
    for (const delim of delims) {
      while (i < lines.length) {
        const bodyLine = lines[i++];
        if (bodyLine.trim() === delim) break;
      }
    }
  }
  return out.join('\n');
}

// 따옴표·백슬래시 줄바꿈·2>&1 fd 복제를 구분해 셸 명령을 토큰 열로 쪼갠다.
function tokenizeShell(src) {
  const tokens = []; // { kind: 'op'|'word'|'redir', value?, fd?, op?, parts? }
  let i = 0;
  const len = src.length;
  const isWordBreak = c => !c || /[\s;&|<>()]/.test(c);

  while (i < len) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }
    // 백슬래시 줄 이어쓰기(\ + \n)는 공백 취급
    if (ch === '\\' && src[i + 1] === '\n') { i += 2; continue; }
    if (ch === '\n') { tokens.push({ kind: 'op', value: '\n' }); i++; continue; }
    if (ch === '#') { while (i < len && src[i] !== '\n') i++; continue; }
    if (ch === '(' || ch === ')') { tokens.push({ kind: 'op', value: ch }); i++; continue; }
    if (ch === ';') { tokens.push({ kind: 'op', value: ';' }); i++; continue; }
    if (ch === '&') {
      if (src[i + 1] === '&') { tokens.push({ kind: 'op', value: '&&' }); i += 2; continue; }
      if (src[i + 1] === '>') {
        const append = src[i + 2] === '>';
        tokens.push({ kind: 'redir', fd: '&', op: append ? '&>>' : '&>' });
        i += append ? 3 : 2;
        continue;
      }
      tokens.push({ kind: 'op', value: '&' }); i++; continue;
    }
    if (ch === '|') {
      if (src[i + 1] === '|') { tokens.push({ kind: 'op', value: '||' }); i += 2; continue; }
      tokens.push({ kind: 'op', value: '|' }); i++; continue;
    }
    // 리다이렉션 연산자: [0-9]?(>>|>&|>) 또는 << / <
    const redirM = /^([0-9]?)(>>|>&|>|<<<|<<-?|<)/.exec(src.slice(i));
    if (redirM && (redirM[1] === '' || i === 0 || isWordBreak(src[i - 1]))) {
      const fd = redirM[1], op = redirM[2];
      i += redirM[0].length;
      // 2>&1, 1>&2, >&2 같은 fd 복제는 파일 리다이렉션이 아니라 fd 복제로 소비한다.
      if (op === '>&') {
        const fdTarget = /^[0-9-]+/.exec(src.slice(i));
        if (fdTarget) { i += fdTarget[0].length; continue; }
      }
      tokens.push({ kind: 'redir', fd, op });
      continue;
    }
    // 단어 토큰(단일/이중 따옴표 혼합 지원)
    const parts = [];
    while (i < len && !isWordBreak(src[i])) {
      const c = src[i];
      if (c === '\\') {
        if (src[i + 1] === '\n') { i += 2; continue; }
        if (i + 1 < len) { parts.push({ text: src[i + 1], quoted: 'single' }); i += 2; continue; }
        parts.push({ text: '\\', quoted: 'none' }); i++; continue;
      }
      if (c === "'") {
        i++;
        let s = '';
        while (i < len && src[i] !== "'") s += src[i++];
        if (i < len && src[i] === "'") i++;
        parts.push({ text: s, quoted: 'single' });
        continue;
      }
      if (c === '"') {
        i++;
        let s = '';
        while (i < len && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < len) {
            if (src[i + 1] === '\n') { i += 2; continue; }
            if ('"$\\`'.includes(src[i + 1])) { s += src[i + 1]; i += 2; continue; }
          }
          s += src[i++];
        }
        if (i < len && src[i] === '"') i++;
        parts.push({ text: s, quoted: 'double' });
        continue;
      }
      let s = '';
      while (i < len && !isWordBreak(src[i]) && src[i] !== "'" && src[i] !== '"' && src[i] !== '\\') s += src[i++];
      if (s) parts.push({ text: s, quoted: 'none' });
    }
    if (parts.length) tokens.push({ kind: 'word', parts });
  }
  return tokens;
}

function expandShellParts(parts, vars) {
  let out = '';
  for (const part of parts) {
    if (part.quoted === 'single') { out += part.text; continue; }
    // 정의된 변수만 치환한다. 미정의 변수($TEMP, $env:TEMP, $i 등)는 그대로 남겨 미해석 경로로 건너뛰게 한다.
    out += part.text.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)(?!:))/g, (full, braced, bare) => {
      const name = braced ?? bare;
      return Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : full;
    });
  }
  return out;
}

function normalizeShellPath(rawTarget, cwd) {
  let target = rawTarget;
  // Windows Git Bash / MSYS 드라이브 표기(/c/tmp/r.txt -> C:/tmp/r.txt)
  if (process.platform === 'win32') {
    const msys = /^\/([a-zA-Z])(\/.*)$/.exec(target);
    if (msys) target = `${msys[1].toUpperCase()}:${msys[2]}`;
  }
  return norm(path.isAbsolute(target) ? target : path.resolve(cwd || '.', target));
}

// 셸 명령에서 review-secretary.mjs(직접 경로 또는 $RS 변수)의 모든 리다이렉션 출력 파일 경로를 뽑는다(병렬·재할당·cd 포함).
export function extractRedirectedOutputPaths(command, cwd = '.') {
  const stripped = stripHeredocBodies(command);
  const tokens = tokenizeShell(stripped);
  const found = [], seen = new Set();

  // 절(clause) 단위로 순차 실행 모델링: vars와 cd 변경을 실행 순서대로 반영하고 서브셸 ( ... ) 상태를 격리한다.
  let vars = Object.create(null);
  let curCwd = cwd || '.';
  const subshellStack = [];
  let clause = [];

  const flushClause = () => {
    if (!clause.length) return;
    const toks = clause;
    clause = [];

    // 절 앞쪽의 변수 대입(export VAR=VAL 또는 VAR=VAL) 분리
    let idx = 0;
    const isExport = toks[0]?.kind === 'word' && expandShellParts(toks[0].parts, vars) === 'export';
    if (isExport) idx = 1;
    const prefixAssigns = [];
    while (idx < toks.length && toks[idx].kind === 'word') {
      const firstPart = toks[idx].parts[0];
      if (!firstPart || firstPart.quoted !== 'none') break;
      const eqPos = firstPart.text.indexOf('=');
      if (eqPos <= 0) break;
      const name = firstPart.text.slice(0, eqPos);
      if (!/^[A-Za-z_]\w*$/.test(name)) break;
      const valParts = [
        ...(eqPos + 1 < firstPart.text.length ? [{ text: firstPart.text.slice(eqPos + 1), quoted: 'none' }] : []),
        ...toks[idx].parts.slice(1),
      ];
      prefixAssigns.push({ name, value: expandShellParts(valParts, vars) });
      idx++;
    }

    // 순수 변수 대입 절이면 현재 스코프 vars에 반영하고 종료
    if (isExport || idx >= toks.length) {
      for (const a of prefixAssigns) vars[a.name] = a.value;
      return;
    }

    // 명령 앞에 붙은 임시 환경변수(OUT=a.txt node ...)
    const localVars = Object.assign(Object.create(null), vars);
    for (const a of prefixAssigns) localVars[a.name] = a.value;

    const words = [];
    const stdoutRedirs = [];
    for (let k = idx; k < toks.length; k++) {
      const t = toks[k];
      if (t.kind === 'redir') {
        const nextTok = toks[k + 1];
        if (nextTok?.kind === 'word') {
          const isStdout = (t.op === '>' || t.op === '>>') && (t.fd === '' || t.fd === '1')
            || t.op === '&>' || t.op === '&>>';
          if (isStdout) stdoutRedirs.push(expandShellParts(nextTok.parts, localVars));
          k++;
        }
      } else if (t.kind === 'word') {
        words.push(expandShellParts(t.parts, localVars));
      }
    }

    if (!words.length) return;
    const cmdName = words[0];
    // cd / Set-Location / sl / pushd 디렉터리 변경 추적
    if (/^(?:cd|Set-Location|sl|pushd)$/i.test(cmdName)) {
      const dirArg = words.slice(1).find(w => w && !/^\/d$/i.test(w) && !w.startsWith('-'));
      if (dirArg && !/[\$`]/.test(dirArg)) curCwd = normalizeShellPath(dirArg, curCwd);
      return;
    }

    if (!words.some(w => REVIEW_SCRIPT_RE.test(w))) return;
    for (const target of stdoutRedirs) {
      if (!target || /^(?:\/dev\/null|nul|\$null)$/i.test(target) || target.startsWith('&') || /[\$`]/.test(target)) continue;
      const resolved = normalizeShellPath(target, curCwd);
      const key = pathKey(resolved);
      if (!seen.has(key)) { seen.add(key); found.push(resolved); }
    }
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      flushClause();
      if (tok.value === '(') {
        subshellStack.push({ vars: Object.assign(Object.create(null), vars), curCwd });
      } else if (tok.value === ')') {
        const saved = subshellStack.pop();
        if (saved) { vars = saved.vars; curCwd = saved.curCwd; }
      }
    } else {
      clause.push(tok);
    }
  }
  flushClause();
  return found;
}

export function extractRedirectedOutputPath(command, cwd = '.') {
  return extractRedirectedOutputPaths(command, cwd)[0] ?? null;
}

// 검토 비서 출력 파일 경로 목록. 명령에 명시적 리다이렉션(> out1.txt 등)이 있으면 래퍼 작업 출력(done 등)보다 리다이렉션 파일을 우선한다.
export function extractReviewOutputPaths(response, text = '', command = '', cwd = '.') {
  if (command) {
    const redirected = extractRedirectedOutputPaths(command, cwd);
    if (redirected.length) return redirected;
  }
  if (response && typeof response === 'object') {
    for (const key of ['backgroundOutputPath', 'outputFile', 'output_file', 'backgroundTaskOutputFile']) {
      if (typeof response[key] === 'string' && response[key].trim()) return [norm(response[key].trim())];
    }
  }
  const m = /(?:Output is being written to|Task logs are available at|file:\/\/\/)\s*:?\s*([A-Za-z]:[\\/][^\n"'<>]+?\.(?:output|log|txt)|\/[^\n"'<>]+?\.(?:output|log|txt))/i.exec(String(text ?? ''));
  return m ? [norm(m[1].trim())] : [];
}

export function extractBackgroundOutputPath(response, text = '', command = '', cwd = '.') {
  return extractReviewOutputPaths(response, text, command, cwd)[0] ?? null;
}

export function extractReviewOutputsFromDelegation(value) {
  const texts = [];
  const visit = node => {
    if (!node) return;
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { visit(JSON.parse(trimmed)); return; } catch {}
      }
      if (REVIEW_LIST_HEADING.test(node) || REVIEW_EXPLICIT_NONE.test(node)) texts.push(node);
      return;
    }
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (typeof node === 'object') {
      if (Array.isArray(node.tasks)) {
        for (const t of node.tasks) {
          if (typeof t?.output === 'string' && t.output.trim()) texts.push(t.output);
        }
        return;
      }
      if (typeof node.output === 'string' && (REVIEW_LIST_HEADING.test(node.output) || REVIEW_EXPLICIT_NONE.test(node.output))) texts.push(node.output);
      if (node.details) visit(node.details);
      if (node.content) visit(node.content);
      if (node.result) visit(node.result);
    }
  };
  visit(value);
  return texts;
}

// 사용자 지시의 분류. 고치거나 바꾸라는 요청이면 같은 원인·패턴의 다른 곳까지 찾았는지 본다. 사용자가 범위를 한정했으면 보지 않는다.
const FIX_ASK = /고쳐|고치|버그|잘못|깨졌|깨진|깨져|안\s*돼|안\s*먹|안\s*열|안\s*나와|안\s*눌|작동하지\s*않|동작하지\s*않|오류가|에러가|(?:오류|에러)\s*(?:나|남|발생|생겨|떠)|수정\s*(?:해|하|좀|부탁)|바꿔|바꾸|변경|교체|통일|누락|빠졌|빠진|해결|\bfix(?:es|ed|ing)?\b|\bbugs?\b|\bbroken\b|\bwrong\b/i;
// 위치를 한정한 말만 본다. "깨진 것만 고쳐"처럼 조건을 한정한 말은 범위 한정이 아니다.
const LIMITED_ASK = /(?:이|그|저|해당)\s*(?:파일|함수|줄|부분|곳|화면|버튼|문장|컴포넌트|모듈|클래스)\s*만|여기만|이것만|[\w가-힣.-]+\.(?:[cm]?[jt]sx?|py|css|html?|md|json|vue|svelte|go|rs|java|cs|ps1)\s*만|다른\s*(?:곳|파일|데|부분)(?:은|는|도)?\s*(?:건드리지|손대지|수정하지|바꾸지|고치지)|나머지는\s*(?:그대로|건드리지|손대지)|오직\s*(?:이|여기|해당)|\bonly (?:this|here|in this)\b|\bjust (?:this|here)\b/i;
// 디렉터가 위임 지시에 넣는 동종 사례 문구는 분류에서 뺀다. '동종 사례'부터 그 문장 끝까지만 지워, 한 문장에 함께 쓴 고치기 요청은 남긴다.
export const classifyAsk = text => { const s = String(text ?? '').replace(/(?:그리고\s*|및\s*)?동종\s*사례[^.!?。\n]*/g, ' '); return { fix: FIX_ASK.test(s), limited: LIMITED_ASK.test(s) }; };
const LIMIT_NOTED = /한정|제한|만\s*고치|만\s*수정|범위를\s*(?:정|좁)/;

// ── 기록(원장) ──────────────────────────────────────────────────────────────

export function fileLedger(stateDir, sessionKey) {
  const file = path.join(stateDir, sha(sessionKey).slice(0, 24) + '.jsonl');
  return {
    file,
    read() {
      const text = readText(file);
      return text === null ? [] : text.split(/\r?\n/).filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    },
    // 덧붙이기만 해서 병렬로 도는 PostToolUse끼리 읽고-고쳐-쓰는 경합을 피한다.
    append(entry) { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(file, JSON.stringify(entry) + '\n'); },
    reset() { try { fs.unlinkSync(file); } catch {} },
  };
}

export function memoryLedger() {
  let entries = [];
  return { read: () => entries.slice(), append(entry) { entries.push(entry); }, reset() { entries = []; } };
}

// 파일의 크기와 고친 시각. 셸로 고친 파일을 알아보는 데 쓴다(내용을 읽지 않아 많은 파일도 싸게 본다).
const fileStamp = file => { try { const st = fs.statSync(file); return `${st.size}:${st.mtimeMs}`; } catch { return 'missing'; } };

const isCodeTestFile = file => TEST_FILE.test(norm(file)) && !DOC_EXT.test(norm(file));
const MAX_DIRTY_SNAPSHOT_BYTES = 131_072;

// 턴을 시작할 때의 상태. 이미 고쳐져 있던 테스트 파일은 그때의 수치와 원문을, 그 밖의 코드 파일은 크기·시각을 저장해 이번 턴의 변화만 본다.
async function snapshotRepo(root) {
  const head = await git(root, ['rev-parse', 'HEAD'], { timeout: 5000 });
  if (!head.ok) return null;
  const dirty = {}, files = {};
  for (const item of await gitList(root, ['status', '--porcelain=v1', '-uall'])) {
    const file = item.slice(3);
    if (item[2] !== ' ' || !VERIFIED_KINDS.has(classifyFile(file))) continue;
    const full = path.join(root, file);
    if (isCodeTestFile(file)) {
      const text = readText(full);
      dirty[file] = text === null
        ? { sha: 'missing', asserts: 0, skips: 0, trivial: 0, text: '' }
        : { sha: sha(text), ...testStats(text, file), text: text.length <= MAX_DIRTY_SNAPSHOT_BYTES ? text : null };
    }
    files[file] = fileStamp(full);
  }
  return { k: 'snap', root, head: head.stdout.trim(), dirty, files };
}

// 쓰기 명령이 끝난 순간 실제로 바뀐 코드 파일. 마지막으로 기록한 편집(또는 턴 시작 상태)과 크기·시각이 다른 것만 새 편집으로 센다.
// 이 턴의 쓰기 명령 뒤에만 보므로, 그 사이 같은 저장소를 고친 다른 세션의 변경도 함께 잡힐 수 있다.
async function shellEdits(ledger) {
  const entries = ledger.read(), out = [], roots = new Set(), stamps = new Map();
  for (const e of entries) if (e.k === 'edit' && e.stamp) stamps.set(pathKey(e.file), e.stamp);
  for (const snap of entries.filter(e => e.k === 'snap')) {
    if (roots.has(pathKey(snap.root))) continue;
    roots.add(pathKey(snap.root));
    for (const file of new Set([...await gitList(snap.root, ['diff', '--name-only', snap.head]), ...await gitList(snap.root, ['ls-files', '--others', '--exclude-standard'])])) {
      if (!VERIFIED_KINDS.has(classifyFile(file))) continue;
      const full = norm(path.join(snap.root, file)), stamp = fileStamp(full);
      if ((stamps.get(pathKey(full)) ?? snap.files?.[file]) === stamp) continue;
      const diff = UI_MARKUP_EXT.test(file) ? (await git(snap.root, ['diff', snap.head, '--', file])).stdout || readText(full) || '' : '';
      out.push({ k: 'edit', file: full, cls: classifyFile(file, diff), at: Date.now(), stamp, shell: true });
    }
  }
  return out;
}

// 턴의 첫 사건에서 기록을 열고, 손대려는 저장소의 상태를 손대기 전에 찍어 둔다(종료 때 테스트 약화를 비교할 기준).
// 훅은 호출마다 새 프로세스라 본 폴더를 기록해 두고 git을 다시 부르지 않는다.
export async function beginTurn(ledger, { turnKey = null, cwd, file, askText } = {}) {
  let entries = ledger.read();
  const head = entries.find(e => e.k === 'turn');
  if (turnKey && head && head.key !== turnKey) { ledger.reset(); entries = []; }
  if (!entries.length) {
    const turn = { k: 'turn', key: turnKey, at: Date.now() };
    ledger.append(turn); entries.push(turn);
    if (typeof askText === 'string' && askText.trim()) { const ask = { k: 'ask', ...classifyAsk(askText) }; ledger.append(ask); entries.push(ask); }
  }
  for (const target of [cwd, file].filter(Boolean)) {
    const dir = existingDir(target), dirKey = pathKey(dir);
    if (entries.some(e => e.k === 'seen' && e.dir === dirKey)) continue;
    const seen = { k: 'seen', dir: dirKey };
    ledger.append(seen); entries.push(seen);
    const root = await gitRoot(dir);
    if (!root || entries.some(e => e.k === 'snap' && pathKey(e.root) === pathKey(root))) continue;
    const snap = await snapshotRepo(root);
    if (snap) { ledger.append(snap); entries.push(snap); }
  }
  return entries;
}

export function recordEdit(ledger, file, changedText = '') {
  const cls = classifyFile(file, changedText);
  if (cls) ledger.append({ k: 'edit', file: norm(file), cls, at: Date.now(), stamp: fileStamp(file) });
}

const runEntry = ({ command, cwd, exitCode, output, failed }) => {
  const run = analyzeRun(command, { exitCode, output, failed });
  return { k: 'run', cmd: String(command).slice(0, 600), cwd: cwd ? norm(cwd) : null, ...run, why: run.ok === false ? firstLine(FAIL_SIG.exec(output)?.[0] || (Number.isInteger(exitCode) ? `종료 코드 ${exitCode}` : '실패')) : undefined, at: Date.now() };
};

// 명령 기록만 남긴다(바뀐 파일은 보지 않는다).
export function recordRun(ledger, { command, cwd, exitCode = null, output = '', failed = false }) {
  if (command) ledger.append(runEntry({ command, cwd, exitCode, output, failed }));
}

// 훅이 쓰는 기록: 쓰기 명령이면 실제로 바뀐 파일을 편집으로 함께 남긴다. 한 명령 안에서 쓰고 이어서 실행했으면 편집을 실행보다 앞에 둔다.
export async function recordCommand(ledger, { command, cwd, exitCode = null, output = '', failed = false }) {
  if (!command) return;
  const run = runEntry({ command, cwd, exitCode, output, failed });
  const changes = run.write ? await shellEdits(ledger) : [];
  if (run.writeFirst) for (const e of changes) ledger.append(e);
  ledger.append(run);
  if (!run.writeFirst) for (const e of changes) ledger.append(e);
}

// ── 등록 명령 ───────────────────────────────────────────────────────────────

function walkFingerprint(root, hash, depth = 0) {
  if (depth > 5) return;
  let items;
  try { items = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
    if (/^(?:\.git|history\.git|node_modules|__pycache__|work|outputs?|ui-capture|\.video-temp)$/i.test(item.name)) continue;
    const full = path.join(root, item.name);
    if (item.isDirectory()) walkFingerprint(full, hash, depth + 1);
    else if (CODE_EXT.test(item.name) || UI_SCRIPT_EXT.test(item.name) || UI_STYLE_EXT.test(item.name) || UI_MARKUP_EXT.test(item.name) || CONFIG_EXT.test(item.name)) {
      try { const st = fs.statSync(full); hash.update(`${full}\0${st.size}\0${st.mtimeMs}\n`); } catch {}
    }
  }
}

// 셸로 고친 파일도 잡도록 Git 상태로 지문을 만든다. Git이 없거나 첫 커밋 전이면 파일 목록의 크기와 시각으로 만든다.
export async function fingerprint(entry) {
  const hash = crypto.createHash('sha256').update(entry.command + '\n' + entry.runDir + '\n');
  const top = await gitRoot(entry.path);
  const head = top ? await git(top, ['rev-parse', 'HEAD'], { buffer: true }) : null;
  if (!head?.ok) { walkFingerprint(entry.path, hash); return hash.digest('hex'); }
  const scope = path.relative(top, entry.path) || '.';
  const diff = await git(top, ['diff', 'HEAD', '--', scope], { buffer: true, timeout: 60_000 });
  if (!diff.ok) return `unknown-${Date.now()}`;
  hash.update(head.stdout).update(diff.stdout);
  for (const file of await gitList(top, ['ls-files', '--others', '--exclude-standard', '--', scope])) {
    try { const st = fs.statSync(path.join(top, file)); hash.update(`${file}\0${st.size}\0${st.mtimeMs}\n`); } catch {}
  }
  return hash.digest('hex');
}

// 통과 기록은 프로젝트마다 따로 둔다. 동시에 통과한 두 프로젝트가 서로를 덮지 않게 하고, 기록 실패는 검사를 멈추지 않는다.
const passFile = (stateDir, entry) => path.join(stateDir, 'passes', sha(pathKey(entry.path)).slice(0, 24) + '.json');
function passedWith(stateDir, entry) { try { return JSON.parse(fs.readFileSync(passFile(stateDir, entry), 'utf8')).fp; } catch { return null; } }
function savePass(stateDir, entry, fp) {
  try {
    const file = passFile(stateDir, entry), temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify({ path: entry.path, fp, at: new Date().toISOString() }));
    fs.renameSync(temp, file);
  } catch {}
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// 같은 프로젝트의 등록 명령은 한 번에 하나만 돈다. 잠금을 쥔 프로세스가 죽었으면 바로 회수한다.
function takeLock(lock, entry) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const fd = fs.openSync(lock, 'wx'); fs.writeSync(fd, String(process.pid)); return fd; } catch {}
    const holder = Number(readText(lock));
    let age = 0;
    try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
    if ((Number.isInteger(holder) && holder > 0 && !alive(holder)) || age > entry.timeoutSeconds * 1000 + 60_000) { try { fs.rmSync(lock, { force: true }); } catch {} continue; }
    return null;
  }
  return null;
}

export async function runRegistered(entry, { timeoutMs, stateDir = STATE_DIR } = {}) {
  const locks = path.join(stateDir, 'locks'), lock = path.join(locks, sha(pathKey(entry.path)).slice(0, 24) + '.lock');
  fs.mkdirSync(locks, { recursive: true });
  const fd = takeLock(lock, entry);
  if (fd === null) return { skipped: 'busy' };
  try {
    return await new Promise(resolve => {
      let output = '', timedOut = false;
      const child = spawn(entry.command, { cwd: entry.runDir, shell: true, windowsHide: true, detached: process.platform !== 'win32', env: { ...process.env, COMPLETION_GUARD_RUN: '1' } });
      const keep = chunk => { output = (output + chunk).slice(-TAIL_CHARS * 4); };
      child.stdout?.on('data', keep); child.stderr?.on('data', keep);
      const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(1000, timeoutMs ?? entry.timeoutSeconds * 1000));
      child.on('error', error => { clearTimeout(timer); resolve({ ok: false, exitCode: null, timedOut, tail: tail(error.message) }); });
      child.on('close', code => { clearTimeout(timer); resolve({ ok: !timedOut && code === 0, exitCode: code, timedOut, tail: tail(output) }); });
    });
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(lock, { force: true }); } catch {}
  }
}

const CD_PREFIX = /^\s*(?:cd(?:\s+\/d)?|Set-Location|sl|pushd)\s+("[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/i;
function sameCommand(run, entry) {
  let command = run.cmd, dir = run.cwd;
  const cd = CD_PREFIX.exec(command);
  if (cd) { dir = path.resolve(dir || '.', cd[1].replace(/^["']|["']$/g, '')); command = command.slice(cd[0].length); }
  return command.replace(/\s+/g, ' ').trim() === entry.command.replace(/\s+/g, ' ').trim() && !!dir && pathKey(dir) === pathKey(entry.runDir);
}

// ── 증거 ───────────────────────────────────────────────────────────────────

const IMAGE = /\.(png|jpe?g|webp|gif)$/i, VIDEO = /\.(webm|mp4|mov|gif)$/i;
function newestMedia(dir, pattern, depth = 0) {
  let newest = 0, items;
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory() && depth < 3) newest = Math.max(newest, newestMedia(full, pattern, depth + 1));
    else if (pattern.test(item.name)) { try { newest = Math.max(newest, fs.statSync(full).mtimeMs); } catch {} }
  }
  return newest;
}

// ── 테스트 약화 및 기존 테스트 Diff 사유(사후) ────────────────────────────────

function parseUnifiedHunks(diffText) {
  const hunks = [];
  let current = null;
  for (const line of String(diffText ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('@@ ')) {
      if (current && (current.removed.length || current.added.length)) hunks.push(current);
      current = { removed: [], added: [] };
    } else if (current) {
      if (line.startsWith('-') && !line.startsWith('--- ')) current.removed.push(line.slice(1));
      else if (line.startsWith('+') && !line.startsWith('+++ ')) current.added.push(line.slice(1));
    }
  }
  if (current && (current.removed.length || current.added.length)) hunks.push(current);
  return hunks;
}

// 턴 시작 때 이미 수정 중이던 테스트 파일의 줄 단위 diff(git diff 없이 두 원문을 비교).
function diffTextHunks(oldText, newText) {
  const a = String(oldText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n?/g, '\n').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const rem = a.slice(start, endA), add = b.slice(start, endB);
  if (!rem.length && !add.length) return [];
  // 작은 구간은 정밀 LCS로 hunk를 나눠 인접 변경만 짝짓는다.
  if (rem.length * add.length <= 40_000) {
    const m = rem.length, n = add.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = rem[i] === add[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const hunks = [];
    let cur = null, i = 0, j = 0;
    const flush = () => { if (cur && (cur.removed.length || cur.added.length)) hunks.push(cur); cur = null; };
    while (i < m || j < n) {
      if (i < m && j < n && rem[i] === add[j]) { flush(); i++; j++; }
      else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) { (cur ??= { removed: [], added: [] }).added.push(add[j++]); }
      else { (cur ??= { removed: [], added: [] }).removed.push(rem[i++]); }
    }
    flush();
    return hunks;
  }
  return [{ removed: rem, added: add }];
}

const STRICT_MATCHER = /\.(?:toEqual|toStrictEqual|toBe|toHaveBeenCalledWith|toThrow)\s*\(|\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|throws|rejects)\s*\(/;
const LOOSE_MATCHER = /\.(?:toMatchObject|toContain|toBeTruthy|toBeDefined|toBeGreaterThan|toBeLessThan)\s*\(|\bexpect\.(?:any|anything|objectContaining|arrayContaining|stringContaining)\s*\(|\.\s*not\s*\.\s*toBe(?:Null|Undefined)\s*\(|\bassert\.(?:ok|match|notEqual|doesNotThrow)\s*\(/;
const RAW_ASSERT_LINE = /\b(?:expect|assert(?:\.\w+)?|self\.assert\w*)\s*\(/;
const LOGIC_OPS = /&&|\|\|/g;

// 원문(문자열 리터럴 포함) 기준으로 단언 범위 축소·완화를 탐지한다.
export function detectAssertionRelaxations(hunks) {
  const hits = [];
  for (const hunk of hunks || []) {
    const remAsserts = hunk.removed.filter(l => RAW_ASSERT_LINE.test(l));
    const addAsserts = hunk.added.filter(l => RAW_ASSERT_LINE.test(l));
    if (!remAsserts.length) continue;

    // 1. strict matcher -> loose matcher
    if (remAsserts.some(l => STRICT_MATCHER.test(l)) && addAsserts.some(l => LOOSE_MATCHER.test(l) && !STRICT_MATCHER.test(l))) {
      hits.push('엄격 단언→느슨한 단언 완화');
    }

    // 2. 무조건 단언이 새 if(...) 조건 안으로 감싸짐
    const hadIf = hunk.removed.some(l => /^\s*if\s*\(/.test(l));
    const hasNewIf = !hadIf && hunk.added.some(l => /^\s*if\s*\(/.test(l)) && addAsserts.length > 0;
    if (hasNewIf) hits.push('조건부 단언(if 가드) 추가');

    // 3. 단언 식(toContain 문자열 안 포함)에 && / || 가드가 새로 늘어남
    const remOps = remAsserts.reduce((s, l) => s + count(l, LOGIC_OPS), 0);
    const addOps = addAsserts.reduce((s, l) => s + count(l, LOGIC_OPS), 0);
    if (addAsserts.length > 0 && addOps > remOps && addAsserts.length <= remAsserts.length) {
      hits.push('단언 내부 조건 가드(&&/||) 추가');
    }
  }
  return [...new Set(hits)];
}

// 턴 시작 상태와 지금을 비교해, 수정된 기존 테스트 파일 목록(단언 변화·완화 포함)과 전역 약화 요약을 함께 계산한다.
export async function existingTestChanges(entries) {
  const modified = [], weakening = [], seen = new Set();
  for (const snap of entries.filter(e => e.k === 'snap')) {
    if (seen.has(pathKey(snap.root))) continue;
    seen.add(pathKey(snap.root));
    // --name-status -M으로 이름 변경(git mv)된 기존 테스트도 옛 경로와 비교한다.
    const statusRaw = (await git(snap.root, ['diff', '--name-status', '-M', '-z', snap.head])).stdout;
    const tokens = statusRaw.split('\0').filter(Boolean);
    const trackedChanges = new Map(); // newPath -> { status, oldPath }
    for (let i = 0; i < tokens.length; ) {
      const code = tokens[i++];
      if (/^[RC]\d*/.test(code)) {
        const oldPath = tokens[i++], newPath = tokens[i++];
        if (newPath) trackedChanges.set(newPath, { status: code[0], oldPath });
      } else {
        const filePath = tokens[i++];
        if (filePath) trackedChanges.set(filePath, { status: code[0], oldPath: filePath });
      }
    }
    const untracked = await gitList(snap.root, ['ls-files', '--others', '--exclude-standard']);
    const candidates = new Set([...trackedChanges.keys(), ...untracked, ...Object.keys(snap.dirty)]);

    let totalBefore = 0, totalAfter = 0, totalSkip = 0, totalTrivial = 0;
    const weakFiles = [];

    for (const file of candidates) {
      const tracked = trackedChanges.get(file);
      const renamedOutOfTest = Boolean(tracked?.status === 'R' && isCodeTestFile(tracked.oldPath) && !isCodeTestFile(file));
      if (!isCodeTestFile(file) && !renamedOutOfTest) continue;
      const now = renamedOutOfTest ? null : readText(path.join(snap.root, file));
      const nowStats = now === null ? { asserts: 0, skips: 0, trivial: 0 } : testStats(now, file);
      const dirtyBase = snap.dirty[file];

      let baseStats, hunks = [], existedAtTurnStart = false;
      const reportFile = renamedOutOfTest ? tracked.oldPath : file;
      if (dirtyBase) {
        existedAtTurnStart = true;
        if (dirtyBase.sha === (now === null ? 'missing' : sha(now))) continue;
        baseStats = dirtyBase;
        if (typeof dirtyBase.text === 'string') hunks = diffTextHunks(dirtyBase.text, now ?? '');
        else {
          const d = await git(snap.root, ['diff', '-U0', '--no-color', snap.head, '--', file]);
          hunks = parseUnifiedHunks(d.stdout);
        }
      } else if (tracked) {
        const oldRef = tracked.oldPath;
        const old = await git(snap.root, ['show', `${snap.head}:${oldRef}`]);
        if (old.ok) {
          existedAtTurnStart = true;
          const oldText = old.stdout;
          if (oldText === (now ?? '')) continue;
          baseStats = testStats(oldText, oldRef);
          if (tracked.status === 'R') hunks = diffTextHunks(oldText, now ?? '');
          else {
            const d = await git(snap.root, ['diff', '-U0', '--no-color', snap.head, '--', file]);
            hunks = parseUnifiedHunks(d.stdout);
          }
        } else {
          if (now === null) continue;
          baseStats = { asserts: 0, skips: 0, trivial: 0 };
        }
      } else {
        // 턴 중에 새로 만든 미추적 테스트 파일은 기존 테스트 수정이 아니다(전역 skip·trivial 집계에는 포함).
        if (now === null) continue;
        baseStats = { asserts: 0, skips: 0, trivial: 0 };
      }

      totalBefore += baseStats.asserts; totalAfter += nowStats.asserts;
      const skipAdded = Math.max(0, nowStats.skips - baseStats.skips);
      const trivialAdded = Math.max(0, nowStats.trivial - baseStats.trivial);
      totalSkip += skipAdded; totalTrivial += trivialAdded;
      const assertDropped = nowStats.asserts < baseStats.asserts;
      if (assertDropped || skipAdded || trivialAdded || now === null) {
        weakFiles.push(`${reportFile}${now === null ? '(삭제)' : ''}`);
      }

      if (existedAtTurnStart) {
        const removedCount = hunks.reduce((s, h) => s + h.removed.length, 0);
        const relaxations = detectAssertionRelaxations(hunks);
        // 기존 줄을 수정·삭제했거나(removedCount > 0), 파일 삭제·단언 감소·skip·trivial이 생긴 경우만 기존 테스트 수정으로 본다.
        if (removedCount > 0 || now === null || assertDropped || skipAdded > 0 || trivialAdded > 0) {
          modified.push({
            repo: path.basename(snap.root),
            root: snap.root,
            file: reportFile.replace(/\\/g, '/'),
            deleted: now === null,
            assertsBefore: baseStats.asserts,
            assertsAfter: nowStats.asserts,
            assertDropped,
            skipAdded,
            trivialAdded,
            removedCount,
            relaxations,
          });
        }
      }
    }

    const reasons = [];
    if (totalAfter < totalBefore) reasons.push(`단언 ${totalBefore}→${totalAfter}개`);
    if (totalSkip) reasons.push(`skip·only ${totalSkip}개 추가`);
    if (totalTrivial) reasons.push(`항상 참인 단언 ${totalTrivial}개 추가`);
    if (reasons.length) weakening.push(`${path.basename(snap.root)}: ${reasons.join(', ')} (${weakFiles.slice(0, 5).join(', ')})`);
  }
  return { modified, weakening };
}

// 턴 시작 상태와 지금을 비교해, 이번 턴에 바뀐 테스트 파일 전체의 단언 합계와 skip·항상 참 추가를 본다(파일 사이로 옮긴 단언은 상쇄된다).
export async function testWeakening(entries) {
  return (await existingTestChanges(entries)).weakening;
}

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// ASCII 파일명·모듈명 뒤에는 한국어 조사("a.test.mjs의", "policy.test.ts는")가 붙을 수 있으므로 라틴 식별자 경계만 본다.
const tokenMentioned = (haystack, token) => {
  if (!token) return false;
  const hasHangul = /[가-힣]/.test(token);
  const after = hasHangul ? '(?=$|[^가-힣A-Za-z0-9_-]|[은는이가을를의에도만과와](?![가-힣]))' : '(?![A-Za-z0-9_-])';
  return new RegExp(`(?<![A-Za-z0-9_가-힣.-])${escRe(token)}${after}`, 'i').test(haystack);
};

// reportsInput이 배열([최신, 이전, ...])이면 최신 보고의 사유 절부터 합쳐 확인한다(차단 뒤 고쳐 쓴 사유가 우선).
export function verifyTestChangeReasons(modifiedTests, reportsInput) {
  if (!modifiedTests.length) return { ok: true, hasSection: true, missing: [], relaxedMissing: [] };
  const reports = Array.isArray(reportsInput) ? reportsInput : [reportsInput];
  const sections = [];
  for (const r of reports) {
    if (!r) continue;
    const sec = sectionText(r, '테스트\\s*변경\\s*사유') ?? reasonText(r, '테스트 변경 사유');
    if (sec) sections.push(sec.replace(/\\/g, '/'));
  }
  if (!sections.length) {
    return {
      ok: false,
      hasSection: false,
      missing: modifiedTests,
      relaxedMissing: modifiedTests.filter(t => t.relaxations.length || t.assertDropped || t.skipAdded || t.trivialAdded || t.deleted),
    };
  }
  const combinedSection = sections.join('\n');
  const baseCounts = new Map();
  for (const t of modifiedTests) {
    const b = path.basename(t.file).toLowerCase();
    baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
  }
  const missing = [];
  for (const t of modifiedTests) {
    const rel = t.file.replace(/\\/g, '/');
    const base = path.basename(rel);
    const dupBase = (baseCounts.get(base.toLowerCase()) || 0) > 1;
    const parentAndBase = rel.split('/').slice(-2).join('/');
    const stem = base.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go)$|\.tests?\.ps1$/i, '');
    const shortStem = stem.replace(/\.(?:contract|unit|integration)$/i, '');
    const aliases = [rel];
    if (dupBase) aliases.push(parentAndBase);
    else {
      aliases.push(base);
      if (stem.length >= 4) aliases.push(stem);
      if (shortStem.length >= 6 && shortStem !== stem) aliases.push(shortStem);
    }
    if (!aliases.some(alias => tokenMentioned(combinedSection, alias))) missing.push(t);
  }
  const relaxedMissing = missing.filter(t => t.relaxations.length || t.assertDropped || t.skipAdded || t.trivialAdded || t.deleted);
  return { ok: missing.length === 0, hasSection: true, missing, relaxedMissing };
}

// ── 종료 판정 ───────────────────────────────────────────────────────────────

function compose(issues, n, max) {
  const lines = [`[완료 검사] 종료를 막았습니다(이번 턴 ${n}/${max}). 실패를 그대로 보고해도 됩니다. 그때는 원인과 근거, 시도한 것, 다음 단계를 함께 적으세요.`, ''];
  issues.forEach((issue, i) => lines.push(`${i + 1}. [${issue.tag}] ${issue.text}`));
  if (n >= max) lines.push('', '이번이 이 턴의 마지막 차단입니다. 해결하지 못한 항목은 최종 답 맨 앞에 "완료 검사 경고:"로 그대로 적으세요.');
  return lines.join('\n');
}

const WAITING_FOR_REVIEW = /(?:검토\s*(?:비서|결과)|답(?:을|이)?)\s*(?:기다리|대기|오면|끝나면|도착하면)/i;

function resolveReviewEntries(reviews = []) {
  const byKey = new Map();
  for (const r of reviews) {
    const key = r.outputFile ? `file:${pathKey(r.outputFile)}` : `id:${r.id || r.at}`;
    const raw = r.outputFile ? (readText(r.outputFile) ?? r.rawText ?? '') : (r.rawText ?? '');
    const parsed = parseReviewOutput(raw);
    byKey.set(key, { ...r, ...parsed });
  }
  return [...byKey.values()];
}

export async function decideStop({ entries, finalText, reviews = [], libraryRoot, stateDir = STATE_DIR, blocksSoFar = 0, maxBlocks = MAX_STOP_BLOCKS, budgetMs = STOP_BUDGET_MS, runner = runRegistered }) {
  const started = Date.now();
  const indexed = entries.map((e, i) => ({ ...e, i }));
  const edits = indexed.filter(e => e.k === 'edit'), runs = indexed.filter(e => e.k === 'run');
  const reports = indexed.filter(e => e.k === 'report');
  const resolvedReviews = resolveReviewEntries([...entries.filter(e => e.k === 'review'), ...reviews]);
  const activeReviews = resolvedReviews.filter(r => r.status === 'items');
  const pendingReviews = resolvedReviews.filter(r => r.status === 'pending');
  const unparsedReviews = resolvedReviews.filter(r => r.status === 'unparsed');
  const clearedEarly = resolvedReviews.filter(r => r.status === 'none' || r.status === 'failed').map(r => r.id || r.outputFile);
  const final = String(finalText ?? '');

  // 백그라운드 검토 비서의 답을 기다리며 턴을 잠시 멈출 때는 원장(snap/edit/ask)을 비우지 않고 통과시킨다.
  if (pendingReviews.length && !activeReviews.length && WAITING_FOR_REVIEW.test(final)) {
    return { allow: true, keepLedger: true, ...(clearedEarly.length ? { resolvedReviewKeys: clearedEarly } : {}) };
  }

  if (!edits.length && !runs.length && !activeReviews.length && !unparsedReviews.length) {
    return clearedEarly.length ? { allow: true, resolvedReviewKeys: clearedEarly } : { allow: true };
  }
  const paths = libraryPaths(libraryRoot), registry = readRegistry(paths.registry);
  const issues = [], notices = [];
  const ack = mentionsFailure(final);
  const projects = new Map();
  const projectFor = async file => { if (!projects.has(file)) projects.set(file, await projectOf(file, registry)); return projects.get(file); };

  const codeEdits = edits.filter(e => VERIFIED_KINDS.has(e.cls));
  const lastCode = codeEdits.at(-1)?.i ?? -1;
  const afterLast = runs.filter(r => r.i > lastCode);
  const lastVerify = afterLast.filter(r => r.verify).at(-1);

  // 0a. 검토 비서 지적 1:1 전수 대조 (느린 등록 명령보다 먼저 실행한다).
  const satisfiedReviewKeys = [...clearedEarly];
  for (const rev of unparsedReviews) {
    notices.push(`[검토 파싱 불가] 검토 비서 출력(${rev.outputFile || rev.source})에서 문제 목록을 해석하지 못했습니다. 원문을 직접 확인하세요.`);
    satisfiedReviewKeys.push(rev.id || rev.outputFile);
  }
  const annotatedActive = annotateReviewLabels(activeReviews);
  const isParallelReviews = annotatedActive.length > 1;
  for (const rev of annotatedActive) {
    // 최신 보고가 먼저 오도록 정렬해, 차단 뒤 고쳐 쓴 반영/근거가 옛 기각을 덮어쓴다.
    const postReports = [final, ...reports.filter(r => r.at >= (rev.at || 0)).map(r => r.text).reverse()].filter(Boolean);
    const scopedReports = scopeReportsForReview(postReports, rev, annotatedActive);
    const cov = verifyReviewCoverage(rev.items, scopedReports);
    if (cov.ok) {
      satisfiedReviewKeys.push(rev.id || rev.outputFile);
    } else {
      const parts = [];
      if (cov.missing.length) parts.push(`미대응 번호: ${cov.missing.map(i => `#${i.num}(${i.severity})`).join(', ')}`);
      if (cov.weakDismissal.length) parts.push(`근거 부족한 기각: ${cov.weakDismissal.map(i => `#${i.num}`).join(', ')}(파일:줄·코드 인용·테스트 실측 근거 필요)`);
      if (cov.weakDeferral.length) parts.push(`리스크 설명 부족한 보류: ${cov.weakDeferral.map(i => `#${i.num}`).join(', ')}`);
      const parallelHint = isParallelReviews
        ? ` (${rev.label} — 복수 검토(${annotatedActive.map(r => r.label).join(', ')})가 활성 상태이므로 각 검토 이름으로 소제목이나 접두어를 구분해 대응하세요)`
        : '';
      issues.push({ tag: '검토 지적 미대응', text: `검토 비서 지적 ${rev.items.length}건${parallelHint}을 숫자 요약으로 뭉뚱그리지 말고 1번~${rev.items.length}번 전 항목을 '검토 대응:' 절에 \`반영 / 기각(+실측 근거) / 보류(+리스크)\`로 1:1 대응하세요. ${parts.join(' · ')}.` });
    }
    const cheapFlags = detectCheapDefenseDismissals(rev.items, scopedReports);
    for (const f of cheapFlags) {
      const labelTag = isParallelReviews ? `[${rev.label}] ` : '';
      notices.push(`[저비용 방어 기각 플래그] ${labelTag}검토 #${f.num}(${f.severity}) '${f.title}' — 저비용 방어 보강 지적을 호출 경로 가정으로 기각했습니다: ${f.excerpt}`);
    }
  }

  // 0b. 기존 테스트 파일 Diff 사유 전수 검증 + 테스트 약화 (등록 명령보다 먼저 실행한다).
  const lastTestEditAt = edits.filter(e => e.cls === 'test').at(-1)?.at ?? 0;
  const testReports = [final, ...reports.filter(r => r.at >= lastTestEditAt).map(r => r.text).reverse()].filter(Boolean);
  const { modified: allModifiedTests, weakening: weakened } = await existingTestChanges(entries);
  const editedKeys = new Set(edits.map(e => pathKey(e.file)));
  const hasShellWrite = runs.some(r => r.write);
  const attributedTests = [];
  const unattributedTests = [];
  for (const t of allModifiedTests) {
    const fullKey = t.root ? pathKey(path.join(t.root, t.file)) : pathKey(t.file);
    const isWeak = t.assertDropped || t.skipAdded > 0 || t.trivialAdded > 0 || t.deleted || t.relaxations.length > 0;
    if (editedKeys.has(fullKey) || hasShellWrite || isWeak) attributedTests.push(t);
    else if (codeEdits.length) unattributedTests.push(t);
  }
  if (unattributedTests.length) {
    notices.push(`[귀속 미확인 테스트 변경] 이번 턴 편집 기록 밖에서 수정된 기존 테스트: ${unattributedTests.map(t => t.file).join(', ')}`);
  }
  const hasAnyTestReason = testReports.some(r => reasonGiven(r, '테스트 변경 사유') || sectionText(r, '테스트\\s*변경\\s*사유'));
  if (weakened.length && !hasAnyTestReason) {
    issues.push({ tag: '테스트 약화', text: `이번 턴에 테스트가 약해졌습니다: ${weakened.join('; ')}. 약화했다면 되돌리고, 바꿔야 했다면 보고에 '테스트 변경 사유:'와 함께 무엇을 왜 바꿨는지 근거를 적으세요.` });
  } else if (attributedTests.length) {
    const testCheck = verifyTestChangeReasons(attributedTests, testReports);
    if (!testCheck.ok) {
      const relaxedNames = testCheck.relaxedMissing.map(t => `${t.file}${t.deleted ? '(삭제)' : ''}${t.relaxations.length ? ` [${t.relaxations.join(', ')}]` : t.assertDropped ? ` [단언 ${t.assertsBefore}→${t.assertsAfter}]` : ''}`);
      const missingNames = testCheck.missing.map(t => t.file);
      const tag = testCheck.relaxedMissing.length ? '단언 완화 의심' : '테스트 변경 사유 누락';
      const detail = testCheck.relaxedMissing.length
        ? `단언 축소·완화가 감지된 기존 테스트 파일의 사유가 빠졌습니다: ${relaxedNames.join(', ')}. (누락 전체: ${missingNames.join(', ')})`
        : `기존 테스트 파일이 수정됐으나 '테스트 변경 사유:'에 파일명이 빠졌습니다: ${missingNames.join(', ')}.`;
      issues.push({ tag, text: `${detail} 각 수정 테스트 파일명(또는 모듈명)과 변경 근거를 '테스트 변경 사유:'에 빠짐없이 적으세요.` });
    }
  }

  // 등록 명령: 에이전트가 같은 명령을 그대로 돌려 통과했거나, 같은 지문으로 통과한 기록이 있으면 다시 돌리지 않는다.
  const passed = new Set();
  let registryFailed = false;
  const touched = new Map();
  for (const e of edits.filter(e => REGISTRY_KINDS.has(e.cls))) { const p = await projectFor(e.file); if (p.entry) touched.set(pathKey(p.entry.path), p.entry); }
  for (const entry of touched.values()) {
    const fp = await fingerprint(entry), name = path.basename(entry.path);
    if (passedWith(stateDir, entry) === fp) { passed.add(pathKey(entry.path)); continue; }
    if (afterLast.some(r => r.test && r.ok === true && !r.masked && sameCommand(r, entry))) { savePass(stateDir, entry, fp); passed.add(pathKey(entry.path)); continue; }
    if (ack && hasInsight(final)) continue;
    const remaining = budgetMs - (Date.now() - started);
    if (remaining < 10_000) { notices.push(`[등록 검사] ${name}: 시간 예산이 남지 않아 \`${entry.command}\`를 돌리지 못했습니다.`); continue; }
    const result = await runner(entry, { timeoutMs: Math.min(entry.timeoutSeconds * 1000, remaining), stateDir });
    if (result.skipped) { notices.push(`[등록 검사] ${name}: 다른 작업이 같은 검사를 돌리는 중이라 이번에는 건너뛰었습니다.`); continue; }
    if (result.ok) { savePass(stateDir, entry, fp); passed.add(pathKey(entry.path)); continue; }
    registryFailed = true;
    issues.push({ tag: '등록 검사 실패', text: `${name}에 등록한 검사 \`${entry.command}\`(${entry.runDir})가 ${result.timedOut ? `${entry.timeoutSeconds}초 시간 제한에 걸렸습니다` : `실패했습니다(종료 코드 ${result.exitCode})`}. 고쳐서 통과시키거나, 실패를 보고하고 원인과 다음 단계를 적으세요. 출력 끝:\n${result.tail}` });
  }

  // 1. 검증 없음: 실패한 실행만으로는 검증한 것으로 치지 않는다.
  let registryCovers = codeEdits.length > 0;
  for (const e of codeEdits) { const p = await projectFor(e.file); if (!p.entry || !passed.has(pathKey(p.entry.path))) { registryCovers = false; break; } }
  const verified = afterLast.some(r => r.verify && r.ok !== false) || registryCovers;
  const unverified = codeEdits.length > 0 && !verified;
  if (unverified && !admitsUnverified(final) && !(lastVerify?.ok === false)) issues.push({ tag: '검증 없음', text: `마지막 코드 편집(${path.basename(codeEdits.at(-1).file)}) 뒤에 실행한 검사가 없습니다. 관련 테스트나 프로그램을 실제로 실행해 결과를 보세요. 실행할 수 없으면 보고에 '미확인'과 그 이유를 적으세요.` });

  // 2. 실패를 완료로 보고: 마지막 편집 뒤 마지막 실행(검사 명령이든 프로그램 실행이든)이 실패했다.
  if (lastVerify?.ok === false && !ack) issues.push({ tag: '실패를 완료로 보고', text: `마지막 실행 \`${lastVerify.cmd.slice(0, 160)}\`가 실패했는데(${lastVerify.why || '실패'}) 보고에 실패가 드러나 있지 않습니다. 고쳐서 다시 통과시키거나, 실패를 그대로 보고하고 원인과 다음 단계를 적으세요.${lastVerify.masked ? ' 종료 코드를 가리는 형태(|| true, 파이프 등)의 실행은 출력의 실패 흔적으로 판정했습니다.' : ''}` });

  // 5. 화면 증거
  const ui = new Map();
  for (const e of edits.filter(e => e.cls === 'ui-script' || e.cls === 'ui-style')) {
    const p = await projectFor(e.file), item = ui.get(p.name) ?? { project: p, files: new Set(), lastAt: 0, lastScriptAt: 0 };
    item.files.add(path.basename(e.file)); item.lastAt = Math.max(item.lastAt, e.at);
    if (e.cls === 'ui-script') item.lastScriptAt = Math.max(item.lastScriptAt, e.at);
    ui.set(p.name, item);
  }
  if (ui.size && !reasonGiven(final, '증거 생략 사유')) {
    for (const [name, item] of ui) {
      const dir = path.join(paths.evidenceRoot, name).replace(/\\/g, '/');
      const missing = [];
      if (newestMedia(dir, IMAGE) < item.lastAt) missing.push('화면 캡처');
      if (item.lastScriptAt && newestMedia(dir, VIDEO) < item.lastScriptAt) missing.push('동작 영상');
      if (!missing.length) continue;
      const video = item.lastScriptAt ? ' --video --step "click:<선택자>"' : '';
      issues.push({ tag: '증거 없음', text: `${name}의 화면 파일(${[...item.files].slice(0, 4).join(', ')})을 고친 뒤에 남긴 증거가 없습니다(필요: ${missing.join(', ')}. 증거 폴더: ${dir}). 이렇게 남기고 보고에 경로를 적으세요: node "${paths.capture}" <주소 또는 HTML 파일> --evidence "${item.project.root}" --label "<확인한 것>"${video}. 남길 수 없으면 보고에 '증거 생략 사유:'와 이유를 적으세요.` });
    }
  }

  // 7. 동종 사례: 고치거나 바꾸라는 요청이면 같은 원인·패턴을 찾아본 흔적(검색)과 보고('동종 사례:')가 있어야 한다.
  const ask = entries.find(e => e.k === 'ask');
  // 고친 것이 실제로 실패해 원인을 적은 보고는 묻지 않는다(미확인으로 끝낸 완료 보고는 묻는다).
  const honestFailure = (lastVerify?.ok === false || registryFailed || declaresFailure(final)) && hasInsight(final);
  if (ask?.fix && !ask.limited && codeEdits.length && !honestFailure && !reasonGiven(final, '동종 사례 생략 사유')) {
    const searched = runs.some(r => r.search) || entries.some(e => e.k === 'search');
    const report = reasonText(final, '동종 사례');
    if (!report || (!searched && !LIMIT_NOTED.test(report))) issues.push({ tag: '동종 사례 미확인', text: `${!searched ? '이번 턴에 같은 원인·패턴을 찾는 검색이 없었습니다' : "보고에 '동종 사례:'가 없습니다"}. 고친 것과 같은 원인·패턴을 작업 범위의 저장소에서 검색해(rg, grep, Select-String 등) 다른 곳도 고치거나, 보고에 '동종 사례:'로 검색어와 범위, 찾은 수, 고친 수, 남긴 곳과 이유를 적으세요. 검색할 필요가 없었으면 '동종 사례 생략 사유:'와 이유를 적으세요.` });
  }

  // 6. 원인 없는 실패 보고
  const failureState = lastVerify?.ok === false || registryFailed || unverified;
  if (final.trim() && ((failureState && ack) || declaresFailure(final)) && !hasInsight(final)) issues.push({ tag: '원인 없는 실패 보고', text: '실패·미완료·미확인을 보고할 때는 원인(관찰한 증상과 근거: 명령 출력·파일·줄), 시도한 것과 결과, 확인하지 못한 것, 다음 단계를 적으세요.' });

  const notice = notices.length ? notices.join('\n') : null;
  const resolved = satisfiedReviewKeys.length ? { resolvedReviewKeys: satisfiedReviewKeys } : {};
  if (!issues.length) return { allow: true, notice, ...resolved };
  // 상한 도달 시 경고 후 미해결 검토도 함께 닫아 이후 무관한 턴을 계속 막지 않게 한다.
  if (blocksSoFar >= maxBlocks) {
    const allCloseKeys = [...new Set([...satisfiedReviewKeys, ...activeReviews.map(r => r.id || r.outputFile)])];
    return { allow: true, notice: [`완료 검사 경고: 차단 ${maxBlocks}회 뒤에도 남은 문제가 있습니다.`, ...issues.map(issue => `- [${issue.tag}] ${firstLine(issue.text)}`), ...notices].join('\n'), ...(allCloseKeys.length ? { resolvedReviewKeys: allCloseKeys } : {}) };
  }
  const reason = compose(issues, blocksSoFar + 1, maxBlocks) + (notice ? `\n\n${notice}` : '');
  return { block: true, reason, notice };
}

// ── 도구 호출 읽기 ──────────────────────────────────────────────────────────

const OLD_KEYS = /^(?:old_string|oldString|oldText|old|Target|TargetContent|OldContent|search)$/;
const NEW_KEYS = /^(?:new_string|newString|newText|new|Replacement|ReplacementContent|NewContent|replace)$/;
const CONTENT_KEYS = /^(?:content|Content|CodeContent|FileContent|text)$/;
const PATH_KEYS = ['file_path', 'path', 'Path', 'TargetFile', 'target_file', 'AbsolutePath', 'notebook_path'];

function editPairs(args) {
  const pairs = [];
  const visit = value => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    const keys = Object.keys(value), oldKey = keys.find(k => OLD_KEYS.test(k)), newKey = keys.find(k => NEW_KEYS.test(k));
    if (oldKey && newKey && typeof value[oldKey] === 'string' && typeof value[newKey] === 'string') pairs.push({ before: value[oldKey], after: value[newKey] });
    for (const k of keys) if (typeof value[k] === 'object') visit(value[k]);
  };
  visit(args);
  return pairs;
}

export function editCall(args, cwd) {
  const raw = PATH_KEYS.map(k => args?.[k]).find(v => typeof v === 'string' && v.trim());
  if (!raw) return null;
  const file = path.isAbsolute(raw) ? raw : path.resolve(cwd || '.', raw);
  const pairs = editPairs(args);
  const contentKey = Object.keys(args).find(k => CONTENT_KEYS.test(k) && typeof args[k] === 'string');
  // 덧붙이기 쓰기는 기존 내용을 바꾸지 않으므로 '빈 글에서 덧붙인 글로'의 편집으로 본다.
  if (!pairs.length && contentKey && (args.Append === true || args.append === true)) return { kind: 'edit', file, pairs: [{ before: '', after: args[contentKey] }] };
  return { kind: 'edit', file, pairs, content: pairs.length ? undefined : (contentKey ? args[contentKey] : args.new_source) };
}
const changedText = call => call.pairs?.length ? call.pairs.map(p => p.before + '\n' + p.after).join('\n') : (call.content ?? '');

const CLAUDE_EDIT = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_SHELL = new Set(['Bash', 'PowerShell', 'mcp__ade__terminal', 'mcp__terminal__run_in_terminal', 'mcp__Windows-MCP__PowerShell']);
const AGY_EDIT = new Set(['edit_file', 'write_file', 'write_to_file', 'create_file', 'replace_file_content', 'multi_replace_file_content']);
const PI_EDIT = new Set(['edit', 'write']);
const PI_SHELL = new Set(['bash', 'powershell', 'terminal']);
const CLAUDE_SEARCH = new Set(['Grep']);
const CLAUDE_REVIEW_TOOLS = new Set(['Agent']);
const PI_SEARCH = new Set(['grep']);
const PI_REVIEW_TOOLS = new Set(['delegate_tasks', 'wait_for_ade_task']);
// AGY는 최근 대화 40개에서 전용 검색 도구를 쓰지 않고 run_command로 검색했다. 이름에 grep이 든 도구와 codebase_search만 검색으로 친다.
const AGY_SEARCH = /grep|codebase_search/i;
const AGY_REVIEW_TOOLS = /delegate_tasks|wait_for_ade_task/i;

const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(textOf).join('\n') : value && typeof value === 'object' ? (typeof value.text === 'string' ? value.text : [value.stdout, value.stderr, value.content, value.output].filter(v => v !== undefined).map(textOf).join('\n')) : '';
const runDir = (cwd, given) => typeof given === 'string' && given.trim() ? path.resolve(cwd, given) : cwd;

// 세션 단위로 미해결 검토 비서 기록을 보존한다(백그라운드 검토 대기 중 Stop이 지나가도 잃지 않게).
function reviewStore(stateDir, key) {
  const l = fileLedger(stateDir, 'reviews:' + key);
  return {
    list() {
      const active = new Map();
      for (const e of l.read()) {
        if (e.k === 'review') active.set(e.id || e.outputFile, e);
        else if (e.k === 'resolved' && Array.isArray(e.keys)) for (const k of e.keys) active.delete(k);
      }
      return [...active.values()];
    },
    add(entry) { l.append({ k: 'review', id: entry.id || crypto.randomUUID(), ...entry, at: entry.at ?? Date.now() }); },
    resolve(keys) { if (keys?.length) l.append({ k: 'resolved', keys, at: Date.now() }); },
    reset() { l.reset(); },
  };
}

// ── Claude Code ─────────────────────────────────────────────────────────────

export async function handleClaude(payload, { libraryRoot, worker = false, stateDir = STATE_DIR, runner } = {}) {
  const event = payload?.hook_event_name;
  if (!payload?.session_id) return null;
  const ledger = fileLedger(stateDir, 'claude:' + payload.session_id);
  const reviews = reviewStore(stateDir, 'claude:' + payload.session_id);
  const cwd = payload.cwd || process.cwd();
  const tool = payload.tool_name, input = payload.tool_input || {};
  if (event === 'UserPromptSubmit') {
    const prompt = String(payload.prompt ?? '');
    if (!/<task-notification>/i.test(prompt)) {
      ledger.reset();
      // 완료된 이전 턴 검토는 정리하고 아직 실행 중인(pending) 배경 검토만 남긴다.
      const doneKeys = resolveReviewEntries(reviews.list()).filter(r => r.status !== 'pending').map(r => r.id || r.outputFile);
      if (doneKeys.length) reviews.resolve(doneKeys);
      await beginTurn(ledger, { askText: prompt });
    }
    return null;
  }
  if (event === 'PreToolUse') {
    const call = CLAUDE_EDIT.has(tool) ? editCall(input, cwd) : CLAUDE_SHELL.has(tool) && typeof input.command === 'string' ? { kind: 'run', command: input.command } : null;
    if (!call) return null;
    await beginTurn(ledger, { cwd, file: call.file });
    const verdict = preCheck(call);
    return verdict ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: worker ? 'deny' : 'ask', permissionDecisionReason: verdict.message } } : null;
  }
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    await beginTurn(ledger, { cwd });
    const failed = event === 'PostToolUseFailure';
    if (CLAUDE_SEARCH.has(tool)) { if (!failed) ledger.append({ k: 'search', at: Date.now() }); return null; }
    if (CLAUDE_EDIT.has(tool)) { if (!failed) { const call = editCall(input, cwd); if (call) recordEdit(ledger, call.file, changedText(call)); } return null; }
    if (CLAUDE_REVIEW_TOOLS.has(tool)) {
      if (!failed) {
        const output = textOf(payload.tool_response);
        const outputFile = extractBackgroundOutputPath(payload.tool_response, output);
        if (outputFile) reviews.add({ source: tool, outputFile, rawText: output });
        else if (REVIEW_LIST_HEADING.test(output)) reviews.add({ source: tool, rawText: output });
      }
      return null;
    }
    if (CLAUDE_SHELL.has(tool) && typeof input.command === 'string') {
      const output = failed ? String(payload.error ?? '') : textOf(payload.tool_response);
      const code = exitCodeFrom(output);
      await recordCommand(ledger, { command: input.command, cwd: runDir(cwd, input.cwd), exitCode: code ?? (failed ? 1 : tool.startsWith('mcp__') ? null : 0), output, failed });
      if (!failed && REVIEW_SCRIPT_RE.test(input.command)) {
        const outputFiles = extractReviewOutputPaths(payload.tool_response, output, input.command, runDir(cwd, input.cwd));
        if (outputFiles.length) {
          for (const outputFile of outputFiles) reviews.add({ source: 'review-secretary', outputFile, rawText: '' });
        } else {
          reviews.add({ source: 'review-secretary', rawText: output });
        }
      }
    }
    return null;
  }
  // 서브에이전트의 편집도 같은 세션 기록에 쌓여 주 에이전트의 Stop에서 함께 본다(SubagentStop은 걸지 않는다).
  if (event === 'Stop') {
    const entries = ledger.read();
    const finalText = payload.last_assistant_message ?? '';
    const decision = await decideStop({ entries, finalText, reviews: reviews.list(), libraryRoot, stateDir, blocksSoFar: entries.filter(e => e.k === 'block').length, runner });
    if (decision.block) {
      ledger.append({ k: 'report', text: finalText, at: Date.now() });
      ledger.append({ k: 'block', at: Date.now() });
      return { decision: 'block', reason: decision.reason };
    }
    if (decision.resolvedReviewKeys?.length) reviews.resolve(decision.resolvedReviewKeys);
    if (!decision.keepLedger) ledger.reset();
    return decision.notice ? { systemMessage: decision.notice } : null;
  }
  return null;
}

export const CLAUDE_HOOK_TOOLS = [...CLAUDE_EDIT, ...CLAUDE_SHELL].join('|');
// 검색·검토 도구는 결과만 기록하면 되므로 PreToolUse에는 걸지 않는다(호출마다 프로세스를 띄우지 않게).
export const CLAUDE_RECORD_TOOLS = [...CLAUDE_EDIT, ...CLAUDE_SHELL, ...CLAUDE_SEARCH, ...CLAUDE_REVIEW_TOOLS].join('|');

// Claude Code 설정의 hooks 값. 전역 ~/.claude/settings.json과 ADE의 Claude 워커가 같은 모양을 쓴다. Stop은 등록 명령을 돌리므로 길게 준다.
export function claudeHooks(command) {
  const hooks = timeout => [{ type: 'command', command, timeout }];
  return {
    UserPromptSubmit: [{ hooks: hooks(10) }],
    PreToolUse: [{ matcher: CLAUDE_HOOK_TOOLS, hooks: hooks(15) }],
    PostToolUse: [{ matcher: CLAUDE_RECORD_TOOLS, hooks: hooks(15) }],
    PostToolUseFailure: [{ matcher: CLAUDE_HOOK_TOOLS, hooks: hooks(15) }],
    Stop: [{ hooks: hooks(600) }],
  };
}

// ── AGY ─────────────────────────────────────────────────────────────────────

export const isAdeLaunched = (env = process.env) => env.ADE_AGY_ACP === '1' || Boolean(env.ADE_PI_CONSOLE_ID);

export function agyFinalText(transcriptPath) {
  const text = readText(transcriptPath);
  if (text === null) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('PLANNER_RESPONSE')) continue;
    try { const step = JSON.parse(lines[i]); if (step.type === 'PLANNER_RESPONSE') return typeof step.content === 'string' && !step.tool_calls?.length ? step.content : null; } catch {}
  }
  return null;
}

export async function handleAgy(payload, { libraryRoot, stateDir = STATE_DIR, env = process.env, runner } = {}) {
  const event = payload?.hookEventName;
  if (!payload?.conversationId) return event === 'Stop' ? { decision: 'allow' } : null;
  const ledger = fileLedger(stateDir, 'agy:' + payload.conversationId);
  const reviews = reviewStore(stateDir, 'agy:' + payload.conversationId);
  // 차단 수는 턴 기록과 따로 센다. 새 턴(continuationActive=false)의 Stop과 통과 때만 비운다.
  const blocks = fileLedger(stateDir, 'agy-blocks:' + payload.conversationId);
  const cwd = payload.cwd || process.cwd();
  // 이어가기 도중에는 lastUserInput이 주입된 이유 글로 바뀔 수 있어, 차단이 걸려 있는 동안에는 입력 글로 새 턴을 가르지 않는다.
  const turnKey = payload.lastUserInput && !blocks.read().length ? sha(payload.lastUserInput).slice(0, 16) : null;
  const call = payload.toolCall, name = String(call?.name || ''), args = call?.args || {};
  if (event === 'PreToolUse') {
    const parsed = AGY_EDIT.has(name) ? editCall(args, cwd) : name === 'run_command' && typeof args.CommandLine === 'string' ? { kind: 'run', command: args.CommandLine } : null;
    if (!parsed) return null;
    await beginTurn(ledger, { turnKey, cwd, file: parsed.file, askText: payload.lastUserInput });
    const verdict = preCheck(parsed);
    // ADE가 띄운 AGY는 묻는 요청이 ADE의 자동 승인으로 넘어가므로 막고, 단독 AGY는 사용자에게 매번 묻는다.
    return verdict ? { decision: isAdeLaunched(env) ? 'deny' : 'force_ask', reason: verdict.message } : null;
  }
  if (event === 'PostToolUse') {
    await beginTurn(ledger, { turnKey, cwd, askText: payload.lastUserInput });
    const failed = Boolean(payload.error);
    if (AGY_SEARCH.test(name)) { if (!failed) ledger.append({ k: 'search', at: Date.now() }); return null; }
    if (AGY_EDIT.has(name)) { if (!failed) { const parsed = editCall(args, cwd); if (parsed) recordEdit(ledger, parsed.file, changedText(parsed)); } return null; }
    if (AGY_REVIEW_TOOLS.test(name)) {
      if (!failed) {
        for (const text of extractReviewOutputsFromDelegation(payload.result)) {
          if (REVIEW_LIST_HEADING.test(text)) reviews.add({ source: name, rawText: text });
        }
      }
      return null;
    }
    if (name === 'run_command' && typeof args.CommandLine === 'string') {
      const output = `${payload.result ?? ''}\n${payload.error ?? ''}`;
      await recordCommand(ledger, { command: args.CommandLine, cwd: runDir(cwd, args.Cwd), exitCode: exitCodeFrom(output), output, failed });
      if (!failed && REVIEW_SCRIPT_RE.test(args.CommandLine)) {
        const outputFiles = extractReviewOutputPaths(null, output, args.CommandLine, runDir(cwd, args.Cwd));
        if (outputFiles.length) {
          for (const outputFile of outputFiles) reviews.add({ source: 'review-secretary', outputFile, rawText: '' });
        } else {
          reviews.add({ source: 'review-secretary', rawText: output });
        }
      }
    }
    return null;
  }
  if (event === 'Stop') {
    if (payload.fullyIdle === false) return { decision: 'allow' };
    if (!payload.continuationActive) blocks.reset();
    if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') { ledger.reset(); blocks.reset(); return { decision: 'allow' }; }
    let entries = ledger.read();
    const head = entries.find(e => e.k === 'turn'), key = payload.lastUserInput ? sha(payload.lastUserInput).slice(0, 16) : null;
    if (key && head?.key && head.key !== key && !payload.continuationActive) { ledger.reset(); entries = []; }
    const finalText = agyFinalText(payload.transcriptPath) ?? '';
    const decision = await decideStop({ entries, finalText, reviews: reviews.list(), libraryRoot, stateDir, blocksSoFar: blocks.read().length, runner });
    if (decision.block) {
      ledger.append({ k: 'report', text: finalText, at: Date.now() });
      blocks.append({ k: 'block', at: Date.now() });
      return { decision: 'continue', reason: decision.reason };
    }
    if (decision.resolvedReviewKeys?.length) reviews.resolve(decision.resolvedReviewKeys);
    // AGY의 Stop은 통과할 때 사용자에게 글을 보일 통로가 없어 알림(notice)은 버린다. 상한 차단 문구가 최종 답에 경고를 적게 한다.
    if (!decision.keepLedger) ledger.reset();
    blocks.reset();
    return { decision: 'allow' };
  }
  return null;
}

// ── Pi(ADE) ─────────────────────────────────────────────────────────────────

export function lastAssistantText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant') continue;
    return typeof m.content === 'string' ? m.content : (m.content || []).filter(part => part?.type === 'text').map(part => part.text).join('\n');
  }
  return '';
}

// libraryRoot가 없으면(지인 배포 등) 아무것도 하지 않는 확장을 돌려준다.
export function createPiCompletionGuard({ libraryRoot, cwd, stateDir = STATE_DIR, runner } = {}) {
  const ledger = memoryLedger();
  const pendingReviews = new Map();
  let continuing = false;
  if (!libraryRoot) return { reset() {}, userTurn() {}, async toolCall() {}, async toolResult() {}, async beforeSettle() {} };
  const parse = (toolName, input) => PI_EDIT.has(toolName) ? editCall(input || {}, cwd) : PI_SHELL.has(toolName) && typeof input?.command === 'string' ? { kind: 'run', command: input.command } : null;
  return {
    reset() { continuing = false; ledger.reset(); pendingReviews.clear(); },
    // Stop이 이어가게 한 직후의 요청을 새 턴으로 착각해 차단 수를 지우지 않게 한다.
    userTurn(prompt) {
      if (continuing) { continuing = false; return; }
      ledger.reset();
      for (const r of resolveReviewEntries([...pendingReviews.values()])) {
        if (r.status !== 'pending') pendingReviews.delete(r.id || r.outputFile);
      }
      if (prompt) void beginTurn(ledger, { askText: prompt });
    },
    async toolCall(event, ctx) {
      const call = parse(event?.toolName, event?.input);
      if (!call) return undefined;
      await beginTurn(ledger, { cwd, file: call.file });
      const verdict = preCheck(call);
      if (!verdict) return undefined;
      if (ctx?.hasUI && typeof ctx.ui?.confirm === 'function') {
        try { if (await ctx.ui.confirm('완료 검사: 테스트 약화', `${verdict.message}\n\n그래도 진행할까요?`)) return undefined; } catch {}
      }
      return { block: true, reason: verdict.message };
    },
    async toolResult(event) {
      if (PI_SEARCH.has(event?.toolName)) { await beginTurn(ledger, { cwd }); if (!event.isError) ledger.append({ k: 'search', at: Date.now() }); return; }
      if (PI_REVIEW_TOOLS.has(event?.toolName)) {
        if (!event.isError) {
          for (const text of extractReviewOutputsFromDelegation(event.details ?? event.content)) {
            if (REVIEW_LIST_HEADING.test(text)) {
              const id = crypto.randomUUID();
              pendingReviews.set(id, { k: 'review', id, source: event.toolName, rawText: text, at: Date.now() });
            }
          }
        }
        return;
      }
      const call = parse(event?.toolName, event?.input);
      if (!call) return;
      await beginTurn(ledger, { cwd });
      if (call.kind === 'edit') { if (!event.isError) recordEdit(ledger, call.file, changedText(call)); return; }
      const output = textOf(event.content);
      const code = Number.isInteger(event.details?.exitCode) ? event.details.exitCode : exitCodeFrom(output);
      await recordCommand(ledger, { command: call.command, cwd: runDir(cwd, event.input?.cwd), exitCode: code ?? (event.isError ? 1 : null), output, failed: Boolean(event.isError) });
      if (!event.isError && REVIEW_SCRIPT_RE.test(call.command)) {
        const outputFiles = extractReviewOutputPaths(event.details, output, call.command, runDir(cwd, event.input?.cwd));
        if (outputFiles.length) {
          for (const outputFile of outputFiles) pendingReviews.set(outputFile, { k: 'review', id: outputFile, source: 'review-secretary', outputFile, rawText: '', at: Date.now() });
        } else {
          const id = crypto.randomUUID();
          pendingReviews.set(id, { k: 'review', id, source: 'review-secretary', rawText: output, at: Date.now() });
        }
      }
    },
    async beforeSettle(event) {
      continuing = false;
      if (event?.outcome && event.outcome !== 'completed') { ledger.reset(); return undefined; }
      const entries = ledger.read();
      const finalText = lastAssistantText(event?.context?.llmMessages || event?.context?.contextMessages || []);
      const decision = await decideStop({ entries, finalText, reviews: [...pendingReviews.values()], libraryRoot, stateDir, blocksSoFar: entries.filter(e => e.k === 'block').length, runner });
      if (decision.block) {
        ledger.append({ k: 'report', text: finalText, at: Date.now() });
        ledger.append({ k: 'block', at: Date.now() });
        continuing = true;
        return { continue: true, entries: [{ type: 'custom_message', customType: 'completion_guard', content: decision.reason, display: false }] };
      }
      if (decision.resolvedReviewKeys?.length) for (const k of decision.resolvedReviewKeys) pendingReviews.delete(k);
      if (!decision.keepLedger) ledger.reset();
      return decision.notice ? { entries: [{ type: 'custom_message', customType: 'completion_guard', content: decision.notice, display: true }] } : undefined;
    },
  };
}

// ADE의 Pi 메인(pi-host.mjs)과 Pi 워커(worker.mjs)가 확장 공장에서 부른다. 세션을 바꾸면(/resume, 새 세션) 기록을 비운다.
export function installPiCompletionGuard(pi, options) {
  const guard = createPiCompletionGuard(options);
  pi.on('session_start', () => { guard.reset(); });
  pi.on('before_agent_start', event => { if (event?.messageType === 'user') guard.userTurn(event.prompt); });
  pi.on('tool_call', (event, ctx) => guard.toolCall(event, ctx));
  pi.on('tool_result', async event => { await guard.toolResult(event); });
  pi.on('agent_before_settle', event => guard.beforeSettle(event));
  return guard;
}

// ── 명령줄 ──────────────────────────────────────────────────────────────────

async function runCli() {
  const args = process.argv.slice(2), harness = args[0];
  const at = args.indexOf('--library');
  const libraryRoot = at >= 0 && args[at + 1] ? args[at + 1] : path.resolve(import.meta.dirname, '../..');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  let payload = {};
  try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return; }
  let out = null;
  // 훅이 스스로 실패하면 작업을 멈추지 않는다(AGY Stop은 명시적 allow를 낸다).
  try {
    if (harness === 'claude') out = await handleClaude(payload, { libraryRoot, worker: args.includes('--worker') });
    else if (harness === 'agy') out = await handleAgy(payload, { libraryRoot });
  } catch (error) {
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.appendFileSync(path.join(STATE_DIR, 'errors.log'), `${new Date().toISOString()} ${harness} ${payload?.hook_event_name || payload?.hookEventName}: ${error?.stack || error}\n`); } catch {}
    out = harness === 'agy' && payload?.hookEventName === 'Stop' ? { decision: 'allow' } : null;
  }
  // AGY PreToolUse는 빈 출력만 통과로 본다({}는 거부). 바꿀 것이 없으면 아무것도 쓰지 않는다.
  if (out) process.stdout.write(JSON.stringify(out) + '\n');
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)); }
}

if (isDirectEntry()) void runCli();
