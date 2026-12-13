import test from 'node:test';
import assert from 'node:assert/strict';
import { filterShelfBooks, normalizeShelfSearch } from '../renderer/shelf-search.mjs';
import { bookDisplayTitle, compareBooksByTitle } from '../renderer/book-title.mjs';
import { coverPalette, readDocumentCover } from '../renderer/cover.mjs';
import { openLibrary } from '../renderer/library.mjs';
import { withShelfSourceStates } from '../renderer/shelf-sources.mjs';

test('书架批量查询原文件状态，合并重复来源并回退失败的批次', async () => {
  const books = Array.from({ length: 260 }, (_, index) => ({ id: index, source: 'source-' + index }));
  books.push({ id: 'duplicate', source: books[0].source }, { id: 'embedded', sourceState: 'old' });
  const batches = [];
  const individual = [];
  const result = await withShelfSourceStates(books, {
    async documentStatuses(ids) {
      batches.push(ids.length);
      if (ids.length < 256) throw new Error('Unavailable batch');
      return ids.map(() => 'available');
    },
    async documentStatus(id) {
      individual.push(id);
      if (id === 'source-259') throw new Error('Unavailable source');
      return { state: 'missing' };
    },
  });
  assert.deepEqual(batches, [256, 4]);
  assert.deepEqual(individual, books.slice(256, 260).map(book => book.source));
  assert.equal(result[0].sourceState, 'available');
  assert.equal(result[256].sourceState, 'missing');
  assert.equal(result[259].sourceState, undefined);
  assert.equal(result[260].sourceState, 'available');
  assert.equal(result[261].sourceState, undefined);
  assert.deepEqual(result.map(book => book.id), books.map(book => book.id));
});

test('书架搜索统一全角、大小写、分隔符并匹配文件名', () => {
  const first = { title: 'ＦＯＯ  Bar', fileName: '精神分析_导论.txt' };
  const second = { title: '另一本书', fileName: 'other.epub' };
  assert.deepEqual(filterShelfBooks([first, second], 'foo bar'), [first]);
  assert.deepEqual(filterShelfBooks([first, second], '精神分析 导论'), [first]);
  const books = [first, second];
  const all = filterShelfBooks(books, '');
  assert.deepEqual(all, books);
  assert.notEqual(all, books);
  assert.equal(normalizeShelfSearch(' — ＿ - '), '');
  assert.deepEqual(filterShelfBooks(books, ' — ＿ - '), books);
});

test('书架按精简展示名和原始元数据都能搜索同一本真实书名', () => {
  const book = {
    title: '82年生的金智英【亚洲10年来少见的现象级畅销书。同名电影即将上映！】 - 赵南柱',
    fileName: '82年生原版扫描-赵南柱.pdf',
  };
  assert.deepEqual(filterShelfBooks([book], '82年生的金智英 赵南柱'), [book]);
  assert.deepEqual(filterShelfBooks([book], '现象级畅销书'), [book]);
  assert.deepEqual(filterShelfBooks([book], '原版扫描'), [book]);
});

test('展示名省略营销和站点，保留可区分的版本与译本', () => {
  const examples = [
    ['繁花【Kindle首次上线！豆瓣评分8.7分！】 - 金宇澄', '繁花 - 金宇澄'],
    ['群魔 (陀思妥耶夫斯基,臧仲伦) (z-library.sk, 1lib.sk, z-lib.sk)', '群魔 (陀思妥耶夫斯基,臧仲伦)'],
    ['远行译丛·夜航西飞 - 【英】柏瑞尔·马卡姆, 陶立夏, ePUBw.COM', '远行译丛·夜航西飞 - 【英】柏瑞尔·马卡姆, 陶立夏'],
    ['神曲（全三册）（知名翻译家黄国彬意大利语原文直译，华语世界首部三韵体《神曲》全译本 理想国出品）',
      '神曲（全三册）（黄国彬译，三韵体全译本）'],
    ['当呼吸化为空气（双语版）【豆瓣9.0高分推荐】 - 保罗·卡拉尼什', '当呼吸化为空气（双语版） - 保罗·卡拉尼什'],
    ['伯罗奔尼撒战争史：详注修订本（套装上、下册）'],
    ['加缪手记第二卷：1942.01-1951.03'],
    ['万物简史 (A Short History of Nearly Everything)'],
    ['断舍离(2019年新版，全书修订50%以上。豆瓣评分9.0分)'],
    ['电影是什么？'],
  ];
  for (const [title, expected = title] of examples) {
    const book = Object.freeze({ title, fileName: '原文件.pdf' });
    assert.equal(bookDisplayTitle(book), expected);
  }
  assert.equal(bookDisplayTitle({ fileName: '半小时漫画中国史（修订版）.epub' }), '半小时漫画中国史（修订版）');
});

