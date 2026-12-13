import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { openDocument } from '../renderer/document.mjs';
import { openFb2Document } from '../renderer/fb2-document.mjs';
import { openOdtDocument } from '../renderer/odt-document.mjs';
import { openRtfDocument, rtfText } from '../renderer/rtf-document.mjs';

const require = createRequire(import.meta.url);
const { DOMParser: XmlParser } = require('@xmldom/xmldom');
globalThis.DOMParser = class {
  parseFromString(source, mime) {
    return new XmlParser().parseFromString(source, mime === 'text/html' ? 'application/xhtml+xml' : mime);
  }
};

const text = value => strToU8(value);
function archive(files) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, value]) => [name,
    value instanceof Uint8Array ? value : text(value)])));
}
async function readAll(document) {
  const pages = [];
  for (let page = 1; page <= document.pageCount; page++) pages.push((await document.layout(page)).text);
  return pages.join('\n');
}
function unicode(value) {
  let output = '';
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    output += `\\u${code > 32767 ? code - 65536 : code}?`;
  }
  return output;
}

test('FB2 读取元数据、嵌套章节、正文与封面', async () => {
  const bytes = text(`<?xml version="1.0" encoding="UTF-8"?>
    <FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:xlink="http://www.w3.org/1999/xlink">
      <title-info><book-title>FB2 测试书</book-title><coverpage><image xlink:href="#cover"/></coverpage></title-info>
      <body><section><title>第一章</title><p>FB2 中文正文。</p><section><title>第二节</title><p>后续内容。</p></section></section></body>
      <binary id="cover" content-type="image/png">iVBORw0KGgo=</binary>
    </FictionBook>`);
  const document = openFb2Document(bytes);
  assert.equal(document.format, 'fb2');
  assert.equal(document.title, 'FB2 测试书');
  assert.match(await readAll(document), /FB2 中文正文。[\s\S]*后续内容。/u);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level]), [['第一章', 1], ['第二节', 2]]);
  assert.match(await document.cover(), /^data:image\/png;base64,/u);
});

test('ODT 读取标题、标题层级、列表、制表符和缩略图', async () => {
  const bytes = archive({
    mimetype: 'application/vnd.oasis.opendocument.text',
    'META-INF/manifest.xml': '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>',
    'meta.xml': '<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:meta><dc:title>ODT 测试书</dc:title></office:meta></office:document-meta>',
    'content.xml': `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>
      <text:h text:outline-level="1">第一章</text:h><text:p>ODT 中文正文。</text:p>
      <text:list><text:list-item><text:p>项目一</text:p></text:list-item></text:list>
      <text:p><text:s text:c="2"/>空格后<text:tab/>第二列</text:p>
    </office:text></office:body></office:document-content>`,
    'Thumbnails/thumbnail.png': new Uint8Array([137, 80, 78, 71]),
  });
  const document = await openDocument('样本.odt', bytes);
  assert.equal(document.format, 'odt');
  assert.equal(document.title, 'ODT 测试书');
  const body = await readAll(document);
  assert.match(body, /ODT 中文正文。/u);
  assert.match(body, /• 项目一/u);
  assert.match(body, /空格后\t第二列/u);
  assert.deepEqual((await document.outline()).map(entry => [entry.title, entry.level]), [['第一章', 1]]);
  assert.match(await document.cover(), /^data:image\/png;base64,/u);
});

test('加密或无效 ODT 返回明确错误', () => {
  const encrypted = archive({
    mimetype: 'application/vnd.oasis.opendocument.text',
    'META-INF/manifest.xml': '<manifest><encryption-data/></manifest>',
    'content.xml': '<office/>',
  });
  assert.throws(() => openOdtDocument(encrypted), /密码保护/u);
  assert.throws(() => openOdtDocument(text('not zip')), /ODT.*(?:损坏|加密|无效)/u);
});

test('RTF 清理控制组并解码 Unicode、GBK 和字段结果', async () => {
  const source = String.raw`{\rtf1\ansi\ansicpg936\deff0{\fonttbl{\f0 Arial;}}{\colortbl;\red0;}{\info{\title Hidden}}
  \pard{\pict\pngblip AABBCC}Unicode${unicode('：中文正文')}\par
  GBK${unicode('：')}\'d6\'d0\'ce\'c4\par
  {\field{\fldinst HYPERLINK "https://example.com"}{\fldrslt ${unicode('链接文字')}}}\par
  ${unicode('转义：')}\{${unicode('大括号')}\}\tab ${unicode('第二列')}\par}`;
  const document = await openDocument('样本.rtf', text(source));
  assert.equal(document.format, 'rtf');
  const body = await readAll(document);
  assert.match(body, /Unicode：中文正文/u);
  assert.match(body, /GBK：中文/u);
  assert.match(body, /链接文字/u);
  assert.match(body, /\{大括号\}\t第二列/u);
  assert.doesNotMatch(body, /HYPERLINK|Arial|Hidden|AABBCC|example\.com/u);
});

test('RTF 支持 UTF-16 代理项并拒绝无效文件', () => {
  assert.match(rtfText(text(String.raw`{\rtf1\ansi\u-10179?\u-8704?}`)), /😀/u);
  assert.throws(() => openRtfDocument(text('not rtf')), /有效的 RTF/u);
});

test('RTF 支持十六进制大小写并在分组结束后恢复代码页', () => {
  const source = String.raw`{\rtf1\ansi\ansicpg1252 \'e9{\ansicpg1251 \'C6}{\ansicpg936 \'D6\'D0}\'e0\'Q0A}`;
  assert.equal(rtfText(text(source)), 'éЖ中àA');
});

test('RTF 的解码块保持原有 UTF-8 边界和 BOM 处理', () => {
  const prefix = 'A'.repeat(65_535);
  const split = String.raw`{\rtf1\ansi\ansicpg65001 ${prefix}\'E2\'82\'AC}`;
  const bom = String.raw`{\rtf1\ansi\ansicpg65001 \'eF\'bb\'bfA\par \'EF\'BB\'BFB}`;
  assert.equal(rtfText(text(split)), prefix + '\uFFFD\uFFFD\uFFFD');
  assert.equal(rtfText(text(bom)), 'A\nB');
});
