import {
  applyCorroboratedOcrCorrections, applyOcrGlyphRetries, assessOcrInkGap, canCorroborateGlyphs, exactSpanRegion,
  hasAmbiguousOcrLocation, isContextualOcrSubstitution, reviewOcrImage, reviewOcrPage,
} from './ocr-review.mjs';

const han = /^\p{Script=Han}\p{Variation_Selector}?$/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const nativeViews = [{ label: '3x', scale: 3 }, { label: '5x', scale: 5 }];
const maxCrops = 12;
const maxCropPixels = 2_000_000;

function regionOf(value) {
  let box = value?.region ?? value?.box ?? value?.bbox ?? value?.bounds ?? value;
  if (Array.isArray(box) && box.length === 4) {
    if (box.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) {
      const xs = box.map(point => point[0]);
      const ys = box.map(point => point[1]);
      box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    if (!box.every(Number.isFinite)) return null;
    const [x, y, right, bottom] = box;
    box = { x, y, width: right - x, height: bottom - y };
  }
  if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) return null;
  const { x, y, width, height } = box;
  return { x, y, width, height };
}

function union(first, last) {
  const x = Math.min(first.x, last.x);
  const y = Math.min(first.y, last.y);
  return { x, y, width: Math.max(first.x + first.width, last.x + last.width) - x,
    height: Math.max(first.y + first.height, last.y + last.height) - y };
}

export function cropOcrCanvas(canvas, box, { scale = 1, padding = 0 } = {}) {
  const region = regionOf(box);
  if (!canvas || !region || !Number.isFinite(scale) || scale <= 0 || !Number.isFinite(padding) || padding < 0) {
    throw new TypeError('OCR crop needs a canvas and a valid region.');
  }
  const { x, y, width, height } = region;
  const left = Math.max(0, Math.floor(x - padding));
  const top = Math.max(0, Math.floor(y - padding));
  const right = Math.min(canvas.width, Math.ceil(x + width + padding));
  const bottom = Math.min(canvas.height, Math.ceil(y + height + padding));
  if (right <= left || bottom <= top) throw new RangeError('OCR crop is outside the page.');
  const sourceWidth = right - left;
  const sourceHeight = bottom - top;
  const owner = canvas.ownerDocument ?? globalThis.document;
  if (!owner) throw new Error('OCR crop requires a canvas document.');
  const output = owner.createElement('canvas');
  output.width = Math.max(1, Math.round(sourceWidth * scale));
  output.height = Math.max(1, Math.round(sourceHeight * scale));
  const context = output.getContext('2d', { alpha: false });
  context.drawImage(canvas, left, top, sourceWidth, sourceHeight, 0, 0, output.width, output.height);
  return {
    image: output.toDataURL('image/png'),
    width: output.width,
    height: output.height,
    region: { x: left, y: top, width: sourceWidth, height: sourceHeight },
    scaleX: output.width / sourceWidth,
    scaleY: output.height / sourceHeight,
  };
}

export async function renderPdfOcrCrop(page, canvas, viewport, region, { scale, padding, signal } = {}) {
  signal?.throwIfAborted();
  const left = Math.max(0, Math.floor((region.x - padding) * scale));
  const top = Math.max(0, Math.floor((region.y - padding) * scale));
  const right = Math.min(Math.ceil(viewport.width * scale), Math.ceil((region.x + region.width + padding) * scale));
  const bottom = Math.min(Math.ceil(viewport.height * scale), Math.ceil((region.y + region.height + padding) * scale));
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1 || width * height > maxCropPixels) throw new RangeError('OCR crop is outside the page or too large.');
  const output = canvas.ownerDocument.createElement('canvas');
  output.width = width;
  output.height = height;
  const tileViewport = viewport.clone({ scale: viewport.scale * scale, offsetX: -left, offsetY: -top });
  const task = page.render({ canvas: output, canvasContext: output.getContext('2d', { alpha: false }), viewport: tileViewport });
  const cancel = () => task.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    await task.promise;
    signal?.throwIfAborted();
    return { image: output.toDataURL('image/png'), width, height, scaleX: scale, scaleY: scale,
      region: { x: left / scale, y: top / scale, width: width / scale, height: height / scale } };
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    output.width = output.height = 0;
  }
}

function boxInPage(value, crop) {
  const box = regionOf(value);
  if (!box) return value;
  const x = crop.region.x + box.x / crop.scaleX;
  const y = crop.region.y + box.y / crop.scaleY;
  const width = box.width / crop.scaleX;
  const height = box.height / crop.scaleY;
  const quad = Array.isArray(value.quad) && value.quad.every(point => Array.isArray(point) && point.length === 2)
    ? value.quad.map(point => [crop.region.x + point[0] / crop.scaleX, crop.region.y + point[1] / crop.scaleY])
    : value.quad;
  return { ...value, x, y, width, height, region: { x, y, width, height }, ...(quad ? { quad } : {}) };
}

function rowInPage(row, crop) {
  return {
    ...boxInPage(row, crop),
    ...(Array.isArray(row.words) ? { words: row.words.map(word => boxInPage(word, crop)) } : {}),
    ...(Array.isArray(row.glyphs) ? { glyphs: row.glyphs.map(glyph => boxInPage(glyph, crop)) } : {}),
  };
}

function readerRows(response) {
  if (Array.isArray(response?.lines) && response.lines.length) return response.lines;
  const text = typeof response?.text === 'string' ? response.text : typeof response === 'string' ? response : '';
  return text.split(/\r?\n/u).filter(line => line.trim()).map(line => ({ text: line }));
}

const brokenFootnoteOpening = /^(?:[一—–─\-＿_－][ \t]*){2,}(?:\p{Script=Han})?$/u;
const numberedFootnoteOpening = /^(?:[①-⑳]|[\[(（〔][0-9０-９]{1,2}[\])）〕]|[1-9][.、)）])\s*\p{L}/u;
const unclearCircledMarker = /^[Oo0○@][ \t]+\p{Script=Han}/u;

