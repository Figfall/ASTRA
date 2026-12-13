// This database is disposable. Never upgrade or write to the user's shelf DB.
// Metadata, a block's filter and its source pages are committed atomically.
const databaseName = 'astra-library-body-search';

function response(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function openLibrarySearchStore(indexedDB = globalThis.indexedDB, KeyRange = globalThis.IDBKeyRange) {
  const opening = indexedDB.open(databaseName, 1);
  opening.onupgradeneeded = () => {
    const db = opening.result;
    db.createObjectStore('books', { keyPath: 'id' });
    db.createObjectStore('filters', { keyPath: ['id', 'block'] });
    db.createObjectStore('pages');
  };
  const db = await response(opening);
  db.onversionchange = () => db.close();
  function run(names, mode, work) {
    const transaction = db.transaction(names, mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error ?? new Error('本地索引未能保存。'));
    });
    try {
      const value = work(name => transaction.objectStore(name));
      return Promise.all([value, done]).then(([result]) => result);
    } catch (error) {
      try { transaction.abort(); } catch {}
      return done.catch(() => {}).then(() => { throw error; });
    }
  }
  const range = id => KeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  const read = (name, query) => run([name], 'readonly', table => response(query(table(name))));
  const write = work => run(['books', 'filters', 'pages'], 'readwrite', work);
  return {
    get: id => read('books', books => books.get(id)),
    list: () => read('books', books => books.getAll()),
    filters: id => read('filters', filters => filters.getAll(range(id))),
    read: (id, block) => read('pages', pages => pages.get([id, block])),
    put(entry, bits, rows) {
      const { id, blocks: block } = entry;
      return write(table => {
        table('pages').put(rows, [id, block]);
        table('filters').put({ id, block, bits });
        table('books').put(entry);
      });
    },
    remove(id) {
      return write(table => {
        table('pages').delete(range(id));
        table('filters').delete(range(id));
        table('books').delete(id);
      });
    },
    close() { db.close(); },
  };
}
