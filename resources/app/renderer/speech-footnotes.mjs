const raisedNumbers = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const circledNumbers = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
const markerPattern = /[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[①-⑳]|\[[0-9０-９]{1,3}\]|［[0-9０-９]{1,3}］|〔[0-9０-９]{1,3}〕|(?<!\p{Nd})[0-9０-９]{1,3}(?!\p{Nd})|[*†‡※]/gu;
const explicitNote = /^(?:脚注|尾注|注释|译注|编注|译者注|编者注|footnotes?|endnotes?)\s*(?:[:：]|$)/iu;
const editorialNote = /^(?:译注|编注|译者注|编者注)/u;
const bodyHeading = /^(?:正文\s*(?:[:：]|$)|第[一二三四五六七八九十百零〇\d]+[章节篇部](?=\s|[:：]|\p{Script=Han}|$)|chapter\s+\d+\b)/iu;
const bibliography = /(?:\b(?:press|published)\b|\bp{1,2}\.\s*\d|第\s*\d{1,4}(?:\s*[-–]\s*\d{1,4})?\s*页|出版社|中译注|译者注|编者注)/iu;
const numeralUnit = /^[ \t]*(?:个|位|名|人|种|岁|家|天|年|月|日|周|条|项|次|只|本|层|米|秒|倍|门|户|件|组|张|册|元)/u;

function noteLabel(value) {
  const text = value.trim().normalize('NFKC').replace(/^〔(\d{1,3})〕/u, '[$1]');
  return /^(?:\[(\d{1,3})\]|(\d{1,3})(?!\d)(?=\s|[.)、]|\p{Script=Han})|([*†‡※]))/u.exec(text)?.slice(1).find(Boolean);
}

