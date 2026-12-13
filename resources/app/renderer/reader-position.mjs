export function sameMenuSelection(snapshot, selection) {
  const range = selection?.range;
  return !!range && snapshot.startContainer === range.startContainer && snapshot.endContainer === range.endContainer &&
    snapshot.startOffset === range.startOffset && snapshot.endOffset === range.endOffset;
}

export function validPage(value, pageCount = Number.MAX_SAFE_INTEGER, fallback = 1) {
  const maximum = Number.isSafeInteger(pageCount) && pageCount > 0 ? pageCount : Number.MAX_SAFE_INTEGER;
  const page = Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(maximum, Math.max(1, page));
}

export function validSentence(value, fallback = 0) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

export function codePointOffset(text, count, start = 0) {
  let offset = start;
  while (count > 0 && offset < text.length) {
    offset += text.codePointAt(offset) > 0xffff ? 2 : 1;
    count--;
  }
  return offset;
}

const automaticChapterTitle = /^(?:第[一二三四五六七八九十百千〇零\d]{1,8}[章卷篇节部]|前言|序言|后记|chapter\s+\w+)/iu;

export function indexedChapterEntries(text, page, includeLocation) {
  const entries = [];
  for (const line of text.matchAll(/[^\n]+/gu)) {
    const title = line[0].trim();
    if (title.length > 90 || !automaticChapterTitle.test(title)) continue;
    const offset = line.index + line[0].indexOf(title);
    entries.push({ title, page, children: [], ...(includeLocation ? { location: { offset, text: title } } : {}) });
  }
  return entries;
}

export function chapterTextAnchor(text, location, spoken, page) {
  const { offset, text: snippet } = location ?? {};
  if (!Number.isSafeInteger(offset) || offset < 0 || typeof snippet !== 'string' ||
      !snippet || !text.startsWith(snippet, offset)) return null;
  const sentence = spoken.findIndex(part => part.start <= offset && part.end > offset);
  return sentence < 0 ? null : { page, sentence, offset: offset - spoken[sentence].start, y: 0 };
}

// A wrapped sentence may be several screens long. Source offsets identify
// the selected line across resize and font changes. Legacy marks start at 0.
function lineOffset(mark) {
  const offset = mark?.line?.offset;
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

export function bookmarkIndexAt(bookmarks, position) {
  if (!position) return -1;
  const offset = lineOffset(position);
  let index = -1, distance = Infinity;
  for (const [i, mark] of bookmarks.entries()) {
    if (mark?.page !== position.page || mark.segment !== position.sentence) continue;
    const delta = Math.abs(lineOffset(mark) - offset);
    if (delta === 0) return i;
    if (delta < distance) { index = i; distance = delta; }
  }
  return index;
}

export function appendUniqueBookmark(bookmarks, bookmark) {
  const existing = Array.isArray(bookmarks) ? bookmarks : [];
  const offset = lineOffset(bookmark);
  if (existing.some(item => item?.page === bookmark.page && item?.segment === bookmark.segment && lineOffset(item) === offset)) return existing;
  return [...existing, bookmark];
}

export function createBookmarkWriter(write) {
  let pending = Promise.resolve();
  return bookmark => {
    const operation = pending.then(() => write(bookmark));
    pending = operation.catch(() => {});
    return operation;
  };
}
