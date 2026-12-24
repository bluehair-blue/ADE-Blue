// 파일 액션 보안 정책(프로젝트 밖·보호 파일 위치 열기/복사 한정, 실행 파일 차단, UNC/정션 차단, Origin/속도 제한) 및
// 관제 UI(우클릭 컨텍스트 메뉴, 폴백 팝오버, 2×2 필터 그리드, 빠른 스크롤 단축키, 스크롤 유도, dialog[open] 무충돌) 검증.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { FileActions } from '../src/file-actions.mjs';
import { createApp } from '../src/server.mjs';
import { fixtureProjects } from './fixtures/workspace.mjs';

function makeSandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-file-actions-')));
  const projectDir = path.join(root, 'projects', 'Sample');
  const outsideDir = path.join(root, 'outside');
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });
  const remove = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  return { root, projectDir, outsideDir, runtime, remove };
}

test('FileActions enforces policy for outside-project, protected, executable, directory, missing, and safe files', t => {
  const { projectDir, outsideDir, remove } = makeSandbox();
  t.after(remove);
  const save = (full, text = 'x') => { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); return full; };
  const mdFile = save(path.join(projectDir, 'docs', 'guide.md'), '# hello');
  const docxFile = save(path.join(projectDir, 'docs', 'spec.docx'), 'PK');
  const exeFile = save(path.join(projectDir, 'bin', 'tool.exe'), 'MZ');
  const ps1File = save(path.join(projectDir, 'bin', 'run.ps1'), 'Write-Host 1');
  const docmFile = save(path.join(projectDir, 'docs', 'macro.docm'), 'PK');
  const docFile = save(path.join(projectDir, 'docs', 'legacy.doc'), 'D0');
  const htmlFile = save(path.join(projectDir, 'docs', 'page.html'), '<p>x</p>');
  const svgFile = save(path.join(projectDir, 'docs', 'icon.svg'), '<svg/>');
  const lnkFile = save(path.join(projectDir, 'bin', 'go.lnk'), 'L');
  const envFile = save(path.join(projectDir, '.env'), 'SECRET=1');
  const outsideFile = save(path.join(outsideDir, 'notes.txt'), 'outside');
  const junctionDir = path.join(projectDir, 'escape-link');
  fs.symlinkSync(outsideDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');

  const spawns = [];
  const projects = [{ id: 'p1', name: 'Sample', path: projectDir }];
  const actions = new FileActions({
    library: { list: () => projects, get: id => projects.find(p => p.id === id) },
    spawn: (cmd, args, opts) => { spawns.push({ cmd, args, opts }); return { unref() {} }; },
    detectVscode: () => true,
    platform: 'win32',
  });

  // 1. 프로젝트 안 마크다운 파일(줄·열 번호 포함): 모든 동작 허용
  const mdInfo = actions.inspect({ projectId: 'p1', link: 'docs/guide.md:12:4' });
  assert.equal(mdInfo.code, 'OK');
  assert.equal(mdInfo.line, 12);
  assert.equal(mdInfo.col, 4);
  assert.equal(mdInfo.actions.preview.allowed, true);
  assert.equal(mdInfo.actions.reveal.allowed, true);
  assert.equal(mdInfo.actions.vscode.allowed, true);
  assert.match(mdInfo.vscodeUri, /^vscode:\/\/file\/.*guide\.md:12:4$/);
  assert.equal(mdInfo.actions.openDefault.allowed, true);

  // 2. 프로젝트 안 미지원 문서(docx): 미리보기 불가, 탐색기·기본 앱 허용
  const docxInfo = actions.inspect({ projectId: 'p1', link: 'docs/spec.docx' });
  assert.equal(docxInfo.code, 'UNSUPPORTED_TYPE');
  assert.equal(docxInfo.actions.preview.allowed, false);
  assert.equal(docxInfo.actions.reveal.allowed, true);
  assert.equal(docxInfo.actions.openDefault.allowed, true);
  assert.equal(docxInfo.actions.vscode.allowed, false);

  // 3. 실행 파일(.exe): 탐색기 위치 열기(/select)만 허용, 기본 앱·VS Code 차단
  const exeInfo = actions.inspect({ projectId: 'p1', link: 'bin/tool.exe' });
  assert.equal(exeInfo.launchable, true);
  assert.equal(exeInfo.actions.reveal.allowed, true);
  assert.equal(exeInfo.actions.openDefault.allowed, false);
  assert.equal(exeInfo.actions.vscode.allowed, false);
  assert.throws(() => actions.openDefault({ projectId: 'p1', link: 'bin/tool.exe' }), /기본 앱으로 열 수 없/);

  actions.reveal({ projectId: 'p1', link: 'bin/tool.exe' });
  assert.equal(spawns.length, 1);
  assert.match(spawns[0].cmd, /explorer\.exe$/i);
  assert.equal(spawns[0].args[0], `/select,"${fs.realpathSync.native(exeFile)}"`);
  assert.equal(spawns[0].opts.windowsVerbatimArguments, true);
  assert.equal(spawns[0].opts.shell, false);

  // 4. 보호 파일(.env): 위치 열기와 복사만 허용 (VS Code·기본 앱·미리보기 차단)
  const envInfo = actions.inspect({ projectId: 'p1', link: '.env' });
  assert.equal(envInfo.code, 'HIDDEN');
  assert.equal(envInfo.hidden, true);
  assert.equal(envInfo.actions.preview.allowed, false);
  assert.equal(envInfo.actions.reveal.allowed, true);
  assert.equal(envInfo.actions.vscode.allowed, false);
  assert.equal(envInfo.actions.openDefault.allowed, false);
  assert.equal(envInfo.actions.copyFull.allowed, true);

  // 5. 프로젝트 밖 파일: 위치 열기와 복사만 허용 (VS Code·기본 앱·미리보기 차단)
  const outInfo = actions.inspect({ projectId: 'p1', link: pathToFileURL(outsideFile).href });
  assert.equal(outInfo.code, 'OUTSIDE_PROJECT');
  assert.equal(outInfo.outsideProject, true);
  assert.equal(outInfo.actions.preview.allowed, false);
  assert.equal(outInfo.actions.reveal.allowed, true);
  assert.equal(outInfo.actions.vscode.allowed, false);
  assert.equal(outInfo.actions.openDefault.allowed, false);
  assert.equal(outInfo.actions.copyFull.allowed, true);

  // 6. 프로젝트 안 폴더: 파일 탭 이동·탐색기 폴더 열기·VS Code 허용
  const dirInfo = actions.inspect({ projectId: 'p1', link: 'docs' });
  assert.equal(dirInfo.code, 'DIRECTORY');
  assert.equal(dirInfo.actions.browse.allowed, true);
  assert.equal(dirInfo.actions.reveal.allowed, true);
  assert.equal(dirInfo.actions.reveal.label, '탐색기에서 폴더 열기');
  actions.reveal({ projectId: 'p1', link: 'docs' });
  assert.equal(spawns[1].args[0], `"${fs.realpathSync.native(path.join(projectDir, 'docs'))}"`);

  // 7. 없는 파일: 같은 프로젝트 상위 폴더 폴백만 허용, 프로젝트 밖 없는 경로는 폴백 차단
  const missingInProj = actions.inspect({ projectId: 'p1', link: 'docs/missing/deep.txt' });
  assert.equal(missingInProj.code, 'NOT_FOUND');
  assert.equal(missingInProj.actions.reveal.allowed, true);
  assert.equal(missingInProj.actions.reveal.label, '상위 폴더 열기');
  assert.equal(missingInProj.parentFallback, fs.realpathSync.native(path.join(projectDir, 'docs')));

  const missingOutside = actions.inspect({ projectId: 'p1', link: pathToFileURL(path.join(outsideDir, 'absent.txt')).href });
  assert.equal(missingOutside.code, 'NOT_FOUND');
  assert.equal(missingOutside.actions.reveal.allowed, false);

  // 8. UNC 경로·file://host·끝점/끝공백·ADS 콜론·정션 탈출 차단
  const uncInfo = actions.inspect({ projectId: 'p1', link: '\\\\attacker\\share\\evil.txt' });
  assert.equal(uncInfo.code, 'NOT_FILE_LINK');
  assert.equal(uncInfo.actions.reveal.allowed, false);
  const hostUrlInfo = actions.inspect({ projectId: 'p1', link: 'file://attacker/share/evil.txt' });
  assert.equal(hostUrlInfo.code, 'NOT_FILE_LINK');
  assert.equal(hostUrlInfo.actions.reveal.allowed, false);
  const dotInfo = actions.inspect({ projectId: 'p1', link: 'bin/tool.exe.' });
  assert.equal(dotInfo.code, 'NOT_FILE_LINK');
  assert.equal(dotInfo.actions.reveal.allowed, false);
  const spaceInfo = actions.inspect({ projectId: 'p1', path: 'bin/tool.exe ' });
  assert.equal(spaceInfo.code, 'NOT_FILE_LINK');
  assert.equal(spaceInfo.actions.reveal.allowed, false);
  const adsInfo = actions.inspect({ projectId: 'p1', path: 'docs/guide.md:Zone.Identifier' });
  assert.equal(adsInfo.code, 'NOT_FILE_LINK');
  assert.equal(adsInfo.actions.reveal.allowed, false);
  const junctionInfo = actions.inspect({ projectId: 'p1', link: 'escape-link/notes.txt' });
  assert.equal(junctionInfo.code, 'LINK_ESCAPE');
  assert.equal(junctionInfo.actions.reveal.allowed, false);
  assert.equal(junctionInfo.actions.openDefault.allowed, false);

  // 8-b. BLOCKED_DEFAULT_EXT(스크립트·매크로·구형 Office·HTML·SVG·바로가기) 기본 앱 실행 차단
  for (const rel of ['bin/run.ps1', 'docs/macro.docm', 'docs/legacy.doc', 'docs/page.html', 'docs/icon.svg', 'bin/go.lnk']) {
    const info = actions.inspect({ projectId: 'p1', path: rel });
    assert.equal(info.actions.openDefault.allowed, false, `${rel} must not open with default app`);
    assert.throws(() => actions.openDefault({ projectId: 'p1', path: rel }), /기본 앱으로 열 수 없/);
  }
  // 문서 기준 상대 경로(from) 해석
  const fromInfo = actions.inspect({ projectId: 'p1', link: '../bin/run.ps1', from: 'docs/guide.md' });
  assert.equal(fromInfo.absolute, fs.realpathSync.native(ps1File));
  assert.equal(fromInfo.actions.vscode.allowed, true);
  assert.ok(docmFile && docFile && htmlFile && svgFile && lnkFile);

  // 9. 허용 문서 기본 앱 열기 동작
  actions.openDefault({ projectId: 'p1', link: 'docs/spec.docx' });
  assert.equal(spawns[2].args[0], `"${fs.realpathSync.native(docxFile)}"`);
  assert.ok(mdFile);
});

