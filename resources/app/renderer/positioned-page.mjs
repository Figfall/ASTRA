const readingFamily = '"ASTRA Source Han Sans CN"';
const readingFont = `${readingFamily}, "Microsoft YaHei UI", sans-serif`;

export function prepareReadingFont(document) {
  const fonts = document.fonts;
  return fonts && Promise.all([400, 700].map(weight => fonts.load(`${weight} 16px ${readingFamily}`, '正文').catch(() => {})));
}

function compact(text) {
  return text.normalize('NFKC').replace(/\s/gu, '');
}

function indexedText(text) {
  const source = [];
  const offsets = [];
  let offset = 0;
  for (const value of text) {
    const character = compact(value);
    source.push(character);
    for (let index = 0; index < character.length; index++) offsets.push(offset);
    offset += value.length;
  }
  return { searchable: source.join(''), offsets };
}

export function positionedRows(model, text, sentences) {
  const { searchable, offsets } = indexedText(text);
  let cursor = 0;
  const anchor = run => {
    const needle = compact(run.text);
    // A drop cap comes first in drawing order but can follow its opening
    // line in the text layer. Anchor it without advancing the body cursor.
    if (model.items?.[0] === run && /^\p{Script=Han}$/u.test(needle) && sentences[1]?.text === needle) {
      const opening = model.items.find(item => item !== run && item.text.trim());
      if (opening && opening.height > 0 && run.height >= opening.height * 1.55 &&
          Math.abs(run.y - opening.y) <= opening.height * .6 && run.x + run.width <= opening.x &&
          compact(opening.text) === compact(sentences[0].text)) return { ...run, sentence: 1 };
    }
    const local = needle.length > 1 && !/^\d{1,3}$/u.test(needle) ? searchable.indexOf(needle, cursor) :
      searchable.startsWith(needle, cursor) && needle ? cursor : -1;
    let start = local;
    if (start < 0 && needle.length >= 6) {
      const unique = searchable.indexOf(needle);
      if (unique >= 0 && searchable.indexOf(needle, unique + needle.length) < 0) start = unique;
    }
    if (start < 0) return { ...run };
    cursor = Math.max(cursor, start + needle.length);
    const sentence = sentences.findIndex(part => part.start <= offsets[start] && part.end > offsets[start]);
    if (sentence < 0) return { ...run };
    const positioned = { ...run, sentence };
    const sourceEnd = offsets[start + needle.length - 1];
    if (!(sentences[sentence + 1]?.start <= sourceEnd)) return positioned;
    const displayed = indexedText(run.text);
    if (displayed.searchable !== needle) return positioned;

    // Preserve the physical run and project later sentence starts to local UTF-16 offsets.
    const boundaries = [];
    let character = 1;
    for (let index = sentence + 1; sentences[index]?.start <= sourceEnd; index++) {
      while (offsets[start + character] < sentences[index].start) character++;
      boundaries.push({ offset: displayed.offsets[character], sentence: index });
    }
    return { ...positioned, sentenceBoundaries: boundaries };
  };
  const typography = model.rows ? scannedTypography(model) : new Map();
  return (model.rows ?? model.items ?? []).map(row => {
    const type = typography.get(row);
    const runs = (row.runs?.length ? row.runs : [row]).map(run => {
      const positioned = anchor(run);
      if (!type || run.fontSize || (run.height < row.height * .65 && /^[\d⁰¹²³⁴⁵⁶⁷⁸⁹†‡]{1,3}$/u.test(run.text))) return positioned;
      return { ...positioned, ...type };
    });
    return { ...row, runs };
  });
}

