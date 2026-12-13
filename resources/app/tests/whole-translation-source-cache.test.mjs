import test from 'node:test';
import assert from 'node:assert/strict';
import { ocrLayoutVersion } from '../renderer/automatic-reading.mjs';
import { openPageSearchCache } from '../renderer/page-search-cache.mjs';
import { openWholeTranslationSourceCache, wholeTranslationSourceVariant } from '../renderer/whole-translation-source-cache.mjs';

const revision = 'a'.repeat(64);
const base = {
  bookId: 'book', revision, pageCount: 4, format: 'pdf',
  orientation: 'auto', omitFurniture: true, detector: 'rapid', scanLayout: 'auto',
};

function testStore(rows = new Map()) {
  const reads = [];
  const saves = [];
  return {
    reads, saves,
    async load(book, revision, variant, pageCount, ranges) {
      reads.push({ book, revision, variant, pageCount, ranges });
      return (rows.get(variant) || []).filter(({ page }) => !ranges ||
        ranges.some(([first, last]) => page >= first && page <= last));
    },
    async saveMany(book, revision, variant, batch) {
      saves.push({ book, revision, variant, batch });
      const stored = new Map((rows.get(variant) || []).map(entry => [entry.page, entry]));
      for (const entry of batch) stored.set(entry.page, entry);
      rows.set(variant, [...stored.values()]);
    },
  };
}

test('独立扫描复用相同原书版本的版面和兼容 OCR 质量缓存', async () => {
  const rows = new Map([
    ['native-v2/auto/true', [
      { page: 1, layout: { text: '有效原文', needsImageOcr: false } },
      { page: 2, layout: { text: '', needsImageOcr: true } },
      { page: 3, layout: { text: '旧版索引无识别标识' } },
    ]],
    ['ocr-reading-v1/rapid/auto', [
      { page: 1, layout: { text: '未记来源的旧识别', ocrLayoutVersion } },
      { page: 2, layout: { text: '重新检查的识别文字', ocrLayoutVersion, ocrEngine: 'rapid', ocrSupplemental: false } },
      { page: 3, layout: { text: '回退识别', ocrLayoutVersion, ocrEngine: 'windows' } },
      { page: 4, layout: { text: '旧版已分行文字', ocrLayoutVersion: ocrLayoutVersion - 1, ocrEngine: 'rapid' } },
    ]],
  ]);
  const cache = testStore(rows);
  const book = await openWholeTranslationSourceCache({ ...base, cache });
  assert.equal(book.get(1), undefined);
  assert.deepEqual(book.getNative(1), { text: '有效原文', needsImageOcr: false });
  assert.deepEqual(book.getNative(2), { text: '', needsImageOcr: true });
  assert.equal(book.getNative(3), undefined);
  assert.equal(book.getOcr(1), undefined);
  assert.equal(book.getOcr(2, false), '重新检查的识别文字');
  assert.equal(book.getOcr(2, true), undefined);
  assert.equal(book.getOcr(3), undefined);
  assert.equal(book.getOcr(4), undefined);
  assert.ok(cache.reads.every(call => call.revision === revision && call.book === 'book'));
});

test('完整预扫文本批量写入，重开只读取对应版式和识别配置的结果', async () => {
  const cache = testStore();
  const options = { ...base, cache, pageCount: 2 };
  const first = await openWholeTranslationSourceCache(options);
  first.remember(1, '第一页原文');
  first.remember(2, '第二页识别', { needsOcr: true, usedEngine: 'rapid' });
  assert.equal(first.get(1), '第一页原文');
  assert.equal(cache.saves.length, 0);
  await first.flush();
  assert.equal(cache.saves.length, 1);
  assert.equal(cache.saves[0].batch.length, 2);
  assert.equal(cache.saves[0].variant, wholeTranslationSourceVariant(options));

  cache.reads.length = 0;
  const second = await openWholeTranslationSourceCache(options);
  assert.equal(second.get(1), '第一页原文');
  assert.equal(second.get(2), '第二页识别');
  assert.equal(second.complete, true);
  assert.equal(cache.reads.length, 1);

  for (const change of [{ orientation: 'vertical' }, { omitFurniture: false },
    { detector: 'windows' }, { scanLayout: 'double' }, { format: 'cbz' }, { pageCount: 1 }]) {
    const differentlyConfigured = await openWholeTranslationSourceCache({ ...options, ...change });
    assert.equal(differentlyConfigured.get(1), undefined);
    assert.equal(differentlyConfigured.complete, false);
  }
});

