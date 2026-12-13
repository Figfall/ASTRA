import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { openDocument } from '../renderer/document.mjs';
import { openDocxDocument, openEpubDocument } from '../renderer/archive-documents.mjs';
import { firstElement, markupContent, openHtmlDocument, openMarkdownDocument } from '../renderer/markup-document.mjs';
import { documentFormat, documentFormatLabel, documentFormats } from '../renderer/document-formats.mjs';
import { newBook } from '../renderer/library.mjs';
import { createPagedDocument } from '../renderer/paged-document.mjs';
import { paginateText } from '../renderer/text-pagination.mjs';
import { createPdfRange, readPdfRange } from '../renderer/pdf-range.mjs';
import { supplementalTextRegions, viewportBounds } from '../renderer/layout.mjs';
import { restoreExplicitPdfSpaces } from '../renderer/pdf-glyphs.mjs';
import { getDocument, OPS } from '../renderer/vendor/pdfjs/build/pdf.mjs';
import './pdfjs-compat.mjs';

const require = createRequire(import.meta.url);
const { DOMParser: XmlParser } = require('@xmldom/xmldom');
const { parseHTML } = require('linkedom');
const { supportedName } = require('../desktop/supported-documents.cjs');

// Match Chromium's HTML error recovery for chapters and XML parsing for package data.
globalThis.DOMParser = class {
  parseFromString(source, mime) {
    return mime === 'text/html' ? parseHTML(source).document : new XmlParser().parseFromString(source, mime);
  }
};

const text = value => strToU8(value);
const xml = value => ({ 'content-type': 'application/xml', data: text(value) });
function archive(files) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name,
    value instanceof Uint8Array ? value : text(value)])));
}

async function readAll(document) {
  const pages = [];
  for (let page = 1; page <= document.pageCount; page++) pages.push((await document.layout(page)).text);
  return pages.join('\n');
}

test('桌面端与渲染端识别同一组受支持扩展名', () => {
  for (const definition of documentFormats) {
    for (const extension of definition.extensions) {
      assert.equal(supportedName.test(`book.${extension}`), true, extension);
      assert.equal(documentFormat(`book.${extension.toUpperCase()}`), definition.id);
    }
  }
  for (const name of ['book.lit', 'book.pdf.exe', 'book']) {
    assert.equal(supportedName.test(name), false, name);
    assert.equal(documentFormat(name), '', name);
  }
  assert.equal(documentFormatLabel('novel.epub'), 'EPUB');
  assert.equal(documentFormatLabel('notes.markdown'), 'MD');
  assert.equal(documentFormatLabel('novel.mobi'), 'MOBI');
  assert.equal(documentFormatLabel('novel.azw3'), 'AZW3');
  assert.equal(documentFormatLabel('legacy.doc'), 'DOC');
});

test('TXT 通过统一入口读取并保留书架格式信息', async () => {
  const document = await openDocument('中文.txt', text('第一章\n\n这是一本中文书。'));
  assert.equal(document.format, 'txt');
  assert.equal(document.kind, 'text');
  assert.match(await readAll(document), /中文书/u);
  const book = newBook('中文.txt', document, 20, 100);
  assert.equal(book.format, 'txt');
  assert.equal(book.title, '中文');
  assert.equal(book.lastPage, 1);
  assert.deepEqual(book.bookmarks, []);
  await assert.rejects(() => openDocument('bad.mobi', text('not supported')), /有效的 MOBI/u);
});

test('Markdown 提取标题、目录和可读正文', async () => {
  const document = openMarkdownDocument(text(`---\ntitle: Markdown 测试书\n---\n# 第一章\n\n**粗体**与[链接](https://example.com)。\n\n- 项目一\n\n\`\`\`js\nconst answer = 42;\n\`\`\`\n\n## 第二节\n\n正文。`));
  assert.equal(document.title, 'Markdown 测试书');
  const body = await readAll(document);
  assert.match(body, /粗体与链接/u);
  assert.match(body, /• 项目一/u);
  assert.match(body, /const answer = 42;/u);
  assert.doesNotMatch(body, /\*\*|https:\/\/example\.com/u);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level]), [['第一章', 1], ['第二节', 2]]);
});

