import { cleanAnnotations } from './notebook-model.mjs';
import { ocrReadingText } from './ocr-review.mjs';
import { cleanShelfFields } from './library-workspace.mjs';
import { validPage, validSentence } from './reader-position.mjs';
import { documentBaseTitle, documentFormat, documentKind } from './document-formats.mjs';

const TABLE = {
  shelf: 'shelf',
  documents: 'documents',
  preferences: 'preferences',
  reviews: 'pageReviews',
};

function response(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error('The library change was aborted'));
    transaction.onerror = () => reject(transaction.error);
  });
}

// The legacy backup transport can restore a page and its text history, but
// cannot restore OCR geometry. Flatten only reviews with live human edits.
// Keep explicit page corrections in charge, just as savedReviewedText does.
function exportCorrections(book, reviews) {
  const result = { ...book.corrections };
  for (const [key, review] of Object.entries(reviews || {})) {
    const page = Number(key);
    if (!Number.isSafeInteger(page) || page < 1 || page > book.pageCount || String(page) !== key) continue;
    if (!Array.isArray(review?.corrections) || !review.corrections.some(item =>
      item?.source === 'manual' && item.active === true && !item.reverted && !item.deactivated)) continue;
    const snapshot = ocrReadingText(review);
    const current = result[key];
    const history = Array.isArray(current?.history) ? current.history : [];
    if (typeof current?.text === 'string' && current.active !== false) {
      if (current.text !== snapshot && !history.includes(snapshot)) {
        result[key] = { ...current, history: [snapshot, ...history] };
      }
      continue;
    }
    // The inactive whole-page correction remains available for manual restore.
    const previous = [current?.text, ...history].filter(text => typeof text === 'string' && text !== snapshot);
    result[key] = { ...current, text: snapshot, active: true, history: [...new Set(previous)] };
  }
  return result;
}