function scannedTypography({ rows, width, height }) {
  const types = new Map();
  const bands = [];
  const normalizedHorizontal = height / width;
  const byTop = rows.filter(row => row.source !== 'native' && row.direction !== 'ttb' && row.height > 0)
    .toSorted((a, b) => a.y - b.y);
  for (const row of byTop) {
    const isHeading = row.width < .55 && (numberedHeading(row.text) || /^第[一二三四五六七八九十百〇零两\d]+[章节篇部卷]/u.test(row.text));
    if (isHeading) {
      types.set(row, { displaySize: row.height, displayY: row.y, weight: 700 });
      continue;
    }
    const band = bands.findLast(({ last }) => {
      const size = (last.height + row.height) / 2;
      const pitch = (row.y + row.height / 2) - (last.y + last.height / 2);
      const overlap = Math.min(row.x + row.width, last.x + last.width) - Math.max(row.x, last.x);
      return pitch >= size * .85 && pitch <= size * 2.2 && Math.max(last.height, row.height) <= Math.min(last.height, row.height) * 1.38 &&
        overlap >= Math.min(row.width, last.width) * .64 && Math.abs(row.x - last.x) <= size * normalizedHorizontal * 2.8;
    });
    if (band) {
      band.rows.push(row);
      band.last = row;
    } else {
      bands.push({ last: row, rows: [row] });
    }
  }
  for (const [fitGroup, band] of bands.entries()) {
    const support = band.rows.filter(row => row.width >= .18 && /[\p{L}\p{N}]{4}/u.test(compact(row.text)))
      .map(row => row.height).toSorted((a, b) => a - b);
    const middle = Math.floor(support.length / 2);
    const typical = support.length >= 3 ? (support[middle] + support[Math.floor((support.length - 1) / 2)]) / 2 : null;
    for (const row of band.rows) {
      const displaySize = typical && row.height >= typical * .73 && row.height <= typical * 1.36 ? typical : row.height;
      types.set(row, { displaySize, displayY: row.y + (row.height - displaySize) / 2, fitGroup });
    }
  }
  return types;
}

export function restorePhysicalLines(text, restored) {
  for (const { row, before, after } of restored) {
    const { searchable, offsets } = indexedText(text);
    const previous = compact(before.text).slice(-12);
    const next = compact(after.text).slice(0, 12);
    if (previous.length < 8 || next.length < 8) continue;
    const left = searchable.indexOf(previous);
    if (left < 0 || searchable.indexOf(previous, left + 1) >= 0) continue;
    const ending = left + previous.length;
    const right = searchable.indexOf(next, ending);
    if (right !== ending) continue;
    const line = (row.runs?.length ? row.runs.map(run => run.text).join(' ') : row.text).trim();
    if (!line || searchable.includes(compact(line))) continue;
    text = `${text.slice(0, offsets[right]).trimEnd()}\n${line}\n${text.slice(offsets[right])}`;
  }
  return text;
}

function numberedHeading(text) {
  const match = /^(\s*[（(]\s*(\d{1,3})\s*[）)]\s*)(.+?)\s*$/u.exec(text);
  if (!match) return null;
  return { prefix: match[1], marker: match[2], body: match[3] };
}

export function correctScannedHeadings(model, text, outline, page) {
  if (!model?.rows?.length || !outline?.length) return { model, text };
  const candidates = outline.flatMap(function collect(entry) {
    const parsed = entry.page === page ? numberedHeading(entry.title) : null;
    return [...(parsed ? [parsed] : []), ...(entry.children || []).flatMap(collect)];
  });
  let changed = false;
  const rows = model.rows.map(row => {
    const found = numberedHeading(row.text);
    if (!found) return row;
    const source = Array.from(compact(found.body));
    if (source.length < 5 || source.length > 32) return row;
    const matches = [...new Set(candidates.filter(candidate => {
      if (candidate.marker !== found.marker) return false;
      const target = Array.from(compact(candidate.body));
      return target.length === source.length && target.filter((character, index) => character !== source[index]).length === 1;
    }).map(candidate => candidate.body))];
    if (matches.length !== 1) return row;
    const [title] = matches;
    const offset = text.indexOf(found.body);
    if (offset >= 0 && text.indexOf(found.body, offset + found.body.length) < 0) {
      text = text.slice(0, offset) + title + text.slice(offset + found.body.length);
    }
    changed = true;
    return { ...row, text: found.prefix + title, runs: undefined };
  });
  return { model: changed ? { ...model, rows } : model, text };
}

