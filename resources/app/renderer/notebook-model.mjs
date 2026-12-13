import { bookDisplayTitle } from './book-title.mjs';

export const noteColors = Object.freeze({ sun: '金黄', mint: '薄荷绿', sky: '天蓝', rose: '蔷薇粉' });
export const quoteLimit = 32_768;
export const thoughtLimit = 12_000;
const contextLength = 32;
const printable = value => typeof value === 'string' ? value.replace(/\0/gu, '') : '';
const unsigned = value => Number.isSafeInteger(value) && value >= 0;
const stamp = value => unsigned(value) && value <= 8.64e15 ? value : 0;

export function partsOf(entry) {
  return [entry, ...(entry.continuation || [])];
}

export function quotation(entry) {
  return partsOf(entry).map(part => part.text).join('\n');
}

export function pageLabel(entry) {
  const last = entry.continuation?.at(-1)?.page;
  return '第 ' + entry.page + (last ? '–' + last : '') + ' 页';
}

// A passage stores the original quote, nearby text, and UTF-16 offsets for DOM ranges.
// Retain the quote even when an OCR correction changes the source page later.
export function passage(page, text, start, end) {
  const raw = text.slice(start, end);
  const quote = raw.trim();
  if (!quote) return;
  start += raw.length - raw.trimStart().length;
  end = start + quote.length;
  return { page, start, end, text: quote, before: text.slice(Math.max(0, start - contextLength), start),
    after: text.slice(end, end + contextLength) };
}

function cleanPart(part, pageCount) {
  if (!part || !unsigned(part.page) || part.page < 1 || part.page > pageCount || !unsigned(part.start)
      || typeof part.text !== 'string' || part.text.length > quoteLimit) return;
  const text = printable(part.text);
  const end = part.start + text.length;
  if (!text.trim() || !unsigned(end)) return;
  return { page: part.page, start: part.start, end, text, before: printable(part.before).slice(-contextLength),
    after: printable(part.after).slice(0, contextLength) };
}

// Read only the documented fields when importing backups. Never trust arbitrary
// attribute names, invalid timestamps, or duplicate ids supplied by a file.
export function cleanAnnotations(value, pageCount = Infinity) {
  if (!Array.isArray(value)) return [];
  const clean = [], seen = new Set();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const first = cleanPart(raw, pageCount);
    if (!first) continue;
    const continuation = [];
    let size = first.text.length;
    let invalid = false;
    if (Array.isArray(raw.continuation)) {
      for (const item of raw.continuation) {
        const part = cleanPart(item, pageCount);
        if (!part || part.page <= (continuation.at(-1) || first).page || (size += part.text.length) > quoteLimit) {
          invalid = true;
          break;
        }
        continuation.push(part);
      }
    }
    if (invalid) continue;
    const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(raw.id) ? raw.id : crypto.randomUUID();
    if (seen.has(id)) continue;
    seen.add(id);
    const createdAt = stamp(raw.createdAt);
    clean.push({ id, ...first, continuation, color: typeof raw.color === 'string' && Object.hasOwn(noteColors, raw.color) ? raw.color : 'sun',
      note: printable(raw.note).slice(0, thoughtLimit), createdAt, updatedAt: stamp(raw.updatedAt) || createdAt });
  }
  return clean;
}

function contextScore(text, part, start, end) {
  let left = 0, right = 0;
  const { before = '', after = '' } = part;
  while (left < before.length && start > left && before.at(-left - 1) === text[start - left - 1]) left++;
  while (right < after.length && after[right] === text[end + right]) right++;
  return left + right;
}

const compact = text => text.normalize('NFKC').replace(/\s/gu, '');

function uniqueMatch(index, needle, part) {
  const source = index.joined;
  const context = { before: compact(part.before ?? ''), after: compact(part.after ?? '') };
  let best, bestScore = -1, ambiguous = false;
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + 1)) {
    const score = contextScore(source, context, at, at + needle.length);
    if (score > bestScore) {
      const [start, end] = index.remap(at, at + needle.length);
      best = { start, end };
      bestScore = score;
      ambiguous = false;
    } else if (score === bestScore) ambiguous = true;
  }
  return ambiguous ? undefined : best;
}

// PDF text runs and reflowed paragraphs can differ in line wrapping and glyph width.
// Keep a reverse offset map so a full-width symbol or a surrogate pair stays intact.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function compactIndex(text, normalize = compact) {
  const offsets = [], ends = [];
  let joined = '';
  for (const { segment: character, index } of graphemes.segment(text)) {
    const token = normalize(character);
    joined += token;
    for (let i = 0; i < token.length; ++i) {
      offsets.push(index);
      ends.push(index + character.length);
    }
  }
  const remap = (start, end) => [offsets[start], ends[end - 1]];
  return { text, joined, remap };
}

export function resolvePassage(text, part, cache = {}) {
  if (!part?.text || !text) return;
  if (text.startsWith(part.text, part.start)) {
    const end = part.start + part.text.length;
    if (contextScore(text, part, part.start, end) === (part.before?.length || 0) + (part.after?.length || 0)) {
      return { start: part.start, end };
    }
  }
  // An unrelated copy can still be exact when the selected copy has wrapped.
  // Rank both on the same normalized text and context before mapping back to DOM offsets.
  const needle = compact(part.text);
  if (!needle) return;
  if (cache.index?.text !== text) cache.index = compactIndex(text);
  return uniqueMatch(cache.index, needle, part);
}

