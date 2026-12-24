import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

// 대화에 싣는 이미지를 줄이고 장수를 묶는다. 압축본은 메모리에만 있고, 이 모듈은 파일을 쓰거나 지우지 않는다.

// 장당 maxImageBytes면 maxImages장의 base64 합이 3.2MB다. Copilot은 본문 4.4MB를 받고 10.4MB를 413으로 거절했다(2026-11-21).
export const IMAGE_LIMITS = { maxImages: 10, maxImageBytes: 240_000, maxSide: 1568, minShortSide: 768, maxLongSide: 4096, jpegQuality: 85 };
// image_region이 만드는 세부본의 한도. 세부본이 실린 요청은 본문이 커서 Copilot 대신 원래 연결로 간다(copilot-route).
// maxEncoded는 한 요청에 실리는 세부본의 base64 글자 합이다.
export const DETAIL_LIMITS = { maxImageBytes: 1_500_000, maxSide: 4096, minShortSide: 768, maxLongSide: 4096, jpegQuality: 92, maxEncoded: 6_000_000 };
export const IMAGE_GUIDE = `Images: every image you read or capture enters the conversation as a reduced copy (usually JPEG, about ${IMAGE_LIMITS.maxSide}px on the long side), and only the ${IMAGE_LIMITS.maxImages} most recent images stay in context, image_region results included; older ones are replaced by a note naming their source. Work in batches of at most ${IMAGE_LIMITS.maxImages} images: write down what you concluded from a batch before reading the next one, and read an image again when you need to see it later. The copies carry no metadata: use image_info with the original path for metadata (PNG text chunks, NovelAI data, EXIF) and image_region to view part of an original at full resolution. A region stays at full quality only for your next step and is a reduced copy after that, so write down what you saw in it. A path shown in an image note is the user's original file, not a temporary copy: reading never changes it, and it must not be deleted or overwritten as cleanup.`;

// NAI는 메타데이터를 알파 최하위 비트에 숨겨 불투명한 그림에도 254가 섞인다. 그보다 낮아야 투명으로 본다.
const OPAQUE_FROM = 250;
const QUALITY_STEPS = [75, 65];
const PI_DIMENSION_NOTE = /\n?\[Image: original (\d+)x(\d+), displayed at [^\]]*\]/;

// Photon과 방향 보정은 Pi 패키지 안의 것을 쓴다. Pi가 이미지를 줄일 때와 같은 판, 같은 보정을 따라간다. 이미지를 다룰 때 처음 싣는다.
let loaded;
function imaging() {
  if (loaded) return loaded;
  const entry = import.meta.resolve('@earendil-works/pi-coding-agent'), require = createRequire(entry);
  return loaded = { photon: require('@silvia-odwyer/photon-node'), orient: require(path.join(path.dirname(fileURLToPath(entry)), 'utils', 'exif-orientation.js')).applyExifOrientation };
}

const isImage = block => block?.type === 'image' && typeof block.data === 'string';
const encodedLength = bytes => Math.ceil(bytes / 3) * 4;
const sizeLabel = bytes => bytes >= 1_048_576 ? (bytes / 1_048_576).toFixed(1) + 'MB' : Math.max(1, Math.round(bytes / 1024)) + 'KB';
const decodeText = bytes => { try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return Buffer.from(bytes).toString('latin1'); } };
// Pi의 read는 앞의 @를 이름의 일부로 본다. 적힌 그대로의 파일이 없을 때만 @를 뗀다.
function resolvePath(cwd, given) {
  const place = name => path.resolve(cwd, name.replace(/^~(?=[\\/])/, os.homedir()));
  const name = String(given), written = place(name);
  return name.startsWith('@') && !fs.existsSync(written) ? place(name.slice(1)) : written;
}

function targetScale(width, height, { maxSide, minShortSide, maxLongSide }) {
  const long = Math.max(width, height), short = Math.min(width, height);
  // 세로로 긴 캡처를 긴 변만 보고 줄이면 가로가 수백 px로 눌린다. 짧은 변은 minShortSide까지 남기고 긴 변은 maxLongSide로 막는다.
  return Math.min(1, Math.max(maxSide / long, minShortSide / short), maxLongSide / long);
}

