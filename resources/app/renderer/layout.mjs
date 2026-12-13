import { normalizeReadingGlyphs } from './reading-text.mjs';

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const unspacedCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const cjkWordSpacing = /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[ \u2009\u202F]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Latin}\p{N},，、：；]|["(](?=\p{Script=Han})|["”](?=\())/gu;
const cjkPunctuationSpacing = /(?<=[,，、:：;；])[ \u2009\u202F]+(?=\p{Script=Han})/gu;
const cjkNumberedSpacing = /^(\s*[（(]?[\d０-９]{1,3}[.．)）、])[ \u2009\u202F]+(?=\p{Script=Han})/u;
const cjkOpener = /[（［｛《〈【〔〖「『“‘]/u;
const cjkCloser = /[，、。！？：；…）》〉】」』〕”’]/u;
const captionStart = /^(?:(?:fig(?:ure)?\.?|table|chart|plate|exhibit)\s+[\dIVX]+\b|(?:图|圖|表|図)\s*[\d一二三四五六七八九十]+)\s*[.．:：\-—]?/iu;
const noteStart = /^(?:(?:\[\d{1,3}\]|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[*†‡※])|\d{1,3}[.)、]|(?:note|source|注|註|脚注)\s*[:：])/iu;
const listStart = /^(?:[•◦▪●○‣⁃]|[-–—]|\(?\d{1,3}[.)、]|\(?[A-Za-z][.)]|[一二三四五六七八九十]+[、.])\s+/u;
const chineseListStart = /^(?:[（(]?[\d０-９]{1,3}[.．)）、]|[一二三四五六七八九十]{1,3}[、.．]|[①-⑳])(?=\p{Script=Han})/u;
const definitionLabel = /^\p{Script=Han}{2,4}[:：]/u;
const standaloneDefinitionLabel = /^\p{Script=Han}{2,4}[:：]$/u;
const parenthesizedClause = /^[（(]\d{1,3}[)）](?=\p{Script=Han})/u;
const discourseTransition = /^(?:Consequently|Conversely|In conclusion|In summary|To conclude|By contrast),\s/u;
const scanLocator = /^(\[[Il]?[0-9]{1,5}[\]J])\s*(?=\p{Script=Han})/u;
const latinGloss = /(?<=\p{Script=Han})\s+(?=\(\p{Script=Latin}+(?:-\p{Script=Latin}+)?\))/gu;
const pageNumberText = /^(?:page\s+)?[-–—\[（(]*\s*\d{1,5}(?:\s*\/\s*\d{1,5})?\s*[-–—\]）)]*$/iu;
const romanFolio = /^(?=[MDCLXVI]+$)M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/iu;
const pageField = /^\d{1,4}$/u;
const editionField = /^\d{4}\s*年版[，,]/u;
const bibliographyEntry = /^\p{Lu}[\p{L}’'-]+,\s.{6,130}\b(?:18|19|20)\d{2}\.\s/u;
const trailingDoi = /\bhttps?:\/\/doi\.org\/10\.\d{4,9}\/[^\s]+[.]$/iu;
const superscriptDigits = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const detachedRadicals = new Map([['\u2EA0', '\u6C11'], ['\u2ED4', '\u95E8']]);

function median(values, fallback = 0) {
  if (!values.length) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function union(bounds) {
  return bounds.reduce(([left, bottom, right, top], box) => [
    Math.min(left, box[0]), Math.min(bottom, box[1]), Math.max(right, box[2]), Math.max(top, box[3]),
  ], [Infinity, Infinity, -Infinity, -Infinity]);
}

function extent(points) {
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    bottom = Math.min(bottom, y);
    right = Math.max(right, x);
    top = Math.max(top, y);
  }
  return [left, bottom, right, top];
}

export function viewportBounds(viewport, bounds) {
  const matrix = viewport?.transform;
  if (matrix?.length !== 6 || !Array.from(matrix).every(Number.isFinite) ||
    bounds?.length !== 4 || !Array.from(bounds).every(Number.isFinite)) return null;
  const [left, bottom, right, top] = bounds;
  const [a, b, c, d, x, y] = matrix;
  const lowerLeftX = a * left + c * bottom + x, lowerLeftY = b * left + d * bottom + y;
  const upperLeftX = a * left + c * top + x, upperLeftY = b * left + d * top + y;
  const lowerRightX = a * right + c * bottom + x, lowerRightY = b * right + d * bottom + y;
  const upperRightX = a * right + c * top + x, upperRightY = b * right + d * top + y;
  return [
    Math.min(lowerLeftX, upperLeftX, lowerRightX, upperRightX),
    Math.min(lowerLeftY, upperLeftY, lowerRightY, upperRightY),
    Math.max(lowerLeftX, upperLeftX, lowerRightX, upperRightX),
    Math.max(lowerLeftY, upperLeftY, lowerRightY, upperRightY),
  ];
}

function viewOf(options, native = []) {
  if (Array.isArray(options.view) && options.view.length === 4 && options.view.every(Number.isFinite)) {
    return options.view;
  }
  if (options.width > 0 && options.height > 0) return [0, 0, options.width, options.height];
  if (!native.length) return [0, 0, 0, 0];
  return union(native.map(item => item.bounds));
}

function cleanText(str) {
  if (!/[^\x20-\x7e]/u.test(str) && !str.includes('  ')) return str;
  const composed = str.normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B\uFEFF]/gu, '');
  const annotated = scanLocator.test(composed) ? composed.replace(scanLocator, '$1').replace(latinGloss, '') : composed;
  return annotated
    .replace(cjkWordSpacing, '').replace(cjkPunctuationSpacing, '').replace(cjkNumberedSpacing, '$1').replace(/\s+/gu, ' ');
}

function spacerBefore(items, index, x, y, fontSize) {
  const run = items[index];
  const spacer = items[index - 1];
  const previous = items[index - 2];
  if (!spacer || !previous || spacer.hasEOL || previous.hasEOL || !spacer.width ||
    run.dir !== 'ltr' || previous.dir !== 'ltr' ||
    !/^\s+$/u.test(spacer.str ?? '')) return null;
  const ease = Math.max(.5, fontSize * .12);
  const end = previous.transform?.[4] + previous.width;
  if (Math.abs(spacer.transform?.[5] - y) > ease || Math.abs(previous.transform?.[5] - y) > ease ||
    !Number.isFinite(end) || Math.abs(spacer.transform?.[4] - end) > ease) return null;
  const gap = x - end;
  const supported = gap >= .45 && Math.abs(spacer.width - gap) <= ease;
  if (spacer.fontName === run.fontName && Math.abs(spacer.width - gap) <= ease && /\p{Script=Latin}$/u.test(previous.str ?? '') &&
    /^\p{Script=Latin}/u.test(run.str)) return 'word';
  if (spacer.fontName === run.fontName && spacer.width >= fontSize * 4 && gap >= fontSize * .85 && gap <= spacer.width * .3 &&
    unspacedCjk.test([...(previous.str ?? '')].at(-1) ?? '') && unspacedCjk.test(run.str[0] ?? '')) return 'separate';
  return supported ? 'positioned' : null;
}

/** PDF.js TextItems in original order, with unrotated PDF user-space bounds. */
export function normalizeNativeItems(itemsOrTextContent) {
  const items = Array.isArray(itemsOrTextContent) ? itemsOrTextContent : itemsOrTextContent?.items ?? [];
  const styles = itemsOrTextContent?.styles ?? {};
  const native = [];
  const tags = [];
  const seen = new Map();
  items.forEach((item, sourceIndex) => {
    if (!item) return;
    if (item.type === 'beginMarkedContent' || item.type === 'beginMarkedContentProps') {
      tags.push({ id: item.id, tag: item.tag });
      return;
    }
    if (item.type === 'endMarkedContent') {
      tags.pop();
      return;
    }
    if (typeof item.str !== 'string' || !item.transform || item.transform.length !== 6) return;
    const rawText = item.scanReading ? item.scanReading.text : cleanText(item.str);
    const text = rawText.trim();
    if (!text || !Array.from(item.transform).every(Number.isFinite)) return;
    const [a, b, c, d, x, y] = item.transform;
    const style = styles[item.fontName] ?? {};
    const vertical = item.dir === 'ttb' || style.vertical === true;
    const fontSize = Math.hypot(c, d) || Math.hypot(a, b) || Math.abs(item.height) || 1;
    const angle = Math.atan2(b, a);
    const advanceX = vertical ? Math.sin(angle) : Math.cos(angle);
    const advanceY = vertical ? -Math.cos(angle) : Math.sin(angle);
    const advance = Math.abs(vertical ? item.height : item.width) || fontSize * [...text].length * 0.5;
    const ascent = Number.isFinite(style.ascent) ? Math.abs(style.ascent) : 0.82;
    const descent = Number.isFinite(style.descent) ? Math.abs(style.descent) : 0.2;
    // Preserve the corner operations, including the sign of zero advances.
    const lower = -descent * fontSize;
    const upper = ascent * fontSize;
    const startX = x + 0 * advanceX;
    const startY = y + 0 * advanceY;
    const endX = x + advance * advanceX;
    const endY = y + advance * advanceY;
    const lowerX = lower * advanceY;
    const upperX = upper * advanceY;
    const lowerY = lower * advanceX;
    const upperY = upper * advanceX;
    const direction = vertical ? 'ttb' : item.dir === 'rtl' ? 'rtl' : 'ltr';
    const x1 = startX - lowerX, x2 = startX - upperX, x3 = endX - lowerX, x4 = endX - upperX;
    const y1 = startY + lowerY, y2 = startY + upperY, y3 = endY + lowerY, y4 = endY + upperY;
    const left = Math.min(x1, x2, x3, x4), right = Math.max(x1, x2, x3, x4);
    const bottom = Math.min(y1, y2, y3, y4), top = Math.max(y1, y2, y3, y4);
    const bounds = [left, bottom, right, top];
    const key = `${direction}|${text}|${Math.round(left * 4)}:${Math.round(bottom * 4)}:${Math.round(right * 4)}:${Math.round(top * 4)}`;
    if (seen.has(key)) {
      seen.get(key).sourceIndices.push(sourceIndex);
      return;
    }
    const spacer = spacerBefore(items, sourceIndex, x, y, fontSize);
    const run = {
      text, rawText: spacer === 'word' ? ' ' + rawText : rawText, separateBefore: spacer === 'separate',
      positionedSpace: spacer === 'word' || spacer === 'positioned',
      scanReading: item.scanReading,
      sourceIndex, sourceIndices: [sourceIndex], bounds, fontSize, direction, angle, x, y,
      hasEOL: Boolean(item.hasEOL), fontName: item.fontName, baseline: vertical ? x : y,
      markedContentId: tags.findLast(tag => tag.id)?.id, artifact: tags.some(tag => tag.tag === 'Artifact'),
      suspect: tags.some(tag => tag.tag === 'Suspect'),
      kind: 'text',
    };
    native.push(run);
    seen.set(key, run);
  });
  return native;
}

function horizontalOrder(a, b) {
  return b.y - a.y || a.bounds[0] - b.bounds[0] || a.sourceIndex - b.sourceIndex;
}

function dominantDirection(items) {
  let rtl = 0;
  let ltr = 0;
  for (const item of items) {
    if (item.direction === 'rtl') rtl += item.text.length;
    else if (item.direction === 'ltr') ltr += item.text.length;
  }
  return rtl > ltr ? 'rtl' : 'ltr';
}

function gapBetween(a, b) {
  return Math.max(a.bounds[0] - b.bounds[2], b.bounds[0] - a.bounds[2], 0);
}

