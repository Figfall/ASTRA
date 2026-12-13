import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanShelfFields, matchesShelf, pageOf, shelfChoices, jumpTarget } from '../renderer/library-workspace.mjs';
import { recoveredBook } from '../renderer/library.mjs';
import { sentences } from '../renderer/playback.mjs';
import { searchMatchRange } from '../renderer/search-excerpt.mjs';
import { collectReadingText } from '../renderer/text-export.mjs';
import { exportText } from '../desktop/text-output.cjs';
import { registerSources } from '../desktop/sources.cjs';
import { encodeLegacyBackup } from '../desktop/legacy-backup-export.cjs';
import { inspectBackup, inspectLegacyDirectory, restoreReadingData } from '../desktop/user-backup.cjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'astra-workspace-'));
  t.after(async () => {
    assert.equal(await fs.realpath(dir), dir);
    assert.equal(path.dirname(dir), await fs.realpath(os.tmpdir()));
    await fs.rm(dir, {force:true,recursive:true});
  });
  return dir;
}

test('书单清洗和筛选可以叠加格式、阅读状态和收藏', () => {
  const book = { ...cleanShelfFields({ favorite: true, finished:'false',
    collections:['  北 方  ', '文学', 'Ａ', 'a', '文学', null] }), format:'epub' };
  assert.deepEqual(book.collections,['北 方','文学','Ａ']);
  assert.equal(book.finished,false);
  assert.equal(shelfChoices([book,book]).filter(([v])=>v.startsWith('collection/')).length,3);
  for(const group of ['reading','favorite','collection/文学','all']) {
    assert.equal(matchesShelf(book,{group,format:'epub'},{page:1}),true);
    assert.equal(matchesShelf(book,{group,format:'pdf'},{page:1}),false);
  }
  assert.equal(matchesShelf({ ...book,finished:true },{group:'reading'},{page:12}),false);
  assert.equal(matchesShelf(book,{group:'new'},{page:0}),true);
  assert.equal(matchesShelf({sourceState:'changed'},{group:'lost'}),true);
  assert.equal(matchesShelf({annotations:[{}]},{group:'notes'}),true);
});

test('五千项书架分页边界完整，筛选后回落到有效页', () => {
  const books=Array.from({length:5000},(_,i)=>i);
  assert.equal(pageOf(books,999).items.at(-1),4999);
  assert.equal(pageOf([],0).page,1);
  assert.equal(pageOf([{}],999).page,1);
  assert.deepEqual(Array.from({length:84},(_,i)=>pageOf(books,i+1).items).flat(),books);
});

test('跨书定位保留原始偏移、归一化全角与换行，校对后选择相邻同文', () => {
  const text = '第一段。\n\n冰雪和Ａ。\n第二段。\n\n冰雪和Ａ。';
  const search = '冰雪和Ａ。';
  const hit = jumpTarget(text,{page:8,start:text.lastIndexOf(search)-1,text:search},sentences(text));
  assert.equal(hit.page,8);
  assert.equal(hit.query,'冰雪和a。');
  assert.deepEqual(searchMatchRange(text,hit.query,hit.offset),[text.lastIndexOf(search),text.length]);
  assert.equal(jumpTarget(text,{page:8,start:0,text:'失效原文'},sentences(text)),null);
});