function flattenTransparency(pixels, width) {
  let transparent = false;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] < OPAQUE_FROM) { transparent = true; break; }
  if (!transparent) return false;
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3];
    if (alpha === 255) continue;
    const pixel = i / 4, x = pixel % width, y = (pixel - x) / width, back = ((x >> 4) + (y >> 4)) & 1 ? 204 : 255, weight = alpha / 255;
    for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(pixels[i + c] * weight + back * (1 - weight));
    pixels[i + 3] = 255;
  }
  return true;
}

/**
 * 이미지 바이트를 장당 한도에 맞춘다. 이미 한도 안이면 그대로 두고(recoded false), 아니면 줄여서 JPEG로 만든다.
 * 읽을 수 없는 이미지는 null이다.
 */
export function compactImage(bytes, mimeType, limits = IMAGE_LIMITS) {
  const { photon, orient } = imaging(), owned = new Set();
  const own = image => { owned.add(image); return image; };
  try {
    const decoded = own(photon.PhotonImage.new_from_byteslice(bytes)), upright = own(orient(photon, decoded, bytes));
    const originalWidth = upright.get_width(), originalHeight = upright.get_height(), scale = targetScale(originalWidth, originalHeight, limits);
    if (scale === 1 && upright === decoded && bytes.length <= limits.maxImageBytes) return { bytes, mimeType, width: originalWidth, height: originalHeight, originalWidth, originalHeight, transparent: false, recoded: false };
    let width = Math.max(1, Math.round(originalWidth * scale)), height = Math.max(1, Math.round(originalHeight * scale));
    const sized = scale < 1 ? own(photon.resize(upright, width, height, photon.SamplingFilter.Lanczos3)) : upright;
    const pixels = sized.get_raw_pixels(), transparent = flattenTransparency(pixels, width), base = transparent ? own(new photon.PhotonImage(pixels, width, height)) : sized;
    let jpeg;
    for (const quality of [limits.jpegQuality, ...QUALITY_STEPS]) { jpeg = Buffer.from(base.get_bytes_jpeg(quality)); if (jpeg.length <= limits.maxImageBytes) break; }
    // 품질을 더 낮추면 글자가 뭉개진다. 여기서부터는 크기를 줄인다.
    for (let factor = 0.9; jpeg.length > limits.maxImageBytes && Math.max(width, height) > 64; factor *= 0.9) {
      width = Math.max(1, Math.round(base.get_width() * factor)); height = Math.max(1, Math.round(base.get_height() * factor));
      const smaller = photon.resize(base, width, height, photon.SamplingFilter.Lanczos3);
      try { jpeg = Buffer.from(smaller.get_bytes_jpeg(QUALITY_STEPS[0])); } finally { smaller.free(); }
    }
    return { bytes: jpeg, mimeType: 'image/jpeg', width, height, originalWidth, originalHeight, transparent, recoded: true };
  } catch { return null; }
  finally { for (const image of owned) image.free(); }
}

function describe({ file, compact }) {
  if (!file && !compact.recoded) return undefined;
  const parts = [`[Image: original ${compact.originalWidth}x${compact.originalHeight}${file ? `, ${sizeLabel(file.bytes)} at ${file.path}` : ''}; ${compact.recoded ? `shown as a ${compact.width}x${compact.height} JPEG copy` : 'shown unchanged'}.`];
  if (compact.width !== compact.originalWidth) parts.push(`Multiply coordinates by ${(compact.originalWidth / compact.width).toFixed(2)} to map to the original image.`);
  if (compact.transparent) parts.push('Transparent areas are drawn as a gray checkerboard.');
  if (file) parts.push('For metadata use image_info with the original path; for fine detail use image_region.');
  return parts.join(' ') + ']';
}