function leadingNote(item, rows, fontSize, noteBand) {
  if (item.y >= noteBand || !/^\d{1,3}$/u.test(item.text)) return null;
  return rows.find(row => row.baseline < item.y && item.y - row.baseline <= fontSize * .72 &&
    row.items.some(run => run.fontSize >= item.fontSize * 1.18 && run.x > item.bounds[2] &&
      run.x - item.bounds[2] <= fontSize * .75 && /^[《〈「\[]/u.test(run.text) &&
      row.items.every(other => other === run || other.x >= run.x)));
}

function attachScripts(rows, fontSize, noteBand) {
  const byBaseline = rows.filter(row => row.items.some(item => item.fontSize >= 0.79 * fontSize));
  for (const row of rows) {
    row.items = row.items.filter(item => {
      if (Number.isFinite(item.scriptShift)) return true;
      const bracketedReference = /^\[\d{1,3}\]$/u.test(item.text);
      if (item.fontSize >= 0.79 * fontSize || (!bracketedReference && !/^[\d+−–=*†‡⁰¹²³⁴⁵⁶⁷⁸⁹]+$/u.test(item.text))) return true;
      const note = leadingNote(item, rows, fontSize, noteBand);
      if (note) {
        note.items.push({ ...item, scriptShift: item.y - note.baseline });
        return false;
      }
      const nearby = byBaseline.filter(target => target !== row && Math.abs(target.baseline - item.y) <= 0.9 * fontSize &&
        (!bracketedReference || target.baseline < item.y) &&
        target.items.some(candidate => candidate.fontSize >= 0.79 * fontSize && gapBetween(candidate, item) <= 0.9 * fontSize));
      const closest = nearby.sort((a, b) => Math.abs(a.baseline - item.y) - Math.abs(b.baseline - item.y))[0];
      if (!closest) return true;
      closest.items.push({ ...item, scriptShift: item.y - closest.baseline });
      return false;
    });
  }
}

function scriptPieces(items, fontSize) {
  const consumed = new Set();
  const pieces = [];
  for (const item of items) {
    if (consumed.has(item.sourceIndex)) continue;
    const fractionHalf = item.scriptShift > 0.29 * fontSize && /^\d+$/u.test(item.text);
    const denominator = fractionHalf && items.find(other => !consumed.has(other.sourceIndex) &&
      other.scriptShift < -0.2 * fontSize && /^\d+$/u.test(other.text) &&
      Math.abs(item.bounds[0] + item.bounds[2] - other.bounds[0] - other.bounds[2]) <= 0.72 * fontSize);
    if (denominator) {
      consumed.add(denominator.sourceIndex);
      pieces.push({ ...item, text: `${item.text}/${denominator.text}`, rawText: `${item.text}/${denominator.text}`,
        kind: 'fraction', bounds: union([item.bounds, denominator.bounds]),
        sourceIndices: [...item.sourceIndices, ...denominator.sourceIndices] });
    } else if (item.scriptShift < -0.2 * fontSize && /^\d+$/u.test(item.text) && items.some(other =>
      other.scriptShift > 0.29 * fontSize && /^\d+$/u.test(other.text) &&
      Math.abs(item.bounds[0] + item.bounds[2] - other.bounds[0] - other.bounds[2]) <= 0.72 * fontSize)) {
      // The raised component emits the fraction, even if the denominator sorts first.
      continue;
    } else if (item.scriptShift > 0.17 * fontSize) {
      pieces.push({ ...item, kind: 'superscript', text: item.text.replace(/\d/gu, digit => superscriptDigits[Number(digit)]) });
    } else {
      pieces.push(item);
    }
  }
  return pieces;
}

function inlineSeparator(left, right, direction) {
  if (right.scanReading?.anchor === left.sourceIndex) return right.scanReading.sep;
  if (right.text === '。' && scanLocator.test(left.text) && /\p{Script=Latin}\)$/u.test(left.text) &&
    gapBetween(left, right) >= Math.min(left.fontSize, right.fontSize) * .16) return ' ';
  if (right.text === '。' && /^[A-Z]\d{1,2}$/u.test(left.text) && gapBetween(left, right) >= left.fontSize * .19) return ' ';
  if (/\p{Script=Latin}{3,}\.$/u.test(left.text) && /^\p{Script=Han}{3}/u.test(right.text) &&
    gapBetween(left, right) <= Math.min(left.fontSize, right.fontSize) * .3) return '';
  if (/\[\p{Script=Latin}+\]$/u.test(left.text) && /^(?:\.{3}|…)$/u.test(right.text) &&
    gapBetween(left, right) >= Math.min(left.fontSize, right.fontSize) * .23) return ' ';
  if (right.kind === 'superscript') return '';
  if (/^[\p{Pe},.;:!?，。！？、：；％%]/u.test(right.text) || /[\p{Ps}“‘]$/u.test(left.text)) return '';
  const explicitSpace = /^\s/u.test(right.rawText) || /\s$/u.test(left.rawText);
  const last = [...left.text].at(-1) ?? '';
  const first = [...right.text][0] ?? '';
  const size = Math.min(left.fontSize, right.fontSize);
  const gap = gapBetween(left, right);
  if (unspacedCjk.test(last) && unspacedCjk.test(first)) {
    return explicitSpace && gap >= size * .85 ? ' ' : '';
  }
  if (explicitSpace) return ' ';
  if (direction === 'ttb') return '';
  const compactBoundary = (unspacedCjk.test(last) && (cjkOpener.test(first) || /[\p{Script=Latin}\p{N}]/u.test(first))) ||
    (unspacedCjk.test(first) && (cjkCloser.test(last) || last === ':'));
  return gap >= Math.max(1, size * (compactBoundary ? .72 : .16)) ? ' ' : '';
}

function lineFrom(items, baseline, direction, { pageFields = false } = {}) {
  const fontSize = median(items.map(item => item.fontSize), 1);
  let pieces = scriptPieces(items, fontSize);
  // PDF.js supplies the logical string of each directional run. Use geometry for run order.
  pieces.sort((a, b) => {
    if (direction === 'ttb') return b.y - a.y || a.sourceIndex - b.sourceIndex;
    if (direction === 'rtl') return b.bounds[2] - a.bounds[2] || a.sourceIndex - b.sourceIndex;
    return a.bounds[0] - b.bounds[0] || a.sourceIndex - b.sourceIndex;
  });
  if (direction === 'rtl') {
    for (let from = 0; from < pieces.length; from++) {
      if (pieces[from].direction !== 'ltr') continue;
      let to = from + 1;
      while (to < pieces.length && pieces[to].direction === 'ltr') to++;
      pieces.splice(from, to - from, ...pieces.slice(from, to).reverse());
      from = to - 1;
    }
  }
  pieces = pieces.map((item, index) => {
    const previous = pieces[index - 1];
    const fieldDelimiter = pageFields && previous && pageField.test(previous.text) && item.text === '、' &&
      gapBetween(previous, item) > previous.fontSize * .12;
    const radical = detachedRadicals.get(item.text);
    const next = pieces[index + 1];
    const followsHan = previous && /\p{Script=Han}$/u.test(previous.text) && gapBetween(previous, item) <= item.fontSize * .25;
    const leadsHan = next && /^\p{Script=Han}/u.test(next.text) && gapBetween(item, next) <= item.fontSize * .25;
    const text = radical && (followsHan || leadsHan) ? radical : item.text;
    return { ...item, text, separator: fieldDelimiter ? ' ' : index ? inlineSeparator(previous, item, direction) : '' };
  });
  const text = pieces.map(item => item.separator + item.text).join('');
  return { text, direction, baseline, fontSize, bounds: union(pieces.map(item => item.bounds)), pieces,
    sourceIndices: pieces.flatMap(item => item.sourceIndices), artifact: pieces.every(item => item.artifact) };
}

function threeLineDropCaps(rows, bodySize) {
  const capitals = new Set();
  const continuations = new Set();
  for (let index = 2; index < rows.length; index++) {
    const row = rows[index];
    const bigLetter = row.items.find(item => item.fontSize >= bodySize * 2.8 && /^[A-Z]$/u.test(item.text));
    if (!bigLetter) continue;
    const [, bottom, right, top] = bigLetter.bounds;
    const adjacent = candidate => candidate.items.find(item => item !== bigLetter && item.fontSize <= bodySize * 1.3 &&
      Math.abs(item.bounds[0] - right) <= bodySize * .35 && item.bounds[2] - item.bounds[0] > bodySize * 12);
    const body = adjacent(row);
    const prior = adjacent(rows[index - 1]);
    const opening = adjacent(rows[index - 2]);
    if (!body || !prior || !opening || opening.y > top + bodySize * .2 || body.y < bottom - bodySize * .2 ||
      !/^[A-Z]/u.test(body.text) || !/^\p{Ll}/u.test(opening.text) || !/[.!?]$/u.test(prior.text)) continue;
    capitals.add(bigLetter);
    continuations.add(rows[index - 1]);
  }
  return { capitals, continuations };
}

function narrowProseGutter(rows, view, fontSize) {
  const pageWidth = view[2] - view[0];
  if (rows.length < 10 || pageWidth < fontSize * 26) return null;
  const minimumSupport = 9;
  let possiblePairs = 0;
  for (const row of rows) {
    if (row.items.length > 1 && ++possiblePairs === minimumSupport) break;
  }
  if (possiblePairs < minimumSupport) return null;
  const countScript = (items, script) => items.reduce((count, item) => count + (item.text.match(script)?.length ?? 0), 0);
  const han = /\p{Script=Han}/gu;
  const latin = /\p{Script=Latin}/gu;
  const hanRows = rows.filter(row => countScript(row.items, han) >= 22);
  const latinColumns = hanRows.length < 10;
  const prose = latinColumns ? rows.filter(row => countScript(row.items, latin) >= 22) : hanRows;
  if (prose.length < 10) return null;
  const center = (view[0] + view[2]) / 2;
  const minimumGap = fontSize * (latinColumns ? 1.2 : 1.4);
  const required = Math.max(minimumSupport, prose.length * (latinColumns ? .60 : .64));
  // Single-run rows still contribute to the support threshold, but cannot span a cut.
  const pairedRows = prose.filter(row => row.items.length > 1);
  if (pairedRows.length < required) return null;
  let gutter = null;
  let strongest = 0;
  let firstPairedBaseline;
  for (let point = 35; point <= 65; point++) {
    const x = view[0] + pageWidth * point / 100;
    let support = 0;
    let firstPair;
    for (const row of pairedRows) {
      let leftCount = 0, rightCount = 0;
      let leftStart = Infinity, leftEnd = -Infinity, rightStart = Infinity, rightEnd = -Infinity;
      for (const item of row.items) {
        const start = item.bounds[0], end = item.bounds[2];
        if (end <= x) {
          leftCount++;
          leftStart = Math.min(leftStart, start);
          leftEnd = Math.max(leftEnd, end);
        }
        if (start >= x) {
          rightCount++;
          rightStart = Math.min(rightStart, start);
          rightEnd = Math.max(rightEnd, end);
        }
      }
      if (!leftCount || !rightCount || leftCount + rightCount !== row.items.length) continue;
      if (Math.min(leftEnd - leftStart, rightEnd - rightStart) < pageWidth * .19 || rightStart - leftEnd < minimumGap) continue;
      // A column of numeric locator fields is not another prose column.
      if (latinColumns && (countScript(row.items.filter(item => item.bounds[2] <= x), latin) < 12 ||
        countScript(row.items.filter(item => item.bounds[0] >= x), latin) < 12)) continue;
      support++;
      firstPair ??= row.baseline;
    }
    const centered = latinColumns && gutter !== null && support === strongest && Math.abs(x - center) < Math.abs(gutter - center);
    if (support >= required && (support > strongest || centered)) {
      gutter = x;
      strongest = support;
      firstPairedBaseline = firstPair;
    }
  }
  if (gutter === null) return null;
  return { cut: gutter, ...(latinColumns ? { leadingBaseline: firstPairedBaseline + fontSize * 1.8 } : {}) };
}