export async function openLibrary(indexedDB = globalThis.indexedDB) {
  // Use the existing schema when another ASTRA preview has upgraded this profile.
  // A brand-new profile still creates the original stores at version 1.
  const request = indexedDB.open('astra-independent-library');
  request.onupgradeneeded = () => {
    const database = request.result;
    database.createObjectStore(TABLE.shelf, { keyPath: 'id' });
    database.createObjectStore(TABLE.documents);
    database.createObjectStore(TABLE.preferences);
  };
  const database = await response(request);
  database.onversionchange = () => database.close();
  if (database.version > 2 || [TABLE.shelf, TABLE.documents, TABLE.preferences]
    .some(table => !database.objectStoreNames.contains(table))) {
    database.close();
    throw new Error('当前预览版不支持此书架数据库结构。');
  }
  const hasPageReviews = database.objectStoreNames.contains(TABLE.reviews);
  const withReviews = tables => hasPageReviews ? [...tables, TABLE.reviews] : tables;
  async function run(tables, mode, action) {
    const transaction = database.transaction(tables, mode);
    const done = committed(transaction);
    try {
      const value = await action(transaction);
      await done;
      return value;
    } catch (error) {
      try { transaction.abort(); } catch {}
      await done.catch(() => {});
      throw error;
    }
  }
  const store = (table, mode, action) => run([table], mode, transaction => action(transaction.objectStore(table)));
  function reviewRecords(transaction, id) {
    return response(transaction.objectStore(TABLE.reviews).index('bookId').getAll(id));
  }

  function reviewsByPage(pageRecords) {
    return Object.fromEntries(pageRecords.map(({ page, review }) => [String(page), review]));
  }

  function mergedReviews(book, pageRecords) {
    return { ...book.reviewedPages, ...reviewsByPage(pageRecords) };
  }

  function writeReviews(transaction, id, next = {}, previous = {}) {
    const records = transaction.objectStore(TABLE.reviews);
    const writes = [];
    for (const page of new Set([...Object.keys(previous), ...Object.keys(next)])) {
      const pageNumber = Number(page);
      const key = JSON.stringify([id, pageNumber]);
      if (!Object.hasOwn(next, page)) writes.push(response(records.delete(key)));
      else if (next[page] !== previous[page]) {
        writes.push(response(records.put({ id: key, bookId: id, page: pageNumber, review: next[page] })));
      }
    }
    return writes;
  }

  function addBook(transaction, book) {
    const shelf = transaction.objectStore(TABLE.shelf);
    if (!hasPageReviews) return [response(shelf.add(book))];
    const { reviewedPages, ...metadata } = book;
    return [response(shelf.add(metadata)), ...writeReviews(transaction, book.id, reviewedPages ?? {})];
  }

  return {
    list() {
      return store(TABLE.shelf, 'readonly', async records => {
        const books = await response(records.getAll());
        return books.sort(compareBooksByRecency);
      });
    },
    get(id) {
      return store(TABLE.shelf, 'readonly', records => response(records.get(id)));
    },
    async getWithReviews(id) {
      if (!hasPageReviews) return this.get(id);
      return run([TABLE.shelf, TABLE.reviews], 'readonly', async transaction => {
        const [book, pages] = await Promise.all([
          response(transaction.objectStore(TABLE.shelf).get(id)), reviewRecords(transaction, id),
        ]);
        return book && { ...book, reviewedPages: mergedReviews(book, pages) };
      });
    },
    async reviews(id) {
      if (!hasPageReviews) return undefined;
      return (await this.getWithReviews(id))?.reviewedPages;
    },
    read(id) { return store(TABLE.documents, 'readonly', records => response(records.get(id))); },
    setting(key) { return store(TABLE.preferences, 'readonly', records => response(records.get(key))); },
    saveSetting(key, value) { return store(TABLE.preferences, 'readwrite', records => response(records.put(value, key))); },
    add(book, bytes) {
      if (bytes != null && !(bytes instanceof ArrayBuffer)) throw new TypeError('Expected local document bytes');
      return run(withReviews([TABLE.shelf, TABLE.documents]), 'readwrite', async transaction => {
        await Promise.all([
          ...addBook(transaction, book),
          bytes == null ? null : response(transaction.objectStore(TABLE.documents).add(bytes, book.id)),
        ]);
      });
    },
    edit(id, update, { metadataOnly = false } = {}) {
      const transform = typeof update === 'function';
      const loadReviews = hasPageReviews && !metadataOnly && (transform || Object.hasOwn(update ?? {}, 'reviewedPages'));
      const tables = loadReviews ? [TABLE.shelf, TABLE.reviews] : [TABLE.shelf];
      return run(tables, 'readwrite', async transaction => {
        const records = transaction.objectStore(TABLE.shelf);
        const existing = await response(records.get(id));
        if (!existing) return undefined;
        const persisted = loadReviews ? await reviewRecords(transaction, id) : [];
        const previous = loadReviews ? mergedReviews(existing, persisted) : undefined;
        const book = loadReviews ? { ...existing, reviewedPages: previous } : existing;
        let input = book;
        if (metadataOnly && transform) {
          // Legacy inline reviews stay in the shelf record but are not part of a metadata transform.
          const { reviewedPages, ...metadata } = book;
          input = metadata;
        }
        const fields = transform ? update(input) : update;
        const updatesReviews = Object.hasOwn(fields ?? {}, 'reviewedPages');
        if (metadataOnly && (updatesReviews || (transform && Object.hasOwn(input, 'reviewedPages')))) {
          throw new TypeError('仅更新书架信息时不能写入逐页校对。');
        }
        const next = { ...book, ...fields, id };
        if (!hasPageReviews) {
          await response(records.put(next));
          return next;
        }

        const { reviewedPages, ...metadata } = next;
        if (!updatesReviews) {
          // Preserve any old inline data without copying split OCR results into the shelf.
          await response(records.put({ ...existing, ...fields, id }));
          return loadReviews ? next : metadata;
        }
        await Promise.all([response(records.put(metadata)),
          ...writeReviews(transaction, id, reviewedPages ?? {}, reviewsByPage(persisted))]);
        return next;
      });
    },
    remove(id) {
      return run(withReviews([TABLE.shelf, TABLE.documents]), 'readwrite', async transaction => {
        const books = transaction.objectStore(TABLE.shelf);
        const documents = transaction.objectStore(TABLE.documents);
        const [book, bytes, pages] = await Promise.all([
          response(books.get(id)), response(documents.get(id)),
          hasPageReviews ? reviewRecords(transaction, id) : [],
        ]);
        const writes = [response(books.delete(id)), response(documents.delete(id))];
        if (pages.length) {
          const reviews = transaction.objectStore(TABLE.reviews);
          writes.push(...pages.map(({ id: key }) => response(reviews.delete(key))));
        }
        await Promise.all(writes);
        if (!book) return null;
        return { book: hasPageReviews ? { ...book, reviewedPages: mergedReviews(book, pages) } : book, bytes };
      });
    },
    // Notes are historical quotes. A shorter reflow can invalidate the page
    // location, but must never remove a quote from backup or restoration.
    exportMetadata(settings) {
      // Read both stores in the same snapshot. Fetch split OCR evidence one
      // book at a time and never send original scan data through the backup IPC.
      return run(withReviews([TABLE.shelf]), 'readonly', async transaction => {
        const shelf = await response(transaction.objectStore(TABLE.shelf).getAll());
        const books = [];
        for (const book of shelf.sort(compareBooksByRecency)) {
          if (book.protected || book.protectedByPassword || book.encrypted || book.sessionOnly) {
            books.push({ protected: true });
            continue;
          }
          const reviews = hasPageReviews ? mergedReviews(book, await reviewRecords(transaction, book.id)) : book.reviewedPages;
          const { source, title, pageCount, lastPage, playbackPage, sentenceIndex, lastOpenedAt,
            readerAnchor, playableAnchor, bookmarks, manualOutline } = book;
          books.push({ source, title, pageCount, lastPage, playbackPage, sentenceIndex, lastOpenedAt,
            readerAnchor, playableAnchor, bookmarks, corrections: exportCorrections(book, reviews), manualOutline,
            annotations: cleanAnnotations(book.annotations), ...cleanShelfFields(book) });
        }
        return { settings, books };
      });
    },
    installRecovered(books, settings, archiveSha256) {
      return run(withReviews([TABLE.shelf, TABLE.preferences]), 'readwrite', async transaction => {
        const shelf = transaction.objectStore(TABLE.shelf);
        const config = transaction.objectStore(TABLE.preferences);
        if (await response(config.get('recoveryComplete'))) return false;
        if (await response(shelf.count())) throw new Error('恢复数据必须导入独立书架。');
        await Promise.all([...books.flatMap(book => addBook(transaction, book)),
          response(config.put(settings, 'appearance')), response(config.put(archiveSha256 || true, 'recoveryComplete'))]);
        return true;
      });
    },
    importNova(books, settings) {
      return run(withReviews([TABLE.shelf, TABLE.documents, TABLE.preferences]), 'readwrite', async transaction => {
        const shelf = transaction.objectStore(TABLE.shelf);
        const documents = transaction.objectStore(TABLE.documents);
        const config = transaction.objectStore(TABLE.preferences);
        for (const { data, ...book } of books) {
          if (!book.id || await response(shelf.getKey(book.id))) continue;
          await Promise.all(addBook(transaction, book));
          if (data instanceof ArrayBuffer) await response(documents.add(data, book.id));
          else if (ArrayBuffer.isView(data)) {
            await response(documents.add(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), book.id));
          } else throw new Error('旧 Nova 备份中的原书无效。');
        }
        await response(config.put(settings, 'appearance'));
      });
    },
    close() { database.close(); },
  };
}

