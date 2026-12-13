import test from 'node:test';
import assert from 'node:assert/strict';
import { createPdfRenderQueue } from '../renderer/pdf-render.mjs';
import { analyzePage, detectRepeatedFurniture, normalizeNativeItems, preparePdfFurniturePage, preparePdfTranslationPage } from '../renderer/layout.mjs';
import { acquireOcrEvidence } from '../renderer/ocr-acquisition.mjs';

test('同一 PDF 的 OCR 渲染保持串行', async () => {
  const queue = createPdfRenderQueue();
  const events = [];
  let active = 0;
  let maximum = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = (page, wait = false) => queue(async () => {
    events.push(`start-${page}`);
    active++;
    maximum = Math.max(maximum, active);
    if (wait) await gate;
    await new Promise(resolve => setImmediate(resolve));
    active--;
    events.push(`end-${page}`);
    return page;
  });
  const first = run(1, true);
  const second = run(2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['start-1']);
  release();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.equal(maximum, 1);
});

test('渲染失败后下一页仍可继续', async () => {
  const queue = createPdfRenderQueue();
  await assert.rejects(queue(async () => { throw new Error('模拟渲染失败'); }), /模拟渲染失败/u);
  assert.equal(await queue(async () => 2), 2);
});

test('整本翻译复用 PDF 阅读正文顺序和重复页眉处理', () => {
  const item = (str, x, y, width, size = 12) => ({
    str, dir: 'ltr', transform: [size, 0, 0, size, x, y], width, height: size, fontName: 'f1', hasEOL: true,
  });
  const options = { view: [0, 0, 600, 800], direction: 'horizontal', needsImageOcr: true };
  const pages = [1, 2, 3].map(number => [
    item('repeated chapter margin', 50, 780, 132, 9),
    item('First body paragraph ' + number, 60, 620, 150),
    item('Second body paragraph ' + number, 60, 585, 165),
    item('lower footnote text', 60, 90, 85, 8),
  ]);
  const layouts = pages.map((items, index) => analyzePage(index + 1, items, options));
  const prepared = pages.map((items, index) => preparePdfTranslationPage(index + 1, items, options));
  const margins = pages.map((items, index) => preparePdfFurniturePage(index + 1, items, options));
  const repeatedFurniture = detectRepeatedFurniture(layouts);
  assert.deepEqual(detectRepeatedFurniture(margins), repeatedFurniture);
  const expected = analyzePage(2, pages[1], { ...options, repeatedFurniture });
  assert.deepEqual(margins[1].layout({ repeatedFurniture }), expected);
  assert.deepEqual(detectRepeatedFurniture(margins), repeatedFurniture);
  const result = prepared[1].layout({ repeatedFurniture: detectRepeatedFurniture(prepared) });
  assert.deepEqual(result, { text: expected.text, needsImageOcr: expected.needsImageOcr });
  assert.match(result.text, /First body paragraph 2/u);
  assert.doesNotMatch(result.text, /repeated chapter margin/u);
});

test('PDF 双栏需要足够多的正文行支持，数字栏保持同行', () => {
  const item = (str, x, y, width) => ({ str, dir: 'ltr', transform: [12, 0, 0, 12, x, y], width, height: 12 });
  const leftText = 'The first column contains a complete running sentence.';
  const rightText = 'The second column also contains a running sentence.';
  const layout = (singleRows, right = rightText) => {
    const items = Array.from({ length: 18 }, (_, index) => {
      const y = 725 - 30 * index;
      const left = item(leftText, 22, y, 263);
      return index < singleRows ? [left] : [left, item(right, 304, y, 268)];
    }).flat();
    return analyzePage(1, items, { view: [0, 0, 595, 820], direction: 'horizontal' });
  };
  assert.ok(layout(7).lines.some(line => line.text === rightText));
  assert.ok(layout(8).lines.some(line => line.text.includes(leftText) && line.text.includes(rightText)));
  const numbers = '123456 234567 345678 456789';
  assert.ok(layout(0, numbers).lines.some(line => line.text.includes(leftText) && line.text.includes(numbers)));
});

test('PDF 正文规范化保留旋转坐标、重复字形索引和空格边界', () => {
  const item = { str: 'Converted\tline\n', transform: [0, 10, -10, 0, 40, 60], dir: 'ltr', width: 10, height: 10 };
  const runs = normalizeNativeItems([
    { type: 'beginMarkedContentProps', tag: 'Artifact', id: 'p1' },
    item, { ...item },
    { type: 'endMarkedContent' },
    { ...item, str: 'No  extra spacing' },
    { ...item, str: 'Printable ASCII' },
  ]);
  assert.deepEqual(runs[0].bounds, [31.8, 60, 42, 70]);
  assert.deepEqual(runs[0].sourceIndices, [1, 2]);
  assert.equal(runs[0].artifact, true);
  assert.equal(runs[0].markedContentId, 'p1');
  assert.deepEqual(runs.map(run => run.rawText), ['Converted line ', 'No extra spacing', 'Printable ASCII']);
});

test('只识别图片区域时跳过整页 PNG 编码', async () => {
  const options = {
    canvas: { width: 600, height: 800 },
    reading: true,
    recognize: async request => {
      images.push(request.image);
      return { lines: [] };
    },
    fullPageImage: () => {
      encodings++;
      return 'whole PNG';
    },
    renderCrop: async region => ({ image: 'cropped PNG', region, width: region.width, height: region.height, scaleX: 1, scaleY: 1 }),
  };
  const images = [];
  let encodings = 0;
  await acquireOcrEvidence({ ...options, supplementalRegions: [{ x: 20, y: 50, width: 200, height: 240 }] });
  assert.equal(encodings, 0);
  assert.deepEqual(images, ['cropped PNG']);
  await acquireOcrEvidence(options);
  assert.equal(encodings, 1);
  assert.deepEqual(images, ['cropped PNG', 'whole PNG']);
});

test('等待后台 PNG 编码后再把已编码图像发给 OCR', async () => {
  let complete;
  const image = new Promise(resolve => { complete = resolve; });
  const requests = [];
  const result = acquireOcrEvidence({
    canvas: { width: 600, height: 800 },
    reading: true,
    fullPageImage: () => image,
    recognize: request => {
      requests.push(request.image);
      return { lines: [] };
    },
  });
  await Promise.resolve();
  assert.deepEqual(requests, []);
  complete('encoded PNG');
  await result;
  assert.deepEqual(requests, ['encoded PNG']);
});

test('后台 PNG 等待期间取消会跳过 OCR 请求', async () => {
  const controller = new AbortController();
  let complete;
  const image = new Promise(resolve => { complete = resolve; });
  const cancellation = new Error('扫描已暂停');
  let requests = 0;
  const result = acquireOcrEvidence({
    canvas: { width: 600, height: 800 },
    reading: true, signal: controller.signal,
    fullPageImage: () => image,
    recognize: () => { requests++; return { lines: [] }; },
  });
  controller.abort(cancellation);
  complete('encoded PNG');
  await assert.rejects(result, error => error === cancellation);
  assert.equal(requests, 0);
});
