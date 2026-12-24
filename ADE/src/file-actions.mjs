// 관제 화면 파일 링크·목록 항목의 안전한 점검, Windows 탐색기 위치 열기(/select), 허용 확장자 기본 앱 열기.
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { inside, resolveInside } from './library.mjs';
import { localFileReference, editorExtensions, editorNames, launchable } from './pi-file-links.mjs';
import { isHiddenPath, isSupportedPreviewFile } from './artifacts.mjs';

export const DEFAULT_APP_EXTENSIONS = new Set((
  'pdf png jpg jpeg gif webp bmp ico avif tif tiff ' +
  'txt md markdown mdown mkd csv tsv json jsonl log yaml yml toml ini ' +
  'docx xlsx pptx hwp hwpx odt ods odp psd ' +
  'mp4 webm mkv mov mp3 wav flac ogg m4a ' +
  'zip 7z rar tar gz'
).split(/\s+/));

// 기본 앱 열기에서 확장자 화이트리스트 외 이중으로 차단할 실행·매크로·스크립트·마운트 형식.
const BLOCKED_DEFAULT_EXT = /\.(?:exe|com|msi|msp|msix|scr|pif|lnk|url|hta|cpl|msc|reg|vbs|vbe|wsf|wsh|jse|appref-ms|application|bat|cmd|ps1|psm1|psd1|sh|bash|zsh|js|jsx|mjs|cjs|py|pyw|jar|doc|xls|ppt|docm|xlsm|pptm|rtf|xml|iso|img|vhd|vhdx|chm|html?|mht|mhtml|svg|scf|library-ms|search-ms|settingcontent-ms)$/i;

const EXPLORER_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
const REG_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
const VSCODE_CACHE_MS = 10 * 60 * 1000;

function coded(code, message, status = 422, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra });
}

function isSafeLocalPath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath || /[\x00-\x1f\x7f"]/.test(filePath)) return false;
  if (/^\\\\|^\/\//.test(filePath)) return false;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:\\/.test(filePath)) return false;
    // 드라이브 콜론 외 추가 콜론(NTFS 대체 데이터 스트림)을 차단한다.
    if (filePath.slice(3).includes(':')) return false;
    // Windows가 끝의 점·공백을 벗겨 확장자를 바꾸는 우회("evil.exe.")를 차단한다.
    const segments = filePath.slice(3).split(/[\\/]+/).filter(Boolean);
    if (segments.some(seg => /[. ]$/.test(seg))) return false;
  }
  return true;
}

function parsePosition(position) {
  const m = /^:(\d+)(?::(\d+))?$/.exec(String(position || ''));
  if (!m) return { line: null, col: null };
  return { line: Number(m[1]), col: m[2] ? Number(m[2]) : null };
}

