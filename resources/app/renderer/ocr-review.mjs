import { normalizeReadingGlyphs } from './reading-text.mjs';
import { speechFootnoteRanges, speechPageNumberRanges } from './speech-footnotes.mjs';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const unreadableGlyph = /[\uFFFD\p{Co}]/u;
const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const ocrCjkSpacing = /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[ \u2009\u202F]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？、；：）》〉】」』〕‖])/gu;
const ocrCjkSingleDigit = /(\p{Script=Han})[ \u2009\u202F]*([0-9０-９])[ \u2009\u202F]*(?=\p{Script=Han})/gu;
const ocrDecimalSpacing = /(?<=\d)[ \u2009\u202F]*([.．])[ \u2009\u202F]*(?=\d)/gu;
const ocrDigitRun = /[\d０-９]+(?:[ \u2009\u202F]+[\d０-９]+)+/gu;
const ocrDigitUnitSpacing = /(?<=\d)[ \u2009\u202F]+(?=[年月日章节页条卷篇部%])/gu;
const ocrChapterSpacing = /(?<=第)[ \u2009\u202F]+(?=\d)/gu;

function mergeOcrDigitRun(run, offset, text) {
  const groups = run.split(/[ \u2009\u202F]+/u);
  const singleDigits = groups.length >= 3 && groups.every(group => group.length === 1);
  const thousands = groups.length >= 3 && groups[0].length < 3 && groups.slice(1).every(group => group.length === 3);
  const chapterPair = groups.length === 2 && groups.every(group => group.length === 1) &&
    /第\s*$/u.test(text.slice(0, offset)) && /^\s*[章节页条卷篇部]/u.test(text.slice(offset + run.length));
  return singleDigits || thousands || chapterPair ? groups.join('') : run;
}

function normalizeOcrReadingText(text) {
  return normalizeReadingGlyphs(text).replace(ocrDecimalSpacing, '$1').replace(ocrDigitRun, mergeOcrDigitRun)
    .replace(ocrDigitUnitSpacing, '').replace(ocrChapterSpacing, '');
}
const hanGlyph = /^\p{Script=Han}\p{Variation_Selector}?$/u;
const maximumCorrections = 6;
const digitLikeLetters = { o: '0', O: '0', i: '1', I: '1', l: '1', r: '1', Z: '2', S: '5', B: '8' };
const letterLikeDigits = { '0': 'o', '1': 'il', '2': 'z', '5': 's', '8': 'b' };

function asciiReviewKind(text, start, end) {
  const source = text.slice(start, end);
  const compact = source.replace(/[ \t]/gu, '');
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (/[\p{L}\p{N}_@/+\-=]$/u.test(before) || /^[\p{L}\p{N}_@/+\-=]/u.test(after) ||
    /[\p{L}\p{N}][.:]$/u.test(before) || /^[.:][\p{L}\p{N}]/u.test(after) ||
    /[=`<>]|https?:\/\//u.test(text)) return null;
  if (/^[12iIlr][0-9oOiIlrZSB]{3}$/u.test(compact) && (compact.match(/[0-9]/gu)?.length ?? 0) >= 2 &&
    /[A-Za-z]/u.test(compact) && (/^[A-Za-z0-9]+$/u.test(source) || /^[iIlr] [0-9]{3}$/u.test(source))) return 'year';
  if (/^[a-z]+[01258][a-z]+$/u.test(source) && /[a-z]{2}/u.test(source) &&
    /(?:^|\s)[a-zA-Z]{2,}(?:\s|[,.]|$)/u.test(`${before} ${after}`)) return 'word';
  return null;
}

function contextualAsciiMatches(text, start, end, replacement) {
  const kind = asciiReviewKind(text, start, end);
  const source = text.slice(start, end).replace(/[ \t]/gu, '');
  if (kind === 'year') return /^[12][0-9]{3}$/u.test(replacement) &&
    [...source].every((character, at) => (digitLikeLetters[character] ?? character) === replacement[at]);
  if (kind === 'word') return /^[a-z]+$/u.test(replacement) && replacement.length === source.length &&
    [...source].every((character, at) => character === replacement[at] || letterLikeDigits[character]?.includes(replacement[at]));
  return false;
}

function hasContextualAsciiCandidate(text) {
  return Array.from(text.matchAll(/[iIlr] [0-9]{3}|[A-Za-z0-9]+/gu)).some(match =>
    asciiReviewKind(text, match.index, match.index + match[0].length));
}

function isProtectedOcrText(text) {
  if (/[=`<>]|https?:\/\//u.test(text)) return true;
  const tokens = text.trim().split(/\s+/u);
  return tokens.every(token => /^(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]+$/u.test(token)) &&
    !hasContextualAsciiCandidate(text);
}

export function isContextualOcrSubstitution(text, start, end, replacement) {
  return (hanGlyph.test(text.slice(start, end)) && hanGlyph.test(replacement)) ||
    contextualAsciiMatches(text, start, end, replacement);
}

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function probability(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function textOf(value) {
  if (typeof value === 'string') return value;
  const text = value?.text ?? value?.str;
  return typeof text === 'string' ? text : '';
}

function rectangle(value, page = {}) {
  let coordinates = value?.region ?? value?.box ?? value?.bbox ?? value?.bounds ?? value;
  if (Array.isArray(coordinates)) {
    if (coordinates.length >= 4 && coordinates.every(point => Array.isArray(point) && point.length === 2 &&
      point.every(Number.isFinite))) {
      const xs = coordinates.map(point => point[0]);
      const ys = coordinates.map(point => point[1]);
      coordinates = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    if (coordinates.length !== 4 || !coordinates.every(Number.isFinite)) return null;
    const [x, y, right, bottom] = coordinates;
    coordinates = { x, y, width: right - x, height: bottom - y };
  }
  const { x, y, width, height } = coordinates ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y) || !positive(width) || !positive(height)) return null;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = positive(page.imageWidth) ? Math.min(x + width, page.imageWidth) : x + width;
  const bottom = positive(page.imageHeight) ? Math.min(y + height, page.imageHeight) : y + height;
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function unionOf(regions) {
  const boxes = regions.filter(Boolean);
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map(box => box.x));
  const y = Math.min(...boxes.map(box => box.y));
  const right = Math.max(...boxes.map(box => box.x + box.width));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  return { x, y, width: right - x, height: bottom - y };
}

function intersection(a, b) {
  if (!a || !b) return { width: 0, height: 0, area: 0 };
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return { width, height, area: width * height };
}

function area(box) {
  return box ? box.width * box.height : 0;
}

function overlapRatio(a, b) {
  return a && b ? intersection(a, b).area / Math.min(area(a), area(b)) : 0;
}

function boxFields(box) {
  return box ?? { x: null, y: null, width: null, height: null };
}

function matchText(text) {
  const compact = text.normalize('NFC').trim().replace(/\s+/gu, ' ');
  return compact.replace(/(\p{Script=Han}) (?=\p{Script=Han}|[，。！？；、])/gu, '$1');
}

function glyphSequence(text) {
  return Array.from(graphemes.segment(text), item => item.segment).filter(glyph => /\S/u.test(glyph));
}

function locationCandidate(a, b) {
  if (!a || !b) return 0;
  const { width, height } = intersection(a, b);
  const centerDifference = Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
  if (height < Math.min(a.height, b.height) * .55 || centerDifference > Math.max(a.height, b.height) * .45) {
    return 0;
  }
  if (width < Math.min(a.width, b.width) * .38) return 0;
  return (height / Math.max(a.height, b.height) + width / Math.max(a.width, b.width)) / 2;
}

function providerGeometry(value) {
  const native = value?.nativeBox;
  const quad = value?.quad;
  return {
    ...(native && [native.x, native.y, native.width, native.height].every(Number.isFinite) ? {
      nativeBox: { x: native.x, y: native.y, width: native.width, height: native.height },
    } : {}),
    ...(Array.isArray(quad) && quad.length === 4 && quad.every(point =>
      Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)) ? { quad: quad.map(point => [...point]) } : {}),
    ...(typeof value?.confidenceStatus === 'string' ? { confidenceStatus: value.confidenceStatus } : {}),
    ...(typeof value?.geometryStatus === 'string' ? { geometryStatus: value.geometryStatus } : {}),
  };
}

function normalizePieces(values, page) {
  if (!Array.isArray(values)) return [];
  return values.map((value, index) => {
    const region = rectangle(value, page);
    return {
      id: String(value?.id ?? index + 1),
      text: textOf(value),
      confidence: probability(value?.confidence ?? value?.score),
      region,
      ...boxFields(region),
      ...providerGeometry(value),
      ...(value?.geometryStatus === 'pdf-operator-ink' && Number.isInteger(value.textOffset) && value.textOffset >= 0
        ? { textOffset: value.textOffset } : {}),
    };
  }).filter(piece => piece.text.trim() || piece.region);
}

function normalizeRows(values, source, page) {
  const engine = typeof values?.engine === 'string' ? values.engine : null;
  if (!Array.isArray(values)) {
    const raw = textOf(values);
    values = Array.isArray(values?.lines) && values.lines.length ? values.lines : raw.split(/\r?\n/u);
  }
  const used = new Set();
  return values.map((value, index) => {
    const words = normalizePieces(value?.words, page);
    const glyphs = normalizePieces(value?.glyphs, page);
    const region = rectangle(value, page) ?? unionOf([...words, ...glyphs].map(piece => piece.region));
    const requestedId = String(value?.id ?? `${source}-${index + 1}`);
    let id = requestedId;
    for (let suffix = 2; used.has(id); suffix += 1) id = `${requestedId}-${suffix}`;
    used.add(id);
    return {
      id,
      index,
      source,
      engine: typeof value?.engine === 'string' ? value.engine : engine,
      text: textOf(value),
      confidence: probability(value?.confidence ?? value?.score),
      region,
      direction: value?.direction ?? value?.dir,
      ...boxFields(region),
      ...providerGeometry(value),
      words,
      glyphs,
    };
  }).filter(row => row.text.trim() || row.region);
}

