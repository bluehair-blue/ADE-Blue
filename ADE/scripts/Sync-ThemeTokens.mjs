// Projects ADE-Blue/theme.json v2 into delimited generated token blocks inside ADE/public/design.css.
// Deterministic & idempotent: repeated runs produce byte-identical output and skip disk writes when unchanged.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ADE_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_THEME_PATH = path.resolve(ADE_ROOT, '..', 'theme.json');
export const DEFAULT_DESIGN_CSS_PATH = path.join(ADE_ROOT, 'public', 'design.css');

export const MARKERS = {
  dark: {
    start: '  /* BEGIN GENERATED: theme.json v2 dark (npm run theme:sync) */',
    end: '  /* END GENERATED: theme.json v2 dark */',
  },
  light: {
    start: '  /* BEGIN GENERATED: theme.json v2 light (npm run theme:sync) */',
    end: '  /* END GENERATED: theme.json v2 light */',
  },
};

export function parseOklchWithGamut(value) {
  const match = String(value ?? '').trim().match(
    /^oklch\(([\d.]+)(%)?\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%)?)?\)$/,
  );
  if (!match) throw new Error(`Invalid oklch() literal: ${value}`);
  const L = Number(match[1]) / (match[2] ? 100 : 1);
  const C = Number(match[3]);
  const Hdeg = Number(match[4]);
  const H = (Hdeg * Math.PI) / 180;
  const alpha = match[5] !== undefined ? Number(match[5]) / (match[6] ? 100 : 1) : 1;
  if (!Number.isFinite(L + C + H + alpha) || L < 0 || L > 1 || C < 0 || alpha < 0 || alpha > 1) {
    throw new Error(`Out-of-range oklch() components: ${value}`);
  }
  const linearRgb = chroma => {
    const a = chroma * Math.cos(H);
    const b = chroma * Math.sin(H);
    const x = (L + 0.3963377773761749 * a + 0.2158037573099136 * b) ** 3;
    const y = (L - 0.1055613458156586 * a - 0.0638541728258133 * b) ** 3;
    const z = (L - 0.0894841775298119 * a - 1.2914855480194092 * b) ** 3;
    return [
      4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
      -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
      -0.0041960863 * x - 0.7034186147 * y + 1.7076147010 * z,
    ];
  };
  const inGamut = rgb => rgb.every(v => v >= -1e-6 && v <= 1 + 1e-6);
  let rgb = linearRgb(C);
  let mappedC = C;
  if (!inGamut(rgb)) {
    let lo = 0;
    let hi = C;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (inGamut(linearRgb(mid))) lo = mid;
      else hi = mid;
    }
    mappedC = lo;
    rgb = linearRgb(lo);
  }
  const encode = ch => {
    const clamped = Math.max(0, Math.min(1, ch));
    const srgb = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * (clamped ** (1 / 2.4)) - 0.055;
    return Math.round(srgb * 255);
  };
  const srgb = rgb.map(encode);
  return { L, C, Hdeg, alpha, mappedC, deltaC: C - mappedC, srgb };
}