function buildHorizontalLines(items, view, { split = true } = {}) {
  const rows = [];
  const lowerBand = view[1] + (view[3] - view[1]) * 0.24;
  const proseSizes = items.filter(item => item.y > lowerBand && /\p{L}{2}/u.test(item.text)).map(item => item.fontSize);
  const fontSize = median(proseSizes, median(items.map(item => item.fontSize), 12));
  for (const item of [...items].sort(horizontalOrder)) {
    const last = rows.at(-1);
    const tolerance = Math.max(0.8, Math.min(last?.fontSize ?? fontSize, item.fontSize) * 0.18);
    if (last && Math.abs(last.baseline - item.y) <= tolerance) {
      last.items.push(item);
    } else {
      rows.push({ baseline: item.y, fontSize: item.fontSize, items: [item] });
    }
  }
  attachScripts(rows, fontSize, split ? lowerBand : -Infinity);
  const gutter = split ? narrowProseGutter(rows, view, fontSize) : null;
  const dropCaps = split ? threeLineDropCaps(rows, fontSize) : null;
  const pageWidth = view[2] - view[0];
  const maxInlineGap = Math.max(fontSize * 2.35, pageWidth * 0.035);
  const footerBand = view[1] + (view[3] - view[1]) * .075;
  const headerBand = view[3] - (view[3] - view[1]) * .1;
  const marginItems = new Map();
  if (split) {
    const candidates = items.filter(item => item.direction === 'ltr' && item.bounds[2] - item.bounds[0] <= item.fontSize * 1.6 &&
      /^[A-Za-z0-9_'"°£-]{1,4}$/u.test(item.text));
    for (const side of ['left', 'right']) {
      const edge = side === 'left' ? 2 : 0;
      const margin = candidates.filter(item => side === 'left' ? item.bounds[edge] <= view[0] + pageWidth * .13 :
        item.bounds[edge] >= view[0] + pageWidth * .87);
      const anchor = median(margin.map(item => item.bounds[edge]));
      const aligned = margin.filter(item => Math.abs(item.bounds[edge] - anchor) < fontSize * 1.3);
      if (aligned.length >= 4) for (const item of aligned) marginItems.set(item, side);
    }
  }
  const lines = rows.flatMap(row => {
    const segments = [];
    const sorted = [...row.items].sort((a, b) => a.bounds[0] - b.bounds[0] || a.sourceIndex - b.sourceIndex);
    const smallNote = row.baseline < lowerBand && median(sorted.map(item => item.fontSize)) <= fontSize * .97;
    const numberedReferences = smallNote && sorted.some((item, index) => item.suspect && editionField.test(item.text) &&
      pageField.test(sorted[index + 1]?.text ?? '') && sorted[index + 2]?.text === '、');
    const pageList = smallNote && sorted.length === 3 && pageField.test(sorted[0].text) && sorted[1].text === '、' && /^\d{1,4}\s*页[。.]?$/u.test(sorted[2].text);
    const runningTitle = split && row.baseline > headerBand && sorted.length === 2 &&
      pageField.test(sorted[0].text.replace(/\s/gu, '')) && /^(?:[A-Z][\s\S]{9,}|\p{Script=Han}{5})/u.test(sorted[1].text) &&
      gapBetween(sorted[0], sorted[1]) >= sorted[0].fontSize * .82;
    let citationStart;
    const marginStarts = new Set();
    let rightEdge = -Infinity;
    for (const [index, item] of sorted.entries()) {
      const gap = item.bounds[0] - rightEdge;
      const previous = segments.at(-1)?.at(-1);
      const next = sorted[index + 1];
      const separateDropCap = dropCaps?.capitals.has(item) || dropCaps?.capitals.has(previous);
      const headerField = previous?.suspect && item.suspect && item.y > headerBand && gap >= item.fontSize * .55;
      const splitCitation = smallNote && previous?.suspect && item.suspect && gap >= item.fontSize * .48 &&
        /[:：]$/u.test(previous.text) && /^[（(]\p{Script=Han}/u.test(item.text);
      const editionOrPage = numberedReferences && item.suspect && gap >= item.fontSize * .26 &&
        (editionField.test(item.text) || (pageField.test(item.text) && /第$/u.test(previous?.text ?? '')));
      const lastPageOfList = pageList && item === sorted[2] && gap >= item.fontSize * .5;
      const margin = marginItems.get(item);
      // An aligned running margin can sit close to fully justified prose, but it still has a visible gutter.
      const leftGap = next ? next.bounds[0] - item.bounds[2] : Infinity;
      const marginNote = (margin === 'right' && (!previous || (rightEdge - sorted[0].bounds[0] >= pageWidth * .45 && gap >= fontSize * .6))) ||
        (margin === 'left' && (!next || (leftGap >= fontSize * .6 && sorted.at(-1).bounds[2] - next.bounds[0] >= pageWidth * .45) ||
          (leftGap >= fontSize * 1.55 && !/^\d/u.test(item.text))));
      const separateFolio = previous && item.y < footerBand && item.bounds[0] >= view[0] + pageWidth * .72 &&
        pageNumberText.test(item.text) && item.fontSize >= previous.fontSize * 1.25 && gap >= previous.fontSize * 2.35;
      const crossesGutter = gutter !== null && rightEdge <= gutter.cut && item.bounds[0] >= gutter.cut;
      if (!segments.length || (split && (gap > maxInlineGap || crossesGutter || separateFolio || item.separateBefore ||
        headerField || splitCitation || editionOrPage || lastPageOfList || marginNote || marginStarts.has(previous) || runningTitle || separateDropCap))) segments.push([]);
      if (split && splitCitation) citationStart = item;
      if (marginNote) marginStarts.add(item);
      segments.at(-1).push(item);
      rightEdge = Math.max(rightEdge, item.bounds[2]);
    }
    return segments.map(segment => {
      const line = lineFrom(segment, row.baseline, dominantDirection(segment), { pageFields: numberedReferences || pageList });
      if (runningTitle) {
        line.runningTitle = true;
        if (segment[0] === sorted[0]) line.pieces[0].text = line.text = line.text.replace(/\s/gu, '');
      }
      if (segment[0] === citationStart) line.flowLeft = sorted[0].bounds[0];
      if (marginStarts.has(segment[0]) && segment.length === 1) line.marginNote = true;
      if (dropCaps?.capitals.has(segment[0])) line.dropCap = true;
      if (dropCaps?.continuations.has(row) && segment[0] === sorted[0]) line.dropCapContinuation = true;
      if (segment.length === 1 && Math.abs(segment[0].angle) > .35 && Math.abs(segment[0].angle) < 1.18) line.diagonal = true;
      return line;
    });
  });
  return { lines, gutter };
}

function verticalTracks(items, amount) {
  const tracks = [];
  for (const item of [...items].sort((a, b) => b.x - a.x || b.y - a.y)) {
    const last = tracks.at(-1);
    if (last && Math.abs(last.x - item.x) <= amount) last.items.push(item);
    else tracks.push({ x: item.x, items: [item] });
  }
  return tracks;
}

function inferVerticalItems(items, view, tableRegions, explicit) {
  const candidates = items.filter(item => item.direction !== 'ttb' && [...item.text].length === 1 && cjk.test(item.text) &&
    !tableRegions.some(table => inside(item.bounds, table.bounds)));
  const size = median(candidates.map(item => item.fontSize), 12);
  const tracks = verticalTracks(candidates, Math.max(1, size * 0.23)).map(track => ({
    ...track, bounds: union(track.items.map(item => item.bounds)),
  })).filter(track => {
    if (track.items.length < (explicit ? 3 : 4)) return false;
    const positions = track.items.map(item => item.y).sort((a, b) => b - a);
    const gaps = positions.slice(1).map((position, index) => positions[index] - position);
    return gaps.every(gap => gap >= size * 0.68 && gap <= size * 2) && track.bounds[3] - track.bounds[1] <= (view[3] - view[1]) * 0.95;
  });
  const found = new Set();
  for (const track of tracks) {
    const peers = tracks.filter(other => {
      const shared = Math.min(track.bounds[3], other.bounds[3]) - Math.max(track.bounds[1], other.bounds[1]);
      return shared >= Math.min(track.bounds[3] - track.bounds[1], other.bounds[3] - other.bounds[1]) * 0.72;
    });
    const spread = Math.max(...peers.map(peer => peer.x)) - Math.min(...peers.map(peer => peer.x));
    const separated = spread / Math.max(1, peers.length - 1) >= size * 1.12;
    if (explicit || (peers.length >= 3 && separated)) track.items.forEach(item => found.add(item.sourceIndex));
  }
  return found;
}

function buildVerticalLines(items) {
  const size = median(items.map(item => item.fontSize), 12);
  return verticalTracks(items, Math.max(1, size * 0.3)).flatMap(track => {
    const segments = [];
    let last;
    for (const item of [...track.items].sort((a, b) => b.y - a.y)) {
      if (!last || last.bounds[1] - item.bounds[3] > size * 2.25) segments.push([]);
      segments.at(-1).push(item);
      last = item;
    }
    return segments.map(segment => lineFrom(segment, track.x, 'ttb'));
  });
}

function furnitureKey(line, view) {
  const height = view[3] - view[1];
  const width = view[2] - view[0];
  if (!(height > 0 && width > 0) || line.direction === 'ttb' || line.runningTitle) return null;
  const centerY = (line.bounds[1] + line.bounds[3]) / 2;
  const edge = (view[3] - centerY) / height < 0.085 ? 'header' : (centerY - view[1]) / height < 0.085 ? 'footer' : null;
  if (!edge || line.text.length > 140) return null;
  const centerX = (line.bounds[0] + line.bounds[2]) / 2;
  const alignment = (centerX - view[0]) / width;
  const position = alignment < 0.31 ? 'left' : alignment > 0.69 ? 'right' : 'center';
  const text = pageNumberText.test(line.text) ? '#page-number' : line.text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
  return { edge, key: `${edge}:${position}:${text}` };
}

function isPrintedRunningTitle(text) {
  return /^第\s*(?:\d{1,3}|[一二三四五六七八九十]+)\s*章/u.test(text) ||
    /^\d{1,5}\s+(?:\p{L}{2}|[A-Z]\s+\p{Lu}\p{Ll}{2})/u.test(text) || /\p{L}\s+\d{2,5}$/u.test(text) ||
    (/^[\p{Lu}\p{P}\p{N} ]{24,}$/u.test(text) && /\p{Lu}{3} \p{Lu}{3}/u.test(text));
}

/** Finds matching margin lines on distinct pages. Each page can provide items, textContent or an analyzePage result. */
export function detectRepeatedFurniture(pages, { minimumPages = 2, minimumFraction = 0.5 } = {}) {
  const occurrences = new Map();
  pages.forEach((page, index) => {
    const native = normalizeNativeItems(page.textContent ?? page.items ?? []);
    const view = viewOf(page, native);
    const lines = page.lines ?? buildHorizontalLines(native.filter(item => item.direction !== 'ttb'), view).lines;
    const id = page.pageNumber ?? index;
    for (const line of lines) {
      const match = furnitureKey(line, view);
      if (!match) continue;
      if (!occurrences.has(match.key)) occurrences.set(match.key, new Set());
      occurrences.get(match.key).add(id);
    }
  });
  const minimum = Math.max(minimumPages, Math.ceil(pages.length * minimumFraction));
  return new Set([...occurrences].filter(([, pagesFound]) => pagesFound.size >= minimum).map(([key]) => key));
}

function isPrintedFolio(line, match, ordered, view, bodySize, repeatedFurniture) {
  const text = line.text.normalize('NFKC');
  const roman = romanFolio.test(text);
  if (line.diagonal || line.marginNote || (!pageNumberText.test(text) && !roman)) return false;
  if (line.runningTitle || (match && (line.artifact || repeatedFurniture?.has(match.key)))) return true;
  if (!match || text.includes('/') || line.fontSize > bodySize || !line.pieces.every(piece => piece.kind === 'text')) return false;
  if (roman && match.edge === 'header' && line.fontSize >= bodySize * .92) return false;
  const width = view[2] - view[0];
  const center = ((line.bounds[0] + line.bounds[2]) / 2 - view[0]) / width;
  if (line.bounds[2] - line.bounds[0] > width * .085 ||
      (Math.abs(center - .5) > .11 && center > .28 && center < .72)) return false;

  const prose = ordered.filter(other => !furnitureKey(other, view) && !other.artifact &&
    other.fontSize >= bodySize * .8 && /\p{L}{4}/u.test(other.text));
  if (prose.length < 2) return false;
  const closest = match.edge === 'header' ? prose[0] : prose.at(-1);
  const distance = match.edge === 'header' ? line.bounds[1] - closest.bounds[3] : closest.bounds[1] - line.bounds[3];
  return distance >= Math.max(bodySize * 1.15, (view[3] - view[1]) * .022);
}

function noteMarker(text) {
  return text.normalize('NFKC').replace(/^\[(\d{1,3})\]$/u, '$1');
}

function noteLabel(text) {
  return /^(?:\[(\d{1,3})\]|(\d{1,3})(?!\d)(?=$|[\s.)、]|\p{L})|([*†‡※]))/u
    .exec(text.trimStart().normalize('NFKC'))?.slice(1).find(Boolean);
}

function hangingNoteLead(line, previous, bodySize, references) {
  const [marker, first] = line.pieces;
  return first && /^\d{1,3}$/u.test(marker.text) && references.has(marker.text) &&
    marker.fontSize <= first.fontSize * .8 && gapBetween(marker, first) >= first.fontSize * .5 &&
    previous?.baseline - line.baseline >= bodySize * 1.8 && /\p{L}{4}/u.test(line.text);
}

function contentsDestinations(lines, view, bodySize) {
  const numeric = /^\d{1,5}$/u;
  const titled = lines.some(line => /^(?:目\s*[录錄次]|(?:table\s+of\s+)?contents|inhaltsverzeichnis)$/iu.test(line.text));
  if (!titled && !lines.some(line => line.marginNote && numeric.test(line.text))) return new Set();
  const width = view[2] - view[0];
  const columnStart = view[0] + width * .84;
  const candidates = [];
  let section;
  let label;
  for (const line of lines) {
    const entry = /^(\d{1,3})[.．)）、][ \t]*(?=\p{L})/u.exec(line.text)?.[1];
    if (entry) section = Number(entry);
    if (/\p{L}{4}/u.test(line.text) && !romanFolio.test(line.text)) label = line;
    const text = line.text.normalize('NFKC');
    const page = numeric.test(text) ? Number(text) : undefined;
    const locator = page !== undefined || (titled && romanFolio.test(text));
    const edge = line.bounds[titled ? 2 : 0];
    if (label && locator && edge >= columnStart && line.bounds[0] - label.bounds[2] >= bodySize * .55 &&
        Math.abs(label.baseline - line.baseline) <= bodySize * .3) {
      candidates.push({ line, section, page });
    }
  }
  const right = median(candidates.map(({ line }) => line.bounds[2]));
  const column = candidates.filter(({ line }) => Math.abs(right - line.bounds[2]) <= bodySize * .8);
  const firstArabic = column.findIndex(({ page }) => page !== undefined);
  const arabic = firstArabic < 0 ? [] : column.slice(firstArabic);
  if (column.length < 3 || arabic.some(({ page }, index) => page === undefined || (index > 0 && arabic[index - 1].page > page))) return new Set();
  // Continued contents pages can share the same numbered entry sequence without repeating their title.
  const continued = column.length >= 4 && column.every(({ section, page }, index) =>
    section > 0 && section < page && (!index || section === column[index - 1].section + 1));
  return new Set(titled || continued ? column.map(({ line }) => line) : []);
}

function classifyHorizontal(lines, view, bodySize, options) {
  const height = view[3] - view[1];
  const width = view[2] - view[0];
  const ordered = [...lines].sort((a, b) => b.baseline - a.baseline || a.bounds[0] - b.bounds[0]);
  const destinations = contentsDestinations(ordered, view, bodySize);
  const references = new Set(ordered.filter(line => line.baseline - view[1] >= height * .24)
    .flatMap(line => line.pieces.filter(piece => piece.kind === 'superscript').map(piece => noteMarker(piece.text))));
  let previous;
  for (const line of ordered) {
    const match = furnitureKey(line, view);
    const bottomFraction = (line.baseline - view[1]) / height;
    const noteZone = bottomFraction >= 0 && bottomFraction < 0.24;
    const small = line.fontSize <= bodySize * 0.88;
    const listed = listStart.test(line.text) || chineseListStart.test(line.text);
    const gap = previous ? previous.baseline - line.baseline : Infinity;
    const bodyList = listed && gap > 0 && gap < bodySize * 1.65 &&
      Math.abs(previous.bounds[0] - line.bounds[0]) < bodySize * 1.8 && !references.has(noteLabel(line.text)) &&
      (previous.type === 'list-item' || (previous.type === 'paragraph' && /[:：]$/u.test(previous.text)));
    if (destinations.has(line)) {
      line.type = 'toc-destination';
      line.reason = 'Aligned page reference beside a contents entry';
    } else if (isPrintedFolio(line, match, ordered, view, bodySize, options.repeatedFurniture)) {
      line.type = 'folio';
      line.reason = 'Isolated printed page number at the page edge';
    } else if (match && options.repeatedFurniture?.has(match.key)) {
      line.type = match.edge;
      line.reason = 'Repeated at the same page margin';
    } else if (line.artifact && match) {
      line.type = match.edge;
      line.reason = 'PDF marked content identifies a page artifact';
    } else if (line.marginNote) {
      line.type = 'margin-note';
      line.reason = 'Small annotation in an aligned margin track';
    } else if (captionStart.test(line.text) && line.text.length < 220 && (small || line.fontSize <= bodySize * 1.05)) {
      line.type = 'caption';
      line.reason = 'Caption label and supporting text size';
    } else if (noteZone && small && !bodyList && (noteStart.test(line.text) || hangingNoteLead(line, previous, bodySize, references) ||
        (previous?.type === 'footnote' && gap < bodySize * 1.45 && Math.abs(previous.bounds[0] - line.bounds[0]) < bodySize * 2))) {
      line.type = 'footnote';
      line.reason = 'Small note text near the bottom of the page';
    } else if (listed) {
      line.type = 'list-item';
      line.reason = 'List marker';
    } else if (line.fontSize > bodySize * 1.24 && line.text.length < 130 && line.bounds[2] - line.bounds[0] < width * 0.96) {
      line.type = 'heading';
      line.reason = 'Section-sized text';
    } else {
      line.type = 'paragraph';
      line.reason = 'Body text';
    }
    previous = line;
  }
}

function lineOrder(a, b, direction) {
  const across = direction === 'rtl' ? b.bounds[2] - a.bounds[2] : a.bounds[0] - b.bounds[0];
  if (a.diagonal || b.diagonal) return (b.bounds[1] + b.bounds[3] - a.bounds[1] - a.bounds[3]) / 2 || across;
  const difference = b.baseline - a.baseline;
  if (Math.abs(difference) <= Math.min(a.fontSize, b.fontSize) * .32 &&
    (a.bounds[2] <= b.bounds[0] || b.bounds[2] <= a.bounds[0]) &&
    (pageNumberText.test(a.text) || pageNumberText.test(b.text))) return across;
  return difference || across;
}

function columnCut(lines, bodySize) {
  const body = lines.filter(line => (line.type === 'paragraph' || line.type === 'list-item') && line.text.length > 5)
    .sort((a, b) => b.baseline - a.baseline);
  if (body.length < 6) return null;
  const minGutter = bodySize * 2.25;
  const candidates = new Set();
  for (let index = 0; index < body.length; index++) {
    for (let other = index + 1; other < body.length; other++) {
      if (body[index].baseline - body[other].baseline > bodySize * 1.25) break;
      const left = body[index].bounds[0] < body[other].bounds[0] ? body[index] : body[other];
      const right = left === body[index] ? body[other] : body[index];
      if (right.bounds[0] - left.bounds[2] < minGutter) continue;
      candidates.add(Math.round((left.bounds[2] + right.bounds[0]) / 4) * 2);
    }
  }
  let winner = null;
  for (const cut of candidates) {
    const left = body.filter(line => line.bounds[2] <= cut);
    const right = body.filter(line => line.bounds[0] >= cut);
    if (left.length < 3 || right.length < 3) continue;
    let matches = 0;
    let leftIndex = 0;
    let rightIndex = 0;
    while (leftIndex < left.length && rightIndex < right.length) {
      const first = left[leftIndex];
      const second = right[rightIndex];
      const distance = first.baseline - second.baseline;
      if (Math.abs(distance) <= bodySize * 1.25) {
        if (second.bounds[0] - first.bounds[2] >= minGutter) matches++;
        leftIndex++;
        rightIndex++;
      } else if (distance > 0) leftIndex++;
      else rightIndex++;
    }
    const crossing = body.length - left.length - right.length;
    if (matches < 3) continue;
    const score = matches - crossing * 0.2;
    if (!winner || score > winner.score) winner = { cut, score };
  }
  return winner;
}

function orderHorizontal(lines, bodySize, options, depth = 0, gutter = null) {
  const ordinary = lines.filter(line => line.type === 'paragraph').flatMap(line => line.pieces);
  const preference = options.direction;
  const direction = preference === 'ltr' || preference === 'rtl' ? preference :
    dominantDirection(ordinary.length ? ordinary : lines.flatMap(line => line.pieces));
  const ordered = [...lines].sort((a, b) => lineOrder(a, b, direction));
  if (depth >= 4 || options.readingOrder === 'single-column') return ordered.map(line => ({ line, group: '' }));
  const winner = gutter ?? columnCut(lines, bodySize);
  if (!winner) return ordered.map(line => ({ line, group: '' }));
  const { cut, leadingBaseline } = winner;
  const result = [];
  let section = [];
  let index = 0;
  const flush = () => {
    if (!section.length) return;
    const left = section.filter(line => line.bounds[2] <= cut);
    const right = section.filter(line => line.bounds[0] >= cut && !left.includes(line));
    const columns = direction === 'rtl' ? [right, left] : [left, right];
    columns.forEach((column, columnIndex) => {
      for (const item of orderHorizontal(column, bodySize, options, depth + 1)) {
        result.push({ line: item.line, group: `${index}/${columnIndex}/${item.group}` });
      }
    });
    section = [];
    index++;
  };
  for (const line of ordered) {
    if ((leadingBaseline !== undefined && line.baseline > leadingBaseline) ||
      (line.bounds[0] < cut && line.bounds[2] > cut)) {
      flush();
      result.push({ line, group: `/${index++}` });
    } else {
      section.push(line);
    }
  }
  flush();
  return result;
}

function sortedCuts(values) {
  return [...new Set((values ?? []).filter(Number.isFinite))].sort((a, b) => a - b);
}

const identityMatrix = [1, 0, 0, 1, 0, 0];

function toPagePoint(matrix, point) {
  const [a, b, c, d, e, f] = matrix;
  return [a * point[0] + c * point[1] + e, b * point[0] + d * point[1] + f];
}

function joinMatrices(first, second) {
  const xAxis = toPagePoint(first, [second[0], second[1]]);
  const yAxis = toPagePoint(first, [second[2], second[3]]);
  return [xAxis[0] - first[4], xAxis[1] - first[5], yAxis[0] - first[4], yAxis[1] - first[5],
    ...toPagePoint(first, [second[4], second[5]])];
}

// PDF.js packs DrawOPS internally as [code, x, y, ...] starting in its newer renderer.
function packedSubpaths(path) {
  const subpaths = [];
  let current;
  for (let index = 0; index < path.length;) {
    const command = path[index++];
    if (command === 0) {
      current = { points: [[path[index++], path[index++]]], curved: false };
      subpaths.push(current);
    } else if (command === 1 && current) {
      current.points.push([path[index++], path[index++]]);
    } else if (command === 2 || command === 3) {
      const end = index + (command === 2 ? 6 : 4);
      if (current) {
        current.curved = true;
        current.points.push([path[end - 2], path[end - 1]]);
      }
      index = end;
    } else if (command === 4 && current) {
      current.points.push(current.points[0]);
    } else {
      break;
    }
  }
  return subpaths;
}

function splitSubpaths(commands, operands, operators) {
  const subpaths = [];
  let current;
  let index = 0;
  for (const command of commands) {
    if (command === operators.moveTo) {
      current = { points: [[operands[index++], operands[index++]]], curved: false };
      subpaths.push(current);
    } else if (command === operators.lineTo && current) {
      current.points.push([operands[index++], operands[index++]]);
    } else if (command === operators.rectangle) {
      const [x, y, width, height] = Array.from(operands.slice(index, index + 4));
      index += 4;
      current = { points: [[x, y], [x + width, y], [x + width, y + height], [x, y + height], [x, y]], curved: false };
      subpaths.push(current);
    } else if (command === operators.closePath && current) {
      current.points.push(current.points[0]);
    } else if (command === operators.curveTo || command === operators.curveTo2 || command === operators.curveTo3) {
      const end = index + (command === operators.curveTo ? 6 : 4);
      if (current) {
        current.curved = true;
        current.points.push([operands[end - 2], operands[end - 1]]);
      }
      index = end;
    } else {
      break;
    }
  }
  return subpaths;
}

function axisRule(first, second, view) {
  const [x1, y1] = first;
  const [x2, y2] = second;
  if (![x1, x2, y1, y2].every(Number.isFinite)) return null;
  if (Math.abs(y2 - y1) <= 0.65 && Math.abs(x2 - x1) >= 8) {
    const position = (y1 + y2) / 2;
    const start = Math.max(view[0], Math.min(x1, x2));
    const end = Math.min(view[2], Math.max(x1, x2));
    if (position >= view[1] && position <= view[3] && end - start >= 8) return { axis: 'h', position, start, end };
  }
  if (Math.abs(x2 - x1) <= 0.65 && Math.abs(y2 - y1) >= 8) {
    const position = (x1 + x2) / 2;
    const start = Math.max(view[1], Math.min(y1, y2));
    const end = Math.min(view[3], Math.max(y1, y2));
    if (position >= view[0] && position <= view[2] && end - start >= 8) return { axis: 'v', position, start, end };
  }
  return null;
}

function collectRules(operatorList, operators, view) {
  const { fnArray = [], argsArray = [] } = operatorList;
  const strokes = new Set([operators.stroke, operators.closeStroke, operators.fillStroke, operators.eoFillStroke,
    operators.closeFillStroke, operators.closeEOFillStroke].filter(Number.isFinite));
  const fills = new Set([operators.fill, operators.eoFill].filter(Number.isFinite));
  const rules = [];
  const stack = [];
  let matrix = identityMatrix;
  let legacyPath = [];

  function paint(paths, type) {
    if (!strokes.has(type) && !fills.has(type)) return;
    for (const { points, curved } of paths) {
      if (curved || points.length < 2) continue;
      const pagePoints = points.map(point => toPagePoint(matrix, point));
      if (strokes.has(type)) {
        for (let index = 1; index < pagePoints.length; index++) {
          const rule = axisRule(pagePoints[index - 1], pagePoints[index], view);
          if (rule) rules.push(rule);
        }
      } else if (pagePoints.length >= 4) {
        const [left, bottom, right, top] = extent(pagePoints);
        const width = right - left;
        const height = top - bottom;
        if (Math.min(width, height) <= 1.65 && Math.min(width, height) > 0 && Math.max(width, height) >= 10) {
          const first = width > height ? [left, (bottom + top) / 2] : [(left + right) / 2, bottom];
          const second = width > height ? [right, (bottom + top) / 2] : [(left + right) / 2, top];
          const rule = axisRule(first, second, view);
          if (rule) rules.push(rule);
        }
      }
    }
  }

  for (let index = 0; index < fnArray.length; index++) {
    const type = fnArray[index];
    const args = argsArray[index];
    if (type === operators.save || type === operators.paintFormXObjectBegin) {
      stack.push(matrix);
      if (type === operators.paintFormXObjectBegin && args?.[0]?.length === 6) matrix = joinMatrices(matrix, args[0]);
    } else if (type === operators.restore || type === operators.paintFormXObjectEnd) {
      matrix = stack.pop() ?? identityMatrix;
    } else if (type === operators.transform && args?.length === 6) {
      matrix = joinMatrices(matrix, args);
    } else if (type === operators.constructPath && args) {
      if (Number.isFinite(args[0])) {
        const drawing = args[1]?.[0];
        if (drawing?.length) paint(packedSubpaths(drawing), args[0]);
      } else if (args[0]?.length && args[1]?.length) {
        legacyPath.push(...splitSubpaths(args[0], args[1], operators));
      }
    } else if (strokes.has(type) || fills.has(type) || type === operators.endPath) {
      paint(legacyPath, type);
      legacyPath = [];
    }
    // A page of artwork should retain its native order without an expensive grid guess.
    if (rules.length > 1600) return [];
  }
  return rules;
}

function alignedRules(rules) {
  const positions = [];
  for (const rule of [...rules].sort((a, b) => a.position - b.position)) {
    const last = positions.at(-1);
    if (last && Math.abs(last.position - rule.position) <= 1.15) last.ranges.push([rule.start, rule.end]);
    else positions.push({ position: rule.position, ranges: [[rule.start, rule.end]] });
  }
  return positions.map(line => {
    const ranges = [];
    for (const range of line.ranges.sort((a, b) => a[0] - b[0])) {
      const last = ranges.at(-1);
      if (last && range[0] <= last[1] + 1.55) last[1] = Math.max(last[1], range[1]);
      else ranges.push([...range]);
    }
    return { ...line, ranges };
  });
}

function crossingGridParts(rules) {
  const rowRules = alignedRules(rules.filter(rule => rule.axis === 'h'));
  const colRules = alignedRules(rules.filter(rule => rule.axis === 'v'));
  const parts = [...rowRules.flatMap(row => row.ranges.map(([start, end]) => ({ ...row, axis: 'h', start, end }))),
    ...colRules.flatMap(col => col.ranges.map(([start, end]) => ({ ...col, axis: 'v', start, end })))];
  const positions = parts.map((_, index) => index);
  function root(index) {
    while (positions[index] !== index) {
      positions[index] = positions[positions[index]];
      index = positions[index];
    }
    return index;
  }
  const closeTo = (position, part) => position >= part.start - 1.55 && position <= part.end + 1.55;
  for (let first = 0; first < parts.length; first++) {
    const left = parts[first];
    if (left.axis !== 'h') continue;
    for (let second = first + 1; second < parts.length; second++) {
      const right = parts[second];
      if (right.axis === 'v' && closeTo(left.position, right) && closeTo(right.position, left)) positions[root(first)] = root(second);
    }
  }
  const groups = new Map();
  for (const [index, item] of parts.entries()) {
    const key = root(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

function vectorTextRows(outlines, pageHeight) {
  const rows = [];
  for (const bounds of outlines.sort((a, b) => (b[1] + b[3]) - (a[1] + a[3]))) {
    const center = (bounds[1] + bounds[3]) / 2;
    const height = bounds[3] - bounds[1];
    const row = rows.at(-1);
    if (row && Math.abs(center - row.center) <= Math.max(row.height, height) * .52) {
      row.glyphs.push(bounds);
      row.height = Math.max(row.height, height);
    } else rows.push({ center, height, glyphs: [bounds] });
  }
  const regions = [];
  for (const { height, glyphs } of rows) {
    let segment = [];
    let edge = -Infinity;
    function addSegment() {
      if (segment.length < 6) return;
      const bounds = union(segment);
      if (bounds[2] - bounds[0] < 2.7 * height || height < pageHeight * .003) return;
      regions.push(bounds);
    }
    for (const bounds of glyphs.sort((a, b) => a[0] - b[0])) {
      if (bounds[0] - edge > height * 1.2) { addSegment(); segment = []; }
      segment.push(bounds);
      edge = Math.max(edge, bounds[2]);
    }
    addSegment();
  }
  return regions;
}

export function supplementalTextRegions(operatorList, operators, view, textContent, { dominantRasterOnly = false } = {}) {
  if (!operatorList?.fnArray || !operatorList.argsArray || !operators || view?.length !== 4 || !textContent) return [];
  const letters = text => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  const scanOverlayLimit = 560;
  // Measure native text only for regions that need it.
  let native, body;
  const bodyLetters = () => {
    if (body === undefined) {
      body = 0;
      const items = Array.isArray(textContent) ? textContent : textContent.items ?? [];
      for (const item of items) {
        if (typeof item?.str !== 'string') continue;
        body += letters(item.str);
        if (body >= scanOverlayLimit) break;
      }
    }
    return body;
  };
  const [left, bottom, right, top] = view;
  const width = right - left;
  const height = top - bottom;
  if (width <= 0 || height <= 0) return [];
  const stack = [];
  const regions = [];
  const outlines = [];
  const supportedFills = new Set([operators.fill, operators.eoFill, operators.fillStroke, operators.eoFillStroke].filter(Number.isInteger));
  const hasNativeLetters = (bounds, minimum) => {
    native ??= normalizeNativeItems(textContent);
    let count = 0;
    for (const item of native) {
      if (!(overlapRatio(item.bounds, bounds) >= .45)) continue;
      count += letters(item.text);
      if (count >= minimum) return true;
    }
    return false;
  };
  let matrix = identityMatrix;
  for (let index = 0; index < operatorList.fnArray.length; index++) {
    const type = operatorList.fnArray[index];
    const args = operatorList.argsArray[index];
    if (type === operators.save || type === operators.paintFormXObjectBegin) {
      stack.push(matrix);
      if (type === operators.paintFormXObjectBegin && args?.[0]?.length === 6) matrix = joinMatrices(matrix, args[0]);
    } else if (type === operators.restore || type === operators.paintFormXObjectEnd) {
      matrix = stack.pop() ?? identityMatrix;
    } else if (type === operators.transform && args?.length === 6) {
      matrix = joinMatrices(matrix, args);
    } else if (!dominantRasterOnly && type === operators.constructPath && supportedFills.has(args?.[0]) && args?.[1]?.[0]?.length >= 22 && outlines.length < 2400) {
      const bounds = viewportBounds({ transform: matrix }, args[2]);
      if (!bounds || bounds[2] <= left || bounds[0] >= right || bounds[3] <= bottom || bounds[1] >= top) continue;
      const pathHeight = bounds[3] - bounds[1];
      const pathWidth = bounds[2] - bounds[0];
      if (pathHeight >= 2 && pathHeight <= Math.min(32, height * .055) &&
        pathWidth >= .6 && pathWidth <= Math.min(65, width * .13)) outlines.push(bounds);
    } else if (type === operators.paintImageXObject || type === operators.paintInlineImageXObject ||
      (dominantRasterOnly && type === operators.paintImageMaskXObject)) {
      const imageBounds = viewportBounds({ transform: matrix }, [0, 0, 1, 1]);
      if (!imageBounds) continue;
      const [imageLeft, imageBottom, imageRight, imageTop] = imageBounds;
      const bounds = [Math.max(left, imageLeft), Math.max(bottom, imageBottom), Math.min(right, imageRight), Math.min(top, imageTop)];
      const coveredWidth = bounds[2] - bounds[0];
      const coveredHeight = bounds[3] - bounds[1];
      const paintedArea = Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]);
      const fraction = Math.min(paintedArea, coveredWidth * coveredHeight) / (width * height);
      if (coveredWidth < width * .18 || coveredHeight < height * .10 || fraction < .025) continue;
      const imageWidth = type === operators.paintImageXObject ? args?.[1] : args?.[0]?.width;
      const imageHeight = type === operators.paintImageXObject ? args?.[2] : args?.[0]?.height;
      if (dominantRasterOnly) {
        if (fraction >= .60 && coveredWidth >= width * .70 && coveredHeight >= height * .70 &&
          imageWidth >= 240 && imageHeight >= 240) return [view];
        continue;
      }
      const sparsePageImage = fraction >= .16 && coveredWidth >= width * .30 && coveredHeight >= height * .35 && bodyLetters() < 96;
      const sparseScanOverlay = fraction >= .88 && bodyLetters() < scanOverlayLimit;
      if (sparsePageImage || sparseScanOverlay) return [view];
      const independentPanel = fraction < .50 && imageWidth >= 155 && imageHeight >= 95 &&
        !hasNativeLetters(bounds, 18);
      if (independentPanel) regions.push({ bounds, fraction });
    }
  }
  for (const glyphBounds of vectorTextRows(outlines, height)) {
    if (hasNativeLetters(glyphBounds, 8)) continue;
    const padding = Math.max(1.6, (glyphBounds[3] - glyphBounds[1]) * .3);
    const bounds = [Math.max(left, glyphBounds[0] - padding), Math.max(bottom, glyphBounds[1] - padding),
      Math.min(right, glyphBounds[2] + padding), Math.min(top, glyphBounds[3] + padding)];
    const fraction = (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]) / (width * height);
    regions.push({ bounds, fraction });
  }
  const selected = [];
  for (const region of regions.sort((a, b) => b.fraction - a.fraction)) {
    if (selected.some(bounds => overlapRatio(region.bounds, bounds) >= .83)) continue;
    selected.push(region.bounds);
    if (selected.length === 5) break;
  }
  return selected;
}

export function needsImageText(operatorList, operators, view, textContent) {
  return supplementalTextRegions(operatorList, operators, view, textContent).length > 0;
}

/** Detect only closed ruled grids, using page operator-list geometry rather than text alignment. */
export function detectVectorTables(operatorList, operators, view = [-Infinity, -Infinity, Infinity, Infinity]) {
  if (!operatorList || !operators || view?.length !== 4) return [];
  const rules = collectRules(operatorList, operators, view);
  if (rules.length < 6) return [];
  const tables = [];
  for (const parts of crossingGridParts(rules)) {
    const rows = parts.filter(part => part.axis === 'h');
    const cols = parts.filter(part => part.axis === 'v');
    const xCuts = sortedCuts(cols.map(col => col.position));
    const yCuts = sortedCuts(rows.map(row => row.position));
    if (xCuts.length < 3 || yCuts.length < 3 || xCuts.length > 50 || yCuts.length > 150) continue;
    const spans = (parts, start, end) => parts.every(part => part.start <= start + 1.55 && part.end >= end - 1.55);
    if (!spans(rows, xCuts[0], xCuts.at(-1)) || !spans(cols, yCuts[0], yCuts.at(-1))) continue;
    if (xCuts.at(-1) - xCuts[0] < 32 || yCuts.at(-1) - yCuts[0] < 24) continue;
    tables.push({ xCuts, yCuts, bounds: [xCuts[0], yCuts[0], xCuts.at(-1), yCuts.at(-1)] });
  }
  return tables.sort((a, b) => b.bounds[3] - a.bounds[3] || a.bounds[0] - b.bounds[0])
    .map((table, index) => ({ id: `vector-table-${index + 1}`, ...table }));
}

function normalizeTables(regions) {
  return regions.flatMap((region, index) => {
    const xCuts = sortedCuts(region.xCuts);
    const yCuts = sortedCuts(region.yCuts);
    if (xCuts.length < 2 || yCuts.length < 2) return [];
    return [{ id: region.id ?? `table-${index + 1}`, xCuts, yCuts,
      bounds: [xCuts[0], yCuts[0], xCuts.at(-1), yCuts.at(-1)] }];
  });
}

function inside(inner, outer) {
  const x = (inner[0] + inner[2]) / 2;
  const y = (inner[1] + inner[3]) / 2;
  return x >= outer[0] && x < outer[2] && y >= outer[1] && y < outer[3];
}

function extractTables(native, tables, view) {
  const owned = new Set();
  const lines = [];
  for (const table of tables) {
    const members = native.filter(item => !owned.has(item.sourceIndex) && inside(item.bounds, table.bounds) &&
      item.bounds[0] >= table.bounds[0] - item.fontSize && item.bounds[2] <= table.bounds[2] + item.fontSize);
    if (!members.length) continue;
    const cells = [];
    for (let row = table.yCuts.length - 2; row >= 0; row--) {
      for (let column = 0; column < table.xCuts.length - 1; column++) {
        const bounds = [table.xCuts[column], table.yCuts[row], table.xCuts[column + 1], table.yCuts[row + 1]];
        const contents = members.filter(item => inside(item.bounds, bounds));
        contents.forEach(item => owned.add(item.sourceIndex));
        const { lines } = buildHorizontalLines(contents, view, { split: false });
        cells.push({ row: table.yCuts.length - 2 - row, column, bounds, lines, text: lines.map(line => line.text).join(' ') });
      }
    }
    const pieces = cells.flatMap(cell => cell.lines.flatMap(line => line.pieces));
    lines.push({ ...table, baseline: table.bounds[3], type: 'table', direction: 'ltr', cells, pieces,
      reason: 'Closed vector grid with rows and columns', sourceIndices: pieces.flatMap(piece => piece.sourceIndices) });
  }
  return { owned, lines };
}

function spacingBetweenLines(previous, current) {
  if (/[\p{Script=Latin}][\u00AD-]$/u.test(previous.text) && /^\p{Ll}/u.test(current.text)) return '';
  const last = [...previous.text].at(-1) ?? '';
  const first = [...current.text][0] ?? '';
  if (/[。！？]/u.test(last) && current.pieces[0]?.kind === 'superscript' &&
    /^\[\d{1,3}\]\p{Script=Han}/u.test(current.text.normalize('NFKC'))) return '';
  if (/[A-Z]\d{1,2}\s*和$/u.test(previous.text) && /^[A-Z]\d{1,2}(?:\s|\p{Script=Han})/u.test(current.text)) return '';
  if (/\p{Script=Han}-$/u.test(previous.text) && /^\p{Script=Han}/u.test(current.text)) return '';
  if (/[。！？]/u.test(last) && /^\d{4}\s*年/u.test(current.text) && unspacedCjk.test(previous.text)) return '';
  if (unspacedCjk.test(last) && (unspacedCjk.test(first) || cjkOpener.test(first) || /\p{N}/u.test(first))) return '';
  if (unspacedCjk.test(first) && (cjkCloser.test(last) || /[\p{N})\]/]/u.test(last))) return '';
  if ((last === '"' && unspacedCjk.test(first)) ||
    (unspacedCjk.test(last) && first === '"' && unspacedCjk.test(current.text[1] ?? ''))) return '';
  return ' ';
}

