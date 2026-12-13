const identity = [1, 0, 0, 1, 0, 0];
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function multiply([a, b, c, d, x, y], [e, f, g, h, u, v]) {
  return [a * e + c * f, b * e + d * f, a * g + c * h, b * g + d * h, a * u + c * v + x, b * u + d * v + y];
}

function matrixOf(value) {
  return value?.length === 6 && Array.from(value).every(Number.isFinite) ? value : null;
}

function visibleGlyphs(text) {
  return Array.from(segmenter.segment(text)).filter(({ segment }) => /\S/u.test(segment));
}

function spaceOffsets(text) {
  let offset = 0;
  return text.split(/\s+/u).slice(0, -1).map(word => offset += word.length);
}

const trackedCapitals = /^[A-Z](?: [A-Z]){4,}$/u;
const latinRun = /\p{Script=Latin}{5}/u;
const spacedDisplay = /^(?:[A-Z’'-]{1,5}(?: [A-Z’'-]{1,5})+|\d(?: \d){1,4})$/u;
const drawnDisplay = /^(?:[A-Z’' -]+|\d{2,5})$/u;
const parentheticalCitation = /^\([A-Z]\p{Ll}{4,}:$/u;

function agreedValue(values, key, observed) {
  if (!values.has(key)) values.set(key, observed);
  else {
    const previous = values.get(key);
    if (previous !== observed && JSON.stringify(previous) !== JSON.stringify(observed)) values.set(key, null);
  }
}

function operatorLineSpaces(fragments, size) {
  const literal = [];
  const compactTracking = [];
  const caps = fragments.every(({ text }) => /^[A-Z]+$/u.test(text));
  let offset = 0;
  let previous;
  for (const fragment of fragments) {
    const { text, tracking } = fragment;
    literal.push(...spaceOffsets(text).map(at => offset + at));
    // Text extraction can discard a small space at the boundary between two draws.
    if (previous && (previous.after || fragment.before) && /^\p{Script=Latin}/u.test(text) &&
      (previous.endsInLigature || /\p{Script=Latin}-$/u.test(previous.text))) literal.push(offset);
    if (caps && tracking >= 0 && tracking < size * .15) {
      for (let at = 1; at < text.length; at++) compactTracking.push(offset + at);
    }
    offset += text.replaceAll(' ', '').length;
    previous = fragment;
  }
  return { literal, compactTracking };
}

function trackedDisplayFragments(font, source, spacing, size, candidates, spellings) {
  if (!(spacing >= size * .035 && spacing < size * .15) || !drawnDisplay.test(source)) return;
  const compact = source.replaceAll(' ', '');
  const wordEdges = new Set([0, compact.length, ...spaceOffsets(source)]);
  for (const wanted of candidates.get(font) ?? []) {
    const start = compact.indexOf(wanted);
    const end = start + wanted.length;
    if (start < 0 || !wordEdges.has(start) || !wordEdges.has(end) || compact.indexOf(wanted, start + 1) !== -1) continue;
    const gaps = new Set([...wordEdges].filter(edge => edge > start && edge < end).map(edge => edge - start));
    const literal = [...wanted].map((rune, index) => (gaps.has(index) ? ' ' : '') + rune).join('');
    agreedValue(spellings, `${font}\0${wanted}`, literal);
  }
}

export function restoreExplicitPdfSpaces(items, operatorList, OPS) {
  if (!operatorList?.fnArray || !operatorList.argsArray || operatorList.fnArray.length > 100000) return items;
  const expected = new Set(items.filter(item => item.dir === 'ltr' &&
    (latinRun.test(item.str ?? '') || spacedDisplay.test(item.str?.trim() ?? '')))
    .map(item => `${item.fontName}\0${item.str.replace(/\s+/gu, '')}`));
  if (!expected.size) return items;
  const spellings = new Map();
  const citationSpaces = new Map();
  const displaySpellings = new Map();
  const displays = new Map();
  for (const item of items) {
    if (item.dir !== 'ltr' || !spacedDisplay.test(item.str?.trim() ?? '')) continue;
    if (!displays.has(item.fontName)) displays.set(item.fontName, new Set());
    displays.get(item.fontName).add(item.str.replace(/\s/gu, ''));
  }
  const lineSpaces = new Map();
  const stack = [];
  let fragments = [];
  let font;
  let size = 0;
  let tracking = 0;
  function finishLine() {
    if (fragments.length > 1) {
      const joined = fragments.map(({ text }) => text.replaceAll(' ', '')).join('');
      const key = `${font}\0${joined}`;
      if (expected.has(key)) {
        const offsets = operatorLineSpaces(fragments, size);
        agreedValue(lineSpaces, key, offsets);
      }
    }
    fragments = [];
  }
  for (const [index, operation] of operatorList.fnArray.entries()) {
    const args = operatorList.argsArray[index];
    switch (operation) {
      case OPS.save: case OPS.paintFormXObjectBegin: case OPS.beginGroup: case OPS.beginAnnotation:
        finishLine(); stack.push([font, size, tracking]); break;
      case OPS.restore: case OPS.paintFormXObjectEnd: case OPS.endGroup: case OPS.endAnnotation:
        finishLine(); [font, size, tracking] = stack.pop() ?? []; break;
      case OPS.beginText: case OPS.endText: case OPS.setTextMatrix: case OPS.nextLine:
      case OPS.transform: case OPS.setTextRise: case OPS.setHScale:
        finishLine(); break;
      case OPS.moveText: case OPS.setLeadingMoveText:
        if (Math.abs(args?.[1]) > .1 || args?.[0] < 0) finishLine();
        break;
      case OPS.setCharSpacing: tracking = args?.[0]; break;
      case OPS.setFont:
        finishLine(); [font, size] = args ?? []; break;
      case OPS.setGState:
        for (const [key, value] of args?.[0] ?? []) {
          if (key === 'Font') { finishLine(); [font, size] = value ?? []; }
        }
        break;
      case OPS.showText: case OPS.showSpacedText: {
        const glyphs = args?.[0];
        if (!font || !Array.isArray(glyphs)) { finishLine(); break; }
        let drawn = '';
        for (let glyphIndex = 0; glyphIndex < glyphs.length; glyphIndex++) {
          const glyph = glyphs[glyphIndex];
          if (typeof glyph === 'number' || (glyph === undefined && !(glyphIndex in glyphs))) continue;
          const unicode = glyph?.unicode;
          if (typeof unicode !== 'string') { drawn = null; break; }
          drawn += unicode;
        }
        if (drawn === null) { finishLine(); break; }
        const source = drawn.trim().replace(/\s{2,}|[^\S ]/gu, ' ').replace(/[\uFB00-\uFB06]/gu, rune => rune.normalize('NFKC'));
        if (source) {
          const lastGlyph = glyphs.findLast(glyph => typeof glyph?.unicode === 'string' && /\S/u.test(glyph.unicode));
          fragments.push({ text: source, tracking, before: /^\s/u.test(drawn), after: /\s$/u.test(drawn),
            endsInLigature: /^(?:[\uFB00-\uFB06]|\p{Script=Latin}{2,3})$/u.test(lastGlyph?.unicode ?? '') });
          if (displays.has(font)) trackedDisplayFragments(font, source, tracking, size, displays, displaySpellings);
        }
        const key = `${font}\0${source.replaceAll(' ', '')}`;
        if (!expected.has(key)) break;
        if (parentheticalCitation.test(source)) agreedValue(citationSpaces, key, /^\s/u.test(drawn));
        agreedValue(spellings, key, source);
        break;
      }
    }
  }
  finishLine();
  return items.map(item => {
    if (item.dir !== 'ltr' || typeof item.str !== 'string') return item;
    const original = item.str.trim();
    const compact = original.replace(/\s+/gu, '');
    const key = `${item.fontName}\0${compact}`;
    if (parentheticalCitation.test(original) && citationSpaces.get(key) && !/^\s/u.test(item.str)) {
      return { ...item, str: ' ' + item.str };
    }
    const drawnDisplayText = spacedDisplay.test(original) ? displaySpellings.get(key) : undefined;
    if (drawnDisplayText && drawnDisplayText !== original) {
      return { ...item, str: item.str.replace(/\S(?:[\s\S]*\S)?/u, () => drawnDisplayText) };
    }
    const transitions = lineSpaces.get(key);
    if (transitions) {
      const present = new Set(spaceOffsets(original));
      const offsets = new Set([...present, ...transitions.literal]);
      if (trackedCapitals.test(original)) transitions.compactTracking.forEach(offset => offsets.delete(offset));
      if (offsets.size !== present.size || [...offsets].some(offset => !present.has(offset))) {
        const reading = compact.split('').map((rune, index) => (offsets.has(index) ? ' ' : '') + rune).join('');
        return { ...item, str: item.str.replace(/\S(?:[\s\S]*\S)?/u, () => reading) };
      }
    }
    const source = spellings.get(key);
    if (!source || source === original) return item;
    const restored = spaceOffsets(source);
    const present = spaceOffsets(original);
    if (restored.length <= present.length || !present.every(offset => restored.includes(offset))) return item;
    return { ...item, str: item.str.replace(/\S(?:[\s\S]*\S)?/u, () => source) };
  });
}

export async function pdfReadingItems(page, items, operatorList, OPS) {
  const restored = scanTextLayer(page, restoreExplicitPdfSpaces(items, operatorList, OPS), operatorList, OPS);
  if (!restored.some(item => item.str === '-') || !restored.some(item => item.id) || !page.getStructTree) return restored;
  const root = await page.getStructTree().catch(() => null);
  if (!root) return restored;
  const softHyphens = new Set();
  const nodes = [root];
  while (nodes.length) {
    const node = nodes.pop();
    const children = node.children ?? [];
    const child = children[0];
    if (node.role === 'Span' && node.alt === '\u00ad' && children.length === 1 && child.type === 'content') {
      softHyphens.add(child.id);
    }
    for (const entry of children) nodes.push(entry);
  }
  if (!softHyphens.size) return restored;
  const marks = [];
  return restored.map(item => {
    if (item.type === 'beginMarkedContent' || item.type === 'beginMarkedContentProps') marks.push(item.id);
    if (item.type === 'endMarkedContent') marks.pop();
    return item.str === '-' && softHyphens.has(marks.at(-1)) ? { ...item, str: '', scanReading: undefined } : item;
  });
}

function translated([a, b, c, d, x, y], u, v) {
  return [a, b, c, d, a * u + c * v + x, b * u + d * v + y];
}

function point([a, b, c, d, x, y], u, v) {
  return [a * u + c * v + x, b * u + d * v + y];
}

function inkRegion(record, viewport, measure) {
  if (!record.paintable) return null;
  const box = measure(record.font, record.glyph);
  if (!box || ![box.left, box.right, box.top, box.bottom].every(Number.isFinite) ||
    box.left >= box.right || box.bottom >= box.top) return null;
  const transform = multiply(viewport, record.transform);
  const quad = [point(transform, box.left, box.top), point(transform, box.right, box.top),
    point(transform, box.right, box.bottom), point(transform, box.left, box.bottom)];
  const x = Math.min(...quad.map(([u]) => u));
  const y = Math.min(...quad.map(([, v]) => v));
  const width = Math.max(...quad.map(([u]) => u)) - x;
  const height = Math.max(...quad.map(([, v]) => v)) - y;
  return width > 0 && height > 0 ? { x, y, width, height, quad } : null;
}

function readGlyphOperations(operators, OPS, getFont, signal, view = null) {
  const records = [];
  let coveredThrough = 0;
  const stack = [];
  const marked = [];
  let state = { ctm: identity, matrix: identity, x: 0, y: 0, lineX: 0, lineY: 0, scale: 1, size: 0, charSpace: 0,
    wordSpace: 0, leading: 0, rise: 0, mode: 0, alpha: 1, clip: false, obscure: false, active: false, known: true };
  function move(x, y) {
    state.x = state.lineX += x;
    state.y = state.lineY += y;
    state.known = Number.isFinite(state.lineX) && Number.isFinite(state.lineY);
  }
  function setFont(id, size) {
    state.fontId = id;
    state.font = getFont(id);
    state.size = size;
  }
  function show(glyphs) {
    const { font, size, scale, charSpace, wordSpace, rise } = state;
    const unit = font?.fontMatrix?.[0] ?? (view && state.mode === 3 && font ? .001 : undefined);
    if (!state.active || !state.known || !Array.isArray(glyphs) || !Number.isFinite(size) ||
      !Number.isFinite(scale) || !Number.isFinite(unit) || size <= 0 || scale <= 0 || unit <= 0 || font.vertical || font.isType3Font) {
      state.known = false;
      return;
    }
    const basis = multiply(state.ctm, state.matrix);
    const paintable = state.mode === 0 && state.alpha === 1 && !state.clip && !state.obscure && !marked.includes(true) &&
      !font.missingFile && !font.isInvalidPDFjsFont && !font.remeasure;
    let advance = 0;
    for (const glyph of glyphs) {
      if (typeof glyph === 'number' && Number.isFinite(glyph)) {
        advance -= glyph * size / 1000;
        continue;
      }
      if (!glyph || !Number.isFinite(glyph.width) || glyph.width < 0 || records.length >= 30000) {
        state.known = false;
        return;
      }
      const position = translated(basis, state.x + advance * scale, state.y + rise);
      const transform = multiply(position, [size * scale, 0, 0, size, 0, 0]);
      const advancePerGlyph = glyph.width * unit * size;
      records.push({ glyph, font, fontId: state.fontId, text: glyph.unicode ?? '', transform, index: records.length,
        advanceWidth: glyph.width * unit * transform[0], invisible: state.mode === 3,
        paintable: paintable && glyph.isInFont && !glyph.accent && !glyph.isRotated && advancePerGlyph > 0 });
      advance += advancePerGlyph + charSpace + (glyph.isSpace ? wordSpace : 0);
    }
    state.x += advance * scale;
  }
  for (const [index, operation] of operators.fnArray.entries()) {
    if (index % 256 === 0) signal?.throwIfAborted();
    const args = operators.argsArray[index] ?? [];
    switch (operation) {
      case OPS.save: stack.push({ ...state }); break;
      case OPS.restore: state = stack.pop() ?? { ...state, clip: true }; break;
      case OPS.transform: if (matrixOf(args)) state.ctm = multiply(state.ctm, args); else state.clip = true; break;
      case OPS.paintFormXObjectBegin: case OPS.beginGroup: case OPS.beginAnnotation:
        stack.push({ ...state }); state.obscure = true; break;
      case OPS.paintFormXObjectEnd: case OPS.endGroup: case OPS.endAnnotation:
        state = stack.pop() ?? { ...state, clip: true }; break;
      case OPS.clip: case OPS.eoClip: state.clip = true; break;
      case OPS.beginText:
        Object.assign(state, { matrix: identity, lineX: 0, lineY: 0, x: 0, y: 0, active: true, known: true }); break;
      case OPS.endText: state.active = false; break;
      case OPS.setTextMatrix: {
        const matrix = matrixOf(args[0]) ?? matrixOf(args);
        if (matrix) { state.matrix = matrix; state.lineX = state.lineY = 0; move(0, 0); }
        else state.known = false;
        break;
      }
      case OPS.setFont: setFont(...args); break;
      case OPS.moveText: move(...args); break;
      case OPS.setLeadingMoveText: state.leading = -args[1]; move(...args); break;
      case OPS.nextLine: move(0, state.leading); break;
      case OPS.setLeading: state.leading = -args[0]; break;
      case OPS.setCharSpacing: state.charSpace = args[0]; break;
      case OPS.setWordSpacing: state.wordSpace = args[0]; break;
      case OPS.setTextRise: state.rise = args[0]; break;
      case OPS.setHScale: state.scale = args[0] / 100; break;
      case OPS.setTextRenderingMode: state.mode = args[0]; break;
      case OPS.setGState:
        for (const [key, value] of args[0] ?? []) {
          if (key === 'ca') state.alpha = value;
          else if (key === 'Font') setFont(...value);
          else if ((key === 'SMask' && value) || (key === 'BM' && value !== 'source-over' && value !== 'Normal')) state.obscure = true;
        }
        break;
      case OPS.beginMarkedContent: marked.push(false); break;
      case OPS.beginMarkedContentProps: marked.push(args[0] === 'OC'); break;
      case OPS.endMarkedContent: marked.pop(); break;
      case OPS.showText: case OPS.showSpacedText: show(args[0]); break;
      case OPS.paintImageXObject: case OPS.paintInlineImageXObject:
        if (view && coversPage(state.ctm, view)) coveredThrough = records.length;
        break;
    }
  }
  return { records, coveredThrough };
}

function coversPage([a, b, c, d, x, y], [left, bottom, right, top]) {
  if (Math.abs(b) > 1 || Math.abs(c) > 1) return false;
  const width = Math.min(right, Math.max(x, x + a)) - Math.max(left, Math.min(x, x + a));
  const height = Math.min(top, Math.max(y, y + d)) - Math.max(bottom, Math.min(y, y + d));
  return width >= (right - left) * .92 && height >= (top - bottom) * .92;
}

function matchVisibleItem(item, tokens, records, first, scan = false) {
  const [a, b, c, d, x, y] = item.transform;
  const length = Math.hypot(a, b);
  const tolerance = Math.max(.35, Math.hypot(c, d) * .12);
  if (!Number.isFinite(item.width) || item.width <= 0 || !length) return null;
  let cursor = 0;
  let previous = -tolerance;
  const matched = [];
  for (let index = first; cursor < tokens.length && index < records.length; index++) {
    const record = records[index];
    const [e, f, g, h, u, v] = record.transform;
    const delta = ((u - x) * a + (v - y) * b) / length;
    if ((!scan && record.fontId !== item.fontName) || Math.abs((v - y) * a - (u - x) * b) / length > tolerance ||
      [e - a, f - b, g - c, h - d].some(value => Math.abs(value) > tolerance) ||
      delta < previous - tolerance || delta > item.width + tolerance || (index === first && Math.abs(delta) > tolerance)) return null;
    if (scan && tokens[cursor].segment.normalize('NFKC') === record.text.normalize('NFKC')) {
      matched.push([tokens[cursor++], record]);
      previous = delta;
      continue;
    }
    const characters = visibleGlyphs(record.text.normalize('NFKC'));
    if (!characters.length) continue;
    if (characters.some(({ segment }, offset) => segment !== tokens[cursor + offset]?.segment.normalize('NFKC'))) return null;
    if (characters.length === 1 && tokens[cursor].segment === record.text) matched.push([tokens[cursor], record]);
    cursor += characters.length;
    previous = delta;
  }
  return cursor === tokens.length && (!scan || matched.length === tokens.length) ? matched : null;
}

function glyphStarts(records, byFont = true) {
  const starts = new Map();
  for (const [index, record] of records.entries()) {
    const token = visibleGlyphs(record.text.normalize('NFKC'))[0]?.segment;
    if (!token) continue;
    const key = byFont ? `${record.fontId}\0${token}` : token;
    if (!starts.has(key)) starts.set(key, []);
    starts.get(key).push(index);
  }
  return starts;
}

const hanGlyph = /\p{Script=Han}/u;
const closingScanPunctuation = /^[,.;:!?，。！？、：；”’）》〉】」』％%®\])]/u;
const openingScanPunctuation = /^[（(《〈【「『“‘]/u;

function scanSpaceBetween(left, right, records) {
  const [a,,,d,x,y] = left.transform;
  const [e,,,h,u,v] = right.transform;
  const em = Math.min(d, h);
  const gap = u - x - left.advanceWidth;
  if (Math.abs(v - y) > em * .15 || gap > em * 1.35 || e <= 0 || em <= 0) return null;
  const explicit = right.index - left.index > 1 && records.slice(left.index + 1, right.index).every(row => /^\s+$/u.test(row.text));
  if (/^[):]$/u.test(right.text) && /[\p{Script=Latin}»]$/u.test(left.text) && gap >= Math.min(a, e, em) * .2) return ' ';
  if (closingScanPunctuation.test(right.text) || /^[•·]$/u.test(right.text) ||
    /^[（(《〈【「『“‘]$/u.test(left.text) || /^[①-⑳]$/u.test(left.text) ||
    (/^[,，、;；:：]$/u.test(left.text) && hanGlyph.test(right.text))) return '';
  if (hanGlyph.test(left.text)) {
    return explicit && gap >= em * (openingScanPunctuation.test(right.text) ? .34 : .85) ? ' ' : '';
  }
  if (openingScanPunctuation.test(right.text)) return explicit ? ' ' : '';
  return explicit || gap > em * .15 ? ' ' : '';
}

function scanTextLayer(page, items, operators, OPS) {
  const program = operators?.fnArray;
  if (!page.view || !page.commonObjs || !program?.length || program.length > 100000) return items;
  const hanText = items.some(item => (item.str?.match(/\p{Script=Han}/gu)?.length ?? 0) >= 12);
  if (!hanText && !program.some((op, index) => op === OPS.setTextRenderingMode && operators.argsArray[index]?.[0] === 3)) return items;
  const lastText = program.findLastIndex(op => op === OPS.showText || op === OPS.showSpacedText);
  if (lastText < 0 || !program.slice(lastText + 1).some(op => op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject)) return items;
  const font = id => page.commonObjs.has(id) ? page.commonObjs.get(id) : null;
  const { records, coveredThrough } = readGlyphOperations(operators, OPS, font, null, page.view);
  if (!coveredThrough || coveredThrough !== records.length) return items;
  const starts = glyphStarts(records, false);
  const ends = new Map();
  return items.map((item, sourceIndex) => {
    if (item.dir !== 'ltr' || !item.str?.trim() || !matrixOf(item.transform) || item.transform[0] <= 0 ||
      Math.abs(item.transform[1]) > .01 || Math.abs(item.transform[2]) > .01 || item.transform[3] <= 0) return item;
    const tokens = visibleGlyphs(item.str);
    const initial = visibleGlyphs(tokens[0].segment.normalize('NFKC'))[0]?.segment;
    const x = item.transform[4];
    const candidates = (starts.get(initial) ?? []).filter(index => Math.abs(records[index].transform[4] - x) <= 1);
    const matches = candidates.map(index => matchVisibleItem(item, tokens, records, index, true)).filter(Boolean);
    if (matches.length !== 1) return item;
    const found = matches[0];
    if (!hanText) {
      if (!found.every(([, record]) => record.invisible)) return item;
      const text = found.map(([token, right], at) => {
        if (!at) return token.segment;
        const [previous, left] = found[at - 1];
        const originalGap = /\s/u.test(item.str.slice(previous.index + previous.segment.length, token.index));
        const gap = right.transform[4] - left.transform[4] - left.advanceWidth;
        const size = Math.min(left.transform[3], right.transform[3]);
        const visibleGap = gap >= size * .2 && gap < size * 1.35 && !closingScanPunctuation.test(token.segment);
        return (originalGap || visibleGap ? ' ' : '') + token.segment;
      }).join('');
      return text === item.str.trim() ? item : { ...item, scanReading: { text } };
    }
    const first = found[0][1];
    ends.set(found.at(-1)[1].index, sourceIndex);
    let before = first.index - 1;
    while (before >= 0 && /^\s+$/u.test(records[before].text)) before--;
    const anchor = ends.get(before);
    const sep = anchor === undefined ? null : scanSpaceBetween(records[before], first, records);
    const text = found.map(([token, record], index) =>
      (index ? scanSpaceBetween(found[index - 1][1], record, records) ?? '' : '') + token.segment).join('');
    return { ...item, scanReading: { text, ...(sep !== null ? { anchor, sep } : {}) } };
  });
}

export function mapPdfGlyphs(items, operators, OPS, viewport, { font, measure, signal } = {}) {
  const result = new Map();
  if (!operators?.fnArray?.length || operators.fnArray.length > 100000 || !matrixOf(viewport?.transform) ||
    typeof font !== 'function' || typeof measure !== 'function') return result;
  const { records } = readGlyphOperations(operators, OPS, font, signal);
  const starts = glyphStarts(records);
  for (const [index, item] of items.entries()) {
    signal?.throwIfAborted();
    if (!item.str || item.dir !== 'ltr' || !matrixOf(item.transform)) continue;
    const tokens = visibleGlyphs(item.str);
    if (!tokens.length) continue;
    const key = `${item.fontName}\0${tokens[0].segment.normalize('NFKC')}`;
    const matched = (starts.get(key) ?? []).map(first => matchVisibleItem(item, tokens, records, first)).filter(Boolean);
    if (matched.length !== 1) continue;
    const glyphs = matched[0].flatMap(([{ segment, index: textOffset }, record]) => {
      const region = inkRegion(record, viewport.transform, measure);
      return region ? [{ ...region, text: segment, textOffset, geometryStatus: 'pdf-operator-ink' }] : [];
    });
    if (glyphs.length) result.set(index, glyphs);
  }
  return result;
}

export function measureEmbeddedPdfGlyphs(canvas) {
  const document = canvas.ownerDocument;
  const context = document?.createElement('canvas').getContext('2d');
  const loaded = new Set(Array.from(document?.fonts ?? []).filter(face => face.status === 'loaded').map(face => face.family));
  const cache = new Map();
  const size = 64;
  return (font, glyph) => {
    if (!context || !loaded.has(font.loadedName) || !/^[\w-]+$/u.test(font.loadedName) ||
      font.disableFontFace || typeof glyph.fontChar !== 'string' || !glyph.fontChar) return null;
    const key = `${font.loadedName}\0${glyph.fontChar}`;
    if (!cache.has(key)) {
      context.font = `${font.italic ? 'italic ' : ''}${font.black ? '900 ' : font.bold ? 'bold ' : ''}${size}px "${font.loadedName}"`;
      const metrics = context.measureText(glyph.fontChar);
      cache.set(key, { left: -metrics.actualBoundingBoxLeft / size, right: metrics.actualBoundingBoxRight / size,
        bottom: -metrics.actualBoundingBoxDescent / size, top: metrics.actualBoundingBoxAscent / size });
    }
    return cache.get(key);
  };
}