test('书名按拼音和卷册数字排序，前置书名号与宣传不改变位置', () => {
  const books = ['论法的精神', '《晚熟的人》', '繁花【Kindle首次上线！】', '岛上书店', '白夜行']
    .map(title => ({ title }));
  assert.deepEqual(books.toSorted(compareBooksByTitle).map(book => book.title),
    ['白夜行', '岛上书店', '繁花【Kindle首次上线！】', '论法的精神', '《晚熟的人》']);

  const volumes = ['加缪手记第二卷：1942.01-1951.03', '加缪手记第一卷：1935.05—1942.02']
    .map(title => ({ title }));
  assert.equal(volumes.toSorted(compareBooksByTitle)[0], volumes[1]);
  const numbers = ['第１０卷', '第二卷', '第1卷', '第一百零二卷', '第二十一卷'].map(title => ({ title }));
  assert.deepEqual(numbers.toSorted(compareBooksByTitle).map(book => book.title),
    ['第1卷', '第二卷', '第１０卷', '第二十一卷', '第一百零二卷']);
  assert.equal(compareBooksByTitle({ fileName: '第十二册.epub' }, { title: '第12册' }), 0);
});

test('五千本书重复渲染不重复计算封面哈希', () => {
  const titles = Array.from({ length: 5000 }, (_, index) => `书架性能-${index}-${index * index}`);
  const OriginalTextEncoder = globalThis.TextEncoder;
  let encodes = 0;
  globalThis.TextEncoder = class extends OriginalTextEncoder {
    constructor(...args) {
      super(...args);
      encodes++;
    }
  };
  try {
    const first = titles.map(title => coverPalette(title));
    const afterFirstRender = encodes;
    const second = titles.map(title => coverPalette(title));
    assert.equal(encodes, afterFirstRender);
    assert.deepEqual(second, first);
  } finally {
    globalThis.TextEncoder = OriginalTextEncoder;
  }
});

function libraryFixture(version) {
  const book = { id: 'book', title: 'before', reviewedPages: { 1: { text: 'inline review' } } };
  const shelf = new Map([[book.id, book]]);
  const reviews = new Map([['["book",2]', { id: '["book",2]', bookId: 'book', page: 2, review: { text: 'split review' } }]]);
  const stores = ['shelf', 'documents', 'preferences', ...(version === 2 ? ['pageReviews'] : [])];
  const scopes = [];
  const request = result => {
    const event = { result: structuredClone(result) };
    queueMicrotask(() => event.onsuccess());
    return event;
  };
  const database = {
    version, objectStoreNames: { contains: name => stores.includes(name) },
    transaction(names) {
      scopes.push([...names]);
      let aborted = false;
      const data = { shelf, pageReviews: reviews };
      const transaction = {
        objectStore(name) {
          assert.ok(names.includes(name));
          return {
            get: key => request(data[name].get(key)),
            put: object => { data[name].set(object.id, structuredClone(object)); return request(object.id); },
            delete: key => { data[name].delete(key); return request(undefined); },
            index: index => {
              assert.equal(index, 'bookId');
              return { getAll: id => request([...reviews.values()].filter(entry => entry.bookId === id)) };
            },
          };
        },
        abort() { aborted = true; queueMicrotask(() => transaction.onabort()); },
      };
      setImmediate(() => { if (!aborted) transaction.oncomplete(); });
      return transaction;
    },
  };
  const indexedDB = { open: () => {
    const event = { result: database };
    queueMicrotask(() => event.onsuccess());
    return event;
  } };
  return { indexedDB, shelf, reviews, scopes };
}

