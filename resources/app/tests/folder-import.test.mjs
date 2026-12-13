import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { alternateEditions, chooseFolder, filterFolder, folderBatches, folderSelection, importFolder, planFolder } from '../renderer/folder-import-plan.mjs';
import { createFolderImport } from '../renderer/folder-import.mjs';

const file = (path, size = 20) => ({ name: path.split('/').at(-1), webkitRelativePath: path, size });
const files = paths => paths.map(path => file(path));
const selected = (groups, mode) => folderSelection(groups, chooseFolder(groups, new Set(), mode));
const counter = value => ({ added: value, skipped: 0, failures: [] });

test('同目录优选按文件名匹配，保留独立版本与每份合集，不读取正文', () => {
  const input = files(['文学/01/书.MOBI', '文学/01/书.azw3', '文学/01/书.EPUB', '文学/02/书.pdf',
    '文学/01/书.ZIP', '文学/01/书.rar', '文学/01/书（修订版）.PDF', '文学/01/封面.png']);
  const plan = planFolder(input, [{ title: '书' }]);
  assert.equal(plan.root, '文学');
  assert.equal(plan.unsupported, 1);
  assert.equal(plan.count, 7);
  assert.equal(plan.counts.get('pdf'), 2);
  assert.equal(plan.groups.length, 5);
  assert.equal(plan.groups.filter(group => group.onShelf).length, 2);
  assert.deepEqual(new Set(selected(plan.groups, 'preferred').files), new Set(input.slice(2, 7)));
  assert.deepEqual(new Set(selected(plan.groups, 'across').files), new Set([input[2], ...input.slice(4, 7)]));
  assert.equal(selected(plan.groups, 'all').bytes, 140);
});

test('跨目录优选采用所有同名文件的最高优先级，规范化搜索不会合并实际文件名', () => {
  const input = files(['书库/A/旧作_合集.txt', '书库/B/旧作_合集.epub', '书库/B/旧作-合集.epub', '书库/B/旧作_合集-上.azw3']);
  const plan = planFolder(input, [{ fileName: '旧作_合集.pdf' }]);
  assert.deepEqual(new Set(selected(plan.groups, 'across').files), new Set(input.slice(1)));
  assert.equal(filterFolder(plan.groups, { term: '旧作 合集', shelf: 'existing' }).length, 2);
  assert.equal(filterFolder(plan.groups, { term: 'Ｂ 上', shelf: 'new' }).length, 1);
  assert.equal(filterFolder(plan.groups, { format: 'epub' }).length, 2);
});

test('搜索与格式筛选限定批量操作范围，导入不包含筛选外的勾选项', () => {
  const input = files(['根/一.epub', '根/一.mobi', '根/二.mobi']);
  const { groups } = planFolder(input);
  const selection = chooseFolder(groups, new Set(), 'all');
  const filtered = filterFolder(groups, { term: '一', format: 'mobi' });
  assert.deepEqual(folderSelection(filtered, selection).files, [input[1]]);
  chooseFolder(filtered, selection, 'none');
  assert.deepEqual(new Set(selection), new Set([input[0], input[2]]));
  chooseFolder(filtered, selection, 'preferred');
  assert.equal(selection.size, 3);
});

test('失败改选不跨目录、不含合集、不重复提供同时导入的其他版本', () => {
  const input = files(['甲/一.epub', '甲/一.azw3', '甲/一.zip', '乙/一.epub', '乙/一.pdf', '乙/一.mobi']);
  const { groups } = planFolder(input);
  const options = alternateEditions(groups, [input[0], input[3], input[4]]);
  assert.deepEqual([...options], [[input[0], [input[1]]]]);
});

test('大书库分批限制单次数量和字节，同名文件不同批，超大文件与合集单独处理', () => {
  const large = 30 * 1024 ** 2;
  const input = [...Array.from({ length: 25 }, (_, i) => file(i + '.txt')), file('大.pdf', large), file('大2.pdf', large),
    file('超大.pdf', large * 3), file('合集.ZIP'), file('a/同名.epub'), file('b/同名.epub'), file('集.rar')];
  const batches = [...folderBatches(input)];
  assert.deepEqual(batches.flat(), input);
  for (const batch of batches) {
    assert.ok(batch.length <= 12);
    assert.equal(new Set(batch.map(item => item.name)).size, batch.length);
    if (batch.length > 1) {
      assert.ok(batch.reduce((sum, item) => sum + item.size, 0) <= 48 * 1024 ** 2);
      assert.ok(!batch.some(item => /\.(?:zip|rar)$/iu.test(item.name)));
    }
  }
});

test('停止后保留已处理进度，接着导入剩余文件，包含展开合集时按输入文件数结算', async () => {
  const controller = new AbortController();
  const input = files(['a.txt', 'b.mobi', 'c.epub', 'd.rar']);
  const processed = [];
  let refreshes = 0;
  const onFinish = async () => { refreshes++; };
  const first = await importFolder(input, { signal: controller.signal, onFinish,
    importBatch: async (batch, { signal, onProgress }) => {
      assert.equal(signal, controller.signal);
      processed.push(batch[0]);
      onProgress({ current: 1, total: batch.length, name: batch[0].name });
      controller.abort();
      return { ...counter(1), processed: 1 };
    } });
  assert.equal(refreshes, 1);
  assert.equal(first.processed, 1);
  const second = await importFolder(input, { signal: new AbortController().signal, onFinish, importBatch: async batch => {
    processed.push(...batch);
    return batch[0].name === 'd.rar' ? { added: 26, skipped: 2, failures: [{ name: '坏.doc', reason: '无效' }] } : counter(batch.length);
  } }, first);
  assert.equal(refreshes, 2);
  assert.equal(second.processed, 4);
  assert.equal(second.added, 29);
  assert.equal(second.skipped, 2);
  assert.deepEqual([...second.retry], [input[3]]);
  assert.equal(first.failures.length, 0);
  assert.deepEqual(processed, input);
});