test('提取时保留空页和失败页，复核和校对分开，Markdown 不执行原文标签', async () => {
  const controller=new AbortController();
  const opts={ title:'样书',from:12,to:15,total:15,signal:controller.signal,scan:true,verify:true,format:'md' };
  const report=await collectReadingText({...opts,read: async (page,scan,verify)=>{
    assert.ok(scan && verify);
    if (page===12) return {text:'<img src=x>',reviewed:true};
    if (page===14) throw new Error('failed');
    return {text:page===13 ? ' ' : '文本',recognized:page===15,pass:'verified'};
  }});
  assert.deepEqual(report.blank,[13]);assert.deepEqual(report.failed,[14]);
  assert.equal(report.recognized,1);assert.equal(report.reviewed,1);
  assert.equal(report.written,2);assert.equal(report.pages.at(-1).source,'OCR 已复核');
  assert.ok(report.content.includes('    <img src=x>'));
  assert.throws(()=>report.replacePage(0,'   '));
  report.replacePage(0,'校对结果');
  assert.ok(!report.content.includes('img'));
  report.replacePage(1,'原空页');
  report.replacePage(2,'手动补写');
  report.replacePage(2,'再次修改');
  assert.deepEqual(report.blank,[]);assert.deepEqual(report.failed,[]);
  assert.equal(report.written,4);assert.equal(report.reviewed,3);assert.equal(report.recognized,1);
  report.replacePage(3,'重校');
  assert.equal(report.recognized,0);assert.equal(report.reviewed,4);assert.equal(report.characters,13);
  assert.ok(!report.content.includes('此页读取或识别失败'));
  assert.match(report.content,/第 12 页[\s\S]+校对结果[\s\S]+第 15 页/u);
});

test('无效页码和中途取消均不会产生半本输出',async()=>{
  const control=new AbortController();
  let pages=0;
  const opts={title:'书',total:100,from:0,to:80,signal:control.signal,read:async()=>{
    if(++pages===7)control.abort(); return {text:'书'};
  }};
  await assert.rejects(collectReadingText(opts),/页码/);
  await assert.rejects(collectReadingText({...opts,from:1}),{name:'AbortError'});
  assert.equal(pages,7);
});

test('本地文本导出只接受本机保存框选定的扩展名，取消不写文件',async t=>{
  const directory=await fixture(t);
  const text='一份摘录\n☼';
  const input={directory,text,name:'../示例<>.md'};
  assert.equal(await exportText({...input,choose:async()=>({canceled:true})}),false);
  assert.deepEqual(await fs.readdir(directory),[]);
  await assert.rejects(exportText({...input,choose:async()=>({filePath:path.join(directory,'other.bat')})}),/扩展名/);
  assert.equal(await exportText({...input,choose:async({defaultPath})=>{
    assert.equal(path.dirname(defaultPath),directory);
    return {filePath:path.join(directory,'导出.md')};
  }}),true);
  assert.equal(await fs.readFile(path.join(directory,'导出.md'),'utf8'),text);
  assert.deepEqual(await fs.readdir(directory),['导出.md']);
});

test('正式 .tingyebackup 从原文件登记到恢复目录完整保留书单、书签、进度、校对和跨页笔记',async t=>{
  const root=await fixture(t);
  const sourceFile=path.join(root,'文章.txt');
  await fs.writeFile(sourceFile,'小溪和潮汐。');
  const registry=registerSources({handle(){}},{userData:root});
  const registered=await registry.register(sourceFile);
  const item={page:1,start:0,text:'小溪',end:2,id:'abc',note:'读后感',color:'mint',
    continuation:[{page:2,start:1,text:'潮汐',end:3}]};
  const book={source:registered.id,pageCount:3,lastPage:2,playbackPage:1,sentenceIndex:1,title:'阅读',bookmarks:[{page:2,label:'海'}],
    annotations:[item],collections:['假日','特选'],favorite:true,finished:true,corrections:{2:{text:'校对文本',active:true,history:Array.from({length:12},(_,i)=>'历史'+i)}}};
  const result=await encodeLegacyBackup({books:[book,{...book,protected:true}],settings:{}},
    {resolveSource:registry.resolveLegacySource});
  assert.equal(result.summary.annotations,1);
  assert.equal(result.omitted.protectedBooks,1);
  const archive=path.join(root,'读书.tingyebackup');
  await fs.writeFile(archive,result.bytes);
  const preview=await inspectBackup(archive);
  assert.equal(preview.summary.annotations,1);
  const target=path.join(root,'恢复');
  await restoreReadingData(preview,target,{profileMarker:true});
  const recovered=await inspectLegacyDirectory(target);
  const copy=recoveredBook(recovered.legacyBooks[0]);
  assert.deepEqual(copy.collections,book.collections);
  assert.equal(copy.favorite,true);assert.equal(copy.finished,true);
  assert.equal(copy.lastPage,2);assert.equal(copy.bookmarks[0].label,'海');
  assert.equal(copy.annotations[0].continuation[0].text,'潮汐');
  assert.equal(copy.annotations[0].note,'读后感');assert.equal(copy.annotations[0].color,'mint');
  assert.equal(copy.corrections[2].text,'校对文本');
  assert.deepEqual(copy.corrections[2].history,book.corrections[2].history);
});