export function suspectFootnoteOpening(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (text.split(/\r?\n/u).some(line => brokenFootnoteOpening.test(line.trim()))) return true;
  // Older reading caches can fold the lost opening into the next footer line.
  return /[①-⑳]/u.test(text) &&
    /[,，:：。！？]\s*[一—–─\-＿_－]{2,}\p{Script=Han}{0,3}(?=[,，\r\n])/u.test(text);
}

function printedFootnoteRule(canvas, before, end, note) {
  const left = Math.max(0, Math.floor(note.x - note.height * .6));
  const right = Math.min(canvas.width, Math.ceil(note.x + note.width * .62));
  const top = Math.max(0, Math.floor(before.y + before.height));
  const bottom = Math.min(canvas.height, Math.ceil(end));
  const width = right - left;
  const height = bottom - top;
  const minSpan = Math.max(canvas.width * .095, note.height * 4.1);
  if (width < minSpan || height < 2 || height > note.height * 5) return;
  const { data } = canvas.getContext('2d').getImageData(left, top, width, height);
  const band = Math.min(height, Math.max(3, Math.round(note.height * .18)));
  const columns = new Int16Array(width);
  const dark = (row, column) => {
    const index = (row * width + column) * 4;
    return data[index + 3] > 180 && data[index] + data[index + 1] + data[index + 2] < 420;
  };
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) columns[column] += Number(dark(row, column)) -
      (row >= band ? Number(dark(row - band, column)) : 0);
    if (row + 1 < band) continue;
    let start = -1;
    let last = -1;
    let count = 0;
    for (let column = 0; column < width; column++) {
      if (columns[column] === 0) continue;
      if (last < 0 || column - last > Math.max(4, note.height * .18)) {
        start = column;
        count = 0;
      }
      last = column;
      count++;
      if (left + start <= note.x + note.height * 1.7 && count >= minSpan &&
          count >= (column - start + 1) * .75) return top + row + 1;
    }
  }
}

async function recoverFootnoteOpening(rawRows, { canvas, engine, language, recognize, localStatus, signal }) {
  if (!/^(?:rapid(?:-primary|-legacy)?|windows)$/u.test(engine) || typeof canvas.getContext !== 'function') return rawRows;
  const rows = rawRows.flatMap((row, index) => {
    const box = regionOf(row);
    return box && typeof row?.text === 'string' && row.direction !== 'ttb'
      ? [{ index, box, text: row.text.trim() }] : [];
  }).sort((left, right) => left.box.y - right.box.y);

  for (let i = 1; i < rows.length - 2; i++) {
    const current = rows[i];
    if (current.box.y < canvas.height * .57 || current.box.y > canvas.height * .96) continue;
    const before = rows[i - 1].box;
    const broken = brokenFootnoteOpening.test(current.text);
    const uncertain = engine === 'windows' && unclearCircledMarker.test(current.text);
    if (numberedFootnoteOpening.test(current.text)) continue;
    const boundary = broken || uncertain ? i + 1 : i;
    const first = rows[boundary];
    const next = rows[boundary + 1];
    if (!first || !next || first.box.width < canvas.width * .36 ||
        before.width < first.box.width * .71 || next.box.width < first.box.width * .52 ||
        Math.abs(first.box.x - next.box.x) > first.box.height * 2.2 ||
        current.box.y - before.y - before.height < first.box.height * (broken || uncertain ? .36 : 1.45)) continue;
    const pitch = next.box.y - first.box.y;
    if (pitch < first.box.height * .72 || pitch > first.box.height * 1.8) continue;
    const nearby = rows.slice(boundary, boundary + 11);
    const labelled = nearby.some(line => numberedFootnoteOpening.test(line.text) ||
      (engine === 'windows' && /^[@○][ \t]+\p{Script=Han}/u.test(line.text)));
    const linked = rows.slice(Math.max(0, i - 14), i).some(line => /\p{L}[①-⑳]/u.test(line.text));
    if (!labelled && !linked) continue;

    const h = first.box.height;
    const anchored = (broken && current.box.width >= first.box.width * .56) || uncertain;
    const separatorLimit = anchored ? current.box.y - h * .13 : current.box.y + (broken ? current.box.height : -pitch + h * .07);
    let ruleEnd;
    try { ruleEnd = printedFootnoteRule(canvas, before, separatorLimit, first.box); }
    catch { continue; }
    if (!ruleEnd) continue;

    const noteTop = anchored ? current.box.y : first.box.y - pitch;
    const noteLeft = anchored ? current.box.x : first.box.x + h * 1.2;
    const noteRight = anchored ? current.box.x + current.box.width : first.box.x + first.box.width;
    const left = Math.max(0, Math.floor(noteLeft - h * (uncertain ? .55 : .38)));
    const top = Math.max(ruleEnd + 1, Math.floor(noteTop - h * (uncertain ? .24 : anchored ? .08 : .11)));
    const right = Math.min(canvas.width, Math.ceil(noteRight + h * .24));
    // Detection boxes can overlap across the blank space between printed lines.
    const bottom = Math.min(Math.floor(first.box.y + (anchored || !broken ? h * .06 : 0)),
      Math.ceil(noteTop + (anchored ? current.box.height : h) + h * (uncertain ? .10 : anchored ? 0 : .07)));
    if (bottom <= top || bottom - top < h * .58 || (right - left) * (bottom - top) * 4 > maxCropPixels) continue;

    try {
      const crop = cropOcrCanvas(canvas, { x: left, y: top, width: right - left, height: bottom - top }, { scale: 2 });
      const variants = localStatus?.rapidOcr?.variants ?? [];
      const retryEngine = (uncertain || engine === 'rapid-legacy') && variants.includes('rapid-primary') ? 'rapid-primary' : engine;
      const response = await runProvider(recognize, { image: crop.image, engine: retryEngine, language, glyphs: true }, signal, 15_000);
      const candidates = readerRows(response).map(row => rowInPage(row, crop)).filter(row => {
        const box = regionOf(row);
        return box && typeof row?.text === 'string' && numberedFootnoteOpening.test(row.text.trim()) &&
          (row.text.match(/\p{L}/gu)?.length ?? 0) >= 12 &&
          box.width >= first.box.width * .53 && box.height >= h * .4 && box.height <= h * 1.5;
      });
      if (candidates.length === 1) {
        const repaired = rawRows.slice();
        repaired.splice(current.index, Number(broken || uncertain), candidates[0]);
        return repaired;
      }
    } catch {
      signal?.throwIfAborted();
    }
    return rawRows;
  }
  return rawRows;
}

