import test from 'node:test';
import assert from 'node:assert/strict';
import { pageMeterWidth } from '../renderer/views.mjs';
import { outlineChapterAtPage } from '../renderer/reader-panels.mjs';
import { chapterTextAnchor, indexedChapterEntries } from '../renderer/reader-position.mjs';
import { sentences } from '../renderer/playback.mjs';
import { applyPdfPaper } from '../renderer/reader-paper.mjs';

test('页码区域按总页数扩展，避免四位及以上页码被裁切', () => {
  for (const count of [1, 9, 10, 99, 100, 999]) assert.equal(pageMeterWidth(count), 119);
  for (const count of [1000, 3453, 4201, 9999]) assert.equal(pageMeterWidth(count), 135);
  assert.equal(pageMeterWidth(10000), 151);
  assert.equal(pageMeterWidth(99999), 151);
});

test('同页目录优先保留明确选择，未选择时从该页第一项开始', () => {
  const main = { title: '第二章', page: 12 };
  const child = { title: '地理背景', page: 12 };
  const later = { title: '第三章', page: 18 };
  const rows = [main, child, { title: '结构标题', page: null }, later].map(entry => ({ entry }));
  assert.equal(outlineChapterAtPage(rows, 12), main);
  assert.equal(outlineChapterAtPage(rows, 12, child), child);
  assert.equal(outlineChapterAtPage(rows, 17, child), child);
  assert.equal(outlineChapterAtPage(rows, 18, child), later);
  assert.equal(outlineChapterAtPage(rows, 11, child), undefined);
});

test('无效页数安全回退到单页宽度', () => {
  for (const value of [undefined, null, '', 0, -10, NaN, Infinity]) assert.equal(pageMeterWidth(value), 119);
});


test('PDF 纸张主题保留灰度与彩色像素的透明度并恢复原图', () => {
  const width = 4, height = 2;
  const original = Uint8ClampedArray.of(
    255, 255, 255, 255, 223, 223, 223, 255, 220, 219, 221, 255, 223, 223, 223, 140,
    0, 0, 0, 255, 243, 225, 197, 188, 190, 191, 190, 255, 255, 255, 255, 50,
  );
  let displayed = original.slice();
  let writes = 0;
  const context = {
    getImageData: () => ({ width, height, data: displayed.slice() }),
    createImageData(width, height) {
      const bytes = width * height * 4;
      return { width, height, data: new Uint8ClampedArray(new ArrayBuffer(bytes + 4), 4, bytes) };
    },
    putImageData(image) {
      displayed = image.data.slice();
      writes++;
    },
  };
  const frame = { canvas: { width, height, getContext: () => context } };
  applyPdfPaper(frame, 'light', 30);
  assert.deepEqual([...displayed], [
    228, 228, 225, 255, 211, 211, 210, 255, 212, 211, 212, 255, 213, 213, 211, 140,
    0, 0, 0, 255, 243, 225, 197, 188, 190, 191, 190, 255, 231, 231, 228, 50,
  ]);
  applyPdfPaper(frame, 'light', 30);
  assert.equal(writes, 1);
  applyPdfPaper(frame, 'translucent', 35);
  assert.deepEqual([...displayed], [
    245, 238, 224, 166, 219, 216, 209, 210, 217, 213, 211, 220, 219, 216, 209, 116,
    0, 0, 0, 255, 243, 225, 197, 188, 190, 191, 190, 255, 245, 238, 224, 32,
  ]);
  applyPdfPaper(frame, 'dark', 35);
  assert.deepEqual(displayed, original);
  assert.equal(frame.paper, undefined);
});

test('出版信息和页码直接显示图片，目录与正文属于文字页', async () => {
  const { classifyPdfImagePage } = await import('../renderer/pdf-image-pages.mjs');
  const classify = (number, lines) => classifyPdfImagePage({
    number, pageCount: 101,
    textContent: { items: lines.map(str => ({ str })) },
    readVisual: async () => ({ profile: null, hasHiddenContent: false }),
  });
  assert.equal(await classify(3, ['图书在版编目（CIP）数据', 'ISBN 978-7-221-00000-0', 'Copyright © 2018']), 'imprint');
  assert.equal(await classify(4, ['译者 张某', '责任编辑 李某', '出版发行 甲出版社', '印刷 乙印刷厂', 'ISBN 978-7-221-00000-0']), 'imprint');
  assert.equal(await classify(4, ['目录', '版权信息', 'ISBN 附录', '第一章']), null);
  assert.equal(await classify(4, ['Table of Contents', 'ISBN 978-7-221-00000-0', 'CIP', 'All rights reserved']), null);
  assert.equal(await classify(19, ['正文中的版权争议与 ISBN 只是故事的一部分。', '第二段的正文继续。']), null);
  assert.equal(await classify(19, ['（49）']), 'folio');
  assert.equal(await classify(19, ['49', '今天天气很好。']), null);
});

