// Only the speech plan consumes these ranges. Offsets refer to the untouched
// UTF-16 source so saved annotations, selections and resume positions stay valid.
const endOfRun = /[\p{Script=Han}，,、·]$/u;
const nextRun = /^\p{Script=Han}/u;
const label = /^(?:第[一二三四五六七八九十百零〇\d]+[节章卷部篇回]|[一二三四五六七八九十]+[、.．)]|[一二三四五六七八九十]+$|[•●■*#\d]|[（(][一二三四五六七八九十\d]+[)）])/u;

function continues(left, right) {
  return endOfRun.test(left) && nextRun.test(right) && !label.test(left) && !label.test(right);
}

let words;
function splitWord(line, next) {
  if (!/[。！？；，,]/u.test(next) || !/\p{Script=Han}$/u.test(line)) return false;
  const left = line.slice(-12);
  words ??= new Intl.Segmenter('zh-CN', { granularity: 'word' });
  const token = words.segment(left + next.slice(0, 12)).containing(left.length);
  return token?.isWordLike && token.index < left.length;
}

function plainWraps(text, gaps) {
  // A blank line or an indented continuation is a deliberate paragraph.
  let from = 0;
  for (const match of text.matchAll(/\r?\n/gu)) {
    const raw = text.slice(from, match.index).trimEnd();
    const start = from + raw.length;
    const end = match.index + match[0].length;
    const line = raw.trimStart();
    from = end;
    const next = text.slice(end, end + 32).split(/\r?\n/u, 1)[0];
    if (!continues(line, next)) continue;
    const count = line.match(/\p{Script=Han}/gu)?.length ?? 0;
    if (count >= 14 || (count >= 9 && /[，,。：：“]/u.test(line)) ||
        (count >= 5 && splitWord(line, next))) gaps.push({ start, end });
  }
}

function rowBox(line) {
  const box = line?.bounds;
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return;
  const [left, bottom, right, top] = box;
  if (top > bottom && right > left) return { left, right, top, height: top - bottom };
}

function physicalWrap(before, after, boxes, aroundInitial) {
  if (!continues(before.text, after.text)) return false;
  const line = before.lines.at(-1);
  const a = rowBox(line);
  const b = rowBox(after.lines[0]);
  if (!a || !b || line.text.length < 9 || !/\p{Script=Han}/u.test(line.text)) return false;
  const size = a.height;
  const pitch = (a.top - b.top) / size;
  const inset = (b.left - a.left) / size;
  return b.height >= size * .78 && b.height <= size * 1.28 && pitch >= .78 && pitch <= 1.92 &&
    inset <= .45 && inset >= (aroundInitial ? -7 : -2.6) &&
    b.right >= a.left + size && a.right - a.left >= size * 8 &&
    // A separate column cannot establish the right margin of this run.
    !boxes.some(box => box.left < a.right && box.right - a.right > size * (aroundInitial ? 2.6 : 1.25));
}

function leadingInitial(first, initial, next) {
  // Some PDFs sort a two-line drop cap by baseline and put it AFTER
  // the first line. Only move it if it is next to both lines, not above.
  if (initial.type !== 'heading' || !/^\p{Script=Han}$/u.test(initial.text) ||
      first.start !== 0 || first.lines.length !== 1 || first.end < 9) return false;
  const a = rowBox(first.lines[0]);
  const cap = rowBox(initial);
  const b = rowBox(next.lines[0]);
  return a && cap && b && cap.height >= a.height * 1.55 && cap.height <= a.height * 3.4 &&
    Math.abs(cap.top - a.top) <= a.height * .6 && cap.top - cap.height <= b.top - b.height * .25 &&
    cap.right <= Math.min(a.left, b.left) && b.left - cap.right <= a.height * 2 &&
    a.left - cap.right <= a.height * 3.5 && a.top > b.top && a.top - b.top <= a.height * 1.9;
}

export function narrationWraps({ text = '', blocks, readingPass }, exclusions) {
  const gaps = [];
  if (!text.includes('\n')) return { gaps };
  if (!blocks?.length || readingPass && blocks.some(b => text.slice(b.start, b.end) !== b.text)) {
    plainWraps(text, gaps);
    return { gaps };
  }
  const paragraph = b => b?.type === 'paragraph' && b.direction === 'ltr' && b.lines?.length &&
    text.slice(b.start, b.end) === b.text;
  const boxes = blocks.filter(paragraph).map(rowBox).filter(Boolean);
  let prefix = '';
  const [first, initial, next] = blocks;
  if (paragraph(first) && paragraph(next) && leadingInitial(first, initial, next) &&
      text.slice(first.end, next.start).trim() === initial.text &&
      !exclusions.some(range => range.start < next.start && range.end > 0)) {
    prefix = initial.text;
    gaps.push({ start: first.end, end: next.start });
  }
  for (let i = 1; i < blocks.length; i++) {
    const before = blocks[i - 1], after = blocks[i];
    if (!paragraph(before) || !paragraph(after) || after.start <= before.end ||
        !/^\s*\n\s*$/u.test(text.slice(before.end, after.start))) continue;
    if (physicalWrap(before, after, boxes, prefix && i === 3)) gaps.push({ start: before.end, end: after.start });
  }
  return { gaps, prefix };
}