function insetQuotationRows(prose, width, left) {
  const rows = new Set();
  const inset = line => line.bounds[0] - left >= line.fontSize * 1.4 && line.direction === 'ltr';
  for (let start = 0; start < prose.length; start++) {
    const opening = prose[start];
    if (!inset(opening)) continue;
    let end = start + 1;
    for (; end < prose.length; end++) {
      const line = prose[end];
      const gap = prose[end - 1].baseline - line.baseline;
      if (!inset(line) || gap < opening.fontSize * .65 || gap > opening.fontSize * 1.86 ||
        Math.abs(line.fontSize - opening.fontSize) > opening.fontSize * .13 ||
        opening.pieces[0]?.fontName !== line.pieces[0]?.fontName) break;
    }
    const group = prose.slice(start, end);
    const centeredInset = group.every(line => left + width - line.bounds[2] >= opening.fontSize * 1.15);
    const closesQuotation = unspacedCjk.test(opening.text) && /[”」』]$/u.test(group.at(-1)?.text ?? '');
    if (group.length >= 4 && (centeredInset || closesQuotation)) {
      for (const row of group.slice(1)) rows.add(row);
    }
    start = end - 1;
  }
  return rows;
}

function paragraphGeometry(ordered, view) {
  const groups = new Map();
  for (const { group, line } of ordered) {
    if ((line.type !== 'paragraph' && line.type !== 'list-item') || line.direction === 'ttb') continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(line);
  }
  const geometry = new Map();
  for (const [group, lines] of groups) {
    if (lines.length < 5) continue;
    const prose = lines.filter(line => line.type === 'paragraph');
    if (prose.length < 5) continue;
    const widths = prose.map(line => line.bounds[2] - line.bounds[0]).sort((a, b) => a - b);
    const pitches = [];
    for (let index = 1; index < lines.length; index++) {
      const first = lines[index - 1];
      const next = lines[index];
      const size = Math.min(first.fontSize, next.fontSize);
      if (first.direction !== next.direction || Math.max(first.fontSize, next.fontSize) > size * 1.2 ||
        Math.abs(first.bounds[0] - next.bounds[0]) > 2.9 * size) continue;
      const pitch = (first.baseline - next.baseline) / size;
      if (pitch >= .7 && pitch <= 2.85) pitches.push(pitch);
    }
    const typical = median(pitches);
    const regular = pitches.filter(pitch => Math.abs(pitch - typical) <= typical * .21).length;
    const pitch = regular >= Math.max(4, pitches.length * .67) ? typical : 0;
    const width = widths[Math.floor(widths.length * .78)];
    const widest = Math.max(...lines.map(line => line.bounds[2] - line.bounds[0]));
    const pageWidth = view[2] - view[0];
    const left = median(lines.map(line => line.bounds[0]));
    const wideLeft = median(prose.filter(line => line.bounds[2] - line.bounds[0] >= width * .94).map(line => line.bounds[0]), left);
    const alignedCjk = lines.filter(line => unspacedCjk.test(line.text) && Math.abs(line.bounds[0] - left) <= line.fontSize * .4);
    const raggedNotes = pitch && lines.length >= 12 && alignedCjk.length >= .8 * lines.length &&
      median(widths) <= pageWidth * .26 && width <= pageWidth * .5 && widest >= pageWidth * .72;
    const labels = prose.filter(line => definitionLabel.test(line.text));
    const definitions = labels.length >= 3 && labels.filter(line => standaloneDefinitionLabel.test(line.pieces[0]?.text ?? '')).length >= 2;
    const cjkRows = prose.filter(line => unspacedCjk.test(line.text)).length;
    const bilingual = cjkRows >= 3 && prose.length - cjkRows >= 3;
    const references = prose.filter(line => bibliographyEntry.test(line.text));
    const continuations = prose.filter(line => !references.includes(line));
    const hangingLeft = median(continuations.map(line => line.bounds[0]));
    const bibliography = pitch && !cjkRows && references.length >= 5 &&
      references.filter(line => line.bounds[0] < hangingLeft - line.fontSize * .55).length >= references.length * .8 &&
      continuations.filter(line => Math.abs(line.bounds[0] - hangingLeft) <= line.fontSize * .3).length >= 5;
    geometry.set(group, { width, widest, left, pitch, raggedNotes, definitions, bilingual, bibliography,
      quoteRows: insetQuotationRows(prose, width, wideLeft) });
  }
  return geometry;
}