function gutter(canvas, layout) {
  if (canvas.width < 2) return null;
  if (layout === 'double' || layout === 'spread') return Math.round(canvas.width / 2);
  if (layout !== 'auto' || canvas.width / canvas.height < 1.28) return null;
  const context = canvas.getContext?.('2d');
  const stripWidth = Math.max(2, Math.floor(canvas.width * .035));
  const height = Math.floor(canvas.height * .8);
  const top = Math.floor(canvas.height * .1);
  const stripDensity = position => {
    const data = context?.getImageData(Math.floor(canvas.width * position) - Math.floor(stripWidth / 2), top, stripWidth, height).data;
    if (!data?.length) return null;
    let count = 0;
    for (let offset = 0; offset < data.length; offset += 4) {
      if (data[offset + 3] > 128 && (data[offset] + data[offset + 1] + data[offset + 2]) / 3 < 170) count += 1;
    }
    return count * 4 / data.length;
  };
  try {
    const left = Math.max(stripDensity(.21) ?? 0, stripDensity(.29) ?? 0);
    const right = Math.max(stripDensity(.71) ?? 0, stripDensity(.79) ?? 0);
    const middle = stripDensity(.5);
    if (middle !== null && left >= .014 && right >= .014 && middle < Math.min(left, right) * .16) {
      return Math.round(canvas.width / 2);
    }
  } catch {
    // Some canvas backends do not support reading raster pixels.
  }
  return null;
}

async function runProvider(recognize, input, parent, timeoutMs = 30_000) {
  parent?.throwIfAborted();
  const deadline = new AbortController();
  const signal = parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(new Error('OCR provider timed out.')), timeoutMs);
  let aborted;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        aborted = () => reject(signal.reason);
        if (signal.aborted) aborted();
        else signal.addEventListener('abort', aborted, { once: true });
      }),
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return recognize(input, { signal });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', aborted);
  }
}

function locatedGlyphs(line) {
  const text = Array.from(segmenter.segment(line.text)).filter(glyph => /\S/u.test(glyph.segment));
  if (text.length !== line.glyphs.length || line.glyphs.some((glyph, index) =>
    !glyph.region || glyph.text !== text[index].segment)) return null;
  return text;
}

function hasWordGap(context, left, right, canvas) {
  const height = Math.min(left.height, right.height);
  const x1 = Math.max(0, Math.ceil(left.x + left.width * .24));
  const x2 = Math.min(canvas.width, Math.floor(right.x + right.width * .76));
  const y1 = Math.max(0, Math.floor(Math.max(left.y, right.y) + height * .13));
  const y2 = Math.min(canvas.height, Math.ceil(Math.min(left.y + left.height, right.y + right.height) - height * .09));
  if (y2 - y1 < height * .6 || x2 - x1 < 5 || x2 - x1 > height * 2) return false;
  const { data, width, height: rows } = context.getImageData(x1, y1, x2 - x1, y2 - y1);
  const center = (left.x + left.width + right.x) / 2 - x1;
  const minimumGap = Math.max(4, Math.ceil(height * .22));
  let previousInk = -1;
  for (let x = 0; x < width; x++) {
    let hasInk = false;
    for (let y = 0; y < rows && !hasInk; y++) {
      const offset = (y * width + x) * 4;
      hasInk = data[offset + 3] > 128 && data[offset] + data[offset + 1] + data[offset + 2] < 468;
    }
    if (!hasInk) continue;
    if (previousInk >= 0 && x - previousInk - 1 >= minimumGap &&
      Math.abs((x + previousInk) / 2 - center) <= height * .22) return true;
    previousInk = x;
  }
  return false;
}

function blankTerminalMark(context, glyph, canvas) {
  const { region } = glyph;
  const x = Math.max(0, Math.floor(region.x));
  const y = Math.max(0, Math.floor(region.y));
  const width = Math.min(canvas.width - x, Math.ceil(region.x + region.width) - x);
  const height = Math.min(canvas.height - y, Math.ceil(region.y + region.height) - y);
  if (width < 9 || height < 15) return false;
  const { data } = context.getImageData(x, y, width, height);
  const levels = [];
  for (let offset = 0; offset < data.length; offset += 4) {
    levels.push((data[offset] + data[offset + 1] + data[offset + 2]) / 3);
  }
  const background = levels.toSorted((a, b) => a - b)[Math.floor(levels.length * .7)];
  if (!(background >= 175)) return false;
  return levels.every((value, index) => value >= background - 33 || index % width < Math.max(2, width * .15));
}

function isIsolatedInsetTail(lines, index, pageWidth) {
  const line = lines[index];
  const preceding = lines[index - 4];
  const following = lines[index + 1];
  if (!preceding || !following || line.width > pageWidth * .36 ||
    (line.x < pageWidth * .48 && line.x + line.width > pageWidth * .52)) return false;
  const first = lines[index - 3];
  if (preceding.width < line.width * 1.6 || first.y - preceding.y - preceding.height < line.height * 2 ||
    following.y - line.y - line.height < line.height * 2) return false;
  return lines.slice(index - 3, index).every((row, offset) => {
    const pitch = lines[index - 2 + offset].y - row.y;
    return Math.abs(row.x - line.x) < line.height * .22 && Math.abs(row.width - line.width) < line.width * .17 &&
      pitch > line.height * .8 && pitch < line.height * 1.75;
  });
}

