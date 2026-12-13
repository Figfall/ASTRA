import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { decompressPalmDoc, openMobiDocument, readMobiSource } from '../renderer/mobi-document.mjs';
import { createHuffCdicDecoder } from '../renderer/huff-cdic.mjs';
import './pdfjs-compat.mjs';

const require = createRequire(import.meta.url);
const { DOMParser: XmlParser } = require('@xmldom/xmldom');
globalThis.DOMParser = class {
  parseFromString(source, mime) {
    return new XmlParser().parseFromString(source, mime === 'text/html' ? 'application/xhtml+xml' : mime);
  }
};

function exth(entries) {
  const records = entries.map(([type, value]) => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    const record = Buffer.alloc(8 + data.length);
    record.writeUInt32BE(type, 0);
    record.writeUInt32BE(record.length, 4);
    data.copy(record, 8);
    return record;
  });
  const body = Buffer.concat(records);
  const header = Buffer.alloc(12);
  header.write('EXTH', 0, 'ascii');
  header.writeUInt32BE(12 + body.length, 4);
  header.writeUInt32BE(records.length, 8);
  return Buffer.concat([header, body]);
}

function header({ title, textLength, textRecords, compression = 1, version = 6, firstImage = 0xffffffff,
  extraFlags = 0, encryption = 0, boundary, coverOffset, huffIndex = 0, huffCount = 0 }) {
  const entries = [[503, title]];
  if (boundary !== undefined) {
    const value = Buffer.alloc(4);
    value.writeUInt32BE(boundary);
    entries.push([121, value]);
  }
  if (coverOffset !== undefined) {
    const value = Buffer.alloc(4);
    value.writeUInt32BE(coverOffset);
    entries.push([201, value]);
  }
  const metadata = exth(entries);
  const name = Buffer.from(title);
  const fullNameOffset = 16 + 232 + metadata.length;
  const record = Buffer.alloc(fullNameOffset + name.length);
  record.writeUInt16BE(compression, 0);
  record.writeUInt32BE(textLength, 4);
  record.writeUInt16BE(textRecords, 8);
  record.writeUInt16BE(4096, 10);
  record.writeUInt16BE(encryption, 12);
  record.write('MOBI', 16, 'ascii');
  record.writeUInt32BE(232, 20);
  record.writeUInt32BE(version >= 8 ? 248 : 2, 24);
  record.writeUInt32BE(65001, 28);
  record.writeUInt32BE(version, 36);
  record.writeUInt32BE(fullNameOffset, 84);
  record.writeUInt32BE(name.length, 88);
  record.writeUInt32BE(firstImage, 108);
  record.writeUInt32BE(huffIndex, 112);
  record.writeUInt32BE(huffCount, 116);
  record.writeUInt32BE(0x40, 128);
  record.writeUInt16BE(version >= 8 ? 0 : 1, 192);
  record.writeUInt32BE(extraFlags, 240);
  metadata.copy(record, 16 + 232);
  name.copy(record, fullNameOffset);
  return record;
}

function compressed(bytes) {
  const output = [];
  for (let offset = 0; offset < bytes.length; offset += 8) {
    const part = bytes.subarray(offset, Math.min(offset + 8, bytes.length));
    output.push(part.length, ...part);
  }
  return Buffer.from(output);
}

function palmDatabase(records, name = 'ASTRA 测试书') {
  const start = 78 + records.length * 8 + 2;
  const database = Buffer.alloc(start);
  Buffer.from(name).subarray(0, 31).copy(database, 0);
  database.write('BOOKMOBI', 60, 'ascii');
  database.writeUInt16BE(records.length, 76);
  let offset = start;
  records.forEach((record, index) => {
    database.writeUInt32BE(offset, 78 + index * 8);
    offset += record.length;
  });
  return Buffer.concat([database, ...records]);
}