function orderForReading(rows) {
  const located = rows.filter(row => row.region).sort((a, b) => a.y - b.y || a.x - b.x || a.index - b.index);
  const ordered = [];
  let baseline = [];
  for (const row of located) {
    const first = baseline[0];
    if (first && Math.abs(first.y + first.height / 2 - row.y - row.height / 2) >
      Math.min(first.height, row.height) * .48) {
      ordered.push(...baseline.sort((a, b) => a.x - b.x || a.index - b.index));
      baseline = [];
    }
    baseline.push(row);
  }
  ordered.push(...baseline.sort((a, b) => a.x - b.x || a.index - b.index));
  ordered.push(...rows.filter(row => !row.region));
  return ordered;
}

function verticalBody(rows) {
  const columns = rows.filter(row => row.direction === 'ttb' ||
    (row.height >= row.width * 2.2 && Array.from(row.text).filter(character => eastAsian.test(character)).length >= 3));
  if (columns.length < 2 || columns.length * 2 <= rows.length) return null;
  const top = Math.min(...columns.map(row => row.y));
  const bottom = Math.max(...columns.map(row => row.y + row.height));
  const other = rows.filter(row => !columns.includes(row));
  if (other.some(row => row.y < bottom && row.y + row.height > top)) return null;
  const trackWidth = median(columns.map(row => row.width));
  const tracks = [];
  for (const row of columns.toSorted((a, b) => centerX(b) - centerX(a))) {
    const track = tracks.at(-1);
    if (track && Math.abs(centerX(row) - centerX(track[0])) <= trackWidth * .5) track.push(row);
    else tracks.push([row]);
  }
  if (tracks.length < 2) return null;
  return [...other.filter(row => row.y + row.height <= top),
    ...tracks.flatMap(track => track.toSorted((a, b) => a.y - b.y)), ...other.filter(row => row.y >= bottom)];
}

function horizontalColumnCut(rows) {
  const sorted = rows.filter(row => row.direction !== 'ttb' && row.width >= row.height * 1.8 && row.text.length >= 4)
    .toSorted((a, b) => a.y - b.y);
  if (sorted.length < 6 || sorted.length > 180) return null;
  const height = median(sorted.map(row => row.height));
  const minGutter = height * 2;
  const centerY = row => row.y + row.height / 2;
  const candidates = new Set();
  for (const [index, first] of sorted.entries()) {
    for (const second of sorted.slice(index + 1)) {
      if (second.y - first.y > height) break;
      if (Math.abs(centerY(first) - centerY(second)) > height * .8) continue;
      const [left, right] = first.x < second.x ? [first, second] : [second, first];
      if (right.x - left.x - left.width < minGutter) continue;
      candidates.add(Math.round((left.x + left.width + right.x) / 4) * 2);
    }
  }
  let best = null;
  for (const cut of candidates) {
    const left = sorted.filter(row => row.x + row.width <= cut);
    const right = sorted.filter(row => row.x >= cut);
    if (left.length < 3 || right.length < 3) continue;
    let paired = 0;
    let lastY = -Infinity;
    let rightIndex = 0;
    for (const row of left) {
      const y = centerY(row);
      while (rightIndex < right.length && centerY(right[rightIndex]) < y - height * .8) rightIndex++;
      const peer = right[rightIndex];
      if (!peer || Math.abs(centerY(peer) - y) > height * .8 || peer.x - row.x - row.width < minGutter ||
        y - lastY < height * .7) continue;
      paired++;
      rightIndex++;
      lastY = y;
    }
    if (paired < 3) continue;
    const score = paired - (sorted.length - left.length - right.length) * .2;
    if (!best || score > best.score) best = { cut, score };
  }
  return best?.cut ?? null;
}

function automaticReadingOrder(ordered, protectedRegions) {
  const located = ordered.filter(row => row.region);
  const unlocated = ordered.filter(row => !row.region);
  const vertical = verticalBody(located);
  if (vertical) return { lines: [...vertical, ...unlocated], layout: 'single' };
  const protectedRow = row => protectedRegions.some(region => intersection(row.region, region).area >= area(row.region) * .5);
  const body = located.filter(row => !protectedRow(row));
  const cut = horizontalColumnCut(body);
  if (cut === null) return { lines: ordered, layout: 'single' };
  const lines = [];
  const rtl = body.filter(row => row.direction === 'rtl').length > body.length / 2;
  let left = [];
  let right = [];
  function flush() {
    lines.push(...(rtl ? right : left), ...(rtl ? left : right));
    left = [];
    right = [];
  }
  for (const row of located) {
    if (protectedRow(row) || (row.x < cut && row.x + row.width > cut)) {
      flush();
      lines.push(row);
    } else if (row.x + row.width <= cut) left.push(row);
    else right.push(row);
  }
  flush();
  return { lines: [...lines, ...unlocated], layout: 'double' };
}

function scoreFor(row) {
  const confidences = [...row.words, ...row.glyphs].map(piece => piece.confidence).filter(score => score !== null);
  return row.confidence ?? (confidences.length ? Math.min(...confidences) : null);
}

function issue(kind, region, detail, severity = 'warning') {
  return { kind, region, detail, severity, status: 'pending' };
}

function coalesceRows(rows) {
  const result = [];
  const ordered = rows.toSorted((a, b) => {
    return Number(unreadableGlyph.test(a.text)) - Number(unreadableGlyph.test(b.text)) ||
      (scoreFor(b) ?? -1) - (scoreFor(a) ?? -1) || a.index - b.index;
  });
  for (const row of ordered) {
    const match = result.find(candidate => {
      const common = intersection(candidate.row.region, row.region).area;
      const widest = Math.max(area(candidate.row.region), area(row.region));
      if (!widest || !locationCandidate(candidate.row.region, row.region)) return false;
      const sameText = matchText(candidate.row.text) === matchText(row.text);
      return common / widest >= (sameText ? .68 : .83);
    });
    if (!match) {
      result.push({ row, alternate: [], issues: [] });
      continue;
    }
    const duplicate = matchText(match.row.text) === matchText(row.text);
    match.alternate.push(row);
    match.issues.push(issue(duplicate ? 'duplicate-line' : 'overlap-line', row.region,
      { kept: match.row.id, other: row.id }, duplicate ? 'info' : 'warning'));
  }
  return result.sort((a, b) => a.row.index - b.row.index);
}

function bestNative(row, entries, preserveIndexFragments = false) {
  let best = null;
  for (const entry of entries) {
    const position = locationCandidate(row.region, entry.row.region);
    if (!position) continue;
    const sameText = matchText(row.text) === matchText(entry.row.text);
    if (preserveIndexFragments && !sameText && position < .83) continue;
    const score = position + (sameText ? 1 : 0);
    if (!best || score > best.score) best = { entry, score };
  }
  return best?.entry ?? null;
}

function splitByWordEvidence(entry, nativeEntries) {
  const { row } = entry;
  const { words } = row;
  if (!row.region || words.length < 2 || words.some(word => !word.region)) return [entry];
  const owners = words.map(word => bestNative(word, nativeEntries));
  const uniqueOwners = new Set(owners.filter(Boolean));
  if (!uniqueOwners.size || new Set(owners).size === 1) return [entry];
  if (uniqueOwners.size === 1) {
    const [owner] = uniqueOwners;
    if (intersection(row.region, owner.row.region).width > row.width * .73) return [entry];
  }
  let nextOffset = 0;
  const offsets = words.map(word => {
    const offset = row.text.indexOf(word.text, nextOffset);
    if (offset >= 0) nextOffset = offset + word.text.length;
    return offset;
  });
  if (offsets.includes(-1)) return [entry];
  const sections = [];
  let start = 0;
  for (let end = 1; end <= words.length; end += 1) {
    if (end < words.length && owners[end] === owners[start]) continue;
    const selectedWords = words.slice(start, end);
    const glyphEnd = end < words.length ? offsets[end] : row.text.length;
    const text = row.text.slice(start ? offsets[start] : 0, glyphEnd).trim();
    const region = unionOf(selectedWords.map(word => word.region));
    const glyphs = row.glyphs.filter(glyph => overlapRatio(glyph.region, region) > .5);
    sections.push({
      row: {
        ...row,
        id: `${row.id}#${sections.length + 1}`,
        text,
        region,
        ...region,
        words: selectedWords,
        glyphs,
        parentId: row.id,
        parentText: row.text,
      },
      alternate: sections.length ? [] : entry.alternate,
      issues: sections.length ? [] : entry.issues,
      owner: owners[start],
    });
    start = end;
  }
  return sections;
}