test('续译只为新缓存缺失的区间读取旧版、原文和 OCR 缓存', async () => {
  const options = { ...base, pageCount: 8 };
  const current = wholeTranslationSourceVariant(options);
  const cache = testStore(new Map([
    [current, [8, 1, 2, 6, 5].map(page => ({ page, layout: { text: page === 2 ? '' : `原文 ${page}` } }))],
    ['native-v2/auto/true', [1, 3, 4, 7, 8].map(page => ({
      page, layout: { text: `正文 ${page}`, needsImageOcr: page === 7 },
    }))],
    ['ocr-reading-v1/rapid/auto', [
      { page: 7, layout: { text: '已识别', ocrLayoutVersion, ocrEngine: 'rapid', ocrSupplemental: true } },
      { page: 8, layout: { text: '被新结果替代', ocrLayoutVersion, ocrEngine: 'rapid', ocrSupplemental: true } },
    ]],
  ]));
  const book = await openWholeTranslationSourceCache({ ...options, cache });
  assert.equal(book.get(2), '');
  assert.equal(book.get(8), '原文 8');
  assert.equal(book.getNative(3).text, '正文 3');
  assert.equal(book.getNative(4).text, '正文 4');
  assert.equal(book.getOcr(7, true), '已识别');
  assert.equal(book.getOcr(7, false), undefined);
  assert.deepEqual(cache.reads.map(call => call.ranges), [
    undefined, [[3, 4], [7, 7]], [[3, 4], [7, 7]], [[3, 4], [7, 7]],
  ]);
});

test('缺页过于分散时仍可整批复用旧缓存', async () => {
  const options = { ...base, pageCount: 80 };
  const current = wholeTranslationSourceVariant(options);
  const cache = testStore(new Map([
    [current, Array.from({ length: 40 }, (_, i) => ({ page: i * 2 + 2, layout: { text: '已预扫原文' } }))],
    ['native-v2/auto/true', [{ page: 79, layout: { text: '末页原文', needsImageOcr: false } }]],
  ]));
  const book = await openWholeTranslationSourceCache({ ...options, cache });
  assert.equal(book.getNative(79).text, '末页原文');
  assert.equal(cache.reads.length, 4);
  assert.ok(cache.reads.every(call => call.ranges === undefined));
});

test('页面数据库在同一事务读取多个闭区间', async t => {
  const keyRanges = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  Object.defineProperty(globalThis, 'IDBKeyRange', {
    configurable: true, value: { bound: (lower, upper) => ({ lower, upper }) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'IDBKeyRange', previous);
    else delete globalThis.IDBKeyRange;
  });
  const resolve = result => {
    const request = { result };
    queueMicrotask(() => request.onsuccess());
    return request;
  };
  let transactions = 0;
  const database = {
    transaction(name, mode) {
      assert.equal(name, 'pages');
      assert.equal(mode, 'readonly');
      transactions++;
      const transaction = {
        objectStore: () => ({
          getAll: range => {
            keyRanges.push(range);
            const lower = range.lower.at(-1);
            const upper = range.upper.at(-1);
            return resolve(Array.from({ length: upper - lower + 1 }, (_, i) => ({
              page: lower + i, layout: { text: `第 ${lower + i} 页` },
            })));
          },
        }),
      };
      setImmediate(() => transaction.oncomplete());
      return transaction;
    },
  };
  const cache = await openPageSearchCache({ open: () => resolve(database) });
  const prefix = ['book', revision, 'test'];
  const rows = await cache.load(...prefix, 12, [[4, 5], [12, 12]]);
  assert.equal(transactions, 1);
  assert.deepEqual(keyRanges, [
    { lower: [...prefix, 4], upper: [...prefix, 5] },
    { lower: [...prefix, 12], upper: [...prefix, 12] },
  ]);
  assert.deepEqual(rows.map(({ page, layout }) => [page, layout.text]), [[4, '第 4 页'], [5, '第 5 页'], [12, '第 12 页']]);
});

