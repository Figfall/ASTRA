import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import {
  filterMayMatch, foldLibraryText, libraryFilter, matchLibraryPage,
  maxPagesPerBook, parseLibraryQuery, searchLibrary,
} from '../renderer/library-search-engine.mjs';
import { createLibrarySearch } from '../renderer/library-search.mjs';

function memoryStore() {
  const books = new Map(), blocks = new Map();
  return {
    reads: 0, deletes: 0,
    async get(id) { return structuredClone(books.get(id)); },
    async list() { return [...books.values()]; },
    async filters(id) { return [...blocks.get(id).values()].map(({ block, bits }) => ({ block, bits })); },
    async read(id, block) { this.reads++; return blocks.get(id).get(block).rows; },
    async put(entry, bits, rows) {
      if (!blocks.has(entry.id)) blocks.set(entry.id, new Map());
      blocks.get(entry.id).set(entry.blocks, { block: entry.blocks, bits, rows });
      books.set(entry.id, structuredClone(entry));
    },
    async remove(id) { this.deletes++; books.delete(id); blocks.delete(id); },
    close() {},
  };
}

function fixture(pages) {
  const store = memoryStore();
  let active = 0;
  const reads = [], opens = [], closes = [], hits = [], errors = [];
  const books = Object.keys(pages).map(id => ({ id, title: id, fileName: id + '.epub', revision: id + '-1' }));
  const params = {
    books, store, signal: new AbortController().signal,
    async getRevision(book) { return book.revision; },
    async openSource(book) {
      const { id, revision } = book;
      if (pages[id] instanceof Error) throw pages[id];
      assert.equal(active, 0);
      active++;
      opens.push(id);
      return {
        revision, pageCount: pages[id].length,
        async readPage(page) {
          reads.push([id, page]);
          const text = pages[id][page - 1];
          if (text instanceof Error) throw text;
          return text;
        },
        async close() { active--; closes.push(id); },
      };
    },
    report(event) {
      if (event.type === 'hit') hits.push([event.book.id, event.hit.page, event.hit.text]);
      if (event.type === 'error') errors.push([event.book.id, event.error.message]);
    },
  };
  return { params, store, books, reads, opens, closes, hits, errors,
    search: (text, options) => searchLibrary({ ...params, terms: parseLibraryQuery(text), ...options }) };
}

test('空格分词、中文及英文引号短语和全半角统一，关键词必须同页', () => {
  assert.deepEqual(parseLibraryQuery('　春天　“Old　 Man” 春天 "SEA 船" ＡＳＴＲＡ '),
    ['春天', 'old man', 'sea 船', 'astra']);
  assert.deepEqual(parseLibraryQuery('"" “  ”'), []);
  assert.equal(matchLibraryPage(3, '春天的海', ['海', '船']), undefined);
  assert.equal(matchLibraryPage(3, '春天的海', []), undefined);
  assert.equal(matchLibraryPage(3, '海 船', parseLibraryQuery('海船')).text, '海 船');
  const result = matchLibraryPage(8, 'A quiet SEA, an old man. Sea.', parseLibraryQuery('“old man” sea'));
  assert.equal(result.text, 'SEA');
  assert.deepEqual(result.pieces.filter(piece => piece.match).map(piece => piece.value), ['SEA', 'old man', 'Sea']);
});