/** tool_result 핸들러: 도구가 돌려준 이미지를 한도에 맞춘 사본으로 바꾼다. 바꿀 것이 없으면 undefined. */
export function compactToolResult({ toolName, input, content }, { cwd, limits = IMAGE_LIMITS } = {}) {
  // image_region은 세부 한도로 직접 만든다. 요청에 세부본으로 실을지 사본으로 줄일지는 context 단계가 정한다.
  if (toolName === 'image_region' || !Array.isArray(content) || !content.some(isImage)) return undefined;
  // read는 Pi가 2000px로 먼저 줄인 블록 대신 원본 파일에서 한 번만 줄인다. 두 번 줄이면 화질이 더 깎이고 좌표 배율이 원본과 어긋난다.
  let file;
  if (toolName === 'read' && typeof input?.path === 'string' && cwd) { const resolved = resolvePath(cwd, input.path); try { file = { path: resolved, bytes: fs.statSync(resolved).size, content: fs.readFileSync(resolved) }; } catch {} }
  const next = [];
  let changed = false, fromFile = false;
  for (const block of content) {
    const compact = isImage(block) ? compactImage(file?.content ?? Buffer.from(block.data, 'base64'), block.mimeType, limits) : null;
    if (!compact) { next.push(block); continue; }
    const note = describe({ file, compact });
    if (note) { next.push({ type: 'text', text: note }); changed = true; }
    // 원본이 한도 안이어도 Pi가 줄인 블록일 수 있다. 안내한 크기와 실린 그림이 같도록 원본 바이트를 싣는다.
    const data = compact.recoded || file ? compact.bytes.toString('base64') : block.data, mimeType = compact.recoded ? compact.mimeType : file ? 'image/' + formatOf(file.content) : block.mimeType;
    if (data === block.data) next.push(block); else { next.push({ type: 'image', data, mimeType }); changed = true; }
    fromFile ||= Boolean(file);
  }
  if (!changed) return undefined;
  // Pi의 크기 안내는 Pi가 줄인 블록 기준이다. 원본에서 다시 만든 사본을 실었을 때만 지운다.
  if (fromFile) for (const [index, block] of next.entries()) if (block.type === 'text' && PI_DIMENSION_NOTE.test(block.text)) next[index] = { ...block, text: block.text.replace(PI_DIMENSION_NOTE, '') };
  if (toolName !== 'read') return { content: next };
  // content만 바꾸면 Pi가 read의 구조화 결과를 버린다. 같은 모양으로 다시 만든다.
  const image = next.find(isImage), note = next.filter(block => block.type === 'text').map(block => block.text).join('\n');
  return { content: next, structuredContent: image ? { type: 'image', data: image.data, mimeType: image.mimeType, note } : note };
}

// 한도를 넘는 블록만 뒤늦게 줄인다: 이 기능 전에 저장된 세션과 사용자가 붙여 넣은 이미지다. 우리가 만든 사본은 한도 안이라 다시 인코딩되지 않는다.
function lateCompact(block, limits, memo) {
  if (block.data.length <= encodedLength(limits.maxImageBytes)) return { block };
  // 같은 입력에는 같은 블록을 돌려준다. 요청마다 결과가 달라지면 프롬프트 캐시가 그 자리부터 빗나간다.
  const key = crypto.createHash('sha1').update(block.data).digest('hex');
  if (!memo.has(key)) {
    const compact = compactImage(Buffer.from(block.data, 'base64'), block.mimeType, limits);
    // 크기가 줄면 함께 실린 글의 해상도와 좌표가 맞지 않게 된다. 줄인 크기와 배율을 글로 붙인다.
    const resized = compact?.recoded && compact.width !== compact.originalWidth;
    memo.set(key, compact?.recoded ? { block: { type: 'image', data: compact.bytes.toString('base64'), mimeType: compact.mimeType }, note: resized ? { type: 'text', text: `[Image shown reduced to ${compact.width}x${compact.height} from ${compact.originalWidth}x${compact.originalHeight}: multiply coordinates by ${(compact.originalWidth / compact.width).toFixed(2)} to map to the ${compact.originalWidth}x${compact.originalHeight} image.]` } : undefined } : null);
    if (memo.size > 32) memo.delete(memo.keys().next().value);
  }
  return memo.get(key) ?? { block };
}