function faintTerminalMark(context, glyph, previous, canvas) {
  if (!previous?.region) return false;
  const intensity = region => {
    const x = Math.max(0, Math.floor(region.x));
    const y = Math.max(0, Math.floor(region.y));
    const width = Math.min(canvas.width, Math.ceil(region.x + region.width)) - x;
    const height = Math.min(canvas.height, Math.ceil(region.y + region.height)) - y;
    if (width < 9 || height < 15 || width * height > 15_000) return null;
    const { data } = context.getImageData(x, y, width, height);
    const levels = [];
    for (let offset = 0; offset < data.length; offset += 4) {
      levels.push((data[offset] + data[offset + 1] + data[offset + 2]) / 3);
    }
    levels.sort((a, b) => a - b);
    const background = levels[Math.floor(levels.length * .78)];
    return { background, contrast: background - levels[Math.floor(levels.length * .05)] };
  };
  const mark = intensity(glyph.region);
  const text = intensity(previous.region);
  return Boolean(mark && text && mark.background >= 239 && text.background >= 225 && text.contrast >= 80 &&
    mark.contrast <= text.contrast * .36);
}

function dashBetweenGlyphs(context, left, right) {
  const glyphWidth = Math.max(left.width, right.width);
  const x = Math.ceil(left.x + left.width) + 1;
  const width = Math.floor(right.x) - x;
  if (width < glyphWidth * 1.52 || width > glyphWidth * 3) return false;
  const top = Math.max(left.y, right.y);
  const height = Math.min(left.y + left.height, right.y + right.height) - top;
  if (height < 17 || Math.abs(left.y - right.y) > height * .18) return false;
  const y = Math.ceil(top + height * .2);
  const rows = Math.floor(height * .6);
  const { data } = context.getImageData(x, y, width, rows);
  const active = [];
  const edges = [];
  for (let row = 0; row < rows; row++) {
    let ink = 0;
    for (let column = 0; column < width; column++) {
      const offset = (row * width + column) * 4;
      ink += data[offset] + data[offset + 1] + data[offset + 2] < 675;
    }
    if (ink >= width * .62) active.push(row);
    else if (ink >= width * .32) edges.push(row);
  }
  if (!active.length) return false;
  if (edges.some(row => row < active[0] - 1 || row > active.at(-1) + 1)) return false;
  return active.at(-1) - active[0] <= Math.max(2, height * .13) &&
    Math.abs((active[0] + active.at(-1)) / 2 - rows / 2) <= height * .18;
}

function punctuationInk(context, canvas, left, right = left) {
  const x = Math.max(0, Math.floor(left.x));
  const y = Math.max(0, Math.floor(Math.max(left.y, right.y)));
  const width = Math.min(canvas.width, Math.ceil(right.x + right.width)) - x;
  const height = Math.min(canvas.height, Math.floor(Math.min(left.y + left.height, right.y + right.height))) - y;
  if (width < 3 || height < 15 || width * height > 8_000) return null;
  const { data } = context.getImageData(x, y, width, height);
  const dark = (column, row) => {
    const start = (row * width + column) * 4;
    return data[start + 3] > 128 && data[start] + data[start + 1] + data[start + 2] < 530;
  };
  return { x, y, width, height, dark };
}

function raisedNumberRegion(context, canvas, region) {
  const ink = punctuationInk(context, canvas, region);
  if (!ink || ink.width > ink.height) return null;
  const upper = Math.floor(ink.height * .55);
  const columns = Array.from({ length: ink.width }, (_, column) => {
    let count = 0;
    for (let row = 0; row < upper; row++) count += Number(ink.dark(column, row));
    return count;
  });
  const peak = Math.max(...columns);
  if (peak < ink.height * .24) return null;
  let left = columns.indexOf(peak);
  let right = left;
  const threshold = Math.max(2, peak * .20);
  while (columns[left - 1] >= threshold) left--;
  while (columns[right + 1] >= threshold) right++;
  const active = [];
  for (let row = 0; row < ink.height; row++) {
    for (let column = left; column <= right; column++) {
      if (!ink.dark(column, row)) continue;
      active.push(row);
      break;
    }
  }
  const top = active[0];
  const bottom = active.at(-1);
  const height = bottom - top + 1;
  const width = right - left + 1;
  if (top > ink.height * .32 || bottom > ink.height * .55 || height < ink.height * .22 || height > ink.height * .50 ||
      width > height * .88 || active.length < height * .82) return null;
  return { x: ink.x + left, y: ink.y + top, width, height };
}

function hasSixEllipsisDots(context, canvas, first, last) {
  const ink = punctuationInk(context, canvas, first, last);
  if (!ink || ink.width < ink.height || ink.width > ink.height * 2.5) return false;
  const dots = [];
  let top = ink.height;
  let bottom = -1;
  let previousColumn = -2;
  for (let column = 0; column < ink.width; column++) {
    let hasInk = false;
    for (let row = 0; row < ink.height; row++) {
      if (!ink.dark(column, row)) continue;
      hasInk = true;
      top = Math.min(top, row);
      bottom = Math.max(bottom, row);
    }
    if (!hasInk) continue;
    if (column > previousColumn + 1) dots.push({ start: column, end: column });
    else dots.at(-1).end = column;
    previousColumn = column;
  }
  if (dots.length !== 6 || top < ink.height * .29 || bottom > ink.height * .72 || bottom - top > ink.height * .22 ||
      dots.some(dot => dot.end - dot.start + 1 > ink.height * .25)) return false;
  const steps = dots.slice(1).map((dot, index) => (dot.start + dot.end - dots[index].start - dots[index].end) / 2);
  return Math.min(...steps) >= 3 && Math.max(...steps) <= Math.min(...steps) * 1.7;
}

