import test from 'node:test';
import assert from 'node:assert/strict';
import { createWholeTranslationQueue, wholeTranslationErrorSummary, wholeTranslationProgress } from '../renderer/whole-translation.mjs';

const waitFor = async (predicate, message = '条件未满足') => {
  for (let count = 0; count < 500; count++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(message);
};

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function plannedPage(source, requiredCount = 1, pendingCount = requiredCount) {
  return { requiredCount, pendingCount, fingerprint: `fingerprint:${source}` };
}

function fixture(books, translate, overrides = {}) {
  const records = new Map(books.map(book => [book.id, structuredClone(book)]));
  const reads = [];
  const scans = [];
  const translations = [];
  const changes = [];
  let openCount = 0;
  let maxOpen = 0;
  let active = 0;
  const queue = createWholeTranslationQueue({
    get: async id => records.get(id),
    list: async () => [...records.values()],
    edit: async (id, update) => {
      const book = records.get(id);
      if (!book) return undefined;
      const next = { ...book, ...update(book) };
      records.set(id, next);
      return next;
    },
    open: async book => {
      active++;
      openCount++;
      maxOpen = Math.max(maxOpen, active);
      return {
        pageCount: book.pageCount,
        close: async () => { active--; },
      };
    },
    readPage: async (doc, book, page, signal) => {
      signal.throwIfAborted();
      reads.push(`${book.id}:${page}`);
      return `Page ${page}`;
    },
    scanKey: () => 'source-revision:initial',
    ...overrides,
    scanPage: async (source, current, page, targetLanguage, signal) => {
      signal.throwIfAborted();
      scans.push({ id: current.id, page, targetLanguage });
      return overrides.scanPage ? overrides.scanPage(source, current, page, targetLanguage, signal) : plannedPage(source);
    },
    translatePage: async (source, current, page, targetLanguage, signal) => {
      signal.throwIfAborted();
      translations.push({ id: current.id, page, source, targetLanguage });
      if (translate) return translate(source, current, page, targetLanguage, signal);
      return { values: [{ text: `译文 ${page}` }], failures: [], targetLanguage };
    },
    changed: book => changes.push(structuredClone(book)),
    target: overrides.target || (() => 'zh-CN'),
  });
  return { queue, records, reads, scans, translations, changes, concurrency: () => maxOpen };
}

const book = (id = 'one', pageCount = 3, translationJob) => ({
  id, title: id, fileName: `${id}.pdf`, pageCount, translationJob, translations: {},
});

test('导入任务扫描并翻译待译页，只读取每页一次', async t => {
  const { queue, records, reads, scans, translations } = fixture([book()]);
  t.after(() => queue.close());
  await queue.enqueue('one');
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, ['one:1', 'one:2', 'one:3']);
  assert.deepEqual(scans.map(({ page }) => page), [1, 2, 3]);
  assert.deepEqual(translations.map(({ page }) => page), [1, 2, 3]);
  const progress = wholeTranslationProgress(records.get('one'));
  assert.equal(progress.status, 'completed');
  assert.equal(progress.phase, 'translate');
  assert.equal(progress.completed, 3);
  assert.equal(progress.total, 3);
  assert.equal(progress.targetLanguage, 'zh-CN');
  assert.equal(progress.meterLabel, '整本翻译进度');
  assert.equal(progress.error, '');
});

test('恢复旧版任务先重扫，沿用已存目标和仍匹配的缓存', async t => {
  const previous = { version: 1, status: 'running', targetLanguage: 'en', completed: 2, total: 4, nextPage: 3 };
  const cached = { 1: { en: 'first translation' }, 2: { en: 'second translation' } };
  const lookups = [];
  const { queue, records, reads, scans, translations } = fixture([
    { ...book('one', 4, previous), translations: cached }, book('two', 2),
  ], undefined, {
    get: async id => { lookups.push(id); return records.get(id); },
    scanPage: async (source, current, page, target) => plannedPage(source, 1, current.translations[page]?.[target] ? 0 : 1),
  });
  t.after(() => queue.close());
  await queue.restore();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, ['one:1', 'one:2', 'one:3', 'one:4']);
  assert.deepEqual(scans.map(({ page, targetLanguage }) => [page, targetLanguage]), [[1, 'en'], [2, 'en'], [3, 'en'], [4, 'en']]);
  assert.deepEqual(translations.map(({ page, targetLanguage }) => [page, targetLanguage]), [[3, 'en'], [4, 'en']]);
  assert.equal(records.get('one').translationJob.version, 2);
  assert.deepEqual(records.get('one').translations, cached);
  assert.equal(records.get('two').translationJob, undefined);
  assert.equal(lookups.includes('two'), false);
});