test('HTML 只提取正文，不执行或保留脚本内容', async () => {
  const document = openHtmlDocument(text(`<html><head><title>HTML 测试书</title><style>hidden {}</style></head><body><h1>开始</h1><p>第一段<strong>加粗</strong>。</p><script>globalThis.compromised = true;</script><table><tr><td>A</td><td>B</td></tr></table></body></html>`));
  assert.equal(document.title, 'HTML 测试书');
  const body = await readAll(document);
  assert.match(body, /第一段加粗。/u);
  assert.match(body, /A\tB/u);
  assert.doesNotMatch(body, /compromised|hidden/u);
  assert.equal(globalThis.compromised, undefined);
});

test('EPUB 读取元数据、章节、导航目录和封面', async () => {
  const bytes = archive({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    'OEBPS/content.opf': `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB 测试书</dc:title><meta name="cover" content="cover"/></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="chapter2.xhtml" media-type="application/xhtml+xml"/><item id="cover" href="cover.png" media-type="image/png"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    'OEBPS/nav.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="doc-toc"><ol><li><a href="chapter1.xhtml#start">第一章</a></li><li><a href="chapter2.xhtml">第二章</a></li></ol></nav></body></html>`,
    'OEBPS/chapter1.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1 id="start">第一章</h1><p>EPUB 第一章正文。</p></body></html>`,
    'OEBPS/chapter2.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第二章</h1><p>EPUB 第二章正文。</p></body></html>`,
    'OEBPS/cover.png': new Uint8Array([137, 80, 78, 71]),
  });
  const document = openEpubDocument(bytes);
  assert.equal(document.format, 'epub');
  assert.equal(document.title, 'EPUB 测试书');
  assert.equal(document.pageCount, 2);
  assert.match(await readAll(document), /EPUB 第一章正文[\s\S]*EPUB 第二章正文/u);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.page]), [['第一章', 1], ['第二章', 2]]);
  assert.match(await document.cover(), /^data:image\/png;base64,/u);
  const book = newBook('fallback.epub', document, bytes.length, 100);
  assert.equal(book.title, 'EPUB 测试书');
  assert.equal(book.format, 'epub');
});

test('DOCX 读取核心标题、正文、标题层级与注释', async () => {
  const bytes = archive({
    '[Content_Types].xml': `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
    'docProps/core.xml': `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>DOCX 测试书</dc:title></cp:coreProperties>`,
    'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章</w:t></w:r></w:p><w:p><w:r><w:t>DOCX </w:t></w:r><w:r><w:t>正文</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>第二列</w:t></w:r></w:p></w:body></w:document>`,
    'word/footnotes.xml': `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t>脚注内容</w:t></w:r></w:p></w:footnote></w:footnotes>`,
  });
  const document = openDocxDocument(bytes);
  assert.equal(document.format, 'docx');
  assert.equal(document.title, 'DOCX 测试书');
  const body = await readAll(document);
  assert.match(body, /DOCX 正文\t第二列/u);
  assert.match(body, /脚注内容/u);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level]), [['第一章', 1]]);
});

test('DOCX 段落保留编号、控制字符、首个标题属性和注释顺序', async () => {
  const namespace = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const bytes = archive({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': `<w:document ${namespace}><w:body>
      <w:p><w:del><w:r><w:rPr><w:pStyle w:val="Heading4"/><w:numPr/></w:rPr><w:t>Deleted</w:t></w:r></w:del><w:r><w:t>Visible</w:t><w:tab/><w:t>item</w:t><w:br/><w:t>lower</w:t><w:noBreakHyphen/><w:t>line</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val=""/><w:pStyle w:val="Heading2"/><w:numPr/></w:pPr><w:r><w:t>Second item</w:t><w:instrText>Instruction</w:instrText></w:r></w:p>
      </w:body></w:document>`,
    'word/footnotes.xml': `<w:footnotes ${namespace}><w:footnote w:id="-1"><w:p><w:r><w:t>Separator</w:t></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>Footnote</w:t></w:r></w:p></w:footnote></w:footnotes>`,
    'word/endnotes.xml': `<w:endnotes ${namespace}><w:endnote w:id="1"><w:p><w:r><w:t>Endnote</w:t></w:r></w:p></w:endnote></w:endnotes>`,
  });
  const document = openDocxDocument(bytes);
  assert.equal(await readAll(document), '• Visible\titem\nlower‑line\n\n• Second item\n\n注释\n\nFootnote\n\nEndnote');
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level]), [['Visible item lower‑line', 4]]);
});

test('无效或受保护的压缩文档返回明确错误', () => {
  assert.throws(() => openEpubDocument(text('not a zip')), /EPUB.*(?:损坏|加密|无效)/u);
  assert.throws(() => openDocxDocument(text('not a zip')), /DOCX.*(?:损坏|加密|无效)/u);
  const drm = archive({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>',
    'META-INF/encryption.xml': '<encryption><EncryptedData><CipherData><CipherReference URI="chapter1.xhtml"/></CipherData></EncryptedData></encryption>',
    'content.opf': '<package/>',
  });
  assert.throws(() => openEpubDocument(drm), /DRM/u);
});


test('GBK TXT 自动识别为可读中文', async () => {
  const document = await openDocument('GBK.txt', new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]));
  assert.equal(await readAll(document), '中文');
});

test('EPUB 2 使用 NCX 导航并保留章节层级', async () => {
  const bytes = archive({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>',
    'content.opf': `<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB 2 测试书</dc:title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    'c1.xhtml': '<html><body><h1>第一章</h1><p>旧版 EPUB 正文。</p></body></html>',
    'c2.xhtml': '<html><body><h1>第二章</h1><p>NCX 子章节正文。</p></body></html>',
    'toc.ncx': '<ncx><navMap><navPoint><navLabel><text>第一章</text></navLabel><content src="c1.xhtml"/><navPoint><navLabel><text>第二章</text></navLabel><content src="c2.xhtml"/></navPoint></navPoint></navMap></ncx>',
  });
  const document = openEpubDocument(bytes);
  assert.equal(document.title, 'EPUB 2 测试书');
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level, entry.page]),
    [['第一章', 1, 1], ['第二章', 2, 2]]);
});