test('HTTP /api/file/* enforces Origin, sec-fetch-site, rate limit, and structured /api/artifact/open fallback', async t => {
  const { root, projectDir, outsideDir, runtime, remove } = makeSandbox();
  const outsideFile = path.join(outsideDir, 'memo.txt');
  fs.writeFileSync(outsideFile, 'outside memo');
  fs.writeFileSync(path.join(projectDir, 'docs', 'report.docx'), 'PK');
  fs.writeFileSync(path.join(projectDir, '.env'), 'KEY=1');

  const spawns = [];
  const app = await createApp({
    projects: fixtureProjects(root),
    runtime,
    port: 0,
    fileActionOptions: {
      spawn: (cmd, args, opts) => { spawns.push({ cmd, args, opts }); return { unref() {} }; },
      detectVscode: () => true,
    },
  });
  t.after(async () => { await app.close(); remove(); });
  const project = app.library.list()[0];

  // /api/artifact/open 실패 시 422와 inspect 메타데이터 반환
  const openRes = await fetch(app.url + '/api/artifact/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: project.id, link: pathToFileURL(outsideFile).href }),
  });
  assert.equal(openRes.status, 422);
  const openBody = await openRes.json();
  assert.equal(openBody.code, 'OUTSIDE_PROJECT');
  assert.equal(openBody.inspect.actions.reveal.allowed, true);
  assert.equal(openBody.inspect.actions.openDefault.allowed, false);

  // Origin 없는 /api/file/reveal 거절 (403)
  const noOrigin = await fetch(app.url + '/api/file/reveal', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: project.id, link: 'docs/report.docx' }),
  });
  assert.equal(noOrigin.status, 403);

  // cross-site / same-site sec-fetch-site 거절 (403)
  for (const site of ['cross-site', 'same-site']) {
    const badSite = await fetch(app.url + '/api/file/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': site },
      body: JSON.stringify({ projectId: project.id, link: 'docs/report.docx' }),
    });
    assert.equal(badSite.status, 403, `sec-fetch-site=${site} must be rejected`);
  }

  // 정상 Origin으로 2회 허용 후 3회 연속(1초 내) 429 속도 제한
  const headers = { 'content-type': 'application/json', origin: app.url, 'sec-fetch-site': 'same-origin' };
  const r1 = await fetch(app.url + '/api/file/reveal', { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, link: 'docs/report.docx' }) });
  const r2 = await fetch(app.url + '/api/file/open-default', { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, link: 'docs/report.docx' }) });
  const r3 = await fetch(app.url + '/api/file/reveal', { method: 'POST', headers, body: JSON.stringify({ projectId: project.id, link: 'docs/report.docx' }) });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(spawns.length, 2);
});