test('OCR 折行、扩展汉字、组合字和连字仍返回原文 UTF-16 范围', () => {
  for (const [text, term, expected] of [
    ['🍎　ﬁle   春 \n 天的海', '春天', '春 \n 天'],
    ['甲\n乙丙', '甲', '甲'],
    ['甲\n乙丙', '乙', '乙'],
    ['𠮷\n祥如意', '𠮷祥', '𠮷\n祥'],
    ['正文 Ｔｈｅ\t   SEA and sky', '"the sea"', 'Ｔｈｅ\t   SEA'],
    ['组合 e\u0301 與 café', 'é', 'e\u0301'],
    ['A 𝟙 apples   e\u0301ﬃce', 'ffi', 'ﬃ'],
    ['🙂ﬁ 讀書', '讀', '讀'],
    ['e\u0301👀ﬁ', '👀', '👀'],
    ['e\u0301👀ﬁ', 'é', 'e\u0301'],
  ]) {
    const hit = matchLibraryPage(2, text, parseLibraryQuery(term));
    assert.equal(hit.page, 2);
    assert.equal(hit.start, text.indexOf(expected));
    assert.equal(hit.end, text.indexOf(expected) + expected.length);
    assert.equal(hit.text, expected);
  }
  const context = matchLibraryPage(1, '初春' + '山'.repeat(20_000) + '明月', ['初春', '明月']);
  assert.deepEqual(context.pieces.filter(item => item.match).map(item => item.value), ['初春', '明月']);
  assert.ok(context.pieces.map(item => item.value).join('').length < 180);
});

test('分块过滤器保留单字、双字、代理对及长词，空白分块无需读正文', () => {
  assert.equal(filterMayMatch(libraryFilter([]), ['空']), false);
  const sample = ['读者📖與月亮', '蔚蓝的天空   ＡｓＴｒＡ', '飞\n翔!'].map(foldLibraryText);
  const filter = libraryFilter(sample);
  for (const body of sample) {
    for (let i = 0; i < body.length; i++) {
      for (let j = i + 1; j <= body.length; j++) assert.ok(filterMayMatch(filter, [body.slice(i, j)]));
    }
  }
  assert.equal(filterMayMatch(filter, ['飞翔', '读者', 'astra']), true);
  assert.equal(filterMayMatch(filter, ['不在此处']), false);
});

test('跨书结果保留来源和页号，二次查找按分块读取，修订变化只重建目标书', async () => {
  const pages = { 甲: ['清晨', '风吹过船帆', '', '云雾'], 乙: ['船帆', '日出', '风吹过白色船帆'] };
  const f = fixture(pages);
  const first = await f.search('风 船帆');
  assert.deepEqual(f.hits, [['甲', 2, '风'], ['乙', 3, '风']]);
  assert.equal(first.books, 2);
  assert.equal(first.readable, 6);
  assert.equal(first.empty, 1);
  assert.deepEqual(f.opens, f.closes);
  assert.equal((await f.search('不存在的短语')).cached, 2);
  assert.equal(f.store.reads, 0);
  assert.equal((await f.search('船帆')).matched, 3);
  assert.deepEqual(f.opens, ['甲', '乙']);
  pages.甲[1] = '校对后的内容';
  f.books[0].revision = '甲-2';
  assert.equal((await f.search('校对')).matched, 1);
  assert.deepEqual(f.opens, ['甲', '乙', '甲']);
  assert.equal((await f.search('船帆')).matched, 2);
  assert.equal((await f.search('', { rebuild: true })).cached, 0);
  assert.deepEqual(f.opens, f.closes);
});

test('停止后关闭源文件，保留完整分块并从下一页接续，不漏已建索引的命中', async () => {
  const f = fixture({ first: Array.from({ length: 112 }, (_, page) => '分块' + page), second: ['尾页'] });
  const controller = new AbortController();
  await assert.rejects(f.search('', { signal: controller.signal, report(event) {
    if (event.page === 54 && event.type === 'progress') controller.abort();
  } }), { name: 'AbortError' });
  assert.deepEqual(f.closes, ['first']);
  const stored = await f.store.get('first');
  assert.ok(stored.visited > 0 && stored.visited < 54);
  f.reads.length = 0;
  const next = await f.search('分块');
  assert.equal(next.matched, 112);
  assert.equal(next.shown, maxPagesPerBook);
  assert.deepEqual(f.reads[0], ['first', stored.visited + 1]);
  assert.equal(f.hits[0][1], 1);
  assert.deepEqual(f.opens, f.closes);
});

