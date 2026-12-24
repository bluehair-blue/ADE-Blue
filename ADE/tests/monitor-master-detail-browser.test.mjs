// 3단계 완료 기준 및 교차 검토 핵심 항목 전수 검증:
// 1. 6개 해상도(390×844, 768×900, 820×900, 1424×901, 1680×960 고정 미리보기, 1920×1080) × 다크/라이트 가로 넘침 0 및 820px 겹침 해소, 12px 이하 글자 0.
// 2. 끝난 지시가 사라지지 않고 목록 제자리에 남음.
// 3. 결과물 계약(이음 4): 미리보기 열람 시 POST /api/artifact/open 호출, 다른 파일 등록 시 기존 미리보기 유지, 같은 id의 version 변경 시에만 갱신.
// 4. 참여 전환 칩, 의견 나란히 비교 2열 대조, 대화 탭, 읽음 표시(POST /api/threads/:id/read), 위젯 계약(?follow=off&project=...&session=..., surface 무시).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createApp } from '../src/server.mjs';
import {fixtureProjects} from './fixtures/workspace.mjs';

const VIEWPORTS = [
  [390, 844],
  [768, 900],
  [820, 900],
  [1424, 901],
  [1680, 960],
  [1920, 1080],
];

async function openRealMonitor(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-master-detail-')));
  const projectDir = path.join(root, 'projects', 'AdeBlue');
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(runtime, { recursive: true });

  // 대화 JSONL 및 결과물 원본 파일 준비
  const convDir = path.join(runtime, 'pi', 'main-p0', 'sessions');
  fs.mkdirSync(convDir, { recursive: true });
  const startedIso = new Date(Date.now() - 180000).toISOString();
  const convLines = [
    { type: 'session', id: 'sess-md-1', cwd: projectDir, timestamp: startedIso },
    { type: 'message', timestamp: startedIso, message: { role: 'user', content: 'ADE 2열 개편 설계 및 검증' } },
    { type: 'message', timestamp: startedIso, message: { role: 'assistant', content: [{ type: 'text', text: '## 2열 개편 요약\n\n- 왼쪽 탐색 열\n- 오른쪽 보기 열' }] } },
  ];
  fs.writeFileSync(path.join(convDir, 'conv.jsonl'), convLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const convKey = createHash('sha256').update('pi/main-p0/conv.jsonl').digest('hex');

  fs.writeFileSync(path.join(projectDir, 'doc-a.md'), '# 문서 A v1\n\n첫 번째 판본입니다.\n');
  fs.writeFileSync(path.join(projectDir, 'doc-b.md'), '# 문서 B\n\n다른 파일입니다.\n');

  const browser = await chromium.launch({ headless: true });
  let app;
  t.after(async () => {
    await browser.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  app = await createApp({projects:fixtureProjects(root), runtime, port: 0 });
  const project = app.library.list()[0];
  app.store.state.workers.push(
    { id: 'main-p0', projectId: project.id, name: '디렉터', role: 'main', provider: 'gemini', model: 'gemini-4-argon', status: 'running', runId: 'r-inst', sessionFile: path.join(convDir, 'conv.jsonl') },
    { id: 'w-op1', projectId: project.id, name: '의견1', role: 'worker', provider: 'claude', model: 'claude-opus-5-5', status: 'completed', runId: 'r-op1', taskId: 't-op1' },
    { id: 'w-op2', projectId: project.id, name: '의견2', role: 'worker', provider: 'gpt', model: 'gpt-6-astra', status: 'completed', runId: 'r-op2', taskId: 't-op2' },
  );
  app.store.save();

  const longCode = '```js\nconst veryLongLine = "' + 'abcdefghij'.repeat(18) + '";\n```\n\n| 열1 | 열2 | 열3 | 열4 | 열5 | 열6 |\n|---|---|---|---|---|---|\n| 값A | 값B | 값C | 값D | 값E | 값F |\n';
  app.store.db.putRun({
    id: 'run:main-p0:r-inst',
    kind: 'instruction',
    projectId: project.id,
    workerId: 'main-p0',
    runId: 'r-inst',
    conversationId: convKey,
    purpose: 'ADE 도메인 전반을 삭제·단순화·최적화 원칙으로 2열 개편',
    status: 'running',
    provider: 'gemini',
    model: 'gemini-4-argon',
    thinkingLevel: 'high',
    lastResponse: '## 개편 진행 중\n\n' + longCode,
    startedAt: startedIso,
  });
  app.store.event('user_message', { workerId: 'main-p0', projectId: project.id, runId: 'r-inst', text: '2열 개편 지시 원문' });
  app.store.event('output', { workerId: 'main-p0', projectId: project.id, runId: 'r-inst', delta: '## 개편 진행 중\n\n' + longCode });

  for (const [id, wid, rid, prov, mod, title, out] of [
    ['t-op1', 'w-op1', 'r-op1', 'claude', 'claude-opus-5-5', '5열 레이아웃 압축 의견', '### 의견 1\n\n2열 고정 격자가 적합합니다.'],
    ['t-op2', 'w-op2', 'r-op2', 'gpt', 'gpt-6-astra', 'SQLite 통합 의견', '### 의견 2\n\n단일 WAL 저장소로 합칩니다.'],
  ]) {
    const taskObj = { id, ownerId: 'main-p0', parentRunId: 'r-inst', conversationId: convKey, projectId: project.id, workerId: wid, runId: rid, kind: 'opinion', title, instruction: title + ' 요청', output: out, status: 'completed', provider: prov, model: mod, thinkingLevel: 'high', createdAt: startedIso, finishedAt: new Date().toISOString() };
    app.store.state.tasks.push(taskObj);
    app.store.save({ task: taskObj });
    app.store.db.putRun({
      id: 'task:' + id,
      kind: 'opinion',
      projectId: project.id,
      workerId: wid,
      runId: rid,
      taskId: id,
      parentId: 'run:main-p0:r-inst',
      purpose: title,
      status: 'completed',
      provider: prov,
      model: mod,
      thinkingLevel: 'high',
      lastResponse: out,
      startedAt: startedIso,
      endedAt: new Date().toISOString(),
    });
  }

  app.store.db.putRun({
    id: 'run:main-p0:r-unread',
    kind: 'instruction',
    projectId: project.id,
    workerId: 'main-p0',
    runId: 'r-unread',
    conversationId: convKey,
    purpose: '읽지 않은 이전 완료 지시',
    status: 'completed',
    provider: 'gemini',
    model: 'gemini-4-argon',
    lastResponse: '이전 완료 응답',
    startedAt: new Date(Date.now() - 240000).toISOString(),
    endedAt: new Date(Date.now() + 2000).toISOString(),
  });

  const artA = app.artifacts.register(project.id, 'doc-a.md', 'main-p0', 'r-inst');

  return { app, browser, project, projectDir, convKey, artA };
}

test('all 6 viewports × 2 themes have zero horizontal overflow, no 820px overlap, no <=12px fonts, and clean mobile navigation', { timeout: 90000 }, async t => {
  const { app, browser, project } = await openRealMonitor(t);
  const page = await browser.newPage({ viewport: { width: 1424, height: 901 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}`);
  await page.waitForFunction(() => Boolean(document.querySelector('#session-reader')?.dataset.loadedKey));

  // 1680폭에서 결과물 옆에 고정까지 활성화해 3열 상태도 함께 검증
  await page.setViewportSize({ width: 1680, height: 960 });
  await page.locator('[data-tab="artifacts"]').click();
  await page.locator('.pin-preview-btn').waitFor();
  await page.locator('.pin-preview-btn').click();
  await page.waitForFunction(() => document.body.dataset.preview === 'open');
  await page.locator('[data-tab="response"]').click();

  for (const [width, height] of VIEWPORTS) {
    await page.setViewportSize({ width, height });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(th => {
        document.documentElement.dataset.theme = th;
      }, theme);
      await page.waitForTimeout(30);

      const metrics = await page.evaluate(() => {
        const master = document.querySelector('.master-pane').getBoundingClientRect();
        const reader = document.querySelector('#session-reader').getBoundingClientRect();
        const preview = document.querySelector('#preview-pane').getBoundingClientRect();
        const smallFonts = [];
        for (const el of document.querySelectorAll('body *')) {
          if (el.classList.contains('sr-only')) continue;
          const rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size <= 12.1) smallFonts.push(`${el.tagName}.${el.className}:${size}`);
        }
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          master,
          reader,
          preview,
          smallFonts: smallFonts.slice(0, 5),
        };
      });

      assert.equal(metrics.scrollWidth, metrics.innerWidth, `${width}×${height} ${theme} horizontal overflow`);
      assert.deepEqual(metrics.smallFonts, [], `${width}×${height} ${theme} has font <= 12px`);

      if (width >= 720) {
        assert.ok(metrics.master.width >= 279, `${width}px master width`);
        assert.ok(metrics.reader.left >= metrics.master.right - 1, `${width}px master overlaps reader`);
      }
      if (width >= 1600) {
        assert.ok(Math.abs(metrics.preview.width - 520) <= 2, `${width}px pinned preview 520px column`);
        assert.ok(metrics.preview.left >= metrics.reader.right - 1, `${width}px reader overlaps preview`);
      } else {
        assert.equal(metrics.preview.width, 0, `${width}px preview pane stays hidden below 1600px`);
      }
    }
  }

  // 390×844 모바일 1열 전환(목록 ↔ 보기) 및 뒤로 가기 동기화 검증
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { delete document.body.dataset.mobile; });
  assert.equal(await page.locator('.master-pane').isVisible(), true);
  assert.equal(await page.locator('#session-reader').isVisible(), false);

  await page.locator('.thread-row[data-thread-id="run:main-p0:r-inst"]').click();
  assert.equal(await page.locator('#session-reader').isVisible(), true);
  assert.equal(await page.locator('.master-pane').isVisible(), false);
  assert.equal(await page.locator('#mobile-back').isVisible(), true);
  assert.match(page.url(), /session=run%3Amain-p0%3Ar-inst/);

  await page.goBack();
  await page.waitForFunction(() => !document.body.dataset.mobile);
  assert.equal(await page.locator('.master-pane').isVisible(), true);
  assert.deepEqual(errors, []);
});

test('completed instruction stays in place, artifact previews never get hijacked by new files, and same-id version updates reload', { timeout: 60000 }, async t => {
  const { app, browser, project, projectDir, convKey, artA } = await openRealMonitor(t);
  const page = await browser.newPage({ viewport: { width: 1680, height: 960 } });
  const openPosts = [], readPosts = [];
  page.on('request', req => {
    if (req.method() !== 'POST') return;
    const p = new URL(req.url()).pathname;
    if (p === '/api/artifact/open') openPosts.push(req.postDataJSON());
    if (p.endsWith('/read')) readPosts.push(p);
  });

  // 위젯 주소 계약 및 surface/follow 무시 검증
  await page.goto(`${app.url}/monitor.html?follow=off&surface=other-surface&project=${encodeURIComponent(project.id)}&session=${encodeURIComponent(convKey)}`);
  await page.waitForFunction(key => document.querySelector('.session-reader[open]')?.dataset.loadedKey === key, convKey);
  assert.equal(await page.locator('#project-name').textContent(), 'AdeBlue');
  // surface=other-surface가 붙어 있어도 모든 콘솔의 지시가 목록에 그대로 보인다(D3).
  assert.equal(await page.locator('.thread-item').count(), 2);

  // 미확인 행은 제목이 굵게(700) 보이고, 클릭하면 즉시 풀리며 POST /api/threads/:id/read를 보낸다.
  const unreadItem = page.locator('.thread-item[data-thread-id="run:main-p0:r-unread"]');
  assert.equal(await unreadItem.evaluate(el => el.classList.contains('unread')), true);
  assert.equal(await unreadItem.locator('.row-title').evaluate(el => getComputedStyle(el).fontWeight), '700');
  await unreadItem.locator('.thread-row').click();
  await page.waitForFunction(() => document.querySelector('.session-reader[open]')?.dataset.loadedKey === 'run:main-p0:r-unread');
  assert.equal(await unreadItem.evaluate(el => el.classList.contains('unread')), false);
  assert.ok(readPosts.some(p => p.includes('r-unread')));

  // 다시 진행 중 지시로 전환해 의견 나란히 비교 2열 대조와 대화 탭 확인
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-inst"] .thread-row').click();
  await page.waitForFunction(() => document.querySelector('.session-reader[open]')?.dataset.loadedKey === 'run:main-p0:r-inst');
  await page.locator('#compare-opinions').click();
  assert.equal(await page.locator('.opinion-compare .opinion-col').count(), 2);
  await page.locator('#compare-opinions').click();

  await page.locator('[data-tab="conversation"]').click();
  assert.equal(await page.locator('.conv-turn').count(), 2);

  // 결과물 탭 열기 → POST /api/artifact/open 호출 및 인라인 + 옆에 고정 미리보기 확인
  await page.locator('[data-tab="artifacts"]').click();
  await page.waitForFunction(() => document.querySelector('#preview')?.textContent.includes('문서 A v1'));
  assert.ok(openPosts.some(b => b.projectId === project.id && b.path === 'doc-a.md'));

  await page.locator('.pin-preview-btn').click();
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('문서 A v1'));

  // 다른 결과물(doc-b.md)이 새로 등록돼도 보고 있던 인라인·고정 미리보기는 덮어써지지 않고 탭 배지만 2로 올라간다.
  app.artifacts.register(project.id, 'doc-b.md', 'main-p0', 'r-inst');
  await page.waitForFunction(() => document.querySelector('#tab-count-artifacts')?.textContent === '2');
  assert.equal(await page.locator('.artifact-row').count(), 2);
  assert.match(await page.locator('#preview').textContent(), /문서 A v1/);
  assert.match(await page.locator('#pinned-content').textContent(), /문서 A v1/);

  // 보고 있던 같은 파일(artA.id)의 version이 바뀌면 인라인·고정 미리보기가 새 판본으로 갱신된다.
  const initialVersion = artA.version;
  const nextTime = new Date(Date.now() + 5000);
  fs.writeFileSync(path.join(projectDir, 'doc-a.md'), '# 문서 A v2\n\n갱신된 두 번째 판본입니다.\n');
  fs.utimesSync(path.join(projectDir, 'doc-a.md'), nextTime, nextTime);
  const updatedA = app.artifacts.register(project.id, 'doc-a.md', 'main-p0', 'r-inst');
  assert.equal(updatedA.id, artA.id);
  assert.notEqual(updatedA.version, initialVersion);
  await page.waitForFunction(() => document.querySelector('#preview')?.textContent.includes('문서 A v2'));
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('문서 A v2'));

  // 지시가 끝나도 목록에서 사라지지 않고 원래 자리에서 완료 표식으로 바뀐다.
  const orderBefore = await page.$$eval('.thread-item', nodes => nodes.map(n => n.dataset.threadId));
  const mainWorker = app.workers.get('main-p0');
  app.workers.applyExecutionEvent(mainWorker, {}, { type: 'run_finished', runId: 'r-inst', text: '최종 개편 완료 응답' });
  await page.waitForFunction(() => document.querySelector('.thread-item[data-thread-id="run:main-p0:r-inst"]')?.dataset.status === 'completed');
  const orderAfter = await page.$$eval('.thread-item', nodes => nodes.map(n => n.dataset.threadId));
  assert.deepEqual(orderAfter, orderBefore, 'completed instruction stays in its exact list position');
});

test('a run shows every message the director wrote, and file links in responses and documents open as previews', { timeout: 60000 }, async t => {
  const { app, browser, project, projectDir } = await openRealMonitor(t);
  fs.mkdirSync(path.join(projectDir, 'docs'));
  fs.writeFileSync(path.join(projectDir, 'docs', 'index.md'), '# 색인 문서\n\n[문서 B로](../doc-b.md)\n');
  // 한 실행에서 디렉터가 세 번 말했다: 도구 앞의 메모, 최종 보고, 위임 결과가 도착한 뒤의 후속 답. 끝에 실려 오는 글은 마지막 것뿐이다.
  const event = (type, data = {}) => app.store.event(type, { workerId: 'main-p0', projectId: project.id, runId: 'r-many', ...data });
  const indexUrl = pathToFileURL(path.join(projectDir, 'docs', 'index.md')).href;
  event('run_started'); event('user_message', { text: '여러 번 답하는 지시' });
  event('output', { delta: '먼저 자료를 읽겠습니다.' }); event('usage');
  event('output', { delta: ' ## 최종 보고\n\n' + '본문 줄입니다.\n\n'.repeat(60) + `[문서 A](doc-a.md) · [색인](${indexUrl}#L1-L3) · [없는 파일](missing.md)` }); event('usage');
  event('output', { delta: ' 도착한 검토를 반영했습니다.' }); event('usage');
  event('run_finished', { text: '도착한 검토를 반영했습니다.' });

  const page = await browser.newPage({ viewport: { width: 1680, height: 960 } });
  const errors = [], openPosts = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/artifact/open') openPosts.push(req.postDataJSON()); });
  const loaded = key => page.waitForFunction(value => document.querySelector('.session-reader[open]')?.dataset.loadedKey === value, key);
  const scrollTop = () => page.locator('#reader-body').evaluate(el => el.scrollTop);
  await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(project.id)}&session=${encodeURIComponent('run:main-p0:r-many')}`);
  await loaded('run:main-p0:r-many');

  const parts = page.locator('.run-output-stream > .response-part');
  assert.equal(await parts.count(), 3);
  assert.equal((await parts.nth(0).locator('.markdown-body').textContent()).trim(), '먼저 자료를 읽겠습니다.');
  assert.equal(await parts.nth(1).locator('h2').textContent(), '최종 보고');
  assert.equal((await parts.nth(2).locator('.markdown-body').textContent()).trim(), '도착한 검토를 반영했습니다.');
  assert.equal(await parts.locator('.response-part-time').evaluateAll(nodes => nodes.filter(node => node.offsetHeight > 0 && node.textContent).length), 3, 'each message shows when it was written');
  // 열면 마지막 응답이 보인다. 앞 응답은 위로 올리면 있다.
  assert.ok(await scrollTop() > 0);
  assert.equal(await parts.nth(2).evaluate(node => { const box = node.getBoundingClientRect(), view = document.querySelector('#reader-body').getBoundingClientRect(); return box.top >= view.top && box.bottom <= view.bottom; }), true);

  // 넓은 화면: 응답 속 파일 링크는 옆 미리보기에 열리고, 그 문서 속 상대 링크는 문서의 폴더에서 풀린다.
  await parts.nth(1).locator('a[data-file-link]', { hasText: '문서 A' }).click();
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('문서 A v1'));
  assert.deepEqual(openPosts.at(-1), { projectId: project.id, link: 'doc-a.md' });
  await parts.nth(1).locator('a[data-file-link]', { hasText: '색인' }).click();
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('색인 문서'));
  await page.locator('#pinned-content a[data-file-link]').click();
  await page.waitForFunction(() => document.querySelector('#pinned-content')?.textContent.includes('문서 B'));
  assert.deepEqual(openPosts.at(-1), { projectId: project.id, link: '../doc-b.md', from: path.join('docs', 'index.md') });
  assert.equal(await parts.count(), 3, 'the response stays beside the preview');
  await parts.nth(1).locator('a[data-file-link]', { hasText: '없는 파일' }).click();
  await page.waitForFunction(() => /파일이 없습니다/.test(document.querySelector('#notice:not([hidden])')?.textContent || ''));

  // 옆 미리보기 열이 없는 폭: 보기 자리에 열리고, 닫으면 읽던 자리로 돌아온다.
  await page.setViewportSize({ width: 1424, height: 901 });
  const link = parts.nth(1).locator('a[data-file-link]', { hasText: '문서 A' });
  await link.scrollIntoViewIfNeeded();
  const readingAt = await scrollTop();
  await link.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#preview')?.textContent.includes('문서 A v1'));
  assert.equal(await page.locator('#reader-title').textContent(), 'doc-a.md');
  await page.locator('.file-close-btn').click();
  await parts.nth(2).waitFor();
  assert.equal(await parts.count(), 3);
  assert.equal(await scrollTop(), readingAt);

  // 진행 중인 실행: 메시지가 끝났다는 알림 뒤의 출력은 새 응답이 되고, 끝날 때 오는 글이 앞 응답을 덮지 않는다.
  await page.locator('.thread-item[data-thread-id="run:main-p0:r-inst"] .thread-row').click();
  await loaded('run:main-p0:r-inst');
  assert.equal(await parts.count(), 1);
  const mainWorker = app.workers.get('main-p0');
  app.workers.applyExecutionEvent(mainWorker, {}, { type: 'usage', runId: 'r-inst' });
  app.workers.applyExecutionEvent(mainWorker, {}, { type: 'output', runId: 'r-inst', delta: ' 둘째 ' });
  app.workers.applyExecutionEvent(mainWorker, {}, { type: 'output', runId: 'r-inst', delta: '응답입니다.' });
  await page.waitForFunction(() => document.querySelectorAll('.run-output-stream > .response-part').length === 2);
  app.workers.applyExecutionEvent(mainWorker, {}, { type: 'usage', runId: 'r-inst' });
  app.workers.applyExecutionEvent(mainWorker, {}, { type: 'run_finished', runId: 'r-inst', text: '둘째 응답입니다.' });
  await page.waitForFunction(() => document.querySelector('.thread-item[data-thread-id="run:main-p0:r-inst"]')?.dataset.status === 'completed');
  assert.equal(await parts.count(), 2);
  assert.equal(await parts.nth(0).locator('h2').textContent(), '개편 진행 중');
  assert.equal((await parts.nth(1).locator('.markdown-body').textContent()).trim(), '둘째 응답입니다.');
  // 끝난 뒤 다시 읽어도 같은 모양이다.
  await page.reload();
  await loaded('run:main-p0:r-inst');
  assert.equal(await parts.count(), 2);
  assert.deepEqual(errors, []);
});

test('cross-review fixes: seq-safe streaming switches, visibility file retention, foreign-project isolation, >200 search/filter/counts, 260-turn conversations, and manual-only single read requests', { timeout: 120000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ade-cross-review-')));
  const projADir = path.join(root, 'projects', '가 프로젝트');
  const projBDir = path.join(root, 'projects', '나 프로젝트');
  const projCDir = path.join(root, 'projects', '다 프로젝트');
  const projDDir = path.join(root, 'projects', '라 프로젝트');
  const runtime = path.join(root, 'runtime');
  for (const d of [projADir, projBDir, projCDir, projDDir, runtime]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(projADir, '문서 가.md'), '# 문서 가 본문\n');

  // 260건 긴 대화 시드
  const longDir = path.join(runtime, 'pi', 'pi-long', 'sessions');
  fs.mkdirSync(longDir, { recursive: true });
  const longAt = i => new Date(Date.now() - 2 * 86400000 + i * 1000).toISOString();
  const longLines = [{ type: 'session', id: 'sess-long', cwd: projADir, timestamp: longAt(0) }];
  for (let i = 0; i < 130; i++) {
    longLines.push(
      { type: 'message', timestamp: longAt(i * 2 + 1), message: { role: 'user', content: '질문 ' + i } },
      { type: 'message', timestamp: longAt(i * 2 + 2), message: { role: 'assistant', content: [{ type: 'text', text: i === 129 ? '마지막응답표식' : '답 ' + i }] } },
    );
  }
  fs.writeFileSync(path.join(longDir, 'long.jsonl'), longLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const longKey = createHash('sha256').update('pi/pi-long/long.jsonl').digest('hex');

  const browser = await chromium.launch({ headless: true });
  let app;
  t.after(async () => {
    await browser.close();
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  app = await createApp({projects:fixtureProjects(root), runtime, port: 0 });
  app.workers.providers = ['gpt', 'gemini', 'claude'].map(id => ({ id, label: id, name: id, available: true, model: id + '-default' }));
  app.workers.refresh = async () => app.workers.providers;
  const states = new Map();
  const emit = (worker, ev) => {
    if (!states.has(worker.id)) states.set(worker.id, { reject() {}, resolve() {} });
    app.workers.applyExecutionEvent(worker, states.get(worker.id), ev);
  };
  const begin = (worker, runId, text) => {
    app.workers.update(worker, { status: 'starting', output: '', error: null, runId, taskId: undefined });
    app.store.event('user_message', { workerId: worker.id, projectId: worker.projectId, runId, text });
    emit(worker, { type: 'run_started', runId });
  };
  const finish = (worker, runId, text = '완료') => emit(worker, { type: 'run_finished', runId, text });
  app.workers.run = async (id, message, { runId, taskId } = {}) => {
    const w = app.workers.get(id);
    app.workers.update(w, { status: 'starting', output: '', error: null, runId, taskId });
    app.store.event('user_message', { workerId: w.id, projectId: w.projectId, runId, taskId, text: message });
    emit(w, { type: 'run_started', runId });
    return w;
  };

  const projOf = name => app.library.list().find(p => p.name === name);
  const A = projOf('가 프로젝트'), B = projOf('나 프로젝트'), C = projOf('다 프로젝트'), D = projOf('라 프로젝트');
  const mainA = await app.team.main(A.id, 'gpt');
  const mainB = await app.team.main(B.id, 'gpt');
  const mainC = await app.team.main(C.id, 'gpt');
  const mainD = await app.team.main(D.id, 'gpt');

  // 지적 6·7: 자동 선택(첫 화면)은 읽음 요청을 보내지 않고 /api/state도 1번만 읽으며, 직접 클릭할 때만 읽음 요청 1번, 보고 있던 진행 중 지시가 끝날 때 읽음 처리한다.
  begin(mainC, 'c-unread', '아직 보지 않은 완료 지시');
  finish(mainC, 'c-unread', '완료 결과');
  await new Promise(r => setTimeout(r, 25));

  {
    const ctx = await browser.newContext({ viewport: { width: 1424, height: 901 } });
    const page = await ctx.newPage();
    const calls = [];
    page.on('request', req => {
      const u = new URL(req.url());
      if (u.pathname.startsWith('/api/')) calls.push({ method: req.method(), path: u.pathname, search: u.search });
    });
    await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(C.id)}`);
    await page.waitForFunction(() => document.querySelector('#connection')?.classList.contains('online') && document.querySelector('.thread-item'));
    await page.waitForTimeout(300);

    assert.equal(calls.filter(c => c.method === 'GET' && c.path === '/api/state').length, 1, 'initial open reads /api/state once');
    assert.equal(calls.filter(c => c.method === 'GET' && /^\/api\/threads\/[^/]+$/.test(c.path)).length, 1, 'initial open reads thread detail once');
    assert.equal(calls.filter(c => c.method === 'POST' && c.path.endsWith('/read')).length, 0, 'auto-selection sends zero read POSTs');
    assert.equal(await page.locator('.thread-item').first().evaluate(el => el.classList.contains('unread')), true, 'auto-selected thread stays unread');

    // 사용자가 직접 고르면 읽음 요청이 정확히 1번 나가고 안 읽음이 풀린다.
    await page.locator('.thread-row').first().click();
    await page.waitForTimeout(250);
    assert.equal(calls.filter(c => c.method === 'POST' && c.path.endsWith('/read')).length, 1, 'manual click sends exactly 1 read POST');
    assert.equal(await page.locator('.thread-item').first().evaluate(el => el.classList.contains('unread')), false);

    // 새 지시가 시작돼 자동 선택됐을 때는 읽음 요청을 보내지 않다가, 그 지시를 보고 있는 채로 끝나면 읽음으로 처리한다.
    await ctx.close();
  }

  {
    const ctx = await browser.newContext({ viewport: { width: 1424, height: 901 } });
    const page = await ctx.newPage();
    const readCalls = [];
    page.on('request', req => {
      const u = new URL(req.url());
      if (req.method() === 'POST' && u.pathname.endsWith('/read')) readCalls.push(u.pathname);
    });
    await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(B.id)}`);
    await page.waitForFunction(() => document.querySelector('#connection')?.classList.contains('online'));
    begin(mainB, 'b-watched', '보고 있던 새 지시');
    await page.waitForFunction(id => document.querySelector('#session-reader')?.dataset.loadedKey === id, `run:${mainB.id}:b-watched`);
    assert.equal(readCalls.length, 0, 'auto-selecting a new live thread sends zero read POSTs');
    finish(mainB, 'b-watched', '보고 있는 동안 완료됨');
    await page.waitForFunction(id => document.querySelector(`.thread-item[data-thread-id="${id}"]`)?.dataset.status === 'completed', `run:${mainB.id}:b-watched`);
    await page.waitForTimeout(200);
    assert.equal(readCalls.length, 1, 'watched thread finishing marks it read once');
    assert.equal(await page.locator(`.thread-item[data-thread-id="run:${mainB.id}:b-watched"]`).evaluate(el => el.classList.contains('unread')), false);
    await ctx.close();
  }

  // 지적 1·2·3·5 검증 (프로젝트 A)
  begin(mainA, 'a-done', '먼저 끝난 지시');
  finish(mainA, 'a-done', '완료 응답');
  await new Promise(r => setTimeout(r, 20));

  {
    const ctx = await browser.newContext({ viewport: { width: 1424, height: 901 } });
    const page = await ctx.newPage();
    const calls = [];
    page.on('request', req => {
      const u = new URL(req.url());
      if (u.pathname.startsWith('/api/')) calls.push({ method: req.method(), path: u.pathname, search: u.search });
    });

    // 지적 5: 260개 메시지 대화의 총 개수 표시, 마지막 응답 노출, 이전 대화 더 보기 동작
    await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(A.id)}&session=${longKey}`);
    await page.locator('.conv-turn').first().waitFor();
    assert.equal(await page.locator('#tab-count-conversation').textContent(), '260');
    assert.equal(await page.locator('.conv-turn').count(), 100);
    assert.match(await page.locator('#reader-body').textContent(), /마지막응답표식/);
    await page.locator('.conv-more-btn').click();
    assert.equal(await page.locator('.conv-turn').count(), 200);
    await page.locator('.conv-more-btn').click();
    assert.equal(await page.locator('.conv-turn').count(), 260);
    assert.match(await page.locator('.conv-turn').first().textContent(), /질문 0/);
    await page.locator('.r-tab[data-tab="response"]').click();
    assert.match(await page.locator('#reader-body').textContent(), /마지막응답표식/);

    // 지적 2: 파일 모드에서 파일을 연 뒤 visibilitychange가 와도 보기가 바뀌지 않고 재조회·읽음 요청이 나가지 않는다.
    await page.locator('#mode-files').click();
    await page.locator('.file-row', { hasText: '문서 가.md' }).click();
    await page.waitForFunction(() => document.querySelector('#preview')?.textContent.includes('문서 가 본문'));
    const beforeVis = calls.length;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForTimeout(400);
    assert.equal(await page.locator('#reader-title').textContent(), '문서 가.md');
    assert.equal(calls.length - beforeVis, 0, 'visibilitychange triggers zero API refetches');
    await page.locator('#mode-threads').click();

    // 지적 3: 다른 프로젝트(B)의 보조 작업 이벤트가 쏟아져도 현재 프로젝트(A) 목록을 다시 읽지 않는다.
    begin(mainB, 'b-other', '다른 프로젝트 지시');
    const delPending = app.team.request(mainB.id, 'delegate_tasks', {
      tasks: [{ provider: 'gemini', instruction: '보조 1', title: '보조 1' }],
    });
    delPending.catch(() => {});
    while (!app.store.state.workers.some(w => w.projectId === B.id && w.role === 'worker' && w.runId)) {
      await new Promise(r => setTimeout(r, 10));
    }
    const foreignWorker = app.store.state.workers.find(w => w.projectId === B.id && w.role === 'worker' && w.runId);
    const listCountBefore = calls.filter(c => c.path === '/api/threads').length;
    for (let i = 0; i < 8; i++) {
      emit(foreignWorker, { type: 'usage', runId: foreignWorker.runId, usage: { input: 50, output: 10 } });
      await new Promise(r => setTimeout(r, 40));
    }
    await page.waitForTimeout(350);
    assert.equal(calls.filter(c => c.path === '/api/threads').length - listCountBefore, 0, 'foreign project child events trigger zero /api/threads reloads');
    emit(foreignWorker, { type: 'run_finished', runId: foreignWorker.runId, text: '끝' });
    await delPending;
    finish(mainB, 'b-other', '끝');

    // 지적 1: 4ms 간격 스트리밍 중에 지시를 번갈아 골라도 응답 낱말이 빠지거나 겹치지 않는다.
    begin(mainA, 'a-stream', '빠른 스트리밍 지시');
    const streamId = `run:${mainA.id}:a-stream`;
    const otherId = `run:${mainA.id}:a-done`;
    await page.waitForSelector(`.thread-row[data-thread-id="${streamId}"]`);
    let seqWord = 0;
    const timer = setInterval(() => emit(mainA, { type: 'output', runId: 'a-stream', delta: `낱말${seqWord++} ` }), 4);
    for (let i = 0; i < 4; i++) {
      await page.locator(`.thread-row[data-thread-id="${otherId}"]`).click();
      await page.waitForTimeout(80);
      await page.locator(`.thread-row[data-thread-id="${streamId}"]`).click();
      await page.waitForTimeout(160);
    }
    clearInterval(timer);
    await page.waitForTimeout(450);
    const shownWords = ((await page.locator('.run-output-stream').textContent()).match(/낱말(\d+)/g) || []).map(w => Number(w.slice(2)));
    const expectedWords = (app.workers.get(mainA.id).output.match(/낱말(\d+)/g) || []).map(w => Number(w.slice(2)));
    assert.deepEqual(shownWords, expectedWords, 'zero missing and zero duplicated words across rapid thread switches');
    finish(mainA, 'a-stream', app.workers.get(mainA.id).output);
    await ctx.close();
  }

  // 지적 4: 지시가 200개를 넘을 때 서버 개수 표시, 서버 검색(q), 상태 필터(status), 더 보기 버튼 노출
  for (let i = 1; i <= 205; i++) {
    const rid = 'd-' + String(i).padStart(3, '0');
    begin(mainD, rid, `묶음지시 ${String(i).padStart(3, '0')} 점검`);
    if (i === 2) emit(mainD, { type: 'run_failed', runId: rid, error: '초기 실패' });
    else finish(mainD, rid, '완료');
  }
  {
    const ctx = await browser.newContext({ viewport: { width: 1424, height: 901 } });
    const page = await ctx.newPage();
    const threadQueries = [];
    page.on('request', req => {
      const u = new URL(req.url());
      if (u.pathname === '/api/threads') threadQueries.push(u.search);
    });
    await page.goto(`${app.url}/monitor.html?project=${encodeURIComponent(D.id)}`);
    await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 200);
    assert.equal(await page.locator('#count-all').textContent(), '205');
    assert.equal(await page.locator('#count-failed').textContent(), '1');
    assert.equal(await page.locator('.list-more-btn').count(), 1);

    await page.fill('#master-search', '묶음지시');
    await page.waitForFunction(() => document.querySelector('#count-all')?.textContent === '205');
    await page.waitForTimeout(200);
    assert.ok(threadQueries.some(s => s.includes('q=')), 'search sends q to /api/threads');
    assert.equal(await page.locator('.list-more-btn').count(), 1, 'more button stays visible during search when >200 items match');

    await page.fill('#master-search', '묶음지시 001');
    await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 1);
    assert.match(await page.locator('.thread-item .row-title').textContent(), /묶음지시 001/);

    await page.fill('#master-search', '');
    await page.locator('[data-filter="failed"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.thread-item').length === 1);
    assert.ok(threadQueries.some(s => s.includes('status=failed')), 'failed chip sends status=failed to /api/threads');
    assert.match(await page.locator('.thread-item .row-title').textContent(), /묶음지시 002/);
    await ctx.close();
  }
});