test('内置目录优先定位完整锚点，找不到完整内容时使用短前缀', async () => {
  const prefix = '章节前缀'.repeat(15);
  const fragment = prefix + '唯一的锚点结尾';
  const first = prefix.padEnd(1600, '甲');
  const second = fragment.padEnd(1600, '乙');
  const doc = createPagedDocument({
    format: 'epub',
    sections: [{
      text: first + '\n' + second,
      headings: [{ title: '自动生成的条目', level: 1 }],
      anchors: [{ id: 'chapter', text: fragment }, { id: 'chapter', text: prefix }],
    }],
    outline: [{
      title: '内置章节',
      fragment: '#chapter',
      children: [
        { title: prefix + '正文中不存在的结尾' },
        { title: '显式页码', page: 20 },
        { title: '没有目标页的分组', page: null },
      ],
    }],
  });

  assert.equal((await doc.layout(1)).text, first);
  assert.equal((await doc.layout(2)).text, second);
  assert.deepEqual(await doc.outline(), [{
    title: '内置章节', page: 2, children: [
      { title: prefix + '正文中不存在的结尾', page: 1, children: [] },
      { title: '显式页码', page: 2, children: [] },
      { title: '没有目标页的分组', page: null, children: [] },
    ],
  }]);
});

test('可重排文档先提供正文，首次请求后复用已解析的目录', async () => {
  let reads = 0;
  const original = '甲'.repeat(1600);
  const doc = createPagedDocument({
    format: 'html',
    sections: [{
      text: original + '\n正文目标',
      anchors: [{ name: 'target', get text() { reads++; return '正文目标'; } }],
    }],
    outline: [{ title: '小节', fragment: '#target' }],
  });

  assert.equal(doc.pageCount, 2);
  assert.equal((await doc.layout(1)).text, original);
  assert.equal(reads, 0);
  const results = await Promise.all([doc.outline(), doc.outline()]);
  assert.deepEqual(results, [
    [{ title: '小节', page: 2, children: [] }],
    [{ title: '小节', page: 2, children: [] }],
  ]);
  assert.equal(reads, 1);
});

