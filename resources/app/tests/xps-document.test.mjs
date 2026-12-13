import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { xpsFixture } from './xps-fixture.mjs';
import { readXps } from '../renderer/xps-document.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DOMParser: XmlParser } = require('@xmldom/xmldom');
globalThis.DOMParser = class {
  parseFromString(source, mime) {
    return new XmlParser().parseFromString(source, mime === 'text/html' ? 'application/xhtml+xml' : mime);
  }
};

test('XPS 提取固定页、Glyphs、矢量路径与内嵌图片', () => {
  const image = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const pages = readXps(xpsFixture(image));
  assert.equal(pages.length, 2);
  assert.equal(pages[0].width, 640);
  assert.equal(pages[0].height, 960);
  assert.match(pages[0].text, /XPS 原生验收/u);
  assert.match(pages[0].svg, /文字与矢量边框/u);
  assert.match(pages[0].svg, /<path d="M 40,40 L 600,40 600,920 40,920 z"/u);
  assert.match(pages[1].svg, /^<svg[\s\S]*data:image\/jpeg;base64,/u);
  assert.match(pages[1].text, /内嵌图片/u);
});

test('无 FixedPage 或损坏 XPS 返回明确错误', () => {
  assert.throws(() => readXps(zipSync({ 'note.txt': strToU8('empty') })), /没有可读取的 FixedPage/u);
  assert.throws(() => readXps(strToU8('not xps')), /XPS.*(?:损坏|加密|无效)/u);
});

test('XPS 按自然页码排列，并复用相对路径和绝对路径指向的同一内嵌图片', t => {
  const image = fs.readFileSync(new URL('./fixtures/cbz/page1.jpg', import.meta.url));
  const page = (label, source) => strToU8(`<FixedPage Width="640" Height="960">
    <Path><Path.Fill><ImageBrush ImageSource="${source}" Viewport="1,2,30,40"/></Path.Fill></Path>
    <Glyphs UnicodeString="${label}"/>
    </FixedPage>`);
  const archive = zipSync({
    'Pages/10.fpage': page('Tenth', '../Resources/logo.jpg'),
    'Pages/2.fpage': page('Second', '/Resources/l%6fgo.jpg'),
    'Resources/logo.jpg': image,
  });
  const encode = t.mock.method(globalThis, 'btoa');
  const descriptor = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
  try {
    Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: undefined, configurable: true });
    const pages = readXps(archive);
    assert.deepEqual(pages.map(({ name, text }) => [name, text]), [['page1.jpg', 'Second'], ['page2.jpg', 'Tenth']]);
    for (const { svg } of pages) {
      assert.ok(svg.includes(`href="data:image/jpeg;base64,${image.toString('base64')}" x="1" y="2" width="30" height="40"`));
    }
    assert.equal(encode.mock.callCount(), 1);

    let nativeCalls = 0;
    Object.defineProperty(Uint8Array.prototype, 'toBase64', {
      configurable: true,
      value() {
        nativeCalls++;
        return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString('base64');
      },
    });
    assert.deepEqual(readXps(archive), pages);
    assert.equal(nativeCalls, 1);
    assert.equal(encode.mock.callCount(), 1);
  } finally {
    if (descriptor) Object.defineProperty(Uint8Array.prototype, 'toBase64', descriptor);
    else delete Uint8Array.prototype.toBase64;
  }
});

test('XPS 图片引用含无效百分号转义时保留解码错误', () => {
  const archive = zipSync({
    '1.fpage': strToU8('<FixedPage><Path><ImageBrush ImageSource="/%QZ.jpg"/></Path></FixedPage>'),
  });
  assert.throws(() => readXps(archive), URIError);
});