function noteLabelPositions(lines, canvasHeight) {
  return new Map(lines.flatMap((line, index) => {
    const label = /^([1-9])\s*\p{L}/u.exec(line.text)?.[1];
    const previous = lines[index - 1];
    if (!label || line.source === 'native' || line.y < canvasHeight * .72 || !previous ||
        (line.y < canvasHeight * .82 && line.y - previous.y - previous.height < Math.max(line.height, previous.height) * 1.1)) return [];
    return [[label, line.y]];
  }));
}

function readingPixelEvidence(review, canvas, signal) {
  if (review.preserveIndexFragments) return review;
  const latinWord = /[A-Za-z]{6,}/gu;
  const terminalStop = /\p{Script=Han}。\s*$/u;
  const hanPair = /\p{Script=Han}{2}/u;
  if (!review.lines.some(line => line.source !== 'native' && (line.text.search(latinWord) >= 0 || hanPair.test(line.text)))) return review;
  const context = canvas.getContext?.('2d');
  if (!context?.getImageData) return review;
  const noteLabels = noteLabelPositions(review.lines, canvas.height);
  const lines = review.lines.map((line, index) => {
    signal?.throwIfAborted();
    if (line.source === 'native' || line.direction === 'ttb') return line;
    const runs = [...line.text.matchAll(latinWord)];
    const terminal = terminalStop.test(line.text);
    if (!runs.length && !hanPair.test(line.text)) return line;
    const glyphs = locatedGlyphs(line);
    if (!glyphs) return line;
    const glyphAt = new Map(glyphs.map((glyph, index) => [glyph.index, line.glyphs[index]]));
    const offsets = [];
    const punctuation = [];
    const rasterEdits = [];
    for (const run of runs) {
      for (let offset = run.index + 2; offset <= run.index + run[0].length - 2; offset++) {
        const left = glyphAt.get(offset - 1);
        const right = glyphAt.get(offset);
        if (left?.geometryStatus !== 'ctc_column_projection' || right?.geometryStatus !== 'ctc_column_projection') continue;
        try {
          if (hasWordGap(context, left.region, right.region, canvas)) offsets.push(offset);
        } catch {
          return line;
        }
      }
    }
    for (const punctuation of line.text.matchAll(/(?<=[A-Za-z)]),(?=[A-Za-z0-9])|(?<=\bpp?)\.(?=[0-9])/gu)) {
      const offset = punctuation.index + 1;
      const left = glyphAt.get(offset - 1);
      const right = glyphAt.get(offset);
      if (left?.geometryStatus !== 'ctc_column_projection' || right?.geometryStatus !== 'ctc_column_projection') continue;
      try {
        if (hasWordGap(context, left.region, right.region, canvas)) offsets.push(offset);
      } catch {
        break;
      }
    }
    for (let index = 1; index < glyphs.length; index++) {
      const left = line.glyphs[index - 1];
      const right = line.glyphs[index];
      if (!han.test(left.text) || !han.test(right.text) || glyphs[index - 1].index + left.text.length !== glyphs[index].index ||
        left.geometryStatus !== 'ctc_column_projection' || right.geometryStatus !== 'ctc_column_projection') continue;
      try {
        if (dashBetweenGlyphs(context, left.region, right.region)) punctuation.push(glyphs[index].index);
      } catch {
        break;
      }
    }
    for (const candidate of line.text.matchAll(/(?<=\p{Script=Han})—(?=\p{Script=Han})|(?<=\p{Script=Han})…\.?(?=[1-9\p{Script=Han}])|(?<=[。！？.!?…])[1-9](?=$|\p{Script=Han})/gu)) {
      const offset = candidate.index;
      const [observed] = candidate;
      const current = glyphAt.get(offset);
      if (current?.geometryStatus !== 'ctc_column_projection') continue;
      try {
        if (observed === '—') {
          const left = glyphAt.get(offset - 1);
          const right = glyphAt.get(offset + 1);
          if (left?.geometryStatus === 'ctc_column_projection' && right?.geometryStatus === 'ctc_column_projection' &&
              dashBetweenGlyphs(context, left.region, right.region)) {
            const x = Math.max(left.region.x + left.region.width, current.region.x);
            const region = { ...current.region, x, width: right.region.x - x };
            rasterEdits.push({ offset, end: offset + 1, text: '——', region });
          }
        } else if (observed.startsWith('…')) {
          const end = offset + observed.length;
          const last = glyphAt.get(end - 1);
          if (last?.geometryStatus !== 'ctc_column_projection') continue;
          const after = glyphAt.get(end);
          const nextBox = after?.geometryStatus === 'ctc_column_projection' ? after.region : null;
          if (hasSixEllipsisDots(context, canvas, current.region, last.region) ||
              (nextBox && nextBox.x > last.region.x + last.region.width && hasSixEllipsisDots(context, canvas,
                { ...current.region, width: nextBox.x - current.region.x }))) {
            rasterEdits.push({ offset, end, text: '……' });
          }
        } else if (line.y > canvas.height * .11 && noteLabels.get(observed) > line.y + line.height * 2) {
          const region = raisedNumberRegion(context, canvas, current.region);
          if (region) rasterEdits.push({ offset, end: offset + 1, text: '⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(observed)], region, raised: true });
        }
      } catch {
        // Let the recognized punctuation stand if the scan is inaccessible.
      }
    }
    const heading = line.y < canvas.height * .12 ? /^(\d{2,4})(\s+)(?=\p{Script=Han}{3})/u.exec(line.text) : null;
    const folioEnd = heading?.[1].length;
    const nextHead = heading ? glyphAt.get(heading[0].length) : null;
    const lastDigit = folioEnd ? glyphAt.get(folioEnd - 1) : null;
    const headingGap = nextHead && lastDigit && nextHead.region.x - lastDigit.region.x - lastDigit.region.width > line.height * .9;
    let omittedTerminal;
    const last = line.glyphs.at(-1);
    if (terminal && last?.geometryStatus === 'ctc_column_projection' && last.region && line.region &&
      last.region.x + last.region.width >= line.region.x + line.region.width * .94) {
      try {
        if (blankTerminalMark(context, last, canvas) || (isIsolatedInsetTail(review.lines, index, canvas.width) &&
          faintTerminalMark(context, last, line.glyphs.at(-2), canvas))) omittedTerminal = glyphs.at(-1).index;
      } catch {
        // Lack of raster access leaves the observed punctuation intact.
      }
    }
    if (!offsets.length && omittedTerminal === undefined && !punctuation.length && !headingGap && !rasterEdits.length) return line;
    return { ...line, ...(offsets.length ? { readingWordBreaks: { source: line.text, offsets } } : {}),
      ...(omittedTerminal === undefined ? {} : { readingOmission: { source: line.text, offset: omittedTerminal } }),
      ...(punctuation.length ? { readingDashBreaks: { source: line.text, offsets: punctuation } } : {}),
      ...(rasterEdits.length ? { readingRasterEdits: { source: line.text, edits: rasterEdits } } : {}),
      ...(headingGap ? { readingHeadingBreak: { source: line.text, start: folioEnd, end: heading[0].length } } : {}) };
  });
  return { ...review, lines };
}

function weakCandidates(line, offsets) {
  const candidates = [];
  const { glyphs } = line;
  let index = 0;
  while (index < glyphs.length) {
    const start = index;
    while (index < glyphs.length && han.test(glyphs[index].text) && Number.isFinite(glyphs[index].confidence) &&
      glyphs[index].confidence < .85 && (index === start ||
        offsets[index - 1].index + offsets[index - 1].segment.length === offsets[index].index)) index += 1;
    if (index === start) {
      index += 1;
      continue;
    }
    if (index - start > 3) continue;
    const first = offsets[start];
    const last = offsets[index - 1];
    const end = last.index + last.segment.length;
    candidates.push({
      kind: 'weak', lineId: line.id, start: first.index, end,
      original: line.text.slice(first.index, end), region: union(glyphs[start].region, glyphs[index - 1].region),
    });
  }
  return candidates;
}

function gapCandidates(line, offsets, imageData) {
  const candidates = [];
  if (!imageData) return candidates;
  for (let index = 1; index < line.glyphs.length; index += 1) {
    const left = line.glyphs[index - 1];
    const right = line.glyphs[index];
    if (!han.test(left.text) || !han.test(right.text) ||
      offsets[index - 1].index + left.text.length !== offsets[index].index) continue;
    const ink = assessOcrInkGap(imageData, { left, right, neighboringGlyphs: line.glyphs });
    if (!ink) continue;
    candidates.push({ kind: 'gap', lineId: line.id, start: offsets[index].index, rightAnchor: right.text,
      region: union(ink.region, right.region) });
  }
  return candidates;
}

function pagePixels(canvas) {
  if (canvas.width * canvas.height > 8_500_000) return null;
  try { return canvas.getContext?.('2d')?.getImageData(0, 0, canvas.width, canvas.height) ?? null; }
  catch { return null; }
}

function rawGlyphs(response) {
  return readerRows(response).flatMap(row => Array.isArray(row.glyphs) ? row.glyphs : []);
}

async function nativeCrop({ canvas, region, padding, view, sourceScale, engine, language, recognize, signal, budget, renderCrop }) {
  const scale = Math.min(5, Math.max(.5, view.scale / sourceScale));
  const estimatedPixels = (region.width + 2 * padding + 2) * (region.height + 2 * padding + 2) * scale ** 2;
  if (budget.pixels + estimatedPixels > maxCropPixels || budget.count >= maxCrops) return null;
  budget.count += 1;
  budget.pixels += estimatedPixels;
  const crop = renderCrop ? await renderCrop(region, { scale, padding, signal }) : cropOcrCanvas(canvas, region, { scale, padding });
  signal?.throwIfAborted();
  const response = await runProvider(recognize, { image: crop.image, engine, language, glyphs: true }, signal, 15_000);
  const rows = readerRows(response);
  if (rows.length !== 1 || !Array.isArray(rows[0].glyphs)) return null;
  const row = rowInPage(rows[0], crop);
  return {
    engine, view: view.label, text: row.text, glyphs: row.glyphs,
    modelFingerprint: response?.modelFingerprint,
    fallback: Boolean(response?.fallback || rows[0].fallback || (response?.engine && response.engine !== engine)),
  };
}

async function refineFromNativeCrops(review, options, budget) {
  const lines = review.lines.flatMap(line => {
    if (line.source !== 'ocr' || line.correctionId || hasAmbiguousOcrLocation(line)) return [];
    const offsets = locatedGlyphs(line);
    return offsets ? [{ line, offsets }] : [];
  });
  if (!lines.length) return { review, status: 'not-provided' };
  const hasMeasured = lines.some(({ line }) => line.glyphs.some(glyph => Number.isFinite(glyph.confidence)));
  if (!hasMeasured) return { review, status: 'not-provided' };
  const imageData = lines.some(({ line }) => line.glyphs.length > 6) ? pagePixels(options.canvas) : null;
  const retries = [];
  for (const { line, offsets } of lines) {
    if (options.signal?.aborted || budget.count >= maxCrops) break;
    const candidates = [...weakCandidates(line, offsets), ...gapCandidates(line, offsets, imageData)];
    for (const candidate of candidates) {
      if (options.signal?.aborted || budget.count >= maxCrops) break;
      const reads = [];
      for (const view of nativeViews) {
        try {
          const read = await nativeCrop({ ...options, ...candidate, view, padding: candidate.region.height * .16, budget });
          if (!read) break;
          reads.push(read);
        } catch {
          break;
        }
      }
      if (reads.length === 2) retries.push({ ...candidate, reads });
    }
  }
  if (options.signal?.aborted) return { review, status: 'cancelled' };
  return { review: applyOcrGlyphRetries(review, { retries, imageData }), status: retries.length ? 'present'
    : budget.count ? 'not-provided' : 'not-needed' };
}

function candidatesFromVisual(line) {
  if (!line.proposal || !canCorroborateGlyphs(line)) return [];
  const offsets = Array.from(segmenter.segment(line.text)).filter(glyph => /\S/u.test(glyph.segment));
  const visual = Array.from(segmenter.segment(line.proposal.text)).filter(glyph => /\S/u.test(glyph.segment));
  if (visual.length !== offsets.length) return [];
  const pdfInk = line.source === 'native' && line.glyphs.some(glyph => glyph.geometryStatus === 'pdf-operator-ink');
  const candidates = [];
  const targetIndexes = new Map(visual.map((glyph, index) => [glyph.index, index]));
  function add(first, last, text) {
    const start = offsets[first].index;
    const end = offsets[last].index + offsets[last].segment.length;
    const original = line.text.slice(start, end);
    if (text === original || !isContextualOcrSubstitution(line.text, start, end, text)) return;
    const region = exactSpanRegion(line, start, end);
    if (!region) return;
    const expectedGlyphRegions = offsets.slice(first, last + 1).map(glyph =>
      exactSpanRegion(line, glyph.index, glyph.index + glyph.segment.length));
    candidates.push({ lineId: line.id, start, end, original, text, region, expectedGlyphRegions, pdfInk });
  }
  for (const [index, glyph] of visual.entries()) {
    if (han.test(glyph.segment) && glyph.segment !== offsets[index].segment) add(index, index, glyph.segment);
  }
  for (const token of line.proposal.text.matchAll(/[A-Za-z0-9]+/gu)) {
    const first = targetIndexes.get(token.index);
    const last = targetIndexes.get(token.index + token[0].length - 1);
    if (first !== undefined && last !== undefined) add(first, last, token[0]);
  }
  return candidates.toSorted((a, b) => a.start - b.start);
}

function corroboratingRead(candidate, result) {
  if (!result || result.fallback) return null;
  const { glyphs } = result;
  const actual = glyphs.map(regionOf);
  const characters = Array.from(segmenter.segment(result.text ?? ''), glyph => glyph.segment);
  if (!glyphs.length || glyphs.length !== characters.length || glyphs.some((glyph, index) =>
    glyph.text !== characters[index] || !actual[index] || !Number.isFinite(glyph.confidence) || glyph.fallback)) return null;
  for (const [index, expected] of candidate.expectedGlyphRegions.entries()) {
    const box = actual[index];
    if (!box) return null;
    if (expected) {
      const common = intersectionArea(expected, box);
      const expectedArea = expected.width * expected.height;
      const actualArea = box.width * box.height;
      if (candidate.pdfInk && glyphs[index].geometryStatus === 'ctc_column_projection') {
        // The CTC column covers the full row height. Match it to the narrow painted glyph by both overlap and column position.
        const centerDelta = Math.abs(expected.x + expected.width / 2 - box.x - box.width / 2);
        if (common < .72 * Math.min(expectedArea, actualArea) || centerDelta > .26 * Math.max(expected.width, box.width)) return null;
      } else if (common < .5 * Math.max(expectedArea, actualArea)) return null;
    }
    if (actual.slice(0, index).some(other =>
      intersectionArea(other, box) >= .72 * Math.min(other.width * other.height, box.width * box.height))) return null;
  }
  const region = actual.reduce(union);
  return { ...candidate, text: result.text, region, confidence: Math.min(...glyphs.map(glyph => glyph.confidence)),
    engine: result.engine, view: result.view, modelFingerprint: result.modelFingerprint };
}

function intersectionArea(a, b) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return width * height;
}