function huffCdicRecords(phrases) {
  const huff = Buffer.alloc(0x418 + 64 * 4);
  huff.write('HUFF', 0, 'ascii');
  huff.writeUInt32BE(0x18, 4);
  huff.writeUInt32BE(0x18, 8);
  huff.writeUInt32BE(0x418, 12);
  for (let index = 0; index < 256; index++) huff.writeUInt32BE(0x00ff88, 0x18 + index * 4);

  const bits = Math.max(0, Math.ceil(Math.log2(phrases.length)));
  const offsets = [];
  let relative = phrases.length * 2;
  for (const phrase of phrases) {
    offsets.push(relative);
    relative += 2 + phrase.data.length;
  }
  const cdic = Buffer.alloc(16 + relative);
  cdic.write('CDIC', 0, 'ascii');
  cdic.writeUInt32BE(0x10, 4);
  cdic.writeUInt32BE(phrases.length, 8);
  cdic.writeUInt32BE(bits, 12);
  phrases.forEach((phrase, index) => {
    cdic.writeUInt16BE(offsets[index], 16 + index * 2);
    cdic.writeUInt16BE((phrase.literal ? 0x8000 : 0) | phrase.data.length, 16 + offsets[index]);
    phrase.data.copy(cdic, 18 + offsets[index]);
  });
  return [huff, cdic];
}

function fixture({ title = 'MOBI 测试书', html = '<html><body><h1>第一章</h1><p>正文。</p></body></html>',
  compression = 1, version = 6, extraFlags = 0, trailing = Buffer.alloc(0), encryption = 0, cover = false } = {}) {
  const source = Buffer.from(html);
  const huff = compression === 17480;
  const plainRecords = [];
  for (let offset = 0; offset < source.length; offset += 4096) plainRecords.push(source.subarray(offset, offset + 4096));
  if (!plainRecords.length) plainRecords.push(Buffer.alloc(0));
  const textRecords = huff ? [Buffer.from([0xff])] : plainRecords.map(record => Buffer.concat([
    compression === 2 ? compressed(record) : record, trailing,
  ]));
  const firstImage = cover ? 1 + textRecords.length + (huff ? 2 : 0) : 0xffffffff;
  const records = [header({ title, textLength: source.length, textRecords: textRecords.length,
    compression, version, firstImage, extraFlags, encryption, coverOffset: cover ? 0 : undefined,
    huffIndex: huff ? textRecords.length + 1 : 0, huffCount: huff ? 2 : 0 }), ...textRecords];
  if (huff) records.push(...huffCdicRecords([{ data: source, literal: true }]));
  if (cover) records.push(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return palmDatabase(records, title);
}

async function readAll(document) {
  const pages = [];
  for (let page = 1; page <= document.pageCount; page++) pages.push((await document.layout(page)).text);
  return pages.join('\n');
}

test('PalmDOC 解码支持字面量、回引和空格压缩', () => {
  assert.deepEqual(Buffer.from(decompressPalmDoc(Uint8Array.from([3, 97, 98, 99, 0x80, 0x18, 0xc1]))), Buffer.from('abcabc A'));
});

test('PalmDOC 扩容时保留重叠回引、输入切片和独立的输出范围', () => {
  const repeats = 2000;
  const framed = new Uint8Array(3 + repeats * 2);
  framed[1] = 0x41;
  for (let index = 0; index < repeats; index++) {
    framed[2 + index * 2] = 0x80;
    framed[3 + index * 2] = 0x0f;
  }
  const input = new DataView(framed.buffer, 1, framed.length - 2);
  const decoded = decompressPalmDoc(input);
  framed.fill(0);
  assert.deepEqual(decoded, new Uint8Array(1 + repeats * 10).fill(0x41));
  assert.equal(decoded.byteOffset, 0);
  assert.equal(decoded.buffer.byteLength, decoded.byteLength);
  assert.throws(() => decompressPalmDoc(Uint8Array.of(0x41, 0x80)), /压缩数据不完整/u);
  assert.throws(() => decompressPalmDoc(Uint8Array.of(0x41, 0x80, 0x07)), /回引位置无效/u);
});

test('MOBI 读取标题、中文章节、分页标记和封面', async () => {
  const bytes = fixture({
    title: '烟与镜',
    html: '<html><body><h1 id="start">第一章</h1><p>MOBI 中文正文。</p><mbp:pagebreak/><h2>第二节</h2><p>后续内容。</p></body></html>',
    cover: true,
  });
  const document = openMobiDocument(bytes);
  assert.equal(document.format, 'mobi');
  assert.equal(document.title, '烟与镜');
  const body = await readAll(document);
  assert.match(body, /MOBI 中文正文。[\s\S]*后续内容。/u);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level]), [['第一章', 1], ['第二节', 2]]);
  assert.match(await document.cover(), /^data:image\/jpeg;base64,/u);
});