function startsNewBlock(previous, current, bodySize, geometry, previousBlock) {
  if (current.line.preserveReadingRow) return true;
  if (!previous || previous.group !== current.group) return true;
  const first = previous.line;
  const second = current.line;
  if (first.dropCap || second.dropCapContinuation) return true;
  if (second.dropCap && first.direction === second.direction) return false;
  const profile = geometry.get(current.group);
  const gap = first.baseline - second.baseline;
  const size = Math.min(first.fontSize, second.fontSize);
  const width = first.bounds[2] - first.bounds[0];
  const nextWidth = second.bounds[2] - second.bounds[0];
  const leftDifference = second.bounds[0] - first.bounds[0];
  if (profile?.bibliography && first.type === 'paragraph' && second.type === 'paragraph') {
    return !(width >= profile.width * .89 && trailingDoi.test(first.text) && bibliographyEntry.test(second.text) &&
      Math.abs(gap / size - profile.pitch) <= profile.pitch * .2);
  }
  if (profile?.raggedNotes && ['paragraph', 'list-item'].includes(first.type) &&
    ['paragraph', 'list-item'].includes(second.type) && first.direction === second.direction) {
    if (Math.abs(gap / size - profile.pitch) > profile.pitch * .28) return true;
    const fullWidth = profile.widest * .82;
    if (nextWidth >= fullWidth && /[:：]$/u.test(first.text)) return false;
    if (width >= fullWidth && /[/／]$/u.test(first.text) && unspacedCjk.test(second.text[0] ?? '')) return false;
    return true;
  }
  if (first.type === 'paragraph' && second.type === 'list-item' && gap > 0 && gap <= bodySize * 1.8 &&
    leftDifference <= size * .25 && leftDifference >= -size * 2.5 && unspacedCjk.test(first.text) &&
    /[:：]$/u.test(first.text) && /^[（(]1[)）](?=\p{Script=Han})/u.test(second.text)) return false;
  if (first.type === 'list-item' && second.type === 'paragraph' && gap > 0) {
    if (gap <= bodySize * 1.85 && Math.abs(leftDifference) <= size * .35 && parenthesizedClause.test(first.text) &&
      /^\p{Script=Han}/u.test(second.text) && !/[。！？]$/u.test(first.text)) return false;
    if (gap <= bodySize * 1.55 && leftDifference > -1.65 * bodySize && leftDifference < 3 * bodySize) {
      return /^[A-Za-z][.)]\s/u.test(first.text) && leftDifference > size * 1.45;
    }
  }
  if (first.type !== second.type || first.direction !== second.direction) return true;
  if (first.direction === 'ttb') return false;
  if (first.type !== 'paragraph' && first.type !== 'footnote') return true;
  if (first.type === 'footnote' && noteStart.test(second.text)) return true;
  const indent = first.direction === 'rtl' ? first.bounds[2] - second.bounds[2] :
    (second.flowLeft ?? second.bounds[0]) - (first.flowLeft ?? first.bounds[0]);
  const cjkProse = first.type === 'paragraph' && (unspacedCjk.test(first.text) || unspacedCjk.test(second.text));
  if (first.type === 'paragraph' && !cjkProse) {
    if (/\(\d{1,4}\/$/u.test(first.text) && /^\d{1,4}\)[.!?]?\s/u.test(second.text)) return true;
    const centeredLabel = first.pieces.length === 1 && first.pieces[0].fontName !== second.pieces[0]?.fontName &&
      /^\p{Lu}[\p{L}\p{N} ():,'’-]{12,100}$/u.test(first.text) && /^\p{Lu}\p{Ll}/u.test(second.text) &&
      width < nextWidth * .72 && Math.abs(first.bounds[0] + first.bounds[2] - second.bounds[0] - second.bounds[2]) < size * .4 &&
      Math.abs(first.fontSize - second.fontSize) < size * .12 && gap >= size * 1.7 && gap <= size * 2.1;
    if (centeredLabel) return false;
    if (profile && first.bounds[0] > profile.left + size * 1.4 && Math.abs(indent) <= size * .3 &&
      width >= profile.width * .8 && nextWidth < profile.width * .43 &&
      /^\(\p{Lu}[^()]{1,52},\s*\d{4}[a-z]?\)\.?$/u.test(second.text)) return true;
  }
  const maximumGap = profile?.pitch && (cjkProse || profile.bilingual) ?
    Math.max(bodySize * 1.8, size * profile.pitch * 1.28) : bodySize * 1.8;
  if (gap < bodySize * 0.33 || gap > maximumGap || indent > bodySize * 0.92 || indent < -bodySize * 2.65) return true;
  if (first.type !== 'paragraph' || !profile || profile.width < size * 8) return false;
  if (profile.quoteRows.has(second)) return true;
  if (!cjkProse && width < profile.width * .3 && nextWidth >= profile.width * .82 && gap >= size * 1.32 &&
    /^\p{L}+(?:-\p{L}+)+$/u.test(first.text) && /^\p{Lu}\p{Ll}+\s/u.test(second.text)) return true;
  if (cjkProse && /^[\p{Script=Latin}\p{Script=Han}]/u.test(first.text) && /^[\p{Script=Latin}\p{Script=Han}]/u.test(second.text) &&
    /^\p{Script=Latin}/u.test(first.text) !== /^\p{Script=Latin}/u.test(second.text) &&
    /[;.!?；。！？]$/u.test(first.text) && width >= profile.width * .8 && nextWidth >= profile.width * .8 && Math.abs(indent) < size * .35) return true;
  if (cjkProse && second.bounds[0] >= profile.left + size * 1.7 && Math.abs(indent) <= size * .35 &&
    ((/[:：]$/u.test(first.text) && /^[“「]/u.test(second.text)) || (/[!?。！？][”」]$/u.test(first.text) &&
      /^\p{Script=Han}/u.test(second.text)))) return true;
  if (cjkProse && /[。！？]$/u.test(first.text) && second.bounds[0] >= profile.left + size * 1.5 && indent > -size * .35) return true;
  if (!cjkProse && previousBlock?.lines.length >= 4 && width >= profile.width * .9 && nextWidth >= profile.width * .9 &&
    /[.!?]$/u.test(first.text) && discourseTransition.test(second.text)) return true;
  if (profile.definitions && (definitionLabel.test(second.text) ||
    (indent <= size * .3 && standaloneDefinitionLabel.test(first.pieces[0]?.text ?? '')))) return true;
  return (width < profile.width * .78 && /[.!?。！？][”’」』\])）]*$/u.test(first.text)) ||
    (cjkProse && width < profile.width * .37 && nextWidth >= profile.width * .75);
}