export function compareBooksByRecency(left, right) {
  const leftTime = Number.isFinite(left?.lastOpenedAt) ? left.lastOpenedAt : 0;
  const rightTime = Number.isFinite(right?.lastOpenedAt) ? right.lastOpenedAt : 0;
  return rightTime - leftTime;
}

export function recoveredAnchor(anchor, pageCount) {
  if (!anchor || typeof anchor !== 'object') return undefined;
  if (!Number.isSafeInteger(anchor.page) || anchor.page < 0 || anchor.page >= pageCount) return undefined;
  if (!Number.isSafeInteger(anchor.char) || anchor.char < 0) return undefined;
  if (typeof anchor.text_digest !== 'string' || !/^[a-f\d]{64}$/iu.test(anchor.text_digest)) return undefined;
  return { page: anchor.page, char: anchor.char, text_digest: anchor.text_digest };
}

export function recoveredOutline(entries, pageCount) {
  const result = [];
  const visited = new WeakSet();
  const pending = (Array.isArray(entries) ? entries : []).toReversed().map(entry => ({ entry, depth: 0, parent: result }));
  let count = 0;
  while (pending.length && count < 20_000) {
    const { entry, depth, parent } = pending.pop();
    if (!entry || typeof entry !== 'object' || visited.has(entry) || depth > 48) continue;
    visited.add(entry);
    const title = typeof entry.title === 'string' ? entry.title.trim().replace(/\s+/gu, ' ').slice(0, 180) : '';
    const page = Number.isFinite(entry.page) && entry.page > 0 ? validPage(entry.page, pageCount) : null;
    const level = Number.isInteger(entry.level) && entry.level >= 1 && entry.level <= 6 ? entry.level : undefined;
    const recovered = { title: title || '未命名章节', page, children: [], ...(level ? { level } : {}) };
    parent.push(recovered);
    count++;
    if (!Array.isArray(entry.children)) continue;
    for (let index = entry.children.length - 1; index >= 0; index--) {
      pending.push({ entry: entry.children[index], depth: depth + 1, parent: recovered.children });
    }
  }
  return result;
}

