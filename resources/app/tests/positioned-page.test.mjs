import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { sentences } from '../renderer/playback.mjs';
import * as positionedPage from '../renderer/positioned-page.mjs';

const { placeTextSheet } = positionedPage;

function fixture(texts) {
  const context = {
    font: '',
    measureText(text) { return { width: text.length * 100, actualBoundingBoxRight: text.length * 100 }; },
  };
  const spans = texts.map((text, index) => ({
    textContent: text,
    dataset: { x: '.8', y: '.1', height: '.05', fontSize: '', rotation: 0, vertical: false, fitGroup: '' },
    style: {}, parentElement: { index },
  }));
  const sheet = {
    style: { setProperty() {} },
    querySelectorAll: () => spans,
    ownerDocument: { createElement: () => ({ getContext: () => context }) },
  };
  return { sheet, spans };
}

test('横排标题按实际宽度缩小且互不牵连', () => {
  const { sheet, spans } = fixture(['短标题', '一个非常非常非常长的横排标题']);
  spans[0].dataset.x = '.1';
  placeTextSheet(sheet, 500, 1000);
  const shortSize = Number.parseFloat(spans[0].style.fontSize);
  const longSize = Number.parseFloat(spans[1].style.fontSize);
  assert.equal(shortSize, 50);
  assert.ok(longSize < shortSize);
  assert.ok(longSize * spans[1].textContent.length <= 100.000001);
});

test('竖排文字保留按字宽计算的字号', () => {
  const { sheet, spans } = fixture(['我弥留之际']);
  spans[0].dataset.vertical = 'true';
  spans[0].dataset.fontSize = '.028';
  placeTextSheet(sheet, 500, 1000);
  assert.equal(Number.parseFloat(spans[0].style.fontSize), 28);
});

test('原版式一行跨句时按局部文字定位，保留原有文字和位置', () => {
  const { document } = parseHTML('<!doctype html><body></body>');
  const createElement = document.createElement.bind(document);
  document.createElement = tag => tag === 'canvas' ? { getContext: () => null } : createElement(tag);
  const source = '𠀋 ﬁ，完第一句。她继续。第三句。';
  const text = '𠀋 fi，完第一句。她继续。第三句。';
  const model = { items: [
    { x: .1, y: .15, height: .04, text },
    { x: .1, y: .2, height: .04, text: '一段没有与源文字对齐的文本' },
  ] };
  const sheet = positionedPage.makeTextSheet(document, model, source, sentences(source), { width: 500, height: 1000 });
  const [first, unmatched] = sheet.querySelectorAll('.positioned-text-run');
  assert.equal(first.dataset.sentence, '0');
  assert.equal(first.textContent, text);
  assert.equal(first.style.left, '50px');
  assert.equal(first.style.top, '150px');
  assert.equal(positionedPage.positionedSentenceAt(first, 0), 0);
  assert.equal(positionedPage.positionedSentenceAt(first, text.indexOf('她') - 1), 0);
  assert.equal(positionedPage.positionedSentenceAt(first, text.indexOf('她')), 1);
  assert.equal(positionedPage.positionedSentenceAt(first, text.indexOf('第', text.indexOf('她'))), 2);
  assert.equal(positionedPage.positionedSentenceAt(first, text.length), 2);
  assert.equal(positionedPage.positionedSentenceAt(first, NaN), undefined);
  assert.equal(positionedPage.positionedSentenceAt(unmatched, 0), undefined);
  const second = text.indexOf('她');
  const third = text.indexOf('第', second);
  assert.deepEqual(positionedPage.positionedSentenceOffsets(first, 0), [0, second]);
  assert.deepEqual(positionedPage.positionedSentenceOffsets(first, 1), [second, third]);
  assert.deepEqual(positionedPage.positionedSentenceOffsets(first, 2), [third, text.length]);
  assert.deepEqual(positionedPage.positionedSentenceOffsets(first, 0, 1), [0, third]);
  assert.deepEqual(positionedPage.positionedSentenceOffsets(first, 1, 2), [second, text.length]);
  assert.deepEqual(positionedPage.positionedSentenceOffsets(first, 0, 3), [0, text.length]);
  assert.equal(positionedPage.positionedSentenceOffsets(first, 3), undefined);
  assert.equal(positionedPage.positionedSentenceOffsets(first, undefined), undefined);
  assert.equal(positionedPage.positionedSentenceOffsets(unmatched, 0), undefined);
});