test('AZW3 支持 PalmDOC 压缩并移除多字节与索引尾部数据', async () => {
  const bytes = fixture({
    title: '文城', version: 8, compression: 2, extraFlags: 3,
    trailing: Buffer.from([0, 0xde, 0xad, 0x83]),
    html: '<html><body><h1>第一章</h1><p>文城 PalmDOC 压缩中文正文。</p></body></html>',
  });
  const document = openMobiDocument(bytes, 'azw3');
  assert.equal(document.format, 'azw3');
  assert.equal(document.title, '文城');
  assert.match(await readAll(document), /文城 PalmDOC 压缩中文正文。/u);
});

test('双格式文件优先读取有效 BOUNDARY 后的 KF8 内容', () => {
  const oldHtml = Buffer.from('<html><body>旧版正文</body></html>');
  const newHtml = Buffer.from('<html><body><h1>新版</h1><p>KF8 正文</p></body></html>');
  const records = [
    header({ title: '旧版', textLength: oldHtml.length, textRecords: 1, boundary: 2 }), oldHtml,
    Buffer.from('BOUNDARY'),
    header({ title: '新版', textLength: newHtml.length, textRecords: 1, version: 8 }), newHtml,
  ];
  const parsed = readMobiSource(palmDatabase(records));
  assert.equal(parsed.version, 8);
  assert.equal(parsed.title, '新版');
  assert.match(parsed.source, /KF8 正文/u);
  assert.doesNotMatch(parsed.source, /旧版正文/u);
});

test('KF8 按 FDST 排除样式流并清理营销式长标题', () => {
  const html = Buffer.from('<html><body><h1>正文</h1><p>只读取 HTML 流。</p></body></html>');
  const css = Buffer.from('body { color: red; }');
  const heading = header({
    title: '文城（《活着》作者余华时隔8年，全新长篇重磅归来。关于一个人和他一生的寻找，以及一群人和一个汹涌的年代。）',
    textLength: html.length + css.length, textRecords: 1, version: 8,
  });
  heading.writeUInt32BE(2, 192);
  heading.writeUInt32BE(1, 196);
  const fdst = Buffer.alloc(20);
  fdst.write('FDST', 0, 'ascii');
  fdst.writeUInt32BE(12, 4);
  fdst.writeUInt32BE(1, 8);
  fdst.writeUInt32BE(0, 12);
  fdst.writeUInt32BE(html.length, 16);
  const parsed = readMobiSource(palmDatabase([heading, Buffer.concat([html, css]), fdst]));
  assert.equal(parsed.source, html.toString());
  assert.doesNotMatch(parsed.source, /color: red/u);
  assert.equal(parsed.title, '文城');
});

test('HUFF/CDIC 通过统一入口读取完整 AZW3 正文', async () => {
  const document = openMobiDocument(fixture({
    title: '始于极限', version: 8, compression: 17480,
    html: '<html><body><h1>第一章</h1><p>HUFF/CDIC 中文正文。</p></body></html>',
  }), 'azw3');
  assert.equal(document.format, 'azw3');
  assert.equal(document.title, '始于极限');
  assert.match(await readAll(document), /HUFF\/CDIC 中文正文。/u);
});