function readingRow(row, runs, classification = {}) {
  const pieces = [{ ...runs[0], separator: '' }, ...runs.slice(1)];
  return { ...row, ...classification, pieces, preserveReadingRow: true,
    text: pieces.map(piece => piece.separator + piece.text).join(''), bounds: union(pieces.map(piece => piece.bounds)),
    sourceIndices: pieces.flatMap(piece => piece.sourceIndices) };
}

function splitHangingNoteRows(ordered, view) {
  const top = view[1] + (view[3] - view[1]) * .48;
  for (let index = 1; index <= ordered.length - 5; index++) {
    const { group, line } = ordered[index];
    const previous = ordered[index - 1].line;
    const [number, first] = line.pieces;
    const noteSize = first?.fontSize;
    if (line.type !== 'paragraph' || line.direction !== 'ltr' || line.baseline > top || !first ||
      !/^\d{1,3}$/u.test(number.text) || (number.fontSize > noteSize * .72 && number.bounds[2] - number.bounds[0] > noteSize * .38) ||
      gapBetween(number, first) < noteSize * .8 || previous.fontSize < noteSize * 1.12 ||
      previous.baseline - line.baseline < noteSize * 2.6) continue;
    const pitch = line.baseline - ordered[index + 1].line.baseline;
    if (pitch < noteSize * 1.08 || pitch > noteSize * 1.75) continue;
    let end = index + 1;
    for (; end < ordered.length; end++) {
      const entry = ordered[end];
      const row = entry.line;
      if (entry.group !== group || (row.type !== 'paragraph' && row.type !== 'footnote') || !row.pieces.length ||
        Math.abs(row.bounds[0] - first.bounds[0]) > noteSize * .36 || row.fontSize > noteSize * 1.27 ||
        Math.abs(ordered[end - 1].line.baseline - row.baseline - pitch) > pitch * .25) break;
    }
    if (end - index < 5) continue;
    const setNoteLine = (row, runs) => {
      const pieces = runs.map(piece => piece.positionedSpace ? { ...piece, separator: ' ' } : piece);
      return { group, line: readingRow(row, pieces, { type: 'footnote', reason: 'Indented small-print note rows' }) };
    };
    const notes = ordered.slice(index + 1, end).map(entry => setNoteLine(entry.line, entry.line.pieces));
    return [...ordered.slice(0, index), setNoteLine(line, [number]), setNoteLine(line, line.pieces.slice(1)), ...notes, ...ordered.slice(end)];
  }
  return ordered;
}

