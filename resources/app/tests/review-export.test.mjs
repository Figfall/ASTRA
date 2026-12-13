import test from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { encodeLegacyBackup } from '../desktop/legacy-backup-export.cjs';
import { collectLegacyMetadata } from '../desktop/legacy-metadata.cjs';
import { openLibrary, recoveredBook } from '../renderer/library.mjs';
import { applyOcrCorrection, ocrReadingText, revertOcrCorrection, reviewOcrPage } from '../renderer/ocr-review.mjs';
import { savedReviewedText } from '../renderer/automatic-reading.mjs';

function reviewed(text, source = 'manual') {
  const review = reviewOcrPage({
    imageWidth: 600, imageHeight: 800,
    ocrLines: [{ text: '原始识别', x: 50, y: 60, width: 130, height: 24 },
      { text: '另一行。', x: 50, y: 102, width: 130, height: 24 }],
  });
  return applyOcrCorrection(review, { lineId: review.lines[0].id, text, source });
}

function request(result) {
  const req = { result: structuredClone(result) };
  queueMicrotask(() => req.onsuccess());
  return req;
}

async function fixture(version) {
  const first = reviewed('修改后的正文');
  const undo = reviewed('已经撤销');
  const pages = {
    1: first, 2: reviewed('人工行版本'), 3: reviewed('当前采用的行版本'),
    4: reviewed('自动更正', 'corroborated'), 5: revertOcrCorrection(undo, undo.corrections[0].id),
    6: reviewed('自动重试', 'ocr-retry'), 7: reviewed('老库内嵌行版本'),
    8: { text: '', corrections: [{ source: 'manual', active: true }] },
    9: reviewed('相同版本'), 10: reviewed('超出书籍范围'),
  };
  const records = version === 2 ? Object.entries(pages).filter(([page]) => page !== '7')
    .map(([page, review]) => ({ bookId: 'a', page: Number(page), review })) : [];
  const original = {
    id: 'a', fileName: '校读.pdf', title: '校读', source: 'source-a',
    pageCount: 9, lastPage: 1, lastOpenedAt: 10, favorite: true, collections: ['读书会'],
    reviewedPages: version === 1 ? pages : { 1: reviewed('较旧内嵌版本'), 7: pages[7] },
    corrections: {
      2: { text: '整页校对优先', active: true, history: ['旧五', '旧四', '旧三', '旧二', '旧一'], savedAt: 86000 },
      3: { text: '已停用的整页校对', active: false, history: ['最初的整页校对'] },
      9: { text: ocrReadingText(pages[9]), history: ['上一版'] },
    },
    annotations: [{ id: 'a1', text: '正文', page: 1, start: 4, color: 'sun', note: '读后想法' }],
  };
  const shelf = [{ ...original, id: 'secret', protected: true, source: 'source-b', lastOpenedAt: 0 }, original];
  const scopes = [];
  const stores = ['shelf', 'preferences', 'documents', ...(version === 2 ? ['pageReviews'] : [])];
  const database = {
    version, objectStoreNames: { contains: value => stores.includes(value) },
    transaction(names, mode) {
      assert.equal(mode, 'readonly');
      scopes.push(names);
      const tx = {
        objectStore(name) {
          assert.ok(names.includes(name));
          if (name === 'shelf') return {
            get: id => request(shelf.find(book => book.id === id)),
            getAll: () => request(shelf),
          };
          assert.equal(name, 'pageReviews');
          return { index(field) {
            assert.equal(field, 'bookId');
            return { getAll(id) {
              assert.notEqual(id, 'secret');
              return request(records.filter(row => row.bookId === id));
            } };
          } };
        },
      };
      setImmediate(() => tx.oncomplete());
      return tx;
    },
  };
  const library = await openLibrary({ open() {
    const req = { result: database };
    queueMicrotask(() => req.onsuccess());
    return req;
  } });
  return { library, pages, original, scopes };
}

for (const version of [1, 2]) {
  test('v' + version + ' 取书与复核使用同一快照，保留旧 reviews 接口的返回规则', async () => {
    const { library, pages, scopes } = await fixture(version);
    const loaded = await library.getWithReviews('a');
    assert.equal(loaded.title, '校读');
    assert.deepEqual(loaded.reviewedPages, pages);
    assert.deepEqual(scopes, [version === 1 ? ['shelf'] : ['shelf', 'pageReviews']]);
    assert.equal(await library.getWithReviews('missing'), undefined);
    assert.deepEqual(await library.reviews('a'), version === 1 ? undefined : pages);
    assert.equal(await library.reviews('missing'), undefined);
  });

  test('v' + version + ' 导出人工行修订，保留整页版本和历史，不导出纯自动或已撤销记录', async () => {
    const { library, pages, original, scopes } = await fixture(version);
    const [book, secret] = (await library.exportMetadata({})).books;
    assert.deepEqual(scopes, [version === 1 ? ['shelf'] : ['shelf', 'pageReviews']]);
    assert.deepEqual(secret, { protected: true });
    assert.ok(!Object.hasOwn(book, 'reviewedPages'));
    assert.deepEqual(Object.keys(book.corrections), ['1', '2', '3', '7', '8', '9']);
    assert.equal(book.corrections[1].text, ocrReadingText(pages[1]));
    assert.equal(book.corrections[2].text, '整页校对优先');
    assert.equal(book.corrections[2].savedAt, 86000);
    assert.deepEqual(book.corrections[2].history, [ocrReadingText(pages[2]), ...original.corrections[2].history]);
    assert.equal(book.corrections[3].active, true);
    assert.equal(book.corrections[3].text, ocrReadingText(pages[3]));
    assert.deepEqual(book.corrections[3].history, ['已停用的整页校对', '最初的整页校对']);
    assert.equal(book.corrections[7].text, ocrReadingText(pages[7]));
    assert.equal(book.corrections[8].text, '');
    assert.deepEqual(book.corrections[9], original.corrections[9]);
    assert.deepEqual((await library.getWithReviews('a')).corrections, original.corrections);
    assert.equal(book.annotations[0].note, '读后想法');
    assert.equal(book.favorite, true);
  });
}