function inspectGlyphs(row) {
  const issues = [];
  const visible = row.glyphs.filter(glyph => glyph.region && glyph.text.trim());
  const ordered = visible.toSorted((a, b) => a.x - b.x || a.y - b.y);
  const retained = [];
  for (const glyph of ordered) {
    if (glyph.confidence !== null && glyph.confidence < .85 && hanGlyph.test(glyph.text)) {
      issues.push(issue('weak-glyph', glyph.region, { glyph: glyph.text, score: glyph.confidence }));
    }
    const match = retained.find(other => overlapRatio(glyph.region, other.region) >= .72);
    if (!match) {
      retained.push(glyph);
      continue;
    }
    const duplicate = matchText(glyph.text) === matchText(match.text);
    issues.push(issue(duplicate ? 'duplicate-glyph' : 'overlap-glyph', glyph.region,
      { glyph: glyph.text, other: match.text, graphemeId: glyph.id }, duplicate ? 'warning' : 'error'));
  }
  const partialNative = row.source === 'native' && row.glyphs.some(glyph => glyph.geometryStatus === 'pdf-operator-ink');
  if (!partialNative && row.glyphs.length && retained.flatMap(glyph => glyphSequence(glyph.text)).length < glyphSequence(row.text).length) {
    issues.push(issue('missing-glyph-box', row.region, {
      expected: glyphSequence(row.text).length,
      located: retained.flatMap(glyph => glyphSequence(glyph.text)).length,
    }, 'error'));
  }
  if (!partialNative && row.glyphs.length && retained.length && !issues.some(entry => entry.kind === 'overlap-glyph') &&
    retained.flatMap(glyph => glyphSequence(glyph.text)).join('') !== glyphSequence(row.text).join('')) {
    issues.push(issue('glyph-text-disagreement', row.region, { text: row.text }, 'warning'));
  }
  return issues;
}

function confidenceFor(row, agreement, issues) {
  const score = scoreFor(row);
  const levels = issues.some(finding => finding.status === 'pending' && finding.severity === 'error') ? 'low'
    : agreement === 'disputed' || issues.some(finding => finding.status === 'pending' && finding.severity === 'warning')
      ? 'medium'
      : null;
  const measuredLevel = score === null ? null : score >= .90 ? 'high' : score >= .72 ? 'medium' : 'low';
  const maximum = measuredLevel === 'low' ? 'low' : levels;
  return {
    score,
    level: maximum ?? measuredLevel ?? (agreement === 'matched' || row.source === 'native' ? 'high' : 'unknown'),
    measured: score !== null,
    basis: score !== null ? 'engine' : agreement === 'matched' ? 'source-agreement'
      : row.source === 'native' ? 'embedded-text' : 'unavailable',
    agreement,
  };
}

function evidence(row) {
  return { ...row, confidence: scoreFor(row) };
}

function makeReviewedLine(entry, alternatives, issueList, reservedIds) {
  const row = entry.row;
  const all = [...entry.alternate, ...alternatives];
  const comparisons = all.filter(other => other.source !== row.source);
  const agreement = !comparisons.length ? 'single-source'
    : comparisons.some(other => matchText(other.text) !== matchText(row.text)) ? 'disputed' : 'matched';
  let findings = [...entry.issues, ...issueList, ...inspectGlyphs(row)];
  if (agreement === 'disputed') {
    findings.push(issue('source-disagreement', row.region, { alternatives: comparisons.map(other => other.text) }));
  }
  if (unreadableGlyph.test(row.text)) findings.push(issue('unreadable-glyph', row.region, { text: row.text }, 'error'));
  if (!row.text.trim()) findings.push(issue('missing-line-text', row.region, {}, 'error'));
  if (!row.region) findings.push(issue('missing-line-box', null, {}));
  const score = scoreFor(row);
  if (score !== null && score < .72) findings.push(issue('low-confidence', row.region, { score }, 'warning'));
  const originalId = row.id;
  let id = originalId;
  for (let suffix = 2; reservedIds.has(id); suffix += 1) id = `${originalId}-${suffix}`;
  reservedIds.add(id);
  findings = findings.map((finding, index) => ({ ...finding, lineId: id, id: `${id}:finding-${index + 1}` }));
  return {
    ...row,
    id,
    originalText: row.text,
    original: evidence(row),
    alternatives: all.map(evidence),
    findings,
    confidence: confidenceFor(row, agreement, findings),
  };
}

function addInkEvidence(lines, detector, page) {
  const observations = Array.isArray(detector) ? detector : detector?.regions ?? [];
  const pageFindings = [];
  const byLine = new Map();
  for (const [index, item] of observations.entries()) {
    const region = rectangle(item, page);
    if (!region || item.artifact || item.inkCoverage === 0) continue;
    const associated = lines.find(line => line.glyphs.some(glyph => overlapRatio(region, glyph.region) >= .5) ||
      line.words.some(word => overlapRatio(region, word.region) >= .5));
    if (associated) continue;
    const owner = lines.find(line => overlapRatio(region, line.region) >= .5);
    if (owner && !owner.glyphs.length && !owner.words.length) continue;
    const findings = owner ? (byLine.get(owner.id) ?? []) : pageFindings;
    findings.push({
      ...issue('unrecognized-ink', region, { inkCoverage: probability(item.inkCoverage) }, 'warning'),
      id: `${owner?.id ?? 'page'}:ink-${index + 1}`,
      lineId: owner?.id ?? null,
    });
    if (owner) byLine.set(owner.id, findings);
  }
  return {
    pageFindings,
    lines: lines.map(line => {
      const extra = byLine.get(line.id);
      if (!extra) return line;
      const findings = [...line.findings, ...extra];
      return { ...line, findings, confidence: confidenceFor(line.original, line.confidence.agreement, findings) };
    }),
  };
}

function summarize(review) {
  const { lines, pageFindings } = review;
  const scores = lines.filter(line => line.confidence.measured).map(line => line.confidence.score);
  const score = scores.length ? scores.reduce((total, value) => total + value, 0) / scores.length : null;
  const findings = [...lines.flatMap(line => line.findings), ...pageFindings];
  const levels = new Set(lines.map(line => line.confidence.level));
  const status = findings.some(finding => finding.status === 'pending' && finding.severity !== 'info') ? 'pending' : 'clear';
  let level = 'unknown';
  if (levels.has('low')) level = 'low';
  else if (levels.has('medium') || pageFindings.length || (levels.has('high') && levels.has('unknown'))) level = 'medium';
  else if (levels.has('high')) level = 'high';
  return {
    ...review,
    text: review.reflow?.text ?? lines.map(line => line.text).join('\n'),
    findings,
    status,
    confidence: { score, level, measuredLines: scores.length, lineCount: lines.length },
  };
}

function insetRows(lines) {
  const widths = lines.map(line => line.width).filter(positive).toSorted((a, b) => a - b);
  const full = widths[Math.floor(widths.length * .82)];
  const inset = new Set();
  if (widths.length < 8 || !full || widths.filter(width => width >= full * .8).length < 3) return inset;
  for (let start = 0; start < lines.length; start++) {
    const first = lines[start];
    if (!first.width || first.width > full * .48 || !first.height || !eastAsian.test(first.text)) continue;
    let end = start + 1;
    for (; end < lines.length; end++) {
      const row = lines[end];
      const prior = lines[end - 1];
      if (!row.width || row.width > full * .48 || Math.abs(row.x - first.x) > first.height * .25 ||
        row.y - prior.y < first.height * .65 || row.y - prior.y > first.height * 1.9 || !eastAsian.test(row.text)) break;
    }
    const before = lines[start - 1];
    const after = lines[end];
    const gapBefore = before ? first.y - before.y - before.height : Infinity;
    const gapAfter = after ? after.y - lines[end - 1].y - lines[end - 1].height : Infinity;
    if (end - start >= 3 && gapBefore > first.height * 2 && gapAfter > first.height * 2) {
      for (let index = start + 1; index < end; index++) inset.add(lines[index]);
    }
    start = end - 1;
  }
  return inset;
}

