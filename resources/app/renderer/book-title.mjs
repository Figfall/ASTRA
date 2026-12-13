import { documentBaseTitle } from './document-formats.mjs';

const titleCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', {
  sensitivity: 'base', numeric: true, ignorePunctuation: true,
});
const sortTitleKeys = new WeakMap();
const chineseOrdinal = /第\s*([零〇一二三四五六七八九十百千两]+)\s*(?=[卷册部集])/gu;
const numeralDigits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const numeralUnits = { 十: 10, 百: 100, 千: 1000 };

function chineseVolumeNumber(value) {
  if (!/[十百千]/u.test(value)) return Array.from(value, digit => numeralDigits[digit]).join('');
  let result = 0;
  let digit = 0;
  for (const character of value) {
    const unit = numeralUnits[character];
    if (unit) {
      result += (digit || 1) * unit;
      digit = 0;
    } else digit = numeralDigits[character];
  }
  return String(result + digit);
}

function titleSortKey(book) {
  const previous = sortTitleKeys.get(book);
  if (previous && previous.title === book.title && previous.fileName === book.fileName) return previous.key;
  const key = bookDisplayTitle(book).normalize('NFKC').replace(chineseOrdinal,
    (_match, value) => '第' + chineseVolumeNumber(value));
  sortTitleKeys.set(book, { key, title: book.title, fileName: book.fileName });
  return key;
}

export function compareBooksByTitle(left, right) {
  return titleCollator.compare(titleSortKey(left), titleSortKey(right));
}

const archiveHost = /^(?:z-library\.sk|1lib\.sk|z-lib\.sk|epubw\.com)$/iu;
const trailingArchiveHosts = /(?:\s*[,，、]\s*(?:z-library\.sk|1lib\.sk|z-lib\.sk|epubw\.com))+$/iu;
const trailingGroup = /\s*(?:【([^【】]*)】|（([^（）]*)）|\(([^()]*)\)|\[([^\[\]]*)\])$/u;
const edition = /^(?:(?:(?:19|20)\d{2}年?)?(?:全新|最新)?(?:新版|双语版|插图版|精装版|修订版|增订版|典藏版|纪念版|图文精编版)|第[一二三四五六七八九十百0-9]+版|套装|上下[册卷]|[全共][一二三四五六七八九十百0-9]+[册卷])/u;
const promotion = /Kindle\s*(?:首次上线|首发)|现象级畅销书|豆瓣\s*(?:评分\s*|[\d.万]+读者\s*)?\d+(?:\.\d+)?\s*(?:_?(?:分|高分)|(?=[！!]))|^.{2,12}推荐版本[。！!，,]|同名(?:剧集|电影)即将(?:上映|播出)|重版再来[！!]|(?:鼎力|倾情|真挚)推荐|畅销\s*\d+\s*(?:个)?国|狂销\s*[\d.]+\s*万册|^(?:媲美|堪比)\s*《|^读客文化出品|^.{2,18}教授.{2,12}[，,]从个人经历切入/iu;
const translatedEdition = /^(?:知名|著名)翻译家([\p{Script=Han}]{2,4})(?:意大利语|英语|法语|德语|日语|西班牙语|俄语)原文直译[，,].*?三韵体《[^》]+》全译本\s*理想国出品$/u;

function displayGroup(group) {
  const text = group.slice(1).find(value => value !== undefined).trim();
  if (text.split(/[,，、;；]/u).every(part => archiveHost.test(part.trim()))) return '';
  if (text.length >= 24 && !edition.test(text)) {
    const year = /^((?:19|20)\d{2}版)[，,].{8,}[。！!]/u.exec(text);
    if (year) return '（' + year[1] + '）';
    if (/代表作[，,].*(?:经典|同名电影被誉为)|原著电子书首发[，,]/u.test(text)) return '';
  }
  const translator = translatedEdition.exec(text);
  if (translator) return '（' + translator[1] + '译，三韵体全译本）';
  return !edition.test(text) && promotion.test(text) ? '' : group[0];
}

function stripDecoratedSuffix(title) {
  let lead = title.replace(trailingArchiveHosts, '').trimEnd();
  let kept = '';
  let group;
  // A title can have several separate catalog qualifiers. Preserve their actual text and order.
  while ((group = trailingGroup.exec(lead)) && group.index > 0) {
    kept = displayGroup(group) + kept;
    lead = lead.slice(0, group.index);
  }
  return lead + kept;
}

// Some PDF info dictionaries and outlines end their strings with a NUL.
// Sanitize only the presentation, keeping the document and library record intact.
export function printableTitle(value) {
  return String(value ?? '').replace(/\u0000/gu, '');
}

// Only move a series prefix when both an author collection and a numbered
// volume precede the work. A plain colon or a dash can belong to the title.
const seriesPrefix = /^([\p{Script=Han}]{2,18}(?:文库|丛书|书系|译丛))\s*[·•\-—]\s*([\p{Script=Han}·]{1,12}集)\s*(?:[(（](\d{1,3})[)）]|(\d{1,3}))\s*[:：\-—]\s*(.+)$/u;
function workFirst(title) {
  const series = seriesPrefix.exec(title);
  if (!series) return title;
  const [, library, collection, part, index, work] = series;
  const editionMatch = /^(.+?)\s*[（(]([^()（）]{1,16}版)[)）]$/u.exec(work);
  const credit = [editionMatch?.[2], collection + ' ' + (part || index), library].filter(Boolean);
  return (editionMatch?.[1] || work) + '（' + credit.join(' · ') + '）';
}

export function bookDisplayTitle(book) {
  const original = printableTitle(book.title).trim() || printableTitle(documentBaseTitle(book.fileName)).trim() || '未命名书籍';
  const title = stripDecoratedSuffix(original);
  // File-derived titles often append author credit after the promotional block.
  const author = title.lastIndexOf(' - ');
  if (author > 0) return stripDecoratedSuffix(title.slice(0, author)) + title.slice(author);
  return workFirst(title || original);
}
