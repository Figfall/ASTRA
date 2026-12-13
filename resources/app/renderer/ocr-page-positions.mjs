import { ocrRasterEdits } from './ocr-review.mjs';

const positive = value => Number.isFinite(value) && value > 0;

function clip(value, width, height) {
  const { x, y, width: boxWidth, height: boxHeight } = value?.region ?? value ?? {};
  if (!Number.isFinite(x) || !Number.isFinite(y) || !positive(boxWidth) || !positive(boxHeight)) return null;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(width, x + boxWidth);
  const bottom = Math.min(height, y + boxHeight);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

function normalized(box, width, height) {
  return { x: box.x / width, y: box.y / height, width: box.width / width, height: box.height / height };
}

function union(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y };
}

function align(text, pieces, kind, width, height) {
  if (!Array.isArray(pieces) || !pieces.length) return null;
  const tokens = [];
  let cursor = 0;
  for (const piece of pieces) {
    const value = typeof piece?.text === 'string' ? piece.text.trim() : '';
    const region = clip(piece, width, height);
    if (!value || !region) return null;
    const start = cursor + /^\s*/u.exec(text.slice(cursor))[0].length;
    if (!text.startsWith(value, start)) return null;
    cursor = start + value.length;
    tokens.push({ text: value, kind, start, end: cursor, region });
  }
  return text.slice(cursor).trim() ? null : tokens;
}

function gap(previous, current, direction) {
  if (direction === 'ttb') return current.y - previous.y - previous.height;
  if (direction === 'rtl') return previous.x - current.x - current.width;
  return current.x - previous.x - previous.width;
}

function displayText(line, start, end, engine, rasterEdits) {
  let text = line.text.slice(start, end);
  const breaks = line.readingWordBreaks;
  const edits = rasterEdits.filter(edit => edit.offset >= start && edit.end <= end && !edit.raised);
  if (breaks?.source === line.text && Array.isArray(breaks.offsets)) {
    for (const offset of new Set(breaks.offsets)) if (Number.isInteger(offset) && offset > start && offset < end) {
      edits.push({ offset, end: offset, text: ' ' });
    }
  }
  for (const edit of edits.toSorted((a, b) => b.offset - a.offset)) {
    text = text.slice(0, edit.offset - start) + edit.text + text.slice(edit.end - start);
  }
  if (engine === 'windows') {
    text = text.replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han}|[，。！？、；：）》】”])/gu, '')
      .replace(/(?<=[，。！？、；：（《【“])[ \t]+(?=\p{Script=Han})/gu, '');
  }
  return text.trim();
}

function runsFor(tokens, line, box, direction) {
  if (!tokens.length) return [{ kind: 'line', start: 0, end: line.text.length, region: box }];
  const runs = [];
  const maximumGap = Math.max(3, (direction === 'ttb' ? box.width : box.height) * .65);
  let previous;
  for (const token of tokens) {
    const last = runs.at(-1);
    if (!last || token.kind === 'superscript' || previous.kind === 'superscript' || gap(previous.region, token.region, direction) > maximumGap) {
      runs.push({ kind: token.kind, start: token.start, end: token.end, region: token.region });
    } else {
      last.end = token.end;
      last.region = union(last.region, token.region);
    }
    previous = token;
  }
  return runs;
}

export function ocrPagePositions(review, viewport) {
  const width = viewport?.width ?? review?.imageWidth;
  const height = viewport?.height ?? review?.imageHeight;
  if (!positive(width) || !positive(height) || !Array.isArray(review?.lines)) return null;
  const rows = [];
  const unplaced = [];
  const toPosition = ({ region, ...rest }) => ({ ...rest, ...normalized(region, width, height) });
  for (const [index, line] of review.lines.entries()) {
    if (typeof line?.text !== 'string' || !line.text.trim()) continue;
    const region = clip(line, width, height);
    if (!region) { unplaced.push(line.text); continue; }
    const direction = line.direction === 'rtl' || line.direction === 'ttb' || line.direction === 'ltr' ? line.direction :
      region.height >= region.width * 2.2 && Array.from(line.text).filter(character => /\S/u.test(character)).length >= 2 ? 'ttb' : 'ltr';
    const engine = line.engine ?? review.ocrProvenance?.engine;
    // Use token boxes only when they still describe the edited line in full.
    const observed = align(line.text, line.glyphs, 'glyph', width, height) ??
      align(line.text, line.words, 'word', width, height) ?? [];
    const rasterEdits = ocrRasterEdits(line);
    const at = new Map(rasterEdits.filter(edit => edit.region).map(edit => [edit.offset, edit]));
    const tokens = observed.map(token => {
      const edit = at.get(token.start);
      const region = edit?.end === token.end && clip(edit.region, width, height);
      return region ? { ...token, region, kind: edit.raised ? 'superscript' : token.kind } : token;
    });
    const runs = runsFor(tokens, line, region, direction).map(run => {
      const positioned = run.kind === 'superscript'
        ? toPosition({ ...run, text: line.text.slice(run.start, run.end), fontSize: run.region.height / height * 1.18 })
        : toPosition({ ...run, text: displayText(line, run.start, run.end, engine, rasterEdits) });
      if (direction === 'ttb' && !positive(positioned.fontSize)) {
        const characters = Array.from(positioned.text).filter(character => /\S/u.test(character)).length;
        const byWidth = run.region.width / width;
        const byHeight = run.region.height / height / Math.max(1, characters);
        return { ...positioned, fontSize: Math.min(byWidth, byHeight) };
      }
      return positioned;
    });
    rows.push({ id: line.id ?? String(index + 1), text: line.text, source: line.source, engine, direction,
      ...normalized(region, width, height), runs, tokens: tokens.map(toPosition) });
  }
  return rows.length ? { width, height, rows, unplaced } : null;
}