function nativeParagraphStarts(lines) {
  const starts = new Set();
  if (!lines.some(line => line.source === 'ocr')) return starts;
  const prose = line => line?.source === 'native' && line.direction !== 'ttb' && line.width >= line.height * 8 &&
    line.text.length >= 38 && !eastAsian.test(line.text);
  const wideRows = lines.filter(prose);
  if (wideRows.length < 6) return starts;
  const margins = wideRows.map(line => line.x).sort((a, b) => a - b);
  const left = margins[Math.floor(margins.length * .32)];
  for (let index = 1; index < lines.length - 1; index++) {
    const [previous, current, following] = lines.slice(index - 1, index + 2);
    if (![previous, current, following].every(prose) || !/[.!?][”'’"]?$/u.test(previous.text.trimEnd())) continue;
    const height = current.height;
    const indent = current.x - left;
    const samePitch = [current.y - previous.y, following.y - current.y].every(pitch => pitch > height * .9 && pitch < height * 2.3);
    if (samePitch && indent >= height * 1.3 && indent <= height * 3 && Math.abs(following.x - left) < height * .42) starts.add(current);
  }
  return starts;
}

function ocrLineSeparator(previous, line, value, imageHeight, index, inset) {
  if (previous.direction === 'ttb' || line.direction === 'ttb') return '\n';
  const first = rectangle(previous);
  const second = rectangle(line);
  if (!first || !second) return '\n';
  const previousText = previous.text.trimEnd();
  const last = [...previousText].at(-1);
  const next = [...value][0];
  const gap = second.y - first.y - first.height;
  const height = Math.max(first.height, second.height);
  const indent = second.x - first.x;
  const overlap = intersection(first, second).width;
  if (inset.has(line)) return '\n\n';
  if (previous.readingDashBreaks?.source === previous.text && previous.readingDashBreaks.offsets?.length) return '\n\n';
  if (second.y >= imageHeight * .86 && second.width <= second.height * 1.95 && /^\d{1,4}$/u.test(value)) return '\n\n';
  if (second.y >= imageHeight * .75 && /^\[\d{1,3}\]\s*\p{Script=Han}/u.test(value)) return '\n\n';
  if (second.y >= imageHeight * .57 && second.height <= first.height * 1.12 &&
      gap >= height * .76 && /^[①-⑳]\s*\p{L}/u.test(value)) return '\n\n';
  if (second.y >= imageHeight * .65 && gap >= height * 1.15 && /^\*\s+\p{Lu}/u.test(value)) return '\n\n';
  if (index === 1 && first.y < imageHeight * .1 && eastAsian.test(previousText) && !/\p{Script=Latin}{5}/u.test(previousText) &&
    /^\p{Script=Latin}{2,}[^。！？]{15,}$/u.test(value) && second.height < first.height * .98) return '\n\n';
  const sameColumn = first.width >= first.height * 1.25 && second.width >= second.height * 1.25 &&
    overlap >= Math.min(first.width, second.width) * .35 && Math.abs(indent) < height * 2.75;
  if (!sameColumn || gap < -.22 * height || gap > 2.05 * height || first.width < second.width * .56) return '\n\n';

  // A short standalone chapter heading can be as wide as the next line.
  // Keep ordinary inline references and tight wraps attached to the prose.
  const heading = /^第\s*[0-9０-９零〇一二三四五六七八九十百千万两]{1,7}\s*[章节卷篇部](?![的中里])[^\n,，。；;！!？?]{0,18}$/u;
  if (gap >= height * .48 && (heading.test(previousText) ||
      (/[。！？]$/u.test(previousText) && heading.test(value)))) return '\n\n';

  const orderedItem = /^(?:[（(][0-9０-９]{1,3}[)）]|[0-9０-９]{1,3}[)）.．、])(?=\S)/u.test(value);
  const shortEnd = first.width < second.width * .82 || indent >= height * .7;
  const sectionEnd = /[。！？]$/u.test(previousText) && shortEnd;
  const nextNumberedClause = /[；;：:]$/u.test(previousText) && /^[0-9０-９]/u.test(value);
  const shortLead = [...previousText].length <= 14 && [...value].length >= 20 && first.width < second.width * .72;
  if (orderedItem || sectionEnd || nextNumberedClause || shortLead) return '\n\n';
  if (last === '》' && /^[（(]第\d/u.test(value)) return '';
  if (eastAsian.test(last) && /^[AB]\d{1,5}(?=\p{Script=Han})/u.test(value)) return '';
  const compact = (eastAsian.test(last) && (eastAsian.test(next) || /[。！？、，）”’]/u.test(next))) ||
    (eastAsian.test(next) && /[，、”’）)】【。！？；：]/u.test(last));
  return compact ? '' : ' ';
}

export function ocrRasterEdits(line) {
  const evidence = line.readingRasterEdits;
  return evidence?.source === line.text && Array.isArray(evidence.edits) ? evidence.edits.filter(edit =>
    Number.isSafeInteger(edit.offset) && Number.isSafeInteger(edit.end) && edit.offset >= 0 && edit.end > edit.offset &&
    edit.end <= line.text.length && typeof edit.text === 'string') : [];
}

function marginalRows(lines, pageWidth) {
  if (!positive(pageWidth) || !Array.isArray(lines)) return [];
  const located = lines.filter(line => typeof line?.text === 'string' && line.text.trim() && rectangle(line));
  const body = located.filter(line => line.direction !== 'ttb' && line.width >= pageWidth * .46 && line.width >= line.height * 6);
  if (body.length < 4) return [];
  const height = median(body.map(line => line.height));
  const left = median(body.map(line => line.x));
  const right = median(body.map(line => line.x + line.width));
  const outside = line => (line.x <= pageWidth * .12 && line.x + line.width <= left - height * .45) ||
    (line.x + line.width >= pageWidth * .88 && line.x >= right + height * .45);
  return located.filter(line => line.height >= Math.max(height * 2.8, line.width * 2.8) &&
    line.width <= Math.min(pageWidth * .08, height * 2.7) && outside(line) &&
    body.filter(row => row.y >= line.y - height && row.y + row.height <= line.y + line.height + height).length >= 3);
}

// Stored positioned models retain the original order and exact observations.
// An independent OCR line can be matched by occurrence without mistaking an
// identical main title for the copy printed in the margin.
export function ocrMarginSpeechRanges(text, model) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const rows = model?.rows;
  const marginal = marginalRows(rows, 1);
  if (!marginal.length) return [];
  const key = value => normalizeReadingGlyphs(value).replace(/\s+/gu, '');
  const spans = [...text.matchAll(/[^\r\n]+/gu)].map(hit => ({ start: hit.index, end: hit.index + hit[0].length, key: key(hit[0]) }));
  const tail = spans.slice(-marginal.length);
  const relocated = spans.length > marginal.length && marginal.every((row, index) => key(row.text) === tail[index].key);
  return marginal.flatMap((row, index) => {
    const target = key(row.text);
    const observations = rows.filter(item => typeof item?.text === 'string' && key(item.text) === target);
    const matches = spans.filter(span => span.key === target);
    if (matches.length !== observations.length) return [];
    const { start, end } = relocated ? tail[index] : matches[observations.indexOf(row)];
    return [{ start, end, reason: 'margin-note' }];
  });
}

export function ocrNarrationRanges(text, model, margins = ocrMarginSpeechRanges(text, model)) {
  let bodyEnd = text.length;
  for (const range of margins.toSorted((a, b) => b.start - a.start)) {
    if (range.end > bodyEnd || text.slice(range.end, bodyEnd).trim()) break;
    bodyEnd = range.start;
  }
  const body = text.slice(0, bodyEnd);
  return [...speechFootnoteRanges(body, model), ...speechPageNumberRanges(body, model), ...margins];
}

