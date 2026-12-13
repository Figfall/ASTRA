import test from 'node:test';
import assert from 'node:assert/strict';
import { ocrPagePositions } from '../renderer/ocr-page-positions.mjs';

const review = {
  imageWidth: 786,
  imageHeight: 958,
  lines: [
    { id: 'spine', text: '我弥留之际', source: 'ocr', engine: 'windows', x: 242, y: 218, width: 28, height: 142 },
    { id: 'front', text: '我弥留之际', source: 'ocr', engine: 'windows', x: 586, y: 368, width: 159, height: 54 },
    { id: 'latin', text: 'NTw', source: 'ocr', engine: 'windows', x: 42, y: 652, width: 13, height: 24 },
  ],
};

test('书脊竖排文字同时按字宽与总高度约束字号', () => {
  const model = ocrPagePositions(review);
  const [spine, front, latin] = model.rows;
  assert.equal(spine.direction, 'ttb');
  assert.ok(Math.abs(spine.runs[0].fontSize - Math.min(28 / 786, 142 / 958 / 5)) < 1e-12);
  assert.equal(front.direction, 'ltr');
  assert.equal(front.runs[0].fontSize, undefined);
  assert.equal(latin.direction, 'ltr');
  assert.equal(latin.runs[0].fontSize, undefined);
});

test('显式文字方向不被几何推断覆盖', () => {
  const explicit = ocrPagePositions({
    imageWidth: 100, imageHeight: 200,
    lines: [{ text: 'AB', direction: 'ltr', x: 1, y: 1, width: 10, height: 100 }],
  });
  assert.equal(explicit.rows[0].direction, 'ltr');
  assert.equal(explicit.rows[0].runs[0].fontSize, undefined);
});


test('竖排标题字号同时受识别框高度和字数约束', () => {
  const model = ocrPagePositions({
    imageWidth: 1000, imageHeight: 1000,
    lines: [{ text: '与男人结合', direction: 'ttb', x: 800, y: 500, width: 56.7, height: 130.7 }],
  });
  const fontSize = model.rows[0].runs[0].fontSize;
  assert.ok(Math.abs(fontSize - 130.7 / 1000 / 5) < 1e-12);
  assert.ok(fontSize < 56.7 / 1000, '异常宽的识别框不得把竖排文字放大到相邻行');
});


test('竖排字号修复使旧同版几何缓存失效', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../renderer/app.mjs', import.meta.url), 'utf8');
  assert.match(source, /ocr-positioned-v5/);
  assert.doesNotMatch(source, /ocr-positioned-v4/);
});