test('同名文件失败重试选择正确目录，异常仍会结束并刷新', async () => {
  const input = files(['a/书.epub', 'b/书.epub', 'c/书.epub']);
  let refreshed = false;
  const report = await importFolder(input, { signal: new AbortController().signal,
    importBatch: async ([item]) => {
      if (item === input[0]) return counter(1);
      if (item === input[1]) return { failures: [{ name: '书.epub', reason: '错误' }] };
      throw new Error('磁盘未就绪');
    }, onFinish: () => { refreshed = true; } });
  assert.ok(refreshed);
  assert.equal(report.processed, 2);
  assert.equal(report.error, '磁盘未就绪');
  assert.deepEqual([...report.retry], [input[1]]);
  assert.equal(report.failures[0].path, input[1].webkitRelativePath);
});

test('预览五千余文件只绘制一页，切换格式、搜索、导入和重试保留原 File 对象', async t => {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const previous = globalThis.document;
  globalThis.document = document;
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
  const calls = [];
  let finishes = 0;
  const importer = createFolderImport({ state: { books: [] }, application: document.querySelector('main'),
    onFinish: () => { finishes++; },
    importBatch: async batch => {
      calls.push(batch);
      return calls.length <= 2 ? { failures: [{ name: batch[0].name, reason: '格式错误 <img>' }] } : counter(batch.length);
    } });
  const d = document.querySelector('dialog');
  d.showModal = () => { d.open = true; };
  d.close = () => { d.open = false; d.dispatchEvent(new window.Event('close')); };
  const input = Array.from({ length: 1750 }, (_, i) => files(['epub', 'azw3', 'mobi'].map(ext => '书库/第' + i + '册.' + ext))).flat();
  importer.open(input);
  assert.equal(d.querySelectorAll('.fi-row').length, 36);
  assert.equal(d.querySelectorAll('.fi-format[aria-pressed="true"]').length, 36);
  d.querySelector('[aria-label="下一页"]').click();
  assert.equal(d.querySelector('.fi-file strong').textContent, '第36册');
  const search = d.querySelector('input[type=search]');
  search.value = '第100册';
  search.dispatchEvent(new window.Event('input'));
  assert.equal(d.querySelectorAll('.fi-row').length, 1);
  d.querySelector('[data-bulk=none]').click();
  assert.equal(d.querySelector('#folder-import-start').disabled, true);
  d.querySelectorAll('.fi-format')[1].click();
  d.querySelector('#folder-import-start').click();
  async function waitReport() {
    for (let i = 0; i < 50 && d.dataset.phase !== 'report'; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(d.dataset.phase, 'report');
  }
  await waitReport();
  assert.equal(d.querySelector('li img'), null);
  assert.equal(calls[0].length, 1);
  assert.equal(calls[0][0], input[301]);
  Array.from(d.querySelectorAll('footer button')).find(item => item.textContent === '重试失败文件').click();
  await waitReport();
  assert.equal(calls[1][0], input[301]);
  assert.equal(finishes, 2);
  Array.from(d.querySelectorAll('footer button')).find(item => item.textContent === '改选其他格式').click();
  assert.equal(d.dataset.phase, 'preview');
  assert.equal(calls.length, 2);
  assert.equal(d.querySelectorAll('.fi-row').length, 1);
  assert.deepEqual(Array.from(d.querySelectorAll('.fi-format'), element => element.textContent), ['EPUB', 'MOBI']);
  d.querySelector('#folder-import-start').click();
  await waitReport();
  assert.equal(calls[2][0], input[300]);
  assert.equal(finishes, 3);
  d.querySelector('footer .primary').click();
  assert.equal(d.children.length, 0);
  importer.destroy();
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(document.querySelector('input[type=file]'), null);
});

test('对话框中停止保留已完成结果，继续导入不重复处理前一批', async t => {
  const { window, document } = parseHTML('<html><body><main></main></body></html>');
  const previous = globalThis.document;
  globalThis.document = document;
  t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
  const calls = [];
  const importer = createFolderImport({ state: { books: [] }, application: document.querySelector('main'),
    importBatch: async (batch, { signal }) => {
      calls.push(batch);
      if (calls.length > 1) return counter(batch.length);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { ...counter(1), processed: 1 };
    } });
  const d = document.querySelector('dialog');
  d.showModal = () => { d.open = true; };
  d.close = () => { d.open = false; d.dispatchEvent(new window.Event('close')); };
  const input = files(['1.epub', '2.txt', '3.pdf']);
  importer.open(input);
  d.querySelector('#folder-import-start').click();
  const escape = new window.Event('cancel', { cancelable: true });
  d.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.ok(d.querySelector('.fi-stop').disabled);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(d.textContent.includes('还有 2 个文件未处理'));
  Array.from(d.querySelectorAll('footer button')).find(item => item.textContent === '继续剩余文件').click();
  for (let i = 0; i < 50 && d.dataset.phase !== 'report'; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(calls[1], input.slice(1));
  assert.ok(d.textContent.includes('已导入 3 本'));
  importer.destroy();
});