async function verifyMetadataEdit(version) {
  const { indexedDB, shelf, reviews, scopes } = libraryFixture(version);
  const library = await openLibrary(indexedDB);
  const metadataOnly = { metadataOnly: true };
  const single = await library.edit('book', book => {
    assert.equal(Object.hasOwn(book, 'reviewedPages'), false);
    return { translationJob: { status: 'scanning', scanned: 25 } };
  }, metadataOnly);
  assert.deepEqual(scopes[0], ['shelf']);
  assert.equal(single.translationJob.scanned, 25);
  assert.equal(shelf.get('book').reviewedPages[1].text, 'inline review');
  assert.equal(reviews.get('["book",2]').review.text, 'split review');

  await assert.rejects(library.edit('book', () => ({ title: 'blocked', reviewedPages: {} }), metadataOnly), TypeError);
  await assert.rejects(library.edit('book', book => {
    book.reviewedPages = {};
    return { title: 'blocked', translationJob: {} };
  }, metadataOnly), TypeError);
  await assert.rejects(library.edit('book', { reviewedPages: undefined }, metadataOnly), TypeError);
  assert.equal(shelf.get('book').title, 'before');
  assert.equal(shelf.get('book').translationJob.scanned, 25);
  assert.deepEqual(scopes.slice(0, 4), Array.from({ length: 4 }, () => ['shelf']));

  const edited = await library.edit('book', book => {
    assert.equal(book.reviewedPages[1].text, 'inline review');
    if (version === 2) assert.equal(book.reviewedPages[2].text, 'split review');
    return { reviewedPages: { ...book.reviewedPages, 3: { text: 'new review' } } };
  });
  assert.equal(edited.reviewedPages[3].text, 'new review');
  assert.deepEqual(scopes.at(-1), version === 2 ? ['shelf', 'pageReviews'] : ['shelf']);
  if (version === 2) assert.equal(reviews.get('["book",3]').review.text, 'new review');
  else assert.equal(shelf.get('book').reviewedPages[3].text, 'new review');
}

test('翻译状态只写书架并保留两个版本的逐页校对', async () => {
  for (const version of [1, 2]) await verifyMetadataEdit(version);
});

test('封面读取在保护书和无浏览器环境下安全跳过', async () => {
  let reads = 0;
  const document = { protectedByPassword: true, cover() { reads++; } };
  assert.equal(await readDocumentCover(document), '');
  assert.equal(reads, 0);
  assert.equal(await readDocumentCover({ cover: 'data:image/gif;base64,R0lGODlhAQABAPAAAP///wAAACwAAAAAAQABAAACAkQBADs=' }), '');
  assert.equal(await readDocumentCover(null), '');
});

test('封面解码保留兼容 Base64 和损坏输入检查', async t => {
  const imageProperty = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  let decoded = 0;
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: class {
    naturalWidth = 1;
    naturalHeight = 1;
    async decode() { decoded++; }
  } });
  t.after(() => {
    if (imageProperty) Object.defineProperty(globalThis, 'Image', imageProperty);
    else delete globalThis.Image;
  });
  const originalAtob = globalThis.atob;
  const fallback = t.mock.method(globalThis, 'atob', encoded => originalAtob(encoded));
  const cover = 'data:image/png;base64,iVBORw0KGgoAAAAN\nSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=';
  assert.equal(await readDocumentCover({ cover }), cover);
  assert.equal(await readDocumentCover({ cover: cover + '?' }), '');
  assert.equal(decoded, 1);
  assert.equal(fallback.mock.callCount(), typeof Uint8Array.fromBase64 === 'function' ? 0 : 2);
});

