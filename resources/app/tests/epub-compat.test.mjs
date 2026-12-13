import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { openDocument } from '../renderer/document.mjs';
import { openArchive, openEpubDocument, openEpubImageDocument } from '../renderer/archive-documents.mjs';
import './pdfjs-compat.mjs';

const require = createRequire(import.meta.url);
const { DOMParser: XmlParser } = require('@xmldom/xmldom');
const { parseHTML } = require('linkedom');
globalThis.DOMParser = class {
  parseFromString(source, mime) {
    return mime === 'text/html' ? parseHTML(source).document : new XmlParser().parseFromString(source, mime);
  }
};
const text = value => strToU8(value);
const archive = files => zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name,
  value instanceof Uint8Array ? value : text(value)])));

function epubWithChapter(chapter, comment = '') {
  return archive({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>',
    'content.opf': `<package><metadata><title>兼容测试</title>${comment}</metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    'c1.xhtml': chapter,
  });
}

test('EPUB 命名实体与不规范 XHTML 通过 HTML 兼容模式读取', async () => {
  const document = openEpubDocument(epubWithChapter('<html><body><h1>实体测试</h1><p>甲&nbsp;乙&copy;&hellip;&mdash;&alpha;</p><p>第二段没有闭合'));
  const body = (await document.layout(1)).text;
  assert.match(body, /甲 乙©…—α/u);
  assert.match(body, /第二段没有闭合/u);
  assert.doesNotMatch(body, /&nbsp;|&copy;|&hellip;/u);
  await document.close();
});

test('EPUB 忽略 OPF 中含双连字符的不规范注释', () => {
  const document = openEpubDocument(epubWithChapter('<html><body><p>正文</p></body></html>', '<!-- 元数据 -- 不规范注释 -->'));
  assert.equal(document.title, '兼容测试');
  assert.equal(document.pageCount, 1);
});

test('无文字层 EPUB 按章节顺序生成原页并保留标题和目录', async () => {
  const first = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const second = fs.readFileSync(new URL('./fixtures/cbz/page2.jpg', import.meta.url));
  const bytes = archive({
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>',
    'content.opf': '<package><metadata><title>图片 EPUB</title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest><spine toc="ncx"><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
    'c1.xhtml': '<html><body><img src="p1.jpg"/></body></html>',
    'c2.xhtml': '<html><body><svg><image xlink:href="p2.jpg"/></svg></body></html>',
    'toc.ncx': '<ncx><navMap><navPoint><navLabel><text>第一幅</text></navLabel><content src="c1.xhtml"/></navPoint><navPoint><navLabel><text>第二幅</text></navLabel><content src="c2.xhtml"/></navPoint></navMap></ncx>',
    'p1.jpg': first,
    'p2.jpg': second,
  });
  const document = await openDocument('图片.epub', bytes);
  assert.equal(document.format, 'epub');
  assert.equal(document.kind, 'pdf');
  assert.equal(document.title, '图片 EPUB');
  assert.equal(document.pageCount, 2);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.page]), [['第一幅', 1], ['第二幅', 2]]);
  assert.deepEqual(await document.displaySize(1, 400), { width: 400, height: 600 });
  await document.close();
});

test('重排 EPUB 保留插图页内位置，正文、图注和分页保持原顺序', async t => {
  const wide = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const tall = fs.readFileSync(new URL('./fixtures/cbz/page2.jpg', import.meta.url));
  const figure = '<img src="../art/wide.jpg" alt="原书说明"/>';
  const inline = '<img src="../art/tall.jpg"/>';
  const chapter = '<html><body><p>' + '甲'.repeat(1597) + '</p>' +
    '<figure>' + figure + '<figcaption>下一页首先显示的图注。</figcaption></figure>' +
    '<p>前字 ' + inline + ' 后字</p>' +
    '<img src="../art/cover.jpg"/><img src="https://example.com/picture.jpg"/>' +
    '<img src="../../../outside.jpg"/><img src="../art/bad.jpg"/>' +
    '<svg><image xlink:href="../art/wide.jpg"/></svg></body></html>';
  const entries = {
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    'book.opf': '<package><metadata><title>图文</title></metadata><manifest>' +
      '<item id="ch" href="sections/one.xhtml" media-type="application/xhtml+xml"/>' +
      '<item id="cover" href="art/cover.jpg" media-type="image/jpeg" properties="cover-image"/>' +
      '<item id="full" href="art/full.jpg" media-type="image/jpeg"/>' +
      '</manifest><spine><itemref idref="ch"/><itemref idref="full"/></spine></package>',
    'art/wide.jpg': wide, 'art/tall.jpg': tall, 'art/cover.jpg': tall, 'art/unused.jpg': wide, 'art/full.jpg': wide,
    'art/bad.jpg': '<svg/>', 'outside.jpg': tall,
  };
  const actual = await openDocument('图文.epub', archive({ ...entries, 'sections/one.xhtml': chapter }));
  const previous = openEpubDocument(archive({ ...entries, 'sections/one.xhtml': chapter.replaceAll(/<img[^>]+>/gu, '<span></span>') }));
  try {
    assert.equal(actual.kind, 'text');
    assert.equal(actual.pageCount, 3);
    assert.equal(actual.pageCount, previous.pageCount);
    for (let page = 1; page <= actual.pageCount; page++) {
      assert.equal((await actual.layout(page)).text, (await previous.layout(page)).text);
    }
    assert.equal((await actual.layout(1)).illustrations, undefined);
    const page = await actual.layout(2);
    assert.deepEqual(page.illustrations, [
      { source: 'art/wide.jpg', offset: page.text.indexOf('下一页'), alt: '原书说明', caption: '下一页首先显示的图注。' },
      { source: 'art/tall.jpg', offset: page.text.indexOf('后字'), alt: '', caption: '' },
    ]);
    const illustration = actual.illustrationSource('art/wide.jpg');
    assert.deepEqual(illustration, {
      src: 'data:image/jpeg;base64,' + wide.toString('base64'),
      width: 64,
      height: 96,
    });
    const previousEncoder = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
    const encode = t.mock.fn(function () {
      return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString('base64');
    });
    Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: encode, configurable: true });
    try {
      assert.deepEqual(actual.illustrationSource('art/wide.jpg'), illustration);
      assert.equal(await actual.cover(), 'data:image/jpeg;base64,' + tall.toString('base64'));
      assert.equal(encode.mock.callCount(), 2);
    } finally {
      if (previousEncoder) Object.defineProperty(Uint8Array.prototype, 'toBase64', previousEncoder);
      else delete Uint8Array.prototype.toBase64;
    }
    const imagePage = await actual.layout(3);
    assert.equal(imagePage.text, '');
    assert.deepEqual(imagePage.illustrations, [{ source: 'art/full.jpg', offset: 0, alt: '', caption: '' }]);
    assert.equal(actual.illustrationSource('art/cover.jpg'), null);
    assert.equal(actual.illustrationSource('art/unused.jpg'), null);
    assert.equal(actual.illustrationSource('https://example.com/picture.jpg'), null);
  } finally {
    await actual.close();
    await previous.close();
  }
});

test('全零文件头返回明确的源文件损坏提示', () => {
  assert.throws(() => openEpubDocument(new Uint8Array(4096)), /全零数据.*损坏/u);
});

test('加密元数据含非法字节时仍明确识别 DRM', () => {
  const prefix = text('<encryption><EncryptedData>');
  const suffix = text('<CipherData><CipherReference URI="chapter1.xhtml"/></CipherData></EncryptedData></encryption>');
  const encryption = new Uint8Array(prefix.length + 3 + suffix.length);
  encryption.set(prefix, 0);
  encryption.set([0xff, 0xfe, 0xfa], prefix.length);
  encryption.set(suffix, prefix.length + 3);
  const bytes = archive({ 'META-INF/encryption.xml': encryption });
  assert.throws(() => openEpubDocument(bytes), /DRM/u);
});

function bookWithIllustrations(caption, imageOrder) {
  const first = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const entries = {
    'META-INF/container.xml': text('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
    'content.opf': text('<package><metadata><title>插图书</title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>'),
    'c1.xhtml': text(`<html><body><p>${caption}</p>${imageOrder.map((name, index) => index % 2 ?
      `<svg><image xlink:href="${name}"/></svg>` : `<img src="${name}"/>`).join('')}</body></html>`),
  };
  for (const name of imageOrder) {
    const page = new Uint8Array(45_000);
    page.set(first);
    entries[name] = page;
  }
  return zipSync(entries, { level: 0 });
}

test('正文只有短标题的图像 EPUB 保留书脊图片和 HTML/SVG 引用顺序', () => {
  const imageOrder = Array.from({ length: 12 }, (_, index) => `p${12 - index}.jpg`);
  const bytes = bookWithIllustrations('卷首插图', imageOrder);
  assert.equal(openEpubDocument(bytes).kind, 'text');
  const document = openEpubDocument(bytes, { imagePages: true });
  assert.equal(document.kind, 'epub-images');
  assert.deepEqual(document.pages.map(page => page.name), imageOrder);
  assert.equal(document.pageCount, 12);
});

test('图像 EPUB 的文字和原页共用一次章节解析', t => {
  const imageOrder = Array.from({ length: 12 }, (_, index) => `panel${index}.jpg`);
  const bytes = bookWithIllustrations('原生图注', imageOrder);
  const parser = globalThis.DOMParser.prototype;
  const parse = parser.parseFromString;
  const chapters = [];
  t.mock.method(parser, 'parseFromString', function (source, type) {
    if (type === 'text/html') chapters.push(source);
    return parse.call(this, source, type);
  });

  const document = openEpubDocument(bytes, { imagePages: true });
  assert.equal(document.kind, 'epub-images');
  assert.deepEqual(document.pages.map(page => page.name), imageOrder);
  assert.equal(document.texts[0], '原生图注');
  assert.equal(chapters.length, 1);
});

test('有足量正文的 EPUB 保留文本阅读，即使含有大量图片', async () => {
  const imageOrder = Array.from({ length: 12 }, (_, index) => `p${index}.jpg`);
  const bytes = bookWithIllustrations('这里是一段应保留的正常正文。'.repeat(150), imageOrder);
  const document = openEpubDocument(bytes, { imagePages: true });
  assert.equal(document.kind, 'text');
  assert.match((await document.layout(1)).text, /正常正文/u);
});



test('图像 EPUB 的空文字章节不掩盖图页，前后附注按原顺序保留', () => {
  const pixel = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const image = new Uint8Array(45_000);
  image.set(pixel);
  const chapters = [
    { html: '<html><body>卷首的原生前言</body></html>' },
    ...Array.from({ length: 20 }, (_, index) => {
      const name = `panel${index}.jpg`;
      return { name, html: `<html><body><img src="${name}"/><img class="target-mag" src="${name}"/></body></html>` };
    }),
    { html: '<html><body>卷末的原生附注</body></html>' },
  ];
  const files = {
    'META-INF/container.xml': text('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
    'content.opf': text('<package><metadata><title>画册</title></metadata><manifest>' +
      chapters.map((_, i) => `<item id="section${i}" href="section${i}.xhtml" media-type="application/xhtml+xml"/>`).join('') +
      '</manifest><spine>' + chapters.map((_, i) => `<itemref idref="section${i}"/>`).join('') + '</spine></package>'),
  };
  for (const [index, chapter] of chapters.entries()) {
    files[`section${index}.xhtml`] = text(chapter.html);
    if (chapter.name) files[chapter.name] = image;
  }
  const bytes = zipSync(files, { level: 0 });
  assert.ok(openEpubDocument(bytes).pageCount > 16);
  const document = openEpubDocument(bytes, { imagePages: true });
  assert.equal(document.kind, 'epub-images');
  assert.equal(document.pageCount, 20);
  assert.equal(document.texts[0], '卷首的原生前言');
  assert.equal(document.texts.at(-1), '卷末的原生附注');
});



test('高图量 EPUB 的小图分隔页计入书脊覆盖率并保留正文', () => {
  const pages = Array.from({ length: 80 }, (_, index) => `picture${index}.jpg`);
  const intro = '这是图册中的正文附注。'.repeat(250);
  const chapters = [
    pages.slice(0, 40).map(name => `<img src="${name}"/>`).join('') + `<p>${intro}</p>`,
    '<img src="small1.jpg"/>',
    pages.slice(40).map(name => `<img src="${name}"/>`).join(''),
    '<img src="small2.jpg"/>',
  ];
  const files = {
    'META-INF/container.xml': text('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
    'content.opf': text('<package><metadata><title>有分隔页的图集</title></metadata><manifest>' +
      chapters.map((_, i) => `<item id="part${i}" href="part${i}.xhtml" media-type="application/xhtml+xml"/>`).join('') +
      '</manifest><spine>' + chapters.map((_, i) => `<itemref idref="part${i}"/>`).join('') + '</spine></package>'),
    'small1.jpg': new Uint8Array(400),
    'small2.jpg': new Uint8Array(400),
  };
  for (const [index, chapter] of chapters.entries()) files[`part${index}.xhtml`] = text(`<html><body>${chapter}</body></html>`);
  for (const name of pages) files[name] = new Uint8Array(20_000);
  const document = openEpubDocument(zipSync(files, { level: 0 }), { imagePages: true });
  assert.equal(document.kind, 'epub-images');
  assert.equal(document.pageCount, 82);
  assert.equal(document.pages[40].name, 'small1.jpg');
  assert.equal(document.pages[81].name, 'small2.jpg');
  assert.equal(document.texts[0], intro);
});


test('无压缩 EPUB 的插图、封面和重复原页保持原有数据归属', async () => {
  const first = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const second = fs.readFileSync(new URL('./fixtures/cbz/page2.jpg', import.meta.url));
  const entries = {
    'META-INF/container.xml': text('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
    'book.opf': text('<package><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/>' +
      '<item id="cover" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/></manifest>' +
      '<spine><itemref idref="c"/></spine></package>'),
    'cover.jpg': first,
    'image.jpg': second,
  };
  const bookBytes = chapter => zipSync({ ...entries, 'chapter.xhtml': text(chapter) }, { level: 0 });
  const url = bytes => 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64');
  const reflowable = bookBytes('<html><body><p>正文</p><img src="image.jpg"/></body></html>');
  const framed = new Uint8Array(reflowable.length + 2);
  framed.set(reflowable, 1);
  const input = new DataView(framed.buffer, 1, reflowable.length);

  const borrowed = openArchive(input, 'EPUB', { storedAsViews: true });
  const copied = openArchive(input, 'EPUB');
  assert.equal(borrowed.get('cover.jpg').buffer, input.buffer);
  assert.notEqual(copied.get('cover.jpg').buffer, input.buffer);

  const document = openEpubDocument(input);
  framed.fill(0);
  try {
    assert.equal((await document.layout(1)).text, '正文');
    assert.equal(await document.cover(), url(first));
    assert.equal(document.illustrationSource('image.jpg').src, url(second));
  } finally {
    await document.close();
  }

  const originals = bookBytes('<html><body><img src="cover.jpg"/><img src="image.jpg"/><img src="cover.jpg"/></body></html>');
  const imageBook = openEpubImageDocument(originals);
  originals.fill(0);
  const [front, image, repeated] = imageBook.pages;
  assert.deepEqual(front.bytes, new Uint8Array(first));
  assert.deepEqual(image.bytes, new Uint8Array(second));
  assert.equal(front.bytes, repeated.bytes);
  front.bytes[0] ^= 1;
  assert.equal(await imageBook.cover(), url(front.bytes));
});
