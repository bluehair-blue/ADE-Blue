import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {fromMarkdown} from 'mdast-util-from-markdown';

export const editorExtensions = new Set((
 'md markdown mdown mkd txt rst adoc log csv tsv json jsonl jsonc ndjson yaml yml toml ini cfg conf xml xsd ' +
 'js jsx mjs cjs ts tsx mts cts html htm css scss sass less vue svelte py pyi ipynb rb rs go java kt kts ' +
 'c h cc cpp hpp cs fs fsx vb swift php lua r sql sh bash zsh fish ps1 psm1 psd1 bat cmd ' +
 'dart zig ex exs scala csproj sln props targets gradle cmake tex diff patch lock properties env'
).split(/\s+/));
export const editorNames = /^(readme|license|copying|changelog|dockerfile|makefile|procfile|gemfile|rakefile|\.env(?:\..*)?|\.gitignore|\.gitattributes|\.editorconfig)$/i;
// For launchable artifacts, show the containing folder instead of executing them.
export const launchable = /\.(exe|com|msi|msp|msix|scr|pif|lnk|url|hta|cpl|msc|reg|vbs|vbe|wsf|wsh|jse|appref-ms|application)$/i;
// Windows Terminal hands file: links to ShellExecute, which reads each %XX as one ANSI byte, so non-ASCII names must stay unescaped.
const shellFileURL = file => pathToFileURL(file).href.replace(/(?:%[89a-f][\da-f])+/gi, bytes => decodeURIComponent(bytes));

// 링크 주소나 인라인 코드가 가리키는 로컬 경로와 줄 위치. 그 파일이 있는지는 보지 않는다.
export function localFileReference(value, cwd, {literal = false} = {}) {
 if (!value || !cwd || /[\x00-\x1f\x7f]/.test(value)) return;
 let name = value, position = '';
 try {
  if (!literal) {
   if (value.startsWith('#')) return;
   if (/^file:/i.test(value)) {
    const url = new URL(value);
    if (url.hostname && url.hostname !== 'localhost') return;
    name = fileURLToPath(url);
    const line = /^#L(\d+)(?:C(\d+))?$/i.exec(url.hash);
    if (line) position = ':' + line[1] + (line[2] ? ':' + line[2] : '');
   } else {
    // 쌍점 뒤가 줄 번호뿐이면(README.md:10) 스킴이 아니라 파일 이름이다.
    if (/^[a-z][\w+.-]*:(?!\d+(?::\d+)?$)/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return;
    const [pathname, fragment] = value.split('#', 2);
    name = decodeURIComponent(pathname);
    const line = /^L(\d+)(?:C(\d+))?$/i.exec(fragment || '');
    if (line) position = ':' + line[1] + (line[2] ? ':' + line[2] : '');
   }
  }
  if (process.platform === 'win32') name = name.replace(/^\/([a-z]:[\\/])/i, '$1');
  if (!name || /^[\\/]{2}/.test(name) || /[\x00-\x1f\x7f]/.test(name)) return;
  const location = /:(\d+)(?::(\d+))?$/.exec(name);
  if (location) { position = location[0]; name = name.slice(0, location.index); }
  if (process.platform === 'win32' && name.replace(/^[a-z]:[\\/]/i, '').includes(':')) return;
  return {file: path.resolve(cwd, name), position};
 } catch { return; }
}

export function piFileTarget(value, cwd, options) {
 const reference = localFileReference(value, cwd, options);
 if (!reference) return;
 const {file: absolute, position} = reference;
 try {
  const stat = fs.statSync(absolute, {throwIfNoEntry:false});
  if (!stat) return;
  if (stat.isDirectory()) return shellFileURL(absolute);
  if (!stat.isFile()) return;
  if (editorNames.test(path.basename(absolute)) || editorExtensions.has(path.extname(absolute).slice(1).toLowerCase())) {
   return 'vscode://file' + pathToFileURL(absolute).pathname + position;
  }
  return shellFileURL(launchable.test(absolute) ? path.dirname(absolute) : absolute);
 } catch { return; }
}

// createPiFileLinks가 만든 VS Code 주소인지. 같은 파일에서 다시 만든 주소와 같아야 한다(모델이 직접 적은 다른 vscode 주소는 받지 않는다).
function ownEditorLink(href, cwd) {
 const prefix = 'vscode://file/';
 if (!href.startsWith(prefix)) return;
 try { return piFileTarget(decodeURIComponent(href.slice(prefix.length)), cwd, {literal:true}) === href ? href : undefined; } catch { return; }
}
// Pi는 VS Code 주소를 링크로 그리지 않고, 실행 파일도 바로 여는 file: 주소로 만든다. 변환을 거치지 않는 메시지(요약, 사용자 글)의 링크까지 piFileTarget의 규칙을 따르게 한다.
export const withPiFileLinks = Base => class extends Base {
 getMarkdownThemeWithSettings() {
  const theme = super.getMarkdownThemeWithSettings(), cwd = this.sessionManager.getCwd();
  return {...theme, resolveLink: href => {
   const known = ownEditorLink(href, cwd) ?? piFileTarget(href, cwd);
   if (known) return known;
   const url = theme.resolveLink(href);
   return url && (piFileTarget(url, cwd) ?? url);
  }};
 }
};

// Transform only the display copy. Source offsets let us keep headings, lists,
// link labels and fenced examples exactly as the assistant wrote them.
export function createPiFileLinks(cwd) {
 return (source, {messageType}) => {
  if (messageType !== 'assistant' || !/[\x60\[<]/.test(source)) return source;
  const tree = fromMarkdown(source);
  const definitions = new Map(), edits = [];
  function index(node) {
   if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier,node.url);
   node.children?.forEach(index);
  }
  index(tree);
  function visit(node) {
   const inline = node.type === 'inlineCode';
   if (inline || node.type === 'link' || node.type === 'linkReference') {
    const target = piFileTarget(inline ? node.value : node.url ?? definitions.get(node.identifier), cwd, {literal:inline});
    if (target) {
     const {start,end} = node.position;
     const label = inline ? source.slice(start.offset,end.offset) : node.children.length
      ? source.slice(node.children[0].position.start.offset,node.children.at(-1).position.end.offset) : '';
     edits.push({start:start.offset,end:end.offset,text:'[' + label + '](<' + target + '>)'});
    }
   } else node.children?.forEach(visit);
  }
  visit(tree);
  let cursor = 0;
  const parts = [];
  for (const edit of edits) {
   parts.push(source.slice(cursor,edit.start),edit.text);
   cursor = edit.end;
  }
  return parts.join('') + source.slice(cursor);
 };
}