test('长目录批量定位仍保留完整匹配优先、重复锚点和 Unicode 字符', async () => {
  const prefix = '目录标题前缀'.repeat(10);
  const exact = prefix + '完整尾部 🧪 e\u0301';
  const makeTitle = index => '目标章节号 ' + String(index).padStart(4, '0');
  const sections = [{
    text: [
      prefix + '仅有前缀',
      '一丄专  重复章节',
      '举一瓗  首个目标  未命名锚点',
      '后出现的目标 重复章节',
      '跨 Unicode e\u0301 边界',
      exact,
      '跨 Unicode é 边界',
      ...Array(620).fill('占位正文'),
      ...Array.from({ length: 600 }, (_, index) => makeTitle(index)),
    ].map(line => line.padEnd(1600, '甲')).join('\n'),
    anchors: [
      { id: '', name: '', text: '未命名锚点' },
      { name: 'duplicate', text: '首个目标' },
      { id: 'duplicate', text: '后出现的目标' },
      { id: 'complete', text: exact },
    ],
  }];
  const outline = [
    { title: '完整目录项', fragment: '#complete' },
    { title: prefix + '找不到的尾部', fragment: '#missing' },
    { title: '重复章节', fragment: '#missing' },
    { title: '重复章节', fragment: '#elsewhere' },
    { title: '一丄专', fragment: '#missing' },
    { title: '举一瓗', fragment: '#missing' },
    { title: '跨 Unicode e\u0301 边界', fragment: '#missing' },
    { title: '跨 Unicode é 边界', fragment: '#missing' },
    { title: '第一个同名锚点', fragment: '#duplicate' },
    { title: '空名称锚点' },
    { title: '没有对应正文或锚点', fragment: '#missing' },
    ...Array.from({ length: 600 }, (_, index) => ({ title: makeTitle(index), fragment: '#missing' })),
  ];
  const doc = createPagedDocument({ format: 'html', sections, outline });
  const lastTitle = makeTitle(599);
  const includes = String.prototype.includes;
  let comparisons = 0;
  let pending;
  try {
    String.prototype.includes = function (needle, position) {
      if (needle === lastTitle) comparisons++;
      return includes.call(this, needle, position);
    };
    pending = doc.outline();
  } finally {
    String.prototype.includes = includes;
  }

  const resolved = await pending;
  assert.deepEqual(resolved.map(entry => entry.page), [
    6, 1, 2, 2, 2, 3, 5, 7, 3, 3, 1,
    ...Array.from({ length: 600 }, (_, index) => 628 + index),
  ]);
  assert.ok(comparisons < 200, 'a unique title should skip pages without a candidate match');
});

test('没有有效内置目录时从正文标题生成目录', async () => {
  const doc = createPagedDocument({
    format: 'html',
    sections: [{
      text: '甲'.repeat(1600) + '\n  正文  标题  ',
      headings: [{ title: '正文 标题', level: 2 }, { title: '没有匹配的标题', level: 1 }],
    }],
    outline: [{ title: '  ' }],
  });

  assert.deepEqual(await doc.outline(), [
    { title: '正文 标题', level: 2, page: 2, children: [] },
    { title: '没有匹配的标题', level: 1, page: 1, children: [] },
  ]);
});

test('查找首个元素时按文档顺序匹配命名空间内的后代', () => {
  const tree = new XmlParser().parseFromString(
    '<chapter xmlns:p="urn:pages"><group><p:chapter id="first"/></group><chapter id="second"/></chapter>',
    'application/xml',
  );
  assert.equal(firstElement(tree.documentElement, 'CHAPTER').getAttribute('id'), 'first');
});

test('HTML 保留前五千个锚点并继续提取后续标题', () => {
  const links = Array.from({ length: 5000 }, (_, index) => `<p id="body${index}">段落</p>`).join('');
  const { anchors, headings, title } = markupContent(parseHTML(
    '<html><head><title>书名</title></head><body>' +
    '<a id="first" name="named">  首个   锚点  </a>' + links +
    '<h3 id="end">末尾标题</h3></body></html>',
  ).document);

  assert.equal(anchors.length, 5000);
  assert.deepEqual(anchors[0], { id: 'first', name: 'named', text: '首个 锚点' });
  assert.deepEqual(anchors.at(-1), { id: 'body4998', name: '', text: '段落' });
  assert.deepEqual(headings, [{ title: '末尾标题', level: 3, fragment: 'end' }]);
  assert.equal(title, '书名');
});

test('长行分页完整保留成对和未配对的 UTF-16 代理项', () => {
  const first = '甲'.repeat(1597) + '\uD800😀\uDC00';
  const second = '\uDC00' + '乙'.repeat(1598) + '𐐷';
  const third = '\uD800';
  assert.deepEqual(paginateText(first + second + third), [first, second, third]);
});

test('分页统一回车换行并保留空行', () => {
  const fullPage = '甲'.repeat(1599) + '😀';
  const source = '\r\n\r乙\r\n' + fullPage + '\r\n\r\n𐐷\r';
  assert.deepEqual(paginateText(source), ['\n\n乙', fullPage, '\n𐐷\n']);
  assert.deepEqual(paginateText(''), ['']);
});

