import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { ChmFile } from '../node_modules/chmlib-ts/dist/index.js';
import { openChmDocument } from '../renderer/chm-document.mjs';
import { openDocument } from '../renderer/document.mjs';

const require = createRequire(import.meta.url);
const { parseHTML } = require('linkedom');
globalThis.DOMParser = class {
  parseFromString(source) { return parseHTML(source).document; }
};
const fixture = new URL('./fixtures/chm/topics.chm', import.meta.url);

test('真实 CHM 读取系统标题、默认主题、正文与目录，并复用已解压的块', { skip: !fs.existsSync(fixture) && '未提供可选测试样本 tests/fixtures/chm/topics.chm' }, async t => {
  const decompress = t.mock.method(ChmFile.prototype, 'decompressOneBlock');
  const document = await openDocument('topics.chm', fs.readFileSync(fixture));
  assert.equal(document.format, 'chm');
  assert.equal(document.title, 'Innovasys RealWorld');
  assert.ok(document.pageCount > 10);
  const first = await document.layout(1);
  assert.match(first.text, /Welcome to Innovasys RealWorld/u);
  assert.match(first.text, /HelpStudio/u);
  const outline = await document.outline();
  assert.ok(outline.length > 0);
  assert.ok(decompress.mock.callCount() > 0 && decompress.mock.callCount() < 34);
  await document.close();
});

test('无效 CHM 返回明确错误', async () => {
  await assert.rejects(async () => openChmDocument(Buffer.from('not chm')), /CHM|chm|ITSF|signature|header/iu);
});