test('密码书不缓存、坏页与缺失来源单独计数，后续书籍仍可查找', async () => {
  const f = fixture({ 密码: ['秘密'], 遗失: new Error('原件丢失'), 残页: [new Error('坏页'), '文字'], 完好: ['文字'] });
  f.books[0].protected = true;
  const result = await f.search('文字');
  assert.equal(result.failed, 1);
  assert.equal(result.unavailable, 2);
  assert.equal(result.matched, 2);
  assert.deepEqual(f.opens, ['残页', '完好']);
  assert.deepEqual(f.opens, f.closes);
  assert.equal(await f.store.get('密码'), undefined);
  assert.deepEqual(f.errors.map(([id]) => id), ['密码', '遗失']);
});

test('写入配额不足时继续直接查找，未核验的索引不会复用', async () => {
  const f = fixture({ one: ['测试'], two: ['测试'] });
  f.store.put = async () => { throw new Error('Quota'); };
  const result = await f.search('测试');
  assert.equal(result.writeErrors, 2);
  assert.equal(result.matched, 2);
  assert.equal((await f.search('测试', { store: null })).matched, 2);
  const other = fixture({ old: ['原版'] });
  await other.search('原版');
  const unavailable = await other.search('原版', { getRevision() { throw new Error('原件已变更'); } });
  assert.equal(unavailable.unavailable, 1);
  assert.equal(unavailable.matched, 0);
});

