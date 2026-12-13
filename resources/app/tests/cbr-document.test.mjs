import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import './pdfjs-compat.mjs';
import { storedRar } from './stored-rar.mjs';
import { cbrToPdf } from '../renderer/cbr-document.mjs';
import { openDocument } from '../renderer/document.mjs';

const wasm = fs.readFileSync(new URL('../renderer/vendor/unrar/js/unrar.wasm', import.meta.url));
globalThis.XMLHttpRequest = class {
  open(method, url) { this.url = url; }
  send() {
    try {
      const bytes = fs.readFileSync(new URL(this.url));
      this.status = 0;
      this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      this.onload?.();
    } catch (error) {
      this.onerror?.(error);
    }
  }
};

function comic() {
  return storedRar(['page10', 'page2', 'page1'].map(name => ({
    name: `漫画/${name}.jpg`,
    data: fs.readFileSync(new URL(`./fixtures/cbz/${name}.jpg`, import.meta.url)),
  })));
}

test('CBR 解码中文路径并按自然页码进入原页阅读器', async () => {
  const bytes = comic();
  const pdf = await cbrToPdf(bytes, { wasmBinary: wasm });
  const boxes = [...Buffer.from(pdf).toString('latin1').matchAll(/\/MediaBox \[0 0 (\d+) (\d+)\]/gu)]
    .map(match => [Number(match[1]), Number(match[2])]);
  assert.deepEqual(boxes, [[64, 96], [80, 96], [100, 96]]);
  const document = await openDocument('漫画.cbr', bytes);
  assert.equal(document.format, 'cbr');
  assert.equal(document.kind, 'pdf');
  assert.equal(document.pageCount, 3);
  const size = await document.displaySize(1, 400);
  assert.equal(size.width, 400);
  assert.equal(size.height, 600);
  await document.close();
});

test('非漫画 RAR 和损坏 CBR 返回明确错误', async () => {
  const textOnly = storedRar([{ name: '中文目录/说明.txt', data: Buffer.from('只有文本') }]);
  await assert.rejects(async () => cbrToPdf(textOnly, { wasmBinary: wasm }), /没有可读取的图片/u);
  await assert.rejects(async () => cbrToPdf(Buffer.from('not rar'), { wasmBinary: wasm }), /CBR/u);
});