function splitDiagramRows(ordered, view) {
  const startsNearTop = view[1] + (view[3] - view[1]) * .64;
  const caption = ordered.findIndex(({ line }) => line.type === 'caption');
  if (caption < 5 || ordered[caption].line.baseline < startsNearTop) return ordered;
  const labels = ordered.slice(0, caption);
  if (labels.some(({ line }) => line.direction !== 'ltr' || !['paragraph', 'header'].includes(line.type) ||
    line.text.length > 75 || !line.pieces.length) || new Set(labels.map(({ line }) => Math.round(line.bounds[0] / line.fontSize))).size < 4) return ordered;
  const segments = labels.flatMap(({ group, line }) => {
    const runs = [];
    for (const piece of line.pieces) {
      const previous = runs.at(-1)?.at(-1);
      if (!previous || gapBetween(previous, piece) >= Math.min(previous.fontSize, piece.fontSize) * .75) runs.push([]);
      runs.at(-1).push(piece);
    }
    return runs.flatMap(pieces => {
      const [mark] = pieces;
      if (pieces.length === 1 && /^_{3,}$/u.test(mark.text) && mark.sourceIndices.length > 1 &&
        mark.y >= view[3] - mark.fontSize * .08 && mark.bounds[3] > view[3]) {
        return mark.sourceIndices.map(sourceIndex => ({ group, line: readingRow(line, [{ ...mark, sourceIndex, sourceIndices: [sourceIndex] }]) }));
      }
      return [{ group, line: readingRow(line, pieces) }];
    });
  });
  const tail = ordered.slice(caption);
  const title = tail[1]?.line;
  const following = tail[2]?.line;
  if (title?.type === 'paragraph' && following?.type === 'paragraph' &&
    Math.abs(title.bounds[0] - following.bounds[0]) < title.fontSize * .3 &&
    title.bounds[2] - title.bounds[0] < (following.bounds[2] - following.bounds[0]) * .45) {
    tail[2] = { ...tail[2], line: { ...following, preserveReadingRow: true } };
  }
  return [...segments, ...tail];
}

function asBlocks(ordered, bodySize, view) {
  const blocks = [];
  const geometry = paragraphGeometry(ordered, view);
  let previous;
  const rows = splitDiagramRows(splitHangingNoteRows(ordered, view), view);
  for (const current of rows.flatMap(splitInlineParagraph)) {
    const line = current.line;
    if (startsNewBlock(previous, current, bodySize, geometry, blocks.at(-1))) {
      const preceding = previous?.line;
      const joinPrevious = geometry.get(current.group)?.bibliography && preceding?.type === 'header' &&
        isPrintedRunningTitle(preceding.text) && bibliographyEntry.test(line.text) &&
        Math.abs(preceding.bounds[2] - line.bounds[2]) < line.fontSize * .35;
      blocks.push({ type: line.type, direction: line.direction, reason: line.reason, lines: [], joinPrevious });
    }
    const block = blocks.at(-1);
    if (line.type === 'table') {
      block.cells = line.cells;
      block.bounds = line.bounds;
    } else {
      block.lines.push(line);
    }
    previous = current;
  }
  return blocks;
}

