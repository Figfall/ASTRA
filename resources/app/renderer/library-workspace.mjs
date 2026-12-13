// Keep saved organisation independent of transient filters or generated caches.
export const shelfPageSize = 60;
export function cleanShelfFields(book = {}) {
  const values = Array.isArray(book.collections) ? book.collections : [];
  const collections = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const name = value.replace(/[\u0000-\u001f,，、；;]/gu, ' ').trim().replace(/\s+/gu, ' ').slice(0, 28);
    const key = name.normalize('NFKC').toLowerCase();
    if (!name || seen.has(key)) continue;
    collections.push(name);
    seen.add(key);
    if (collections.length >= 12) break;
  }
  return { favorite: book.favorite === true, finished: book.finished === true, collections };
}

export function collectionNames(books) {
  return [...new Set(books.flatMap(book => book.collections || []))].sort((a,b) => a.localeCompare(b, 'zh-Hans-CN', {numeric:true}));
}

export function shelfChoices(books) {
  return [['all', '全部书籍'], ['favorite', '我的收藏'], ['reading', '在读'], ['new', '未读'],
    ['finished','已读完'], ['notes', '有笔记'], ['lost', '需要定位'],
    ...collectionNames(books).map(name => ['collection/' + name, '书单 · ' + name])];
}

export function reconcileShelfFilter(filter, selected) {
  for (const key of ['group', 'format']) {
    const value = selected[key] || 'all';
    if (filter[key] !== value) filter.page = 1;
    filter[key] = value;
  }
  return filter.group !== 'all' || filter.format !== 'all';
}

export function matchesShelf(book, filter, position) {
  const group = filter.group;
  if (filter.format && filter.format !== 'all' && filter.format !== book.format) return false;
  if (group === 'favorite') return !!book.favorite;
  if (group === 'notes') return !!book.annotations?.length;
  if (group === 'lost') return ['missing','changed'].includes(book.sourceState);
  if (group === 'finished') return !!book.finished;
  if (group === 'reading') return !book.finished && position.page > 0;
  if (group === 'new') return !book.finished && !position.page;
  if (group?.startsWith('collection/')) return book.collections?.includes(group.slice(11)) ?? false;
  return true;
}

export function coverCandidates(items, resume) {
  return resume && !items.includes(resume) ? [...items, resume] : items;
}

export function pageOf(books, index) {
  const count = Math.max(1, Math.ceil(books.length / shelfPageSize));
  const page = Math.max(1, Math.min(count, Math.trunc(index) || 1));
  return { page, count, items: books.slice((page - 1) * shelfPageSize, page * shelfPageSize) };
}

export function jumpTarget(text, target, parts) {
  const start = Math.max(0, Math.min(text.length, Math.trunc(target.start) || 0));
  const excerpt = String(target.text || '');
  let at = start;
  if (excerpt && !text.startsWith(excerpt, at)) {
    // A correction may have moved the phrase. Choose the nearest exact copy on the same page.
    const left = text.lastIndexOf(excerpt, at), right = text.indexOf(excerpt, at);
    at = left < 0 ? right : right < 0 || at - left < right - at ? left : right;
  }
  if (!excerpt || at < 0) return null;
  const fold = value => value.normalize('NFKC').replace(/\s+/gu, ' ').toLocaleLowerCase();
  const sentence = parts.findIndex(part => part.end > at);
  if (sentence < 0) return null;
  return { page: target.page, sentence, text, offset: fold(text.slice(0,at)).length,
    query: fold(excerpt), external: true };
}