export function placeTextSheet(sheet, width, height) {
  sheet.style.setProperty('--source-page-width', `${width}px`);
  sheet.style.setProperty('--source-page-height', `${height}px`);
  const context = sheet.ownerDocument.createElement('canvas').getContext('2d');
  const placements = Array.from(sheet.querySelectorAll('.positioned-text-run'), span => {
    const { x, y, displayY, height: runHeight, fontSize, rotation, vertical, fitGroup } = span.dataset;
    const size = Math.max(1, Number(fontSize || runHeight) * height);
    const left = Number(x) * width;
    const top = Number(displayY || y) * height;
    const angle = Number(rotation) || 0;
    return { span, left, top, size, angle, fitGroup, room: width - left,
      horizontal: angle === 0 && vertical !== 'true' && span.dir !== 'rtl' };
  });
  const bandFits = new Map();
  if (context) {
    const lines = new Map();
    const baselines = [];
    const horizontal = placements.filter(placement => placement.horizontal);
    for (const placement of horizontal.toSorted((a, b) => (a.top + a.size / 2) - (b.top + b.size / 2))) {
      const line = lines.get(placement.span.parentElement) || [];
      line.push(placement);
      lines.set(placement.span.parentElement, line);
      const center = placement.top + placement.size / 2;
      const baseline = baselines.at(-1);
      if (baseline && center - baseline.center <= Math.min(baseline.size, placement.size) * .4) baseline.runs.push(placement);
      else baselines.push({ center, size: placement.size, runs: [placement] });
    }
    for (const line of [...lines.values(), ...baselines.map(baseline => baseline.runs)]) {
      line.sort((a, b) => a.left - b.left);
      for (let index = 0; index < line.length - 1; index++) {
        const room = line[index + 1].left - line[index].left;
        if (room > 0) line[index].room = Math.min(line[index].room, room);
      }
    }
    // Measure once at a stable font size so rounded glyph metrics cannot change a band's fit when zooming.
    const measureSize = 100;
    for (const placement of horizontal) {
      const { span, size, room, fitGroup } = placement;
      context.font = `${span.style.fontWeight || 400} ${measureSize}px ${span.style.fontFamily || readingFont}`;
      const metrics = context.measureText(span.textContent);
      placement.inkWidth = (metrics.actualBoundingBoxRight ?? metrics.width) * size / measureSize;
      const length = Array.from(span.textContent.trim()).length;
      if (room > 0 && length >= 2 && placement.inkWidth > room) {
        const factor = room / placement.inkWidth;
        const key = fitGroup || span;
        bandFits.set(key, Math.min(bandFits.get(key) ?? 1, factor));
      }
    }
  }
  for (const { span, left, top, size, angle, fitGroup, inkWidth, room } of placements) {
    const factor = bandFits.get(fitGroup || span) ?? 1;
    const renderedSize = size * factor;
    span.style.left = `${left}px`;
    span.style.top = `${top + (size - renderedSize) / 2}px`;
    span.style.fontSize = `${renderedSize}px`;
    span.style.transform = `rotate(${angle}deg)`;
    const gaps = Array.from(span.textContent.trim()).length - 1;
    const excess = inkWidth * factor - room;
    span.style.letterSpacing = gaps > 0 && excess > 0 ? `${-Math.min(renderedSize * .065, excess / gaps)}px` : '';
  }
}

const positionedSentenceBoundaries = new WeakMap();

export function positionedSentenceAt(element, domOffset) {
  if (!Number.isInteger(domOffset) || domOffset < 0) return undefined;
  const boundaries = positionedSentenceBoundaries.get(element);
  if (!boundaries) return undefined;
  return boundaries.findLast(boundary => boundary.offset <= domOffset)?.sentence ?? Number(element.dataset.sentence);
}

export function positionedSentenceOffsets(element, index, through = index) {
  const boundaries = positionedSentenceBoundaries.get(element);
  if (!boundaries || !Number.isInteger(index)) return undefined;
  const start = index === Number(element.dataset.sentence) ? 0 :
    boundaries.find(boundary => boundary.sentence === index)?.offset;
  if (start === undefined) return undefined;
  const end = boundaries.find(boundary => boundary.sentence > through);
  return [start, end?.offset ?? element.textContent.length];
}

export function makeTextSheet(document, model, text, sentences, { width, height, pick, menu }) {
  const sheet = document.createElement('div');
  sheet.className = 'positioned-text-sheet';
  for (const row of positionedRows(model, text, sentences)) {
    const line = document.createElement('div');
    line.className = 'positioned-text-line';
    for (const run of row.runs) {
      if (typeof run.text !== 'string' || !run.text) continue;
      const span = document.createElement('span');
      span.className = 'positioned-text-run';
      span.textContent = run.text;
      const vertical = (run.direction ?? row.direction) === 'ttb' && run.rotation === undefined;
      if (vertical) span.classList.add('positioned-text-vertical');
      if (run.direction === 'rtl') span.dir = 'rtl';
      if (run.fontFamily) span.style.fontFamily = run.fontFamily;
      if (run.weight || model.items) span.style.fontWeight = run.weight ?? 400;
      Object.assign(span.dataset, { x: run.x ?? row.x, y: run.y ?? row.y, displayY: run.displayY ?? '',
        height: run.height ?? row.height, fontSize: run.displaySize ?? run.fontSize ?? '', rotation: run.rotation ?? 0,
        vertical, fitGroup: run.fitGroup ?? '' });
      if (run.sentence !== undefined) {
        span.classList.add('sentence');
        span.dataset.sentence = String(run.sentence);
        if (run.sentenceBoundaries) positionedSentenceBoundaries.set(span, run.sentenceBoundaries);
        span.addEventListener('click', pick);
        span.addEventListener('contextmenu', menu);
      }
      line.append(span);
    }
    sheet.append(line, document.createTextNode('\n'));
  }
  placeTextSheet(sheet, width, height);
  return sheet;
}

