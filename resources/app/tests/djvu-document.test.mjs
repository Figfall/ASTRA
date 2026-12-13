import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { djvuToPdf, readDjvu } from '../renderer/djvu-document.mjs';
import { documentFormat, documentFormatLabel } from '../renderer/document-formats.mjs';
import { openDocument } from '../renderer/document.mjs';

const fixture = new URL('./fixtures/djvu/deutsch.djvu', import.meta.url);
const withFixture = { skip: !fs.existsSync(fixture) && '未提供可选测试样本 tests/fixtures/djvu/deutsch.djvu' };

test('DjVu 解码两页图像并保留文本层', withFixture, async () => {
  const { pages, texts } = await readDjvu(fs.readFileSync(fixture));
  assert.equal(pages.length, 2);
  assert.equal(texts.length, 2);
  assert.match(texts[0], /Fachtagung/u);
  assert.ok(texts[0].length > 1000);
  for (const page of pages) {
    assert.deepEqual([...page.bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.ok(page.width > 0 && page.height > 0 && page.dpi > 0);
  }
});

test('无效 DjVu 与 AZW／PRC 映射和错误路径明确', async () => {
  await assert.rejects(async () => readDjvu(Buffer.from('not djvu')), /有效的 DjVu/u);
  assert.equal(documentFormat('book.azw'), 'azw');
  assert.equal(documentFormat('book.prc'), 'prc');
  assert.equal(documentFormatLabel('book.djvu'), 'DjVu');
  await assert.rejects(async () => openDocument('bad.azw', Buffer.from('bad')), /有效的 MOBI/u);
  await assert.rejects(async () => openDocument('bad.prc', Buffer.from('bad')), /有效的 MOBI/u);
});

test('DjVu 原页复用不透明像素，并为透明像素或直接转换失败保留 PNG 路径', withFixture, async t => {
  const image = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const source = fs.readFileSync(fixture);
  const width = 64, height = 96;
  const state = { alpha: 255, rejectDirect: false, rejectBitmap: false, pngCalls: 0, directWrites: 0, sources: [], resets: 0 };
  class ImageData {
    constructor() {
      this.colorSpace = 'srgb';
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4).fill(255);
      this.data[3] = state.alpha;
    }
  }
  const globals = {
    self: globalThis,
    ImageData,
    OffscreenCanvas: class {
      getContext() { return { putImageData() {} }; }
      async convertToBlob() { state.pngCalls++; return new Blob(); }
    },
    async createImageBitmap(input) {
      const raw = input instanceof ImageData;
      state.sources.push(raw ? 'raw' : 'png');
      if (raw && state.rejectBitmap) throw new Error('Direct image conversion unavailable');
      return { width, height, close() {} };
    },
    document: {
      createElement() {
        return { getContext: () => ({
          fillRect() {},
          drawImage() {},
          putImageData(pixels) {
            assert.ok(pixels instanceof ImageData);
            state.directWrites++;
            if (state.rejectDirect) throw new Error('Direct canvas write unavailable');
          },
        }),
          toDataURL: () => `data:image/jpeg;base64,${image.toString('base64')}` };
      },
    },
  };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
    const { default: DjVuDocument } = await import('../renderer/vendor/djvu/DjVuDocument.js');
    t.mock.method(DjVuDocument.prototype, 'getPagesQuantity', () => 1);
    t.mock.method(DjVuDocument.prototype, 'getPage', async () => ({
      getText: () => '原页文本',
      getImageData: () => new ImageData(),
      getDpi: () => 96,
      reset: () => { state.resets++; },
    }));
    const opaque = await djvuToPdf(source);
    assert.deepEqual(opaque.texts, ['原页文本']);
    assert.equal(state.directWrites, 1);
    assert.deepEqual(state.sources.splice(0), []);
    assert.equal(state.pngCalls, 0);

    state.rejectDirect = true;
    assert.deepEqual(await djvuToPdf(source), opaque);
    assert.equal(state.directWrites, 2);
    assert.deepEqual(state.sources.splice(0), ['raw']);
    assert.equal(state.pngCalls, 0);

    state.alpha = 128;
    assert.deepEqual(await djvuToPdf(source), opaque);
    assert.deepEqual(state.sources.splice(0), ['png']);
    assert.equal(state.directWrites, 2);

    state.alpha = 255;
    state.rejectBitmap = true;
    assert.deepEqual(await djvuToPdf(source), opaque);
    assert.deepEqual(state.sources, ['raw', 'png']);
    assert.equal(state.pngCalls, 2);
    assert.equal(state.directWrites, 3);
    assert.equal(state.resets, 4);
  } finally {
    for (const [key, property] of previous) {
      if (property) Object.defineProperty(globalThis, key, property);
      else delete globalThis[key];
    }
  }
});