test('短行、空行、长行和补充字符共享相同分页边界', () => {
  const first = '甲'.repeat(1598) + '\n乙';
  const long = '丙'.repeat(1600);
  const source = first + '\n\n' + long + '丙\n𐐷';
  assert.deepEqual(paginateText(source), [first, '', long, '丙\n𐐷']);
});

test('相同 PDF 范围并发读取和缓存命中各自交付完整的可转移缓冲区', async () => {
  const reads = [];
  const deliveries = [];
  const failures = [];
  const buffer = Buffer.from([21, 22, 23, 24]);
  class Transport {
    onDataRange(begin, bytes) {
      deliveries.push({ begin, bytes: [...structuredClone(bytes, { transfer: [bytes.buffer] })] });
    }
  }
  const transport = createPdfRange(Transport, {
    size: 8,
    returnsFreshBytes: true,
    async read(offset, length) {
      reads.push([offset, length]);
      const data = Buffer.alloc(length);
      buffer.copy(data);
      return data;
    },
  }, error => failures.push(error));

  transport.requestDataRange(2, 6);
  transport.requestDataRange(2, 6);
  await new Promise(resolve => setImmediate(resolve));
  transport.requestDataRange(2, 6);
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(failures, []);
  assert.deepEqual(reads, [[2, 4]]);
  assert.deepEqual(deliveries, Array.from({ length: 3 }, () => ({ begin: 2, bytes: [21, 22, 23, 24] })));
});

test('仅具备独立整块缓冲区的文件读取可直接复用字节', async () => {
  const input = new Uint8Array([1, 2, 3, 4]);
  const chunk = { size: 4, read: async () => input };
  const generic = await readPdfRange(chunk, 0, 4);
  assert.deepEqual(generic, input);
  assert.notEqual(generic.buffer, input.buffer);

  const owned = await readPdfRange({ ...chunk, returnsFreshBytes: true }, 0, 4);
  assert.equal(owned.buffer, input.buffer);

  const subview = new Uint8Array([90, 2, 3, 91]).subarray(1, 3);
  const exact = await readPdfRange({ size: 2, returnsFreshBytes: true, read: async () => subview }, 0, 2);
  assert.deepEqual([...new Uint8Array(exact.buffer)], [2, 3]);
  assert.notEqual(exact.buffer, subview.buffer);
});

test('链接文件的中等范围可一次读取并直接交付缓冲区', async () => {
  const original = new Uint8Array(6 * 1024 * 1024).fill(35);
  const calls = [];
  const content = await readPdfRange({
    size: original.length, chunkSize: 8 * 1024 * 1024, returnsFreshBytes: true,
    async read(offset, length) {
      calls.push([offset, length]);
      return offset === 0 && length === original.length ? original : original.slice(offset, offset + length);
    },
  }, 0, original.length);
  assert.deepEqual(calls, [[0, original.length]]);
  assert.equal(content.buffer, original.buffer);
});

test('PDF 大范围读取在分段完成顺序不同时保留字节位置', async () => {
  const chunkSize = 4 * 1024 * 1024;
  const calls = [];
  const range = await readPdfRange({
    size: chunkSize + 5,
    returnsFreshBytes: true,
    async read(offset, length) {
      calls.push([offset, length]);
      if (offset === 2) await new Promise(resolve => setImmediate(resolve));
      return new Uint8Array(length).fill(offset === 2 ? 21 : 22);
    },
  }, 2, chunkSize + 5);
  assert.deepEqual(calls, [[2, chunkSize], [chunkSize + 2, 3]]);
  assert.equal(range.byteLength, chunkSize + 3);
  assert.equal(range[0], 21);
  assert.equal(range[chunkSize - 1], 21);
  assert.deepEqual([...range.subarray(chunkSize)], [22, 22, 22]);
});