test('恢复书架快照后暂停的任务不会被旧状态重新排队', async () => {
  const unfinished = total => ({ version: 1, status: 'running', targetLanguage: 'zh-CN', completed: 0, total, nextPage: 1 });
  let release;
  let firstRead;
  const gate = new Promise(resolve => { release = resolve; });
  const firstReadStarted = new Promise(resolve => { firstRead = resolve; });
  const { queue, records, reads } = fixture([
    book('one', 1, unfinished(1)), book('two', 2, unfinished(2)),
  ], undefined, {
    get: async id => {
      if (id === 'one') {
        firstRead();
        await gate;
      }
      return records.get(id);
    },
  });
  const restoring = queue.restore();
  await firstReadStarted;
  await queue.pause('two');
  release();
  await restoring;
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.equal(records.get('two').translationJob.status, 'paused');
  assert.equal(reads.some(entry => entry.startsWith('two:')), false);
  assert.equal(queue._inspect().entries.some(entry => entry.id === 'two'), false);
  queue.close();
});

test('暂停会中止当前请求，继续后不会跳过未保存页', async () => {
  let first = true;
  let secondStarted = false;
  const { queue, records } = fixture([book('one', 1)], async (source, current, page, target, signal) => {
    if (first) {
      first = false;
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    secondStarted = true;
    signal.throwIfAborted();
    return { values: [{ text: '完成' }], failures: [] };
  });
  await queue.enqueue('one');
  await waitFor(() => !first);
  await queue.pause('one');
  await waitFor(() => records.get('one').translationJob.status === 'paused');
  assert.equal(records.get('one').translationJob.completed, 0);
  assert.equal(records.get('one').translationJob.nextPage, 1);
  await queue.enqueue('one');
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.equal(secondStarted, true);
  queue.close();
});

test('失败页保留断点，重试可完成且不会重复排队', async () => {
  let attempt = 0;
  const { queue, records, reads, concurrency } = fixture([book('one', 1), book('two', 1)], async () => {
    attempt++;
    if (attempt === 1) return { values: [], failures: [{ message: '模拟模型失败' }] };
    return { values: [{ text: '完成' }], failures: [] };
  });
  await Promise.all([queue.enqueue('one'), queue.enqueue('one'), queue.enqueue('two')]);
  await waitFor(() => records.get('one').translationJob.status === 'error' && records.get('two').translationJob.status === 'completed');
  assert.equal(records.get('one').translationJob.nextPage, 1);
  assert.match(records.get('one').translationJob.error, /模拟模型失败/u);
  await queue.enqueue('one');
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, ['one:1', 'two:1', 'one:1']);
  assert.equal(concurrency(), 1);
  queue.close();
});