async function corroborateVisual(review, options, budget) {
  const engines = [...new Set(options.corroborationEngines ?? [])].filter(Boolean).slice(0, 2);
  if (engines.length < 2) return { review, status: 'unavailable' };
  const startCount = budget.count;
  const probes = [];
  for (const line of review.lines) {
    if (options.signal?.aborted || budget.count >= maxCrops) break;
    for (const candidate of candidatesFromVisual(line)) {
      if (options.signal?.aborted || maxCrops - budget.count < 4) break;
      if (options.protectedRegions.some(region => intersectionArea(region, candidate.region) >=
        .5 * candidate.region.width * candidate.region.height)) continue;
      const reads = [];
      for (const engine of engines) {
        for (const view of nativeViews) {
          try {
            const result = await nativeCrop({ ...options, ...candidate, engine, view, padding: candidate.region.height * .16, budget });
            const reading = corroboratingRead(candidate, result);
            if (!reading) break;
            reads.push(reading);
          } catch {
            break;
          }
        }
      }
      if (reads.length !== 4) continue;
      probes.push(...reads, { ...candidate, kind: 'vlm', engine: line.proposal.model, confidence: line.proposal.confidence });
    }
  }
  if (options.signal?.aborted) return { review, status: 'cancelled' };
  return {
    review: applyCorroboratedOcrCorrections(review, { probes, vlmAttempted: true }),
    status: probes.length ? 'present' : budget.count > startCount ? 'not-provided' : 'not-needed',
  };
}

