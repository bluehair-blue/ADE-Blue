// 관제화면 UI 개편 4대 기능 통합 검증:
// 1. 공유 셸 명령 코드블럭 추출기(public/command-blocks.js)
// 2. 세션 토글 트리 구조(기본 펼침·접힘, 클릭 토글, Escape+포커스 복원, 검색 자동 펼침)
// 3. 코드블럭 복사 확인 팝업(정상·CLIPBOARD_MISMATCH·NotAllowedError·CLIPBOARD_UNAVAILABLE·읽기 권한 없음)
// 4. 셸 명령 복사 완료 상태(다중 블록 완료 판정, 배지, 미복사 필터, SQLite 영속성, 멀티탭 SSE, API 검증)
// 5. 다크 모드 블루 팔레트 색조 및 신규 배지·토스트·구문 강조 WCAG 4.5:1 대비
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { createApp } from '../src/server.mjs';
import { fixtureProjects } from './fixtures/workspace.mjs';
import {
  isShellLanguage,
  commandBlockKey,
  extractCommandKeys,
  isValidCommandKey,
} from '../public/command-blocks.js';

test('command-blocks extracts only target shell code blocks with CRLF-invariant deterministic keys', () => {
  for (const lang of ['powershell', 'ps1', 'pwsh', 'bash', 'sh', 'shell', 'zsh', 'cmd', 'bat', 'PowerShell title="x"']) {
    assert.equal(isShellLanguage(lang), true, `expected shell lang: ${lang}`);
  }
  for (const lang of ['js', 'javascript', 'json', 'python', 'html', 'css', '']) {
    assert.equal(isShellLanguage(lang), false, `expected non-shell lang: ${lang}`);
  }

  const md = [
    '설명용 JS:',
    '```js',
    'console.log("ignore");',
    '```',
    '',
    '직접 실행할 명령:',
    '```powershell',
    'git push origin main',
    '```',
    '',
    '- 중첩 목록 안의 명령:',
    '  ```bash',
    '  npm run build',
    '  ```',
    '',
    '같은 명령 중복:',
    '```pwsh',
    'git push origin main',
    '```',
  ].join('\n');

  const keys = extractCommandKeys(md);
  assert.equal(keys.length, 2, 'deduplicates identical shell commands and ignores non-shell blocks');
  assert.ok(keys.every(isValidCommandKey));
  assert.equal(commandBlockKey('git push origin main\r\n'), commandBlockKey('git push origin main\n'));
  assert.equal(keys[0], commandBlockKey('git push origin main\n'));
  assert.equal(keys[1], commandBlockKey('npm run build\n'));
});