test('HUFF/CDIC 展开递归短语并拒绝循环与损坏字典', () => {
  const [huff, cdic] = huffCdicRecords([
    { data: Buffer.from('A'), literal: true },
    { data: Buffer.from('B'), literal: true },
    { data: Buffer.from([0xff, 0xfe]), literal: false },
  ]);
  const decode = createHuffCdicDecoder(huff, [cdic]);
  assert.equal(Buffer.from(decode(Uint8Array.from([0xfd]))).toString(), 'AB');
  const corrupt = Buffer.from(cdic);
  corrupt.writeUInt16BE(0x7fff, 16);
  assert.throws(() => createHuffCdicDecoder(huff, [corrupt]), /边界|完整/u);
  const [cycleHuff, cycleCdic] = huffCdicRecords([{ data: Buffer.from([0xff]), literal: false }]);
  const decodeCycle = createHuffCdicDecoder(cycleHuff, [cycleCdic]);
  assert.throws(() => decodeCycle(Uint8Array.from([0xff])), /循环/u);
});

test('HUFF/CDIC 在非字节对齐的边界连续读取码字', () => {
  const [huff, cdic] = huffCdicRecords([...'ABCDEFGH'].map(letter => ({ data: Buffer.from(letter), literal: true })));
  for (let index = 0; index < 256; index++) huff.writeUInt32BE(0x0783, 0x18 + index * 4);
  const decode = createHuffCdicDecoder(huff, [cdic]);
  assert.equal(Buffer.from(decode(Uint8Array.of(250, 198, 136, 10, 111, 89))).toString(), 'ABCDEFGHHFDBACEG');
});

test('HUFF/CDIC 在扩展查表中读取 32 位无符号码，并拒绝非法边界', () => {
  const [huff, cdic] = huffCdicRecords([{ data: Buffer.from('A'), literal: true }]);
  for (let index = 0; index < 256; index++) huff.writeUInt32BE(8, 0x18 + index * 4);
  for (let length = 8; length < 32; length++) huff.writeUInt32BE(0xffffffff, 0x418 + (length - 1) * 8);
  const maximum = 0x418 + 31 * 8 + 4;
  huff.writeUInt32BE(0xffffffff, maximum);
  const data = new Uint8Array(8).fill(0xff);
  assert.equal(Buffer.from(createHuffCdicDecoder(huff, [cdic])(data)).toString(), 'AA');

  huff.writeUInt32BE(0, maximum);
  assert.throws(() => createHuffCdicDecoder(huff, [cdic])(data), /索引越界/u);
  huff.writeUInt32BE(0xffffffff, maximum - 4);
  assert.throws(() => createHuffCdicDecoder(huff, [cdic])(new Uint8Array(4)), /码值超出/u);
});

test('纯图片 MOBI 和 KF8 依正文引用顺序读取资源并保留封面', async () => {
  const { openMobiImageDocument } = await import('../renderer/mobi-document.mjs');
  const first = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const second = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const [format, version, references] of [
    ['mobi', 6, '<img recindex="00002"/><mbp:pagebreak/><img recindex="00001"/>'],
    ['azw3', 8, '<img src="kindle:embed:0002?mime=image/png"/><div id="reg-1-magTargetParent"><img src="kindle:embed:0002"/></div><img src="kindle:embed:0001"/>'],
  ]) {
    const source = Buffer.from('<html><head><img recindex="00001"/></head><body>' + references +
      '<img src="https://example.invalid/missing.png"/><img recindex="00009"/></body></html>');
    const bytes = palmDatabase([header({ title:'影印书', version, textLength:source.length, textRecords:1,
      firstImage:2, coverOffset:0 }), source, first, second]);
    assert.throws(() => openMobiDocument(bytes, format), /没有可读取的正文内容/u);
    const images = openMobiImageDocument(bytes, format);
    assert.equal(images.title, '影印书');
    assert.equal(images.format, format);
    assert.equal(images.pageCount, 2);
    assert.deepEqual(images.pages.map(image => Buffer.from(image.bytes)), [second, first]);
    assert.deepEqual(images.pages.map(image => image.name), ['page-1.png', 'page-2.jpg']);
    assert.equal(await images.cover(), 'data:image/jpeg;base64,' + first.toString('base64'));
  }
});

