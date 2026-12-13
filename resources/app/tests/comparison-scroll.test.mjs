import test from 'node:test';
import assert from 'node:assert/strict';
import { createComparisonScrollSync, revealComparisonContent, syncComparisonScroll } from '../renderer/comparison-scroll.mjs';

function surface(width, height, clientWidth, clientHeight, top = 0, left = 0) {
  return { scrollWidth: width, scrollHeight: height, clientWidth, clientHeight, scrollTop: top, scrollLeft: left };
}

test('原页与正文按可滚动比例双向联动且不会循环', () => {
  const original = surface(800, 1000, 400, 500);
  const reading = surface(1200, 1400, 600, 600, 600, 300);
  assert.equal(syncComparisonScroll(reading, original), true);
  assert.equal(original.scrollTop, 375);
  assert.equal(original.scrollLeft, 200);
  assert.equal(syncComparisonScroll(original, reading), false);
  assert.equal(reading.scrollTop, 600);
  assert.equal(reading.scrollLeft, 300);

  const noOverflow = surface(300, 400, 300, 400, 50, 40);
  assert.equal(syncComparisonScroll(original, noOverflow), true);
  assert.equal(noOverflow.scrollTop, 0);
  assert.equal(noOverflow.scrollLeft, 0);
  assert.equal(syncComparisonScroll(original, original), false);
});


test('两栏滚动范围不对称时，联动回调保留手动位置和未联动的轴', () => {
  class Pane {
    constructor(isOriginal, vertical, horizontal) {
      this.classList = { contains: name => isOriginal && name === 'pdf-surface' };
      this.clientWidth = this.clientHeight = 300;
      this.scrollWidth = 300 + horizontal;
      this.scrollHeight = 300 + vertical;
      this.left = this.top = 0;
    }

    matches() { return true; }
    get scrollLeft() { return this.left; }
    set scrollLeft(value) { this.left = Math.round(value); }
    get scrollTop() { return this.top; }
    set scrollTop(value) { this.top = Math.round(value); }
  }

  const original = new Pane(true, 850, 100);
  const text = new Pane(false, 40, 0);
  original.parentElement = text.parentElement = {
    classList: { contains: name => name === 'has-comparison' },
    querySelector: query => query.endsWith('text-surface') ? text : original,
  };
  const element = globalThis.Element;
  globalThis.Element = Pane;
  try {
    let scroll;
    createComparisonScrollSync({ addEventListener: (type, listener) => { scroll = listener; } });
    original.scrollTop = 354;
    original.scrollLeft = 65;
    scroll({ target: original });
    assert.equal(text.scrollTop, 17);
    scroll({ target: text });
    assert.equal(original.scrollTop, 354);
    assert.equal(original.scrollLeft, 65);

    text.scrollTop = 20;
    scroll({ target: text });
    assert.equal(original.scrollTop, 425);
    assert.equal(original.scrollLeft, 65);
  } finally {
    if (element === undefined) delete globalThis.Element;
    else globalThis.Element = element;
  }
});

function comparisonWithText(top, bottom) {
  const calls = [];
  const run = {
    textContent: '章节标题',
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top }),
    scrollIntoView: options => calls.push(options),
  };
  const surface = {
    getBoundingClientRect: () => ({ top: 100, bottom: 500 }),
    querySelectorAll: () => [run],
  };
  return { body: { querySelector: () => surface }, calls };
}

test('稀疏页只在没有任何可见文字时定位第一处内容', () => {
  const offscreen = comparisonWithText(600, 650);
  assert.equal(revealComparisonContent(offscreen.body), true);
  assert.deepEqual(offscreen.calls, [{ block: 'center', inline: 'nearest' }]);

  const visible = comparisonWithText(200, 250);
  assert.equal(revealComparisonContent(visible.body), false);
  assert.deepEqual(visible.calls, []);

  const blankEdge = comparisonWithText(480, 800);
  assert.equal(revealComparisonContent(blankEdge.body), true);
  assert.deepEqual(blankEdge.calls, [{ block: 'center', inline: 'nearest' }]);

  const empty = comparisonWithText(0, 0);
  empty.body.querySelector = () => ({ getBoundingClientRect: () => ({ top: 0, bottom: 0 }), querySelectorAll: () => [] });
  assert.equal(revealComparisonContent(empty.body), false);
});


test('同页刷新和缩放锚点恢复后都重新检查稀疏正文可见性', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../renderer/app.mjs', import.meta.url), 'utf8');
  const call = source.match(/if \(([^\n]+)\) \{(?:\s*\/\/[^\n]*)?\s+revealComparisonContentAfterLayout\(body,/);
  assert.ok(call, '阅读器应在渲染后检查对照正文可见性');
  assert.match(call[1], /view === 'compare'/);
  assert.match(call[1], /!bottom/);
  assert.match(call[1], /!locate/);
  assert.doesNotMatch(call[1], /previousRenderedPage/, '同页刷新重置滚动位置后也必须重新定位不可见正文');
  assert.doesNotMatch(call[1], /!anchor\b/, '缩放锚点恢复为空白时也必须重新定位');
  assert.doesNotMatch(call[1], /!textSheetAnchor\b/, '文字锚点恢复为空白时也必须重新定位');
  const syncAt = source.indexOf('readerTranslation.sync({ doc, page, view, body: textSurface || body');
  const revealAt = source.indexOf('revealComparisonContentAfterLayout(body', syncAt);
  assert.ok(syncAt >= 0 && revealAt > syncAt, '翻译提示条更新后才能测量最终正文位置');
});


test('翻译提示条改变布局后在下一帧重新定位且忽略过期页面', async () => {
  const { revealComparisonContentAfterLayout } = await import('../renderer/comparison-scroll.mjs');
  const previousFrame = globalThis.requestAnimationFrame;
  let frame;
  let current = true;
  let rect = { top: 415, bottom: 1000, height: 585 };
  const calls = [];
  const run = {
    textContent: '章节标题',
    getBoundingClientRect: () => rect,
    scrollIntoView: options => calls.push(options),
  };
  const surface = {
    getBoundingClientRect: () => ({ top: 100, bottom: 500 }),
    querySelectorAll: () => [run],
  };
  const body = { querySelector: () => surface };
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1; };
  try {
    assert.equal(revealComparisonContentAfterLayout(body, () => current), false, '首次测量仍有 85 像素可见');
    assert.equal(typeof frame, 'function');
    assert.deepEqual(calls, []);
    rect = { top: 480, bottom: 1000, height: 520 };
    assert.equal(frame(), true, '布局变化后只剩 20 像素空白边缘，需要定位');
    assert.deepEqual(calls, [{ block: 'center', inline: 'nearest' }]);
    current = false;
    assert.equal(frame(), false, '过期渲染不得再滚动当前页面');
    assert.deepEqual(calls, [{ block: 'center', inline: 'nearest' }]);
  } finally {
    globalThis.requestAnimationFrame = previousFrame;
  }
});