export async function acquireOcrEvidence({
  canvas, image, fullPageImage, nativeLines = [], engine = 'windows', language, recognize, visualReview = false, reading = false,
  localStatus, signal, layout = 'single', sourceScale = 1, corroborationEngines, protectedRegions = [], renderCrop, supplementalRegions = [],
} = {}) {
  signal?.throwIfAborted();
  if (!canvas || !Number.isFinite(canvas.width) || !Number.isFinite(canvas.height) ||
    canvas.width < 1 || canvas.height < 1 || typeof recognize !== 'function') {
    throw new TypeError('OCR acquisition needs a rendered page and a reader.');
  }
  const regions = supplementalRegions.map(regionOf).filter(Boolean).slice(0, 5);
  const pageRegion = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  const fullScanOverlay = regions.some(region => intersectionArea(region, pageRegion) >= canvas.width * canvas.height * .86);
  if (fullScanOverlay) regions.length = 0;
  const indexEntries = fullScanOverlay ? nativeLines.filter(line => /\p{Script=Han}[^\n]{0,42}\s\/\s*\d{2,5}\b/u.test(line.text)).length : 0;
  const preserveIndexFragments = (layout === 'auto' || layout === 'single') && indexEntries >= 8 && indexEntries >= nativeLines.length * .53;
  const captureScale = Number.isFinite(sourceScale) && sourceScale > 0 ? sourceScale : 1;
  const splitAt = !regions.length || layout === 'double' || layout === 'spread' ? gutter(canvas, layout) : null;
  const splitScan = !regions.length && splitAt;
  if (splitScan) regions.push({ x: 0, y: 0, width: splitAt, height: canvas.height },
    { x: splitAt, y: 0, width: canvas.width - splitAt, height: canvas.height });
  let response;
  if (regions.length) {
    const sides = [];
    for (const region of regions) {
      const scale = Math.min(Math.max(1, Math.min(2, 3.1 / captureScale)),
        Math.sqrt(maxCropPixels / ((region.width + 2) * (region.height + 2))));
      const crop = !splitScan && renderCrop ? await renderCrop(region,
        { scale, padding: 0, signal }) : cropOcrCanvas(canvas, region);
      const result = await runProvider(recognize, { image: crop.image, engine, language, glyphs: true }, signal, 120_000);
      sides.push({ response: result, lines: readerRows(result).map(row => rowInPage(row, crop)) });
    }
    const lines = sides.flatMap(side => side.lines);
    const { schemaVersion, language: detectedLanguage, confidenceStatus, provider, providerVersion, onnxRuntimeVersion,
      model, modelFingerprint, glyphConfidenceStatus, glyphGeometryStatus } = sides[0].response ?? {};
    response = {
      engine, schemaVersion, language: detectedLanguage, confidenceStatus,
      provider, providerVersion, onnxRuntimeVersion, model, modelFingerprint, glyphConfidenceStatus, glyphGeometryStatus,
      coordinateSpace: 'image-pixels', text: lines.map(line => line.text).join('\n'),
      lines, sides: sides.map(side => side.response),
    };
  } else {
    const pageImage = await (image ?? fullPageImage?.() ?? canvas.toDataURL('image/png'));
    response = await runProvider(recognize, { image: pageImage, engine, language, glyphs: true }, signal, 120_000);
  }
  signal?.throwIfAborted();
  const rawRows = readerRows(response);
  const glyphs = rawGlyphs(response);
  const availability = {
    provider: 'present',
    layout: splitAt ? 'double' : 'single',
    lineGeometry: rawRows.some(row => regionOf(row)) ? 'present' : 'not-provided',
    wordGeometry: rawRows.some(row => row.words?.some(word => regionOf(word))) ? 'present' : 'not-provided',
    glyphGeometry: glyphs.some(glyph => regionOf(glyph)) ? 'present' : 'not-provided',
    glyphConfidence: glyphs.some(glyph => Number.isFinite(glyph.confidence)) ? 'present' : 'not-provided',
    glyphRetry: 'not-provided',
    visualReview: visualReview ? 'unavailable' : 'disabled',
    contextualAuto: visualReview ? 'unavailable' : 'disabled',
  };
  const repaired = !splitAt && !nativeLines.some(line => line.text?.trim()) && !preserveIndexFragments &&
    await recoverFootnoteOpening(rawRows, { canvas, engine, language, recognize, localStatus, signal });
  const observations = repaired && repaired !== rawRows ? { ...response, lines: repaired } : response;
  let review = reviewOcrPage({
    nativeLines, ocrLines: observations, imageWidth: canvas.width, imageHeight: canvas.height, splitAt, layout, protectedRegions,
    preserveIndexFragments,
  });
  availability.layout = review.layout;
  const budget = { count: 0, pixels: 0 };
  const options = {
    canvas, engine, language, recognize, signal, corroborationEngines, protectedRegions, renderCrop,
    sourceScale: captureScale,
  };
  if (availability.glyphConfidence === 'present' && availability.glyphGeometry === 'present') {
    if (reading && !visualReview) availability.glyphRetry = 'deferred';
    else {
      const refined = await refineFromNativeCrops(review, options, budget);
      review = refined.review;
      availability.glyphRetry = refined.status;
    }
  }
  signal?.throwIfAborted();
  if (visualReview && engine !== 'paddle-vl' && localStatus?.paddleVl?.available !== false) {
    review = await reviewOcrImage(review, {
      image: canvas, signal, protectedRegions, initialTimeoutMs: 60_000,
      crop: (fullPage, region) => cropOcrCanvas(fullPage, region, { padding: 2 }).image,
      recognize: (request) => recognize({ image: request.image, engine: 'paddle-vl', language,
        source: request.text, context: request.context }, { signal: request.signal }),
    });
    signal?.throwIfAborted();
    availability.visualReview = review.lines.some(line => line.modelReview === 'available') ? 'present'
      : review.lines.some(line => line.modelReview === 'unavailable') ? 'unavailable'
        : review.lines.some(line => line.modelReview === 'pending') ? 'pending' : 'not-needed';
    if (availability.visualReview === 'present') {
      const corroboration = await corroborateVisual(review, options, budget);
      review = corroboration.review;
      availability.contextualAuto = corroboration.status;
    }
  }
  signal?.throwIfAborted();
  return { review: readingPixelEvidence(review, canvas, signal), response, availability };
}