export function recoveredBook(record, now = Date.now()) {
  const pageCount = Math.max(validPage(record.pageCount), validPage(record.lastPage), validPage(record.playbackPage));
  const bookmarks = (Array.isArray(record.bookmarks) ? record.bookmarks : []).filter(bookmark => bookmark && typeof bookmark === 'object')
    .map(bookmark => {
      const page = validPage(bookmark.page, pageCount);
      return { ...bookmark, page, segment: validSentence(bookmark.segment),
        label: typeof bookmark.label === 'string' ? bookmark.label.slice(0, 50) : `第 ${page} 页`, id: crypto.randomUUID() };
    });
  return {
    ...newBook(record.fileName, { kind: documentKind(record.fileName), format: documentFormat(record.fileName), pageCount, title: record.title }, 0, now),
    source: record.source, sourceState: record.sourceState,
    lastPage: validPage(record.lastPage, pageCount), playbackPage: validPage(record.playbackPage, pageCount),
    sentenceIndex: validSentence(record.sentenceIndex),
    lastOpenedAt: Number.isFinite(record.lastOpenedAt) && record.lastOpenedAt >= 0 ? record.lastOpenedAt : now,
    readerAnchor: recoveredAnchor(record.readerAnchor, pageCount), playableAnchor: recoveredAnchor(record.playableAnchor, pageCount),
    bookmarks, annotations: cleanAnnotations(record.annotations), ...cleanShelfFields(record),
    corrections: record.corrections || {}, manualOutline: recoveredOutline(record.manualOutline, pageCount),
  };
}

export function newBook(name, document, size, now = Date.now()) {
  const title = document.title || documentBaseTitle(name);
  return {
    id: crypto.randomUUID(),
    title, fileName: name, kind: document.kind, format: document.format || documentFormat(name), size,
    cover: '', pageCount: document.pageCount, addedAt: now, lastOpenedAt: now,
    lastPage: 1, playbackPage: 1, sentenceIndex: 0,
    bookmarks: [], annotations: [], corrections: {}, reviewedPages: {}, manualOutline: [], translations: {},
  };
}