test('PDF 取消后忽略尚未完成的分段读取', async () => {
  const received = [];
  let completeRead;
  class Transport { onDataRange(...args) { received.push(args); } }
  const transport = createPdfRange(Transport, {
    size: 2,
    read: () => new Promise(resolve => { completeRead = resolve; }),
  }, error => received.push(error));
  transport.requestDataRange(0, 2);
  transport.abort();
  completeRead(new Uint8Array([1, 2]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, []);
});

test('PDF 目录共用相同目标的解析并保留层级、顺序和缺失目标', async t => {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R /Dests << /same [3 0 R /Fit] >> >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>',
    '<< /Type /Outlines /First 6 0 R /Last 10 0 R /Count 7 >>',
    '<< /Title (Named) /Parent 5 0 R /Dest /same /First 11 0 R /Last 12 0 R /Count 2 /Next 7 0 R >>',
    '<< /Title (Repeated) /Parent 5 0 R /Dest /same /Prev 6 0 R /Next 8 0 R >>',
    '<< /Title (Direct) /Parent 5 0 R /Dest [3 0 R /Fit] /Prev 7 0 R /Next 9 0 R >>',
    '<< /Title (Missing) /Parent 5 0 R /Dest /unknown /Prev 8 0 R /Next 10 0 R >>',
    '<< /Title (Missing again) /Parent 5 0 R /Dest /unknown /Prev 9 0 R >>',
    '<< /Title (Child reference) /Parent 6 0 R /Dest [4 0 R /Fit] /Next 12 0 R >>',
    '<< /Title (Child number) /Parent 6 0 R /Dest [1 /Fit] /Prev 11 0 R >>',
  ];
  let source = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = source.length;
    source += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = source.length;
  source += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n` +
    `<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = text(source);
  const proxyTask = getDocument({ data: bytes.slice() });
  const proxy = await proxyTask.promise;
  const prototype = Object.getPrototypeOf(proxy);
  await proxyTask.destroy();
  const named = t.mock.method(prototype, 'getDestination');
  const indexed = t.mock.method(prototype, 'getPageIndex');
  const document = await openDocument('目录.pdf', bytes);
  try {
    const outline = await document.outline();
    assert.deepEqual(outline, [
      { title: 'Named', page: 1, children: [
        { title: 'Child reference', page: 2, children: [] },
        { title: 'Child number', page: 2, children: [] },
      ] },
      { title: 'Repeated', page: 1, children: [] },
      { title: 'Direct', page: 1, children: [] },
      { title: 'Missing', page: null, children: [] },
      { title: 'Missing again', page: null, children: [] },
    ]);
    assert.deepEqual(named.mock.calls.map(call => call.arguments[0]).sort(), ['same', 'unknown']);
    assert.deepEqual(indexed.mock.calls.map(call => call.arguments[0].num).sort(), [3, 4]);
  } finally { await document.close(); }
});

test('PDF 区域投影保留旋转、倾斜和无效边界行为', () => {
  const bounds = new Float32Array([2, 4, 7, 9]);
  assert.deepEqual(viewportBounds({ transform: [0, -2, 3, 0, 10, 20] }, bounds), [22, 6, 37, 16]);
  assert.deepEqual(viewportBounds({ transform: new Float64Array([1, 2, -3, -4, 20, -8]) }, bounds), [-5, -40, 15, -10]);
  assert.equal(viewportBounds({ transform: [1, 2, -3, -4, 20, Infinity] }, bounds), null);
  assert.equal(viewportBounds({ transform: [1, 2, -3, -4, 20, -8] }, [2, 4, , 9]), null);
});

test('PDF 补充识别保留正文、图像和描边文字的字数边界', () => {
  const view = [0, 0, 100, 100];
  const textRun = (count, x, y, width = 24, height = 8) => ({
    str: '𠀋'.repeat(count), transform: [height, 0, 0, height, x, y], width, height,
  });
  const raster = (matrix) => ({
    fnArray: [OPS.transform, OPS.paintImageXObject], argsArray: [matrix, ['image', 1000, 1000]],
  });
  const panel = raster([60, 0, 0, 40, 10, 10]);
  const panelBounds = [10, 10, 70, 50];
  const inlinePage = count => supplementalTextRegions(panel, OPS, view, [textRun(count, 5, 88)]);
  assert.deepEqual(inlinePage(95), [view]);
  assert.deepEqual(inlinePage(96), [panelBounds]);
  const nearbyText = count => supplementalTextRegions(panel, OPS, view, [textRun(96, 5, 88), textRun(count, 20, 20)]);
  assert.deepEqual(nearbyText(17), [panelBounds]);
  assert.deepEqual(nearbyText(18), []);

  const scan = raster([100, 0, 0, 100, 0, 0]);
  assert.deepEqual(supplementalTextRegions(scan, OPS, view, [textRun(559, 5, 88)]), [view]);
  assert.deepEqual(supplementalTextRegions(scan, OPS, view, [textRun(560, 5, 88)]), []);
  assert.deepEqual(supplementalTextRegions(scan, OPS, view, [textRun(560, 5, 88)], { dominantRasterOnly: true }), [view]);

  const vectorText = {
    fnArray: Array(6).fill(OPS.constructPath),
    argsArray: Array.from({ length: 6 }, (_, index) => [OPS.fill, [Array(22).fill(0)], [10 + index * 3, 20, 11 + index * 3, 25]]),
  };
  assert.deepEqual(supplementalTextRegions(vectorText, OPS, view, [textRun(7, 10, 21, 16, 4)]), [[8.4, 18.4, 27.6, 26.6]]);
  assert.deepEqual(supplementalTextRegions(vectorText, OPS, view, [textRun(8, 10, 21, 16, 4)]), []);
});

