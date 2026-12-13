import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { cleanAnnotations } from '../renderer/notebook.mjs';
import { filterNotes, notebookMarkdown, notebookRows, pageLabel, passage, quotation,
  quoteLimit, resolvePassage, saveAnnotation, thoughtLimit } from '../renderer/notebook-model.mjs';
import { noteAtPoint, paintNotes, selectedQuote, sourceMap } from '../renderer/notebook-ranges.mjs';

const first = { id: 'alpha', title: '阅读测试', pageCount: 7 };
const sample = { ...passage(2, '序　屋外飘起了雪。\n风声渐止。', 2, 9), color: 'sky', note: '夜景', id: 'snow', createdAt: 20 };
const book = { ...first, annotations: [sample] };

test('annotation import ignores malformed data, cleans invalid metadata and preserves stable ids', () => {
  const records = [null, undefined, {}, { ...sample, start: -1 }, { ...sample, page: 8 },
    { ...sample, text: 'x'.repeat(quoteLimit + 1) }, { ...sample, page: Infinity },
    { ...sample, end: 100, extension: true, note: 'x'.repeat(thoughtLimit + 1), color: '__proto__', updatedAt: 9e25 }, sample];
  const restored = cleanAnnotations(records, 7);
  assert.equal(restored.length, 1);
  const [entry] = restored;
  assert.equal(entry.id, 'snow');
  assert.equal(entry.color, 'sun');
  assert.equal(entry.note.length, thoughtLimit);
  assert.equal(entry.updatedAt, 20);
  assert.equal(entry.start + entry.text.length, entry.end);
  assert.equal(entry.extension, undefined);
  assert.deepEqual(cleanAnnotations(restored), restored);
  assert.deepEqual(cleanAnnotations('invalid'), []);
});

test('saving a new color never duplicates a passage or erases its existing thought', () => {
  const changed = saveAnnotation(book, { ...sample, id: undefined, color: 'rose', note: undefined }, 50);
  assert.equal(changed.length, 1);
  assert.equal(changed[0].id, 'snow');
  assert.equal(changed[0].color, 'rose');
  assert.equal(changed[0].note, '夜景');
  assert.equal(changed[0].createdAt, 20);
  assert.equal(changed[0].updatedAt, 50);
  assert.equal(sample.color, 'sky');
  const edited = saveAnnotation({ ...book, annotations: changed }, { ...changed[0], note: '' }, 101);
  assert.equal(edited[0].note, '');
  assert.equal(edited[0].updatedAt, 101);
  assert.throws(() => saveAnnotation({ ...book, protected: true }, sample), /不能保存/u);
  assert.throws(() => saveAnnotation(book, { ...sample, id: 'gone' }), /移除/u);
});

test('UTF-16 boundaries, repeated passages, changed OCR whitespace and compatibility glyphs', () => {
  const source = '甲乙春雨。丙丁春雨。';
  const entry = passage(3, source, 7, 10);
  assert.deepEqual(resolvePassage(source, entry), { start: 7, end: 10 });
  assert.deepEqual(resolvePassage('插入' + source, entry), { start: 9, end: 12 });
  assert.equal(resolvePassage('春雨。春雨。', entry), undefined);
  assert.equal(resolvePassage('秋风', entry), undefined);
  const original = passage(1, '   🧭ＡＢ夜  ', 0, 10);
  assert.equal(original.start, 3);
  assert.equal(original.text, '🧭ＡＢ夜');
  const current = '序🧭A\nB夜读';
  const range = resolvePassage(current, original);
  assert.equal(current.slice(range.start, range.end), '🧭A\nB夜');
  assert.equal(passage(1, '\t\n', 0, 2), undefined);
});

test('a passage spanning pages remains a single editable row through serialization', () => {
  const record = { ...sample, continuation: [passage(3, '夜色渐深。', 0, 5)] };
  const restored = cleanAnnotations(JSON.parse(JSON.stringify([record])), 3);
  assert.equal(restored.length, 1);
  assert.equal(pageLabel(restored[0]), '第 2–3 页');
  assert.equal(quotation(restored[0]), '屋外飘起了雪。\n夜色渐深。');
  assert.deepEqual(cleanAnnotations([{ ...sample, continuation: [sample] }]), []);
  assert.deepEqual(cleanAnnotations([record], 2), []);
  const duplicate = saveAnnotation({ ...book, annotations: restored }, { ...record, id: undefined, color: 'mint' });
  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].color, 'mint');
});