test('PDF 正文判定保留稀疏页码与扉页出版信息', async () => {
  const { classifyPdfImagePage } = await import('../renderer/pdf-image-pages.mjs');
  const classify = (number, lines, readVisual) => classifyPdfImagePage({
    number, pageCount: 48, textContent: { items: lines.map(str => ({ str })) }, readVisual,
  });
  const unexpectedVisual = () => assert.fail('Should not load the image');
  const sparseVisual = async () => ({
    profile: { darkPaper: false, ink: 0, extentX: 0, extentY: 0, textBands: 0 },
    hasHiddenContent: false,
  });
  assert.equal(await classify(17, ['①②③', 'ＡＢＣ', 'αβγ', '普通正文', '后续行'], unexpectedVisual), null);
  assert.equal(await classify(17, ['①', 'Ｂ', 'γ', '4', '5'], sparseVisual), 'folio');
  assert.equal(await classify(17, ['第', '一二三四五六七八', '页'], sparseVisual), 'folio');
  assert.equal(await classify(48, ['版权信息', 'ISBN 978-123456', '版权所有', '读者', '版权页'], unexpectedVisual), 'imprint');
});

test('不均匀 PDF 图像采样保留 RGB 和半透明 RGBA 边缘像素', async () => {
  const { pdfRasterProfile } = await import('../renderer/pdf-image-pages.mjs');
  const width = 135, height = 179;
  const rgb = new Uint8Array(width * height * 3).fill(255);
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  rgb.set([0, 96, 0], rgb.length - 3);
  rgba.set([0, 96, 0, 128], rgba.length - 4);
  for (const data of [rgb, rgba]) {
    assert.deepEqual(pdfRasterProfile({ width, height, data }), {
      ink: 1 / (128 * 168), chroma: 1 / (128 * 168),
      paper: 255, darkPaper: false, highlightBands: 0, longestTextBand: 0,
      extentX: 1 / 128, extentY: 1 / 168, textBands: 0, denseTiles: 0,
    });
  }
});

test('已解码的图片中区分图像封面、竖排扉页、稀疏页码与正文', async () => {
  const { classifyPdfImagePage, pdfRasterProfile } = await import('../renderer/pdf-image-pages.mjs');
  const makeProfile = painted => {
    const width = 120, height = 160;
    const data = new Uint8ClampedArray(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 3;
        const pixel = painted(x, y);
        if (Array.isArray(pixel)) data.set(pixel, offset);
        else data.fill(pixel ? 90 : 247, offset, offset + 3);
      }
    }
    return pdfRasterProfile({ width, height, data });
  };
  const classify = (number, painted, { chapter = false, dominantRaster = true, text = [] } = {}) => classifyPdfImagePage({
    number, pageCount: 101, textContent: { items: text.map(str => ({ str })) },
    readVisual: async () => ({ profile: makeProfile(painted), hasHiddenContent: true, dominantRaster }),
    isSectionOpener: async () => chapter,
  });
  assert.equal(await classify(1, (x, y) => x > 20 && x < 91 && y > 25 && y < 113), 'cover');
  assert.equal(await classify(2, (x, y) => x > 70 && x < 74 && y > 32 && y < 123 && y % 3 === 0), 'title');
  assert.equal(await classify(42, (x, y) => x >= 65 && x < 70 && y > 146 && y < 151), 'folio');
  assert.equal(await classify(2, (x, y) => x > 10 && x < 110 && x % 4 < 2 && y > 20 && y < 130 && y % 5 === 0), null);
  assert.equal(await classify(2, (x, y) => x > 12 && x < 93 && x % 3 === 0 && [31, 40, 49].includes(y)), null);
  const darkCover = x => x < 90 ? [120, 25, 35] : [142, 132, 120];
  const invertedProse = (x, y) => x > 10 && x < 108 && y > 15 && y < 147 && y % 6 < 2 && x % 6 < 5
    ? [228, 228, 228] : [34, 34, 34];
  const paleCover = (x, y) => x >= 25 && x <= 87 && y >= 44 && y <= 65 ? [85, 128, 113]
    : x > 10 && x < 110 && x % 4 === 0 && (y === 15 || y === 118) ? [105, 105, 105] : [244, 247, 244];
  assert.equal(await classify(1, darkCover), 'cover');
  assert.equal(await classify(18, darkCover), null);
  assert.equal(await classify(1, invertedProse), null);
  assert.equal(await classify(1, paleCover), 'cover');
  const navySheet = (x, y) => x > 25 && x < 95 && y > 55 && y < 86 ? [72, 118, 225] : [0, 12, 76];
  const brightRows = (x, y) => x > 15 && x < 100 && y > 21 && y < 149 && y % 5 < 2 && x % 6 < 5
    ? [238, 239, 246] : [0, 12, 76];
  assert.equal(await classify(6, navySheet, { chapter: true }), 'title');
  assert.equal(await classify(45, (x, y) => x > 15 && x < 95 && y > 30 && y < 125, { chapter: true }), 'title');
  assert.equal(await classify(6, navySheet), null);
  assert.equal(await classify(6, navySheet, { chapter: true, dominantRaster: false }), null);
  assert.equal(await classify(6, brightRows, { chapter: true }), null);
  assert.equal(await classify(6, navySheet, { chapter: true, text: ['这是插图旁边的一段阅读正文，读者仍需要选择和翻译这段话。'] }), null);
});