// 교차 검토 반영을 다시 보며 찾은 것: 처음 여는 중에 온 재조회 신호, 필터를 건 동안의 반복 재조회와 개수.
test('a window opened while the shared stream is ahead still opens the requested instruction; a filtered list reloads once for an unseen parent and keeps server counts; a late detail does not bring unread back', { timeout: 90000 }, async t => {
  const { app, browser, project, convKey } = await openRealMonitor(t);
  const context = await browser.newContext({ viewport: { width: 1424, height: 901 } });
  const base = `${app.url}/monitor.html?follow=off&project=${encodeURIComponent(project.id)}`;
  const first = await context.newPage();
  await first.goto(base);
  await first.waitForSelector('.session-reader[open][data-loaded-key="run:main-p0:r-inst"]');

  // 둘째 창이 state를 읽고 공유 연결에 들어가기 전에 이벤트 하나가 지나간다. 공유 연결이 둘째 창보다 앞선다.
  const second = await context.newPage();
  const errors = [];
  second.on('pageerror', error => errors.push(error.message));
  let held = false;
  await second.route('**/api/state', async route => {
    const response = await route.fetch();
    if (!held) {
      held = true;
      app.store.event('output', { workerId: 'main-p0', projectId: project.id, runId: 'r-inst', delta: '\n\n앞선이벤트표식' });
      await first.waitForFunction(() => document.querySelector('.session-reader')?.textContent.includes('앞선이벤트표식'));
    }
    await route.fulfill({ response });
  });
  await second.goto(`${base}&session=${encodeURIComponent('run:main-p0:r-unread')}`);
  await second.waitForSelector('.session-reader[open][data-loaded-key="run:main-p0:r-unread"]', { timeout: 10000 });
  assert.ok(await second.locator('.thread-item[data-thread-id]').count() >= 2, 'the list is there too');
  assert.deepEqual(errors, []);
  await second.close();

  // 실패 필터를 건 동안, 목록에 없는 진행 중 지시의 보조 작업 이벤트가 이어져도 목록은 한 번만 다시 읽는다.
  const listReads = [];
  first.on('request', request => { const url = new URL(request.url()); if (url.pathname === '/api/threads' && url.searchParams.get('limit') !== '1') listReads.push(url.search); });
  await first.click('[data-filter="failed"]');
  await first.waitForFunction(() => document.querySelector('[data-filter="failed"]').classList.contains('active'));
  await first.waitForTimeout(400);
  const before = listReads.length, now = () => new Date().toISOString();
  for (let i = 0; i < 5; i++) {
    app.store.event('session', { projectId: project.id, change: 'updated', session: { id: 'task:t-live', kind: 'task', parentId: 'run:main-p0:r-inst', workerId: 'w-live', runId: 'r-live', taskId: 't-live', projectId: project.id, purpose: '진행 중인 보조 작업', status: 'running', startedAt: now(), updatedAt: now(), tokens: i * 10 } });
    await first.waitForTimeout(350);
  }
  assert.ok(listReads.length - before <= 1, `list reads for one unseen parent while filtered: ${listReads.length - before}`);

  // 필터 밖에 있던 지시의 이벤트가 와도 개수는 서버가 센 값이다.
  const server = await (await fetch(`${app.url}/api/threads?limit=1&project=${encodeURIComponent(project.id)}`)).json();
  app.store.event('session', { projectId: project.id, change: 'updated', session: { id: 'run:main-p0:r-inst', kind: 'instruction', workerId: 'main-p0', runId: 'r-inst', projectId: project.id, conversationId: convKey, purpose: 'ADE 도메인 전반을 삭제·단순화·최적화 원칙으로 2열 개편', status: 'running', startedAt: new Date(Date.now() - 180000).toISOString(), updatedAt: now(), tokens: 99 } });
  await first.waitForTimeout(700);
  assert.equal(await first.textContent('#count-all'), String(server.counts.all));
  assert.equal(await first.textContent('#count-running'), String(server.counts.running));

  // 자동으로 연 지시의 상세를 기다리는 사이에 그 지시의 보조 작업 행을 눌러 읽음으로 했다면, 읽음 전에 떠난 상세가 늦게 와도 안 읽음이 되살아나지 않는다.
  const third = await context.newPage(), unreadId = 'run:main-p0:r-unread', unreadRow = third.locator(`.thread-item[data-thread-id="${unreadId}"]`);
  const oldTask = { id: 't-old', ownerId: 'main-p0', parentRunId: 'r-unread', conversationId: convKey, projectId: project.id, workerId: 'w-old', runId: 'r-old', kind: 'task', title: '예전 보조 작업', instruction: '예전 보조 작업 요청', output: '예전 결과', status: 'completed', provider: 'gpt', model: 'gpt-6-astra', createdAt: new Date(Date.now() - 230000).toISOString(), finishedAt: new Date(Date.now() - 200000).toISOString() };
  app.store.state.tasks.push(oldTask);
  app.store.save({ task: oldTask });
  app.store.db.putRun({ id: 'task:t-old', kind: 'task', projectId: project.id, workerId: 'w-old', runId: 'r-old', taskId: 't-old', parentId: unreadId, purpose: oldTask.title, status: 'completed', provider: 'gpt', model: 'gpt-6-astra', lastResponse: oldTask.output, startedAt: oldTask.createdAt, endedAt: oldTask.finishedAt });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await third.route(url => url.pathname === '/api/threads/' + encodeURIComponent(unreadId), async route => { const response = await route.fetch(); await gate; await route.fulfill({ response }); });
  await third.goto(`${base}&session=${encodeURIComponent(unreadId)}`);
  await third.waitForSelector(`.thread-item[data-thread-id="${unreadId}"].unread`);
  await Promise.all([
    third.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/read')),
    unreadRow.locator('.sub-row[data-participant-id="task:t-old"]').click(),
  ]);
  release();
  await third.waitForSelector(`.session-reader[open][data-loaded-key="${unreadId}"]`);
  assert.equal(await unreadRow.evaluate(el => el.classList.contains('unread')), false);
});