async function seedMonitorApp(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-ui-redesign-')));
  const projectDir = path.join(root, 'projects', 'AdeBlue');
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });

  const convDir = path.join(runtime, 'pi', 'main-p0', 'sessions');
  fs.mkdirSync(convDir, { recursive: true });
  const t0 = Date.now() - 600000;
  const iso = offset => new Date(t0 + offset).toISOString();

  const fileA = path.join(convDir, 'sess-a.jsonl');
  const fileB = path.join(convDir, 'sess-b.jsonl');
  fs.writeFileSync(fileA, [
    { type: 'session', id: 'sess-a', cwd: projectDir, timestamp: iso(0) },
    { type: 'message', timestamp: iso(1000), message: { role: 'user', content: '세션 A: 배포 및 보안 패치' } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(fileB, [
    { type: 'session', id: 'sess-b', cwd: projectDir, timestamp: iso(-200000) },
    { type: 'message', timestamp: iso(-199000), message: { role: 'user', content: '세션 B: 지난 문서 정리' } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const convKeyA = createHash('sha256').update('pi/main-p0/sess-a.jsonl').digest('hex');
  const convKeyB = createHash('sha256').update('pi/main-p0/sess-b.jsonl').digest('hex');

  const browser = await chromium.launch({ headless: true });
  let app;
  t.after(async () => {
    await browser.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  app = await createApp({ projects: fixtureProjects(root), runtime, port: 0 });
  const project = app.library.list()[0];
  const worker = {
    id: 'main-p0',
    projectId: project.id,
    name: '디렉터',
    role: 'main',
    provider: 'gemini',
    model: 'gemini-4-neon',
    status: 'completed',
    sessionFile: fileA,
  };
  app.store.state.workers.push(worker);
  app.store.save();

  const cmdResponse = [
    '아래 명령을 직접 실행하세요.',
    '',
    '```powershell',
    'git push origin main',
    '```',
    '',
    '그리고 릴리즈 태그도 올려주세요:',
    '',
    '```bash',
    'git tag v0.6.1 && git push --tags',
    '```',
    '',
    '참고 JSON(복사 필수 아님):',
    '```json',
    '{"ok": true}',
    '```',
  ].join('\n');

  // 세션 A: 지시 2건 (최신은 명령 2건 포함 완료, 이전은 일반 완료)
  const emitRun = (runId, text, output, sessionFile, startOffset) => {
    app.workers.update(worker, { status: 'running', runId, sessionFile, output: '' });
    app.store.event('user_message', { workerId: worker.id, projectId: project.id, runId, text });
    app.store.event('run_started', { workerId: worker.id, projectId: project.id, runId });
    app.store.event('output', { workerId: worker.id, projectId: project.id, runId, delta: output });
    app.store.event('usage', { workerId: worker.id, projectId: project.id, runId, usage: { input: 10, output: 20 } });
    app.store.event('run_finished', { workerId: worker.id, projectId: project.id, runId, text: output, sessionFile });
    const run = app.store.db.getRun(`run:${worker.id}:${runId}`);
    if (run && startOffset != null) {
      run.startedAt = iso(startOffset);
      run.endedAt = iso(startOffset + 5000);
      app.store.db.putRun(run);
    }
  };

  emitRun('r-b1', '세션 B의 옛 지시', '일반 정리 완료입니다.', fileB, -180000);
  emitRun('r-a1', '보안 패치 적용해줘', '패치를 마쳤습니다.', fileA, 10000);
  emitRun('r-a2', '배포 명령 안내해줘', cmdResponse, fileA, 30000);

  return { app, browser, project, root, runtime, convKeyA, convKeyB, cmdResponse };
}

test('session tree toggle, Escape focus restore, copy verification popups, shell copy tracking, filter, persistence and SSE sync', { timeout: 90000 }, async t => {
  const { app, browser, project, convKeyA, convKeyB } = await seedMonitorApp(t);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const page2 = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page2.on('pageerror', e => errors.push(e.message));

  const readPosts = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/read')) readPosts.push(req.url());
  });

  const url = `${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`;
  await page.goto(url);
  await page2.goto(url);
  await page.waitForSelector('.session-group[data-session-key]');
  await page2.waitForSelector('.session-group[data-session-key]');

  // 1. 세션 트리 구조 확인: 세션 A(선택됨)는 기본 펼침, 세션 B(미선택·완료)는 기본 접힘
  const groupA = page.locator(`.session-group[data-session-key="${convKeyA}"]`);
  const groupB = page.locator(`.session-group[data-session-key="${convKeyB}"]`);
  assert.equal(await groupA.locator('.session-row').getAttribute('aria-expanded'), 'true');
  assert.equal(await groupA.locator('.thread-item').count(), 2);
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'false');
  assert.equal(await groupB.locator('.session-children').isHidden(), true);

  // 세션 B 헤더 클릭 → 펼침, 읽음 POST 발생 안 함
  const readCountBefore = readPosts.length;
  await groupB.locator('.session-row').click();
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'true');
  assert.equal(await groupB.locator('.session-children').isHidden(), false);
  assert.equal(readPosts.length, readCountBefore, 'toggling a session header sends zero read POSTs');

  // 세션 B 내부에서 Escape → 접히고 포커스가 .session-row로 복원
  await groupB.locator('.thread-row').first().focus();
  await page.keyboard.press('Escape');
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'false');
  assert.equal(await groupB.locator('.session-row').evaluate(el => el === document.activeElement), true);

  // 접힌 세션 헤더에 포커스가 있는 상태에서 다른 필터/이벤트로 재렌더돼도 접힘 유지
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'false');

  // 검색 시 접힌 세션 B가 자동으로 펼쳐져 결과 지시가 보임
  await page.fill('#master-search', '옛 지시');
  assert.equal(await groupB.locator('.session-row').getAttribute('aria-expanded'), 'true');
  assert.equal(await groupB.locator('.thread-row').first().isVisible(), true);
  await page.fill('#master-search', '');

  // 2. 미복사 배지 & 필터 칩 초기 상태 확인
  assert.equal(await page.locator('#count-uncopied').textContent(), '1');
  assert.match(await groupA.locator('.session-row .copy-badge').textContent(), /미복사 1/);
  const turnA2 = groupA.locator('.thread-item[data-thread-id="run:main-p0:r-a2"]');
  assert.match(await turnA2.locator('.copy-badge').textContent(), /미복사 2/);
  assert.equal(await page.locator('#session-reader .markdown-code[data-shell-copy="pending"]').count(), 2);

  // 미복사 필터 칩 클릭 → 미복사 지시 1건만 표시
  await page.locator('[data-filter="uncopied"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 1);
  assert.equal(await page.locator('[data-filter="uncopied"]').getAttribute('aria-pressed'), 'true');
  await page.locator('[data-filter="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 3);

  // 3. 첫 번째 셸 명령 복사 → 성공 팝업 + 미복사 1건 남음
  const shellCopyButtons = page.locator('#session-reader .run-output-stream .markdown-code[data-shell-command="1"] [data-code-copy]');
  assert.equal(await shellCopyButtons.count(), 2);
  await shellCopyButtons.nth(0).click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice').textContent(), /복사되었습니다/);
  await page.waitForFunction(() => document.querySelectorAll('#session-reader .markdown-code[data-shell-copy="done"]').length === 1);
  assert.match(await shellCopyButtons.nth(0).getAttribute('aria-label'), /복사됨/);
  assert.match(await turnA2.locator('.copy-badge').textContent(), /^미복사$/);
  assert.equal(await page.locator('#count-uncopied').textContent(), '1');

  // Escape로 팝업 닫기
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#notice').isHidden(), true);

  // 4. 두 번째 셸 명령 복사 → 지시·세션 모두 복사됨, 멀티탭(page2)도 SSE로 즉시 동기화
  await shellCopyButtons.nth(1).click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#count-uncopied')?.textContent === '0');
  assert.match(await turnA2.locator('.copy-badge').textContent(), /복사됨/);
  assert.match(await groupA.locator('.session-row .copy-badge').textContent(), /복사됨/);
  assert.equal(await page.locator('#session-reader .markdown-code[data-shell-copy="done"]').count(), 2);

  // 두 번째 창(SSE) 동기화 확인
  await page2.waitForFunction(() => document.querySelector('#count-uncopied')?.textContent === '0');
  assert.match(await page2.locator(`.session-group[data-session-key="${convKeyA}"] .session-row .copy-badge`).textContent(), /복사됨/);

  // 5. 페이지 새로고침 후에도 SQLite copy_marks에서 복사 완료 상태 유지
  await page.reload();
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"]`);
  assert.equal(await page.locator('#count-uncopied').textContent(), '0');
  assert.match(await page.locator(`.session-group[data-session-key="${convKeyA}"] .session-row .copy-badge`).textContent(), /복사됨/);
  assert.equal(await page.locator('#session-reader .markdown-code[data-shell-copy="done"]').count(), 2);

  // 6. 복사 실패 오류 코드 팝업 검증: CLIPBOARD_MISMATCH, NotAllowedError, CLIPBOARD_UNAVAILABLE 및 읽기 권한 미허용(write 성공)
  // (0) 읽기 권한 미허용(prompt) 환경: writeText 성공으로 정상 복사됨 팝업 표시
  await page.evaluate(() => {
    window.__origPermQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = async () => ({ state: 'prompt' });
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice').textContent(), /복사되었습니다/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#notice')?.hidden === true);
  await page.evaluate(() => { navigator.permissions.query = window.__origPermQuery; });

  // (a) CLIPBOARD_MISMATCH
  await page.evaluate(() => {
    window.__origReadText = navigator.clipboard.readText.bind(navigator.clipboard);
    navigator.clipboard.readText = async () => 'WRONG_CONTENT';
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'CLIPBOARD_MISMATCH');
  assert.equal(await page.locator('#notice').getAttribute('role'), 'alert');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#notice')?.hidden === true);

  // (b) NotAllowedError
  await page.evaluate(() => {
    navigator.clipboard.readText = window.__origReadText;
    window.__origWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async () => {
      const err = new Error('denied');
      err.name = 'NotAllowedError';
      throw err;
    };
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'NotAllowedError');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#notice')?.hidden === true);

  // (c) CLIPBOARD_UNAVAILABLE (clipboard 없음 + execCommand 실패)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = () => false;
  });
  await page.locator('#session-reader .run-output-stream .markdown-code [data-code-copy]').first().click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'CLIPBOARD_UNAVAILABLE');

  // 7. 복사 기록 API 유효성 검증 (400 / 422 / 404)
  const postCopy = (id, body) => fetch(`${app.url}/api/threads/${encodeURIComponent(id)}/copy`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await postCopy('run:main-p0:r-a2', { key: 'invalid!' })).status, 400);
  assert.equal((await postCopy('run:main-p0:r-a2', { key: '0123456789abcdef' })).status, 422);
  assert.equal((await postCopy('run:main-p0:does-not-exist', { key: '0123456789abcdef' })).status, 404);

  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Swiss Instrument Carbon/Mist palette enforces dark neutral surfaces and WCAG 2.1 + APCA |Lc| contrast across dark and light themes', { timeout: 60000 }, async t => {
  const { app, browser, project } = await seedMonitorApp(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.waitForSelector('.session-group');

  for (const theme of ['dark', 'light']) {
    await page.evaluate(th => { document.documentElement.dataset.theme = th; }, theme);
    const result = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      canvas.width = canvas.height = 1;
      const rgb = token => {
        ctx.fillStyle = style.getPropertyValue(token).trim();
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const lum = token => {
        const c = rgb(token).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
      };
      const ratio = (bg, fg) => {
        const a = lum(bg), b = lum(fg);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      // APCA-W3 (SAPC 0.0.98G-4g), matching src/Oklch.cs ApcaContrast.
      const apca = (fg, bg) => {
        const Y = token => {
          const [r, g, b] = rgb(token);
          return 0.2126729 * ((r / 255) ** 2.4) + 0.7151522 * ((g / 255) ** 2.4) + 0.0721750 * ((b / 255) ** 2.4);
        };
        let yt = Y(fg), yb = Y(bg);
        if (yt < 0.022) yt += (0.022 - yt) ** 1.414;
        if (yb < 0.022) yb += (0.022 - yb) ** 1.414;
        if (Math.abs(yb - yt) < 0.0005) return 0;
        if (yb > yt) {
          const sapc = ((yb ** 0.56) - (yt ** 0.57)) * 1.14;
          return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
        }
        const rev = ((yb ** 0.65) - (yt ** 0.62)) * 1.14;
        return rev > -0.1 ? 0 : Math.abs((rev + 0.027) * 100);
      };
      const pairs = [
        ['--bg', '--text', 4.5, 75],
        ['--panel', '--text', 4.5, 75],
        ['--surface', '--text', 4.5, 75],
        ['--selected', '--text', 4.5, 75],
        ['--code-bg', '--text', 4.5, 75],
        ['--bg', '--muted', 4.5, 65],
        ['--panel', '--muted', 4.5, 65],
        ['--surface', '--muted', 4.5, 65],
        ['--selected', '--muted', 4.5, 65],
        ['--bg', '--subtle', 4.5, 60],
        ['--panel', '--subtle', 4.5, 60],
        ['--selected', '--subtle', 4.5, 60],
        ['--accent-vivid', '--accent-ink', 4.5, 70],
        ['--accent-hover', '--accent-ink', 4.5, 70],
        ['--bg', '--run', 4.5, 60],
        ['--panel', '--run', 4.5, 60],
        ['--selected', '--run', 4.5, 60],
        ['--code-bg', '--run', 4.5, 60],
        ['--copy-pending-bg', '--copy-pending', 4.5, 60],
        ['--copy-done-bg', '--copy-done', 4.5, 60],
        ['--ok-bg', '--ok', 4.5, 60],
        ['--ok-bg', '--text', 4.5, 75],
        ['--err-bg', '--err', 4.5, 60],
        ['--err-bg', '--text', 4.5, 75],
        ['--code-bg', '--syntax-title', 4.5, 60],
        ['--code-bg', '--syntax-type', 4.5, 60],
        ['--code-bg', '--ok', 4.5, 60],
        ['--code-bg', '--warn', 4.5, 60],
        ['--code-bg', '--err', 4.5, 60],
        ['--bg', '--control-line', 3.0, 0],
        ['--panel', '--control-line', 3.0, 0],
      ].map(([bg, fg, minWcag, minApca]) => ({
        bg,
        fg,
        minWcag,
        minApca,
        ratio: ratio(bg, fg),
        lc: apca(fg, bg),
      }));
      return {
        theme: document.documentElement.dataset.theme,
        bgRgb: rgb('--bg'),
        panelRgb: rgb('--panel'),
        codeBgRgb: rgb('--code-bg'),
        surfaceRgb: rgb('--surface'),
        floatBgRgb: rgb('--float-bg'),
        selectedRgb: rgb('--selected'),
        pairs,
      };
    });

    if (theme === 'dark') {
      for (const [name, c] of [
        ['--bg', result.bgRgb],
        ['--panel', result.panelRgb],
        ['--code-bg', result.codeBgRgb],
        ['--surface', result.surfaceRgb],
        ['--float-bg', result.floatBgRgb],
      ]) {
        assert.ok(
          Math.abs(c[2] - c[0]) <= 4 && Math.abs(c[1] - c[0]) <= 4,
          `dark ${name} must be near-achromatic Carbon (|B-R|<=4, |G-R|<=4), got ${c}`,
        );
      }
      const selBlueDelta = result.selectedRgb[2] - result.selectedRgb[0];
      assert.ok(
        selBlueDelta > 18 && selBlueDelta <= 32,
        `dark --selected must carry restrained H263 blue tint (18 < B-R <= 32), got ${result.selectedRgb}`,
      );
      assert.ok(
        result.surfaceRgb[0] >= result.floatBgRgb[0] + 4,
        `dark --surface (${result.surfaceRgb}) must stay visibly lighter than --float-bg (${result.floatBgRgb}) for menu item hover`,
      );
      assert.ok(
        result.selectedRgb[2] - result.floatBgRgb[2] >= 16,
        `dark --selected (${result.selectedRgb}) must clearly separate from --float-bg (${result.floatBgRgb})`,
      );
    } else {
      assert.ok(
        result.bgRgb[0] > result.panelRgb[0] + 6 && result.bgRgb[0] > result.codeBgRgb[0] + 6,
        `light --bg (${result.bgRgb}) must remain crisply lighter than --panel (${result.panelRgb}) and --code-bg (${result.codeBgRgb})`,
      );
    }
    for (const pair of result.pairs) {
      assert.ok(pair.ratio >= pair.minWcag, `${theme} ${pair.bg} / ${pair.fg} WCAG=${pair.ratio.toFixed(2)}:1 (min ${pair.minWcag})`);
      if (pair.minApca > 0) {
        assert.ok(pair.lc >= pair.minApca, `${theme} ${pair.bg} / ${pair.fg} APCA |Lc|=${pair.lc.toFixed(1)} (min ${pair.minApca})`);
      }
    }
  }
});

test('path copy (3 views + empty guard + hover state), manual refresh vs SSE, modal dialog notice, project add, and debug surface copy/payload feedback', { timeout: 90000 }, async t => {
  const { app, browser, project, root } = await seedMonitorApp(t);
  const projectDir = path.join(root, 'projects', 'AdeBlue');
  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  const mdRel = path.join('docs', 'guide.md');
  const mdFull = path.join(projectDir, mdRel);
  fs.writeFileSync(mdFull, '# 안내 문서\n\n본문입니다.\n\n```js\nconsole.log(1);\n```\n');
  const art = app.artifacts.register(project.id, mdRel, 'main-p0', 'r-a2');

  // 진단 화면 payload-load 검증용 대형 페이로드 기록 생성 (sidecarBytes 기본 256KiB 초과)
  app.debug.write('test.notice_payload', { detail: 'x'.repeat(300 * 1024) });
  await app.debug.flush();

  const ctx = await browser.newContext({ viewport: { width: 1680, height: 960 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  const resolveColor = async token => page.evaluate(name => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }, token);

  const assertCopyPathButton = async (btnLocator, expectedPath) => {
    await btnLocator.hover();
    await btnLocator.click();
    await page.waitForSelector('#notice.ok:not([hidden])');
    assert.match(await page.locator('#notice .notice-title').textContent(), /파일 경로를 복사했습니다/);
    assert.equal(await page.locator('#notice .notice-hint').textContent(), expectedPath);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedPath);
    assert.equal(await btnLocator.getAttribute('data-copy-state'), 'ok');
    const okColor = await resolveColor('--ok');
    await page.waitForFunction(
      ([selector, expected]) => {
        const el = document.querySelector(selector);
        return Boolean(el && getComputedStyle(el).color === expected);
      },
      [await btnLocator.evaluate(el => (el.id ? `#${el.id}` : '.inline-copy-path-btn')), okColor],
      { timeout: 1000 },
    );
    const hoveredColor = await btnLocator.evaluate(el => getComputedStyle(el).color);
    assert.equal(hoveredColor, okColor, 'copy-btn must keep --ok color even while hovered');
  };

  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.waitForSelector('.session-group');

  // 1. 결과물 탭 인라인 미리보기: 경로 복사 + 문서 마크다운 원문 복사 + 수동 새로고침 + 빠른 2연속 클릭
  await page.locator('[data-tab="artifacts"]').click();
  await page.waitForSelector('.inline-copy-path-btn');
  await page.waitForSelector('#preview .markdown-preview [data-markdown-copy]');
  const expectedRel = art.path;
  await assertCopyPathButton(page.locator('.inline-copy-path-btn'), expectedRel);

  // 빠른 연속 클릭 시 콘솔 오류 없이 표시 유지되고, 애니메이션이 재시작되며, Escape로 깔끔히 숨겨짐
  const doubleCopyDone = page.evaluate(() => new Promise(resolve => {
    let seen = 0;
    const onCopy = () => {
      if (++seen >= 2) {
        document.removeEventListener('ade:copy', onCopy);
        resolve(seen);
      }
    };
    document.addEventListener('ade:copy', onCopy);
  }));
  await page.locator('.inline-copy-path-btn').click();
  await page.locator('.inline-copy-path-btn').click();
  assert.equal(await doubleCopyDone, 2);
  await page.waitForSelector('#notice.ok:not([hidden])');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#notice').isHidden(), true);

  // 문서 마크다운 원문 복사
  await page.locator('#preview .markdown-preview [data-markdown-copy]').click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /마크다운 원문을 복사했습니다/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#notice').isHidden(), true);

  // 인라인 수동 새로고침(요청이 겹치는 빠른 2연속 클릭 시 첫 요청은 중단 오류 없이 무시되고 성공 팝업만 표시)
  let refreshHits = 0;
  await page.route('**/api/artifacts/*', async route => {
    refreshHits += 1;
    if (refreshHits === 1) await new Promise(r => setTimeout(r, 150));
    await route.continue();
  });
  await page.locator('.inline-refresh-btn').click();
  await page.locator('.inline-refresh-btn').click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /파일을 새로고침했습니다/);
  assert.equal(await page.locator('#notice.error:not([hidden])').count(), 0);
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#notice.error:not([hidden])').count(), 0);
  await page.unroute('**/api/artifacts/*');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#notice').isHidden(), true);

  // 2. 오른쪽 고정 미리보기: 경로 복사 + 수동 새로고침 + SSE 자동 갱신 무팝업 검증
  await page.locator('.pin-preview-btn').click();
  await page.waitForSelector('body[data-preview="open"] #pinned-content .markdown-preview');
  await assertCopyPathButton(page.locator('#pinned-copy-path'), expectedRel);
  await page.keyboard.press('Escape');

  await page.locator('#pinned-refresh').click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /파일을 새로고침했습니다/);
  await page.keyboard.press('Escape');

  // 디스크에서 파일이 실제로 변경된 직후 수동 새로고침 시 SSE 경합에도 토스트와 본문 갱신이 함께 이뤄짐
  const diskEditTime = new Date(Date.now() + 3000);
  fs.writeFileSync(mdFull, '# 안내 문서 v1.5\n\n디스크 직접 수정 뒤 수동 새로고침.\n');
  fs.utimesSync(mdFull, diskEditTime, diskEditTime);
  await page.locator('#pinned-refresh').click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /파일을 새로고침했습니다/);
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('안내 문서 v1.5'));
  await page.keyboard.press('Escape');

  // SSE 자동 파일 버전 갱신: 본문은 바뀌되 토스트 팝업은 뜨지 않음
  const nextTime = new Date(Date.now() + 8000);
  fs.writeFileSync(mdFull, '# 안내 문서 v2\n\n자동 갱신 확인.\n');
  fs.utimesSync(mdFull, nextTime, nextTime);
  app.artifacts.register(project.id, mdRel, 'main-p0', 'r-a2');
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('안내 문서 v2'));
  assert.equal(await page.locator('#notice').isHidden(), true, 'SSE artifact refresh must not spam toast notice');

  // 3. [파일] 모드 단독 보기: 경로 복사 + 수동 새로고침
  await page.click('#mode-files');
  await page.waitForSelector('.file-row[data-file="docs"]');
  await page.click('.file-row[data-file="docs"]');
  await page.waitForSelector('.file-row[data-file$="guide.md"]');
  await page.click('.file-row[data-file$="guide.md"]');
  await page.waitForSelector('.inline-copy-path-btn');
  await assertCopyPathButton(page.locator('.inline-copy-path-btn'), expectedRel);
  await page.keyboard.press('Escape');

  await page.locator('.inline-refresh-btn').click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /파일을 새로고침했습니다/);
  await page.keyboard.press('Escape');

  // 수동 새로고침 실패 시 오류 토스트 표시
  await page.route('**/api/artifact/open', route => route.fulfill({
    status: 404,
    contentType: 'application/json',
    body: JSON.stringify({ error: '파일이 사라졌습니다.' }),
  }));
  await page.locator('.inline-refresh-btn').click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /파일을 새로고침하지 못했습니다/);
  assert.match(await page.locator('#notice .notice-hint').textContent(), /파일이 사라졌습니다/);
  await page.unroute('**/api/artifact/open');
  await page.keyboard.press('Escape');

  // 빈 경로 방어: 경로·이름 모두 비어 있으면 성공이 아니라 EMPTY_PATH 오류 토스트, 기존 클립보드 보존
  await page.route('**/api/artifact/open', async route => {
    const res = await route.fetch();
    const json = await res.json();
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...json, path: '', name: '' }) });
  });
  await page.locator('.inline-refresh-btn').click();
  await page.waitForSelector('#notice.ok:not([hidden])');
  await page.keyboard.press('Escape');
  await page.evaluate(() => navigator.clipboard.writeText('KEEP_ME'));
  await page.locator('.inline-copy-path-btn').click();
  await page.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await page.locator('#notice .notice-code').textContent(), 'EMPTY_PATH');
  assert.equal(await page.locator('.inline-copy-path-btn').getAttribute('data-copy-state'), 'err');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'KEEP_ME');
  await page.unroute('**/api/artifact/open');
  await page.keyboard.press('Escape');

  // 4. 모달 <dialog id="settings"> 위에서 연결 상태 새로고침 토스트 표시·최상단 hit-test·클릭 닫기
  await page.click('#settings-open');
  await page.waitForSelector('#settings[open]');
  await page.click('#state-refresh');
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /공급자 연결 상태를 새로고침했습니다/);
  const modalCheck = await page.evaluate(() => {
    const noticeEl = document.querySelector('#notice');
    const dialogEl = document.querySelector('#settings');
    const r = noticeEl.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      insideDialog: dialogEl.contains(noticeEl),
      hitIsNotice: Boolean(hit && noticeEl.contains(hit)),
    };
  });
  assert.equal(modalCheck.insideDialog, true, 'notice mounts inside active modal dialog');
  assert.equal(modalCheck.hitIsNotice, true, 'notice is topmost clickable element above modal dialog');
  await page.locator('#notice').click();
  assert.equal(await page.locator('#notice').isHidden(), true);
  assert.equal(await page.locator('#settings').evaluate(d => d.open), true, 'clicking notice must not close modal dialog');
  // 토스트가 떠 있는 채 대화상자를 닫으면 close 이벤트에서 body로 안전 복귀하며 계속 표시됨
  await page.click('#state-refresh');
  await page.waitForSelector('#notice.ok:not([hidden])');
  await page.click('#settings-close');
  await page.waitForFunction(() => document.querySelector('#notice')?.parentElement === document.body);
  assert.equal(await page.locator('#notice').isHidden(), false);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#notice').isHidden(), true);

  // 5. 프로젝트 추가 완료 팝업
  const newProjDir = path.join(root, 'projects', 'ExtraProj');
  fs.mkdirSync(newProjDir, { recursive: true });
  await page.click('#project-picker');
  await page.click('#project-add');
  await page.waitForSelector('#project-dialog[open]');
  await page.fill('#new-project-name', 'ExtraProj');
  await page.fill('#new-project-path', path.join('projects', 'ExtraProj'));
  await page.click('#project-create');
  await page.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await page.locator('#notice .notice-title').textContent(), /프로젝트를 추가했습니다/);
  assert.equal(await page.locator('#notice .notice-hint').textContent(), 'ExtraProj');
  await page.keyboard.press('Escape');

  // 6. 진단 화면(debug.html): markdown.js 미로드 + #copy-record SVG 아이콘 보존·팝업·호버 색 + 오류 팝업 + #payload-load 팝업
  const debugRequests = [];
  const debugPage = await ctx.newPage();
  debugPage.on('pageerror', e => errors.push(e.message));
  debugPage.on('request', req => debugRequests.push(new URL(req.url()).pathname));
  await debugPage.goto(`${app.url}/debug.html`);
  await debugPage.waitForSelector('#records tr[data-record]');

  assert.equal(debugRequests.includes('/markdown.js'), false, 'debug.html must not load markdown.js');
  assert.equal(debugRequests.includes('/vendor/purify.js'), false, 'debug.html must not load DOMPurify');

  // payload가 있는 행 선택(sidecar 분리 기록이 반드시 존재해야 함)
  const payloadRow = debugPage.locator('#records tr[data-record]', { hasText: 'test.notice_payload' }).first();
  await payloadRow.waitFor();
  await payloadRow.click();

  const copyRecordBtn = debugPage.locator('#copy-record');
  assert.equal(await copyRecordBtn.locator('svg').count(), 1, '#copy-record starts with SVG icon');
  const copySvgBefore = await copyRecordBtn.locator('svg').evaluate(el => el.innerHTML);
  await copyRecordBtn.hover();
  await copyRecordBtn.click();
  await debugPage.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await debugPage.locator('#notice .notice-title').textContent(), /선택한 기록을 복사했습니다/);
  assert.equal(await copyRecordBtn.locator('svg').count(), 1, '#copy-record keeps SVG icon after copy');
  const copySvgAfter = await copyRecordBtn.locator('svg').evaluate(el => el.innerHTML);
  assert.notEqual(copySvgAfter, copySvgBefore, '#copy-record must swap copy SVG to check SVG on success');
  assert.equal(await copyRecordBtn.getAttribute('data-copy-state'), 'ok');
  const debugOkColor = await debugPage.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--ok)';
    document.body.append(probe);
    const val = getComputedStyle(probe).color;
    probe.remove();
    return val;
  });
  await debugPage.waitForFunction(
    expected => getComputedStyle(document.querySelector('#copy-record')).color === expected,
    debugOkColor,
    { timeout: 1000 },
  );
  assert.equal(await copyRecordBtn.evaluate(el => getComputedStyle(el).color), debugOkColor);
  await debugPage.keyboard.press('Escape');
  assert.equal(await debugPage.locator('#notice').isHidden(), true);

  // 진단 화면 복사 실패 오류 코드 팝업
  await debugPage.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      const err = new Error('denied');
      err.name = 'NotAllowedError';
      throw err;
    };
  });
  await copyRecordBtn.click();
  await debugPage.waitForSelector('#notice.error:not([hidden])');
  assert.equal(await debugPage.locator('#notice .notice-code').textContent(), 'NotAllowedError');
  await debugPage.locator('#notice').click();
  assert.equal(await debugPage.locator('#notice').isHidden(), true);

  // #payload-load 완료 팝업 (무조건 표시·검증)
  await debugPage.locator('#payload-load').waitFor({ state: 'visible' });
  await debugPage.click('#payload-load');
  await debugPage.waitForSelector('#notice.ok:not([hidden])');
  assert.match(await debugPage.locator('#notice .notice-title').textContent(), /전체 기록을 불러왔습니다/);

  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Phase 2: tree L-elbow active path (session + sub-list), CTA hierarchy, meta-context ellipsis/dedup, measure/tabular-nums, Smoothstep scrim, and sun/moon icon sync', { timeout: 90000 }, async t => {
  const { app, browser, project, convKeyA } = await seedMonitorApp(t);
  const worker = app.workers.get('main-p0');
  const sessionFileA = worker.sessionFile;
  const tNow = Date.now();
  const isoAt = delta => new Date(tNow + delta).toISOString();

  // 세션 A에 3번째 지시(가장 최신 r-a3)와 긴 산문·표·코드블록 추가 + r-a2에 서브 에이전트 2건 추가
  const longProse = '한글 산문 가독성 측정을 위한 긴 문단입니다. '.repeat(24);
  const richBody = [
    '## Phase 2 검증 본문',
    '',
    longProse,
    '',
    '인라인 `const token = "oklch"` 표기 확인.',
    '',
    '```js',
    'const wideCodeBlock = "' + '0123456789abcdef'.repeat(6) + '";',
    '```',
    '',
    '| 지표 | 기준 | 실측 | 비고 | 상태 |',
    '| --- | --- | --- | --- | --- |',
    '| Measure | 740px | 740px | 산문 직계 자식 | 통과 |',
    '| Table | 860px | 860px | 코드·표 확장 | 통과 |',
    '',
    ...Array.from({ length: 24 }, (_, i) => `스크롤 확인용 문단 ${i + 1}: 충분한 세로 오버플로를 만들어 상·하단 Smoothstep 스크림 동작을 검증합니다.`),
  ].join('\n');

  app.store.db.putRun({
    id: 'run:main-p0:r-a3',
    kind: 'instruction',
    projectId: project.id,
    workerId: 'main-p0',
    runId: 'r-a3',
    conversationId: convKeyA,
    purpose: '아주 긴 제목이 있는 최신 지시 · Phase 2 검증',
    status: 'completed',
    provider: 'gemini',
    model: 'gemini-4-neon',
    thinkingLevel: 'high',
    lastResponse: richBody,
    startedAt: isoAt(60000),
    endedAt: isoAt(65000),
  });
  // r-a2에 서브 에이전트 2건(총 3개 sub-row: 디렉터 + 의견 1 + 보조) 연결
  for (const [tid, wid, rid, kind, title] of [
    ['t-sub1', 'w-sub1', 'r-sub1', 'opinion', '첫째 검토 의견'],
    ['t-sub2', 'w-sub2', 'r-sub2', 'task', '둘째 보조 구현'],
  ]) {
    const taskObj = {
      id: tid,
      ownerId: 'main-p0',
      parentRunId: 'r-a2',
      conversationId: convKeyA,
      projectId: project.id,
      workerId: wid,
      runId: rid,
      kind,
      title,
      instruction: title,
      output: title + ' 결과',
      status: 'completed',
      provider: 'claude',
      model: 'claude-opus-5-5',
      createdAt: isoAt(31000),
      finishedAt: isoAt(34000),
    };
    app.store.state.tasks.push(taskObj);
    app.store.save({ task: taskObj });
    app.store.db.putRun({
      id: 'task:' + tid,
      kind,
      projectId: project.id,
      workerId: wid,
      runId: rid,
      taskId: tid,
      parentId: 'run:main-p0:r-a2',
      purpose: title,
      status: 'completed',
      provider: 'claude',
      model: 'claude-opus-5-5',
      lastResponse: title + ' 결과',
      startedAt: isoAt(31000),
      endedAt: isoAt(34000),
    });
  }
  assert.ok(sessionFileA);

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"] .thread-item[data-thread-id="run:main-p0:r-a3"].selected`);

  const resolveColor = token => page.evaluate(name => {
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const val = getComputedStyle(probe).color;
    probe.remove();
    return val;
  }, token);

  const activeColor = await resolveColor('--run');
  const neutralColor = await resolveColor('--tree-line');
  const vividColor = await resolveColor('--accent-vivid');
  const selectedBg = await resolveColor('--selected');

  const inspectTree = () => page.evaluate(key => {
    const group = document.querySelector(`.session-group[data-session-key="${key}"]`);
    const sessAfter = getComputedStyle(group.querySelector('.session-row'), '::after');
    const items = [...group.querySelectorAll(':scope > .session-children > .thread-item')].map(el => {
      const before = getComputedStyle(el, '::before');
      const after = getComputedStyle(el, '::after');
      const rowBefore = getComputedStyle(el.querySelector(':scope > .thread-row'), '::before');
      const rowAfter = getComputedStyle(el.querySelector(':scope > .thread-row'), '::after');
      const subs = [...el.querySelectorAll(':scope > .sub-list > .sub-row')].map(sub => {
        const sb = getComputedStyle(sub, '::before');
        const sa = getComputedStyle(sub, '::after');
        return {
          pid: sub.dataset.participantId,
          active: sub.classList.contains('active'),
          ariaCurrent: sub.getAttribute('aria-current'),
          bg: getComputedStyle(sub).backgroundColor,
          before: { content: sb.content, left: sb.left, top: sb.top, width: sb.width, blw: sb.borderLeftWidth, blc: sb.borderLeftColor },
          after: { content: sa.content, left: sa.left, top: sa.top, width: sa.width, height: sa.height, btw: sa.borderTopWidth, btc: sa.borderTopColor, blw: sa.borderLeftWidth, bbw: sa.borderBottomWidth, blc: sa.borderLeftColor, bbc: sa.borderBottomColor, bblr: sa.borderBottomLeftRadius },
        };
      });
      return {
        id: el.dataset.threadId,
        selected: el.classList.contains('selected'),
        before: { content: before.content, left: before.left, top: before.top, width: before.width, blw: before.borderLeftWidth, blc: before.borderLeftColor },
        after: { content: after.content, left: after.left, top: after.top, width: after.width, height: after.height, btw: after.borderTopWidth, btc: after.borderTopColor, blw: after.borderLeftWidth, bbw: after.borderBottomWidth, blc: after.borderLeftColor, bbc: after.borderBottomColor, bblr: after.borderBottomLeftRadius },
        rowBeforeContent: rowBefore.content,
        rowAfter: { content: rowAfter.content, left: rowAfter.left, width: rowAfter.width, blw: rowAfter.borderLeftWidth, blc: rowAfter.borderLeftColor },
        subs,
      };
    });
    return {
      sessAfter: { content: sessAfter.content, left: sessAfter.left, width: sessAfter.width, blw: sessAfter.borderLeftWidth, blc: sessAfter.borderLeftColor },
      items,
    };
  }, convKeyA);

  // 1a. 1번째 자식(r-a3) 선택: 부모 줄기 + 1번째 ㄴ자 활성(전 구간 1px border 통일), 2·3번째 중립, 좌측 3px 막대 제거
  const state1 = await inspectTree();
  assert.equal(state1.items.length, 3);
  assert.equal(state1.sessAfter.blc, activeColor);
  assert.equal(state1.sessAfter.blw, '1px');
  assert.equal(state1.sessAfter.left, '23px');
  assert.equal(state1.items[0].selected, true);
  assert.equal(state1.items[0].rowBeforeContent, 'none', 'tree child must not render competing 3px left bar');
  assert.equal(state1.items[0].after.left, '23px');
  assert.equal(state1.items[0].after.blw, '1px');
  assert.equal(state1.items[0].after.bbw, '1px');
  assert.equal(state1.items[0].after.blc, activeColor);
  assert.equal(state1.items[0].after.bbc, activeColor);
  assert.equal(state1.items[0].after.bblr, '4px');
  assert.equal(state1.items[0].before.blc, neutralColor);
  assert.equal(state1.items[0].before.blw, '1px');
  assert.equal(state1.items[0].before.left, '23px');
  assert.equal(state1.items[0].before.top, '18px');
  assert.equal(state1.items[1].before.blc, neutralColor);
  assert.equal(state1.items[2].after.blc, neutralColor);

  // 1b. 2번째 자식(r-a2) 선택: 1번째 형제 세로 줄기가 활성 색으로 연결 + 2번째 ㄴ자 활성 + 3번째 중립 + 중첩 서브 에이전트 트리 검증
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-a2"] > .thread-row').click();
  await page.waitForSelector('.thread-item[data-thread-id="run:main-p0:r-a2"].selected');
  const state2 = await inspectTree();
  assert.equal(state2.sessAfter.blc, activeColor);
  assert.equal(state2.items[0].before.blc, activeColor, 'preceding sibling trunk must illuminate in active color');
  assert.equal(state2.items[0].before.left, '23px');
  assert.equal(state2.items[0].before.blw, '1px');
  assert.equal(state2.items[0].after.left, '24px', 'inactive horizontal branch must abut trunk at +1px without notching it');
  assert.equal(state2.items[0].after.btw, '1px');
  assert.equal(state2.items[0].after.btc, neutralColor);
  assert.equal(state2.items[1].selected, true);
  assert.equal(state2.items[1].rowBeforeContent, 'none');
  assert.equal(state2.items[1].after.left, '23px');
  assert.equal(state2.items[1].after.blc, activeColor);
  assert.equal(state2.items[1].after.bbc, activeColor);
  assert.equal(state2.items[1].before.blc, neutralColor);
  assert.equal(state2.items[2].after.blc, neutralColor);

  // 중첩 서브 에이전트(.sub-list): 2번째 sub-row 클릭 + hover 유지 상태에서 --selected 보존 및 aria-current="true" 확인
  assert.equal(state2.items[1].subs.length, 3);
  const subRow2 = page.locator('.thread-item[data-thread-id="run:main-p0:r-a2"] .sub-row').nth(1);
  await subRow2.click();
  await page.waitForSelector('.thread-item[data-thread-id="run:main-p0:r-a2"] .sub-row.active[data-participant-id="task:t-sub1"]');
  await subRow2.hover();
  const state2Sub = await inspectTree();
  const r2 = state2Sub.items[1];
  assert.equal(r2.rowAfter.blc, activeColor);
  assert.equal(r2.rowAfter.left, '47px');
  assert.equal(r2.subs[0].before.blc, activeColor, 'preceding sub-row trunk must illuminate');
  assert.equal(r2.subs[0].before.left, '47px');
  assert.equal(r2.subs[0].before.blw, '1px');
  assert.equal(r2.subs[1].active, true);
  assert.equal(r2.subs[1].ariaCurrent, 'true');
  assert.equal(r2.subs[1].bg, selectedBg, 'hovered active sub-row must keep --selected background');
  assert.equal(r2.subs[1].after.left, '47px');
  assert.equal(r2.subs[1].after.blw, '1px');
  assert.equal(r2.subs[1].after.blc, activeColor);
  assert.equal(r2.subs[1].after.bbc, activeColor);
  assert.equal(r2.subs[1].before.blc, neutralColor);
  assert.equal(r2.subs[1].before.blw, '1px', 'active sub-row must not render competing 3px left bar');
  assert.equal(r2.subs[2].after.blc, neutralColor);

  // 좁은 컨테이너(<= 325px)에서 19px / 41px 좌표 정렬 검증
  await page.evaluate(() => document.documentElement.style.setProperty('--left-w', '280px'));
  const narrowTree = await inspectTree();
  assert.equal(narrowTree.sessAfter.left, '19px');
  assert.equal(narrowTree.items[1].after.left, '19px');
  assert.equal(narrowTree.items[1].rowAfter.left, '41px');
  assert.equal(narrowTree.items[1].subs[1].after.left, '41px');
  await page.evaluate(() => document.documentElement.style.removeProperty('--left-w'));

  // Interactive State Geometry Invariance: hover / mousedown(:active) / focus-visible 전 상태에서 부모 줄기 ↔ 자식 ㄴ 이음새 X 오차 0px 보장
  const measureSeamDeltas = () => page.evaluate(key => {
    const group = document.querySelector(`.session-group[data-session-key="${key}"]`);
    const sessRow = group.querySelector(':scope > .session-row');
    const items = [...group.querySelectorAll(':scope > .session-children > .thread-item')];
    const item = items[1];
    const threadRow = item.querySelector(':scope > .thread-row');
    const subs = [...item.querySelectorAll(':scope > .sub-list > .sub-row')];
    const visualX = (el, pseudo) => {
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const pcs = getComputedStyle(el, pseudo);
      let scaleX = 1;
      if (cs.transform && cs.transform !== 'none') {
        const m = cs.transform.match(/matrix\(([^)]+)\)/);
        if (m) scaleX = parseFloat(m[1].split(',')[0]);
      }
      return rect.left + ((parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(pcs.left) || 0)) * scaleX;
    };
    const sessStemX = visualX(sessRow, '::after');
    const item0TrunkX = visualX(items[0], '::before');
    const item1ElbowX = visualX(item, '::after');
    const threadStemX = visualX(threadRow, '::after');
    const sub0TrunkX = visualX(subs[0], '::before');
    const sub1ElbowX = visualX(subs[1], '::after');
    return {
      sessToItem0: Math.abs(sessStemX - item0TrunkX),
      item0ToItem1: Math.abs(item0TrunkX - item1ElbowX),
      threadToSub0: Math.abs(threadStemX - sub0TrunkX),
      sub0ToSub1: Math.abs(sub0TrunkX - sub1ElbowX),
      transforms: [
        getComputedStyle(sessRow).transform,
        getComputedStyle(threadRow).transform,
        getComputedStyle(subs[1]).transform,
      ],
    };
  }, convKeyA);

  const assertZeroSeamDrift = (deltas, phase) => {
    assert.equal(deltas.sessToItem0, 0, `${phase}: |sessStemX - item0TrunkX| must be 0`);
    assert.equal(deltas.item0ToItem1, 0, `${phase}: |item0TrunkX - item1ElbowX| must be 0`);
    assert.equal(deltas.threadToSub0, 0, `${phase}: |threadStemX - sub0TrunkX| must be 0`);
    assert.equal(deltas.sub0ToSub1, 0, `${phase}: |sub0TrunkX - sub1ElbowX| must be 0`);
    assert.deepEqual(deltas.transforms, ['none', 'none', 'none'], `${phase}: tree rows must not scale/transform on press`);
  };

  // mousedown(:active) on .thread-row
  const trBox = await page.locator('.thread-item[data-thread-id="run:main-p0:r-a2"] > .thread-row').boundingBox();
  await page.mouse.move(trBox.x + 120, trBox.y + 20);
  await page.mouse.down();
  assertZeroSeamDrift(await measureSeamDeltas(), 'mousedown .thread-row');
  await page.mouse.up();
  assertZeroSeamDrift(await measureSeamDeltas(), 'after click .thread-row');

  // mousedown(:active) on .sub-row.active
  await subRow2.click();
  const s2Box = await subRow2.boundingBox();
  await page.mouse.move(s2Box.x + 120, s2Box.y + 15);
  await page.mouse.down();
  assertZeroSeamDrift(await measureSeamDeltas(), 'mousedown .sub-row');
  await page.mouse.up();
  assertZeroSeamDrift(await measureSeamDeltas(), 'after click .sub-row');

  // mousedown(:active) on .session-row
  const srBox = await page.locator(`.session-group[data-session-key="${convKeyA}"] > .session-row`).boundingBox();
  await page.mouse.move(srBox.x + 120, srBox.y + 20);
  await page.mouse.down();
  assertZeroSeamDrift(await measureSeamDeltas(), 'mousedown .session-row');
  await page.mouse.up();
  // 클릭으로 접힌 세션 다시 펼침
  await page.locator(`.session-group[data-session-key="${convKeyA}"] > .session-row`).click();
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"].expanded`);

  // focus-visible 상태
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-a2"] > .thread-row').focus();
  await page.keyboard.press('Tab');
  assertZeroSeamDrift(await measureSeamDeltas(), 'focus-visible .sub-row');

  // 1c. 3번째(마지막) 자식(r-a1) 선택: 1·2번째 형제 줄기 모두 활성 + 3번째 ::before 제거
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-a1"] > .thread-row').click();
  await page.waitForSelector('.thread-item[data-thread-id="run:main-p0:r-a1"].selected');
  const state3 = await inspectTree();
  assert.equal(state3.items[0].before.blc, activeColor);
  assert.equal(state3.items[1].before.blc, activeColor);
  assert.equal(state3.items[2].after.blc, activeColor);
  assert.equal(state3.items[2].before.content, 'none');

  // r-a3 다시 선택해 타이포·스크림·메타·CTA·호버 특이도 검증
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-a3"] > .thread-row').click();
  await page.waitForSelector('#session-reader[data-loaded-key="run:main-p0:r-a3"]');

  // .r-tab:hover가 전역 버튼 hover에 덮어쓰이지 않고 투명 배경을 유지하는지 확인
  const toolsTab = page.locator('#reader-tabs .r-tab[data-tab="tools"]');
  await toolsTab.hover();
  assert.equal(await toolsTab.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');

  // 2. CTA 위계 분리
  const cta = await page.evaluate(() => {
    const proj = document.querySelector('#project-resume');
    const sess = document.querySelector('#session-resume');
    return {
      projText: proj.textContent.trim(),
      projBg: getComputedStyle(proj).backgroundColor,
      sessText: sess.textContent.trim(),
      sessBg: getComputedStyle(sess).backgroundColor,
    };
  });
  assert.equal(cta.projText, '최근 작업');
  assert.equal(cta.projBg, 'rgba(0, 0, 0, 0)');
  assert.equal(cta.sessText, '이 세션 이어가기');
  assert.equal(cta.sessBg, vividColor);

  // 3. 헤더 .meta-context block 말줄임 + 선택된 프로젝트명 중복 접두 제거
  const metaSelected = await page.evaluate(() => {
    const el = document.querySelector('#reader-meta .meta-context');
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { text: el.textContent, display: cs.display, textOverflow: cs.textOverflow, overflow: cs.overflow };
  });
  assert.ok(metaSelected, 'distinct conversation title renders .meta-context');
  assert.equal(metaSelected.display, 'block');
  assert.equal(metaSelected.textOverflow, 'ellipsis');
  assert.equal(metaSelected.overflow, 'hidden');
  assert.equal(metaSelected.text.includes('AdeBlue'), false, 'selected project name prefix must not repeat in .meta-context');

  // 4. 타이포그래피: 직계 산문 740px Measure vs 코드·표 860px 유지 + tabular-nums + 인라인 코드 color-mix 대비(다크·라이트)
  const typo = await page.evaluate(() => {
    const p = document.querySelector('#reader-body .markdown-body > p');
    const code = document.querySelector('#reader-body .markdown-body > .markdown-code');
    const tableWrap = document.querySelector('#reader-body .markdown-body > .markdown-table');
    const table = tableWrap?.querySelector('table');
    return {
      pMaxW: getComputedStyle(p).maxWidth,
      pWidth: p.getBoundingClientRect().width,
      codeWidth: code.getBoundingClientRect().width,
      tableWidth: tableWrap.getBoundingClientRect().width,
      tableTabular: getComputedStyle(table).fontVariantNumeric,
    };
  });
  assert.equal(typo.pMaxW, '740px');
  assert.ok(typo.pWidth <= 740.5, `prose paragraph width ${typo.pWidth} must stay <= 740px`);
  assert.ok(typo.codeWidth > 745 && typo.codeWidth <= 861, `code block width ${typo.codeWidth} must expand up to 860px`);
  assert.ok(typo.tableWidth > 745 && typo.tableWidth <= 861, `markdown table width ${typo.tableWidth} must expand up to 860px`);
  assert.match(typo.tableTabular, /tabular-nums/);

  const measureInlineCodeContrast = () => page.evaluate(() => {
    const el = document.querySelector('#reader-body .markdown-body p code');
    const cs = getComputedStyle(el);
    const canvas = document.createElement('canvas');
    const c2d = canvas.getContext('2d', { willReadFrequently: true });
    canvas.width = canvas.height = 1;
    const toRgb = color => { c2d.fillStyle = color; c2d.fillRect(0, 0, 1, 1); return [...c2d.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const fg = toRgb(cs.color), bg = toRgb(cs.backgroundColor);
    const lum = rgb => rgb.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const la = lum(bg), lb = lum(fg);
    const wcag = (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    const yOf = rgb => 0.2126729 * ((rgb[0] / 255) ** 2.4) + 0.7151522 * ((rgb[1] / 255) ** 2.4) + 0.0721750 * ((rgb[2] / 255) ** 2.4);
    let yt = yOf(fg), yb = yOf(bg);
    if (yt < 0.022) yt += (0.022 - yt) ** 1.414;
    if (yb < 0.022) yb += (0.022 - yb) ** 1.414;
    const apca = yb > yt ? (((yb ** 0.56) - (yt ** 0.57)) * 1.14 - 0.027) * 100 : Math.abs((((yb ** 0.65) - (yt ** 0.62)) * 1.14 + 0.027) * 100);
    return { wcag, apca };
  });
  const darkInlineContrast = await measureInlineCodeContrast();
  assert.ok(darkInlineContrast.wcag >= 4.5 && darkInlineContrast.apca >= 75, `dark inline code contrast WCAG=${darkInlineContrast.wcag.toFixed(2)}, APCA=${darkInlineContrast.apca.toFixed(1)}`);

  // 5. 7-스톱 Smoothstep 스크림: 비오버플로(#thread-list) 무노출 + 오버플로(#reader-body) 상·하단 대칭 전환
  const scrimCheck = await page.evaluate(async () => {
    const list = document.querySelector('#thread-list');
    const reader = document.querySelector('#reader-body');
    const ops = el => ({
      overflow: el.scrollHeight > el.clientHeight + 1,
      top: parseFloat(getComputedStyle(el, '::before').opacity),
      bottom: parseFloat(getComputedStyle(el, '::after').opacity),
    });
    const nonOverflow = ops(list);
    reader.scrollTop = 0;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const atTop = ops(reader);
    reader.scrollTop = 160;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const atMid = ops(reader);
    reader.scrollTop = reader.scrollHeight;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const atBottom = ops(reader);
    return {
      nonOverflow,
      atTop,
      atMid,
      atBottom,
      readerPaddingTop: getComputedStyle(reader).paddingTop,
      readerPaddingBottom: getComputedStyle(reader).paddingBottom,
    };
  });
  assert.equal(scrimCheck.readerPaddingTop, '0px', 'reader-body must keep 0px vertical padding so top Smoothstep scrim sticks flush');
  assert.equal(scrimCheck.readerPaddingBottom, '0px', 'reader-body must keep 0px vertical padding so bottom Smoothstep scrim sticks flush');
  assert.equal(scrimCheck.nonOverflow.overflow, false);
  assert.equal(scrimCheck.nonOverflow.top, 0, 'non-overflowing scroll-cue must hide top scrim');
  assert.equal(scrimCheck.nonOverflow.bottom, 0, 'non-overflowing scroll-cue must hide bottom scrim');
  assert.equal(scrimCheck.atTop.overflow, true);
  assert.equal(scrimCheck.atTop.top, 0);
  assert.equal(scrimCheck.atTop.bottom, 1);
  assert.equal(scrimCheck.atMid.top, 1);
  assert.equal(scrimCheck.atMid.bottom, 1);
  assert.equal(scrimCheck.atBottom.top, 1);
  assert.equal(scrimCheck.atBottom.bottom, 0);

  // 6. 테마 토글 해/달 벡터 아이콘 전환 (monitor.html + debug.html + tabular-nums + 라이트 인라인 코드 대비)
  assert.equal(await page.locator('#theme-toggle').getAttribute('data-theme-icon'), 'sun');
  assert.equal(await page.locator('#theme-toggle').getAttribute('aria-pressed'), null, 'action-labelled theme button must not set contradictory aria-pressed');
  assert.equal(await page.locator('#theme-toggle svg circle').count(), 1, 'dark mode shows sun icon');
  await page.locator('#theme-toggle').click();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await page.locator('#theme-toggle').getAttribute('data-theme-icon'), 'moon');
  assert.equal(await page.locator('#theme-toggle svg circle').count(), 0, 'light mode shows crescent moon icon');
  const lightInlineContrast = await measureInlineCodeContrast();
  assert.ok(lightInlineContrast.wcag >= 4.5 && lightInlineContrast.apca >= 75, `light inline code contrast WCAG=${lightInlineContrast.wcag.toFixed(2)}, APCA=${lightInlineContrast.apca.toFixed(1)}`);

  // 모든 프로젝트 보기에서는 .meta-context에 프로젝트명이 정상 표시됨
  await page.goto(`${app.url}/monitor.html`);
  await page.waitForSelector('#reader-meta .meta-context');
  assert.match(await page.locator('#reader-meta .meta-context').textContent(), /AdeBlue/);

  const debugPage = await ctx.newPage();
  debugPage.on('pageerror', e => errors.push(e.message));
  await debugPage.goto(`${app.url}/debug.html`);
  await debugPage.waitForSelector('.records-scroll table');
  assert.equal(await debugPage.locator('[data-theme-toggle]').getAttribute('data-theme-icon'), 'moon');
  assert.match(await debugPage.locator('.records-scroll table').evaluate(el => getComputedStyle(el).fontVariantNumeric), /tabular-nums/);
  await debugPage.locator('[data-theme-toggle]').click();
  assert.equal(await debugPage.locator('[data-theme-toggle]').getAttribute('data-theme-icon'), 'sun');

  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Phase 2 Tactile System: 3-tier mass decoupling, translateY(1px) zero-clipping, optical compression, seg-switch & r-tab GPU slides, WAAPI detents, and reduced-motion fallback', { timeout: 90000 }, async t => {
  // 0. 정적 무리플로 · forced-colors 계약 검증
  const publicUrl = name => new URL(`../public/${name}`, import.meta.url);
  const themeSrc = fs.readFileSync(publicUrl('ui-theme.js'), 'utf8');
  const clipSrc = fs.readFileSync(publicUrl('ui-clipboard.js'), 'utf8');
  const cssSrc = fs.readFileSync(publicUrl('design.css'), 'utf8');
  const reflowRe = /\b(offsetWidth|offsetHeight|offsetLeft|offsetTop|getBoundingClientRect|getComputedStyle)\b/;
  assert.equal(reflowRe.test(themeSrc), false, 'ui-theme.js must not trigger forced synchronous layout');
  assert.equal(reflowRe.test(clipSrc), false, 'ui-clipboard.js must not trigger forced synchronous layout');
  assert.match(cssSrc, /@media\s*\(forced-colors:\s*active\)[\s\S]*?\.reader-tabs\[data-indicator-ready="1"\]::after\s*\{\s*display:\s*none;\s*\}/);
  assert.match(cssSrc, /@media\s*\(forced-colors:\s*active\)[\s\S]*?\.reader-tabs\[data-indicator-ready="1"\]\s+\.r-tab\.active\s*\{\s*border-bottom-color:\s*Highlight;\s*\}/);

  const { app, browser, project, convKeyA } = await seedMonitorApp(t);
  // r-a2에 서브 에이전트 1건 연결해 .sub-row 촉각/여유 검증
  const subNow = Date.now();
  const subTask = {
    id: 't-tactile-sub',
    ownerId: 'main-p0',
    parentRunId: 'r-a2',
    conversationId: convKeyA,
    projectId: project.id,
    workerId: 'w-tactile-sub',
    runId: 'r-tactile-sub',
    kind: 'task',
    title: '촉각 검증 하위 작업',
    instruction: '촉각 검증 하위 작업',
    output: '완료',
    status: 'completed',
    provider: 'claude',
    model: 'claude-opus-5-5',
    createdAt: new Date(subNow + 31000).toISOString(),
    finishedAt: new Date(subNow + 34000).toISOString(),
  };
  app.store.state.tasks.push(subTask);
  app.store.save({ task: subTask });
  app.store.db.putRun({
    id: 'task:t-tactile-sub',
    kind: 'task',
    projectId: project.id,
    workerId: 'w-tactile-sub',
    runId: 'r-tactile-sub',
    taskId: 't-tactile-sub',
    parentId: 'run:main-p0:r-a2',
    purpose: '촉각 검증 하위 작업',
    status: 'completed',
    provider: 'claude',
    model: 'claude-opus-5-5',
    lastResponse: '완료',
    startedAt: subTask.createdAt,
    endedAt: subTask.finishedAt,
  });

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark' });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"] .thread-item.selected`);
  await page.waitForSelector('#reader-tabs[data-indicator-ready="1"]');
  await page.evaluate(() => document.fonts?.ready);

  const resolveBg = token => page.evaluate(name => {
    const probe = document.createElement('div');
    probe.style.backgroundColor = `var(${name})`;
    document.body.append(probe);
    const val = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return val;
  }, token);

  const parseRgbLuma = cssColor => {
    const ok = cssColor.match(/oklch\(\s*([\d.]+)(%?)/);
    if (ok) return ok[2] === '%' ? Number(ok[1]) / 100 : Number(ok[1]);
    const m = cssColor.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
    if (!m) return null;
    return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
  };

  const waitAnimationsDone = locator => locator.evaluate(async el => {
    const anims = el.getAnimations({ subtree: true });
    await Promise.allSettled(anims.map(a => a.finished));
  });

  const surfacePress = await resolveBg('--surface-press');
  const selectedPress = await resolveBg('--selected-press');
  const expandedPress = await resolveBg('--expanded-press');

  // 1. Tier L 전폭 행: 외곽 transform === 'none', 앵커 고정, 제목+우측메타 동시 translateY(1px)(수평 층짐 0), 받침 클리핑 0, 광학 침강 압축
  const selectedRow = page.locator(`.session-group[data-session-key="${convKeyA}"] .thread-item.selected > .thread-row`);
  const inactiveRow = page.locator(`.session-group[data-session-key="${convKeyA}"] .thread-item:not(.selected) > .thread-row`).first();
  const expandedSessionRow = page.locator(`.session-group[data-session-key="${convKeyA}"].expanded > .session-row`);

  const selBox = await selectedRow.boundingBox();
  await page.mouse.move(selBox.x + 120, selBox.y + 20);
  await page.mouse.down();
  await waitAnimationsDone(selectedRow);
  const tierLSelected = await selectedRow.evaluate(el => {
    const glyph = el.querySelector('.status-glyph');
    const title = el.querySelector('.row-title');
    const time = el.querySelector('.row-time');
    const top = el.querySelector('.row-top');
    const rowRect = el.getBoundingClientRect();
    const titleRect = title.getBoundingClientRect();
    return {
      outerTransform: getComputedStyle(el).transform,
      glyphTransform: getComputedStyle(glyph).transform,
      titleTransform: getComputedStyle(title).transform,
      timeTransform: getComputedStyle(time).transform,
      titleOrigin: getComputedStyle(title).transformOrigin,
      rowOverflowY: getComputedStyle(el).overflowY,
      topOverflowY: getComputedStyle(top).overflowY,
      clearanceBottom: rowRect.bottom - titleRect.bottom,
      bg: getComputedStyle(el).backgroundColor,
    };
  });
  await page.mouse.up();
  assert.equal(tierLSelected.outerTransform, 'none');
  assert.equal(tierLSelected.glyphTransform, 'none');
  assert.equal(tierLSelected.titleTransform, 'matrix(1, 0, 0, 1, 0, 1)', 'Tier L payload must depress exactly translateY(1px)');
  assert.equal(tierLSelected.timeTransform, 'matrix(1, 0, 0, 1, 0, 1)', 'right-side .row-time must depress in sync with .row-title');
  assert.ok(tierLSelected.titleOrigin.startsWith('0px '), `Tier L transform-origin must anchor left, got ${tierLSelected.titleOrigin}`);
  assert.equal(tierLSelected.rowOverflowY, 'visible', 'outer row must not clip +1px descender shift');
  assert.equal(tierLSelected.topOverflowY, 'visible', 'row-top must not clip +1px descender shift');
  assert.ok(tierLSelected.clearanceBottom >= 4, `descender clearance ${tierLSelected.clearanceBottom}px must prevent clipping`);
  assert.equal(tierLSelected.bg, selectedPress, 'selected row :active must optically compress to --selected-press');

  // 펼친 .session-row 다크 눌림: 밝아지지 않고 더 어두운 --expanded-press로 침강해야 함 (M4 회귀 방지)
  const expRestBg = await expandedSessionRow.evaluate(el => getComputedStyle(el).backgroundColor);
  const expBox = await expandedSessionRow.boundingBox();
  await page.mouse.move(expBox.x + 120, expBox.y + 18);
  await page.mouse.down();
  await waitAnimationsDone(expandedSessionRow);
  const expActive = await expandedSessionRow.evaluate(el => {
    const title = el.querySelector('.session-title');
    return {
      outerTransform: getComputedStyle(el).transform,
      titleTransform: getComputedStyle(title).transform,
      bg: getComputedStyle(el).backgroundColor,
      clearanceBottom: el.getBoundingClientRect().bottom - title.getBoundingClientRect().bottom,
    };
  });
  await page.mouse.up();
  assert.equal(expActive.outerTransform, 'none');
  assert.equal(expActive.titleTransform, 'matrix(1, 0, 0, 1, 0, 1)');
  assert.ok(expActive.clearanceBottom >= 4);
  assert.equal(expActive.bg, expandedPress, 'expanded session-row :active must compress to --expanded-press');
  assert.ok(parseRgbLuma(expActive.bg) < parseRgbLuma(expRestBg), `expanded session-row dark press (${expActive.bg}) must be darker than rest (${expRestBg})`);
  // 클릭으로 접혔으면 다시 펼치기
  if (await expandedSessionRow.count() === 0) {
    await page.locator(`.session-group[data-session-key="${convKeyA}"] > .session-row`).click();
    await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"].expanded`);
  }

  // .sub-row 페이로드 및 하단 여유 검증
  const subRow = page.locator(`.session-group[data-session-key="${convKeyA}"] .sub-row`).first();
  const subBox = await subRow.boundingBox();
  await page.mouse.move(subBox.x + 80, subBox.y + 14);
  await page.mouse.down();
  await waitAnimationsDone(subRow);
  const subActive = await subRow.evaluate(el => {
    const title = el.querySelector('.sub-title');
    return {
      outerTransform: getComputedStyle(el).transform,
      titleTransform: getComputedStyle(title).transform,
      clearanceBottom: el.getBoundingClientRect().bottom - title.getBoundingClientRect().bottom,
    };
  });
  await page.mouse.up();
  assert.equal(subActive.outerTransform, 'none');
  assert.equal(subActive.titleTransform, 'matrix(1, 0, 0, 1, 0, 1)');
  assert.ok(subActive.clearanceBottom >= 3, `sub-row descender clearance ${subActive.clearanceBottom}px`);

  // 비활성 행 광학 침강
  const inactBox = await inactiveRow.boundingBox();
  await page.mouse.move(inactBox.x + 120, inactBox.y + 20);
  await page.mouse.down();
  await waitAnimationsDone(inactiveRow);
  const inactiveActiveBg = await inactiveRow.evaluate(el => getComputedStyle(el).backgroundColor);
  await page.mouse.up();
  assert.equal(inactiveActiveBg, surfacePress, 'inactive row :active must optically compress to --surface-press');
  // r-a2 다시 선택
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-a2"] > .thread-row').click();
  await page.waitForSelector('#session-reader[data-loaded-key="run:main-p0:r-a2"]');

  // 프로젝트 메뉴(.project-option, #project-add) 외곽 고정 + 내부 translateY(1px) 검증
  await page.locator('#project-picker').click();
  await page.waitForSelector('#project-menu:not([hidden])');
  const addBtn = page.locator('#project-add');
  const addBox = await addBtn.boundingBox();
  await page.mouse.move(addBox.x + 40, addBox.y + 16);
  await page.mouse.down();
  await waitAnimationsDone(addBtn);
  const addActive = await addBtn.evaluate(el => ({
    outer: getComputedStyle(el).transform,
    label: getComputedStyle(el.querySelector('.project-add-label')).transform,
    bg: getComputedStyle(el).backgroundColor,
  }));
  await page.mouse.move(0, 0);
  await page.mouse.up();
  assert.equal(addActive.outer, 'none');
  assert.equal(addActive.label, 'matrix(1, 0, 0, 1, 0, 1)');
  assert.equal(addActive.bg, surfacePress);
  await page.keyboard.press('Escape');

  // 2. Tier S (.icon-btn) vs Tier M (.resume-btn.primary-cta) 질량 차등 변위 + Shadow Collapse
  const themeBtn = page.locator('#theme-toggle');
  const themeBox = await themeBtn.boundingBox();
  await page.mouse.move(themeBox.x + 16, themeBox.y + 16);
  await page.mouse.down();
  await waitAnimationsDone(themeBtn);
  const tierSScale = await themeBtn.evaluate(el => {
    const m = getComputedStyle(el).transform.match(/matrix\(([^,]+)/);
    return m ? parseFloat(m[1]) : 1;
  });
  await page.mouse.up();
  assert.ok(Math.abs(tierSScale - 0.965) < 0.005, `Tier S scale expected ~0.965, got ${tierSScale}`);

  const ctaBtn = page.locator('#session-resume');
  const ctaRestShadow = await ctaBtn.evaluate(el => getComputedStyle(el).boxShadow);
  const ctaBox = await ctaBtn.boundingBox();
  await page.mouse.move(ctaBox.x + 40, ctaBox.y + 16);
  await page.mouse.down();
  await waitAnimationsDone(ctaBtn);
  const ctaActive = await ctaBtn.evaluate(el => {
    const m = getComputedStyle(el).transform.match(/matrix\(([^,]+)/);
    return { scale: m ? parseFloat(m[1]) : 1, shadow: getComputedStyle(el).boxShadow };
  });
  await page.mouse.up();
  assert.ok(Math.abs(ctaActive.scale - 0.98) < 0.005, `Tier M scale expected ~0.98, got ${ctaActive.scale}`);
  assert.ok(tierSScale < ctaActive.scale, 'Tier S must depress further than Tier M');
  assert.notEqual(ctaActive.shadow, ctaRestShadow, 'primary CTA must collapse contact shadow/specular on :active');

  // 3. .seg-switch::before 순수 CSS 슬라이드 + 100%/좁은 폭(280px) 대칭성 검증 (애니메이션 완료 대기)
  const checkSegSymmetry = async () => {
    await page.locator('#mode-threads').click();
    await waitAnimationsDone(page.locator('.seg-switch'));
    const leftState = await page.evaluate(() => {
      const seg = document.querySelector('.seg-switch');
      const ps = getComputedStyle(seg, '::before');
      return { segW: seg.getBoundingClientRect().width, left: parseFloat(ps.left), width: parseFloat(ps.width), tx: ps.transform };
    });
    await page.locator('#mode-files').click();
    await waitAnimationsDone(page.locator('.seg-switch'));
    const rightState = await page.evaluate(() => {
      const seg = document.querySelector('.seg-switch');
      const ps = getComputedStyle(seg, '::before');
      const m = ps.transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([^,]+)/);
      const tx = m ? parseFloat(m[1]) : 0;
      const rightEdge = parseFloat(ps.left) + tx + parseFloat(ps.width);
      return { segW: seg.getBoundingClientRect().width, leftInset: parseFloat(ps.left), rightInset: seg.getBoundingClientRect().width - rightEdge };
    });
    await page.locator('#mode-threads').click();
    await waitAnimationsDone(page.locator('.seg-switch'));
    assert.ok(Math.abs(leftState.left - 2) <= 0.5);
    assert.ok(Math.abs(rightState.rightInset - 2) <= 0.6, `seg-switch right inset ${rightState.rightInset}px must stay symmetric (~2px)`);
  };
  await checkSegSymmetry();
  await page.evaluate(() => document.documentElement.style.setProperty('--left-w', '280px'));
  await checkSegSymmetry();
  await page.evaluate(() => document.documentElement.style.removeProperty('--left-w'));

  // 4. .r-tab GPU 슬라이딩 바: 실제 중간 프레임 보간(M2), 소수 픽셀 정밀도(m6), 동일 탭 재클릭 무슬라이드, 연타 인터럽트, SSE 카운트 변경 스냅
  const measureActiveTab = () => page.evaluate(() => {
    const nav = document.querySelector('#reader-tabs');
    const active = nav.querySelector('.r-tab.active');
    const navRect = nav.getBoundingClientRect();
    const btnRect = active.getBoundingClientRect();
    const ps = getComputedStyle(nav, '::after');
    const m = ps.transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([^,]+)/);
    return {
      ready: nav.dataset.indicatorReady,
      slide: nav.dataset.indicatorSlide ?? null,
      borderBottom: getComputedStyle(active).borderBottomColor,
      afterHeight: ps.height,
      afterBg: ps.backgroundColor,
      afterTx: m ? parseFloat(m[1]) : 0,
      tabX: parseFloat(nav.style.getPropertyValue('--tab-x')),
      tabW: parseFloat(nav.style.getPropertyValue('--tab-w')),
      expectedX: Math.round((btnRect.left - navRect.left + nav.scrollLeft) * 100) / 100,
      expectedW: Math.round(btnRect.width * 100) / 100,
    };
  });

  const initialTabs = await measureActiveTab();
  assert.equal(initialTabs.ready, '1');
  assert.equal(initialTabs.slide, null, 'initial load must snap without sliding');
  assert.equal(initialTabs.borderBottom, 'rgba(0, 0, 0, 0)', 'static border-bottom must hide once GPU indicator is ready');
  assert.equal(initialTabs.afterHeight, '2px', 'GPU ::after underline must be rendered');
  assert.notEqual(initialTabs.afterBg, 'rgba(0, 0, 0, 0)', 'GPU ::after underline must be visible');
  assert.ok(Math.abs(initialTabs.tabX - initialTabs.expectedX) <= 0.1);
  assert.ok(Math.abs(initialTabs.tabW - initialTabs.expectedW) <= 0.1);

  // 실제 슬라이드 보간 검증 (response -> conversation 클릭 후 ~55ms 시점 중간 위치 또는 실행 중 ::after 전환 확인)
  const startX = initialTabs.tabX;
  await page.locator('#reader-tabs .r-tab[data-tab="conversation"]').click();
  await page.waitForTimeout(55);
  const midFlight = await page.evaluate(() => {
    const nav = document.querySelector('#reader-tabs');
    const ps = getComputedStyle(nav, '::after');
    const m = ps.transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([^,]+)/);
    const afterAnims = document.getAnimations().filter(a => a.effect?.target === nav && a.effect?.pseudoElement === '::after');
    return {
      slide: nav.dataset.indicatorSlide ?? null,
      tx: m ? parseFloat(m[1]) : null,
      targetX: parseFloat(nav.style.getPropertyValue('--tab-x')),
      runningAnims: afterAnims.filter(a => a.playState === 'running').length,
    };
  });
  assert.equal(midFlight.slide, '1', 'active slide flag must survive ResizeObserver during transition');
  assert.ok(
    midFlight.runningAnims >= 1 || (midFlight.tx !== null && midFlight.tx > startX + 2 && midFlight.tx < midFlight.targetX - 2),
    `::after must actually interpolate mid-flight (start=${startX}, tx=${midFlight.tx}, target=${midFlight.targetX}, runningAnims=${midFlight.runningAnims})`,
  );
  await page.waitForFunction(() => !document.querySelector('#reader-tabs').dataset.indicatorSlide, null, { timeout: 1000 });

  // 동일 탭 재클릭: 슬라이드 발생 안 함
  await page.locator('#reader-tabs .r-tab[data-tab="conversation"]').click();
  assert.equal(await page.locator('#reader-tabs').getAttribute('data-indicator-slide'), null, 'same-tab re-click must not trigger slide');

  // 빠른 연타 인터럽트 (response -> 30ms -> conversation) 후 정상 정리 및 정확한 최종 좌표 안착
  await page.locator('#reader-tabs .r-tab[data-tab="response"]').click();
  await page.waitForTimeout(30);
  await page.locator('#reader-tabs .r-tab[data-tab="conversation"]').click();
  await page.waitForFunction(() => !document.querySelector('#reader-tabs').dataset.indicatorSlide, null, { timeout: 1000 });
  const afterRapid = await measureActiveTab();
  assert.ok(Math.abs(afterRapid.tabX - afterRapid.expectedX) <= 0.1, `rapid-click final X ${afterRapid.tabX} vs ${afterRapid.expectedX}`);

  // SSE 카운트 자릿수 증가 시 ResizeObserver가 슬라이드 없이 즉시 스냅
  const beforeCountX = afterRapid.tabX;
  await page.evaluate(() => { document.querySelector('#tab-count-tools').textContent = '99999'; });
  await page.waitForFunction(prevX => {
    const x = parseFloat(document.querySelector('#reader-tabs').style.getPropertyValue('--tab-x'));
    return Math.abs(x - prevX) > 5;
  }, beforeCountX, { timeout: 1000 });
  const afterCountSnap = await measureActiveTab();
  assert.equal(afterCountSnap.slide, null, 'SSE tab count width shift must snap without sliding');
  assert.ok(Math.abs(afterCountSnap.tabX - afterCountSnap.expectedX) <= 0.1);
  await page.evaluate(() => { document.querySelector('#tab-count-tools').textContent = ''; });

  // 뷰포트 리사이즈도 슬라이드 없이 즉시 스냅
  await page.setViewportSize({ width: 1200, height: 900 });
  await page.waitForTimeout(60);
  assert.equal(await page.locator('#reader-tabs').getAttribute('data-indicator-slide'), null);
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator('#reader-tabs .r-tab[data-tab="response"]').click();
  await page.waitForFunction(() => !document.querySelector('#reader-tabs').dataset.indicatorSlide, null, { timeout: 1000 });

  // 5. Zero-Reflow WAAPI 디텐트 (#theme-toggle 회전·스케일, .copy-btn 폭 불변 및 정지 시 transform: none 복귀)
  await page.locator('#theme-toggle').click();
  const themeAnims = await page.locator('#theme-toggle svg.ui-icon').evaluate(el => el.getAnimations().length);
  assert.ok(themeAnims >= 1, 'theme toggle click must trigger interruptible WAAPI detent');
  await waitAnimationsDone(page.locator('#theme-toggle svg.ui-icon'));
  assert.equal(await page.locator('#theme-toggle svg.ui-icon').evaluate(el => getComputedStyle(el).transform), 'none', 'DirectWrite rest state must clear transform');

  const mdCopyBtn = page.locator('#session-reader .prose-toolbar [data-markdown-copy]');
  const layoutWidthBefore = await mdCopyBtn.evaluate(el => el.offsetWidth);
  await mdCopyBtn.click();
  await page.waitForSelector('#session-reader .prose-toolbar [data-markdown-copy][data-copy-state="ok"]');
  const duringCopy = await mdCopyBtn.evaluate(el => ({
    offsetWidth: el.offsetWidth,
    animCount: el.getAnimations().length,
  }));
  assert.equal(duringCopy.offsetWidth, layoutWidthBefore, 'copy confirmation detent must cause zero layout offsetWidth reflow');
  assert.ok(duringCopy.animCount >= 1, 'copy confirmation must trigger interruptible WAAPI detent');
  await waitAnimationsDone(mdCopyBtn);
  assert.equal(await mdCopyBtn.evaluate(el => getComputedStyle(el).transform), 'none', 'copy button must return to transform: none at rest');

  // 6. prefers-reduced-motion: reduce -> 눌림 변위/WAAPI 차단 + .tree-chevron 회전 보존(M1) + 광학 압축 유지
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(themeBox.x + 16, themeBox.y + 16);
  await page.mouse.down();
  await page.waitForTimeout(50);
  assert.equal(await themeBtn.evaluate(el => getComputedStyle(el).transform), 'none', 'reduced-motion must disable Tier S scale');
  await page.mouse.up();
  const reducedThemeAnims = await page.locator('#theme-toggle svg.ui-icon').evaluate(el => el.getAnimations().length);
  assert.equal(reducedThemeAnims, 0, 'reduced-motion must disable WAAPI theme icon animation');

  // M1 회귀 검증: 접힌 세션 행을 모션 줄이기 상태에서 누르고 있어도 .tree-chevron의 rotate(-90deg)가 풀리지 않아야 함
  const sessRow = page.locator(`.session-group[data-session-key="${convKeyA}"] > .session-row`);
  await sessRow.click();
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"] > .session-row[aria-expanded="false"]`);
  const collapsedBox = await sessRow.boundingBox();
  await page.mouse.move(collapsedBox.x + 100, collapsedBox.y + 18);
  await page.mouse.down();
  await page.waitForTimeout(50);
  const chevronMatrix = await sessRow.evaluate(el => getComputedStyle(el.querySelector('.tree-chevron')).transform);
  await page.mouse.move(0, 0);
  await page.mouse.up();
  assert.match(chevronMatrix, /^matrix\(\s*0,\s*-1,\s*1,\s*0,\s*0,\s*0\)$/, `reduced-motion :active must preserve collapsed chevron -90deg rotation, got ${chevronMatrix}`);
  await sessRow.click();
  await page.waitForSelector(`.session-group[data-session-key="${convKeyA}"].expanded`);

  const selBoxReduced = await selectedRow.boundingBox();
  await page.mouse.move(selBoxReduced.x + 120, selBoxReduced.y + 20);
  await page.mouse.down();
  await page.waitForTimeout(50);
  const reducedRow = await selectedRow.evaluate(el => ({
    titleTransform: getComputedStyle(el.querySelector('.row-title')).transform,
    bg: getComputedStyle(el).backgroundColor,
  }));
  await page.mouse.up();
  assert.equal(reducedRow.titleTransform, 'none', 'reduced-motion must disable Tier L translateY');
  const reducedSelectedPress = await resolveBg('--selected-press');
  assert.equal(reducedRow.bg, reducedSelectedPress, 'reduced-motion must preserve luminance-only optical actuation');

  await page.locator('#reader-tabs .r-tab[data-tab="tools"]').click();
  assert.equal(await page.locator('#reader-tabs').getAttribute('data-indicator-slide'), null, 'reduced-motion must snap tab bar without sliding');

  assert.deepEqual(errors, []);
  await ctx.close();

  // 7. 125% · 150% DPI에서 .seg-switch::before 좌우 대칭 안착 및 넘침 0 검증
  for (const dpr of [1.25, 1.5]) {
    const dpiCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: dpr, colorScheme: 'dark' });
    const dpiPage = await dpiCtx.newPage();
    await dpiPage.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
    await dpiPage.waitForSelector('.seg-switch');
    for (const widthCss of ['', '280px']) {
      await dpiPage.evaluate(w => {
        if (w) document.documentElement.style.setProperty('--left-w', w);
        else document.documentElement.style.removeProperty('--left-w');
      }, widthCss);
      await dpiPage.locator('#mode-files').click();
      await dpiPage.locator('.seg-switch').evaluate(async el => {
        await Promise.allSettled(el.getAnimations({ subtree: true }).map(a => a.finished));
      });
      const metrics = await dpiPage.evaluate(() => {
        const seg = document.querySelector('.seg-switch');
        const ps = getComputedStyle(seg, '::before');
        const m = ps.transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([^,]+)/);
        const tx = m ? parseFloat(m[1]) : 0;
        const leftInset = parseFloat(ps.left);
        const rightInset = seg.getBoundingClientRect().width - (leftInset + tx + parseFloat(ps.width));
        return { leftInset, rightInset };
      });
      assert.ok(Math.abs(metrics.leftInset - 2) <= 0.5, `dpr=${dpr} w=${widthCss || 'default'} leftInset=${metrics.leftInset}`);
      assert.ok(Math.abs(metrics.rightInset - 2) <= 0.6, `dpr=${dpr} w=${widthCss || 'default'} rightInset=${metrics.rightInset}`);
      await dpiPage.locator('#mode-threads').click();
      await dpiPage.locator('.seg-switch').evaluate(async el => {
        await Promise.allSettled(el.getAnimations({ subtree: true }).map(a => a.finished));
      });
    }
    await dpiCtx.close();
  }
});