function removalNotes(messages, limits) {
  const calls = new Map();
  for (const message of messages) if (message.role === 'assistant' && Array.isArray(message.content)) for (const block of message.content) if (block.type === 'toolCall') calls.set(block.id, block);
  return (message, reason) => {
    const call = calls.get(message.toolCallId), file = typeof call?.arguments?.path === 'string' ? call.arguments.path : undefined, tool = message.toolName ?? call?.name;
    const why = reason === 'size' ? 'it does not fit the image size budget of a request' : `the conversation keeps only the most recent images (at most ${limits.maxImages})`;
    const again = tool === 'read' && file ? ` To see it again, read ${file}.` : tool === 'image_region' && file ? ` It was a region of ${file}; call image_region again to see it.` : tool ? ` It came from the ${tool} tool.` : '';
    return { type: 'text', text: `[Image removed from context: ${why}.${again}]` };
  };
}

/**
 * context 핸들러: 가장 새 이미지부터 maxImages장까지 남기고 더 오래된 것은 글로 바꾼다. 받은 메시지는 고치지 않는다.
 * detail이 참이면(이 요청이 큰 본문으로 Copilot 아닌 연결에 갈 수 있으면) 방금 받은 image_region 결과는 세부본 그대로 둔다.
 */
export function limitImages(messages, limits = IMAGE_LIMITS, memo = new Map(), { detail = false, detailLimits = DETAIL_LIMITS } = {}) {
  const found = [];
  messages.forEach((message, m) => { if (Array.isArray(message.content)) message.content.forEach((block, b) => { if (isImage(block)) found.push({ m, b, block }); }); });
  if (!found.length) return messages;
  const budget = limits.maxImages * encodedLength(limits.maxImageBytes);
  // 모델이 답한 뒤의 요청에서는 세부본도 사본으로 줄인다. 세부본이 대화에 남으면 그 뒤 요청이 모두 큰 본문이 되어 원래 연결에 머문다.
  // 오류나 중단으로 끝난 응답은 답한 것으로 치지 않는다. 다시 보낼 때 모델은 그 세부본을 아직 보지 못했다.
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant' && message.stopReason !== 'error' && message.stopReason !== 'aborted'), cap = encodedLength(limits.maxImageBytes);
  let kept = 0, encoded = 0, detailEncoded = 0;
  for (let i = found.length - 1; i >= 0; i--) {
    if (kept === limits.maxImages) { found[i].removed = 'count'; continue; }
    const size = found[i].block.data.length;
    if (detail && size > cap && found[i].m > lastAssistant && messages[found[i].m].toolName === 'image_region' && size <= encodedLength(detailLimits.maxImageBytes) && detailEncoded + size <= detailLimits.maxEncoded) { kept++; detailEncoded += size; continue; }
    const { block, note } = lateCompact(found[i].block, limits, memo);
    // 줄일 수 없는 형식의 큰 이미지만 여기에 걸린다. 그 한 장만 빼고 더 오래된 것은 계속 본다.
    if (encoded + block.data.length > budget) { found[i].removed = 'size'; continue; }
    found[i].block = block; found[i].note = note; kept++; encoded += block.data.length;
  }
  const removal = found.some(item => item.removed) ? removalNotes(messages, limits) : null, changes = new Map();
  for (const item of found) {
    const message = messages[item.m], block = item.removed ? removal(message, item.removed) : item.block;
    if (block === message.content[item.b]) continue;
    if (!changes.has(item.m)) changes.set(item.m, new Map());
    changes.get(item.m).set(item.b, item.note && !item.removed ? [item.note, block] : [block]);
  }
  return changes.size ? messages.map((message, m) => changes.has(m) ? { ...message, content: message.content.flatMap((block, b) => changes.get(m).get(b) ?? [block]) } : message) : messages;
}

