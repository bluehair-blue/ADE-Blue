import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_THEME_PATH,
  parseOklchWithGamut,
  syncDesignCssText,
} from '../scripts/Sync-ThemeTokens.mjs';

const ADE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ADE_ROOT, 'public');

const stripCssComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '');
const stripHtmlComments = text => text.replace(/<!--[\s\S]*?-->/g, '');
// Preserves string literals so "//" or "/*" inside strings are never stripped as comments.
const stripJsComments = text =>
  text.replace(
    /('(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (match, str) => (str ?? ''),
  );

// Existing public UI files that already use sanitized/escaped innerHTML.
// Any new public/*.js module must use DOMPurify (markdown.js) or textContent.
const LEGACY_INNER_HTML_ALLOWLIST = new Set([
  'debug.js',
  'markdown.js',
  'monitor.js',
  'thread-list.js',
  'thread-reader.js',
  'ui-interaction.js',
]);

function walkPublicFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'vendor') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkPublicFiles(full, base));
    else if (/\.(js|html)$/.test(entry.name)) out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
  }
  return out;
}

test('design.css enforces OKLCH theme tokens, [hidden] override, >= 13px typography, and reduced-motion support', () => {
  const css = stripCssComments(fs.readFileSync(path.join(PUBLIC_DIR, 'design.css'), 'utf8'));

  for (const token of ['--bg:', '--panel:', '--surface:', '--line:', '--text:', '--muted:', '--selected:', '--run:', '--ok:', '--warn:', '--err:']) {
    assert.ok(css.includes(token), `design.css must define ${token}`);
  }
  assert.match(css, /:root\s*\{[^}]*oklch\(/, 'dark theme :root block must use oklch()');
  assert.match(css, /:root\[data-theme=["']?light["']?\]\s*\{[^}]*oklch\(/, 'light theme block must use oklch()');
  assert.match(css, /\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;?\s*\}/, 'design.css must enforce [hidden] { display: none !important }');
  assert.match(css, /prefers-reduced-motion/, 'design.css must honor prefers-reduced-motion');

  const smallFonts = [...css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)]
    .map(m => Number(m[1]))
    .filter(px => px < 13);
  assert.deepEqual(smallFonts, [], `design.css must not declare < 13px font sizes, found: ${smallFonts.join(', ')}`);
});

test('non-vendor public JS and HTML files avoid raw hex/rgb/hsl color literals and unguarded HTML sinks', () => {
  const rawColor = /(?:(?<!&)#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\brgba?\(|\bhsla?\()/;
  const unsafeHtmlSink = /\.innerHTML\s*\+?=|\.outerHTML\s*=|\binsertAdjacentHTML\s*\(/;
  const colorViolations = [];
  const htmlSinkViolations = [];

  for (const { full, rel } of walkPublicFiles(PUBLIC_DIR)) {
    const raw = fs.readFileSync(full, 'utf8');
    const content = rel.endsWith('.html') ? stripHtmlComments(raw) : stripJsComments(raw);
    const match = content.match(rawColor);
    if (match) colorViolations.push(`${rel} (${match[0]})`);

    if (rel.endsWith('.js') && !LEGACY_INNER_HTML_ALLOWLIST.has(rel)) {
      if (unsafeHtmlSink.test(content) && !/(?:DOMPurify\.sanitize|setMarkdown|markdownHTML)\s*\(/.test(content)) {
        htmlSinkViolations.push(rel);
      }
    }
  }
  assert.deepEqual(colorViolations, [], `Use design.css OKLCH variables instead of raw colors: ${colorViolations.join(', ')}`);
  assert.deepEqual(htmlSinkViolations, [], `New public/*.js must use textContent or markdown.js/DOMPurify instead of raw HTML sinks: ${htmlSinkViolations.join(', ')}`);
});

test('markdown.js sanitizes rendered HTML with DOMPurify and does not auto-load remote images', () => {
  const md = stripJsComments(fs.readFileSync(path.join(PUBLIC_DIR, 'markdown.js'), 'utf8'));
  assert.match(md, /import\s+DOMPurify\s+from\s+['"]\.\/vendor\/purify\.js['"]/, 'markdown.js must import local DOMPurify');
  assert.match(md, /DOMPurify\.sanitize\(/, 'markdown.js must call DOMPurify.sanitize');
  const rendererBlock = md.match(/renderer\s*:\s*\{([\s\S]*?)\}\s*\}/)?.[1] ?? '';
  assert.doesNotMatch(rendererBlock, /<img\b/i, 'markdown image renderer must not auto-fetch remote <img> tags');
});

test('design.css OKLCH tokens stay inside sRGB gamut (dC <= 0.002) and enforce 4px/8px concentric radii across surfaces', () => {
  const designCss = stripCssComments(fs.readFileSync(path.join(PUBLIC_DIR, 'design.css'), 'utf8'));
  const debugCss = stripCssComments(fs.readFileSync(path.join(PUBLIC_DIR, 'debug.css'), 'utf8'));

  const literals = [...designCss.matchAll(/oklch\([^)]+\)/g)].map(m => m[0]);
  assert.ok(literals.length >= 40, `expected >= 40 oklch() literals in design.css, found ${literals.length}`);
  const clipped = [];
  for (const literal of literals) {
    const parsed = parseOklchWithGamut(literal);
    if (parsed.deltaC > 0.002) clipped.push(`${literal} (dC=${parsed.deltaC.toFixed(4)})`);
  }
  assert.deepEqual(clipped, [], `design.css contains sRGB gamut-clipped oklch() literals: ${clipped.join(', ')}`);

  assert.match(designCss, /--r-sm\s*:\s*4px\s*;/);
  assert.match(designCss, /--r-md\s*:\s*4px\s*;/);
  assert.match(designCss, /--r-lg\s*:\s*8px\s*;/);
  assert.doesNotMatch(designCss, /conic-gradient\(/, 'scroll-cue must use Smoothstep scrim without conic-gradient triangle');
  assert.doesNotMatch(debugCss, /border-radius\s*:\s*(?!0\b)\d+(?:\.\d+)?px\s*;/, 'debug.css must use design.css radius tokens instead of hardcoded pixel radii');
});

test('design.css generated blocks stay in sync with ADE-Blue/theme.json v2 and Sync-ThemeTokens is idempotent', () => {
  const rawCss = fs.readFileSync(path.join(PUBLIC_DIR, 'design.css'), 'utf8');
  const normalizedCss = rawCss.replace(/\r\n/g, '\n');

  assert.ok(normalizedCss.includes('BEGIN GENERATED: theme.json v2 dark'), 'design.css must include dark SSOT marker');
  assert.ok(normalizedCss.includes('BEGIN GENERATED: theme.json v2 light'), 'design.css must include light SSOT marker');

  // Standalone ADE checkouts without parent ../theme.json retain marker integrity and bypass parent-file drift checks.
  if (!fs.existsSync(DEFAULT_THEME_PATH)) return;

  const theme = JSON.parse(fs.readFileSync(DEFAULT_THEME_PATH, 'utf8').replace(/^\uFEFF/, ''));
  const syncedOnce = syncDesignCssText(normalizedCss, theme);
  assert.equal(syncedOnce, normalizedCss, 'design.css drifted from theme.json v2; run `npm run theme:sync`');
  const syncedTwice = syncDesignCssText(syncedOnce, theme);
  assert.equal(syncedTwice, syncedOnce, 'Sync-ThemeTokens must be idempotent across repeated runs');

  // Guard every literal oklch() authored inside theme.json v2 against sRGB clipping (dC <= 0.002).
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj || {})) {
      const label = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string' && v.trim().startsWith('oklch(')) {
        const parsed = parseOklchWithGamut(v);
        assert.ok(parsed.deltaC <= 0.002, `theme.json ${label} clips sRGB gamut (dC=${parsed.deltaC.toFixed(4)})`);
      } else if (v && typeof v === 'object') {
        walk(v, label);
      }
    }
  };
  walk(theme, '');
});