test('notebook filters combine across titles, quotes, thoughts, colors and pages without revealing protected books', () => {
  const other = { ...book, id: 'other', title: 'SAMPLE', annotations: [
    { ...sample, text: '窗外', id: 'rain', note: '', page: 4, color: 'sun', updatedAt: 100 },
    { ...sample, text: '雨滴', id: 'water', note: 'ＡＢＣ', page: 1, color: 'rose', updatedAt: 80 },
  ] };
  const rows = notebookRows([book, other, { ...book, id: 'locked', protected: true }]);
  assert.equal(rows.length, 3);
  assert.equal(filterNotes(rows)[0].entry.id, 'rain');
  assert.equal(filterNotes(rows, { bookId: other.id, order: 'page' })[0].entry.id, 'water');
  assert.equal(filterNotes(rows, { query: 'sample abc 雨' })[0].entry.id, 'water');
  assert.deepEqual(filterNotes(rows, { color: 'sun', thoughts: true }), []);
  assert.equal(filterNotes(rows, { bookId: 'alpha', query: '阅读 夜 景' })[0].entry.id, 'snow');
  assert.equal(rows[0].entry.id, 'snow');
});

test('markdown treats untrusted book text as a literal quotation without live HTML or remote media', () => {
  const rows = notebookRows([{ ...book, title: '测试\n# 伪标题', annotations: [
    { ...sample, text: '章节\n![img](https://invalid)\n<script>x</script>', note: '想法\n# 伪标题' },
  ] }]);
  const md = notebookMarkdown(rows);
  assert.match(md, /# ASTRA 阅读笔记/u);
  assert.match(md, /> 章节/u);
  assert.match(md, /第 2 页/u);
  assert.match(md, /&lt;script&gt;/u);
  assert.ok(!md.includes('![') && !md.includes('<script>') && !md.includes('\n# 伪标题'));
});

function fixture() {
  const { document } = parseHTML('<main><section id="reading-stage">' +
    '<article class="reflow-text" data-source-page="1"><span class="sentence">甲乙<span class="translation-source"><span class="translation">abc</span></span>丙</span>' +
    '<span class="paragraph-break">\n</span><aside class="translation">def</aside><span class="sentence">丁</span><aside class="filtered-hit">xyz</aside></article>' +
    '<article class="reflow-text" data-source-page="2"><figure>illustration</figure><span class="sentence">戊己</span></article></section></main>');
  const [a,b] = document.querySelectorAll('article');
  const start = a.firstElementChild.firstChild, end = b.lastElementChild.firstChild;
  const range = { startContainer: start, startOffset: 1, endContainer: end, endOffset: 1, intersectsNode: () => true };
  document.getSelection = () => ({ rangeCount: 1, isCollapsed: false, getRangeAt: () => range });
  document.createRange = () => ({
    setStart(node, at) { this.startContainer = node; this.startOffset = at; },
    setEnd(node, at) { this.endContainer = node; this.endOffset = at; },
    getClientRects() { return [{ left: 30, top: 42, right: 74, bottom: 64 }]; },
    toString() { return this.startContainer.data.slice(this.startOffset, this.endOffset); },
  });
  return { document, app: document.querySelector('main'), a, b };
}

test('source selection excludes inline translations, generated image captions and search feedback', () => {
  const { app, a, b } = fixture();
  assert.equal(sourceMap(a).text, '甲乙丙\n丁');
  assert.equal(sourceMap(b).text, '戊己');
  const { entry } = selectedQuote(app);
  assert.equal(quotation(entry), '乙丙\n丁\n戊');
  assert.equal(entry.start, 1);
  assert.equal(entry.end, 5);
  assert.equal(entry.continuation.length, 1);
  assert.equal(entry.continuation[0].end, 1);
  app.querySelector('#reading-stage').setAttribute('aria-busy', 'true');
  assert.equal(selectedQuote(app), undefined);
});

test('repainting after page recycling leaves narration and search highlights untouched', () => {
  const { app, a, b } = fixture();
  const mark = { ...selectedQuote(app).entry, color: 'rose', id: 'fixture' };
  const highlights = new Map([['astra-reader-match', 'reader'], ['astra-positioned-speaking', 'voice']]);
  const oldCSS = globalThis.CSS, oldHighlight = globalThis.Highlight;
  try {
    globalThis.CSS = { highlights };
    globalThis.Highlight = class extends Set {};
    const view = { annotations: [mark] };
    assert.equal(String(paintNotes(app, view, 'fixture')), '乙');
    const painted = () => [...highlights.get('astra-note-rose')].map(range => range.toString()).join('');
    assert.equal(painted(), '乙丙丁戊');
    assert.ok(highlights.get('astra-note-rose').priority < 0);
    assert.equal(noteAtPoint(a.firstElementChild, 32, 50)?.entry.id, 'fixture');
    assert.equal(noteAtPoint(a.firstElementChild, 76, 50), undefined);
    assert.equal(noteAtPoint(a.querySelector('.translation'), 32, 50), undefined);
    assert.equal(a.querySelector('.translation').textContent, 'abc');
    b.remove();
    paintNotes(app, view);
    assert.equal(painted(), '乙丙丁');
    paintNotes(app, null);
    assert.equal(noteAtPoint(a.firstElementChild, 32, 50), undefined);
    assert.deepEqual([...highlights.values()], ['reader', 'voice']);
  } finally {
    if (oldCSS === undefined) delete globalThis.CSS;
    else globalThis.CSS = oldCSS;
    if (oldHighlight === undefined) delete globalThis.Highlight;
    else globalThis.Highlight = oldHighlight;
  }
});


test('an exact twin cannot steal an annotation after OCR or reflow wraps the selected occurrence', () => {
  const original = '甲春雨乙。丙春雨丁。';
  const selection = passage(1, original, 6, 8);
  const cache = {};
  assert.deepEqual(resolvePassage('甲春雨乙。丙春\n雨丁。', selection, cache), { start: 6, end: 9 });
  assert.deepEqual(resolvePassage('序甲春雨乙。丙春　雨丁。', selection, cache), { start: 7, end: 10 });
  const changedWidth = passage(1, '甲ＡＢ乙。丙ＡＢ丁。', 6, 8);
  assert.deepEqual(resolvePassage('甲ＡＢ乙。丙AB丁。', changedWidth, cache), { start: 6, end: 8 });
  assert.equal(resolvePassage('春雨春\n雨', selection, cache), undefined);
});

test('NFKC 映回原始字素，组合重音和韩文分解字母不截断', () => {
  for (const [composed, raw] of [['Café','Cafe\u0301'], ['한','\u1112\u1161\u11ab'],['ガ','ｶﾞ']]) {
    const part = passage(1,composed,0,composed.length);
    assert.deepEqual(resolvePassage('📚 '+raw+'!',part),{start:3,end:3+raw.length});
    assert.deepEqual(resolvePassage('📚 '+composed+'!',passage(1,raw,0,raw.length)),{start:3,end:3+composed.length});
  }
});
test('笔记搜索不把书名、引文、想法拼成伪关键词，跨页摘录可连续匹配',()=>{
 const rows=notebookRows([{id:'a',title:'浮云',annotations:[{id:'n',page:1,start:0,text:'山林间',note:'微风',continuation:[{page:2,start:0,text:'飞鸟'}]}]}]);
 for(const query of ['云山','鸟微'])assert.equal(filterNotes(rows,{query}).length,0);
 for(const query of ['云 山','间飞','浮云 飞鸟 微风'])assert.equal(filterNotes(rows,{query}).length,1);
});
test('笔记摘录定位首个命中，组合字符和跨页换行原样保留，展开后不截断',async()=>{
 const {noteFocus}=await import('../renderer/notebook-model.mjs');
 const lead='风吹过树林。'.repeat(80);
 const content=lead+'Ｃafe\u0301\n天空🌙';
 const cut=noteFocus(content,'天空 CAFÉ',true);
 assert.equal(cut[1],'Ｃafe\u0301');assert(cut[0].startsWith('…'));assert(cut[0].length<60);
 assert.equal(noteFocus(content,'café天',false).join(''),content);
 assert.equal(noteFocus(content,'café天',false)[1],'Ｃafe\u0301\n天');
 assert.equal(noteFocus('你好👨‍👩‍👦','👨')[1],'👨‍👩‍👦');
 assert.deepEqual(noteFocus('星海','星海 星'),['','星海','']);
 assert.deepEqual(noteFocus(content,'缺失'),[content]);
});
test('Markdown 再导入仍显示编号与分隔符，想法不会变成伪章节',async()=>{
 const {markdownContent}=await import('../renderer/markup-document.mjs');
 const note='小结\n---\n对照\n===\n3. 第三项\n- 保留原样';
 const md=notebookMarkdown(notebookRows([{...book,annotations:[{...sample,text:'1. 第一项\n2) 第二项\n<标签>',note}]}]));
 assert(md.includes('1\\. 第一项'));assert(md.includes('2\\) 第二项'));
 const parsed=markdownContent(md);
 for(const piece of ['1. 第一项','2) 第二项','<标签>','---','===','3. 第三项','- 保留原样']) assert(parsed.text.includes(piece),piece);
 assert.equal(parsed.headings.length,2);
});