function noteReferences(text, labels, end = text.length) {
  if (!labels.size) return [];
  const ranges = [];
  for (const hit of text.slice(0, end).matchAll(markerPattern)) {
    const marker = hit[0];
    const label = marker.normalize('NFKC').replace(/^[\[〔]|[\]〕]$/g, '');
    const start = hit.index;
    const finish = start + marker.length;
    if (!labels.has(label)) continue;
    const before = text.slice(Math.max(0, start - 8), start).replace(/[ \t\u3000]+$/u, '');
    const after = text.slice(finish, finish + 5);
    const punctuation = /(?:[。！？…]|\.\.+|[^\p{Script=Latin}\p{N}][.!?])[”’"'）)]*[ \t]*$/u.test(before);
    const bracketed = /^[\[［〔]/u.test(marker);
    const raised = raisedNumbers.includes(marker[0]) || circledNumbers.includes(marker);
    const hasProse = /(?:\p{L}{2}|[”’"'）)])$/u.test(before);
    if (/^[0-9０-９]/u.test(marker)) {
      if (!punctuation || numeralUnit.test(after)) continue;
      // A number starting the next sentence is usually part of that sentence.
      const quotedReference = /[”’"'）)](?:[。！？…])?$/u.test(before);
      if (!/^[ \t]*(?:\r?\n|$)/u.test(text.slice(finish)) &&
          !(quotedReference && /^[ \t]*(?:\p{Script=Han}|\p{Lu})/u.test(after))) continue;
    } else if (raisedNumbers.includes(marker[0]) && /(?<![\p{Script=Latin}\p{Script=Greek}])[\p{Script=Latin}\p{Script=Greek}]$/u.test(before)) {
      continue;
    } else if (!punctuation && !(hasProse && (bracketed || raised || /^[*†‡※]$/u.test(marker)))) continue;
    ranges.push({ start, end: finish, reason: 'note-reference' });
  }
  return ranges;
}

function projection(text, offsets = false) {
  let normalized = '';
  let offset = 0;
  const positions = [];
  for (const character of text) {
    const kept = character.normalize('NFKC').replace(/[^\p{L}\p{N}*†‡※]/gu, '');
    normalized += kept;
    if (offsets) for (let i = 0; i < kept.length; i++) positions.push(offset);
    offset += character.length;
  }
  return { normalized, positions };
}

function rowStart(text, projected, row) {
  const head = projection(row.text.trim()).normalized.slice(0, 20);
  if (head.length < 8) return -1;
  const found = projected.normalized.indexOf(head);
  if (found < 0 || projected.normalized.indexOf(head, found + 1) >= 0) return -1;
  const start = projected.positions[found];
  return start && /[[［（(]/u.test(row.text.trim()[0]) && /[[［（(]/u.test(text[start - 1]) ? start - 1 : start;
}

function median(values) {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  return sorted.at(Math.floor(sorted.length / 2));
}

function sameColumn(left, right) {
  const overlap = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  return overlap >= Math.min(left.width, right.width) * .62;
}

function rowPitches(rows) {
  return rows.slice(1).flatMap((row, i) => {
    const previous = rows[i];
    const pitch = row.y - previous.y;
    return pitch > .003 && pitch < .095 && sameColumn(previous, row) ? [pitch] : [];
  });
}

function horizontalRows(spatial) {
  if (!Array.isArray(spatial?.rows)) return [];
  return spatial.rows.filter(row => typeof row?.text === 'string' && row.text.trim() && row.direction !== 'ttb' &&
    [row.x, row.y, row.width, row.height].every(Number.isFinite) && row.width > 0 && row.height > 0);
}

export function speechRunningHeaderRange(text, spatial) {
  if (typeof text !== 'string' || !text.trim()) return;
  const rows = horizontalRows(spatial);
  const bodyIndex = rows.findIndex(row => row.y >= .085);
  if (bodyIndex < 2 || bodyIndex > 4) return;
  const header = rows.slice(0, bodyIndex);
  const firstBody = rows[bodyIndex];
  const bandTop = Math.min(...header.map(row => row.y));
  const bandBottom = Math.max(...header.map(row => row.y));
  if (bandTop < .025 || bandBottom - bandTop > .012 || firstBody.width < .45 || firstBody.y - bandBottom < .047) return;

  const body = rows.slice(bodyIndex).filter(row => row.y < .52 && row.width >= firstBody.width * .7 && sameColumn(firstBody, row));
  const pitches = rowPitches(body);
  if (pitches.length < 3 || firstBody.y - bandBottom < 2.1 * median(pitches) ||
      header.some(row => row.height > median(body.map(line => line.height)))) return;

  // A detached folio at the body edge is stronger evidence than a line starting with a section number.
  const left = header[0];
  const right = header.at(-1);
  const pageNumber = row => row.width <= .055 && /^[0-9]{2,4}$/u.test(row.text.trim().normalize('NFKC'));
  const atRight = pageNumber(right) && Math.abs(right.x + right.width - firstBody.x - firstBody.width) <= .04 &&
    right.x - (header.at(-2).x + header.at(-2).width) >= .015;
  const atLeft = pageNumber(left) && Math.abs(left.x - firstBody.x) <= .04 && header[1].x - (left.x + left.width) >= .015 &&
    /^(?:[一二三四五六七八九十百]{1,3}|[0-9]{1,3})[.．、)]?(?:\s|$)/u.test(header[1].text.trim());
  if ((!atRight && !atLeft) || right.x + right.width - left.x > .83 * firstBody.width) return;
  const title = (atRight ? header.slice(0, -1) : header.slice(1)).map(row => row.text).join(' ');
  if (!/\p{L}{4}/u.test(projection(title).normalized) || bodyHeading.test(title.trim())) return;

  let end = rowStart(text, projection(text, true), firstBody);
  if (end <= 0) return;
  const opening = /^[“‘"'（(《〈〔\[［【「『]+/u;
  if (opening.test(firstBody.text.trim())) {
    const leadingPunctuation = /[“‘"'（(《〈〔\[［【「『]+$/u.exec(text.slice(0, end));
    if (leadingPunctuation) end = leadingPunctuation.index;
  }
  if (projection(text.slice(0, end)).normalized !== projection(header.map(row => row.text).join('')).normalized) return;
  return { start: 0, end, reason: 'running-header' };
}

function printedFolio(text) {
  const value = text.trim().normalize('NFKC').replace(/^[\-–—(\s]+|[\-–—)\s]+$/gu, '');
  return /^(?:[0-9]{1,4}|第[ \t]*[0-9]{1,4}[ \t]*页|p\.[ \t]*[0-9]{1,4})$/iu.test(value) ||
    /^(?=[ivxlcdm]{1,8}$)m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/iu.test(value);
}

function folioSourceRange(text, projected, parts, index, atStart) {
  const anchor = parts.join('');
  if (anchor.length < parts[index].length + 8 ||
      !(atStart ? projected.normalized.startsWith(anchor) : projected.normalized.endsWith(anchor))) return;
  const offset = (atStart ? 0 : projected.normalized.length - anchor.length) +
    parts.slice(0, index).reduce((count, part) => count + part.length, 0);
  let start = projected.positions[offset];
  const last = projected.positions[offset + parts[index].length - 1];
  let end = last + String.fromCodePoint(text.codePointAt(last)).length;
  const opening = /[\-–—(（][ \t\u3000]*$/u.exec(text.slice(0, start));
  const closing = /^[ \t\u3000]*[\-–—)）]/u.exec(text.slice(end));
  // Only take surrounding marks when that side of the folio is at the page edge.
  // A period between the numerals and the next body line belongs to the body.
  if (opening && !text.slice(0, opening.index).trim() && atStart) start = opening.index;
  if (closing && !text.slice(end + closing[0].length).trim() && !atStart) end += closing[0].length;
  if (!atStart && opening && closing && /[\-–—(（]/u.test(opening[0])) start = opening.index;
  if (atStart && opening && start === opening.index && closing) end += closing[0].length;
  if (!text.slice(start, end).trim()) return;
  return { start, end, reason: 'folio' };
}

export function speechPageNumberRanges(text, spatial) {
  const rows = horizontalRows(spatial);
  if (!text || rows.length < 5) return [];
  const body = rows.filter(row => row.y >= .095 && row.y < .84 && row.width >= .22);
  const pitches = rowPitches(body);
  if (pitches.length < 3) return [];
  const gap = Math.max(.019, median(pitches) * 1.5);
  const height = median(body.map(row => row.height)) * 1.18;
  const candidate = row => row.width <= .10 && row.height <= height && printedFolio(row.text);
  const projected = projection(text, true);
  const ranges = [];
  const first = rows[0];
  const last = rows.at(-1);
  const include = (band, index, atStart) => {
    const parts = band.map(row => projection(row.text).normalized);
    const range = folioSourceRange(text, projected, parts, index, atStart);
    if (range) ranges.push(range);
  };
  if (first.y < .105 && rows[1].y - first.y >= gap && candidate(first)) {
    include(rows.slice(0, 3), 0, true);
  } else if (rows[2].width >= .38 && rows[2].y - Math.max(first.y, rows[1].y) >= Math.max(gap, .050) &&
      Math.max(first.y, rows[1].y) <= .25 && Math.abs(first.y - rows[1].y) < .012) {
    // Section-opening pages can place the title and an outer-edge folio above a large blank space.
    const index = rows.slice(0, 2).findIndex((row, i) => {
      const title = rows[1 - i];
      const horizontalGap = Math.max(row.x - title.x - title.width, title.x - row.x - row.width);
      return candidate(row) && title.width >= .12 && row.height <= title.height * .9 &&
        /\p{L}{4}/u.test(projection(title.text).normalized) && horizontalGap >= .08 &&
        (row.x >= .74 || row.x + row.width <= .26);
    });
    if (index >= 0) include(rows.slice(0, 3), index, true);
  }
  if (!ranges.length) {
    const header = speechRunningHeaderRange(text, spatial);
    if (header) {
      const bodyIndex = rows.findIndex(row => row.y >= .085);
      const index = candidate(rows[bodyIndex - 1]) ? bodyIndex - 1 : candidate(first) ? 0 : -1;
      if (index >= 0) include(rows.slice(0, bodyIndex + 1), index, true);
    }
  }
  if (last.y >= .82 && last.y - rows.at(-2).y >= gap && candidate(last)) {
    const tail = rows.slice(-3);
    include(tail, tail.length - 1, false);
  } else {
    const footerIndex = rows.findIndex((row, i) => i >= rows.length - 3 && row.y >= .86 &&
      row.y - body.at(-1).y >= gap && candidate(row) && (row.x >= .74 || row.x + row.width <= .26));
    if (footerIndex >= 0) {
      const start = Math.max(0, footerIndex - 2);
      include(rows.slice(start), footerIndex - start, false);
    }
  }
  return ranges;
}

function endsAtDetachedFolio(text, projected, rows, next) {
  if (next !== rows.length - 1) return false;
  const row = rows[next];
  const folio = row.text.trim();
  if (row.y < .84 || row.width > .065 || !/^[0-9０-９]{1,4}$/u.test(folio)) return false;
  const lastLine = /(?:\r?\n)[ \t\u3000]*([0-9０-９]{1,4})\s*$/u.exec(text)?.[1];
  if (lastLine?.normalize('NFKC') === folio.normalize('NFKC')) return true;
  // Some OCR layouts join the final note line and folio into one paragraph.
  const suffix = projection(rows.slice(Math.max(0, next - 2)).map(line => line.text).join('')).normalized;
  return suffix.length >= 10 && projected.normalized.endsWith(suffix);
}

function geometryFootnotes(text, spatial) {
  const rows = horizontalRows(spatial);
  if (rows.length < 5) return [];
  const body = rows.filter(row => row.y >= .1 && row.y < .69 && row.width >= .22);
  const pitches = rowPitches(body);
  if (pitches.length < 3) return [];
  const bodyPitch = median(pitches);
  const bodyHeight = median(body.map(row => row.height));
  const projected = projection(text, true);
  const notes = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const marker = row.text.trimStart()[0];
    const early = row.y < .64;
    const labelled = explicitNote.test(row.text.trim()) || noteLabel(row.text);
    if (!labelled || (early && (row.y < .5 || !circledNumbers.includes(marker))) || !sameColumn(rows[i - 1], row)) continue;
    const gap = row.y - rows[i - 1].y;
    const precedingPitches = early ? rowPitches(body.filter(line => line.y < row.y && sameColumn(line, row))) : pitches;
    if (precedingPitches.length < 3) continue;
    const pitchLimit = early ? median(precedingPitches) : bodyPitch;
    if (gap < pitchLimit * (early ? 2.5 : 1.48)) continue;
    const start = rowStart(text, projected, row);
    if (start <= 0) continue;
    let next = i + 1;
    for (; next < rows.length; next++) {
      const current = rows[next];
      const pitch = current.y - rows[next - 1].y;
      const continues = sameColumn(row, current) || sameColumn(rows[next - 1], current);
      if (!continues || pitch <= 0 || pitch > pitchLimit * 1.42 || current.height > bodyHeight * 1.16) break;
    }
    const group = rows.slice(i, next);
    const notePitch = median(rowPitches(group));
    const small = median(group.map(line => line.height)) <= bodyHeight * .83;
    const dense = notePitch !== undefined && notePitch <= pitchLimit * .81;
    const labels = new Set(group.map(line => noteLabel(line.text)).filter(Boolean));
    const refs = noteReferences(text, labels, start);
    const linked = refs.length > 0;
    const allNumbered = group.length >= 2 && group.every(line => noteLabel(line.text));
    const cited = group.some(line => bibliography.test(line.text));
    if (!small && !dense && !(group.length === 1 && row.y >= .75 && linked && cited)) continue;
    if ((allNumbered || group.length === 1) && !linked && !cited) continue;
    const atPageEnd = next === rows.length || endsAtDetachedFolio(text, projected, rows, next);
    // An early block needs both a typography change and multiple matching callouts.
    if (early) {
      const circled = new Set(refs.map(ref => text.slice(ref.start, ref.end)).filter(ref => circledNumbers.includes(ref)));
      if (!atPageEnd || !dense || group.length <= labels.size || !circled.has(marker) || circled.size < 2) continue;
    }
    const end = atPageEnd ? text.length : rowStart(text, projected, rows[next]);
    if (end <= start) continue;
    notes.push({ start, end, labels });
    i = next - 1;
  }
  return notes;
}

function detachedCircledNotes(tail, linked) {
  if (linked.size < 2) return false;
  const paragraphs = tail.trim().split(/\r?\n[ \t\u3000]*\r?\n/u);
  if (!/^[0-9０-９]{1,4}$/u.test(paragraphs.pop()?.trim() ?? '') || paragraphs.length < 2) return false;
  // For caches without positions, demand a printed folio and citation evidence in
  // separate numbered paragraphs. A referenced list can also run to the page edge.
  const openings = paragraphs.map(paragraph => paragraph.trimStart()[0]);
  const work = /(?:论文|答辩|刊载|发表于|出版|引自|见于)[^\n]*《[^》\n]+》/u;
  const quotedLetter = /(?:[12][0-9]{3}|[一二][〇○零一二三四五六七八九]{3})年[^，,。\n]{0,24}信中(?:写道|说)[：:]/u;
  const explainedTerm = /^\s*[①-⑳]\s*指\s*(?:《[^》\n]+》|[^，,。（(\n]{2,35}[（(](?:[12][0-9]{3}|[一二][〇○零一二三四五六七八九]{3}))/u;
  return openings.every((marker, i) => linked.has(marker) && (!i || marker.codePointAt(0) > openings[i - 1].codePointAt(0))) &&
    paragraphs.filter(paragraph => [bibliography, work, quotedLetter, explainedTerm].some(pattern => pattern.test(paragraph))).length >= 2;
}

function circledTextFootnote(text, paragraphStarts) {
  const citation = /典出|源出|(?:此处|此语|原文)[^。\n]{0,12}源于|译者注|编者注/u;
  const entries = [...text.matchAll(/[①-⑳]/gu)];
  for (const [index, entry] of entries.entries()) {
    const [marker] = entry;
    const start = entry.index;
    if (start < text.length * .3) continue;
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const lineLabel = /^[ \t\u3000]*$/u.test(text.slice(lineStart, start));
    const opening = text.slice(start + 1, Math.min(start + 91, entries[index + 1]?.index ?? text.length));
    if (!lineLabel && !citation.test(opening)) continue;
    const end = paragraphStarts.find(at => at > start && bodyHeading.test(text.slice(at).split(/\r?\n/u, 1)[0])) ?? text.length;
    const tail = text.slice(start, end);
    const cited = citation.test(tail);
    const detached = lineLabel && end === text.length &&
      /[，,、；;：:][ \t\u3000]*\r?\n[ \t\u3000]*\r?\n[ \t\u3000]*$/u.test(text.slice(0, start));
    if (!cited && !detached) continue;
    const labels = new Set(entries.slice(index).filter(item => item.index < end).map(item => item[0].normalize('NFKC')));
    const linked = new Set(noteReferences(text, labels, start)
      .map(ref => text.slice(ref.start, ref.end)).filter(mark => circledNumbers.includes(mark)));
    // Match the opening label against the body. The extra citation evidence
    // lets us recognize the block even when OCR joins it to the body line.
    if (linked.has(marker) && (
      (cited && (labels.size === 1 ? citation.test(opening) : linked.size >= 2)) ||
      (detached && detachedCircledNotes(tail, linked))
    )) return { start, end, labels };
  }
}

function textFootnotes(text) {
  const starts = [0, ...Array.from(text.matchAll(/\n[ \t\r]*\n[ \t\r]*(?=\S)/gu), match => match.index + match[0].length)];
  const explicit = [];
  for (const [index, start] of starts.entries()) {
    if (start < (explicit.at(-1)?.end ?? 0)) continue;
    const heading = text.slice(start, starts[index + 1]).split(/\r?\n/u, 1)[0];
    if (!explicitNote.test(heading)) continue;
    const end = (editorialNote.test(heading) ? starts[index + 1] :
      starts.slice(index + 1).find(offset => bodyHeading.test(text.slice(offset).split(/\r?\n/u, 1)[0]))) ?? text.length;
    const labels = new Set(text.slice(start, end).split(/\r?\n/u).map(noteLabel).filter(Boolean));
    explicit.push({ start, end, labels });
  }
  if (explicit.length) return explicit;
  const circled = circledTextFootnote(text, starts);
  if (circled) return [circled];
  const bibliographicStarts = Array.from(text.matchAll(/\s(?=[0-9０-９]{1,3}[.)、]?[ \t]+\p{Lu})/gu), match => match.index + 1);
  for (const start of [...new Set([...starts.slice(1), ...bibliographicStarts])].toSorted((a, b) => a - b)) {
    const mergedLine = !starts.includes(start);
    const tail = text.slice(start);
    if (start < text.length * (mergedLine ? .3 : .42) || (mergedLine && !bibliography.test(tail))) continue;
    const label = noteLabel(tail);
    if (!label || tail.trim().length < 20 || /^[①-⑳]/u.test(tail.trimStart())) continue;
    const labels = new Set([label]);
    if (!noteReferences(text, labels, start).length) continue;
    // Without geometry only take a terminal note block; never consume a later unlabelled body paragraph.
    const rest = tail.split(/\r?\n[ \t]*\r?\n/u).slice(1);
    if (rest.some(block => !noteLabel(block))) continue;
    for (const block of rest) labels.add(noteLabel(block));
    return [{ start, end: text.length, labels }];
  }
  return [];
}

function parentheticalNotes(text) {
  const notes = [];
  for (const marker of text.matchAll(/[（(][ \t]*(?:译者?注|编者?注|原注|作者注)[ \t]*[:：]/gu)) {
    const start = marker.index;
    if (start < (notes.at(-1)?.end ?? 0)) continue;
    let depth = 1;
    for (let offset = start + marker[0].length; offset < Math.min(text.length, start + 800); offset++) {
      const character = text[offset];
      if (character === '\n' && /^[ \t\r]*\n/u.test(text.slice(offset + 1))) break;
      if ('(（'.includes(character)) depth++;
      else if (')）'.includes(character) && --depth === 0) {
        notes.push({ start, end: offset + 1, reason: 'footnote' });
        break;
      }
    }
  }
  return notes;
}

// Return UTF-16 source ranges so selection, search and the printed page keep their original offsets.
export function speechFootnoteRanges(text, spatial) {
  if (typeof text !== 'string' || !text) return [];
  const geometric = geometryFootnotes(text, spatial);
  const notes = geometric.length ? geometric : textFootnotes(text);
  const labels = new Set(notes.flatMap(note => [...note.labels]));
  const refs = noteReferences(text, labels).filter(ref => !notes.some(note => ref.start >= note.start && ref.start < note.end));
  const embedded = parentheticalNotes(text).filter(range => !notes.some(note => note.start <= range.start && range.end <= note.end));
  return [...refs, ...embedded, ...notes.map(({ start, end }) => ({ start, end, reason: 'footnote' }))].toSorted((a, b) => a.start - b.start);
}