function horizontalOverlap(a, b) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
}

function sameColumn(a, b) {
  return Math.min(a.width, b.width) >= Math.max(a.width, b.width) * .68 &&
    horizontalOverlap(a, b) >= Math.min(a.width, b.width) * .79;
}

function similarText(first, second) {
  const key = value => [...value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
  const a = key(first);
  const b = key(second);
  const length = Math.max(a.length, b.length);
  const budget = Math.floor(length * .18);
  if (Math.min(a.length, b.length) < 12 || length > 256 || Math.abs(a.length - b.length) > budget) return false;
  let prior = b.map((_, index) => index + 1);
  prior.unshift(0);
  for (const [row, char] of a.entries()) {
    const next = [row + 1];
    for (const [column, other] of b.entries()) {
      next.push(Math.min(prior[column + 1] + 1, next[column] + 1, prior[column] + Number(char !== other)));
    }
    prior = next;
  }
  return prior.at(-1) <= budget;
}

function anchorPosition(row, secondary) {
  const matches = [];
  for (const [index, alternate] of secondary.entries()) {
    if (Math.abs(row.y - alternate.y) <= Math.max(row.height, alternate.height) * .34 &&
      row.direction === alternate.direction && sameColumn(row, alternate) && similarText(row.text, alternate.text)) matches.push(index);
  }
  return matches.length === 1 ? matches[0] : -1;
}

const latinPhrase = /[（(]\s*([a-z]+(?:[ \t]+[a-z]+)*)\s*[）)]/giu;
const latinKey = value => value.replace(/[ \t]+/gu, '').toLowerCase();

function recoveredWordBoundaries(original, alternate) {
  const spaced = [...alternate.matchAll(latinPhrase)].map(match => match[1].split(/[ \t]+/u)).filter(words => words.length > 1);
  return [...original.matchAll(latinPhrase)].flatMap(([, phrase]) => {
    const matches = spaced.filter(words => latinKey(words.join('')) === latinKey(phrase));
    if (matches.length !== 1) return [];
    const letters = phrase.replace(/[ \t]+/gu, '');
    let start = 0;
    const corrected = matches[0].map(word => {
      const value = letters.slice(start, start + word.length);
      start += word.length;
      return value;
    }).join(' ');
    return corrected === phrase ? [] : [[phrase, corrected]];
  });
}

function replaceUnique(text, from, to) {
  const at = text.indexOf(from);
  return at >= 0 && text.indexOf(from, at + 1) < 0 ? text.slice(0, at) + to + text.slice(at + from.length) : text;
}

function spaceLatinSequence(text, from, to) {
  const letters = from.replace(/[ \t]+/gu, '');
  const phrase = new RegExp(`(?<![A-Za-z])${Array.from(letters).join('[ \\t]*')}(?![A-Za-z])`, 'gu');
  const [match, repeated] = text.matchAll(phrase);
  return match && !repeated ? text.slice(0, match.index) + to + text.slice(match.index + match[0].length) : text;
}

function recoveredFootnote(row, alternate, labels, scale) {
  if (row.y < .12 || row.y > .82 || !row.tokens.length) return null;
  for (let index = 1; index < alternate.tokens.length - 1; index++) {
    const marker = alternate.tokens[index];
    const before = alternate.tokens[index - 1];
    const after = alternate.tokens[index + 1];
    if (!labels.has(marker.text) || marker.height > alternate.height * .65 || marker.y > alternate.y + alternate.height * .30 ||
      !/^[。！？.!?]$/u.test(before.text) || !/^\p{Script=Han}$/u.test(after.text)) continue;
    const at = row.tokens.findIndex(token => token.text === after.text && Math.abs(token.x - after.x) < row.height * scale * .4);
    const left = row.tokens[at - 1];
    const right = row.tokens[at];
    if (!left || left.text !== before.text || Math.abs(left.x - before.x) >= row.height * scale * .4 ||
      marker.x < Math.max(left.x, before.x + before.width) || marker.x + marker.width > Math.min(right.x, after.x) ||
      left.x + left.width > marker.x + marker.width * 2) continue;
    const start = Math.max(0, left.start - 1);
    const around = row.text.slice(start, right.start + 6);
    const rest = alternate.text.slice(before.start).replace(/\s+/gu, '');
    if (!rest.startsWith(`${before.text}${marker.text}${row.text.slice(right.start, right.start + 4)}`)) continue;
    const run = row.runs.find(item => item.start < right.start && item.end > right.start);
    if (!run || marker.x <= run.x || right.x >= run.x + run.width) continue;
    return { marker, run, offset: right.start, x: right.x, around, leftLength: right.start - start };
  }
  return null;
}

export function reconcilePositionedOcr(primary, secondary, text) {
  if (!primary?.rows?.length || !secondary?.rows?.length ||
    Math.abs(primary.width / primary.height - secondary.width / secondary.height) > .02) return { model: primary, text };
  const labels = new Set(primary.rows.filter(row => row.y > .82).map(row => /^([1-9])\s+\p{L}/u.exec(row.text)?.[1]).filter(Boolean));
  let changed = false;
  const rows = primary.rows.map(row => {
    if (!/[a-z]{3}/iu.test(row.text) && (!labels.size || !/[。！？.!?]\p{Script=Han}/u.test(row.text))) return row;
    const anchor = anchorPosition(row, secondary.rows);
    if (anchor < 0) return row;
    const alternate = secondary.rows[anchor];
    const words = recoveredWordBoundaries(row.text, alternate.text);
    const note = recoveredFootnote(row, alternate, labels, primary.height / primary.width);
    if (!words.length && !note) return row;
    const spaceWords = value => words.reduce((result, [from, to]) => spaceLatinSequence(result, from, to), value);
    text = spaceWords(text);
    changed = true;
    const runs = row.runs.flatMap(run => {
      if (!note || note.run !== run) return [{ ...run, text: spaceWords(run.text) }];
      return [
        { ...run, text: spaceWords(row.text.slice(run.start, note.offset).trimEnd()), width: note.marker.x - run.x },
        { ...note.marker, fontSize: note.marker.height },
        { ...run, text: spaceWords(row.text.slice(note.offset, run.end).trimStart()), x: note.x, width: run.x + run.width - note.x },
      ];
    });
    let line = row.text;
    if (note) {
      const superscript = '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(note.marker.text)];
      const { around, leftLength, offset } = note;
      const before = around.slice(0, leftLength);
      const after = around.slice(leftLength);
      const revised = replaceUnique(text, around, before + superscript + after);
      text = revised === text ? replaceUnique(text, around.normalize('NFKC'), before.normalize('NFKC') + superscript + after.normalize('NFKC')) : revised;
      line = line.slice(0, offset) + superscript + line.slice(offset);
    }
    return { ...row, text: spaceWords(line), runs };
  });
  return { model: changed ? { ...primary, rows } : primary, text };
}

export function fillOrderedOcrGaps(primary, secondary) {
  const restored = [];
  if (!primary?.rows?.length || !secondary?.rows?.length ||
    Math.abs(primary.width / primary.height - secondary.width / secondary.height) > .02) return { model: primary, restored };
  const rows = [];
  const occupied = primary.rows;
  for (let index = 0; index < occupied.length; index++) {
    const before = occupied[index];
    const after = occupied[index + 1];
    rows.push(before);
    if (!after || before.direction === 'ttb' || before.direction !== after.direction ||
      before.y < .11 || after.y + after.height > .85 || !sameColumn(before, after)) continue;
    const interval = after.y - before.y;
    const typicalHeight = (before.height + after.height) / 2;
    if (interval < typicalHeight * 2.3 || interval > typicalHeight * 4) continue;
    const left = anchorPosition(before, secondary.rows);
    if (left < 0 || anchorPosition(after, secondary.rows) !== left + 2) continue;
    const [start, candidate, end] = secondary.rows.slice(left, left + 3);
    const firstGap = candidate.y - start.y;
    const lastGap = end.y - candidate.y;
    if (candidate.direction !== before.direction || candidate.source !== 'ocr' || candidate.width < .23 ||
      candidate.height < typicalHeight * .65 || candidate.height > typicalHeight * 1.5 ||
      firstGap <= 0 || lastGap <= 0 || Math.min(firstGap, lastGap) < Math.max(firstGap, lastGap) * .76 ||
      !sameColumn(before, candidate) || !sameColumn(after, candidate) ||
      (candidate.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 12) continue;
    const hasLine = occupied.some(row => {
      const overlapY = Math.min(row.y + row.height, candidate.y + candidate.height) - Math.max(row.y, candidate.y);
      return overlapY >= Math.min(row.height, candidate.height) * .5 &&
        horizontalOverlap(row, candidate) >= Math.min(row.width, candidate.width) * .5;
    });
    if (hasLine) continue;
    const row = { ...candidate, id: `restored-${before.id}-${after.id}-${candidate.id}` };
    rows.push(row);
    restored.push({ row, before, after });
  }
  return { model: restored.length ? { ...primary, rows } : primary, restored };
}
