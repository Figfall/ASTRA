import test from 'node:test';
import assert from 'node:assert/strict';
import { createSearchBodyCache, findLocations, replaceChangedSearchHits } from '../renderer/reader-panels.mjs';
import { searchResultExcerpt, searchResultSnippet } from '../renderer/search-excerpt.mjs';

test('同一长句的多个命中显示各自上下文', () => {
  const text = `${'前文'.repeat(30)}布蕾蒂${'中段'.repeat(30)}布蕾蒂${'后文'.repeat(30)}`;
  const hits = findLocations({ text, excluded: [] }, '布蕾蒂', 10);
  assert.equal(hits.length, 2);
  const excerpts = hits.map(hit => searchResultExcerpt(hit));
  assert.notEqual(excerpts[0], excerpts[1]);
  for (const excerpt of excerpts) {
    assert.match(excerpt, /布蕾蒂/u);
    assert.ok(excerpt.length <= 77);
  }
  assert.ok(excerpts[1].startsWith('…'));
});

test('已达到上限时更新前面的页，补回未显示的较晚命中', () => {
  const real = new Map([[1, []], [2, ['b1', 'b2', 'b3']], [3, ['c1', 'c2']], [4, ['d1', 'd2']]]);
  const read = (page, cap) => real.get(page).slice(0, cap).map(text => ({ page, text }));
  const before = [{ page: 1, text: 'a1' }, { page: 1, text: 'a2' }, { page: 2, text: 'b1' }];
  const items = replaceChangedSearchHits(before, [1, 4], read, { limit: 3, cachedPages: () => [1, 2, 3, 4] });
  assert.deepEqual(items.map(item => item.text), ['b1', 'b2', 'b3']);
  real.set(2, []);
  const after = replaceChangedSearchHits(items, [2], read, { limit: 3, cachedPages: () => [1, 2, 3, 4] });
  assert.deepEqual(after.map(item => item.text), ['c1', 'c2', 'd1']);
});

test('短摘要和缺失命中位置保持完整可读', () => {
  assert.equal(searchResultExcerpt({ text: ' 简短\n内容 ' }), '简短 内容');
  assert.equal(searchResultExcerpt({ text: '布蕾蒂', offset: 0 }), '布蕾蒂');
});

test('全书查找复用页面正文，同时使用重做 OCR 后的文字和最新排除区域', () => {
  const cache = createSearchBodyCache();
  const first = { text: '第一句。ＡＢＣ\n  test。', excluded: [{ text: 'ＡＢＣ test' }] };
  const second = { text: '第二句。无命中。', excluded: [{ text: 'ＡＢＣ test' }] };
  for (const layout of [first, first, second]) {
    const expected = findLocations(layout, 'abc test', 10);
    assert.deepEqual(findLocations(layout, 'abc test', 10, cache(1, layout.text)), expected);
  }
  assert.equal(cache(1, second.text), '第二句。无命中。');
  assert.equal(cache(2, first.text), '第一句。abc test。');
});

test('找到足够的匹配后结束分句，保留前面的句子和偏移', t => {
  const segment = Intl.Segmenter.prototype.segment;
  let scanned = 0;
  t.mock.method(Intl.Segmenter.prototype, 'segment', function (text) {
    const segments = segment.call(this, text);
    return {
      *[Symbol.iterator]() {
        for (const item of segments) {
          scanned++;
          yield item;
        }
      },
    };
  });
  const text = '甲藏书。乙藏书。' + '这里是其余正文。'.repeat(200);
  const hits = findLocations({ text }, '藏书', 2);
  assert.deepEqual(hits.map(({ sentence, text, offset }) => [sentence, text, offset]), [
    [0, '甲藏书。', 1],
    [1, '乙藏书。', 1],
  ]);
  assert.ok(scanned <= 3, `只需要最前面的句子，实际分段 ${scanned} 次`);
});

test('摘要标记对应的第二处命中，保留原始全角字形', () => {
  const text = 'ﬃ'.repeat(36) + '前文ＡＢＣ test，中间仍在同一句，ＡＢＣ  TEST 是第二处。';
  const hits = findLocations({ text, excluded: [] }, 'abc test', 10);
  assert.equal(hits.length, 2);
  const first = searchResultSnippet(hits[0], 'abc test');
  const second = searchResultSnippet(hits[1], 'abc test');
  assert.equal(first.match, 'ＡＢＣ test');
  assert.equal(second.match, 'ＡＢＣ TEST');
  assert.match(second.before, /ＡＢＣ test.*同一句，$/u);
  assert.match(second.after, /^ 是第二处。/u);
});

test('摘要标记原样保留有尖括号的命中文本', () => {
  assert.deepEqual(searchResultSnippet({ text: '词 <em> 与其他字', offset: 2 }, '<em>'),
    { before: '词 ', match: '<em>', after: ' 与其他字' });
});