test('按主键范围只清理当前书的过期版本，并保留其他书的缓存', async t => {
  const range = { bound: (lower, upper, lowerOpen, upperOpen) => ({ lower, upper, lowerOpen, upperOpen }) };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: range });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'IDBKeyRange', previous);
    else delete globalThis.IDBKeyRange;
  });

  const target = '同名';
  const keep = 'rev';
  const held = [[target, keep, 'native', 1], [target, keep, 'ocr', 27]];
  const neighbors = [[target + '\u0000', keep, 'native', 2], [target + '副本', keep, 'ocr', 3], ['另一本', 'z', 'native', 4]];
  const stale = [[target, 'old', 'native', 1], [target, keep + '\u0000', 'ocr', 1], [target, 'zzz', 'native', 9]];
  let keys = [...held, ...neighbors, ...stale];
  const compare = (left, right) => {
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
    }
    return left.length - right.length;
  };
  const request = result => {
    const pending = { result };
    queueMicrotask(() => pending.onsuccess());
    return pending;
  };
  const deletions = [];
  let transactions = 0;
  const database = {
    transaction(name, mode) {
      assert.equal(name, 'pages');
      assert.equal(mode, 'readwrite');
      transactions++;
      const transaction = {
        objectStore: () => ({
          index: () => assert.fail('文本缓存清理无需逐页读取索引'),
          delete(span) {
            deletions.push(span);
            keys = keys.filter(key => {
              const lower = compare(key, span.lower);
              const upper = compare(key, span.upper);
              return lower < 0 || upper > 0 || (lower === 0 && span.lowerOpen) || (upper === 0 && span.upperOpen);
            });
            return request(undefined);
          },
        }),
      };
      setImmediate(() => transaction.oncomplete());
      return transaction;
    },
  };
  const cache = await openPageSearchCache({ open: () => request(database) });
  await cache.purge(target, keep);
  assert.deepEqual(keys, [...held, ...neighbors]);
  assert.equal(deletions.length, 2);
  assert.equal(transactions, 1);
  await cache.purge(target);
  assert.deepEqual(keys, neighbors);
  assert.equal(deletions.length, 3);
  assert.equal(transactions, 2);
});

test('禁止写入无可信原书版本、空识别和从其他引擎回退的页面', async () => {
  const cache = testStore();
  assert.equal(await openWholeTranslationSourceCache({ ...base, cache, protectedByPassword: true }), null);
  assert.equal(await openWholeTranslationSourceCache({ ...base, cache, revision: undefined }), null);
  assert.equal(cache.reads.length, 0);

  const book = await openWholeTranslationSourceCache({ ...base, cache });
  book.remember(1, '   ', { needsOcr: true, usedEngine: 'rapid' });
  book.remember(2, '由 Windows 临时完成', { needsOcr: true, usedEngine: 'windows' });
  book.remember(3, '未报告识别引擎', { needsOcr: true });
  await book.flush();
  assert.equal(book.get(1), undefined);
  assert.equal(book.get(2), undefined);
  assert.equal(book.get(3), undefined);
  assert.equal(cache.saves.length, 0);
});

test('写入失败时保留内存，稍后只合并每页最新一次的缓存结果', async () => {
  const cache = testStore();
  const save = cache.saveMany;
  let attempts = 0;
  cache.saveMany = (...args) => {
    if (++attempts === 1) throw new Error('暂时无法写入缓存');
    return save(...args);
  };
  const book = await openWholeTranslationSourceCache({ ...base, cache });
  book.remember(1, '第一次文本');
  await book.flush();
  assert.equal(book.get(1), '第一次文本');
  book.remember(1, '更新后的文本');
  book.remember(2, '第二页原文');
  await Promise.all([book.flush(), book.flush()]);
  assert.equal(attempts, 2);
  assert.deepEqual(cache.saves[0].batch, [
    { page: 1, layout: { text: '更新后的文本' } },
    { page: 2, layout: { text: '第二页原文' } },
  ]);
});