function splitInlineParagraph(entry, index, ordered) {
  const { line } = entry;
  if (line.type !== 'paragraph' || line.direction !== 'ltr' || line.pieces.length < 2) return [entry];
  const prior = ordered[index - 1];
  const continuesNumberedClause = prior?.group === entry.group && parenthesizedClause.test(prior.line.text) &&
    !/[。！？]$/u.test(prior.line.text) && /^\p{Script=Han}/u.test(line.text);
  const offset = line.pieces.findIndex((piece, index, pieces) => {
    if (index === 0 || !/[。！？]$/u.test(pieces[index - 1].text)) return false;
    if (scanLocator.test(piece.text) && gapBetween(pieces[index - 1], piece) >= piece.fontSize * .4) return true;
    return continuesNumberedClause && /^[（(]/u.test(piece.text) &&
      parenthesizedClause.test(pieces.slice(index, index + 4).map(run => run.text).join(''));
  });
  if (offset < 0) return [entry];
  return [line.pieces.slice(0, offset), line.pieces.slice(offset)].map(([first, ...rest]) => {
    const pieces = [{ ...first, separator: '' }, ...rest];
    return { group: entry.group, line: { ...line, pieces, flowLeft: line.bounds[0],
      text: pieces.map(piece => piece.separator + piece.text).join(''), bounds: union(pieces.map(piece => piece.bounds)),
      sourceIndices: pieces.flatMap(piece => piece.sourceIndices) } };
  });
}

function linePieces(lines, vertical = false) {
  const pieces = [];
  lines.forEach((line, index) => {
    const separator = index ? (vertical ? '\n' : spacingBetweenLines(lines[index - 1], line)) : '';
    line.pieces.forEach((piece, pieceIndex) => pieces.push({ ...piece,
      separator: pieceIndex ? piece.separator : separator }));
  });
  return pieces;
}

function tablePieces(cells) {
  const pieces = [];
  cells.forEach((cell, index) => {
    const content = linePieces(cell.lines);
    if (content.length) {
      content[0].separator = pieces.length ? (cell.row === cells[index - 1]?.row ? ' | ' : '\n') : '';
      pieces.push(...content);
    }
  });
  return pieces;
}

function overlapRatio(bounds, rect) {
  const width = Math.max(0, Math.min(bounds[2], rect[2]) - Math.max(bounds[0], rect[0]));
  const height = Math.max(0, Math.min(bounds[3], rect[3]) - Math.max(bounds[1], rect[1]));
  return (width * height) / Math.max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]));
}

function normalizeAnnotations(annotations) {
  return annotations.flatMap((annotation, index) => {
    if (!annotation?.rect || annotation.rect.length !== 4 || !Array.from(annotation.rect).every(Number.isFinite)) return [];
    const [x1, y1, x2, y2] = annotation.rect;
    return [{ id: annotation.id ?? `annotation-${index + 1}`, type: annotation.subtype ?? annotation.annotationType,
      bounds: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)],
      contents: annotation.contentsObj?.str ?? annotation.contents ?? '', ...(annotation.url ? { url: annotation.url } : {}),
      ...(annotation.dest ? { dest: annotation.dest } : {}) }];
  });
}

function lineSummary(line) {
  return { text: line.text, direction: line.direction, bounds: line.bounds, sourceIndices: line.sourceIndices };
}

function speechOmissions(text, blocks, spans, excluded) {
  const markers = new Set([...blocks, ...excluded].filter(block => block.type === 'footnote')
    .map(block => noteLabel(block.text)).filter(Boolean));
  const removed = blocks.filter(block => ['header', 'footer', 'folio', 'toc-destination', 'footnote', 'margin-note'].includes(block.type))
    .map(({ type, start, end }) => ({ start, end, reason: type }));
  for (const span of spans) {
    if (span.kind !== 'superscript' || !markers.has(noteMarker(span.text)) ||
        removed.some(range => range.start <= span.start && span.end <= range.end)) continue;
    const before = text.slice(Math.max(0, span.start - 12), span.start);
    const after = text.slice(span.end, span.end + 2);
    if (/^\d+$/u.test(span.text.normalize('NFKC')) &&
        /(?<![\p{Script=Latin}\p{Script=Greek}])[\p{Script=Latin}\p{Script=Greek}]$/u.test(before)) continue;
    const afterSentence = /\p{L}{2}[。.!?！？][”’"'）)]*$/u.test(before);
    if (!afterSentence && (!/\p{L}{2}$/u.test(before) || !/^(?:\s|\p{P}|$)/u.test(after))) continue;
    removed.push({ start: span.start, end: span.end, reason: 'note-reference' });
  }
  return removed.sort((a, b) => a.start - b.start || a.end - b.end);
}

function pageGeometry(itemsOrTextContent, options) {
  const native = normalizeNativeItems(itemsOrTextContent);
  const view = viewOf(options, native);
  const tables = normalizeTables(options.tableRegions ?? []);
  const { owned, lines: tableLines } = extractTables(native, tables, view);
  const plain = native.filter(item => !owned.has(item.sourceIndex));
  const disableInference = options.inferVertical === false || options.direction === 'horizontal';
  const inferred = disableInference ? new Set() : inferVerticalItems(plain, view, tables,
    options.direction === 'vertical' || options.direction === 'ttb');
  const vertical = plain.filter(item => item.direction === 'ttb' || inferred.has(item.sourceIndex));
  const horizontal = plain.filter(item => item.direction !== 'ttb' && !inferred.has(item.sourceIndex));
  const { lines, gutter } = buildHorizontalLines(horizontal, view);
  const lowerBand = view[1] + (view[3] - view[1]) * 0.24;
  const mainLines = lines.filter(line => !furnitureKey(line, view) && !captionStart.test(line.text));
  const bodySizes = mainLines.filter(line => line.baseline > lowerBand).map(line => line.fontSize);
  const bodySize = median(bodySizes, median(mainLines.map(line => line.fontSize), median(horizontal.map(item => item.fontSize), 12)));
  const verticalLines = buildVerticalLines(vertical).map(line => ({ ...line, type: 'paragraph',
    reason: 'Vertical text advances from the rightmost column' }));
  return { view, lines, tableLines, verticalLines, gutter, bodySize, nativeCount: native.length, inferredCount: inferred.size };
}

function layoutFromGeometry(pageNumber, geometry, options, textOnly = false) {
  const { view, lines, tableLines, verticalLines, gutter, bodySize, nativeCount, inferredCount } = geometry;
  const annotations = textOnly ? [] : normalizeAnnotations(options.annotations ?? []);
  classifyHorizontal(lines, view, bodySize, options);
  const ordered = orderHorizontal([...lines, ...tableLines], bodySize, options, 0, gutter);
  if (verticalLines.length) {
    const top = Math.max(...verticalLines.map(line => line.bounds[3]));
    let index = ordered.findIndex(item => item.line.bounds[3] <= top);
    if (index < 0) index = ordered.length;
    ordered.splice(index, 0, ...verticalLines.map(line => ({ line, group: 'vertical' })));
  }

  const blocks = [];
  const runningHeaderRows = lines.filter(line => line.type === 'header' && isPrintedRunningTitle(normalizeReadingGlyphs(line.text)));
  const spans = [];
  const excluded = [];
  let text = '';
  for (const [index, block] of asBlocks(ordered, bodySize, view).entries()) {
    const pieces = block.cells ? tablePieces(block.cells) : linePieces(block.lines, block.direction === 'ttb');
    const blockSpans = [];
    const id = `p${pageNumber}-b${index + 1}`;
    let blockText = '';
    for (const piece of pieces) {
      const pieceText = normalizeReadingGlyphs(piece.text.replaceAll('\u00AD', ''));
      blockText += piece.separator;
      const start = blockText.length;
      blockText += pieceText;
      if (!pieceText || textOnly) continue;
      blockSpans.push({ blockId: id, pageNumber, start, end: blockText.length, text: pieceText, kind: piece.kind,
        bounds: piece.bounds, sourceIndices: piece.sourceIndices,
        annotationIds: annotations.filter(annotation => overlapRatio(piece.bounds, annotation.bounds) >= 0.2)
          .map(annotation => annotation.id) });
    }
    if (!blockText) continue;
    const runningHead = block.type === 'header' && (isPrintedRunningTitle(blockText) || (pageNumberText.test(blockText) &&
      block.lines.some(line => runningHeaderRows.some(heading => Math.abs(heading.baseline - line.baseline) <= line.fontSize * .3))));
    const parallelTitle = block.type === 'footer' && unspacedCjk.test(blockText) && /\(\p{Script=Latin}{4,}[^()]*\)$/u.test(blockText);
    const omitted = ((block.type === 'header' || block.type === 'footer') && !runningHead && !parallelTitle && options.includeFurniture !== true) ||
      (block.type === 'footnote' && options.includeFootnotes === false) ||
      (block.type === 'caption' && options.includeCaptions === false);
    if (!omitted && text) text += block.joinPrevious ? ' ' : '\n\n';
    const start = text.length;
    if (!omitted) text += blockText;
    if (textOnly) continue;
    const bounds = block.bounds ?? union(pieces.map(piece => piece.bounds));
    const info = { id, pageNumber, type: block.type, direction: block.direction, reason: block.reason, text: blockText,
      bounds, sourceIndices: pieces.flatMap(piece => piece.sourceIndices), lines: block.lines.map(lineSummary) };
    if (block.cells) info.cells = block.cells.map(cell => ({ ...cell, lines: cell.lines.map(lineSummary) }));
    if (omitted) {
      excluded.push({ ...info, spans: blockSpans });
      continue;
    }
    for (const span of blockSpans) spans.push({ ...span, start: start + span.start, end: start + span.end });
    blocks.push({ ...info, start, end: text.length });
  }
  if (textOnly) return { text, needsImageOcr: options.needsImageOcr === true };
  const diagnostics = [];
  if (!nativeCount) diagnostics.push({ code: 'no-native-text', message: 'No positioned text was found in the PDF page.' });
  if (inferredCount) diagnostics.push({ code: 'inferred-vertical', count: inferredCount, message: 'Aligned CJK glyph tracks indicate vertical reading order.' });
  return { pageNumber, view, text, blocks, spans, excluded, annotations, diagnostics,
    needsImageOcr: options.needsImageOcr === true,
    speechExclusions: speechOmissions(text, blocks, spans, excluded),
    lines: [...lines, ...verticalLines].map(line => ({ ...lineSummary(line), type: line.type, reason: line.reason })) };
}

/** Normalizes native PDF.js text for reading and keeps offsets in JS UTF-16 units. */
export function analyzePage(pageNumber, itemsOrTextContent, options = {}) {
  return layoutFromGeometry(pageNumber, pageGeometry(itemsOrTextContent, options), options);
}

function pageMargins(pageNumber, geometry) {
  return {
    pageNumber, view: geometry.view,
    lines: [...geometry.lines, ...geometry.verticalLines].map(({ text, direction, bounds }) => ({ text, direction, bounds })),
  };
}

export function preparePdfFurniturePage(pageNumber, itemsOrTextContent, options = {}) {
  let geometry = pageGeometry(itemsOrTextContent, options);
  const margins = pageMargins(pageNumber, geometry);
  // Keep margin positions independent of the full layout returned to the caller.
  const lines = margins.lines.filter(line => furnitureKey(line, margins.view))
    .map(line => ({ ...line, bounds: [...line.bounds] }));
  return {
    ...margins, lines,
    layout(layoutOptions) {
      if (!geometry) return;
      const prepared = geometry;
      geometry = undefined;
      return layoutFromGeometry(pageNumber, prepared, { ...options, ...layoutOptions });
    },
  };
}

export function preparePdfTranslationPage(pageNumber, itemsOrTextContent, options = {}) {
  const geometry = pageGeometry(itemsOrTextContent, options);
  return {
    ...pageMargins(pageNumber, geometry),
    layout(layoutOptions) {
      return layoutFromGeometry(pageNumber, geometry, { ...options, ...layoutOptions }, true);
    },
  };
}
