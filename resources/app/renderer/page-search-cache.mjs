const storeName = 'pages';
const maxText = 200_000;
const maxExcluded = 64;
const ocrEngines = new Set(['windows', 'rapid', 'rapid-primary', 'rapid-legacy', 'paddle-vl']);
const speechReasons = new Set(['folio', 'margin-note', 'footnote', 'note-reference', 'running-header', 'toc-destination']);

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function searchData(layout) {
  if (typeof layout?.text !== 'string' || layout.text.length > maxText) return null;
  const excluded = [];
  let remaining = maxText - layout.text.length;
  for (const part of Array.isArray(layout.excluded) ? layout.excluded.slice(0, maxExcluded) : []) {
    if (typeof part?.text !== 'string' || part.text.length > remaining) continue;
    const bounds = part.bounds;
    const box = Array.isArray(bounds) ? bounds : [bounds?.left, bounds?.bottom, bounds?.right, bounds?.top];
    excluded.push({ text: part.text, bounds: box.length === 4 && box.every(Number.isFinite) ? box : undefined });
    remaining -= part.text.length;
  }
  const data = { text: layout.text, excluded };
  if (typeof layout.needsImageOcr === 'boolean') data.needsImageOcr = layout.needsImageOcr;
  if (Number.isSafeInteger(layout.ocrLayoutVersion) && layout.ocrLayoutVersion > 0) data.ocrLayoutVersion = layout.ocrLayoutVersion;
  if (ocrEngines.has(layout.ocrEngine)) data.ocrEngine = layout.ocrEngine;
  if (typeof layout.ocrSupplemental === 'boolean') data.ocrSupplemental = layout.ocrSupplemental;
  if (Array.isArray(layout.speechExclusions)) {
    const speech = layout.speechExclusions.slice(0, 256).flatMap(part => {
      if (!Number.isSafeInteger(part?.start) || !Number.isSafeInteger(part?.end) || part.start < 0 ||
          part.end <= part.start || part.end > layout.text.length) return [];
      const { start, end, reason } = part;
      return [{ start, end, ...(speechReasons.has(reason) ? { reason } : {}) }];
    });
    if (speech.length) {
      data.speechExclusions = speech;
      if (Number.isSafeInteger(layout.speechRules)) data.speechRules = layout.speechRules;
    }
  }
  return data;
}

export async function openPageSearchCache(indexedDB = globalThis.indexedDB) {
  const opening = indexedDB.open('astra-independent-page-search', 1);
  opening.onupgradeneeded = () => {
    const store = opening.result.createObjectStore(storeName, { keyPath: ['bookId', 'revision', 'variant', 'page'] });
    store.createIndex('bookId', 'bookId');
  };
  const database = await requestResult(opening);
  database.onversionchange = () => database.close();

  async function run(mode, action) {
    const transaction = database.transaction(storeName, mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error || new Error('Page search cache transaction was canceled'));
    });
    try {
      const result = await action(transaction.objectStore(storeName));
      await done;
      return result;
    } catch (error) {
      try { transaction.abort(); } catch {}
      await done.catch(() => {});
      throw error;
    }
  }

  function saveMany(bookId, revision, variant, pages) {
    const rows = pages.flatMap(({ page, layout: value }) => {
      const layout = searchData(value);
      return layout ? [{ bookId, revision, variant, page, layout }] : [];
    });
    if (!rows.length) return Promise.resolve();
    return run('readwrite', store => Promise.all(rows.map(row => requestResult(store.put(row)))));
  }

  return {
    loadPage(bookId, revision, variant, page) {
      return run('readonly', async store => searchData((await requestResult(store.get([bookId, revision, variant, page])))?.layout));
    },
    load(bookId, revision, variant, pageCount, ranges = [[1, pageCount]]) {
      const prefix = [bookId, revision, variant];
      return run('readonly', async store => {
        const batches = await Promise.all(ranges.map(([first, last]) =>
          requestResult(store.getAll(IDBKeyRange.bound([...prefix, first], [...prefix, last])))));
        const result = [];
        for (const rows of batches) {
          for (const row of rows) {
            const layout = searchData(row.layout);
            if (layout) result.push({ page: row.page, layout });
          }
        }
        return result;
      });
    },
    save(bookId, revision, variant, page, value) {
      return saveMany(bookId, revision, variant, [{ page, layout: value }]);
    },
    saveMany,
    purge(bookId, keepRevision) {
      if (typeof bookId === 'string' && (!keepRevision || typeof keepRevision === 'string')) {
        // Compound keys sort by book and then revision. Appending NUL advances
        // to the first string after exactly that book or revision.
        const end = [bookId + '\u0000'];
        const ranges = keepRevision ? [
          IDBKeyRange.bound([bookId], [bookId, keepRevision], false, true),
          IDBKeyRange.bound([bookId, keepRevision + '\u0000'], end, false, true),
        ] : [IDBKeyRange.bound([bookId], end, false, true)];
        return run('readwrite', async store => {
          await Promise.all(ranges.map(range => requestResult(store.delete(range))));
        });
      }
      return run('readwrite', store => new Promise((resolve, reject) => {
        const request = store.index('bookId').openKeyCursor(IDBKeyRange.only(bookId));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          if (!keepRevision || cursor.primaryKey[1] !== keepRevision) store.delete(cursor.primaryKey);
          cursor.continue();
        };
      }));
    },
    count(bookId) { return run('readonly', store => requestResult(store.index('bookId').count(bookId))); },
    close() { database.close(); },
  };
}