test('对话框安全显示原文，命中可跳转，定向查书和重复失效清理有效', async t => {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
  Object.defineProperty(window.HTMLSelectElement.prototype, 'value', {
    set(value) { this.setAttribute('value', value); }, get() { return this.getAttribute('value'); },
  });
  t.after(() => Object.defineProperty(window.HTMLSelectElement.prototype, 'value', descriptor));
  t.mock.method(document, 'createElement', (create => tag => {
    const element = create(tag);
    if (tag === 'dialog') {
      element.showModal = () => { element.open = true; };
      element.close = () => { element.open = false; };
    }
    if (tag === 'input') element.select = () => {};
    return element;
  })(document.createElement.bind(document)));
  globalThis.document = document;
  t.after(() => { delete globalThis.document; });
  const f = fixture({ one: ['<em>关键词</em>'], two: ['关键词'] });
  f.books[0].favorite = true;
  f.books[1].collections = ['书单'];
  const jumps = [];
  const modal = createLibrarySearch({ ...f.params, openStore: async () => f.store,
    state: { books: f.books }, application: document.querySelector('main'), goTo: (...args) => jumps.push(args) });
  t.after(() => modal.destroy());
  async function settle() {
    for (let i = 0; i < 100 && document.querySelector('dialog[data-running]'); i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(document.querySelector('dialog[data-running]'), null);
  }
  modal.open('关键词', 'one');
  await settle();
  assert.equal(document.querySelectorAll('.ls-hit').length, 1);
  assert.equal(document.querySelector('.ls-snippet').textContent, '<em>关键词</em>');
  assert.equal(document.querySelector('.ls-snippet em'), null);
  assert.equal(document.querySelector('.ls-snippet mark').textContent, '关键词');
  document.querySelector('.ls-hit').click();
  assert.deepEqual(jumps, [['one', { page: 1, start: 4, end: 7, text: '关键词' }]]);
  modal.open('关键词');
  await settle();
  assert.equal(document.querySelectorAll('.ls-hit').length, 2);
  modal.open('关键词', 'favorite');
  await settle();
  assert.equal(document.querySelectorAll('.ls-hit').length, 1);
  assert.equal(document.querySelector('.ls-group h3 span').textContent, 'one');
  modal.open('关键词', 'collection/书单');
  await settle();
  assert.equal(document.querySelectorAll('.ls-hit').length, 1);
  assert.equal(document.querySelector('.ls-group h3 span').textContent, 'two');
  const deletes = f.store.deletes;
  await Promise.all([modal.invalidate('one'), modal.invalidate('one')]);
  assert.equal(f.store.deletes, deletes + 1);
  await modal.remove('two');
  assert.equal(document.querySelectorAll('.ls-hit').length, 0);
  assert.equal((await f.store.list()).length, 0);
});


test('临时读页失败不封死索引，修复后重用之前完成的块', async () => {
  const pages = [...Array(48).fill('前缀'), new Error('暂不可读'), '尾页'];
  const f = fixture({ one: pages });
  const first = await f.search('尾页');
  assert.deepEqual([first.failed, first.matched], [1, 1]);
  pages[48] = '修复成功';
  f.reads.length = 0;
  const next = await f.search('修复');
  assert.deepEqual([next.matched, next.failed, next.readable], [1, 0, 50]);
  assert.deepEqual(f.reads, [['one', 49], ['one', 50]]);
  assert.equal((await f.search('修复')).cached, 1);
  assert.deepEqual(f.opens, f.closes);
});
test('损坏的索引在同一次搜索回源并自修，已命中前块不会重复', async () => {
  for (const kind of ['gate', 'row', 'storage']) {
    const f = fixture({ one: Array(51).fill('群山') });
    await f.search('');
    const read = f.store.read.bind(f.store);
    if (kind === 'gate') f.store.filters = async () => [];
    else f.store.read = async (id, n) => {
      if (n === 2) {
        if (kind === 'storage') throw new Error('unavailable');
        return undefined;
      }
      return read(id,n);
    };
    const result = await f.search('群山');
    assert.equal(result.unavailable,0);
    assert.deepEqual([result.matched,result.shown,result.books],[51,51,1]);
    assert.deepEqual(f.hits.map(h=>h[1]),Array.from({length:51},(_,i)=>i+1));
    assert.equal((await read('one',2)).length,3);
    assert.deepEqual(f.opens,f.closes);
  }
});
test('带空格短语零结果可选择按同页关键词重查，普通查询、半个引号保持原样',async()=>{
 const {relaxLibraryPhrase}=await import('../renderer/library-search-engine.mjs');
 assert.equal(relaxLibraryPhrase('“清晨 山那边”'),'清晨 山那边');
 assert.equal(relaxLibraryPhrase('雪 "Old Man" 车站'),'雪 Old Man 车站');
 assert.equal(relaxLibraryPhrase('「Old Man」'), 'Old Man');
 for (const value of ['“清晨”','“春天 春天”','山那边 清晨','"Old Man','“   ”'])
  assert.equal(relaxLibraryPhrase(value),undefined);
 const f=fixture({a:['清晨。山那边有一条河。','只有清晨']});
 await f.search('「清晨 山那边」');assert.equal(f.hits.length,0);
 await f.search(relaxLibraryPhrase('「清晨 山那边」'));assert.equal(f.hits.length,1);
 assert.equal(f.reads.length,2);
});
test('混排长页同页多词的半开区间不吞相邻空白，保留连字及大小写原文',()=>{
 const intro='Review 阅读  札\n记 清晨。'.repeat(1150);
 const terms=Array.from({length:34},(_,n)=>'词'+(n+100));
 for(const prefix of [intro,'ﬂe\u0301İ '+intro]){
   const result=matchLibraryPage(3,prefix+terms.join('　　'),terms);
   assert.equal(result.start,prefix.length);
   assert.deepEqual(result.pieces.filter(p=>p.match).map(p=>p.value),terms);
 }
 const hit=matchLibraryPage(1,'Ａ  Mixed   Case 山\n海   abc', ['mixed case','山','海','abc']);
 assert.deepEqual(hit.pieces.filter(p=>p.match).map(p=>p.value),['Mixed Case','山','海','abc']);
 assert.equal(hit.text,'Mixed   Case');
});