const IFD0_TAGS = { 0x010e: 'ImageDescription', 0x010f: 'Make', 0x0110: 'Model', 0x0112: 'Orientation', 0x0131: 'Software', 0x0132: 'DateTime', 0x013b: 'Artist', 0x8298: 'Copyright' };
const EXIF_TAGS = { 0x9003: 'DateTimeOriginal', 0x9286: 'UserComment' };
function userComment(raw, little) {
  const charset = raw.toString('latin1', 0, 8), body = raw.subarray(8);
  if (!charset.startsWith('UNICODE')) return decodeText(body).replace(/\0+$/, '');
  // UTF-16의 바이트 순서는 규격에 없다. BOM, 첫 글자의 0 바이트 자리, TIFF의 바이트 순서 차례로 가린다.
  const [first, second] = body;
  const bigEndian = first === 0xfe && second === 0xff || first === 0 && second !== 0 || !(first === 0xff && second === 0xfe) && !(second === 0 && first !== 0) && !little;
  return new TextDecoder(bigEndian ? 'utf-16be' : 'utf-16le').decode(body).replace(/\0+$/, '');
}
function readExif(tiff, fields) {
  const order = tiff.toString('latin1', 0, 2), little = order === 'II';
  if (tiff.length < 8 || !little && order !== 'MM') return;
  const u16 = offset => little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset), u32 = offset => little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
  const walk = (offset, names, nested) => {
    if (offset + 2 > tiff.length) return;
    for (let i = 0, count = u16(offset); i < count; i++) {
      const entry = offset + 2 + i * 12;
      if (entry + 12 > tiff.length) return;
      const tag = u16(entry), type = u16(entry + 2), length = u32(entry + 4);
      if (tag === 0x8769 && !nested) { walk(u32(entry + 8), EXIF_TAGS, true); continue; }
      if (!names[tag]) continue;
      if (type === 3) { fields['exif:' + names[tag]] = String(u16(entry + 8)); continue; }
      if (type !== 2 && type !== 7) continue;
      const start = length > 4 ? u32(entry + 8) : entry + 8, raw = tiff.subarray(start, start + length);
      fields['exif:' + names[tag]] = tag === 0x9286 ? userComment(raw, little) : decodeText(raw).replace(/\0+$/, '');
    }
  };
  walk(u32(4), IFD0_TAGS, false);
}

function readPngChunks(bytes, fields) {
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('latin1', offset + 4, offset + 8), data = bytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IEND') return;
    if (type === 'eXIf') { readExif(data, fields); continue; }
    if (type !== 'tEXt' && type !== 'zTXt' && type !== 'iTXt') continue;
    const end = data.indexOf(0);
    if (end < 0) continue;
    const key = 'png:' + data.toString('latin1', 0, end);
    try {
      if (type === 'tEXt') fields[key] = decodeText(data.subarray(end + 1));
      else if (type === 'zTXt') fields[key] = decodeText(zlib.inflateSync(data.subarray(end + 2)));
      else { const language = data.indexOf(0, end + 3), translated = data.indexOf(0, language + 1), body = data.subarray(translated + 1); fields[key] = decodeText(data[end + 1] ? zlib.inflateSync(body) : body); }
    } catch {}
  }
}

// NAI가 알파 최하위 비트에 세로 줄 순서로 심는 메타데이터: 이름 15바이트, 비트 길이 4바이트, 본문(comp면 gzip).
function readStealthAlpha(pixels, width, height, fields) {
  const total = width * height;
  let position = 0;
  const take = count => {
    if (position + count * 8 > total) return null;
    const out = Buffer.alloc(count);
    for (let i = 0; i < count; i++) { let value = 0; for (let bit = 0; bit < 8; bit++, position++) value = value << 1 | pixels[((position % height) * width + Math.floor(position / height)) * 4 + 3] & 1; out[i] = value; }
    return out;
  };
  const magic = take(15)?.toString('latin1');
  if (magic !== 'stealth_pngcomp' && magic !== 'stealth_pnginfo') return;
  const body = take(Math.floor((take(4)?.readUInt32BE(0) ?? 0) / 8));
  if (!body?.length) return;
  try { fields['alpha:' + magic] = (magic.endsWith('comp') ? zlib.gunzipSync(body) : body).toString('utf8'); } catch {}
}