test('Browser UI: fallback popover, right-click menu without dialog[open], 2x2 narrow filter grid, and Alt+ArrowDown fast scroll', { timeout: 90000 }, async t => {
  const { root, projectDir, outsideDir, runtime, remove } = makeSandbox();
  const outsideFile = path.join(outsideDir, 'ext-log.txt');
  fs.writeFileSync(outsideFile, 'external log');
  fs.writeFileSync(path.join(projectDir, 'docs', 'guide.md'), '# Guide\n\n내용입니다.\n');
  fs.writeFileSync(path.join(projectDir, 'docs', 'deck.docx'), 'PK');

  const spawns = [];
  const app = await createApp({
    projects: fixtureProjects(root),
    runtime,
    port: 0,
    fileActionOptions: {
      spawn: (cmd, args, opts) => { spawns.push({ cmd, args, opts }); return { unref() {} }; },
      detectVscode: () => true,
    },
  });
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await app.close();
    remove();
  });

  const project = app.library.list()[0];
  const startedIso = new Date().toISOString();
  const longParagraphs = Array.from({ length: 40 }, (_, i) => `### 섹션 ${i + 1}\n\n스크롤 검증용 본문 줄 ${i + 1}입니다.`).join('\n\n');
  const mdBody = [
    '## 파일 링크 테스트',
    `- [외부 로그](${pathToFileURL(outsideFile).href})`,
    '- [문서 파일](docs/deck.docx)',
    '- [가이드](docs/guide.md#L1)',
    '',
    longParagraphs,
  ].join('\n');

  app.store.state.workers.push({ id: 'w-main', projectId: project.id, name: '디렉터', role: 'main', provider: 'gemini', model: 'gemini-4-neon', status: 'completed', runId: 'r-1' });
  app.store.save();
  app.store.db.putRun({
    id: 'run:w-main:r-1',
    kind: 'instruction',
    projectId: project.id,
    workerId: 'w-main',
    runId: 'r-1',
    purpose: '관제 파일 메뉴 및 스크롤 검증',
    status: 'completed',
    provider: 'gemini',
    model: 'gemini-4-neon',
    lastResponse: mdBody,
    startedAt: startedIso,
    endedAt: startedIso,
  });
  app.store.event('output', { workerId: 'w-main', projectId: project.id, runId: 'r-1', delta: mdBody });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.locator('a[data-file-link]').first().waitFor({ timeout: 12000 });

  // 1. 미리보기 불가 링크(외부 파일) 좌클릭 -> 확인 팝오버(A안) 표시, dialog[open]은 0개 유지
  const extLink = page.locator('a[data-file-link]', { hasText: '외부 로그' });
  await extLink.click();
  const menu = page.locator('#file-menu');
  await menu.waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await page.locator('dialog[open]').count(), 0, 'file menu must never open a <dialog>');
  assert.equal(await menu.getAttribute('data-mode'), 'fallback');
  assert.match(await menu.textContent(), /등록된 프로젝트 밖의 파일입니다/);
  assert.match(await menu.textContent(), /탐색기에서 위치 열기/);

  // Enter로 바로 탐색기 위치 열기 실행 (클릭 -> Enter 2단계)
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#file-menu')?.hidden === true);
  assert.equal(spawns.length, 1);
  assert.match(spawns[0].args[0], /^\/select,/);

  // 2. 우클릭 컨텍스트 메뉴 (프로젝트 안 가이드 파일 -> 미리보기·VS Code·탐색기·복사 노출 + Esc 포커스 복원)
  const guideLink = page.locator('a[data-file-link]', { hasText: '가이드' });
  await guideLink.click({ button: 'right' });
  await menu.waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await menu.getAttribute('data-mode'), 'context');
  const menuText = await menu.textContent();
  assert.match(menuText, /미리보기로 열기/);
  assert.match(menuText, /탐색기에서 위치 열기/);
  assert.match(menuText, /VS Code로 열기/);
  assert.match(menuText, /전체 경로 복사/);

  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#file-menu')?.hidden === true);
  const focusedText = await page.evaluate(() => document.activeElement?.textContent?.trim());
  assert.equal(focusedText, '가이드', 'Escape must restore focus to triggering file link');

  // 2-b. Shift+우클릭과 텍스트 선택 중 우클릭은 브라우저 기본 메뉴에 양보(#file-menu 미열림), Tab은 메뉴 닫기
  await guideLink.click({ button: 'right', modifiers: ['Shift'] });
  assert.equal(await page.evaluate(() => document.querySelector('#file-menu')?.hidden), true, 'Shift+right-click must yield to native menu');

  await page.evaluate(() => {
    const el = [...document.querySelectorAll('a[data-file-link]')].find(a => a.textContent.includes('가이드'));
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await guideLink.click({ button: 'right' });
  assert.equal(await page.evaluate(() => document.querySelector('#file-menu')?.hidden), true, 'Selected text right-click must yield to native menu');
  await page.evaluate(() => getSelection().removeAllRanges());

  await guideLink.click({ button: 'right' });
  await menu.waitFor({ state: 'visible', timeout: 5000 });
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.querySelector('#file-menu')?.hidden === true);

  // 2-c. 좌측 열 326px 경계에서 필터 칩 4개가 1행 비넘침으로 수용되는지 확인
  await page.evaluate(() => document.documentElement.style.setProperty('--left-w', '326px'));
  const borderFit = await page.evaluate(() => {
    const box = document.querySelector('#filter-chips');
    return { scrollW: box.scrollWidth, clientW: box.clientWidth };
  });
  assert.ok(borderFit.scrollW <= borderFit.clientW + 1, `326px filter bar must not overflow: ${JSON.stringify(borderFit)}`);
  await page.evaluate(() => document.documentElement.style.removeProperty('--left-w'));

  // 3. Alt + ArrowDown 빠른 스크롤 단축키 및 Alt + End 맨 아래 이동 검증
  await page.locator('#reader-body').click({ position: { x: 100, y: 100 } });
  const beforeScroll = await page.evaluate(() => document.querySelector('#reader-body').scrollTop);
  await page.keyboard.press('Alt+ArrowDown');
  await page.waitForFunction(prev => document.querySelector('#reader-body').scrollTop > prev + 100, beforeScroll);
  await page.keyboard.press('Alt+End');
  await page.waitForFunction(() => {
    const el = document.querySelector('#reader-body');
    return el.scrollHeight - el.scrollTop - el.clientHeight < 4;
  });

  // 4. 좁은 폭(1100px -> 좌측 열 280px)에서 필터 칩이 2×2 대칭 그리드로 정렬돼 빈칸/3행 낙오가 없는지 검증
  await page.setViewportSize({ width: 1100, height: 900 });
  const chipLayout = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('#filter-chips > button')].map(el => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width) };
    });
    const uniqueRows = [...new Set(chips.map(c => c.top))];
    return { chips, rowCount: uniqueRows.length };
  });
  assert.equal(chipLayout.rowCount, 2, `narrow pane must form 2x2 grid, got ${JSON.stringify(chipLayout)}`);
  assert.equal(chipLayout.chips[0].top, chipLayout.chips[1].top);
  assert.equal(chipLayout.chips[2].top, chipLayout.chips[3].top);
  assert.ok(Math.abs(chipLayout.chips[0].width - chipLayout.chips[1].width) <= 2);
});
