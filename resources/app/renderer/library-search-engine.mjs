// All source coordinates are UTF-16 offsets into a single, unmodified reader page.
// Only the comparison string folds width, case and OCR line breaks inside Chinese words.
const hanEnd = /\p{Script=Han}$/u;
const hanStart = /^\p{Script=Han}/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const maxBlockChars = 32_768;
const maxBlockPages = 48;
export const maxPagesPerBook = 80;
export const maxResults = 3000;

export function foldLibraryText(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
    .replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');
}

export function parseLibraryQuery(value) {
  const parts = String(value ?? '').normalize('NFKC').matchAll(/"([^"]*)"|“([^”]*)”|「([^」]*)」|([^\s"“”「」]+)/gu);
  const terms = new Set();
  for (const [, quoted, chinese, corner, word] of parts) {
    const term = foldLibraryText(quoted ?? chinese ?? corner ?? word).trim();
    if (term) terms.add(term);
  }
  return [...terms];
}

// Offer a retry without changing an exact search until explicitly requested.
export function relaxLibraryPhrase(value) {
  const loose = value.replace(/"([^"]*)"|“([^”]*)”|「([^」]*)」/gu,
    (_, plain, pair, corner) => ' ' + (plain ?? pair ?? corner) + ' ').trim().replace(/\s+/gu, ' ');
  if (loose.length <= 256 && parseLibraryQuery(loose).length > parseLibraryQuery(value).length) return loose;
}

// Recover source coordinates only for positive matches. The common case has no
// length changes. Otherwise undo whitespace folding, then grapheme expansion.
function sourceSpans(text, matches) {
  const canonical = text.normalize('NFKC');
  const normalized = canonical.toLowerCase();
  let ranges = matches.map(({ start, end }) => [start, end]);
  if (/\s\s|(?<=\p{Script=Han})\s(?=\p{Script=Han})/u.test(normalized)) {
    const removed = [];
    let shift = 0;
    for (const space of normalized.matchAll(/\s+/gu)) {
      const from = space.index, to = from + space[0].length;
      const betweenHan = hanEnd.test(normalized.slice(Math.max(from - 2, 0), from)) &&
        hanStart.test(normalized.slice(to, to + 2));
      const keep = betweenHan ? 0 : 1;
      const length = to - from - keep;
      if (length) {
        removed.push({ at: from - shift + keep, length, keep });
        shift += length;
      }
    }
    if (removed.length) {
      // A skipped line break belongs to neither adjacent match. A collapsed
      // space belongs to the match that contains that space.
      // Both callers pass ordered, disjoint intervals. Once a boundary is
      // crossed all following offsets include it, even for adjacent hits.
      let next = 0, skipped = 0;
      const original = (i, end) => {
        while (next < removed.length) {
          const part = removed[next];
          if (part.at > i || (end && !part.keep && part.at === i)) break;
          skipped += part.length;
          next++;
        }
        return i + skipped;
      };
      ranges = ranges.map(([start, end]) => [original(start, false), original(end, true)]);
    }
  }
  // Default Unicode lowercasing can expand a character but cannot shorten
  // the UTF-16 string. Unchanged NFKC plus equal length keeps all offsets.
  if (canonical === text && normalized.length === text.length) return ranges;
  // Expansions and contractions can cancel out. Compare content, not only
  // total lengths, before accepting the fast path for mixed-width pages.
  if (normalized.length === text.length && ranges.every(([start, end]) =>
    text.slice(start, end).normalize('NFKC').toLowerCase() === normalized.slice(start, end) &&
    text.slice(0, start).normalize('NFKC').toLowerCase() === normalized.slice(0, start))) return ranges;
  const mapped = ranges.map(() => []);
  let cursor = 0, first = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    cursor += segment.normalize('NFKC').toLowerCase().length;
    while (first < ranges.length && cursor > ranges[first][0]) {
      mapped[first][0] ??= index;
      if (cursor < ranges[first][1]) break;
      mapped[first++][1] = index + segment.length;
    }
    if (first === ranges.length) break;
  }
  return mapped;
}