test('多段稀疏内容能够同屏时按整组中心定位', () => {
  const calls = [];
  const makeRun = (text, top, bottom, left, right) => ({
    textContent: text,
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top, left, right, width: right - left }),
    scrollIntoView: options => calls.push(options),
  });
  const title = makeRun('与男人结合', 600, 700, 600, 660);
  const french = makeRun('Maquée avec un mec', 750, 790, 400, 680);
  const surface = {
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 400, width: 400 }),
    querySelectorAll: () => [title, french],
  };
  const body = { querySelector: () => surface };
  assert.equal(revealComparisonContent(body), true);
  assert.equal(surface.scrollTop, 395);
  assert.equal(surface.scrollLeft, 340);
  assert.deepEqual(calls, [], '整组同屏时不应只定位第一段而把后续内容挤出视口');
});


test('缩放只接受阅读区域内的指针并忽略下拉框坐标', async () => {
  const { readerPointerWithin } = await import('../renderer/comparison-scroll.mjs');
  const originalTarget = {};
  const textTarget = {};
  const toolbarTarget = {};
  const original = { contains: target => target === originalTarget };
  const text = { contains: target => target === textTarget };
  const originalPointer = { target: originalTarget, clientX: 100, clientY: 200 };
  const textPointer = { target: textTarget, clientX: 300, clientY: 400 };
  const toolbarPointer = { target: toolbarTarget, clientX: 1400, clientY: 918 };
  assert.equal(readerPointerWithin(originalPointer, original, text), originalPointer);
  assert.equal(readerPointerWithin(textPointer, original, text), textPointer);
  assert.equal(readerPointerWithin(toolbarPointer, original, text), undefined);
  assert.equal(readerPointerWithin(undefined, original, text), undefined);
});


test('稀疏组只有部分文字可见时也会横纵整组定位', () => {
  const calls = [];
  const makeRun = (text, top, bottom, left, right) => ({
    textContent: text,
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top, left, right, width: right - left }),
    scrollIntoView: options => calls.push(options),
  });
  const title = makeRun('与男人结合', 200, 300, 710, 770);
  const french = makeRun('Maquée avec un mec', 250, 280, 100, 300);
  const surface = {
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 700, width: 700 }),
    querySelectorAll: () => [title, french],
  };
  const body = { querySelector: () => surface };
  assert.equal(revealComparisonContent(body), true, '另一段文字完全横向出界时不能只凭法文可见就放弃定位');
  assert.equal(surface.scrollTop, -50);
  assert.equal(surface.scrollLeft, 85);
  assert.deepEqual(calls, []);
});


test('稀疏组边缘只有少量裁切时也按完整边界重新定位', () => {
  const calls = [];
  const makeRun = (text, top, bottom, left, right) => ({
    textContent: text,
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top, left, right, width: right - left }),
    scrollIntoView: options => calls.push(options),
  });
  const title = makeRun('与男人结合', 200, 300, 600, 650);
  const french = makeRun('Maquée avec un mec', 250, 280, 100, 710);
  const surface = {
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 700, width: 700 }),
    querySelectorAll: () => [title, french],
  };
  const body = { querySelector: () => surface };
  assert.equal(revealComparisonContent(body), true, '每段都露出48像素仍不足以证明整组没有裁切');
  assert.equal(surface.scrollTop, -50);
  assert.equal(surface.scrollLeft, 55);
  assert.deepEqual(calls, []);
});


test('高倍率内容组高于视口时直接居中第一段而非依赖嵌套滚动', () => {
  const calls = [];
  const makeRun = (text, top, bottom, left, right) => ({
    textContent: text,
    getBoundingClientRect: () => ({ top, bottom, height: bottom - top, left, right, width: right - left }),
    scrollIntoView: options => calls.push(options),
  });
  const title = makeRun('与男人结合', 700, 1200, 600, 700);
  const french = makeRun('Maquée avec un mec', 1400, 1500, 200, 600);
  const surface = {
    scrollTop: 0,
    scrollLeft: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 700, width: 700 }),
    querySelectorAll: () => [title, french],
  };
  const body = { querySelector: () => surface };
  assert.equal(revealComparisonContent(body), true);
  assert.equal(surface.scrollTop, 650);
  assert.equal(surface.scrollLeft, 300);
  assert.deepEqual(calls, [], '多段高倍率内容不应依赖对嵌套容器无效的 scrollIntoView');
});