test('旧版未包含笔记或书单的记录可继续恢复',()=>{
  const book=recoveredBook({fileName:'旧版.txt',lastPage:11,pageCount:90,title:'旧版'});
  assert.deepEqual(book.collections,[]);assert.deepEqual(book.annotations,[]);assert.equal(book.lastPage,11);
});

test('切换书库时丢弃消失的书单与格式，保留仍然有效的条件',async()=>{
  const { reconcileShelfFilter }=await import('../renderer/library-workspace.mjs');
  const filter={group:'collection/远方',format:'pdf',page:3};
  assert.equal(reconcileShelfFilter(filter,{group:'collection/远方'}),true);
  assert.deepEqual(filter,{group:'collection/远方',format:'all',page:1});
  filter.page=3;
  assert.equal(reconcileShelfFilter(filter,{group:'collection/远方',format:'all'}),true);
  assert.equal(filter.page,3);
  assert.equal(reconcileShelfFilter(filter,{group:''}),false);
  assert.deepEqual(filter,{group:'all',format:'all',page:1});
});
test('阅读工具的浮层圆角与底座同心，导航和播放胶囊保持原弧度',async()=>{
  const { commandRadius }=await import('../renderer/liquid-glass-optics.mjs');
  assert.equal(commandRadius(64,34,7),7);
  assert.equal(commandRadius(34,34,7),7);
  assert.equal(commandRadius(110,38),19);
  assert.equal(commandRadius(30,34,999),15);
  const css=await fs.readFile(new URL('../renderer/workspace.css',import.meta.url),'utf8');
  assert.match(css,/--tools-corner:\s*999px/);
  assert.equal(commandRadius(114,34,996),17);
  assert.equal(commandRadius(34,34,996),17);
  assert.match(css,/--tools-inset:\s*3px/);
  assert.match(css,/calc\(var\(--tools-corner\) - var\(--tools-inset\)\)/);
});
test('奇数高度标签页的半像素圆角可直接作为滤镜选择器', async()=>{
  const {commandFilter}=await import('../renderer/liquid-glass-optics.mjs');
  const bank={querySelector(id){assert.match(id,/^#[\w-]+$/);return true;}};
  assert.match(commandFilter(bank,101,35,'navigation',true),/astra-command/);
});
test('书架播放器的透镜只弯折边缘，中心不扭动，场左右对称且缩放有界', async()=>{
  const { shelfRefraction }=await import('../renderer/liquid-glass-optics.mjs');
  const left=shelfRefraction(-.6,-1,1),right=shelfRefraction(.6,-1,1);
  assert.equal(left[0],-right[0]);
  assert(left[0]>0 && left[1]>0 && left[2]>0);
  assert.deepEqual(shelfRefraction(.5,1,0),[0,0,0]);
  assert.equal(right[1],-shelfRefraction(.6,1,1)[1]);
  for(let i=0;i<=100;i++){
    const [dx,dy,a]=shelfRefraction(i/50-1,1,i/100);
    assert(Math.abs(dx)<=122 && Math.abs(dy)<=122 && a>=0 && a<=255);
  }
});
test('模糊透镜沿直边以纵向折射为主，圆头向内取样，靠边形成连续的倒影', async()=>{
 const { shelfRefraction }=await import('../renderer/liquid-glass-optics.mjs');
 const middle=shelfRefraction(.7,-1,.85,0,-1);
 const cap=shelfRefraction(1,0,.85,1,0);
 assert(Math.abs(middle[0])<Math.abs(middle[1])/4);
 assert(cap[0]<-35 && Math.abs(cap[1])<1);
 const center=shelfRefraction(0,0,0,0,0);
 assert.deepEqual(center,[0,0,0]);
 const edge=shelfRefraction(0,-1,1,0,-1)[1];
 const inner=shelfRefraction(0,-.96,.96,0,-1)[1];
 assert((edge-inner)*38/255>43*.04);
});
test('窗口与欢迎页取同一研发版本，包与锁文件一致', async()=>{
 const read=name=>fs.readFile(new URL('../'+name,import.meta.url),'utf8');
 const version=JSON.parse(await read('package.json')).version;
 const lock=JSON.parse(await read('package-lock.json'));
 assert.equal(version,lock.version);
 assert.equal(version,lock.packages[''].version);
 const edition=version.replace(/-dev$/u,' 研发版');
 assert((await read('renderer/index.html')).includes('星读 '+edition+'</title>'));
 assert((await read('renderer/views.mjs')).includes('ASTRA   /   '+edition));
});
test('阅读和书架的播放器共用全圆长条，宽屏两侧为进度滑块预留弧度',async()=>{
 const css=await fs.readFile(new URL('../renderer/workspace.css',import.meta.url),'utf8');
 assert.match(css,/#application :is\(\.reader-root, \.shelf-root\) > \.reader-footer\s*\{\s*border-radius:\s*999px;/);
 assert.match(css,/@media \(min-width: 900px\)[^]*?& > \.reader-footer \{\s*--dock-inset: clamp\(39px, 3\.3vw, 52px\)/);
});

test('顶部视图和工具使用导航透镜的双层滑动，保持下拉和分页按钮的操作语义',async()=>{
  const read=name=>fs.readFile(new URL('../renderer/'+name,import.meta.url),'utf8');
  const motion=await read('astra-a-motion.mjs');
  const css=await read('astra-a.css');
  assert.match(motion,/const selector = '[^']*\.reader-mode-controls[^']*\.reader-tool-actions/);
  assert.match(motion,/const readerControls = rail\.matches\('\.reader-mode-controls, \.reader-tool-actions'\)/);
  assert.match(motion,/navigation \|\| readerControls/);
  assert.match(css,/border-radius: calc\([^;]+\/ var\(--lens-drag-scale, 1\)\) \/ 50%/);
  assert.match(motion,/if \(tabs && held\.moved && event\.type === 'pointerup'\)/);
  assert.match(css,/\.astra-rail\.astra-visible\s*\{[\s\S]*?&::before[\s\S]*?&::after[\s\S]*?translate 235ms/);
  assert.match(css,/\.reader-mode-controls:has\(> select:open\)/);
  const {commandFilter}=await import('../renderer/liquid-glass-optics.mjs');
  for(const w of [34,64,114])assert.match(commandFilter({querySelector:()=>true},w,34,'navigation',true),
    new RegExp('astra-command-'+w+'-34-r17-nav-track'));
});
test('系统高对比度下，原生视图下拉框用系统文字色和独立焦点轮廓',async()=>{
  const css=await fs.readFile(new URL('../renderer/astra-a.css',import.meta.url),'utf8');
  const rule=css.match(/@media \(forced-colors: active\)\s*\{\s*select\.field-select:focus-visible\s*\{([^}]+)\}/);
  assert(rule);
  assert.match(rule[1],/color: ButtonText !important;/);
  assert.match(rule[1],/background-color: ButtonFace !important;/);
  assert.match(rule[1],/outline: 2px solid Highlight !important;/);
});