test('PDF 字形空格还原保留稀疏字形、Unicode 空白和冲突证据', () => {
  const fontName = 'f1';
  const item = { dir: 'ltr', fontName, str: ' OfficeText ' };
  const glyphs = [{ unicode: 'Oﬃce' }];
  glyphs.length++;
  glyphs.push(-110, { unicode: '\u00a0\t' }, { unicode: 'Text' });
  const operators = (...draws) => ({
    fnArray: [OPS.setFont, ...draws.flatMap(() => [OPS.showText, OPS.nextLine])],
    argsArray: [[fontName, 12], ...draws.flatMap(draw => [[draw], []])],
  });
  const restored = restoreExplicitPdfSpaces([item], operators(glyphs, glyphs), OPS);
  assert.deepEqual(restored, [{ ...item, str: ' Office Text ' }]);

  const malformed = glyphs.slice();
  malformed[1] = undefined;
  assert.equal(restoreExplicitPdfSpaces([item], operators(malformed), OPS)[0], item);
  const conflicting = [{ unicode: 'Off iceText' }];
  assert.equal(restoreExplicitPdfSpaces([item], operators(glyphs, conflicting), OPS)[0], item);
});

test('同页重排目录仅为唯一原文匹配附加正文位置', async () => {
  const source = '扉页文字\n第一章 河岸\n正文一\n第二章 地图\n正文二\n同名标题\n正文三\n同名标题\n正文四';
  const document = createPagedDocument({
    format: 'html',
    sections: [{ text: source, headings: [
      { title: '第一章 河岸', level: 1 },
      { title: '第二章 地图', level: 1 },
      { title: '同名标题', level: 2 },
      { title: '缺失的标题', level: 2 },
    ] }],
  });
  const outline = await document.outline();
  assert.deepEqual(outline.map(chapter => chapter.page), [1, 1, 1, 1]);
  assert.deepEqual(outline.map(chapter => chapter.location?.offset),
    [source.indexOf('第一章 河岸'), source.indexOf('第二章 地图'), undefined, undefined]);
});

test('HTML 读取 Big5 声明和传统 Content-Type 声明，跳过注释、脚本与无关属性', async () => {
  const iconv = require('iconv-lite');
  for (const [label, meta, expected] of [
    ['big5', '<meta charset="Big5">', '蘭花與月亮'],
    ['shift_jis', '<META content="text/html; charset=Shift_JIS" http-equiv="Content-Type">', '静かな夕暮れ'],
    ['windows-1252', "<meta charset='windows-1252'>", 'Café déjà vu'],
  ]) {
    const header = '<!--<meta charset="gbk">--><script>let tag="<meta charset=gbk>"</script><meta data-charset="gbk">';
    const bytes = iconv.encode('<html><head>' + header + meta + '</head><body><p>' + expected + '</p></body></html>', label);
    const book = await openDocument('旧网页.html', bytes);
    assert.equal(await readAll(book), expected);
  }
});

test('FB2 遵循 XML 头的 Windows-1251 声明读取俄文书名与正文', async () => {
  const bytes = require('iconv-lite').encode(
    '<?xml version="1.0" encoding="windows-1251"?><FictionBook><title-info><book-title>Дорога</book-title></title-info>' +
    '<body><section><p>Дорога домой</p></section></body></FictionBook>', 'windows-1251');
  const book = await openDocument('Дорога.fb2', bytes);
  assert.equal(book.title, 'Дорога');
  assert.equal(await readAll(book), 'Дорога домой');
});