/** Rebuild plain text from measured visual runs instead of concatenating DOM strings. */
export function layoutRunsToPlainText(values) {
  const runs = values.filter(run => run?.text?.trim() && [run.x, run.y, run.width, run.fontSize].every(Number.isFinite) &&
    run.width > 0 && run.fontSize > 0);
  if (!runs.length) return '';
  const leftMargin = Math.max(0, Math.min(...runs.map(run => run.x)));
  const horizontal = runs.filter(run => Math.abs(run.angle || 0) < 1).sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  for (const run of horizontal) {
    const last = rows.at(-1);
    const tolerance = Math.max(.04, Math.min(last?.fontSize ?? run.fontSize, run.fontSize) * .35);
    if (last && Math.abs(last.y - run.y) <= tolerance) {
      last.runs.push(run);
      last.fontSize = Math.max(last.fontSize, run.fontSize);
    } else rows.push({ y: run.y, fontSize: run.fontSize, angle: 0, runs: [run] });
  }
  const rotated = new Map();
  for (const run of runs.filter(run => Math.abs(run.angle || 0) >= 1)) {
    const key = `${Math.round(run.angle)}|${Math.round(run.x)}`;
    if (!rotated.has(key)) rotated.set(key, []);
    rotated.get(key).push(run);
  }
  for (const group of rotated.values()) {
    rows.push({ y: Math.min(...group.map(run => run.y)), fontSize: Math.max(...group.map(run => run.fontSize)),
      angle: group[0].angle, runs: group });
  }
  rows.sort((a, b) => {
    if (a.angle === 90 && b.angle === 90) {
      const aLeft = Math.min(...a.runs.map(run => run.x));
      const bLeft = Math.min(...b.runs.map(run => run.x));
      return bLeft - aLeft || a.y - b.y;
    }
    return a.y - b.y || a.angle - b.angle;
  });
  let output = '';
  let previous;
  for (const row of rows) {
    if (previous) {
      output += '\n';
      const pitch = Math.max(.01, Math.max(previous.fontSize, row.fontSize));
      const blankLines = Math.min(2, Math.max(0, Math.round((row.y - previous.y) / pitch) - 1));
      output += '\n'.repeat(blankLines);
    }
    if (row.angle === 270 || row.angle === -90) row.runs.sort((a, b) => b.y - a.y);
    else if (row.angle === 180) row.runs.sort((a, b) => b.x - a.x || a.y - b.y);
    else if (row.angle) row.runs.sort((a, b) => a.y - b.y);
    else row.runs.sort((a, b) => a.x - b.x);
    let cursor = leftMargin;
    let line = '';
    for (const run of row.runs) {
      const characters = Math.max(1, [...run.text.trim()].length);
      const unit = Math.max(.01, run.width / characters, row.fontSize * .22);
      const gap = run.x - cursor;
      if (row.angle && line) line += ' ';
      else if (gap > unit * .35) line += ' '.repeat(Math.min(line ? 120 : 40, Math.max(1, Math.round(gap / unit))));
      line += run.text;
      cursor = run.x + run.width;
    }
    output += line.trimEnd();
    previous = row;
  }
  return output;
}

export function positionedPlainText(sheet) {
  const page = sheet.getBoundingClientRect();
  if (!page.width || !page.height) return '';
  const view = sheet.ownerDocument.defaultView;
  const runs = [...sheet.querySelectorAll('.positioned-text-run')].map(element => {
    const box = element.getBoundingClientRect();
    const rotation = Number(element.dataset.rotation || 0);
    const angle = element.dataset.vertical === 'true' && !rotation ? 90 : rotation;
    return {
      text: element.textContent,
      x: (box.left - page.left) / page.width * 100,
      y: (box.top - page.top) / page.height * 100,
      width: box.width / page.width * 100,
      fontSize: Number.parseFloat(view.getComputedStyle(element).fontSize) / page.height * 100,
      angle: (angle % 360 + 360) % 360,
    };
  });
  return layoutRunsToPlainText(runs);
}