test('经正式备份编码、解压、旧版校对解析和恢复后，正文及版本历史一致', async () => {
  const { library, pages, original } = await fixture(2);
  const exportData = await library.exportMetadata({ detector: 'rapid', scanLayout: 'auto' });
  const filename = 'D:\\书籍\\校读.pdf';
  const archive = await encodeLegacyBackup(exportData, {
    resolveSource: async () => ({ path: filename, state: 'available', legacyFingerprint: '1234567890abcdef'.repeat(2) }),
  });
  assert.equal(archive.summary.corrections, 6);
  assert.equal(archive.omitted.protectedBooks, 1);
  const decoded = new Map(Object.entries(unzipSync(archive.bytes)).map(([key, bytes]) => [key, JSON.parse(strFromU8(bytes))]));
  const parsed = collectLegacyMetadata(decoded.get('manifest.json'), decoded.get('state.json'), decoded);
  assert.deepEqual(parsed.warnings, []);
  const restored = recoveredBook({ ...parsed.byPath.get(filename.toLowerCase()), fileName: original.fileName,
    pageCount: original.pageCount, source: original.source });
  for (const page of [1, 2, 3, 7, 8, 9]) {
    assert.equal(savedReviewedText(restored, page),
      savedReviewedText({ ...original, reviewedPages: pages }, page));
    assert.deepEqual(restored.corrections[page].history, exportData.books[0].corrections[page].history);
  }
  assert.equal(savedReviewedText(restored, 4), undefined);
});


test('OCR 同栏物理换行保留词内连字符，软连字符、引号和标点不增空格',()=>{
 const read = (first,second,options={})=>ocrReadingText({imageWidth:650,imageHeight:980,
   lines:[first,second].map((text,k)=>({text,x:50,y:210+k*28,width:380,height:24})),...options});
 assert.equal(read('A well-','known author.'),'A well-known author.');
 assert.equal(read('Extra\u00ad','ordinary work.'),'Extraordinary work.');
 assert.equal(read('A normal','word boundary'),'A normal word boundary');
 assert.equal(read('他问：“','明天见吗？”'),'他问:“明天见吗?”');
 assert.equal(read('A well-','known author.',{preserveIndexFragments:true}),'A well-\n\nknown author.');
});
test('重排后页数缩短，旧页上的笔记和跨页摘录仍能完整备份、恢复', async t => {
  const { mkdtemp, realpath, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const { registerSources } = await import('../desktop/sources.cjs');
  const { inspectBackup, restoreReadingData, inspectLegacyDirectory } = await import('../desktop/user-backup.cjs');
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'astra-annotation-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(root)), parent);
    await rm(root, { recursive:true, force:true });
  });
  const file = join(root, '摘录.txt');
  await writeFile(file, '重排后的短篇。');
  const registry = registerSources({handle(){}}, {userData:root});
  const { id } = await registry.register(file);
  const { library, original } = await fixture(2);
  original.fileName = '摘录.txt';
  original.source = id;
  original.pageCount = 1;
  original.annotations = [
    { id:'whole', page:3, start:0, text:'旧第三页', note:'课堂笔记', color:'sky' },
    { id:'partial', page:1, start:4, text:'上半段', note:'跨页思考', color:'mint',
      continuation:[{page:2, start:0, text:'下半段'}] },
    { id:'invalid', page:0, start:0, text:'无效页' },
  ];
  const metadata = await library.exportMetadata({});
  assert.deepEqual(metadata.books[0].annotations.map(row => row.id), ['whole', 'partial']);
  const encoded = await encodeLegacyBackup(metadata, {resolveSource:registry.resolveLegacySource});
  assert.equal(encoded.omitted.protectedBooks, 1);
  const archive = join(root, '摘录.tingyebackup');
  await writeFile(archive, encoded.bytes);
  const preview = await inspectBackup(archive);
  assert.equal(preview.summary.annotations, 2);
  const target = join(root, '复原');
  await restoreReadingData(preview, target, {profileMarker:true});
  const restored = recoveredBook((await inspectLegacyDirectory(target)).legacyBooks[0]);
  assert.equal(restored.pageCount, 1);
  assert.deepEqual(restored.annotations, metadata.books[0].annotations);
  assert.equal(restored.annotations[0].page, 3);
  assert.equal(restored.annotations[1].continuation[0].text, '下半段');
});
test('识别整行短章名保留分段，普通引用和紧密续行仍连贯',()=>{
 const pair=(a,b,step=56)=>ocrReadingText({imageWidth:640,imageHeight:900,
  lines:[a,b].map((text,i)=>({text,x:42,y:150+i*step,width:258,height:28}))});
 assert.equal(pair('第18章天气预报','第36节运算练习'),'第18章天气预报\n\n第36节运算练习');
 assert.equal(pair('第二章回顾','这本书刚刚出版。'),'第二章回顾\n\n这本书刚刚出版。');
 assert.equal(pair('课间时他翻开','第36章的小结。'),'课间时他翻开第36章的小结。');
 assert.equal(pair('第15卷已经发','行了。',34),'第15卷已经发行了。');
 assert.equal(pair('第15卷已经发行。','我们明天再见。'),'第15卷已经发行。我们明天再见。');
});