test('备份前刷新偏好只写一次，失败时拒绝备份并允许后续重试', async () => {
  const { createSettingsWriter } = await import('../renderer/settings-writer.mjs');
  const calls = [], errors = [];
  let value = 1;
  const writer = createSettingsWriter(async () => {
    calls.push(value);
    if (value === 2) throw Error('quota');
  }, { delay: 0, onError: e => errors.push(e.message) });
  writer.schedule();
  await writer.flush();
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(calls,[1]);
  value = 2;
  await assert.rejects(writer.flush(), /quota/);
  value = 3;
  await writer.flush();
  assert.deepEqual(calls,[1,2,3]);
  assert.deepEqual(errors,['quota']);
});
test('书名和书单更新后搜索立即反映新字段，多个词可跨字段检索', () => {
  const book = {title:'星光', fileName:'Night_15.pdf', collections:['植物志']};
  assert.deepEqual(filterShelfBooks([book],'星光'),[book]);
  book.title = '草木';
  assert.deepEqual(filterShelfBooks([book],'星光'),[]);
  assert.deepEqual(filterShelfBooks([book],'１５ 植物志 草木'),[book]);
  book.collections.splice(0,1,'旅行');
  book.fileName = 'River_14.pdf';
  assert.deepEqual(filterShelfBooks([book],'植物志'),[]);
  assert.deepEqual(filterShelfBooks([book],'15'),[]);
  assert.deepEqual(filterShelfBooks([book],'旅行 river'),[book]);
  assert.deepEqual(filterShelfBooks([{title:'出发'}],'undefined'),[]);
});
test('书架高亮保留原文、合并重叠的关键词并覆盖重复组合字符',async()=>{
  const {shelfTitleHits}=await import('../renderer/shelf-search.mjs');
  const title='🌙 Ｃafe\u0301笔记 记事 Café';
  assert.deepEqual(shelfTitleHits(title,'café 笔记 记').map(([a,b])=>title.slice(a,b)),['Ｃafe\u0301','笔记','记','Café']);
  assert.deepEqual(shelfTitleHits(title,'  ＿  '),[]);
});
test('书架只为这一页及跨页续读书登记封面候选，不修改分页或遗漏零号书',async()=>{
 const {pageOf,coverCandidates}=await import('../renderer/library-workspace.mjs');
 const books=Array.from({length:3000},(_,id)=>({id}));
 const {items}=pageOf(books,50);Object.freeze(items);
 const visible=coverCandidates(items,books[0]);
 assert.equal(visible.length,61);assert(visible.includes(books[0]));
 assert(!visible.includes(books[200]));
 assert.deepEqual(coverCandidates(items,items.at(-1)),items);
 assert.deepEqual(coverCandidates([],undefined),[]);
 assert.equal(items.length,60);
});
test('搜索回车只打开唯一命中，向下键移入列表，中文组词和长按期间不跳转',async()=>{
 const {shelfKeyAction}=await import('../renderer/shelf-search.mjs');
 const enter={key:'Enter'};
 assert.equal(shelfKeyAction(enter,'夜色',1),'open');
 assert.equal(shelfKeyAction(enter,'夜色',61),'focus');
 assert.equal(shelfKeyAction({key:'ArrowDown'},'',8),'focus');
 for (const opts of [{isComposing:true},{keyCode:229},{repeat:true},{ctrlKey:true},{altKey:true},{shiftKey:true},{metaKey:true}])
  assert.equal(shelfKeyAction({...enter,...opts},'夜色',1),undefined);
 assert.equal(shelfKeyAction(enter,'',1),undefined);
 assert.equal(shelfKeyAction(enter,'夜色',0),undefined);
});
test('按书名上下文转换词尾，组合字符与合成图标必须整体标记',async()=>{
 const {shelfTitleHits}=await import('../renderer/shelf-search.mjs');
 for(const [title,key,part] of [['ΚΟΣΜΟΣ','ΚΟΣΜΟΣ','ΚΟΣΜΟΣ'],['👩‍💻🙂','👩','👩‍💻'],['  ﬂy','fl','ﬂ'],['École','é','É'],['🇫🇷','🇫','🇫🇷'],['A İST','st','ST'],['新—版 车站','车站','车站']]){
   assert.deepEqual(shelfTitleHits(title,key).map(([a,b])=>title.slice(a,b)),[part]);
 }
});
test('方向键按书架列宽移动，末行不足时选最后一本，修饰键交给系统',async()=>{
 const {shelfDestination}=await import('../renderer/shelf-search.mjs');
 const go=(i,key,cols=4)=>shelfDestination({key},i,10,cols);
 assert.equal(go(7,'ArrowDown'),9);assert.equal(go(9,'ArrowDown'),9);
 assert.equal(go(6,'ArrowUp'),2);assert.equal(go(2,'ArrowUp'),-1);
 assert.equal(go(0,'ArrowLeft'),0);assert.equal(go(9,'ArrowRight'),9);
 assert.equal(go(3,'ArrowRight'),4);assert.equal(go(5,'Home'),0);
 assert.equal(go(2,'End'),9);assert.equal(go(2,'ArrowDown',1),3);
 for(const opts of [{key:'Enter'},{ctrlKey:true},{altKey:true},{shiftKey:true},{metaKey:true},{isComposing:true}])
  assert.equal(shelfDestination({key:'ArrowRight',...opts},1,10,4),undefined);
});