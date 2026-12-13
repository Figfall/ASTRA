import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWholeTranslationReader } from '../renderer/whole-translation-reader.mjs';

const signal = () => new AbortController().signal;

test('已有 OCR 和文字层的页面直接读取，跳过页面渲染和引擎调用', async () => {
  const cold = [];
  const doc = {
    translationLayout: async page => { cold.push(page); throw new Error('unexpected layout'); },
    recognize: async () => { throw new Error('unexpected OCR'); },
  };
  const remember = [];
  const reader = createWholeTranslationReader(doc, {
    detector: 'rapid', recognize() {},
    sourceCache: {
      get: page => ({ 1: 'Excellente amie①', 2: '' })[page],
      getOcr: page => page === 3 ? 'Ces interminables mots russes!②' : undefined,
      getNative: page => ({
        3: { text: '', needsImageOcr: true },
        4: { text: 'Native text', needsImageOcr: false },
      })[page],
      remember: (...args) => remember.push(args),
    },
  });
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map(page => reader.read(page, signal()))),
    ['Excellente amie①', '', 'Ces interminables mots russes!②', 'Native text']);
  assert.deepEqual(cold, []);
  assert.equal(remember.length, 2);
});

test('图像页跳过排版和 OCR，先判定图像再复用旧整本翻译缓存', async () => {
  const remembered = [];
  const reader = createWholeTranslationReader({
    imagePageKind: async page => page === 1 ? 'cover' : null,
    translationLayout: async () => { throw new Error('unexpected layout'); },
    recognize: async () => { throw new Error('unexpected OCR'); },
  }, {
    detector: 'rapid', recognize() {},
    sourceCache: {
      get: () => undefined,
      getLegacy: page => page === 1 ? '旧版封面文字' : '原有正文缓存',
      remember: (...args) => remembered.push(args),
    },
  });
  assert.equal(await reader.read(1, signal()), '');
  assert.equal(await reader.read(2, signal()), '原有正文缓存');
  assert.deepEqual(remembered, [
    [1, '', { verifiedBlank: true }],
    [2, '原有正文缓存', { verifiedBlank: false }],
  ]);
});

test('冷扫根据实际引擎限流，相同引擎的有效结果才交给缓存', async () => {
  const pending = new Map();
  const attempts = [];
  let providers = 0;
  const stored = [];
  const reader = createWholeTranslationReader({
    translationLayout: async () => ({ text: '', needsImageOcr: true }),
    async recognize(page, options, engine) {
      assert.equal(options.forTranslation, true);
      attempts.push({ page, fallback: options.fallbackEngine });
      return new Promise(resolve => pending.set(page, () => resolve({
        usedEngine: page === 1 ? engine : 'windows',
        review: { lines: [{ text: 'English text', kind: 'body', x: 1, y: 1, width: 80, height: 16 }] },
        response: { text: 'English text', lines: [{ text: 'English text' }] },
      })));
    },
  }, {
    detector: 'rapid', recognize() {},
    readStatus: async () => { providers++; return { rapidOcr: { parallelJobs: 2 } }; },
    sourceCache: { get() {}, getOcr() {}, getNative() {}, remember: (...args) => stored.push(args) },
  });
  const reads = [1, 2, 3].map(page => reader.read(page, signal()));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, [{ page: 1, fallback: 'windows' }, { page: 2, fallback: 'windows' }]);
  pending.get(1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts.at(-1).page, 3);
  pending.get(2)();
  pending.get(3)();
  await Promise.all(reads);
  assert.equal(providers, 1);
  assert.ok(stored.some(([page, , opts]) => page === 1 && opts.usedEngine === 'rapid'));
  assert.ok(stored.every(([page]) => page === 1));
});

test('已保存的图片 OCR 不得覆盖当前应直接使用的原生文字层', async () => {
  const reader = createWholeTranslationReader({
    translationLayout: async () => ({ text: 'Native body', needsImageOcr: false }),
    recognize: async () => { throw new Error('unexpected recognition'); },
  }, {
    detector: 'rapid', recognize() {},
    sourceCache: { get() {}, getOcr: () => 'Old supplemental OCR', getNative() {}, remember() {} },
  });
  assert.equal(await reader.read(1, signal()), 'Native body');
});

test('重新排队时等前一批已取消的原生识别释放槽位', async () => {
  const backend = [];
  const recognize = () => new Promise(resolve => backend.push(() => resolve({
    usedEngine: 'rapid',
    review: { text: 'English text' },
    response: { text: 'English text', lines: [{ text: 'English text' }] },
  })));
  const doc = {
    translationLayout: async () => ({ text: '', needsImageOcr: true }),
    async recognize(page, options) {
      const { signal } = options;
      return Promise.race([options.recognize({ page }, { signal }),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
    },
  };
  const readerOptions = {
    recognize, detector: 'rapid', readStatus: async () => ({ rapidOcr: { scanParallelJobs: 2 } }),
  };
  const first = createWholeTranslationReader(doc, readerOptions);
  const controller = new AbortController();
  const abandoned = Promise.allSettled([first.read(1, controller.signal), first.read(2, controller.signal)]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(backend.length, 2);
  controller.abort();
  assert.ok((await abandoned).every(result => result.status === 'rejected'));

  const second = createWholeTranslationReader(doc, readerOptions);
  const resumed = second.read(3, signal());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(backend.length, 2);
  backend[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(backend.length, 3);
  backend[1]();
  backend[2]();
  assert.equal(await resumed, 'English text');
});