test('只在内嵌大图主导时切换，并把原有少量文字关联到图片页', async () => {
  const { openMobiImageDocument } = await import('../renderer/mobi-document.mjs');
  const graphics = Array.from({ length: 30 }, (_, i) => {
    const bytes = Buffer.alloc(4096, i);
    bytes.set([0xff, 0xd8, 0xff, 0xd9]);
    return bytes;
  });
  const pictureTags = graphics.map((_, i) => '<p><img recindex="' + (i + 1) + '"/></p>').join('');
  const book = (before, after) => {
    const source = Buffer.from('<html><body><p>' + before + '</p>' + pictureTags + '<p>' + after + '</p></body></html>');
    return palmDatabase([header({ title:'图文书', textLength:source.length, textRecords:1, firstImage:2 }),
      source, ...graphics]);
  };
  const dominant = openMobiImageDocument(book('原有题记', '原有版权信息'), 'mobi', { onlyIfDominant: true });
  assert.equal(dominant.pageCount, 30);
  assert.equal(dominant.texts.length, 30);
  assert.equal(dominant.texts[0], '原有题记');
  assert.equal(dominant.texts[29], '原有版权信息');
  assert.equal(dominant.texts[10], '');
  const illustratedText = '这是有多幅插图的正文，图像不应替代故事内容。'.repeat(60);
  assert.equal(openMobiImageDocument(book(illustratedText, ''), 'mobi', { onlyIfDominant: true }), null);
});

test('几乎全是较大图像的书保留更多源文字，普通图文书保持文字入口', async () => {
  const { openMobiImageDocument } = await import('../renderer/mobi-document.mjs');
  const graphics = Array.from({ length: 105 }, (_, i) => {
    const bytes = Buffer.alloc(4096, i);
    bytes.set([0xff, 0xd8, 0xff, 0xd9]);
    return bytes;
  });
  const blocks = graphics.map((_, index) => '<img recindex="' + (index + 1) + '"/>').join('');
  function book(count) {
    const source = Buffer.from('<html><body>' + '原书片段'.repeat(count) + blocks + '</body></html>');
    return palmDatabase([header({ title:'图文书', textLength:source.length, textRecords:1, firstImage:2 }),
      source, ...graphics]);
  }
  const imageBook = openMobiImageDocument(book(600), 'mobi', { onlyIfDominant: true });
  assert.equal(imageBook.pageCount, 105);
  assert.equal(imageBook.texts[0], '原书片段'.repeat(600));
  assert.equal(openMobiImageDocument(book(1600), 'mobi', { onlyIfDominant: true }), null);
});

test('统一打开 Kindle 文档时复用正文和原页探测的解析结果', async t => {
  const { openDocument } = await import('../renderer/document.mjs');
  const parses = t.mock.method(globalThis.DOMParser.prototype, 'parseFromString');
  const image = readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const imageTag = '<img recindex="1"/>';
  function book(content, formatVersion) {
    const source = Buffer.from('<html><body>' + content + imageTag + '</body></html>');
    return palmDatabase([header({ title: '统一读取', textLength: source.length, textRecords: 1,
      version: formatVersion, firstImage: 2 }), source, image, Buffer.alloc(512 * 1024)]);
  }

  const text = await openDocument('图文.mobi', book('<p>独立正文</p>', 6));
  assert.equal(text.kind, 'text');
  assert.equal((await text.layout(1)).text, '独立正文');
  assert.equal(parses.mock.callCount(), 1);
  await text.close();

  const scanned = await openDocument('影印.azw3', book('', 8));
  try {
    assert.equal(scanned.kind, 'pdf');
    assert.equal(scanned.pageCount, 1);
    assert.deepEqual(await scanned.displaySize(1, 64), { width: 64, height: 96 });
    assert.equal(parses.mock.callCount(), 2);
  } finally {
    await scanned.close();
  }
});

test('DRM 和损坏文件返回明确错误', () => {
  assert.throws(() => readMobiSource(fixture({ encryption: 2 })), /DRM/u);
  assert.throws(() => readMobiSource(Buffer.from('not a mobi')), /有效的 MOBI/u);
});