test('同页重复章节保留独立正文位置，并按可见位置标记当前章', () => {
  const text = '😀 开场。\n\n  第一章 河岸\n一段过渡文字。\n\n第一章 河岸\n另一段文字。';
  const first = text.indexOf('第一章 河岸');
  const second = text.lastIndexOf('第一章 河岸');
  const chapters = indexedChapterEntries(text, 2, true);
  assert.deepEqual(chapters.map(chapter => chapter.location?.offset), [first, second]);
  const rows = chapters.map(entry => ({ entry }));
  assert.equal(outlineChapterAtPage(rows, 2, undefined, first - 1), undefined);
  assert.equal(outlineChapterAtPage(rows, 2, undefined, second - 1), chapters[0]);
  assert.equal(outlineChapterAtPage(rows, 2, undefined, second), chapters[1]);
  assert.equal(outlineChapterAtPage(rows, 3, undefined, 0), chapters[1]);
  const anchor = chapterTextAnchor(text, chapters[1].location, sentences(text), 2);
  assert.equal(sentences(text)[anchor.sentence].start + anchor.offset, second);
  assert.equal(chapterTextAnchor(text.replace('😀 开场。', '新的开场句子写在前面。'), chapters[1].location, sentences(text), 2), null);
  assert.equal(indexedChapterEntries(text, 2, false)[0].location, undefined);
});

test('夜读可作为独立阅读主题保留，未知主题仍回退纸白',async()=>{
 const { supportedPaper }=await import('../renderer/reader-panels.mjs');
 assert.equal(supportedPaper('night'),'night');
 assert.equal(supportedPaper('not-a-theme'),'light');
});

test('长句内不同可见行可分别加书签，同一字符换字号或上下轻移不重复', async () => {
  const { appendUniqueBookmark } = await import('../renderer/reader-position.mjs');
  assert.equal(sentences('山海'.repeat(1024) + '。').length, 1);
  const first = { page: 4, segment: 0, id:'a' };
  const line = { ...first, id:'b', line: { offset:700, y:-8, typeSize:20 } };
  const initial = [first];
  assert.equal(appendUniqueBookmark(initial, { ...line, line:{offset:0, y:2} }), initial);
  const added = appendUniqueBookmark(initial, line);
  assert.deepEqual(added, [first, line]);
  assert.equal(appendUniqueBookmark(added, { ...line, line:{ offset:700, y:10, typeSize:18 } }), added);
  assert.equal(initial.length, 1);
});

test('书签导航按句内偏移选择最近的可见行，兼容旧版无行坐标书签', async () => {
  const { bookmarkIndexAt } = await import('../renderer/reader-position.mjs');
  const list = [{ page:4, segment:0 }, { page:4, segment:0, line:{offset:700} },
    { page:4, segment:1, line:{offset:690} }, { page:5, segment:0, line:{offset:690} }];
  assert.equal(bookmarkIndexAt(list, {page:4, sentence:0, line:{offset:690}}), 1);
  assert.equal(bookmarkIndexAt(list, {page:4, sentence:0}), 0);
  assert.equal(bookmarkIndexAt(list, {page:4, sentence:1}), 2);
  assert.equal(bookmarkIndexAt(list, {page:3, sentence:0}), -1);
  assert.equal(bookmarkIndexAt(list, null), -1);
});

test('PDF重绘完成后仅原页同一选区能继续打开菜单',async()=>{
 const {sameMenuSelection}=await import('../renderer/reader-position.mjs');
 const node={},tail={};
 const selection={text:'清晨',range:{startContainer:node,startOffset:1,endContainer:tail,endOffset:3}};
 const snapshot={...selection.range};
 assert(sameMenuSelection(snapshot,selection));
 for(const change of [{startContainer:{}},{startOffset:0},{endContainer:{}},{endOffset:4}])
   assert(!sameMenuSelection(snapshot,{...selection,range:{...selection.range,...change}}));
 assert(!sameMenuSelection(snapshot,undefined));
});
test('Ctrl+G 选中跳页，输入法组词、长按及系统组合键不触发',async()=>{
 const {isPageFocusShortcut}=await import('../renderer/keyboard-navigation.mjs');
 const key={key:'g',ctrlKey:true};
 assert.equal(isPageFocusShortcut(key),true);
 assert.equal(isPageFocusShortcut({key:'G',metaKey:true}),true);
 for(const change of [{key:'n'},{repeat:true},{ctrlKey:false},{shiftKey:true},{altKey:true},{isComposing:true},{keyCode:229}]){
  assert.equal(isPageFocusShortcut({...key,...change}),false);
 }
});