function readJpegSegments(bytes, fields) {
  for (let offset = 2; offset + 4 <= bytes.length && bytes[offset] === 0xff;) {
    if (bytes[offset + 1] === 0xff) { offset++; continue; }
    const marker = bytes[offset + 1], length = bytes.readUInt16BE(offset + 2), data = bytes.subarray(offset + 4, offset + 2 + length);
    if (marker === 0xda) return;
    if (marker === 0xe1 && data.toString('latin1', 0, 6) === 'Exif\0\0') readExif(data.subarray(6), fields);
    else if (marker === 0xe1 && data.toString('latin1', 0, 29) === 'http://ns.adobe.com/xap/1.0/\0') fields.xmp = decodeText(data.subarray(29));
    else if (marker === 0xfe) fields['jpeg:Comment'] = decodeText(data);
    offset += 2 + length;
  }
}

function readWebpChunks(bytes, fields) {
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const type = bytes.toString('latin1', offset, offset + 4), length = bytes.readUInt32LE(offset + 4), data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'EXIF') readExif(data.toString('latin1', 0, 6) === 'Exif\0\0' ? data.subarray(6) : data, fields);
    else if (type === 'XMP ') fields.xmp = decodeText(data);
    offset += 8 + length + (length & 1);
  }
}

function formatOf(bytes) {
  if (bytes.length > 8 && bytes.readUInt32BE(0) === 0x89504e47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (bytes.toString('latin1', 0, 3) === 'GIF') return 'gif';
  if (bytes.toString('latin1', 0, 2) === 'BM') return 'bmp';
  return undefined;
}

/** 원본 파일의 메타데이터를 읽는다. fields의 이름은 png:<키>, alpha:<이름>, exif:<태그>, jpeg:Comment, xmp다. */
export function readImageInfo(file) {
  const bytes = fs.readFileSync(file), format = formatOf(bytes);
  if (!format) throw Error('Not a supported image file (png, jpeg, webp, gif, bmp): ' + file);
  const info = { path: file, format, bytes: bytes.length }, fields = {};
  let image;
  try {
    image = imaging().photon.PhotonImage.new_from_byteslice(bytes);
    info.width = image.get_width(); info.height = image.get_height();
    if (format === 'png') readStealthAlpha(image.get_raw_pixels(), info.width, info.height, fields);
  } catch {} finally { image?.free(); }
  if (format === 'png') readPngChunks(bytes, fields);
  else if (format === 'jpeg') readJpegSegments(bytes, fields);
  else if (format === 'webp') readWebpChunks(bytes, fields);
  return { ...info, fields };
}

const FIELD_PREVIEW = 4000, FIELD_FULL = 100_000;
// NAI는 같은 값을 PNG 글 청크와 알파에 둘 다 넣는다. 같으면 한 번만 보인다.
function sameAsTextChunks(stealth, fields) {
  try { return Object.entries(JSON.parse(stealth)).every(([key, value]) => fields['png:' + key] === (typeof value === 'string' ? value : JSON.stringify(value))); } catch { return false; }
}
function infoText(info, field) {
  if (field) {
    if (!(field in info.fields)) throw Error(`No metadata field "${field}" in ${info.path}. Available: ${Object.keys(info.fields).join(', ') || '(none)'}`);
    const value = info.fields[field];
    return value.length > FIELD_FULL ? value.slice(0, FIELD_FULL) + `\n[cut: ${value.length} characters in total]` : value;
  }
  const fields = {};
  for (const [name, value] of Object.entries(info.fields)) fields[name] = name.startsWith('alpha:') && sameAsTextChunks(value, info.fields) ? '(same values as the PNG text chunks)' : value.length > FIELD_PREVIEW ? value.slice(0, FIELD_PREVIEW) + ` [cut: ${value.length} characters in total; pass field "${name}" for all of it]` : value;
  return JSON.stringify({ ...info, fields }, null, 1);
}

/** 원본 경로에서 메타데이터를 읽는 도구와 원본의 일부를 원래 해상도로 보는 도구. 둘 다 파일을 읽기만 한다. */
export function createImageTools({ cwd, limits = DETAIL_LIMITS }) {
  const text = value => ({ content: [{ type: 'text', text: value }], details: {} });
  const integer = { type: 'integer', minimum: 0 };
  return [
    { name: 'image_info', label: 'Image metadata', description: 'Read the metadata of an original image file without loading the picture: format, file size, dimensions, PNG text chunks, NovelAI stealth data, EXIF and XMP. Images in the conversation are reduced copies without metadata, so pass the original path. Long values are cut; pass field to get one value in full.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, field: { type: 'string' } }, required: ['path'], additionalProperties: false },
      async execute(_id, { path: given, field }) { return text(infoText(readImageInfo(resolvePath(cwd, given)), field)); } },
    { name: 'image_region', label: 'Image region', description: `View a rectangle of an original image file at its original resolution, for small text or fine detail that the reduced copy lost. x, y, width and height are in original pixels; the region may cover the whole image up to ${limits.maxSide}px a side. It is at full quality only for your next step, so write down what you saw.`,
      parameters: { type: 'object', properties: { path: { type: 'string' }, x: integer, y: integer, width: { type: 'integer', minimum: 1 }, height: { type: 'integer', minimum: 1 } }, required: ['path', 'x', 'y', 'width', 'height'], additionalProperties: false },
      async execute(_id, { path: given, x, y, width, height }) {
        const { photon, orient } = imaging(), file = resolvePath(cwd, given);
        let decoded, image, region, png;
        try {
          // 줄인 사본과 같은 방향으로 세운 뒤 자른다. 모델이 넘기는 좌표는 세운 그림 기준이다.
          const bytes = fs.readFileSync(file);
          decoded = photon.PhotonImage.new_from_byteslice(bytes); image = orient(photon, decoded, bytes);
          const fullWidth = image.get_width(), fullHeight = image.get_height(), right = Math.min(fullWidth, x + width), bottom = Math.min(fullHeight, y + height);
          if (x >= right || y >= bottom) throw Error(`The region is outside the image (${fullWidth}x${fullHeight}).`);
          region = photon.crop(image, x, y, right, bottom); png = Buffer.from(region.get_bytes());
        } finally { region?.free(); if (image !== decoded) image?.free(); decoded?.free(); }
        // 세부 한도 안이면 무손실 PNG 그대로 나가고, 넘을 때만 JPEG가 된다.
        const compact = compactImage(png, 'image/png', limits), shown = compact.width === compact.originalWidth ? '' : ` Shown at ${compact.width}x${compact.height}: multiply coordinates by ${(compact.originalWidth / compact.width).toFixed(2)}.`;
        return { content: [{ type: 'text', text: `Region x=${x} y=${y} ${compact.originalWidth}x${compact.originalHeight} of ${file}.${shown}` }, { type: 'image', data: compact.bytes.toString('base64'), mimeType: compact.mimeType }], details: {} };
      } },
  ];
}

/** Pi 확장에 건다: 도구 결과의 이미지를 줄이고, 요청 직전에 이미지 장수를 묶는다. */
export function installImageContext(pi, { cwd, limits = IMAGE_LIMITS, acceptsLargeBody } = {}) {
  const memo = new Map();
  pi.on('tool_result', event => compactToolResult(event, { cwd, limits }));
  pi.on('context', async (event, ctx) => {
    // 창에 드는지는 실제로 보낼 메시지로 묻는다. 받은 메시지에는 이미 빠질 옛 이미지가 모두 들어 있다.
    const reduced = limitImages(event.messages, limits, memo);
    const detail = Boolean(acceptsLargeBody && ctx?.model && await acceptsLargeBody(ctx.model, { messages: reduced }));
    const messages = detail ? limitImages(event.messages, limits, memo, { detail }) : reduced;
    return messages === event.messages ? undefined : { messages };
  });
}
