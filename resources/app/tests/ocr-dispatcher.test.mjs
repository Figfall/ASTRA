import test from 'node:test';
import assert from 'node:assert/strict';
import { createOcrDispatcher, ocrPriority } from '../renderer/ocr-dispatcher.mjs';
import { detectScannedPdf } from '../renderer/scan-profile.mjs';

function openQueue(deferGpuScan = () => false) {
  const starts = [];
  const jobs = new Map();
  const queue = createOcrDispatcher(input => {
    starts.push(input.id);
    return new Promise(resolve => jobs.set(input.id, resolve));
  }, { deferGpuScan });
  const request = (id, priority, options) => queue.submit({ id, engine: 'rapid', forTranslation: priority === ocrPriority.scan },
    { priority, ...options });
  return { queue, starts, request, done: id => jobs.get(id)?.(id) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('扫描判断得到多数票后无需等待较慢的取样页', async () => {
  const transform = 1;
  const paintImageXObject = 2;
  for (const expected of [false, true]) {
    const slow = Promise.withResolvers();
    const operators = { transform, paintImageXObject };
    let classified;
    const pending = detectScannedPdf(100, async number => {
      if (number === 80) await slow.promise;
      return {
        view: [0, 0, 600, 800],
        async getTextContent() { return { items: expected ? [] : [{ str: '正文'.repeat(40) }] }; },
        async getOperatorList() {
          assert.ok(expected, '正文充足时无需解析原页图层');
          return { fnArray: [transform, paintImageXObject],
            argsArray: [[600, 0, 0, 800, 0, 0], ['scan', 1400, 1800]] };
        },
      };
    }, operators).then(value => (classified = value));
    try {
      await tick();
      assert.equal(classified, expected);
    } finally {
      slow.resolve();
      await pending;
    }
  }
});

test('整书与预读保留当前朗读的 RapidOCR 槽位', async () => {
  const { request, starts, done } = openQueue();
  const a = request('A', ocrPriority.scan);
  const b = request('B', ocrPriority.scan);
  const later = request('C', ocrPriority.index);
  const now = request('语音正在读的页', ocrPriority.playing);
  await tick();
  assert.deepEqual(starts, ['A', 'B', '语音正在读的页']);
  done('语音正在读的页');
  assert.equal(await now, '语音正在读的页');
  done('A');
  await tick();
  assert.deepEqual(starts, ['A', 'B', '语音正在读的页', 'C']);
  done('B'); done('C');
  await Promise.all([a,b,later]);
});

test('起播中的整书显卡请求等待，取消后不再提交给原生引擎', async () => {
  let starting = true;
  const { queue, request, starts, done } = openQueue(() => starting);
  const controller = new AbortController();
  const cancelled = request('cancel', ocrPriority.scan, {signal:controller.signal});
  const rejection = assert.rejects(cancelled, {name:'AbortError'});
  const continuing = request('resume', ocrPriority.scan);
  const current = request('page', ocrPriority.playing);
  await tick();
  assert.deepEqual(starts, ['page']);
  controller.abort();
  await rejection;
  starting = false;
  queue.wake();
  await tick();
  assert.deepEqual(starts, ['page', 'resume']);
  done('page'); done('resume');
  await Promise.all([current,continuing]);
});
