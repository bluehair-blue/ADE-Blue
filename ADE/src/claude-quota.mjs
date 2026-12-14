// Claude Code CLI 구독의 주간 잔여 한도(claude-quota.json)와 20% 미만 자동 인계 판정.
// Claude CLI의 stream-json이 내는 rate_limit_event(unifiedWindows.seven_day 및 모델별 seven_day_* 창)를 읽어 기록한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withSyncFileLock } from './file-lock.mjs';

export const CLAUDE_RETRY_MS = 300_000;
export const CLAUDE_RECHECK_MS = 3_600_000;
export const DEFAULT_CLAUDE_RESERVE_RATIO = 0.2;

const quotaFile = runtimeDir => path.join(runtimeDir, 'claude-quota.json');

function readQuota(runtimeDir) {
  try {
    const value = JSON.parse(fs.readFileSync(quotaFile(runtimeDir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeQuota(runtimeDir, quota) {
  fs.mkdirSync(runtimeDir, { recursive: true });
  const file = quotaFile(runtimeDir);
  const draft = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(quota, null, 1));
  try { fs.renameSync(draft, file); } catch (error) { fs.rmSync(draft, { force: true }); throw error; }
}

const clamp01 = n => Math.max(0, Math.min(1, n));
const toMs = sec => (typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? (sec > 1e12 ? sec : sec * 1000) : null);
const WEEKLY_KEY = /^seven_day(?:$|_)/;
const MODEL_FAMILIES = ['fable', 'sonnet', 'opus', 'haiku'];

function modelFamilyOf(model) {
  const text = String(model ?? '').toLowerCase();
  if (!text) return null;
  return MODEL_FAMILIES.find(family => text.includes(family)) ?? null;
}

function windowAppliesToModel(key, win, model) {
  if (!model || key === 'seven_day') return true;
  const scoped = /@([a-z0-9-]+)$/i.exec(key);
  if (scoped) {
    const reqFam = modelFamilyOf(model);
    return reqFam ? reqFam === scoped[1].toLowerCase() : String(model).toLowerCase() === scoped[1].toLowerCase();
  }
  const named = /^seven_day_(fable|sonnet|opus|haiku)(?:$|_)/i.exec(key);
  if (named) return modelFamilyOf(model) === named[1].toLowerCase();
  if (win?.model) {
    const winFam = modelFamilyOf(win.model);
    const reqFam = modelFamilyOf(model);
    return winFam && reqFam ? winFam === reqFam : String(win.model).toLowerCase() === String(model).toLowerCase();
  }
  return true;
}

function storageKeyForWeekly(key, model) {
  if (key === 'seven_day' || !model || /^seven_day_(fable|sonnet|opus|haiku)(?:$|_)/i.test(key)) return key;
  const family = modelFamilyOf(model);
  return family ? `${key}@${family}` : key;
}

function parseWindow(win) {
  if (!win || typeof win !== 'object' || typeof win.utilization !== 'number' || !Number.isFinite(win.utilization)) return null;
  const utilization = Math.max(0, win.utilization);
  return { utilization, remaining: clamp01(1 - utilization), resetAt: toMs(win.resetsAt ?? win.resetAt) };
}

function isBetterTightest(candidate, current) {
  if (!current) return true;
  if (candidate.window.remaining !== current.window.remaining) {
    return candidate.window.remaining < current.window.remaining;
  }
  return (candidate.window.resetAt ?? 0) > (current.window.resetAt ?? 0);
}

function isWeeklyWindowActive(win, { now, fallbackObservedAt }) {
  if (!win || typeof win.remaining !== 'number' || !Number.isFinite(win.remaining)) return false;
  if (typeof win.resetAt === 'number' && Number.isFinite(win.resetAt) && win.resetAt > 0) {
    return win.resetAt > now;
  }
  // resetAt이 없는 창은 영구 차단이 되지 않도록 관측 시각 기준 1시간 TTL을 둔다.
  const observedAt = typeof win.observedAt === 'number' && Number.isFinite(win.observedAt) ? win.observedAt : fallbackObservedAt;
  return typeof observedAt === 'number' && observedAt > 0 && now - observedAt < CLAUDE_RECHECK_MS;
}

function isFiveHourActive(win, { now, fallbackObservedAt }) {
  if (!win || typeof win.remaining !== 'number' || !Number.isFinite(win.remaining)) return false;
  if (typeof win.resetAt === 'number' && Number.isFinite(win.resetAt) && win.resetAt > 0) {
    return win.resetAt > now;
  }
  const observedAt = typeof win.observedAt === 'number' && Number.isFinite(win.observedAt) ? win.observedAt : fallbackObservedAt;
  return typeof observedAt === 'number' && observedAt > 0 && now - observedAt < CLAUDE_RECHECK_MS;
}

function legacyExhaustedFamily(quota, { now, weeklyWindows = quota.weeklyWindows, fiveHour = quota.fiveHour } = {}) {
  if (quota.exhaustedScope === 'global' || !(quota.exhaustedUntil > now)) return null;
  if (!quota.limitingWeeklyKey || quota.limitingWeeklyKey === 'seven_day') return null;
  const legacyFam = /@([a-z0-9-]+)$/i.exec(quota.limitingWeeklyKey)?.[1]?.toLowerCase()
    ?? /^seven_day_(fable|sonnet|opus|haiku)(?:$|_)/i.exec(quota.limitingWeeklyKey)?.[1]?.toLowerCase()
    ?? modelFamilyOf(weeklyWindows?.[quota.limitingWeeklyKey]?.model);
  if (!legacyFam) return null;
  const sevenDay = weeklyWindows?.seven_day;
  const sevenDayHealthy = isWeeklyWindowActive(sevenDay, { now, fallbackObservedAt: quota.checkedAt ?? 0 }) && sevenDay.remaining > 0;
  const fiveHourHealthy = !isFiveHourActive(fiveHour, { now, fallbackObservedAt: quota.checkedAt ?? 0 }) || fiveHour.remaining > 0;
  return sevenDayHealthy && fiveHourHealthy ? legacyFam : null;
}

function selectEffectiveWeekly(quota, { now = Date.now(), model } = {}) {
  const candidates = {};
  if (quota.weeklyWindows && typeof quota.weeklyWindows === 'object' && !Array.isArray(quota.weeklyWindows)) {
    for (const [key, win] of Object.entries(quota.weeklyWindows)) {
      if (WEEKLY_KEY.test(key) && win && typeof win.remaining === 'number') candidates[key] = win;
    }
  }
  // 구형식(weekly만 있고 observedAt이 없는 파일)이나 재시작 전 옛 워커가 덮어쓴 weekly와만 호환한다.
  // 새 형식이 기록한 파생 weekly(observedAt 포함)는 모델별 창일 수 있으므로 seven_day로 승격하지 않는다.
  if (quota.weekly && typeof quota.weekly.remaining === 'number' && !('observedAt' in quota.weekly)) {
    const existingSevenDay = candidates.seven_day;
    const legacyObservedAt = quota.checkedAt ?? 0;
    if (!existingSevenDay || legacyObservedAt > (existingSevenDay.observedAt ?? 0)) {
      candidates.seven_day = { ...quota.weekly, observedAt: legacyObservedAt };
    }
  }
  let best = null;
  for (const [key, window] of Object.entries(candidates)) {
    if (!windowAppliesToModel(key, window, model)) continue;
    if (!isWeeklyWindowActive(window, { now, fallbackObservedAt: quota.checkedAt ?? 0 })) continue;
    const entry = { key, window };
    if (isBetterTightest(entry, best)) best = entry;
  }
  return best;
}

/** Claude CLI rate_limit_event의 rate_limit_info에서 주간(seven_day 및 seven_day_*)·5시간(five_hour) 정보를 꺼낸다. */
export function extractClaudeRateLimit(info) {
  if (!info || typeof info !== 'object') return null;
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : null;
  const weeklyWindows = {};
  if (unified) {
    for (const [key, raw] of Object.entries(unified)) {
      if (!WEEKLY_KEY.test(key)) continue;
      const parsed = parseWindow(raw);
      if (parsed) weeklyWindows[key] = parsed;
    }
  }
  if (typeof info.rateLimitType === 'string' && WEEKLY_KEY.test(info.rateLimitType) && !weeklyWindows[info.rateLimitType]) {
    const topWeekly = parseWindow(info);
    if (topWeekly) weeklyWindows[info.rateLimitType] = topWeekly;
  }
  let fiveHour = parseWindow(unified?.five_hour);
  if (!fiveHour && info.rateLimitType === 'five_hour') fiveHour = parseWindow(info);

  let tightest = null;
  for (const [key, window] of Object.entries(weeklyWindows)) {
    if (isBetterTightest({ key, window }, tightest)) tightest = { key, window };
  }
  const weekly = tightest?.window ?? null;
  const status = typeof info.status === 'string' ? info.status : null;
  const resetsAt = toMs(info.resetsAt);
  if (!weekly && !fiveHour && !status) return null;
  return { status, rejected: status === 'rejected', resetsAt, rateLimitType: info.rateLimitType ?? null, weekly, weeklyWindows, fiveHour };
}

/** rate_limit_event를 claude-quota.json에 반영한다. 선제 20% 가드는 주간 한도(seven_day 및 모델별 seven_day_*)만 본다. */
export function recordClaudeRateLimit(runtimeDir, info, { now = Date.now(), reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO, model } = {}) {
  const parsed = extractClaudeRateLimit(info);
  if (!parsed) return null;
  return withSyncFileLock(quotaFile(runtimeDir), () => {
    const quota = readQuota(runtimeDir);
    const weeklyWindows = {};
    if (quota.weeklyWindows && typeof quota.weeklyWindows === 'object' && !Array.isArray(quota.weeklyWindows)) {
      for (const [key, win] of Object.entries(quota.weeklyWindows)) {
        if (WEEKLY_KEY.test(key) && isWeeklyWindowActive(win, { now, fallbackObservedAt: quota.checkedAt ?? 0 })) {
          weeklyWindows[key] = win;
        }
      }
    } else if (quota.weekly && typeof quota.weekly.remaining === 'number' && isWeeklyWindowActive(quota.weekly, { now, fallbackObservedAt: quota.checkedAt ?? 0 })) {
      weeklyWindows.seven_day = { ...quota.weekly, observedAt: quota.checkedAt ?? now };
    }
    for (const [key, win] of Object.entries(parsed.weeklyWindows ?? {})) {
      const storedKey = storageKeyForWeekly(key, model);
      weeklyWindows[storedKey] = {
        ...win,
        observedAt: now,
        ...(key !== 'seven_day' && model ? { model } : {}),
      };
    }

    const effective = selectEffectiveWeekly({ weeklyWindows, checkedAt: now }, { now, model });
    const weekly = effective?.window ?? weeklyWindows.seven_day ?? quota.weekly ?? null;
    const fiveHour = parsed.fiveHour
      ? { ...parsed.fiveHour, observedAt: now }
      : (isFiveHourActive(quota.fiveHour, { now, fallbackObservedAt: quota.checkedAt ?? 0 }) ? quota.fiveHour : null);
    const belowReserve = !!(effective && reserveRatio > 0 && effective.window.remaining < reserveRatio);
    const reserveRecheckAt = belowReserve
      ? (effective.window.resetAt && effective.window.resetAt > now ? effective.window.resetAt : now + CLAUDE_RECHECK_MS)
      : null;
    const family = modelFamilyOf(model);
    const exhaustedByFamily = {};
    if (quota.exhaustedByFamily && typeof quota.exhaustedByFamily === 'object' && !Array.isArray(quota.exhaustedByFamily)) {
      for (const [fam, entry] of Object.entries(quota.exhaustedByFamily)) {
        if (entry && typeof entry.until === 'number' && entry.until > now) exhaustedByFamily[fam] = entry;
      }
    }
    let exhaustedUntil = quota.exhaustedUntil > now ? quota.exhaustedUntil : null;
    let exhaustedScope = exhaustedUntil ? quota.exhaustedScope : null;
    let migratedLegacy = false;
    // 이전 버전(exhaustedScope 미기록)이 모델별 창(예: @fable)의 거절을 전역 exhaustedUntil에 적어 둔 경우 해당 모델군으로 이관한다.
    const legacyFam = legacyExhaustedFamily(quota, { now, weeklyWindows, fiveHour });
    if (legacyFam) {
      exhaustedByFamily[legacyFam] = {
        ...(exhaustedByFamily[legacyFam] ?? {}),
        until: Math.max(exhaustedByFamily[legacyFam]?.until ?? 0, exhaustedUntil),
        observedAt: quota.checkedAt ?? now,
      };
      exhaustedUntil = null;
      exhaustedScope = null;
      migratedLegacy = true;
    }
    let modelExhaustedUntil = null;
    if (parsed.rejected) {
      const candidate = parsed.resetsAt && parsed.resetsAt > now ? parsed.resetsAt : now + CLAUDE_RETRY_MS;
      // 전역 소진 증거가 없으면 호출 모델군에만 기록해 다른 모델군(Opus 등)을 헛되이 막지 않는다(전역 소진이면 다른 군이 1회 탐지 후 막힘).
      const isGlobalLimit = !family
        || parsed.rateLimitType === 'five_hour'
        || parsed.rateLimitType === 'seven_day'
        || (fiveHour && fiveHour.remaining === 0)
        || (weeklyWindows.seven_day && weeklyWindows.seven_day.remaining === 0);
      if (isGlobalLimit) {
        exhaustedUntil = Math.max(exhaustedUntil ?? 0, candidate);
        exhaustedScope = 'global';
      } else {
        const nextUntil = Math.max(exhaustedByFamily[family]?.until ?? 0, candidate);
        exhaustedByFamily[family] = { ...(exhaustedByFamily[family] ?? {}), until: nextUntil, observedAt: now, ...(model ? { model } : {}) };
        modelExhaustedUntil = nextUntil;
      }
    }
    const next = {
      ...quota,
      ...(weekly ? { weekly } : {}),
      ...(Object.keys(weeklyWindows).length ? { weeklyWindows } : {}),
      ...(effective ? { limitingWeeklyKey: effective.key } : {}),
      ...(fiveHour ? { fiveHour } : {}),
      checkedAt: now,
      reserveRatio,
      belowReserve,
      ...(reserveRecheckAt ? { reserveRecheckAt } : {}),
      ...(exhaustedUntil ? { exhaustedUntil } : {}),
      ...(exhaustedUntil && exhaustedScope ? { exhaustedScope } : {}),
      ...(Object.keys(exhaustedByFamily).length ? { exhaustedByFamily } : {}),
    };
    if (!Object.keys(weeklyWindows).length) delete next.weeklyWindows;
    if (!effective) delete next.limitingWeeklyKey;
    if (!fiveHour) delete next.fiveHour;
    if (!reserveRecheckAt) delete next.reserveRecheckAt;
    if (!exhaustedUntil) {
      delete next.exhaustedUntil;
      delete next.exhaustedScope;
      if (migratedLegacy) {
        delete next.strikes;
        delete next.exhaustedAt;
        delete next.exhaustedMessage;
      }
    }
    if (!Object.keys(exhaustedByFamily).length) delete next.exhaustedByFamily;
    writeQuota(runtimeDir, next);
    return modelExhaustedUntil ? { ...next, modelExhaustedUntil } : next;
  });
}

export function rememberClaudeExhausted(runtimeDir, { now = Date.now(), resetAt, message, model } = {}) {
  return withSyncFileLock(quotaFile(runtimeDir), () => {
    const quota = readQuota(runtimeDir);
    const family = modelFamilyOf(model);
    const sevenDayActive = isWeeklyWindowActive(quota.weeklyWindows?.seven_day, { now, fallbackObservedAt: quota.checkedAt ?? 0 });
    const fiveHourActive = isFiveHourActive(quota.fiveHour, { now, fallbackObservedAt: quota.checkedAt ?? 0 });
    const globalDepleted = (sevenDayActive && quota.weeklyWindows?.seven_day?.remaining === 0) || (fiveHourActive && quota.fiveHour?.remaining === 0);
    // 전역 소진 증거가 없으면 호출 모델군에만 기록해 다른 모델군을 헛되이 막지 않는다.
    if (family && !globalDepleted) {
      const existing = {};
      if (quota.exhaustedByFamily && typeof quota.exhaustedByFamily === 'object' && !Array.isArray(quota.exhaustedByFamily)) {
        for (const [fam, entry] of Object.entries(quota.exhaustedByFamily)) {
          if (fam === family || (entry && typeof entry.until === 'number' && entry.until > now)) existing[fam] = entry;
        }
      }
      const prev = existing[family] ?? {};
      const strikes = (prev.strikes ?? 0) + 1;
      const fallback = now + (strikes > 1 ? CLAUDE_RECHECK_MS : CLAUDE_RETRY_MS);
      const until = resetAt && resetAt > now ? resetAt : fallback;
      existing[family] = {
        until,
        strikes,
        at: new Date(now).toISOString(),
        ...(model ? { model } : {}),
        ...(message ? { message: String(message).slice(0, 500) } : {}),
      };
      const next = { ...quota, exhaustedByFamily: existing };
      writeQuota(runtimeDir, next);
      return until;
    }
    const strikes = (quota.strikes ?? 0) + 1;
    const fallback = now + (strikes > 1 ? CLAUDE_RECHECK_MS : CLAUDE_RETRY_MS);
    const exhaustedUntil = resetAt && resetAt > now ? resetAt : fallback;
    const next = { ...quota, strikes, exhaustedUntil, exhaustedScope: 'global', exhaustedAt: new Date(now).toISOString(), ...(message ? { exhaustedMessage: String(message).slice(0, 500) } : {}) };
    writeQuota(runtimeDir, next);
    return exhaustedUntil;
  });
}

export function forgetClaudeExhausted(runtimeDir, { model } = {}) {
  withSyncFileLock(quotaFile(runtimeDir), () => {
    const quota = readQuota(runtimeDir);
    const family = modelFamilyOf(model);
    let changed = false;
    if (family && quota.exhaustedByFamily && family in quota.exhaustedByFamily) {
      delete quota.exhaustedByFamily[family];
      if (!Object.keys(quota.exhaustedByFamily).length) delete quota.exhaustedByFamily;
      changed = true;
    }
    if ('strikes' in quota || 'exhaustedUntil' in quota || 'exhaustedScope' in quota || 'exhaustedAt' in quota || 'exhaustedMessage' in quota) {
      delete quota.strikes;
      delete quota.exhaustedUntil;
      delete quota.exhaustedScope;
      delete quota.exhaustedAt;
      delete quota.exhaustedMessage;
      changed = true;
    }
    if (changed) writeQuota(runtimeDir, quota);
  });
}

/** 현재 Claude Code CLI를 건너뛰어야 하는지 판정한다. 주간 잔여 < reserveRatio면 reserve_low, 실제 소진이면 exhausted. */
export function claudeQuotaBlock(runtimeDir, { now = Date.now(), reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO, model } = {}) {
  const quota = readQuota(runtimeDir);
  const effective = selectEffectiveWeekly(quota, { now, model });
  if (effective && reserveRatio > 0 && effective.window.remaining < reserveRatio) {
    const observedAt = effective.window.observedAt ?? quota.checkedAt ?? now;
    const recheckAt = effective.window.resetAt && effective.window.resetAt > now
      ? effective.window.resetAt
      : observedAt + CLAUDE_RECHECK_MS;
    if (recheckAt > now) {
      return {
        status: 'reserve_low',
        remaining: effective.window.remaining,
        fiveHourRemaining: quota.fiveHour?.remaining ?? null,
        recheckAt,
        ...(effective.key !== 'seven_day' ? { windowKey: effective.key } : {}),
      };
    }
  }
  const family = modelFamilyOf(model);
  const familyBlock = family ? quota.exhaustedByFamily?.[family] : null;
  if (familyBlock && familyBlock.until > now) {
    return {
      status: 'exhausted',
      remaining: effective?.window.remaining ?? null,
      recheckAt: familyBlock.until,
      windowKey: `exhausted@${family}`,
    };
  }
  if (quota.exhaustedUntil > now) {
    const legacyFam = legacyExhaustedFamily(quota, { now });
    if (!legacyFam || !family || legacyFam === family) {
      return { status: 'exhausted', remaining: effective?.window.remaining ?? quota.weekly?.remaining ?? null, recheckAt: quota.exhaustedUntil };
    }
  }
  return null;
}

export function readClaudeQuotaSummary(runtimeDir, { now = Date.now(), reserveRatio = DEFAULT_CLAUDE_RESERVE_RATIO, model } = {}) {
  const quota = readQuota(runtimeDir);
  const effective = selectEffectiveWeekly(quota, { now, model });
  const block = claudeQuotaBlock(runtimeDir, { now, reserveRatio, model });
  return {
    known: typeof effective?.window.remaining === 'number',
    weeklyRemaining: effective?.window.remaining ?? null,
    limitingWeeklyKey: effective?.key ?? null,
    fiveHourRemaining: quota.fiveHour?.remaining ?? null,
    checkedAt: quota.checkedAt ?? 0,
    blocked: !!block,
    block,
  };
}

const RATE_LIMIT_ERROR = /rate.?limit|hit your limit|usage limit|quota|overloaded|429|529|credit balance|out of credits/i;
// 만료된 로그인은 "Failed to authenticate: this login reached its time limit ... Run `claude auth login`" 꼴이다(2026-12-07 위임 워커 로그).
const AUTH_ERROR = /not logged in|login required|authentication|failed to authenticate|invalid api key|unauthorized|claude auth login|please run.*login/i;

export function classifyClaudeError(error) {
  const message = String(error?.message || error || '');
  if (error?.code === 'ENOENT' || /ENOENT/i.test(message)) return 'missing';
  if (AUTH_ERROR.test(message)) return 'logged_out';
  if (RATE_LIMIT_ERROR.test(message)) return 'exhausted';
  return 'failed';
}

const recheckText = recheckAt => {
  const d = new Date(recheckAt);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const REASON = {
  reserve_low: 'Claude CLI 주간 예비 한도 미만',
  exhausted: 'Claude CLI 한도 소진',
  logged_out: 'Claude CLI 로그인 없음',
  missing: 'Claude CLI 실행 파일 없음',
  timeout: 'Claude CLI 응답 지연',
  empty: 'Claude CLI 빈 응답',
  failed: 'Claude CLI 오류',
};

export const claudeFailureHead = result => result.status === 'reserve_low' && typeof result.remaining === 'number'
  ? `Claude CLI 주간 잔여 ${Math.round(result.remaining * 100)}%`
  : (REASON[result.status] ?? 'Claude CLI 오류');

export function claudeFallbackLabel(result) {
  return `${claudeFailureHead(result)} · 기존 연결 사용${result.recheckAt ? ` · ${recheckText(result.recheckAt)}에 다시 확인` : ''}`;
}

const BLOCKED_FALLBACK_THINKING = new Set(['xhigh', 'max']);

/**
 * Claude CLI 구독이 막혔을 때 유료 Anthropic API로 자동 폴백하면 안 되는 모델·추론 수준 조합인지 판정한다.
 * 고단가인 Fable 계열의 xhigh·max는 CLI 소진·실패 시 API로 넘기지 않고 차단한다.
 */
export function claudeApiFallbackBlocked({ provider, model, thinking } = {}) {
  if (String(provider ?? '').trim().toLowerCase() !== 'anthropic') return false;
  const rawModel = String(model ?? '').trim().toLowerCase();
  const baseModel = rawModel.includes('/') ? rawModel.slice(rawModel.lastIndexOf('/') + 1) : rawModel;
  const normalizedModel = baseModel.replaceAll('.', '-');
  if (!/^claude-fable(?:$|-)/.test(normalizedModel)) return false;
  return BLOCKED_FALLBACK_THINKING.has(String(thinking ?? '').trim().toLowerCase());
}

export function claudeFallbackBlockedLabel(result) {
  return `${claudeFailureHead(result)} · 유료 API 폴백 차단${result.recheckAt ? ` · ${recheckText(result.recheckAt)}에 다시 확인` : ''}`;
}

export function claudeFallbackBlockedError(result, { model, thinking, toolSteps = 0, changedFiles = false } = {}) {
  const target = [model, thinking].filter(Boolean).join(' ');
  const detail = result?.message ? ` (${String(result.message).replace(/\s+/g, ' ').trim().slice(0, 200)})` : '';
  const progress = toolSteps > 0 ? ` 중단 전 도구 ${toolSteps}회 실행${changedFiles ? '(파일 수정 포함)' : ''} — 다른 모델로 재위임하기 전에 현재 파일 상태를 확인하세요.` : '';
  return `${claudeFallbackBlockedLabel(result)}${target ? ` [${target}]` : ''}${detail} — 유료 Anthropic API 자동 폴백이 차단되었습니다.${progress} claude-opus-5-5(xhigh) 등 하위 모델로 낮추거나 Gemini(Neon/Carbon)로 위임하거나 한도 리셋·재로그인 후 다시 시도하세요.`;
}