function detectVscodeSync({ execFileSync = childProcess.execFileSync, platform = process.platform } = {}) {
  if (platform !== 'win32') return false;
  try {
    execFileSync(REG_EXE, ['query', 'HKCR\\vscode'], { windowsHide: true, stdio: 'ignore', timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

export class FileActions {
  constructor({
    library,
    spawn = childProcess.spawn,
    detectVscode = null,
    platform = process.platform,
    now = Date.now,
  }) {
    this.library = library;
    this.spawn = spawn;
    this.detectVscode = detectVscode || (() => detectVscodeSync({ platform }));
    this.platform = platform;
    this.now = now;
    this._vscodeCache = null;
  }

  isVscodeAvailable() {
    const t = this.now();
    if (this._vscodeCache && t - this._vscodeCache.at < VSCODE_CACHE_MS) {
      return this._vscodeCache.available;
    }
    let available = false;
    try { available = Boolean(this.detectVscode()); } catch { available = false; }
    this._vscodeCache = { available, at: t };
    return available;
  }

  findOwner(filePath) {
    const projects = this.library.list();
    return projects
      .filter(candidate => inside(candidate.path, filePath))
      .sort((a, b) => b.path.length - a.path.length)[0] || null;
  }

  annotateFileEntries(projectId, entries) {
    const project = this.library.get(projectId);
    return entries.map(entry => {
      const rel = String(entry.path || entry.name || '');
      const protectedPath = isHiddenPath(rel);
      const directory = Boolean(entry.directory);
      const previewable = !directory && !protectedPath && isSupportedPreviewFile(path.join(project.path, rel));
      return { ...entry, previewable, protected: protectedPath };
    });
  }

  _resolveInput(payload = {}) {
    const projectId = typeof payload.projectId === 'string' && payload.projectId.trim() ? payload.projectId.trim() : null;
    const project = projectId ? this.library.list().find(p => p.id === projectId) || null : null;
    const from = typeof payload.from === 'string' && payload.from.trim() ? payload.from.trim() : '';
    const link = typeof payload.link === 'string' ? payload.link.trim() : '';
    const rawRelPath = typeof payload.path === 'string' ? payload.path : '';
    const relPath = rawRelPath.trim() ? rawRelPath.replace(/^\s+/, '') : '';

    if (link) {
      let base = project?.path || null;
      if (from) {
        if (!project) return { errorCode: 'PROJECT_UNKNOWN', errorMessage: '이 링크가 속한 프로젝트를 알 수 없습니다.', raw: link };
        try {
          base = path.dirname(resolveInside(project.path, from));
        } catch (err) {
          return { errorCode: 'LINK_ESCAPE', errorMessage: err.message, raw: link };
        }
      }
      const looksAbsolute = /^file:/i.test(link) || /^[A-Za-z]:[\\/]/.test(link);
      if (!base && !looksAbsolute) {
        return { errorCode: 'PROJECT_UNKNOWN', errorMessage: '이 링크가 속한 프로젝트를 알 수 없습니다.', raw: link };
      }
      const ref = localFileReference(link, base || process.cwd());
      if (!ref || !isSafeLocalPath(ref.file, this.platform)) {
        return { errorCode: 'NOT_FILE_LINK', errorMessage: '파일을 가리키는 유효한 로컬 경로가 아닙니다.', raw: link };
      }
      return { resolved: ref.file, position: ref.position || '', raw: link };
    }

    if (relPath !== '' || project) {
      if (project) {
        try {
          const resolved = resolveInside(project.path, relPath || '.');
          if (!isSafeLocalPath(resolved, this.platform)) {
            return { errorCode: 'NOT_FILE_LINK', errorMessage: '유효한 로컬 경로가 아닙니다.', raw: relPath };
          }
          return { resolved, position: '', raw: relPath };
        } catch (err) {
          return { errorCode: 'LINK_ESCAPE', errorMessage: err.message, raw: relPath };
        }
      }
      if (relPath && isSafeLocalPath(relPath, this.platform)) {
        return { resolved: path.resolve(relPath), position: '', raw: relPath };
      }
    }

    return { errorCode: 'NOT_FILE_LINK', errorMessage: '파일 경로가 비어 있습니다.', raw: '' };
  }

  inspect(payload = {}) {
    const input = this._resolveInput(payload);
    if (input.errorCode) {
      const raw = input.raw || '';
      return {
        ok: true,
        code: input.errorCode,
        reason: input.errorMessage,
        name: raw ? path.basename(raw) : '',
        dirDisplay: '',
        ext: '',
        kind: 'invalid',
        position: '',
        line: null,
        col: null,
        absolute: null,
        relative: null,
        projectId: null,
        projectName: null,
        exists: false,
        previewable: false,
        outsideProject: false,
        hidden: false,
        launchable: false,
        tags: [],
        vscodeAvailable: false,
        vscodeUri: null,
        parentFallback: null,
        actions: {
          preview: { allowed: false, reason: input.errorMessage },
          browse: { allowed: false, reason: input.errorMessage },
          reveal: { allowed: false, reason: input.errorMessage, label: '탐색기에서 위치 열기' },
          vscode: { allowed: false, reason: input.errorMessage },
          openDefault: { allowed: false, reason: input.errorMessage },
          copyFull: { allowed: Boolean(raw), value: raw },
          copyRelative: { allowed: false, value: '' },
          copyName: { allowed: Boolean(raw), value: raw ? path.basename(raw) : '' },
        },
      };
    }

    const { resolved, position } = input;
    const { line, col } = parsePosition(position);
    const initialOwner = this.findOwner(resolved);

    let lstat = null;
    try {
      lstat = fs.lstatSync(resolved);
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        return this._deniedInspect(resolved, initialOwner, position, line, col, 'ACCESS_DENIED', '파일에 접근할 권한이 없습니다.');
      }
    }

    if (!lstat) {
      // 파일이 없을 때: 같은 프로젝트 안의 가장 가까운 실존 상위 폴더만 폴백으로 허용한다(드라이브 루트·프로젝트 밖 제외).
      let parentFallback = null;
      if (initialOwner) {
        let cur = path.dirname(resolved);
        while (cur && inside(initialOwner.path, cur)) {
          try {
            const st = fs.statSync(cur);
            if (st.isDirectory()) {
              const realParent = fs.realpathSync.native(cur);
              const realOwner = fs.realpathSync.native(initialOwner.path);
              if (inside(realOwner, realParent) && isSafeLocalPath(realParent, this.platform)) {
                parentFallback = realParent;
              }
              break;
            }
          } catch { /* walk up */ }
          const next = path.dirname(cur);
          if (next === cur) break;
          cur = next;
        }
      }
      const relative = initialOwner ? path.relative(initialOwner.path, resolved) : null;
      const reason = '파일이 존재하지 않습니다.';
      return {
        ok: true,
        code: 'NOT_FOUND',
        reason,
        name: path.basename(resolved),
        dirDisplay: path.dirname(resolved),
        ext: path.extname(resolved).slice(1).toLowerCase(),
        kind: 'missing',
        position,
        line,
        col,
        absolute: resolved,
        relative,
        projectId: initialOwner?.id || null,
        projectName: initialOwner?.name || null,
        exists: false,
        previewable: false,
        outsideProject: !initialOwner,
        hidden: Boolean(relative && isHiddenPath(relative)),
        launchable: false,
        tags: ['존재하지 않음', ...(!initialOwner ? ['프로젝트 밖'] : [])],
        vscodeAvailable: false,
        vscodeUri: null,
        parentFallback,
        actions: {
          preview: { allowed: false, reason },
          browse: { allowed: false, reason },
          reveal: parentFallback
            ? { allowed: true, reason: '', label: '상위 폴더 열기' }
            : { allowed: false, reason: '열 수 있는 상위 프로젝트 폴더가 없습니다.', label: '탐색기에서 위치 열기' },
          vscode: { allowed: false, reason },
          openDefault: { allowed: false, reason },
          copyFull: { allowed: true, value: resolved },
          copyRelative: { allowed: Boolean(relative), value: relative || '' },
          copyName: { allowed: true, value: path.basename(resolved) },
        },
      };
    }

    let real;
    let stat;
    try {
      real = fs.realpathSync.native(resolved);
      stat = fs.statSync(real);
    } catch (err) {
      const code = err && (err.code === 'EACCES' || err.code === 'EPERM') ? 'ACCESS_DENIED' : 'LINK_ESCAPE';
      const msg = code === 'ACCESS_DENIED' ? '파일에 접근할 권한이 없습니다.' : '대상이 없는 연결 경로입니다.';
      return this._deniedInspect(resolved, initialOwner, position, line, col, code, msg);
    }

    if (!isSafeLocalPath(real, this.platform)) {
      return this._deniedInspect(resolved, initialOwner, position, line, col, 'NOT_FILE_LINK', '허용되지 않는 로컬 경로 형식입니다.');
    }

    const realOwner = this.findOwner(real);
    // 프로젝트 안의 경로가 심볼릭 링크·정션을 통해 등록된 프로젝트 밖으로 빠져나간 경우 차단한다.
    if (initialOwner && !realOwner) {
      return this._deniedInspect(resolved, initialOwner, position, line, col, 'LINK_ESCAPE', '외부로 연결된 심볼릭 링크·정션은 열 수 없습니다.');
    }

    const owner = realOwner || initialOwner;
    const outsideProject = !owner;
    const relative = owner ? path.relative(owner.path, real) : null;
    const isDir = stat.isDirectory();
    const isFile = stat.isFile();
    const baseName = path.basename(real);
    const ext = isFile ? path.extname(real).slice(1).toLowerCase() : '';
    const hidden = Boolean((relative && isHiddenPath(relative)) || isHiddenPath(baseName));
    const isLaunchable = isFile && launchable.test(real);
    const isBlockedDefault = isFile && (isLaunchable || BLOCKED_DEFAULT_EXT.test(real));
    const previewable = isFile && !outsideProject && !hidden && isSupportedPreviewFile(real);

    let code = 'OK';
    let reason = '';
    if (outsideProject) {
      code = 'OUTSIDE_PROJECT';
      reason = isDir ? '등록된 프로젝트 밖의 폴더입니다.' : '등록된 프로젝트 밖의 파일입니다.';
    } else if (hidden) {
      code = 'HIDDEN';
      reason = '보호 대상 파일이라 내용을 미리보기로 열 수 없습니다.';
    } else if (isDir) {
      code = 'DIRECTORY';
      reason = '폴더는 미리보기로 열 수 없습니다.';
    } else if (!previewable) {
      code = 'UNSUPPORTED_TYPE';
      reason = isLaunchable ? '실행 파일은 미리보기로 열 수 없습니다.' : '미리보기를 지원하지 않는 파일 형식입니다.';
    }

    const tags = [];
    if (outsideProject) tags.push('프로젝트 밖');
    if (hidden) tags.push('보호된 파일');
    if (isLaunchable) tags.push('실행 파일 · 위치만 열기');
    else if (isDir) tags.push('폴더');

    // 정책(사용자 확정): 프로젝트 밖·보호 파일은 위치 열기와 복사만 허용.
    const restrictedByPolicy = outsideProject || hidden;
    const restrictedReason = outsideProject
      ? '등록된 프로젝트 밖의 경로는 위치 열기와 복사만 허용됩니다.'
      : '보호 대상 파일은 위치 열기와 복사만 허용됩니다.';

    const vscodeAvailable = !restrictedByPolicy && this.isVscodeAvailable();
    const vscodeEligibleTarget = isDir || (isFile && !isLaunchable && (editorNames.test(baseName) || editorExtensions.has(ext)));
    const vscodeAllowed = !restrictedByPolicy && vscodeAvailable && vscodeEligibleTarget;
    const vscodeReason = restrictedByPolicy
      ? restrictedReason
      : !vscodeEligibleTarget
        ? '편집기로 열 수 없는 파일 형식입니다.'
        : !vscodeAvailable
          ? 'VS Code 연결이 감지되지 않았습니다.'
          : '';
    const vscodeUri = vscodeAllowed
      ? 'vscode://file' + pathToFileURL(real).pathname + (isFile ? position : '')
      : null;

    const openDefaultAllowed = isFile && !restrictedByPolicy && !isBlockedDefault && DEFAULT_APP_EXTENSIONS.has(ext);
    const openDefaultReason = restrictedByPolicy
      ? restrictedReason
      : !isFile
        ? '폴더는 탐색기에서 열 수 있습니다.'
        : isBlockedDefault
          ? '보안상 실행·스크립트·매크로 파일은 기본 앱으로 열 수 없습니다.'
          : !DEFAULT_APP_EXTENSIONS.has(ext)
            ? '허용된 문서·미디어 형식이 아니라 위치 열기만 지원합니다.'
            : '';

    const browseAllowed = isDir && !outsideProject && !hidden;

    return {
      ok: true,
      code,
      reason,
      name: baseName,
      dirDisplay: relative ? path.dirname(relative).replace(/\\/g, '/') : path.dirname(real),
      ext,
      kind: isDir ? 'directory' : isFile ? 'file' : 'other',
      position: isFile ? position : '',
      line: isFile ? line : null,
      col: isFile ? col : null,
      absolute: real,
      relative: relative ? relative.replace(/\\/g, '/') : null,
      projectId: owner?.id || null,
      projectName: owner?.name || null,
      exists: true,
      previewable,
      outsideProject,
      hidden,
      launchable: isLaunchable,
      tags,
      vscodeAvailable,
      vscodeUri,
      parentFallback: null,
      actions: {
        preview: { allowed: previewable, reason: previewable ? '' : reason },
        browse: { allowed: browseAllowed, reason: browseAllowed ? '' : '등록된 프로젝트 폴더만 파일 탭에서 열 수 있습니다.' },
        reveal: { allowed: isDir || isFile, reason: '', label: isDir ? '탐색기에서 폴더 열기' : '탐색기에서 위치 열기' },
        vscode: { allowed: vscodeAllowed, reason: vscodeReason },
        openDefault: { allowed: openDefaultAllowed, reason: openDefaultReason },
        copyFull: { allowed: true, value: real },
        copyRelative: { allowed: Boolean(relative), value: relative ? relative.replace(/\\/g, '/') : '' },
        copyName: { allowed: true, value: baseName },
      },
    };
  }

  _deniedInspect(resolved, owner, position, line, col, code, reason) {
    const relative = owner ? path.relative(owner.path, resolved).replace(/\\/g, '/') : null;
    return {
      ok: true,
      code,
      reason,
      name: path.basename(resolved),
      dirDisplay: path.dirname(resolved),
      ext: path.extname(resolved).slice(1).toLowerCase(),
      kind: 'invalid',
      position,
      line,
      col,
      absolute: resolved,
      relative,
      projectId: owner?.id || null,
      projectName: owner?.name || null,
      exists: false,
      previewable: false,
      outsideProject: !owner,
      hidden: false,
      launchable: false,
      tags: ['접근 차단'],
      vscodeAvailable: false,
      vscodeUri: null,
      parentFallback: null,
      actions: {
        preview: { allowed: false, reason },
        browse: { allowed: false, reason },
        reveal: { allowed: false, reason, label: '탐색기에서 위치 열기' },
        vscode: { allowed: false, reason },
        openDefault: { allowed: false, reason },
        copyFull: { allowed: true, value: resolved },
        copyRelative: { allowed: Boolean(relative), value: relative || '' },
        copyName: { allowed: true, value: path.basename(resolved) },
      },
    };
  }

  reveal(payload = {}) {
    const info = this.inspect(payload);
    if (!info.actions.reveal.allowed) {
      throw coded(info.code || 'REVEAL_DENIED', info.actions.reveal.reason || info.reason || '탐색기로 열 수 없는 경로입니다.', 422, { inspect: info });
    }
    const targetPath = info.code === 'NOT_FOUND' ? info.parentFallback : info.absolute;
    if (!targetPath) throw coded('NOT_FOUND', '열 수 있는 경로가 없습니다.', 422, { inspect: info });

    const real = fs.realpathSync.native(targetPath);
    if (!isSafeLocalPath(real, this.platform)) {
      throw coded('NOT_FILE_LINK', '허용되지 않는 로컬 경로입니다.', 422, { inspect: info });
    }
    const stat = fs.statSync(real);
    const isDir = stat.isDirectory();
    if (this.platform === 'win32') {
      // 파일은 반드시 /select로만 넘겨 .exe/.bat 등 실행을 원천 차단한다.
      const arg = isDir ? `"${real}"` : `/select,"${real}"`;
      const child = this.spawn(EXPLORER_EXE, [arg], {
        windowsVerbatimArguments: true,
        shell: false,
        detached: true,
        stdio: 'ignore',
      });
      child?.on?.('error', () => {});
      child?.unref?.();
    } else {
      const opener = this.platform === 'darwin' ? 'open' : 'xdg-open';
      const args = this.platform === 'darwin' && !isDir ? ['-R', real] : [isDir ? real : path.dirname(real)];
      const child = this.spawn(opener, args, { shell: false, detached: true, stdio: 'ignore' });
      child?.on?.('error', () => {});
      child?.unref?.();
    }
    return { ok: true, action: 'reveal', path: real, directory: isDir, parentFallback: info.code === 'NOT_FOUND' };
  }

  openDefault(payload = {}) {
    const info = this.inspect(payload);
    if (!info.actions.openDefault.allowed) {
      throw coded(info.code || 'OPEN_DEFAULT_DENIED', info.actions.openDefault.reason || '기본 앱으로 열 수 없는 파일입니다.', 403, { inspect: info });
    }
    const real = fs.realpathSync.native(info.absolute);
    if (!isSafeLocalPath(real, this.platform)) {
      throw coded('NOT_FILE_LINK', '허용되지 않는 로컬 경로입니다.', 403, { inspect: info });
    }
    const stat = fs.statSync(real);
    const ext = path.extname(real).slice(1).toLowerCase();
    if (!stat.isFile() || BLOCKED_DEFAULT_EXT.test(real) || launchable.test(real) || !DEFAULT_APP_EXTENSIONS.has(ext)) {
      throw coded('OPEN_DEFAULT_DENIED', '보안 정책상 기본 앱으로 열 수 없는 파일입니다.', 403, { inspect: info });
    }
    if (this.platform === 'win32') {
      const child = this.spawn(EXPLORER_EXE, [`"${real}"`], {
        windowsVerbatimArguments: true,
        shell: false,
        detached: true,
        stdio: 'ignore',
      });
      child?.on?.('error', () => {});
      child?.unref?.();
    } else {
      const opener = this.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = this.spawn(opener, [real], { shell: false, detached: true, stdio: 'ignore' });
      child?.on?.('error', () => {});
      child?.unref?.();
    }
    return { ok: true, action: 'open-default', path: real };
  }
}
