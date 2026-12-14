// 짧은 동기 읽기-수정-쓰기(RMW)용 프로세스 간 파일 잠금.
// 쿼터 기록(agy-quota.json, claude-quota.json)처럼 여러 워커가 동시에 갱신하는 파일의 덮어쓰기를 줄인다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETRY_CODES = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback spin */ }
  }
}

// 방치 잠금 회수는 밀리초 단위 보유·5초 stale 기준의 best-effort이며, 두 대기자가 동시에 회수할 때의 희소한 경합은
// 최종 토큰 비교 해제로 피해 범위를 '잠금 없음' 수준으로 한정한다.
function tryClearStaleLock(lockPath, staleMs, now) {
  const first = fs.statSync(lockPath, { throwIfNoEntry: false });
  if (!first || now() - first.mtimeMs <= staleMs) return false;
  const second = fs.statSync(lockPath, { throwIfNoEntry: false });
  if (!second || second.mtimeMs !== first.mtimeMs || second.ino !== first.ino || now() - second.mtimeMs <= staleMs) {
    return false;
  }
  try {
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * targetFile에 대한 `.lock` 파일을 배타적으로 잡고 fn을 동기 실행한다.
 * Windows의 삭제 대기 EPERM을 재시도하고, staleMs가 지난 방치 잠금은 회수한다.
 * 제한 시간(timeoutMs) 안에 잠금을 얻지 못해도 보조 기록이 실행을 깨지 않도록 잠금 없이 fn을 실행한다.
 */
export function withSyncFileLock(targetFile, fn, { timeoutMs = 1500, staleMs = 5000, now = Date.now } = {}) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const lockPath = `${targetFile}.lock`;
  const token = `${process.pid}:${now()}:${crypto.randomBytes(6).toString('hex')}\n`;
  // 테스트에서 고정된 now 시계를 넘겨도 대기가 무한 루프에 빠지지 않도록 마감 시간은 실제 시계로 잰다.
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try { fs.writeFileSync(fd, token); } finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (error) {
      if (!RETRY_CODES.has(error?.code) || Date.now() >= deadline) break;
      if (tryClearStaleLock(lockPath, staleMs, now)) continue;
      const waitMs = Math.min(10 * (2 ** Math.min(attempt, 3)), 80, Math.max(1, deadline - Date.now()));
      sleepSync(waitMs);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        if (fs.readFileSync(lockPath, 'utf8') === token) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch { /* 이미 정리됐거나 다른 프로세스가 인수함 */ }
    }
  }
}