function context(text, ranges, terms) {
  const pieces = [];
  // The first match determines the jump, while every repeated match in the
  // small preview window should carry the same visual emphasis.
  const add = (value, match = false) => {
    if (!value) return;
    const fragment = value.replace(/\s+/gu, ' ');
    if (match || fragment === '…') { pieces.push({ value: fragment, match }); return; }
    const body = foldLibraryText(fragment);
    const nearby = [];
    for (let index = 0; index < body.length;) {
      let first = Infinity, size = 0;
      for (const term of terms) {
        const at = body.indexOf(term, index);
        if (at >= 0 && (at < first || (at === first && term.length > size))) {
          first = at;
          size = term.length;
        }
      }
      if (!size) break;
      index = first + size;
      nearby.push({ start: first, end: index });
    }
    let offset = 0;
    if (nearby.length) {
      for (const [start, end] of sourceSpans(fragment, nearby)) {
        if (start < offset || start == null) continue;
        if (start > offset) pieces.push({ value: fragment.slice(offset, start), match: false });
        pieces.push({ value: fragment.slice(start, end), match: true });
        offset = end;
      }
    }
    if (offset < fragment.length) pieces.push({ value: fragment.slice(offset), match: false });
  };
  const splitPair = i => text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    if (start - cursor > (cursor ? 52 : 32)) {
      let before = start - 26;
      if (splitPair(before)) before--;
      let after = cursor + 26;
      if (splitPair(after)) after++;
      if (cursor) add(text.slice(cursor, after));
      add('…');
      cursor = before;
    }
    add(text.slice(cursor, start));
    add(text.slice(start, end), true);
    cursor = end;
  }
  let tail = Math.min(text.length, cursor + (ranges.length > 1 ? 38 : 70));
  if (splitPair(tail)) tail++;
  add(text.slice(cursor, tail) + (tail < text.length ? '…' : ''));
  return pieces;
}

export function matchLibraryPage(page, text, terms, body = foldLibraryText(text)) {
  if (!terms.length) return;
  const matches = [];
  for (const term of terms) {
    const start = body.indexOf(term);
    if (start < 0) return;
    matches.push({ start, end: start + term.length });
  }
  // Highlight the first occurrence of each keyword, even when far apart.
  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const item of matches) {
    if (merged.length && merged.at(-1).end > item.start) merged.at(-1).end = Math.max(merged.at(-1).end, item.end);
    else merged.push(item);
  }
  const spans = sourceSpans(text, merged);
  const [start, end] = spans[0];
  return { page, start, end, text: text.slice(start, end), pieces: context(text, spans, terms) };
}

// A block stores a small Bloom filter over UTF-16 unigrams and adjacent pairs.
// False positives only cost a read. Every displayed result is verified against
// the original text, and single-character and non-BMP searches stay supported.
function hash(value) {
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return value ^ (value >>> 16);
}

export function libraryFilter(bodies) {
  const size = bodies.reduce((n, body) => n + body.length, 0);
  if (!size) return new Uint8Array();
  const bits = new Uint8Array(2 ** Math.min(15, Math.max(7, Math.ceil(Math.log2(size / 2)))));
  const mask = bits.length * 8 - 1;
  function set(key) {
    const value = hash(key), a = value & mask, b = ((value >>> 16) ^ (value << 16)) & mask;
    bits[a >>> 3] |= 1 << (a & 7);
    bits[b >>> 3] |= 1 << (b & 7);
  }
  for (const text of bodies) {
    let prior = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i);
      set(char);
      if (i) set((prior << 16) | char);
      prior = char;
    }
  }
  return bits;
}

export function filterMayMatch(bits, terms) {
  if (!bits.length) return false;
  const mask = bits.length * 8 - 1;
  function test(key) {
    const value = hash(key), a = value & mask, b = ((value >>> 16) ^ (value << 16)) & mask;
    return (bits[a >>> 3] & (1 << (a & 7))) && (bits[b >>> 3] & (1 << (b & 7)));
  }
  return terms.every(term => {
    if (!test(term.charCodeAt(0))) return false;
    for (let i = 1; i < term.length; i++) {
      if (!test(term.charCodeAt(i - 1) << 16 | term.charCodeAt(i))) return false;
    }
    return true;
  });
}

function newEntry(id, revision, pages) {
  return { id, revision, pages, visited: 0, readable: 0, failed: 0, blocks: 0 };
}

