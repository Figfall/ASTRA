import test from 'node:test';
import assert from 'node:assert/strict';
import { recognizeBookPages } from '../renderer/book-recognition.mjs';

test('预读优先处理跳转后的页面，再接着按起始页顺序预读', async () => {
  let priority = 4;
  const read = [];
  const committed = [];
  await recognizeBookPages({
    pageCount: 8,
    startPage: 4,
    completed: new Set([5, 8]),
    priorityPage: () => priority,
    async readPage(page) {
      read.push(page);
      if (page === 6) priority = 2;
      return { text: String(page) };
    },
    async commit(batch) { committed.push(...batch.map(({ page }) => page)); },
  });

  assert.deepEqual(read, [4, 6, 2, 7, 1, 3]);
  assert.deepEqual(committed, read);
});

test('预读报告单页读取失败并继续处理剩余页面', async () => {
  const failure = new Error('测试页读取失败');
  const committed = [];
  await recognizeBookPages({
    pageCount: 4,
    completed: new Set(),
    async readPage(page) {
      if (page === 2) throw failure;
      return { text: String(page) };
    },
    async commit(batch) { committed.push(...batch); },
  });

  const results = committed.sort((left, right) => left.page - right.page);
  assert.deepEqual(results, [
    { page: 1, result: { text: '1' } },
    { page: 2, result: undefined, error: failure },
    { page: 3, result: { text: '3' } },
    { page: 4, result: { text: '4' } },
  ]);
});

test('提交失败会终止预读并将错误传给调用者', async () => {
  const failure = new Error('测试提交失败');
  const read = [];
  await assert.rejects(recognizeBookPages({
    pageCount: 100,
    completed: new Set(),
    async readPage(page) {
      read.push(page);
      return { text: String(page) };
    },
    async commit() { throw failure; },
  }), failure);

  assert.deepEqual(read, [1, 2, 3]);
});

test('取消后停止读取且不提交被取消的页面', async () => {
  const controller = new AbortController();
  const read = [];
  const committed = [];
  await recognizeBookPages({
    pageCount: 8,
    completed: new Set(),
    signal: controller.signal,
    async readPage(page) {
      read.push(page);
      if (page === 2) controller.abort();
      return { text: String(page) };
    },
    async commit(batch) { committed.push(...batch); },
  });

  assert.deepEqual(read, [1, 2]);
  assert.deepEqual(committed, []);
});
