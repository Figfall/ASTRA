import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { cbzToPdf, rasterize } from '../renderer/cbz-document.mjs';
import { openDocument } from '../renderer/document.mjs';
import './pdfjs-compat.mjs';

const text = value => strToU8(value);
const archive = files => zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name,
  value instanceof Uint8Array ? value : text(value)])));

test('CBZ 按自然页码生成正确尺寸的原页文档', async () => {
  const first = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const second = fs.readFileSync(new URL('./fixtures/cbz/page2.jpg', import.meta.url));
  const tenth = fs.readFileSync(new URL('./fixtures/cbz/page10.jpg', import.meta.url));
  const bytes = archive({
    'page10.jpg': tenth,
    'page2.jpg': second,
    'page1.jpg': first,
    'notes.txt': 'not a page',
    '__MACOSX/._page3.jpg': first,
  });
  const pdf = await cbzToPdf(bytes);
  assert.equal(createHash('sha256').update(pdf).digest('hex'),
    '3a16c30e85b746f657c36be82b6f8a7dc999e5a462241e349a760b89c6305b0a');
  const boxes = [...Buffer.from(pdf).toString('latin1').matchAll(/\/MediaBox \[0 0 (\d+) (\d+)\]/gu)]
    .map(match => [Number(match[1]), Number(match[2])]);
  assert.deepEqual(boxes, [[64, 96], [80, 96], [100, 96]]);

  const document = await openDocument('漫画.cbz', bytes);
  assert.equal(document.format, 'cbz');
  assert.equal(document.kind, 'pdf');
  assert.equal(document.pageCount, 3);
  const size = await document.displaySize(1, 400);
  assert.equal(size.width, 400);
  assert.equal(size.height, 600);
  await document.close();
});

test('PDF 打开后原始输入视图仍可读取', async () => {
  const images = archive({ 'page1.jpg': fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url)) });
  const pdf = await cbzToPdf(images);
  const bytes = new Uint8Array(pdf.length + 2);
  bytes.set(pdf, 1);
  const view = bytes.subarray(1, -1);
  const document = await openDocument('漫画原图.pdf', view);
  try {
    assert.equal(document.pageCount, 1);
    assert.deepEqual(view, pdf);
  } finally { await document.close(); }
});

test('空 CBZ、无效压缩包和损坏 JPEG 返回明确错误', async () => {
  await assert.rejects(async () => cbzToPdf(archive({ 'notes.txt': 'empty' })), /没有可读取的图片/u);
  await assert.rejects(async () => cbzToPdf(text('not zip')), /CBZ.*(?:损坏|加密|无效)/u);
  await assert.rejects(async () => cbzToPdf(archive({ 'page1.jpg': text('broken') })), /JPEG 图片无效/u);
});

test('CBZ 大图使用 JPEG 字节，小图和不可用的 Blob 保留原编码和清理', async () => {
  const jpeg = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const jpegBlob = new Blob([jpeg], { type: 'image/jpeg' });
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  let sourceWidth;
  let blobResult;
  let calls;
  let canvas;
  const globals = {
    async createImageBitmap() {
      return { width: sourceWidth, height: 1000, close() { calls.push('close'); } };
    },
    document: {
      createElement() {
        canvas = {
          getContext: () => ({ fillRect() {}, drawImage() {} }),
          toBlob: blobResult === undefined ? undefined : function (callback, mime, quality) {
            assert.equal(mime, 'image/jpeg');
            assert.equal(quality, 0.92);
            calls.push('blob');
            if (blobResult instanceof Error) throw blobResult;
            queueMicrotask(() => {
              assert.equal(this.width, sourceWidth);
              assert.equal(this.height, 1000);
              callback(blobResult);
            });
          },
          toDataURL(mime, quality) {
            assert.equal(mime, 'image/jpeg');
            assert.equal(quality, 0.92);
            calls.push('data');
            return dataUrl;
          },
        };
        return canvas;
      },
    },
  };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
    for (const [width, blob, expectedCalls] of [
      [2000, jpegBlob, ['blob', 'close']],
      [1999, jpegBlob, ['data', 'close']],
      [2000, undefined, ['data', 'close']],
      [2000, null, ['blob', 'data', 'close']],
      [2000, new Blob([jpeg], { type: 'image/png' }), ['blob', 'data', 'close']],
      [2000, new Error('Encoder unavailable'), ['blob', 'data', 'close']],
    ]) {
      sourceWidth = width;
      blobResult = blob;
      calls = [];
      const page = await rasterize(new Uint8Array([0]), 'image/png');
      assert.deepEqual(page, { bytes: new Uint8Array(jpeg), width, height: 1000, components: 3 });
      assert.deepEqual(calls, expectedCalls);
      assert.equal(canvas.width, 0);
      assert.equal(canvas.height, 0);
    }
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test('CBZ 原页与混合转码在调用方改写输入后仍保留原始图片', async () => {
  const first = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const second = fs.readFileSync(new URL('./fixtures/cbz/page2.jpg', import.meta.url));
  const tenth = fs.readFileSync(new URL('./fixtures/cbz/page10.jpg', import.meta.url));
  const jpegOnly = zipSync({ 'page1.jpg': first, 'page2.jpg': second, 'page10.jpg': tenth }, { level: 0 });
  const direct = cbzToPdf(jpegOnly);
  jpegOnly.fill(0);
  assert.equal(createHash('sha256').update(await direct).digest('hex'),
    '3a16c30e85b746f657c36be82b6f8a7dc999e5a462241e349a760b89c6305b0a');

  const mixed = zipSync({ 'page1.jpg': first, 'page2.png': new Uint8Array([1, 2]), 'page3.jpg': second }, { level: 0 });
  const bitmap = { width: 64, height: 96, close() {} };
  const suspended = Promise.withResolvers();
  let pause = false;
  let started = false;
  const globals = {
    createImageBitmap() {
      started = true;
      return pause ? suspended.promise : Promise.resolve(bitmap);
    },
    document: {
      createElement() {
        return {
          getContext: () => ({ fillRect() {}, drawImage() {} }),
          toDataURL: () => 'data:image/jpeg;base64,' + first.toString('base64'),
        };
      },
    },
  };
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  try {
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
    const expected = await cbzToPdf(mixed);
    const framed = new Uint8Array(mixed.length + 2);
    framed.set(mixed, 1);
    pause = true;
    started = false;
    const pending = cbzToPdf(new DataView(framed.buffer, 1, mixed.length));
    assert.equal(started, true);
    framed.fill(0);
    suspended.resolve(bitmap);
    assert.deepEqual(await pending, expected);
  } finally {
    suspended.resolve(bitmap);
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