test('Phase 3 Cross-Boundary Theme Sync: external browser independence and WebView2 host-driven bridge', { timeout: 90000 }, async t => {
  const { app, browser, project } = await seedMonitorApp(t);

  // 1. 외부 브라우저(window.chrome.webview 없음): localStorage 독립 저장, 실시간 matchMedia 추적, storage 동기화, 단방향 시스템 리셋
  const extCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark' });
  const extPage = await extCtx.newPage();
  const extErrors = [];
  extPage.on('pageerror', e => extErrors.push(e.message));
  await extPage.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await extPage.waitForSelector('#theme-toggle[data-theme-icon="sun"]');
  assert.equal(await extPage.locator('html').getAttribute('data-theme'), 'dark');

  const waitTheme = (p, expected) => p.waitForFunction(
    t => document.documentElement.dataset.theme === t,
    expected,
    { timeout: 2000 },
  );

  // 저장값 없을 때 OS 색 구성표 변경(dark -> light -> dark)을 실시간 반영
  await extPage.emulateMedia({ colorScheme: 'light' });
  await waitTheme(extPage, 'light');
  assert.equal(await extPage.locator('#theme-toggle').getAttribute('data-theme-icon'), 'moon');
  await extPage.emulateMedia({ colorScheme: 'dark' });
  await waitTheme(extPage, 'dark');

  // 수동 토글(dark -> light) 시 localStorage 저장 + OS 변경에 덮이지 않음
  await extPage.locator('#theme-toggle').click();
  assert.equal(await extPage.locator('html').getAttribute('data-theme'), 'light');
  assert.equal(await extPage.evaluate(() => localStorage.getItem('ade-monitor-theme')), 'light');
  await extPage.emulateMedia({ colorScheme: 'dark' });
  await extPage.waitForTimeout(60);
  assert.equal(await extPage.locator('html').getAttribute('data-theme'), 'light', 'saved manual override must ignore OS change');

  // 다른 탭 storage 이벤트(dark 적용 및 키 삭제 -> 시스템 복귀) 동기화
  await extPage.evaluate(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'ade-monitor-theme', newValue: 'dark' }));
  });
  assert.equal(await extPage.locator('html').getAttribute('data-theme'), 'dark');
  await extPage.evaluate(() => {
    localStorage.setItem('ade-monitor-theme', 'light');
    window.dispatchEvent(new StorageEvent('storage', { key: 'ade-monitor-theme', newValue: 'light' }));
  });
  assert.equal(await extPage.locator('html').getAttribute('data-theme'), 'light');

  // 설정 대화상자 "테마: 시스템 따르기" 단방향 리셋 -> localStorage 제거 + 현재 시스템(dark) 즉시 복귀
  await extPage.locator('#settings-open').click();
  await extPage.waitForSelector('#settings[open] #theme-system');
  await extPage.locator('#theme-system').click();
  assert.equal(await extPage.evaluate(() => localStorage.getItem('ade-monitor-theme')), null, 'system reset must clear localStorage');
  assert.equal(await extPage.locator('html').getAttribute('data-theme'), 'dark', 'system reset must snap to current matchMedia scheme');
  await extPage.locator('#settings-close').click();
  assert.deepEqual(extErrors, []);
  await extCtx.close();

  // 오염된 localStorage 값('auto')이 있어도 외부 브라우저 <head> 부트스트랩이 OS 라이트로 즉시 해석해야 함 (m4)
  const dirtyCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light' });
  await dirtyCtx.addInitScript(() => { try { localStorage.setItem('ade-monitor-theme', 'auto'); } catch {} });
  const dirtyPage = await dirtyCtx.newPage();
  await dirtyPage.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  assert.equal(await dirtyPage.locator('html').getAttribute('data-theme'), 'light', 'invalid stored theme must fall back to matchMedia');
  await dirtyCtx.close();

  // 2. WebView2 호스트 환경(window.chrome.webview.postMessage 모사): 잔여 localStorage 정리, Zero-FOUC, 클릭 WAAPI 디텐트, 무에코 루프
  const wvCtx = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark' });
  await wvCtx.addInitScript(() => {
    try { localStorage.setItem('ade-monitor-theme', 'light'); } catch {}
    window.__posted = [];
    window.__themeAnimateCalls = 0;
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      if (this.matches?.('#theme-toggle svg.ui-icon, [data-theme-toggle] svg.ui-icon')) window.__themeAnimateCalls++;
      return origAnimate.apply(this, args);
    };
    window.chrome = {
      webview: {
        postMessage(payload) { window.__posted.push(payload); },
      },
    };
  });
  const wvPage = await wvCtx.newPage();
  const wvErrors = [];
  wvPage.on('pageerror', e => wvErrors.push(e.message));
  await wvPage.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await wvPage.waitForSelector('#theme-toggle[data-theme-icon="sun"]');

  // 초기 로드: 잔여 localStorage='light'를 무시·제거하고 호스트 PreferredColorScheme('dark')로 즉시 부팅 + 초기 WAAPI 디텐트 0
  assert.equal(await wvPage.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await wvPage.evaluate(() => localStorage.getItem('ade-monitor-theme')), null);
  assert.equal(await wvPage.evaluate(() => window.__themeAnimateCalls), 0);

  // 호스트 주도 전환(dark -> light): 웹이 matchMedia change로 즉시 동기화 + postMessage 에코 0 + 무클릭 회전 없음
  await wvPage.emulateMedia({ colorScheme: 'light' });
  await waitTheme(wvPage, 'light');
  assert.equal(await wvPage.locator('#theme-toggle').getAttribute('data-theme-icon'), 'moon');
  assert.deepEqual(await wvPage.evaluate(() => window.__posted), [], 'host-driven matchMedia change must never echo postMessage');
  assert.equal(await wvPage.evaluate(() => window.__themeAnimateCalls), 0);

  // 웹 #theme-toggle 클릭 -> postMessage({ type: 'ade:theme-toggle' }) 전송, localStorage 미기록, 호스트 응답(colorScheme: dark) 시 WAAPI 디텐트 발동
  await wvPage.locator('#theme-toggle').click();
  assert.deepEqual(await wvPage.evaluate(() => window.__posted), [{ type: 'ade:theme-toggle' }]);
  assert.equal(await wvPage.evaluate(() => localStorage.getItem('ade-monitor-theme')), null);
  await wvPage.emulateMedia({ colorScheme: 'dark' });
  await waitTheme(wvPage, 'dark');
  assert.equal(await wvPage.evaluate(() => window.__themeAnimateCalls), 1, 'WebView2 toggle click roundtrip must preserve Phase 2 WAAPI detent');
  assert.equal(await wvPage.evaluate(() => window.__posted.length), 1, 'roundtrip matchMedia change must not cause echo loop');

  // 설정 대화상자 "테마: 시스템 따르기" -> postMessage({ type: 'ade:theme-preference', preference: 'system' }) 단방향 전송 (대기 플래그 미잔류)
  await wvPage.locator('#settings-open').click();
  await wvPage.waitForSelector('#settings[open] #theme-system');
  await wvPage.locator('#theme-system').click();
  assert.deepEqual(
    await wvPage.evaluate(() => window.__posted),
    [{ type: 'ade:theme-toggle' }, { type: 'ade:theme-preference', preference: 'system' }],
  );
  assert.equal(await wvPage.evaluate(() => localStorage.getItem('ade-monitor-theme')), null);
  // 시스템 리셋 직후 호스트 일방 변경이 와도 불필요한 회전 디텐트가 발동하지 않음 (m3)
  await wvPage.emulateMedia({ colorScheme: 'light' });
  await waitTheme(wvPage, 'light');
  assert.equal(await wvPage.evaluate(() => window.__themeAnimateCalls), 1, 'system reset must not leave stale WAAPI animate flag');
  await wvPage.emulateMedia({ colorScheme: 'dark' });
  await waitTheme(wvPage, 'dark');

  // debug.html도 WebView2 환경에서 잔여 localStorage 정리 및 호스트 스킴 동기화 확인
  const wvDebug = await wvCtx.newPage();
  wvDebug.on('pageerror', e => wvErrors.push(e.message));
  await wvDebug.goto(`${app.url}/debug.html`);
  await wvDebug.waitForSelector('[data-theme-toggle][data-theme-icon="sun"]');
  assert.equal(await wvDebug.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await wvDebug.evaluate(() => localStorage.getItem('ade-monitor-theme')), null);
  await wvDebug.locator('[data-theme-toggle]').click();
  assert.deepEqual(await wvDebug.evaluate(() => window.__posted), [{ type: 'ade:theme-toggle' }]);

  assert.deepEqual(wvErrors, []);
  await wvCtx.close();
});