test('未知声明保留原解码，UTF-8 正文和文本教材不会因元标签样例被误判', async () => {
  const html = label => '<html><head><meta charset="' + label + '"></head><body><p>古城的春天</p></body></html>';
  const iconv = require('iconv-lite');
  for (const bytes of [text(html('big5')), iconv.encode(html('unused-999'), 'gbk'), iconv.encode(html('big5'), 'utf16le')]) {
    assert.equal(await readAll(await openDocument('古城.html', bytes)), '古城的春天');
  }
  const sample = '<meta charset="windows-1252">\n中文例子';
  assert.equal(await readAll(await openDocument('教材.txt', iconv.encode(sample, 'gbk'))), sample);
});

test('EPUB 元数据和各章分别按自己的编码声明解码', async () => {
  const iconv = require('iconv-lite');
  const bytes = archive({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    'book.opf': iconv.encode('<?xml version="1.0" encoding="windows-1252"?><package><metadata><title>Café</title></metadata>' +
      '<manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>' +
      '<item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest>' +
      '<spine><itemref idref="a"/><itemref idref="b"/></spine></package>', 'windows-1252'),
    'a.xhtml': iconv.encode('<html><head><meta charset="big5"/></head><body><p>蘭花與月亮</p></body></html>', 'big5'),
    'b.xhtml': '<html><body><p>简体中文</p></body></html>',
  });
  const book = await openEpubDocument(bytes);
  assert.equal(book.title, 'Café');
  assert.match(await readAll(book), /蘭花與月亮[\s\S]+简体中文/u);
});

test('Markdown 保留技术文档标题、代码示例、转义和表格内的字面竖线', async () => {
  const source = "# 读懂 C#\n\n泛型示例：`List<T>`，脚本示例：`<p>Hello</p>`。\n字面量：`**原文** &amp; [链接](地址)`。\n两重反引号：``a`b``。\n| 语法 | 示例 |\n| --- | --- |\n| 竖线 | `a|b` |\n| 转义 | 左\\|右 |\n\n## 素材 ##\n步骤一\n\n    <em>正文</em>  **字面量** [链接](目标)\n    # 不是标题";
  const book = openMarkdownDocument(text(source));
  assert.equal(book.title, '读懂 C#');
  const body = await readAll(book);
  assert.ok(body.includes('泛型示例：List<T>，脚本示例：<p>Hello</p>。'));
  assert.ok(body.includes('字面量：**原文** &amp; [链接](地址)。'));
  assert.ok(body.includes('两重反引号：a`b。'));
  assert.ok(body.includes('竖线\ta|b\n转义\t左|右'));
  assert.ok(body.includes('<em>正文</em>  **字面量** [链接](目标)\n# 不是标题'));
  assert.deepEqual((await book.outline()).map(item => item.title), ['读懂 C#', '素材']);
});

test('Markdown 正文导出再导入，四空格块保留标签、链接、注释和代码围栏', async () => {
  const { collectReadingText } = await import('../renderer/text-export.mjs');
  const body = '<note>数据</note>\n**字面量** [路径](C:/文档)\n```html\n<b>一</b>\n```';
  const out = await collectReadingText({ title: 'C#', read: async () => ({ text: body }), format: 'md',
    from: 1, to: 1, total: 1, signal: new AbortController().signal });
  const book = openMarkdownDocument(text(out.content));
  assert.ok((await readAll(book)).includes(body));
  assert.equal(book.title, 'C#');
});

test('Markdown 行内代码遵循反引号长度，外层强调、链接与实体正常解析', async () => {
  const source = '正文 **`<T>`**，[读`x*y`](url)，`&lt;` 和 &lt;，\\`原样\\`。\n' +
    '双符号：`` `a` ``，未闭合 ``<b>文字</b>。\n' +
    '````js\n````xxx\n# 示例代码\n````\n# 真正标题';
  const book = openMarkdownDocument(text(source));
  const body = await readAll(book);
  assert.ok(body.includes('正文 <T>，读x*y，&lt; 和 <，`原样`。'));
  assert.ok(body.includes('双符号：`a`，未闭合 ``文字。'));
  assert.ok(body.includes('````xxx\n# 示例代码'));
  assert.deepEqual((await book.outline()).map(item => item.title), ['真正标题']);
});

test('Markdown 连续反引号在同一行闭合时不吞后文，表格内代码横线不是分隔行', async () => {
  const book = openMarkdownDocument(text('|`---`|\n\n```List<T>```\n# 正文\n内容'));
  assert.ok((await readAll(book)).includes('---\n\nList<T>\n正文\n内容'));
  assert.equal(book.title, '正文');
});