// 파일을 보는 동안에는 다시 맞출 때 지시를 다시 읽지 않는다(미리보기를 지킨다). 그동안 놓친 이벤트는 파일 보기를 닫을 때 지시를 다시 읽어 채운다.
test('a reconnect while a file is open keeps the preview, and closing the file reloads the instruction with what was missed', { timeout: 60000 }, async t => {
  const { app, browser, project } = await openRealMonitor(t);
  const page = await browser.newPage({ viewport: { width: 1424, height: 901 } });
  await page.goto(`${app.url}/monitor.html?follow=off&project=${encodeURIComponent(project.id)}`);
  await page.waitForSelector('.session-reader[open][data-loaded-key="run:main-p0:r-inst"]');
  await page.locator('#mode-files').click();
  await page.locator('.file-row', { hasText: 'doc-a.md' }).click();
  await page.waitForFunction(() => document.querySelector('#preview')?.textContent.includes('첫 번째 판본'));

  // 연결을 끊고, 서버가 다시 이어질 때 보내 주는 한도(2,500개)보다 많은 응답 조각을 흘린다. 앞의 조각은 다시 오지 않는다.
  app.server.closeAllConnections();
  for (let i = 0; i < 2600; i++) app.store.event('output', { workerId: 'main-p0', projectId: project.id, runId: 'r-inst', delta: ` 조각${i};` });
  await page.waitForFunction(() => document.querySelector('#connection-text')?.textContent === '재연결 중');
  await page.waitForFunction(() => document.querySelector('#connection-text')?.textContent === '실시간 연결됨', null, { timeout: 20000 });
  await page.waitForTimeout(600);
  assert.equal(await page.locator('#reader-title').textContent(), 'doc-a.md');

  await page.locator('#mode-threads').click();
  await page.waitForFunction(() => {
    const text = document.querySelector('#reader-body')?.textContent || '';
    return text.includes('조각0;') && text.includes('조각2599;');
  }, null, { timeout: 10000 });
});