// The caller owns cancellation. Only complete blocks are committed, so closing
// the panel does not discard earlier work or mark unread pages as searchable.
export async function searchLibrary({
  books, terms, store, getRevision, openSource, rebuild = false, signal,
  report = () => {}, isCurrent = () => true,
}) {
  const result = { done: 0, matched: 0, shown: 0, books: 0, cached: 0, readable: 0, failed: 0, empty: 0, unavailable: 0, writeErrors: 0 };
  let yielded = performance.now();
  async function yieldIfBusy() {
    signal.throwIfAborted();
    if (performance.now() - yielded < 12) return;
    await new Promise(resolve => setTimeout(resolve, 0));
    yielded = performance.now();
    signal.throwIfAborted();
  }
  for (const book of books) {
    signal.throwIfAborted();
    let source, matched = 0, entry;
    let cache = store;
    const canCache = () => cache && isCurrent(book.id);
    const reportError = (error) => {
      result.writeErrors++;
      cache = null;
      report({ type: 'storage', book, error, result });
    };
    const progress = (page, pages, phase) => report({ type: 'progress', book, result, page, pages, phase });
    function publish(hit) {
      result.shown++;
      report({ type: 'hit', book, hit, result });
    }
    function visit(page, text, body = foldLibraryText(text), pending) {
      if (!terms.length || !terms.every(term => body.includes(term))) return;
      matched++;
      if (!pending) {
        if (matched === 1) result.books++;
        result.matched++;
      }
      if (matched > maxPagesPerBook || result.shown + (pending?.length || 0) >= maxResults) return;
      const hit = matchLibraryPage(page, text, terms, body);
      if (hit) pending ? pending.push(hit) : publish(hit);
    }
    async function searchCached() {
      // Commit at most one page of previews per book only after all candidate blocks succeed.
      const pending = [];
      const gates = await cache.filters(book.id);
      if (gates.length !== entry.blocks || gates.some((g, i) => g.block !== i + 1 || !(g.bits instanceof Uint8Array))) throw new Error('索引分块不完整，请重建索引。');
      for (const { block, bits } of gates) {
        signal.throwIfAborted();
        if (!filterMayMatch(bits, terms)) continue;
        const rows = await cache.read(book.id, block);
        signal.throwIfAborted();
        if (!rows) throw new Error('索引已更新，请重新搜索。');
        for (const [page, text] of rows) visit(page, text, undefined, pending);
        await yieldIfBusy();
      }
      return pending;
    }
    async function discardEntry() {
      if (canCache()) {
        try { await cache.remove(book.id); } catch (error) { reportError(error); }
      }
      entry = undefined;
    }
    try {
      progress(0, book.pageCount, 'check');
      if (book.protected) {
        if (cache) await cache.remove(book.id);
        throw new Error('受保护的书籍不建立索引。');
      }
      if (canCache() && !rebuild) {
        try { entry = await cache.get(book.id); } catch (error) { reportError(error); }
        signal.throwIfAborted();
      }
      // Older versions committed transient read errors as permanent empty pages.
      if (entry?.failed) await discardEntry();
      if (entry && getRevision) {
        const revision = await getRevision(book, signal);
        signal.throwIfAborted();
        if (!revision || revision !== entry.revision) {
          await discardEntry();
        }
      }
      signal.throwIfAborted();
      async function openBook() {
        progress(entry?.visited || 0, entry?.pages || book.pageCount, 'open');
        source = await openSource(book, signal);
        signal.throwIfAborted();
        if (!Number.isSafeInteger(source.pageCount) || source.pageCount < 1) throw new Error('无法读取本书页数。');
        if (!source.revision || source.revision !== entry?.revision || source.pageCount !== entry?.pages) {
          if (canCache() && (rebuild || entry)) {
            try { await cache.remove(book.id); } catch (error) { reportError(error); }
          }
          entry = newEntry(book.id, source.revision, source.pageCount);
        }
      }
      if (!entry || !getRevision || entry.visited < entry.pages) await openBook();
      signal.throwIfAborted();
      if (entry.visited && terms.length) {
        progress(entry.visited, entry.pages, 'search');
        let pending;
        try { pending = await searchCached(); }
        catch (error) {
          signal.throwIfAborted();
          if (!isCurrent(book.id)) throw error;
          matched = 0;
          await discardEntry();
          signal.throwIfAborted();
          if (source) entry = newEntry(book.id, source.revision, source.pageCount);
          else await openBook();
        }
        if (pending && matched) {
          result.books++;
          result.matched += matched;
          for (const hit of pending) publish(hit);
        }
      }
      if (entry.visited === entry.pages) result.cached++;
      else {
        let rows = [], bodies = [], chars = 0, staged = 0;
        for (let page = entry.visited + 1; page <= entry.pages; page++) {
          signal.throwIfAborted();
          let text;
          try { text = await source.readPage(page); }
          catch { signal.throwIfAborted(); entry.failed++; }
          signal.throwIfAborted();
          if (typeof text === 'string' && text.trim()) {
            entry.readable++;
            const normalized = foldLibraryText(text);
            visit(page, text, normalized);
            rows.push([page, text]);
            bodies.push(normalized);
            chars += normalized.length;
          }
          staged++;
          if (chars >= maxBlockChars || staged >= maxBlockPages || page === entry.pages) {
            entry.blocks++;
            entry.visited = page;
            // Search the remaining pages, but don't advance the saved cursor past a hole.
            if (!entry.failed && canCache() && entry.revision) {
              try { await cache.put(entry, libraryFilter(bodies), rows); }
              catch (error) { reportError(error); }
            }
            rows = [];
            bodies = [];
            chars = staged = 0;
          }
          progress(page, entry.pages, 'index');
          await yieldIfBusy();
        }
      }
      result.readable += entry.readable;
      result.failed += entry.failed;
      result.empty += entry.pages - entry.readable - entry.failed;
      report({ type: 'complete', book, result, entry, matched });
    } catch (error) {
      signal.throwIfAborted();
      result.unavailable++;
      report({ type: 'error', book, result, error });
    } finally {
      try { await source?.close?.(); } catch {}
    }
    result.done++;
    await yieldIfBusy();
  }
  return result;
}