export function wcagContrast(rgbA, rgbB) {
  const relLum = rgb => {
    const lin = rgb.map(v => {
      const u = v / 255;
      return u <= 0.03928 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const a = relLum(rgbA);
  const b = relLum(rgbB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// APCA-W3 (SAPC 0.0.98G-4g): matches src/Oklch.cs ApcaContrast.
export function apcaContrast(textRgb, bgRgb) {
  const lumY = rgb =>
    0.2126729 * ((rgb[0] / 255) ** 2.4) +
    0.7151522 * ((rgb[1] / 255) ** 2.4) +
    0.0721750 * ((rgb[2] / 255) ** 2.4);
  let yt = lumY(textRgb);
  let yb = lumY(bgRgb);
  if (yt < 0.022) yt += (0.022 - yt) ** 1.414;
  if (yb < 0.022) yb += (0.022 - yb) ** 1.414;
  if (Math.abs(yb - yt) < 0.0005) return 0;
  if (yb > yt) {
    const sapc = ((yb ** 0.56) - (yt ** 0.57)) * 1.14;
    return sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
  }
  const rev = ((yb ** 0.65) - (yt ** 0.62)) * 1.14;
  return rev > -0.1 ? 0 : (rev + 0.027) * 100;
}

function toCssVarName(primitiveKey) {
  return '--p-' + primitiveKey
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .toLowerCase();
}

function resolveRef(theme, modeName, expr, depth = 0) {
  if (depth > 8) throw new Error(`theme.json (${modeName}): circular token reference ${expr}`);
  const trimmed = String(expr ?? '').trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const refKey = trimmed.slice(1, -1).trim();
    const dot = refKey.indexOf('.');
    if (dot < 0) throw new Error(`theme.json (${modeName}): invalid reference ${expr}`);
    const scope = refKey.slice(0, dot);
    const key = refKey.slice(dot + 1);
    if (scope === 'primitives') {
      const value = theme.primitives?.[key];
      if (typeof value !== 'string') throw new Error(`theme.json (${modeName}): unknown primitive ${expr}`);
      return { value: resolveRef(theme, modeName, value, depth + 1).value, primitiveKey: key };
    }
    const modeObj = theme.modes?.[modeName];
    const table = modeObj?.[scope];
    if (!table || typeof table[key] !== 'string') {
      throw new Error(`theme.json (${modeName}): unknown token reference ${expr}`);
    }
    return resolveRef(theme, modeName, table[key], depth + 1);
  }
  return { value: trimmed, primitiveKey: null };
}

function modeMappingSpec(modeName) {
  return [
    ['--code-bg', ['web', 'codeBg']],
    ['--panel', ['web', 'panel']],
    ['--bg', ['web', 'bg']],
    ['--surface', ['web', 'surface']],
    ['--selected', ['web', 'selected']],
    ['--float-bg', ['web', 'floatBg']],
    ['--line', ['web', 'line']],
    ['--control-line', ['web', 'controlLine']],
    ['--tree-line', ['web', 'treeLine']],
    ...(modeName === 'dark' ? [['--specular', ['component', 'card.specularSession']]] : []),
    ['--text', ['semantic', 'text.primary']],
    ['--muted', ['semantic', 'text.secondary']],
    ['--subtle', ['semantic', 'text.muted']],
    ['--accent-vivid', ['semantic', 'accent.fill']],
    ['--accent-hover', ['web', 'accentHover']],
    ['--accent-ink', ['semantic', 'accent.onFill']],
    ['--run', ['semantic', 'accent.ink']],
    ['--warn', ['semantic', 'status.attention']],
    ['--copy-pending', modeName === 'light' ? ['component', 'card.manual.accent'] : ['semantic', 'status.attention']],
    ['--scroll-thumb', ['component', 'scrollbar.thumbAmbient']],
    ['--scroll-thumb-hover', ['component', 'scrollbar.thumb']],
  ];
}

export function renderThemeBlock(theme, modeName) {
  if (theme?.schemaVersion !== 2 || !theme.primitives || !theme.modes?.[modeName]) {
    throw new Error(`Expected theme.json schemaVersion 2 with modes.${modeName}`);
  }
  const modeObj = theme.modes[modeName];
  const spec = modeMappingSpec(modeName);
  const usedPrimitives = new Map();
  const semanticLines = [];

  for (const [cssVar, [scope, key]] of spec) {
    const raw = modeObj?.[scope]?.[key];
    if (typeof raw !== 'string') {
      throw new Error(`theme.json (${modeName}): missing ${scope}.${key} for ${cssVar}`);
    }
    const resolved = resolveRef(theme, modeName, raw);
    const parsed = parseOklchWithGamut(resolved.value);
    if (parsed.deltaC > 0.002) {
      throw new Error(
        `theme.json (${modeName}.${scope}.${key}): sRGB gamut clip dC=${parsed.deltaC.toFixed(4)} > 0.002 (${resolved.value})`,
      );
    }
    if (resolved.primitiveKey) {
      const pVar = toCssVarName(resolved.primitiveKey);
      if (usedPrimitives.has(pVar) && usedPrimitives.get(pVar) !== resolved.value) {
        throw new Error(`theme.json (${modeName}): CSS variable collision for ${pVar}`);
      }
      if (!usedPrimitives.has(pVar)) usedPrimitives.set(pVar, resolved.value);
      semanticLines.push(`  ${cssVar}: var(${pVar});`);
    } else {
      semanticLines.push(`  ${cssVar}: ${resolved.value};`);
    }
  }

  const primLines = [...usedPrimitives.entries()].map(([pVar, val]) => `  ${pVar}: ${val};`);
  return [
    MARKERS[modeName].start,
    ...primLines,
    '',
    ...semanticLines,
    MARKERS[modeName].end,
  ].join('\n');
}

export function syncDesignCssText(cssText, theme) {
  const eol = cssText.includes('\r\n') ? '\r\n' : '\n';
  const normalized = cssText.replace(/\r\n/g, '\n');
  let next = normalized;
  for (const modeName of ['dark', 'light']) {
    const { start, end } = MARKERS[modeName];
    const startIdx = next.indexOf(start);
    const endIdx = next.indexOf(end);
    if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
      throw new Error(`design.css is missing generated block markers for ${modeName}`);
    }
    if (next.indexOf(start, startIdx + start.length) >= 0 || next.indexOf(end, endIdx + end.length) >= 0) {
      throw new Error(`design.css has duplicate generated block markers for ${modeName}`);
    }
    const replacement = renderThemeBlock(theme, modeName);
    next = next.slice(0, startIdx) + replacement + next.slice(endIdx + end.length);
  }
  return eol === '\r\n' ? next.replace(/\n/g, '\r\n') : next;
}

export function syncThemeTokens({
  themePath = DEFAULT_THEME_PATH,
  designCssPath = DEFAULT_DESIGN_CSS_PATH,
  check = false,
} = {}) {
  const theme = JSON.parse(fs.readFileSync(themePath, 'utf8').replace(/^\uFEFF/, ''));
  const current = fs.readFileSync(designCssPath, 'utf8');
  const next = syncDesignCssText(current, theme);
  const changed = next !== current;
  if (check) {
    return { changed, themePath, designCssPath };
  }
  if (changed) {
    const tempPath = `${designCssPath}.tmp.${process.pid}`;
    fs.writeFileSync(tempPath, next, 'utf8');
    fs.renameSync(tempPath, designCssPath);
  }
  return { changed, themePath, designCssPath };
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isCliEntrypoint()) {
  const check = process.argv.includes('--check');
  const result = syncThemeTokens({ check });
  if (check && result.changed) {
    console.error('design.css is out of sync with theme.json v2. Run `npm run theme:sync`.');
    process.exit(1);
  }
  console.log(check ? 'theme-tokens: in sync' : result.changed ? 'theme-tokens: updated design.css' : 'theme-tokens: already up to date');
}
