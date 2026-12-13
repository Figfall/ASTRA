import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { openDocxDocument } from '../renderer/archive-documents.mjs';
import { newBook } from '../renderer/library.mjs';

const require = createRequire(import.meta.url);
const { DOMParser: XmlParser } = require('@xmldom/xmldom');
globalThis.DOMParser = class {
  parseFromString(source, mime) { return new XmlParser().parseFromString(source, mime); }
};
const text = value => strToU8(value);
const archive = files => zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name, text(value)])));

test('DOCX 缺少核心标题时使用可读文件名', () => {
  const bytes = archive({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>没有核心标题也能读取正文。</w:t></w:r></w:p></w:body></w:document>',
  });
  const document = openDocxDocument(bytes);
  assert.equal(document.title, '');
  assert.equal(newBook('无标题书籍.docx', document, bytes.length).title, '无标题书籍');
});

test('DOCX 正文解析省去未使用的无压缩附件复制并保留归档校验', async () => {
  const body = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>附件中的扫描原页不属于正文。</w:t></w:r></w:p></w:body></w:document>';
  const attachment = new Uint8Array(16 * 1024).fill(5);
  const input = zipSync({
    '[Content_Types].xml': text('<Types/>'),
    'word/document.xml': text(body),
    'word/media/scan.png': [attachment, { level: 0 }],
    'word/embeddings/source.bin': [attachment, { level: 0 }],
    'word/media/compressed.bin': [attachment, { level: 6 }],
  });
  let storedPayloadReads = 0;
  class ObservedInput extends Uint8Array {
    subarray(start, end) {
      const view = super.subarray(start, end);
      if (view.length === attachment.length) storedPayloadReads++;
      return view;
    }
  }
  const document = openDocxDocument(new ObservedInput(input));
  try {
    assert.equal((await document.layout(1)).text, '附件中的扫描原页不属于正文。');
    assert.equal(storedPayloadReads, 0);
  } finally {
    await document.close();
  }

  function mutateEntry(name, edit) {
    const invalid = input.slice();
    const view = new DataView(invalid.buffer);
    let offset = view.getUint32(invalid.length - 6, true);
    while (view.getUint32(offset, true) === 0x02014b50) {
      const nameLength = view.getUint16(offset + 28, true);
      const entryName = new TextDecoder().decode(invalid.subarray(offset + 46, offset + 46 + nameLength));
      if (entryName === name) {
        edit(view, offset);
        return invalid;
      }
      offset += 46 + nameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    }
    throw new Error('Missing test attachment');
  }
  const oversized = mutateEntry('word/media/scan.png', (view, offset) => {
    view.setUint32(offset + 24, 512 * 1024 * 1024 + 1, true);
  });
  const unsupported = mutateEntry('word/embeddings/source.bin', (view, offset) => {
    view.setUint16(offset + 10, 99, true);
  });
  const corrupt = mutateEntry('word/media/compressed.bin', (view, offset) => {
    const header = view.getUint32(offset + 42, true);
    const data = header + 30 + view.getUint16(header + 26, true) + view.getUint16(header + 28, true);
    view.setUint8(data, 0x07);
  });
  assert.throws(() => openDocxDocument(oversized), /超出读取上限/u);
  for (const invalid of [unsupported, corrupt]) {
    assert.throws(() => openDocxDocument(invalid), /损坏、已加密或格式无效/u);
  }
});