export function ocrReadingLayout(review) {
  if (typeof review?.reflow?.text === 'string') return { text: review.reflow.text, speechExclusions: [] };
  if (!Array.isArray(review?.lines) || !review.lines.length) return { text: normalizeOcrReadingText(review?.text ?? ''), speechExclusions: [] };
  const imageHeight = positive(review.imageHeight) ? review.imageHeight : Infinity;
  const marginal = review.preserveIndexFragments ? [] : marginalRows(review.lines, review.imageWidth);
  const margins = new Set(marginal);
  const body = marginal.length ? review.lines.filter(line => !margins.has(line)) : review.lines;
  const lines = marginal.length ? [...body, ...marginal] : body;
  const inset = insetRows(body);
  const nativeStarts = nativeParagraphStarts(body);
  const speechExclusions = [];
  let previous;
  let text = '';
  for (const [index, line] of lines.entries()) {
    let source = line.text;
    const omission = line.readingOmission;
    if (omission && omission.source === source && /^。\s*$/u.test(source.slice(omission.offset))) source = source.slice(0, omission.offset);
    const rasterEdits = ocrRasterEdits(line);
    const insertions = [...rasterEdits];
    for (const [breaks, text] of [[line.readingWordBreaks, ' '], [line.readingDashBreaks, '\n\n——']]) {
      if (Array.isArray(breaks?.offsets) && breaks.source === line.text) {
        for (const offset of breaks.offsets) insertions.push({ offset, end: offset, text });
      }
    }
    const heading = line.readingHeadingBreak;
    if (heading && heading.source === line.text) insertions.push({ offset: heading.start, end: heading.end, text: '\n\n' });
    for (const { offset, end, text } of insertions.toSorted((a, b) => b.offset - a.offset)) {
      source = source.slice(0, offset) + text + source.slice(end);
    }
    let value = source?.trim().replace(ocrCjkSpacing, '').replace(ocrCjkSingleDigit, '$1$2');
    const repeatedFootnote = line.y >= imageHeight * .82 && /^([①-⑳])\s+(?=\d{4}年)/u.exec(value ?? '');
    if (repeatedFootnote && previous?.text?.includes(repeatedFootnote[1])) value = value.slice(repeatedFootnote[0].length);
    if (index === 0 && line.y < review.imageHeight * .12 && /^\d{1,5}$/u.test(lines[1]?.text ?? '')) {
      value = value?.replace(/^(\d)\s+(?=\p{Script=Han}{3,24}$)/u, '$1');
    }
    if (!value) continue;
    const margin = margins.has(line);
    if (previous) {
      let join = margin || review.preserveIndexFragments || nativeStarts.has(line) ? '\n\n' :
        ocrLineSeparator(previous, line, value, imageHeight, index, inset);
      // Only join physical wraps. Preserve lexical hyphens and remove discretionary ones.
      if (join === ' ') {
        if (/\p{Script=Latin}[-‐\u00ad]$/u.test(text) && /^\p{Ll}/u.test(value)) {
          if (text.endsWith('\u00ad')) text = text.slice(0, -1);
          join = '';
        } else if (/[(（[【“‘「『《]$/u.test(text) || /^[,.;:!?，。；：！？、)\]】”’」』》]/u.test(value)) join = '';
      }
      text += join;
    }
    const start = text.length;
    text += rasterEdits.some(edit => edit.raised || edit.text === '……')
      ? value.replace(/[^…⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu, normalizeOcrReadingText)
      : normalizeOcrReadingText(value);
    if (margin && start < text.length) speechExclusions.push({ start, end: text.length, reason: 'margin-note' });
    previous = line;
  }
  return { text: text || normalizeOcrReadingText(review.text ?? ''), speechExclusions };
}

export function ocrReadingText(review) {
  return ocrReadingLayout(review).text;
}

export function reviewOcrPage({ nativeLines = [], ocrLines = [], imageWidth, imageHeight, detector, splitAt,
  layout = 'single', protectedRegions = [], preserveIndexFragments = false } = {}) {
  const page = {
    imageWidth: positive(imageWidth) ? imageWidth : positive(ocrLines?.imageWidth) ? ocrLines.imageWidth : null,
    imageHeight: positive(imageHeight) ? imageHeight : positive(ocrLines?.imageHeight) ? ocrLines.imageHeight : null,
  };
  const native = coalesceRows(normalizeRows(nativeLines, 'native', page));
  const ocrProvenance = !Array.isArray(ocrLines) && typeof ocrLines === 'object' && ocrLines !== null
    ? Object.fromEntries(['engine', 'schemaVersion', 'coordinateSpace', 'language', 'textAngle', 'confidenceStatus',
      'provider', 'providerVersion', 'onnxRuntimeVersion', 'model', 'modelFingerprint', 'glyphConfidenceStatus', 'glyphGeometryStatus']
      .filter(key => ocrLines[key] !== undefined).map(key => [key, ocrLines[key]]))
    : {};
  const observed = coalesceRows(normalizeRows(ocrLines, 'ocr', page));
  const ocr = preserveIndexFragments ? observed : observed.flatMap(entry => splitByWordEvidence(entry, native));
  const groups = new Map(native.map(entry => [entry, []]));
  const unmatched = [];
  for (const entry of ocr) {
    const owner = 'owner' in entry ? entry.owner : bestNative(entry.row, native, preserveIndexFragments);
    if (owner) groups.get(owner).push(entry);
    else unmatched.push(entry);
  }
  const ids = new Set();
  const lines = [];
  for (const [entry, matches] of groups) {
    const cleaner = matches.find(other => other.row.text.trim() && !unreadableGlyph.test(other.row.text));
    const selected = cleaner && (unreadableGlyph.test(entry.row.text) || !entry.row.text.trim()) ? cleaner : entry;
    const others = [entry, ...matches].filter(other => other !== selected);
    lines.push(makeReviewedLine(selected,
      others.flatMap(other => [other.row, ...other.alternate]),
      others.flatMap(other => other.issues), ids));
  }
  for (const entry of unmatched) lines.push(makeReviewedLine(entry, [], [], ids));
  let ordered;
  if (positive(splitAt) && (!preserveIndexFragments || layout === 'double' || layout === 'spread')) {
    ordered = { layout: 'double', lines: [
      ...orderForReading(lines.filter(line => line.region && line.x + line.width / 2 < splitAt)),
      ...orderForReading(lines.filter(line => !line.region || line.x + line.width / 2 >= splitAt)),
    ] };
  } else {
    const reading = orderForReading(lines);
    ordered = layout === 'auto' && !preserveIndexFragments ? automaticReadingOrder(reading, protectedRegions) : { lines: reading, layout: 'single' };
  }
  const ink = addInkEvidence(ordered.lines, detector, page);
  return summarize({ ...page, ...ink, layout: ordered.layout, ocrProvenance, corrections: [], nextCorrectionId: 1,
    ...(preserveIndexFragments ? { preserveIndexFragments } : {}) });
}

function mapPoint(matrix, x, y, scaleX, scaleY) {
  return [(matrix[0] * x + matrix[2] * y + matrix[4]) * scaleX,
    (matrix[1] * x + matrix[3] * y + matrix[5]) * scaleY];
}

function boundsFromPoints(points) {
  const xs = points.map(point => point[0]);
  const ys = points.map(point => point[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function runFromPdf(item, transform, scaleX, scaleY, index) {
  if (!item?.transform || item.transform.length !== 6 || !item.transform.every(Number.isFinite)) return null;
  const [a, b, c, d, x, y] = item.transform;
  const horizontal = Math.hypot(a, b);
  const vertical = Math.hypot(c, d);
  if (!horizontal || !vertical) return null;
  const height = positive(item.height) ? item.height : vertical;
  const width = positive(item.width) ? item.width : horizontal;
  const advance = item.dir === 'ttb' ? [-(c / vertical) * height, -(d / vertical) * height]
    : [(a / horizontal) * width, (b / horizontal) * width];
  const ascent = item.dir === 'ttb' ? [(a / horizontal) * width, (b / horizontal) * width]
    : [(c / vertical) * height, (d / vertical) * height];
  const anchor = mapPoint(transform, x, y, scaleX, scaleY);
  const next = mapPoint(transform, x + advance[0], y + advance[1], scaleX, scaleY);
  const peak = mapPoint(transform, x + ascent[0], y + ascent[1], scaleX, scaleY);
  const apex = mapPoint(transform, x + advance[0] + ascent[0], y + advance[1] + ascent[1], scaleX, scaleY);
  return {
    text: item.str,
    direction: item.dir ?? 'ltr',
    ...boundsFromPoints([anchor, next, peak, apex]),
    anchor, next,
    thickness: Math.hypot(peak[0] - anchor[0], peak[1] - anchor[1]),
    id: `run-${index + 1}`,
  };
}

function pdfRunGap(previous, run) {
  if (!previous || previous.direction !== run.direction) return null;
  const dx = previous.next[0] - previous.anchor[0];
  const dy = previous.next[1] - previous.anchor[1];
  const norm = Math.hypot(dx, dy);
  if (!norm) return null;
  const x = run.anchor[0] - previous.next[0];
  const y = run.anchor[1] - previous.next[1];
  const gap = (x * dx + y * dy) / norm;
  const offset = Math.abs(x * dy - y * dx) / norm;
  if (offset > Math.min(previous.thickness, run.thickness) * .36 ||
    gap > Math.max(previous.thickness, run.thickness) * 1.8 || gap < -norm * .55) return null;
  return gap;
}

export function normalizePdfTextItems(items, viewport, { scaleX = 1, scaleY = 1, glyphs } = {}) {
  const transform = viewport?.transform ?? [1, 0, 0, -1, 0, viewport?.height ?? 0];
  if (transform.length !== 6 || !transform.every(Number.isFinite) || !positive(scaleX) || !positive(scaleY)) return [];
  const input = Array.isArray(items) ? items : items?.items ?? [];
  const lines = [];
  let current = [];
  let text = '';
  function finishLine() {
    if (current.length && text.trim()) {
      const words = current.filter(run => run.text.trim()).map(run => ({
        id: run.id, text: run.text, x: run.x, y: run.y, width: run.width, height: run.height,
      }));
      lines.push({
        text,
        ...unionOf(words),
        direction: current[0].direction,
        words,
        ...(glyphs?.size ? { glyphs: current.flatMap(run => run.glyphs) } : {}),
      });
    }
    current = [];
    text = '';
  }
  for (const [index, item] of input.entries()) {
    if (typeof item?.str !== 'string') continue;
    if (!item.str) {
      if (item.hasEOL) finishLine();
      continue;
    }
    const run = runFromPdf(item, transform, scaleX, scaleY, index);
    if (!run) continue;
    if (!run.text.trim() && Math.hypot(run.next[0] - run.anchor[0], run.next[1] - run.anchor[1]) > run.thickness * 3) {
      finishLine();
      continue;
    }
    const previous = current.at(-1);
    const gap = pdfRunGap(previous, run);
    if (previous && gap === null) finishLine();
    const after = Array.from(text).at(-1);
    const before = Array.from(run.text)[0];
    if (gap > run.thickness * .15 && /[\p{L}\p{N}]/u.test(after ?? '') &&
      /[\p{L}\p{N}]/u.test(before) && !eastAsian.test(after) && !eastAsian.test(before)) text += ' ';
    run.glyphs = (glyphs?.get(index) ?? []).map(glyph => ({ ...glyph, textOffset: text.length + glyph.textOffset,
      x: glyph.x * scaleX, y: glyph.y * scaleY, width: glyph.width * scaleX, height: glyph.height * scaleY,
      quad: glyph.quad.map(([x, y]) => [x * scaleX, y * scaleY]) }));
    text += run.text;
    current.push(run);
    if (item.hasEOL) finishLine();
  }
  finishLine();
  return lines;
}

function updateLine(review, lineId, change) {
  return review.lines.map(line => line.id === lineId ? change(line) : line);
}

function correctedLine(line, text, correctionId, glyphs = line.glyphs, resolvedFindingIds) {
  const resolved = resolvedFindingIds && new Set(resolvedFindingIds);
  const findings = line.findings.map(finding => {
    const matchingCorrection = correctionId && (!resolved || resolved.has(finding.id)) ? correctionId : null;
    return { ...finding, status: matchingCorrection ? 'resolved' : 'pending', resolvedBy: matchingCorrection };
  });
  const confidence = confidenceFor(line.original, line.confidence.agreement, findings);
  return { ...line, text, findings, glyphs, confidence, correctionId: correctionId ?? null };
}

export function applyOcrCorrection(review, {
  lineId, text, reason, source = 'manual', previousCorrectionId, at, glyphs, evidence: proof, resolvedFindingIds,
} = {}) {
  const line = review.lines.find(candidate => candidate.id === lineId);
  if (!line || typeof text !== 'string' || text === line.text) return review;
  const serial = review.nextCorrectionId;
  const correction = {
    id: `correction-${serial}`,
    lineId,
    before: line.text,
    after: text,
    source,
    reason: typeof reason === 'string' ? reason : '',
    active: true,
    previousCorrectionId: previousCorrectionId ?? line.correctionId ?? null,
    precedingCorrectionId: line.correctionId ?? null,
    ...(typeof at === 'string' ? { at } : {}),
    ...(Array.isArray(glyphs) ? { beforeGlyphs: line.glyphs, afterGlyphs: glyphs } : {}),
    ...(Array.isArray(proof) ? { evidence: proof } : {}),
    ...(resolvedFindingIds ? { resolvedFindingIds } : {}),
  };
  const corrections = review.corrections.map(event => event.lineId === lineId ? { ...event, active: false } : event);
  corrections.push(correction);
  return summarize({
    ...review,
    reflow: undefined,
    nextCorrectionId: serial + 1,
    corrections: corrections.slice(-maximumCorrections),
    lines: updateLine(review, lineId, previous => correctedLine(previous, text, correction.id, glyphs, resolvedFindingIds)),
  });
}

export function revertOcrCorrection(review, correctionId) {
  const event = review.corrections.find(correction => correction.id === correctionId && correction.active);
  if (!event) return review;
  const previousId = 'precedingCorrectionId' in event ? event.precedingCorrectionId : event.previousCorrectionId;
  const prior = review.corrections.find(correction => correction.id === previousId && !correction.deactivated);
  const corrections = review.corrections.map(correction => {
    if (correction.id === event.id) return { ...correction, active: false, reverted: true };
    if (correction.id === prior?.id) return { ...correction, active: true };
    return correction;
  });
  return summarize({
    ...review,
    reflow: undefined,
    corrections,
    lines: updateLine(review, event.lineId, line => correctedLine(line, prior?.after ?? event.before,
      prior?.id ?? (event.before !== line.originalText ? previousId : null), event.beforeGlyphs ?? line.glyphs,
      prior?.resolvedFindingIds)),
  });
}

export function restoreOcrCorrection(review, correctionId, { lineId, at } = {}) {
  const event = review.corrections.find(correction => correction.id === correctionId);
  const line = review.lines.find(candidate => candidate.id === (lineId ?? event?.lineId));
  if (!line || (!event && correctionId !== 'original')) return review;
  return applyOcrCorrection(review, {
    lineId: line.id,
    text: event?.after ?? line.originalText,
    source: 'restored',
    previousCorrectionId: event?.id ?? null,
    at,
    glyphs: event?.afterGlyphs ?? line.original.glyphs,
    resolvedFindingIds: event?.resolvedFindingIds ?? (correctionId === 'original' ? [] : undefined),
  });
}

export function carryOcrCorrectionHistory(nextReview, previousReview) {
  if (!Array.isArray(previousReview?.corrections) || !previousReview.corrections.length) return nextReview;
  const start = Math.max(1, previousReview.nextCorrectionId ?? 1);
  const ids = new Map(nextReview.corrections.map((event, index) => [event.id, `correction-${start + index}`]));
  const prior = previousReview.corrections.map(event => ({ ...event, active: false, deactivated: true }));
  const fresh = nextReview.corrections.map(event => ({
    ...event,
    id: ids.get(event.id),
    previousCorrectionId: ids.get(event.previousCorrectionId) ?? null,
    precedingCorrectionId: ids.get(event.precedingCorrectionId) ?? null,
  }));
  return summarize({
    ...nextReview,
    corrections: [...prior, ...fresh].slice(-maximumCorrections),
    nextCorrectionId: start + fresh.length,
    lines: nextReview.lines.map(line => ids.has(line.correctionId) ? {
      ...line,
      correctionId: ids.get(line.correctionId),
      findings: line.findings.map(finding => ids.has(finding.resolvedBy)
        ? { ...finding, resolvedBy: ids.get(finding.resolvedBy) }
        : finding),
    } : line),
  });
}

function indexedGlyphs(text) {
  return Array.from(graphemes.segment(text), entry => ({
    text: entry.segment,
    offset: entry.index,
  })).filter(({ text }) => /\S/u.test(text));
}

export function applyOcrReflow(review, text) {
  if (typeof text !== 'string' || text === review.text) return review;
  const originalText = review.lines.map(line => line.text).join('\n');
  const original = indexedGlyphs(originalText);
  const layout = indexedGlyphs(text);
  if (original.length !== layout.length || original.some((entry, index) => entry.text !== layout[index].text)) return review;
  return summarize({
    ...review,
    reflow: {
      text,
      originalText,
      glyphPositions: original.map((glyph, index) => ({
        text: glyph.text,
        originalOffset: glyph.offset,
        offset: layout[index].offset,
      })),
    },
  });
}

function visualProposal(result) {
  const text = textOf(result).trim();
  if (!text || text.length > 8_192 || /[\r\n]/u.test(text)) return null;
  return {
    text,
    confidence: probability(result?.confidence),
    model: typeof result?.model === 'string' ? result.model : typeof result?.engine === 'string' ? result.engine : null,
  };
}

async function boundedReviewCall(work, signal, duration) {
  const timeout = new AbortController();
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const reason = new Error('OCR image review timed out');
  reason.code = 'timeout';
  const timer = setTimeout(() => timeout.abort(reason), duration);
  let onAbort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(combined.reason);
        if (combined.aborted) onAbort();
        else combined.addEventListener('abort', onAbort, { once: true });
      }),
      Promise.resolve().then(() => {
        combined.throwIfAborted();
        return work(combined);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', onAbort);
  }
}

export async function reviewOcrImage(review, { recognize, crop, image, signal, lineIds, protectedRegions = [],
  timeoutMs = 25_000, initialTimeoutMs = timeoutMs } = {}) {
  if (signal?.aborted || typeof recognize !== 'function' || image == null) return review;
  const eligible = review.lines.filter(line => line.region && line.text.length <= 1_200 &&
    area(line.region) <= 1_500_000 && (!line.correctionId || activeGlyphRetry(review, line)) &&
    !protectedRegions.some(region => intersection(line.region, region).area / area(line.region) >= .5) &&
    (lineIds ? lineIds.includes(line.id) : !hasAmbiguousOcrLocation(line) && !isProtectedOcrText(line.text) &&
      (line.findings.some(item => item.status === 'pending' && item.severity !== 'info') ||
        hasContextualAsciiCandidate(line.text))));
  const hasNativeGlyphEvidence = line => line.source === 'native' && line.glyphs.some(glyph => glyph.geometryStatus === 'pdf-operator-ink') &&
    hasContextualAsciiCandidate(line.text);
  const prioritized = lineIds ? eligible : eligible.toSorted((first, second) =>
    Number(hasNativeGlyphEvidence(second)) - Number(hasNativeGlyphEvidence(first)));
  const updates = new Map();
  for (const [index, line] of prioritized.slice(0, 12).entries()) {
    if (signal?.aborted) return review;
    const context = review.lines.slice(Math.max(0, review.lines.indexOf(line) - 1), review.lines.indexOf(line) + 2)
      .map(candidate => candidate.text).join('\n').slice(0, 1_200);
    try {
      const deadline = index === 0 ? initialTimeoutMs : timeoutMs;
      const result = await boundedReviewCall(async operationSignal => {
        const imagePart = crop ? await crop(image, line.region, operationSignal) : image;
        operationSignal.throwIfAborted();
        return recognize({ image: imagePart, region: line.region, text: line.text, context, signal: operationSignal });
      }, signal, positive(deadline) ? Math.min(60_000, deadline) : 25_000);
      const proposal = visualProposal(result);
      if (signal?.aborted) return review;
      updates.set(line.id, { proposal, modelReview: proposal ? 'available' : 'pending', modelReviewReason: null });
    } catch (error) {
      if (signal?.aborted) return review;
      updates.set(line.id, { proposal: null, modelReview: 'unavailable', modelReviewReason: error?.code === 'timeout' ? 'timeout' : 'provider' });
    }
  }
  if (!updates.size || signal?.aborted) return review;
  return summarize({ ...review, lines: review.lines.map(line => {
    const update = updates.get(line.id);
    if (!update) return line;
    const findings = line.findings.filter(finding => finding.kind !== 'visual-proposal' && finding.kind !== 'visual-review-unavailable');
    const { proposal, modelReviewReason } = update;
    const warning = proposal && matchText(proposal.text) !== matchText(line.text)
      ? issue('visual-proposal', line.region, { text: proposal.text })
      : !proposal && hasContextualAsciiCandidate(line.text)
        ? issue('visual-review-unavailable', line.region, { reason: modelReviewReason })
        : null;
    if (warning) findings.push({ ...warning, lineId: line.id, id: `${line.id}:${warning.kind}` });
    return { ...line, ...update, findings, confidence: confidenceFor(line.original, line.confidence.agreement, findings) };
  }) });
}

export function hasAmbiguousOcrLocation(line) {
  return line.findings.some(finding => finding.kind === 'duplicate-line' || finding.kind === 'overlap-line');
}

export function canCorroborateGlyphs(line) {
  return line && !hasAmbiguousOcrLocation(line) &&
    (line.source === 'ocr' || (line.source === 'native' &&
      (line.confidence.agreement === 'disputed' || hasContextualAsciiCandidate(line.text))));
}

function activeGlyphRetry(review, line) {
  return review.corrections.find(correction => correction.id === line.correctionId && correction.active &&
    correction.source === 'ocr-retry' && correction.evidence?.length);
}

function alignedProbe(probe, line) {
  const { start, end, original } = probe;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > line.text.length ||
    typeof original !== 'string' || line.text.slice(start, end) !== original || unreadableGlyph.test(original)) return false;
  const offsets = new Set(Array.from(graphemes.segment(line.text), item => item.index).concat(line.text.length));
  if (!offsets.has(start) || !offsets.has(end) || !line.region) return false;
  const region = rectangle(probe);
  if (!region || intersection(region, line.region).area / area(region) < .68) return false;
  const hasSeparatedLatin = /^[\p{Script=Latin}\p{N}_]+$/u.test(original);
  if (hasSeparatedLatin &&
    (/[\p{Script=Latin}\p{N}_]$/u.test(line.text.slice(0, start)) ||
      /^[\p{Script=Latin}\p{N}_]/u.test(line.text.slice(end)))) return false;
  const expected = exactSpanRegion(line, start, end);
  return expected !== null && intersection(region, expected).area / Math.max(area(region), area(expected)) >= .55;
}

export function exactSpanRegion(line, start, end) {
  const glyphOffsets = indexedGlyphs(line.text);
  if (line.source === 'native' && line.glyphs.some(glyph => glyph.geometryStatus === 'pdf-operator-ink')) {
    const wanted = glyphOffsets.filter(({ offset }) => offset >= start && offset < end);
    const selected = line.glyphs.filter(glyph => glyph.textOffset >= start && glyph.textOffset < end);
    if (!wanted.length || wanted.length !== selected.length || selected.some((glyph, index) =>
      !glyph.region || glyph.textOffset !== wanted[index].offset || glyph.text !== wanted[index].text ||
      line.glyphs.some(other => other !== glyph && overlapRatio(glyph.region, other.region) >= .72))) return null;
    return unionOf(selected.map(glyph => glyph.region));
  }
  if (line.glyphs.length === glyphOffsets.length && line.glyphs.every((glyph, index) => glyph.region &&
    glyphOffsets[index].text === glyph.text)) {
    const selected = line.glyphs.filter((glyph, index) => glyphOffsets[index].offset >= start && glyphOffsets[index].offset < end);
    if (selected.some(glyph => line.glyphs.some(other => other !== glyph && overlapRatio(glyph.region, other.region) >= .72))) return null;
    return unionOf(selected.map(glyph => glyph.region));
  }
  const latest = [];
  let lastEnd = line.text.length;
  for (let index = line.words.length - 1; index >= 0; index -= 1) {
    const length = line.words[index].text.length;
    const latestStart = line.text.lastIndexOf(line.words[index].text, lastEnd - length);
    if (latestStart < 0 || latestStart + length > lastEnd) return null;
    latest[index] = latestStart;
    lastEnd = latestStart;
  }
  let cursor = 0;
  let first = null;
  let last = null;
  const regions = [];
  for (const [index, word] of line.words.entries()) {
    const offset = line.text.indexOf(word.text, cursor);
    if (offset < 0) return null;
    cursor = offset + word.text.length;
    if (cursor <= start || offset >= end) continue;
    if (offset < start || cursor > end || !word.region || offset !== latest[index]) return null;
    first ??= offset;
    last = cursor;
    regions.push(word.region);
  }
  if (first !== start || last !== end) return null;
  return unionOf(regions);
}

function independentlyFingerprinted(probes) {
  const models = new Map();
  for (const probe of probes) {
    if (!/^[0-9a-f]{64}$/u.test(probe.modelFingerprint ?? '')) return false;
    if (models.has(probe.engine) && models.get(probe.engine) !== probe.modelFingerprint) return false;
    models.set(probe.engine, probe.modelFingerprint);
  }
  return new Set(models.values()).size === models.size;
}

function findingsCoveredBy(line, text, replacements) {
  const confirmed = replacements.flatMap(replacement => replacement.confirmed ?? [replacement]);
  return line.findings.filter(finding => {
    if (finding.status === 'resolved') return true;
    if (finding.kind === 'source-disagreement') {
      return finding.detail.alternatives.every(alternative => matchText(alternative) === matchText(text));
    }
    if (finding.kind === 'visual-proposal') return matchText(finding.detail.text) === matchText(text);
    if (finding.kind !== 'weak-glyph' && finding.kind !== 'unrecognized-ink') return false;
    return confirmed.some(replacement => overlapRatio(finding.region, replacement.region) >= .65 &&
      (finding.kind === 'unrecognized-ink' || replacement.original.includes(finding.detail.glyph)));
  }).map(finding => finding.id);
}

export function applyCorroboratedOcrCorrections(review, { probes = [], vlmAttempted = false } = {}) {
  const grouped = new Map();
  for (const probe of probes) {
    const key = JSON.stringify([probe.lineId, probe.start, probe.end]);
    const group = grouped.get(key) ?? [];
    group.push(probe);
    grouped.set(key, group);
  }
  const byLine = new Map();
  const withheldByLine = new Map();
  let checked = 0;
  let pixels = 0;
  for (const group of grouped.values()) {
    const first = group[0];
    const line = review.lines.find(item => item.id === first.lineId);
    if (!canCorroborateGlyphs(line)) continue;
    checked += 1;
    pixels += group.reduce((count, probe) => count + area(rectangle(probe)), 0);
    if (checked > 12 || pixels > 2_000_000) break;
    if (!group.every(probe => alignedProbe(probe, line))) continue;
    const region = exactSpanRegion(line, first.start, first.end);
    if (line.correctionId) {
      const prior = activeGlyphRetry(review, line);
      if (!prior || prior.evidence.some(evidence => overlapRatio(evidence.region, region) >= .5)) continue;
    }
    const ocr = group.filter(probe => probe.kind !== 'vlm');
    const vlm = group.filter(probe => probe.kind === 'vlm');
    const candidate = textOf(ocr[0]);
    if (!candidate.trim() || candidate === first.original || unreadableGlyph.test(candidate) ||
      candidate.includes('\n') || glyphSequence(candidate).length !== glyphSequence(first.original).length ||
      !isContextualOcrSubstitution(line.text, first.start, first.end, candidate)) continue;
    if (!ocr.every(probe => !probe.fallback && probe.engine && probe.view &&
      probability(probe.confidence) >= .95 && textOf(probe) === candidate)) continue;
    if (ocr.length !== 4 || new Set(ocr.map(probe => JSON.stringify([probe.engine, probe.view]))).size !== 4 ||
      new Set(ocr.map(probe => probe.engine)).size !== 2 || new Set(ocr.map(probe => probe.view)).size !== 2 ||
      !independentlyFingerprinted(ocr)) continue;
    if (vlm.length > 1 || (vlmAttempted && vlm.length !== 1)) continue;
    if (vlm.some(probe => textOf(probe) !== candidate)) continue;
    const regions = ocr.map(probe => rectangle(probe));
    if (regions.some(region => overlapRatio(region, regions[0]) < .65)) continue;
    const substitution = {
      start: first.start, end: first.end, text: candidate, original: first.original,
      region,
      views: group.map(probe => ({
        kind: probe.kind ?? 'ocr', engine: probe.engine, view: probe.view,
        ...(probe.modelFingerprint ? { modelFingerprint: probe.modelFingerprint } : {}),
        confidence: probability(probe.confidence), region: rectangle(probe),
      })),
    };
    if (Array.from(candidate).length !== Array.from(first.original).length) {
      const withheld = withheldByLine.get(line.id) ?? [];
      withheld.push({ ...substitution, reason: 'length-change-requires-review' });
      withheldByLine.set(line.id, withheld);
    } else {
      const substitutions = byLine.get(line.id) ?? [];
      substitutions.push(substitution);
      byLine.set(line.id, substitutions);
    }
  }
  let current = withheldByLine.size ? summarize({ ...review, lines: review.lines.map(line => {
    const withheld = withheldByLine.get(line.id);
    if (!withheld) return line;
    const existing = line.findings.find(finding => finding.kind === 'visual-proposal');
    const warning = existing ?? { ...issue('visual-proposal', line.region, { text: withheld[0].text }),
      id: `${line.id}:visual-proposal`, lineId: line.id };
    const findings = [...line.findings.filter(finding => finding !== existing),
      { ...warning, detail: { ...warning.detail, withheld } }];
    return { ...line, findings, confidence: confidenceFor(line.original, line.confidence.agreement, findings) };
  }) }) : review;
  for (const [lineId, substitutions] of byLine) {
    const line = current.lines.find(item => item.id === lineId);
    let text = line.text;
    const offsets = alignedLineGlyphs(line);
    const glyphs = offsets ? [...line.glyphs] : undefined;
    const ordered = substitutions.toSorted((a, b) => b.start - a.start);
    if (ordered.some((item, index) => index && item.end > ordered[index - 1].start)) continue;
    for (const replacement of ordered) {
      text = text.slice(0, replacement.start) + replacement.text + text.slice(replacement.end);
      if (!glyphs) continue;
      const first = offsets.findIndex(glyph => glyph.offset === replacement.start);
      const confidence = Math.min(...replacement.views.filter(view => view.kind === 'ocr').map(view => view.confidence));
      glyphSequence(replacement.text).forEach((glyphText, offset) => {
        const glyph = glyphs[first + offset];
        glyphs[first + offset] = { ...glyph, text: glyphText, corroboratedConfidence: confidence };
      });
    }
    current = applyOcrCorrection(current, {
      lineId,
      text,
      glyphs,
      evidence: ordered,
      source: 'corroborated',
      reason: vlmAttempted ? 'ocr-and-vlm' : 'ocr-views',
      resolvedFindingIds: findingsCoveredBy(line, text, ordered),
    });
  }
  return current;
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const high = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[high] : (sorted[high - 1] + sorted[high]) / 2;
}

function centerX(box) {
  return box.x + box.width / 2;
}

function inkLuminance(data, width, x, y) {
  const offset = (y * width + x) * 4;
  const alpha = data[offset + 3] / 255;
  const color = data[offset] * .2126 + data[offset + 1] * .7152 + data[offset + 2] * .0722;
  return color * alpha + 255 * (1 - alpha);
}

export function assessOcrInkGap(imageData, { left, right, neighboringGlyphs = [] } = {}) {
  const { width, height, data } = imageData ?? {};
  const before = rectangle(left);
  const after = rectangle(right);
  if (!Number.isInteger(width) || !Number.isInteger(height) || !positive(width) || !positive(height) ||
    !data || data.length !== width * height * 4 || !before || !after || !hanGlyph.test(textOf(left)) ||
    !hanGlyph.test(textOf(right))) return null;
  const adjacent = neighboringGlyphs.map(glyph => ({ text: textOf(glyph), region: rectangle(glyph) }))
    .filter(glyph => glyph.region?.x != null && hanGlyph.test(glyph.text))
    .map(glyph => glyph.region)
    .filter(box => intersection(box, { ...before, x: 0, width }).height >= Math.min(box.height, before.height) * .6)
    .toSorted((a, b) => centerX(a) - centerX(b));
  const samples = adjacent.slice(1).map((box, index) => centerX(box) - centerX(adjacent[index])).filter(positive);
  if (samples.length < 6) return null;
  const pitch = median(samples);
  const distance = centerX(after) - centerX(before);
  const glyphHeight = median(adjacent.map(box => box.height));
  if (distance < 1.70 * pitch || distance > 2.30 * pitch) return null;
  const startX = Math.max(0, Math.ceil(before.x + before.width));
  const endX = Math.min(width, Math.floor(after.x));
  const startY = Math.max(0, Math.floor(Math.min(before.y, after.y) - glyphHeight * .12));
  const endY = Math.min(height, Math.ceil(Math.max(before.y + before.height, after.y + after.height) + glyphHeight * .12));
  if (endX <= startX || endY <= startY || (endX - startX) * (endY - startY) > 2_000_000) return null;
  const background = median([
    inkLuminance(data, width, startX, startY), inkLuminance(data, width, endX - 1, startY),
    inkLuminance(data, width, startX, endY - 1), inkLuminance(data, width, endX - 1, endY - 1),
  ]);
  const columns = [];
  for (let x = startX; x < endX; x += 1) {
    let top = endY;
    let bottom = startY - 1;
    let count = 0;
    for (let y = startY; y < endY; y += 1) {
      if (Math.abs(inkLuminance(data, width, x, y) - background) < 34) continue;
      if (!count) top = y;
      bottom = y;
      count += 1;
    }
    if (count > 1) columns.push({ x, top, bottom, count });
  }
  let island = null;
  let previousX = null;
  for (const column of columns) {
    if (previousX !== null && column.x - previousX > Math.max(2, pitch * .16)) return null;
    if (!island) island = { left: column.x, top: column.top, bottom: column.bottom, pixels: 0 };
    island.top = Math.min(island.top, column.top);
    island.bottom = Math.max(island.bottom, column.bottom);
    island.pixels += column.count;
    previousX = column.x;
  }
  if (!island || island.left <= startX || previousX >= endX - 1) return null;
  const region = {
    x: island.left,
    y: island.top,
    width: previousX - island.left + 1,
    height: island.bottom - island.top + 1,
  };
  const inkCoverage = island.pixels / area(region);
  if (region.width < pitch * .40 || region.width > pitch * 1.10 || region.height < glyphHeight * .55 ||
    region.height > glyphHeight * 1.15 || inkCoverage < .10 || inkCoverage > .75) return null;
  return { region, inkCoverage, pitch, glyphHeight };
}

function alignedLineGlyphs(line) {
  const offsets = indexedGlyphs(line.text);
  if (offsets.length !== line.glyphs.length || line.glyphs.some((glyph, index) => !glyph.region ||
    glyph.text !== offsets[index].text)) return null;
  return offsets;
}

function cropReadings(reads, targets) {
  if (!Array.isArray(reads) || reads.length !== 2 || !reads[0]?.view || !reads[1]?.view || reads[0].view === reads[1].view ||
    reads[0].engine !== reads[1].engine || reads[0].modelFingerprint !== reads[1].modelFingerprint) return null;
  const candidate = textOf(reads[0]);
  const glyphTexts = glyphSequence(candidate);
  if (glyphTexts.length !== targets.length || glyphTexts.join('') !== candidate || glyphTexts.some(text => !hanGlyph.test(text))) return null;
  const normalized = reads.map(read => normalizePieces(read.glyphs, {}));
  const usable = reads.every((read, index) => textOf(read) === candidate && !read.fallback &&
    normalized[index].length === targets.length && normalized[index].every((glyph, position) =>
      glyph.text === glyphTexts[position] && glyph.confidence !== null && !read.glyphs[position].fallback &&
      intersection(glyph.region, targets[position]).area / Math.max(area(glyph.region), area(targets[position])) >= .50));
  return usable ? { candidate, glyphTexts, readings: normalized } : null;
}

function scoredCropGlyph(readings, index) {
  const scores = readings.map(glyphs => glyphs[index]);
  return { ...scores[0], confidence: Math.min(...scores.map(glyph => glyph.confidence)) };
}

function weakGlyphRetry(line, offsets, retry) {
  const { start, end, original } = retry;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end ||
    line.text.slice(start, end) !== original) return null;
  const first = offsets.findIndex(glyph => glyph.offset === start);
  if (first < 0) return null;
  const originalCount = glyphSequence(original).length;
  if (originalCount < 1 || originalCount > 3 || !glyphSequence(original).every(glyph => hanGlyph.test(glyph)) ||
    line.text.slice(start, end) !== offsets.slice(first, first + originalCount).map(glyph => glyph.text).join('')) return null;
  const selected = line.glyphs.slice(first, first + originalCount);
  if (selected.some(glyph => glyph.confidence === null || glyph.confidence >= .85)) return null;
  const agreement = cropReadings(retry.reads, selected.map(glyph => glyph.region));
  if (!agreement || agreement.candidate === original) return null;
  const replacements = selected.map((glyph, index) => {
    if (glyph.text === agreement.glyphTexts[index]) return glyph;
    const prediction = scoredCropGlyph(agreement.readings, index);
    if (prediction.confidence < .90 || prediction.confidence - glyph.confidence + Number.EPSILON < .10) return null;
    return { ...prediction, id: glyph.id, refinement: 'weak-glyph' };
  });
  if (replacements.includes(null)) return null;
  return {
    start, end, original, text: agreement.candidate, region: unionOf(selected.map(glyph => glyph.region)),
    glyphStart: first, glyphCount: originalCount, glyphs: replacements,
    confirmed: selected.flatMap((glyph, index) => glyph.text === replacements[index].text ? []
      : [{ original: glyph.text, region: glyph.region }]),
  };
}

function missingGlyphRetry(line, offsets, retry, imageData) {
  const { start, rightAnchor } = retry;
  const first = offsets.findIndex(glyph => glyph.offset === start);
  if (first < 1 || !hanGlyph.test(rightAnchor ?? '') || offsets[first].text !== rightAnchor ||
    offsets[first - 1].offset + offsets[first - 1].text.length !== start) return null;
  const left = line.glyphs[first - 1];
  const right = line.glyphs[first];
  const ink = assessOcrInkGap(imageData, { left, right, neighboringGlyphs: line.glyphs });
  if (!ink) return null;
  const agreement = cropReadings(retry.reads, [ink.region, right.region]);
  if (!agreement || agreement.glyphTexts[1] !== rightAnchor ||
    agreement.readings.some(read => read.some(glyph => glyph.confidence < .90))) return null;
  const inserted = { ...scoredCropGlyph(agreement.readings, 0), id: `insert-before-${right.id}`, refinement: 'missing-glyph' };
  return {
    start, end: start, original: '', text: inserted.text, region: ink.region,
    glyphStart: first, glyphCount: 0, glyphs: [inserted],
  };
}

export function applyOcrGlyphRetries(review, { retries = [], imageData } = {}) {
  const byLine = new Map();
  for (const retry of retries.slice(0, 12)) {
    const line = review.lines.find(item => item.id === retry.lineId);
    if (!line || line.source !== 'ocr' || line.correctionId || hasAmbiguousOcrLocation(line)) continue;
    const offsets = alignedLineGlyphs(line);
    if (!offsets) continue;
    let changed = null;
    if (retry.kind === 'weak') changed = weakGlyphRetry(line, offsets, retry);
    if (retry.kind === 'gap') changed = missingGlyphRetry(line, offsets, retry, imageData);
    if (!changed) continue;
    const changes = byLine.get(line.id) ?? [];
    changes.push({ ...changed, kind: retry.kind });
    byLine.set(line.id, changes);
  }
  let current = review;
  for (const [lineId, changes] of byLine) {
    const line = review.lines.find(item => item.id === lineId);
    let text = line.text;
    const glyphs = [...line.glyphs];
    const ordered = changes.toSorted((a, b) => b.start - a.start);
    const independent = ordered.filter(change => !ordered.some(other => other !== change &&
      (change.start === other.start || (change.start < other.end && other.start < change.end))));
    if (!independent.length) continue;
    for (const change of independent) {
      text = text.slice(0, change.start) + change.text + text.slice(change.end);
      glyphs.splice(change.glyphStart, change.glyphCount, ...change.glyphs);
    }
    current = applyOcrCorrection(current, {
      lineId, text, glyphs,
      source: 'ocr-retry',
      reason: independent.some(change => change.kind === 'gap') ? 'bounded-ink-and-unchanged-anchor' : 'agreeing-stronger-native-crops',
      evidence: independent.map(({ start, end, original, text, region, kind }) => ({ start, end, original, text, region, kind })),
      resolvedFindingIds: findingsCoveredBy(line, text, independent),
    });
  }
  return current;
}
