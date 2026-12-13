import { bookDisplayTitle } from './book-title.mjs';

const searchText = new WeakMap();
const wordSpacing = /[\s\-_‐-―–—−]+/gu;

export function normalizeShelfSearch(value) {
  return String(value ?? '').normalize('NFKC').replace(wordSpacing, ' ').trim().toLocaleLowerCase();
}

export function shelfKeyAction(event, term, count = Infinity) {
  if (!count || event.repeat || event.isComposing || event.keyCode === 229 ||
      event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
  if (event.key === 'ArrowDown') return 'focus';
  if (event.key === 'Enter' && normalizeShelfSearch(term)) return count === 1 ? 'open' : 'focus';
}

// -1 returns to the query. Keep movement within the current page of results.
export function shelfDestination(event, index, count, columns) {
  if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.isComposing) return;
  switch (event.key) {
    case 'ArrowLeft': return Math.max(0, index - 1);
    case 'ArrowRight': return Math.min(count - 1, index + 1);
    case 'ArrowUp': return Math.max(-1, index - columns);
    case 'ArrowDown': return Math.floor(index / columns) === Math.floor((count - 1) / columns)
      ? index : Math.min(count - 1, index + columns);
    case 'Home': return 0;
    case 'End': return count - 1;
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Match normalized keywords while keeping the visible title exactly as imported.
export function shelfTitleHits(title, query) {
  if (!query) return [];
  // Lowercase the full string for contextual forms (e.g. Greek final sigma).
  // Keep every separator in place so plain titles need no offset table.
  const normal = title.normalize('NFKC');
  const body = normal.toLocaleLowerCase();
  let bounds;
  if (normal !== title || body.length !== title.length ||
      /[\p{M}\u200D\p{Emoji_Modifier}\p{Regional_Indicator}\u{E0020}-\u{E007F}]/u.test(title)) {
    bounds = [];
    for (const { segment, index } of graphemes.segment(title)) {
      const size = segment.normalize('NFKC').toLocaleLowerCase().length;
      const range = [index, index + segment.length];
      for (let i = 0; i < size; i++) bounds.push(range);
    }
  }
  const spans = [];
  for (const word of new Set(normalizeShelfSearch(query).split(' '))) {
    if (!word) continue;
    let start = body.indexOf(word);
    while (start !== -1) {
      const end = start + word.length;
      spans.push(bounds ? [bounds[start][0], bounds[end - 1][1]] : [start, end]);
      start = body.indexOf(word, start + word.length);
    }
  }
  const merged = [];
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && span[0] < last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }
  return merged;
}

function bookText(book) {
  const previous = searchText.get(book);
  const { title, fileName } = book;
  const collections = Array.isArray(book.collections) ? book.collections.join('\n') : '';
  if (previous && previous.title === title && previous.fileName === fileName &&
      previous.collections === collections) return previous.value;
  const value = normalizeShelfSearch([title, fileName, bookDisplayTitle(book), collections].join('\n'));
  searchText.set(book, { title, fileName, collections, value });
  return value;
}

export function filterShelfBooks(books, searchTerm) {
  const query = normalizeShelfSearch(searchTerm);
  if (!query) return [...books];
  const words = [...new Set(query.split(' '))];
  return books.filter(book => {
    const text = bookText(book);
    return words.every(word => text.includes(word));
  });
}