test('取消的任务不会自动恢复，也不会残留队列项', async () => {
  let started = false;
  const { queue, records, reads } = fixture([book('one', 2)], async (source, current, page, target, signal) => {
    started = true;
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  await queue.enqueue('one');
  await waitFor(() => started);
  await queue.cancel('one');
  await waitFor(() => queue._inspect().entries.length === 0);
  assert.equal(records.get('one').translationJob.status, 'idle');
  await queue.restore();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(records.get('one').translationJob.status, 'idle');
  assert.deepEqual(reads, ['one:1', 'one:2']);
  queue.close();
});

test('书籍信息加载前暂停不会让任务重新入队', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { queue, records } = fixture([book()], undefined, {
    get: async id => { await gate; return records.get(id); },
  });
  const enqueuing = queue.enqueue('one');
  await new Promise(resolve => setImmediate(resolve));
  await queue.pause('one');
  release();
  await enqueuing;
  assert.equal(records.get('one').translationJob.status, 'paused');
  assert.equal(queue._inspect().entries.length, 0);
  queue.close();
});

test('多本书与重复入队保持单并发且页数不重复', async () => {
  const books = Array.from({ length: 8 }, (_, index) => book(`book-${index}`, 5));
  const { queue, records, reads, concurrency } = fixture(books, async (source, current, page, target, signal) => {
    await new Promise(resolve => setImmediate(resolve));
    signal.throwIfAborted();
    return { values: [{ text: `译文 ${page}` }], failures: [], targetLanguage: target };
  });
  await Promise.all(books.flatMap(current => [queue.enqueue(current.id), queue.enqueue(current.id)]));
  await waitFor(() => books.every(current => records.get(current.id).translationJob.status === 'completed'));
  assert.equal(reads.length, 40);
  assert.equal(new Set(reads).size, 40);
  assert.equal(concurrency(), 1);
  queue.close();
});

test('运行中的重复继续不会中断当前页', async () => {
  let started = false;
  let release;
  const { queue, records, reads } = fixture([book('one', 1)], async (source, current, page, target, signal) => {
    started = true;
    await new Promise((resolve, reject) => {
      release = resolve;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    signal.throwIfAborted();
    return { values: [{ text: '完成' }], failures: [] };
  });
  await queue.enqueue('one');
  await waitFor(() => started);
  const generation = queue._inspect().entries[0].generation;
  await queue.enqueue('one');
  assert.equal(queue._inspect().entries[0].generation, generation);
  assert.equal(reads.length, 1);
  release();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.equal(reads.length, 1);
  queue.close();
});

test('运行中切换语言会重启目标任务且保留目标语言记录', async () => {
  let first = true;
  const { queue, records } = fixture([book('one', 1)], async (source, current, page, target, signal) => {
    if (first) {
      first = false;
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    signal.throwIfAborted();
    return { values: [{ text: target === 'en' ? 'English' : '中文' }], failures: [], targetLanguage: target };
  });
  await queue.enqueue('one');
  await waitFor(() => !first);
  await queue.enqueue('one', { restart: true, targetLanguage: 'en' });
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.equal(records.get('one').translationJob.targetLanguage, 'en');
  assert.equal(records.get('one').translationJob.completed, 1);
  queue.close();
});


test('文档关闭延迟不会卡住失败重试与后续书籍', async () => {
  let firstOpen = true;
  let releaseFirstClose;
  const firstClose = new Promise(resolve => { releaseFirstClose = resolve; });
  let attempts = 0;
  const { queue, records, reads } = fixture([book('one', 1), book('two', 1)], async (source, current) => {
    attempts++;
    if (current.id === 'one' && attempts === 1) return { values: [], failures: [{ message: '模拟翻译失败' }] };
    return { values: [{ text: '完成' }], failures: [] };
  }, {
    open: async current => ({
      pageCount: current.pageCount,
      close: () => {
        if (current.id === 'one' && firstOpen) {
          firstOpen = false;
          return firstClose;
        }
        return Promise.resolve();
      },
    }),
  });
  try {
    await queue.enqueue('one');
    await waitFor(() => records.get('one').translationJob.status === 'error');
    await new Promise(resolve => setImmediate(resolve));
    await queue.enqueue('one');
    await queue.enqueue('two');
    await waitFor(() => records.get('one').translationJob.status === 'completed' &&
      records.get('two').translationJob.status === 'completed');
    assert.deepEqual(reads, ['one:1', 'one:1', 'two:1']);
  } finally {
    releaseFirstClose();
    queue.close();
  }
});


test('整本错误摘要移除 IPC 前缀并合并重复模型原因', () => {
  const first = "Error invoking remote method 'nova:translate-local': Error: 本地模型 en-zh 没有返回可用译文。";
  const raw = `第 50 页有 2 段未完成：${first}；${first}`;
  assert.equal(wholeTranslationErrorSummary(raw), '第 50 页有 2 段未完成：本地模型 en-zh 没有返回可用译文。');
  assert.equal(wholeTranslationErrorSummary('第一段失败；第二段失败', 10), '第一段失败；第二段…');
  const progress = wholeTranslationProgress(book('one', 121, {
    version: 1, status: 'error', targetLanguage: 'zh-CN', completed: 49, total: 121, nextPage: 50, error: raw,
  }));
  assert.equal(progress.error, raw);
  assert.equal(progress.summary, '第 50 页有 2 段未完成：本地模型 en-zh 没有返回可用译文。');
});


test('等待中的整本任务显示真实排队数量', async () => {
  let release;
  let started = false;
  const gate = new Promise(resolve => { release = resolve; });
  const { queue, records } = fixture([book('one', 1), book('two', 1), book('three', 1)], async (source, current, page, target, signal) => {
    if (current.id === 'one') {
      started = true;
      await gate;
      signal.throwIfAborted();
    }
    return { values: [{ text: '完成' }], failures: [] };
  });
  try {
    await queue.enqueue('one');
    await waitFor(() => started);
    await queue.enqueue('two');
    await queue.enqueue('three');
    assert.equal(queue.waitingAhead('one'), 0);
    assert.equal(queue.waitingAhead('two'), 1);
    assert.equal(queue.waitingAhead('three'), 2);
    assert.equal(wholeTranslationProgress(records.get('three'), queue.waitingAhead('three')).text,
      '等待扫描待译内容（前面还有 2 本） 0 / 1 页');
    release();
    await waitFor(() => [...records.values()].every(current => current.translationJob.status === 'completed'));
    assert.equal(queue.waitingAhead('three'), 0);
  } finally {
    release();
    queue.close();
  }
});

test('最后一页没有扫描完之前不会调用翻译模型', async t => {
  const lastPage = deferred();
  let clock = 1000;
  const { queue, records, reads, scans, translations } = fixture([book('one', 4)], undefined, {
    now: () => clock,
    scanPage: async (source, current, page, target, signal) => {
      if (page === 3) clock += 360;
      if (page === 4) await lastPage.promise;
      signal.throwIfAborted();
      return plannedPage(source, page === 2 || page === 4 ? 1 : 0);
    },
  });
  t.after(() => { lastPage.resolve(); queue.close(); });
  await queue.enqueue('one');
  await waitFor(() => scans.some(({ page }) => page === 4) || translations.length > 0);
  assert.deepEqual(translations, [], '扫描完成前不得发起任何翻译请求');
  const scanning = wholeTranslationProgress(records.get('one'));
  assert.deepEqual(
    [scanning.status, scanning.phase, scanning.completed, scanning.total, scanning.meterLabel],
    ['scanning', 'scan', 3, 4, '待译内容扫描进度'],
  );
  lastPage.resolve();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, ['one:1', 'one:2', 'one:3', 'one:4']);
  assert.deepEqual(translations.map(({ page }) => page), [2, 4]);
  const completed = wholeTranslationProgress(records.get('one'));
  assert.deepEqual([completed.phase, completed.completed, completed.total], ['translate', 2, 2]);
});

for (const required of [0, 2]) {
  const expected = required ? '扫描完成，待译内容已有译文' : '扫描完成，未发现需要翻译的内容';
  test(expected, async t => {
    const { queue, records, reads, translations } = fixture([book('one', 3)], undefined, {
      scanPage: async source => plannedPage(source, required, 0),
    });
    t.after(() => queue.close());
    await queue.enqueue('one');
    await waitFor(() => records.get('one').translationJob.status === 'completed');
    assert.deepEqual(reads, ['one:1', 'one:2', 'one:3']);
    assert.deepEqual(translations, []);
    const progress = wholeTranslationProgress(records.get('one'));
    assert.deepEqual([progress.completed, progress.total, progress.text], [0, 0, expected]);
  });
}

test('扫描中暂停保留进度并由待扫页继续，旧扫描不能提前启动翻译', async t => {
  const gate = deferred();
  let held = false;
  const { queue, records, scans, translations } = fixture([book('one', 4)], undefined, {
    scanPage: async (source, current, page) => {
      if (page === 3 && !held) {
        held = true;
        await gate.promise;
      }
      return plannedPage(source, page === 2 ? 1 : 0);
    },
  });
  t.after(() => { gate.resolve(); queue.close(); });
  await queue.enqueue('one');
  await waitFor(() => held || translations.length > 0);
  assert.ok(held, '需要到达第三页的扫描断点');
  await queue.pause('one');
  gate.resolve();
  await waitFor(() => !queue._inspect().pumping);
  const paused = wholeTranslationProgress(records.get('one'));
  assert.deepEqual([paused.status, paused.phase, paused.completed], ['paused', 'scan', 2]);
  assert.deepEqual(translations, []);
  await queue.enqueue('one');
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(scans.map(({ page }) => page), [1, 2, 3, 3, 4]);
  assert.deepEqual(translations.map(({ page }) => page), [2]);
});

test('扫描失败提示扫描阶段并保留模型调用为空', async t => {
  const { queue, records, translations } = fixture([book('one', 3)], undefined, {
    scanPage: async (source, current, page) => {
      if (page === 2) throw new Error('模拟扫描失败');
      return plannedPage(source);
    },
  });
  t.after(() => queue.close());
  await queue.enqueue('one');
  await waitFor(() => ['error', 'completed'].includes(records.get('one').translationJob.status));
  const progress = wholeTranslationProgress(records.get('one'));
  assert.equal(progress.status, 'error');
  assert.equal(progress.phase, 'scan');
  assert.match(progress.error, /模拟扫描失败/u);
  assert.deepEqual(translations, []);
});

async function runningSnapshot(t) {
  let started = false;
  const { queue, records, translations } = fixture([book('one', 4)], async (source, current, page, target, signal) => {
    if (page !== 4) return { values: [{ text: '第 2 页已保存' }], failures: [] };
    started = true;
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, {
    scanPage: async (source, current, page) => plannedPage(source, [2, 4].includes(page) ? 1 : 0),
  });
  t.after(() => queue.close());
  await queue.enqueue('one', { targetLanguage: 'en' });
  await waitFor(() => started);
  const snapshot = structuredClone(records.get('one'));
  assert.equal(snapshot.translationJob.phase, 'translate');
  assert.equal(snapshot.translationJob.completed, 1);
  assert.deepEqual(translations.map(({ page }) => page), [2, 4]);
  queue.close();
  return snapshot;
}

test('应用恢复待译计划时只读取尚未完成的待译页', async t => {
  const snapshot = await runningSnapshot(t);
  const { queue, records, reads, translations } = fixture([snapshot], undefined, {
    scanPage: async (source, current, page) => plannedPage(source, [2, 4].includes(page) ? 1 : 0),
  });
  t.after(() => queue.close());
  await queue.restore();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, ['one:4']);
  assert.deepEqual(translations.map(({ page, targetLanguage }) => [page, targetLanguage]), [[4, 'en']]);
});

test('原书扫描标识改变时丢弃陈旧计划，再从全书选择待译页', async t => {
  const snapshot = await runningSnapshot(t);
  const { queue, records, reads, scans, translations } = fixture([snapshot], undefined, {
    scanKey: () => 'source-revision:changed',
    scanPage: async (source, current, page) => plannedPage(source, page === 3 ? 1 : 0),
  });
  t.after(() => queue.close());
  await queue.restore();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, ['one:1', 'one:2', 'one:3', 'one:4']);
  assert.deepEqual(scans.map(({ page }) => page), [1, 2, 3, 4]);
  assert.deepEqual(translations.map(({ page, targetLanguage }) => [page, targetLanguage]), [[3, 'en']]);
});

test('暂停后延迟完成的旧写入不会复写进度', async t => {
  let record = book('one', 2);
  let holdEdit = false;
  const writing = deferred();
  const release = deferred();
  const queue = createWholeTranslationQueue({
    get: async () => record,
    list: async () => [record],
    edit: async (id, update) => {
      if (holdEdit) {
        holdEdit = false;
        writing.resolve();
        await release.promise;
      }
      record = { ...record, ...update(record) };
      return record;
    },
    open: async () => ({ pageCount: 2, close: async () => {} }),
    readPage: async (doc, current, page) => String(page),
    scanPage: async source => plannedPage(source),
    translatePage: async () => {
      holdEdit = true;
      return { values: [{ text: '已返回结果' }], failures: [] };
    },
  });
  t.after(() => { release.resolve(); queue.close(); });
  await queue.enqueue('one');
  await writing.promise;
  await queue.pause('one');
  release.resolve();
  await waitFor(() => !queue._inspect().pumping);
  assert.equal(record.translationJob.status, 'paused');
  assert.equal(record.translationJob.completed, 0);
});

test('同一原书标识下的页指纹变动也会重建计划并保留以前的译文', async t => {
  const snapshot = await runningSnapshot(t);
  const cached = { 2: { en: 'Existing translation for page 2' } };
  const events = [];
  const { queue, records, translations } = fixture([
    { ...snapshot, translations: cached },
  ], async (source, current, page) => {
    events.push({ type: 'translate', page });
    return { values: [{ text: '第 3 页的新译文' }], failures: [] };
  }, {
    readPage: async (_doc, _book, page) => page === 4 ? 'Page 4 changed' : 'Page ' + page,
    scanPage: async (source, current, page) => {
      events.push({ type: 'scan', page });
      return plannedPage(source, page === 2 || page === 3 ? 1 : 0, page === 3 ? 1 : 0);
    },
  });
  t.after(() => queue.close());
  await queue.restore();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  const beforeTranslation = events.slice(0, events.findIndex(({ type }) => type === 'translate'));
  assert.deepEqual([...new Set(beforeTranslation.map(({ page }) => page))].sort(), [1, 2, 3, 4]);
  assert.deepEqual(translations.map(({ page, source, targetLanguage }) => [page, source, targetLanguage]), [[3, 'Page 3', 'en']]);
  assert.deepEqual(records.get('one').translations, cached);
});

test('应用恢复取得的过期任务快照不能重新启动刚暂停的任务', async t => {
  let record = book('one', 1, {
    version: 1, status: 'running', targetLanguage: 'zh-CN', completed: 0, total: 1, nextPage: 1,
  });
  const loaded = deferred();
  const continueRead = deferred();
  let reads = 0;
  let opens = 0;
  const queue = createWholeTranslationQueue({
    list: async () => [record],
    get: async () => {
      if (reads++ !== 0) return record;
      const outdated = structuredClone(record);
      loaded.resolve();
      await continueRead.promise;
      return outdated;
    },
    edit: async (id, update) => record = { ...record, ...update(record) },
    open: async () => {
      opens++;
      return { pageCount: 1, close: async () => {} };
    },
    readPage: async () => '这页已经是目标语言。',
    scanPage: async source => plannedPage(source, 0),
  });
  t.after(() => { continueRead.resolve(); queue.close(); });
  const restoring = queue.restore();
  await loaded.promise;
  await queue.pause('one');
  continueRead.resolve();
  await restoring;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(record.translationJob.status, 'paused');
  assert.equal(opens, 0);
});

test('并行读取保持待译页按页提交，慢页阻止提前调用模型', async t => {
  const firstPage = deferred();
  const reads = [];
  const { queue, records, scans, translations } = fixture([book('one', 5)], undefined, {
    scanConcurrency: 3,
    readPage: async (doc, current, page, signal) => {
      reads.push(page);
      if (page === 1) await firstPage.promise;
      signal.throwIfAborted();
      return `Page ${page}`;
    },
    scanPage: async (source, current, page) => plannedPage(source, [1, 3, 5].includes(page) ? 1 : 0),
  });
  t.after(() => { firstPage.resolve(); queue.close(); });
  await queue.enqueue('one');
  for (let attempt = 0; reads.length < 3 && attempt < 25; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(reads, [1, 2, 3]);
  assert.deepEqual(scans, []);
  assert.deepEqual(translations, []);
  firstPage.resolve();
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.deepEqual(reads, [1, 2, 3, 4, 5]);
  assert.deepEqual(translations.map(item => item.page), [1, 3, 5]);
});

test('缓存命中时批量检查点，避免读完每几页就重写大型任务', async t => {
  const { queue, records, changes, reads } = fixture([book('one', 900)], undefined, {
    now: () => 1000,
    scanPage: async source => plannedPage(source, 0),
  });
  t.after(() => queue.close());
  await queue.enqueue('one');
  await waitFor(() => records.get('one').translationJob.status === 'completed');
  assert.equal(reads.length, 900);
  assert.equal(changes.filter(item => item.translationJob.status === 'scanning').length, 1);
});