function sameQuote(left, right) {
  const a = partsOf(left), b = partsOf(right);
  return a.length === b.length && a.every(({ page, start, text }, i) =>
    page === b[i].page && start === b[i].start && text === b[i].text);
}

export function saveAnnotation(book, entry, now = Date.now()) {
  if (!book || book.protected) throw new Error('这本书不能保存笔记。');
  const entries = cleanAnnotations(book.annotations);
  const previous = entries.find(row => entry.id ? row.id === entry.id : sameQuote(row, entry));
  if (entry.id && !previous) throw new Error('这条笔记已移除。请重新打开笔记本。');
  const [updated] = cleanAnnotations([{ ...entry, id: previous?.id, note: entry.note ?? previous?.note ?? '',
    createdAt: previous?.createdAt || now, updatedAt: now }]);
  if (!updated) throw new Error('选区过长或无效。请重新选择正文。');
  if (previous) entries[entries.indexOf(previous)] = updated;
  else entries.push(updated);
  return entries;
}

const fold = value => value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, '');

// Preview only. Copy, jump and export always use the original row.
export function noteFocus(text, query, folded = false) {
  if (!text || !query.trim()) return [text];
  const key = fold(text);
  let first = Infinity, size = 0;
  for (const word of query.trim().split(/\s+/u).map(fold)) {
    const at = key.indexOf(word);
    if (word && at >= 0 && (at < first || (at === first && word.length > size))) {
      first = at;
      size = word.length;
    }
  }
  if (!size) return [text];
  const segments = graphemes.segment(text);
  const [start, end] = text.length === key.length && text.normalize('NFKC') === text && !/\s/u.test(text)
    ? [segments.containing(first).index, segments.containing(first + size - 1).index +
       segments.containing(first + size - 1).segment.length]
    : compactIndex(text, fold).remap(first, first + size);
  if (end == null) return [text];
  let prior = text.slice(0, start);
  if (folded && (start > 48 || /(?:\n[^\n]*){3}/u.test(prior))) {
    const offset = segments.containing(Math.max(0, start - 22)).index;
    prior = (offset ? '…' : '') + text.slice(offset, start).replace(/\s+/gu, ' ');
  }
  return [prior, text.slice(start, end), text.slice(end)];
}

export function notebookRows(books) {
  const rows = [];
  for (const book of books) {
    if (!book?.annotations?.length || book.protected) continue;
    const title = bookDisplayTitle(book);
    const titleKey = fold(title);
    for (const entry of cleanAnnotations(book.annotations)) {
      const quote = quotation(entry);
      rows.push({ bookId: book.id, title, entry, quote, search: [titleKey, fold(quote), fold(entry.note)].join('\n') });
    }
  }
  return rows;
}

export function filterNotes(rows, { bookId, color, query = '', order = 'recent', thoughts } = {}) {
  const words = query.trim().split(/\s+/u).map(fold).filter(Boolean);
  return rows.filter(row => (!bookId || row.bookId === bookId) && (!color || row.entry.color === color)
    && (!thoughts || row.entry.note.trim()) && words.every(word => row.search.includes(word)))
    .sort((a, b) => order === 'page'
      ? (a.title === b.title ? 0 : a.title.localeCompare(b.title, 'zh-CN')) || a.entry.page - b.entry.page || a.entry.start - b.entry.start
      : b.entry.updatedAt - a.entry.updatedAt || b.entry.createdAt - a.entry.createdAt);
}

export function formattedDate(number) {
  if (!stamp(number)) return '';
  const date = new Date(number);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

export function copyNote({ title, quote, entry }) {
  return [quote, entry.note && '想法\n' + entry.note, '《' + title + '》 · ' + pageLabel(entry)].filter(Boolean).join('\n\n');
}

function literal(text) {
  return text.replace(/\r\n?/gu, '\n').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/[\\\x60*_[\]~|#]/gu, '\\$&')
    // Escape the punctuation, never the first digit. Neutralize standalone
    // rulers and setext underlines before the importer sees them as blocks.
    .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/gmu, '$1\\$2')
    .replace(/^([ \t]*)([-+])(?=[ \t]|$|-+[ \t]*$)/gmu, '$1\\$2')
    .replace(/^([ \t]*)=(?==*[ \t]*$)/gmu, '$1&#61;');
}

export function notebookMarkdown(rows) {
  const sections = ['# ASTRA 阅读笔记', '共 ' + rows.length + ' 条'];
  for (const { title, quote, entry } of rows) {
    sections.push('## ' + literal(title.replace(/\s+/gu, ' ')) + ' · ' + pageLabel(entry));
    sections.push([noteColors[entry.color], formattedDate(entry.updatedAt)].filter(Boolean).join(' · '));
    sections.push(literal(quote).split('\n').map(line => '> ' + line).join('  \n'));
    if (entry.note) sections.push('**想法**\n\n' + literal(entry.note).replace(/\n/gu, '  \n'));
  }
  return sections.join('\n\n') + '\n';
}
