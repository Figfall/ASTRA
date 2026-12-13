import test from 'node:test';
import assert from 'node:assert/strict';
import { importProgress, importSummary, nextFrame, sourceMap } from '../renderer/import-utils.mjs';

test('书架来源映射只建立一次并支持直接读取', () => {
  const first = { id: 'a', source: 'source-a' };
  const second = { id: 'b', source: 'source-b' };
  const map = sourceMap([first, second, { id: 'embedded', source: '' }]);
  assert.equal(map.size, 2);
  assert.equal(map.get('source-a'), first);
  assert.equal(map.get('source-b'), second);
  assert.equal(map.has('embedded'), false);
});

test('批量导入进度包含当前数量与失败数量', () => {
  assert.equal(importProgress(2, 20), '正在导入 2/20 本书…');
  assert.equal(importProgress(3, 20, 1), '正在导入 3/20 本书，另有 1 本未导入…');
  assert.equal(importProgress(30, 20, -1), '正在导入 20/20 本书…');
});

test('导入总结区分成功、重复与完全失败', () => {
  assert.equal(importSummary(2, 2, 2), '已导入 2 本书，2 本已自动开始整本翻译。');
  assert.equal(importSummary(0, 3), '所选书籍已在书架中，未创建新的整本任务。');
  assert.equal(importSummary(0, 0), '没有书籍导入成功。');
});

test('让出界面线程不会永久阻塞', async () => {
  const started = Date.now();
  await nextFrame();
  assert.ok(Date.now() - started < 100);
});
