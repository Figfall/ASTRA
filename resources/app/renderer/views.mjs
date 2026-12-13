import { readingIcon } from './reading-icons.mjs';
import { coverPalette, coverPaletteIndex } from './cover.mjs';
import { coverCandidates, matchesShelf, pageOf, reconcileShelfFilter, shelfChoices } from './library-workspace.mjs';
import { filterShelfBooks, normalizeShelfSearch } from './shelf-search.mjs';
import { shelfTitleHits } from './shelf-search.mjs';
import { bookDisplayTitle, compareBooksByTitle, printableTitle } from './book-title.mjs';
import { compareBooksByRecency } from './library.mjs';
import { wholeTranslationProgress } from './whole-translation.mjs';
import { documentFormatLabel } from './document-formats.mjs';
import { validPage } from './reader-position.mjs';
import { createProgressScale } from './reading-progress.mjs';
import './astra-a-seek.mjs';

export function pageMeterWidth(pageCount) {
  const count = Number(pageCount);
  const digits = String(Number.isFinite(count) ? Math.max(1, Math.floor(count)) : 1).length;
  return 119 + Math.max(0, digits - 3) * 16;
}

export function node(tag, options = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(options)) {
    if (key === 'class') element.className = value;
    else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) element.setAttribute(key, value === true ? '' : value);
  }
  for (const content of children.flat()) if (content != null && content !== false) element.append(content);
  return element;
}

export function icon(name) {
  return node('img', { class: 'icon', 'aria-hidden': 'true', alt: '', src: './vendor/icons/' + name + '.svg' });
}

export function button(label, onClick, { glyph, tone = 'plain', iconOnly, disabled, id, iconFactory = icon } = {}) {
  return node('button', {
    type: 'button', class: 'button ' + tone + (iconOnly ? ' icon-only' : ''),
    'aria-label': label, 'data-glyph': glyph, title: iconOnly ? label : undefined, onclick: onClick, disabled, id,
  }, glyph ? iconFactory(glyph) : null, iconOnly ? null : label);
}

export function readingButton(label, onClick, options) {
  return button(label, onClick, { ...options, iconFactory: readingIcon });
}

export function panelSlider(input) {
  return node('span', { class: 'astra-panel-slider' },
    node('astra-seek-lens', { class: 'astra-seek-lens', 'aria-hidden': 'true' }), input);
}

export function spinField(input, commit, suffix) {
  function step(by) {
    if (input.disabled) return;
    input.focus({ preventScroll: true });
    if (by > 0) input.stepUp();
    else input.stepDown();
    commit(input.valueAsNumber);
  }
  const arrows = node('span', { class: 'spin-arrows', 'aria-hidden': 'true' }, [1, -1].map(by =>
    node('button', { type: 'button', tabindex: -1, onpointerdown: event => event.preventDefault(), onclick: () => step(by) },
      readingIcon(by > 0 ? 'chevron-up' : 'chevron-down'))));
  input.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    step(event.key === 'ArrowUp' ? 1 : -1);
  });
  return node('span', { class: 'spin-field' + (suffix ? ' has-unit' : '') },
    input, suffix && node('span', { class: 'spin-unit', 'aria-hidden': 'true' }, suffix), arrows);
}

export function select(label, values, selected, changed) {
  const element = node('select', { class: 'field-select', 'aria-label': label, onchange: event => changed(event.target.value) },
    values.map(([key, title]) => node('option', { value: key }, title)));
  element.value = selected;
  return element;
}

const shortHanTitle = /^[\p{Script=Han}]{1,6}$/u;

// Keep credits and collection names readable at jacket width. The underlying
// title stays intact for search, sorting, accessible labels and the full tooltip.
function jacketLines(book, title) {
  const catalog = /^(.{1,14}?)\s*[（(]([^()（）]{2,48})[)）]$/u.exec(title);
  if (catalog) return [catalog[1].trim(), catalog[2].trim()];
  const file = book.fileName?.replace(/\.[^.]+$/u, '');
  if (title === file) {
    const credit = /^([\p{Script=Han}A-Za-z]{2,9})\s*-\s*([\p{Script=Han}·•]{2,12})$/u.exec(title);
    if (credit && /\p{Script=Han}/u.test(credit[1])) return [credit[1], credit[2]];
  }
  return [title];
}

function editionLines(book, title, roomy) {
  const anthology = /^([\p{Script=Han}]{2,8})[:：](.{2,23}(?:小说选|散文选|诗选))(?:[（(]([^()（）]{1,26})[)）])?$/u.exec(title);
  if (anthology) return [anthology[1], [anthology[2], roomy && anthology[3]].filter(Boolean).join(' · ')];
  const edition = roomy && /^(.{1,28}?)\s*[（(]([^()（）]{2,48})[)）]$/u.exec(title);
  return edition ? [edition[1].trim(), edition[2].trim()] : jacketLines(book, title);
}

function shortCredit(credit) {
  if (!credit) return credit;
  const parts = credit.split(' · ');
  return parts.find(item => /集 \d+$/u.test(item)) || parts[0];
}

function bookHeading(book, title, compact = false) {
  const [name, credit] = editionLines(book, title, true);
  if (!credit) return title;
  const subtitle = compact ? shortCredit(credit) : credit;
  return [name, node('span', { class: 'work-credit' }, '（' + subtitle + '）')];
}

// A literal match can be in a full catalog description omitted from the
// compact display. Show the matching phrase instead of the whole description.
function matchedCredit(book, title, query, credit, roomy) {
  if (query && !title.toLocaleLowerCase().includes(query)) {
    const raw = printableTitle(book.title);
    const hit = raw.split(/[（()），,。！!?？；;]/u).find(part => part.toLocaleLowerCase().includes(query));
    if (hit) return hit.length <= (roomy ? 18 : 8) ? hit.trim() : hit.slice(hit.toLocaleLowerCase().indexOf(query));
  }
  if (!credit || roomy) return credit;
  const found = query && credit.split(' · ').find(item => item.toLocaleLowerCase().includes(query));
  if (found) return found;
  return shortCredit(credit)
    .replace(/^([\p{Script=Han}·]{2,10}?)(?:作品系列|中短篇小说选|短篇小说选)$/u, '$1');
}

function shelfTitleContent(book, title, query, roomy) {
  // A horizontal card has space for a separate edition line. Keep
  // literal full-title matches intact when the search crosses the break.
  const [name, detail] = editionLines(book, title, roomy);
  let credit = matchedCredit(book, title, query, detail, roomy);
  if (roomy && query && !credit) {
    const missing = query.split(' ').filter(word => !normalizeShelfSearch(title).includes(word));
    const list = book.collections?.find(value => missing.some(word => normalizeShelfSearch(value).includes(word)));
    if (list) credit = '书单 · ' + list;
    else if (missing.some(word => normalizeShelfSearch(book.fileName).includes(word))) credit = book.fileName;
  }
  if (!credit || (query && title.toLocaleLowerCase().includes(query)
      && ![name, credit].some(line => line.toLocaleLowerCase().includes(query)))) {
    return highlightedShelfTitle(title, query);
  }
  // Let a long book name use both lines, unless a match in the credit needs to be shown.
  if (!roomy && Array.from(name).length > 6 && !(query && credit.toLocaleLowerCase().includes(query))) {
    return highlightedShelfTitle(name, query);
  }
  return [
    node('span', { class: 'jacket-name' }, highlightedShelfTitle(name, query)),
    node('span', { class: 'jacket-credit' }, highlightedShelfTitle(credit, query)),
  ];
}

function placeholderCover(book, small) {
  const title = jacketLines(book, bookDisplayTitle(book))[0];
  const [base, middle, paper, ink] = coverPalette(book.title || title);
  const style = `--cover-base:${base};--cover-middle:${middle};--cover-paper:${paper};--cover-ink:${ink}`;
  const latin = !small && title.length > 12 && /\p{Script=Latin}/u.test(title) && /^[\p{Script=Latin}\p{N}\p{P}\p{Zs}]+$/u.test(title);
  // Treat separators in filename-style titles as spaces on the decorative cover only.
  const inscription = latin && !/\s/.test(title) && /(?:[-_][^-_]+){3}/.test(title) ? title.replace(/[-_]+/g, ' ') : title;
  const sheet = node('div', { class: 'cover-sheet', style, 'data-latin': latin, 'data-vertical': !small && shortHanTitle.test(title) && Array.from(title).length },
    small ? icon('align-left') : [node('i'), node('strong', {}, inscription), node('span', {}, documentFormatLabel(book))]);
  return node('div', { class: 'cover-txt' + (small ? ' cover-small' : ''), 'aria-hidden': 'true', style }, sheet);
}

export function cover(book, small = false) {
  return book.cover ? node('img', { class: small ? 'small-cover' : 'book-cover', alt: '', src: book.cover }) : placeholderCover(book, small);
}

function shelfCover(book) {
  if (!book.cover) return placeholderCover(book);
  const thumbnail = cover(book);
  thumbnail.loading = 'lazy';
  thumbnail.decoding = 'async';
  thumbnail.addEventListener('error', () => thumbnail.replaceWith(placeholderCover(book)), { once: true });
  return thumbnail;
}

// Use the same cover fallback and edition split as the wide library cards.
export function dialogBook(book, heading) {
  const [title, credit] = editionLines(book, bookDisplayTitle(book), true);
  heading.textContent = title;
  const subtitle = [documentFormatLabel(book), credit].filter(Boolean).join(' · ');
  return node('div', { class: 'dialog-book' },
    node('div', { class: 'dialog-jacket', 'aria-hidden': 'true' }, shelfCover(book)),
    node('div', { class: 'dialog-book-copy' }, heading,
      subtitle && node('p', { class: 'dialog-book-caption' }, subtitle)));
}

const coverSources = new WeakMap();

function replaceCover(holder, book, render) {
  const source = book.cover || '';
  if (!holder || coverSources.get(holder) === source) return false;
  coverSources.set(holder, source);
  holder.replaceChildren(render(book));
  return true;
}

function resumeThumbnail(book) {
  if (!book.cover) return placeholderCover(book);
  const thumbnail = node('img', { class: 'resume-cover', alt: '', src: book.cover, decoding: 'async' });
  thumbnail.addEventListener('error', () => thumbnail.replaceWith(placeholderCover(book)), { once: true });
  return thumbnail;
}

function updateResumeCover(resume, book) {
  replaceCover(resume?.querySelector('.resume-symbol'), book, resumeThumbnail);
}

function playerPlaceholderCover(book) {
  if (shortHanTitle.test(jacketLines(book, bookDisplayTitle(book))[0])) {
    const cover = placeholderCover(book);
    cover.classList.add('cover-small');
    return cover;
  }
  const placeholder = node('div', {
    class: 'cover-txt cover-small reader-cover-placeholder', 'aria-hidden': 'true', 'data-palette': 0,
  }, node('span', { class: 'reader-cover-strokes' }, node('i')));
  chooseCoverPalette(placeholder, book);
  return placeholder;
}

function playerCover(book) {
  if (!book.cover) return playerPlaceholderCover(book);
  const thumbnail = cover(book, true);
  thumbnail.decoding = 'async';
  thumbnail.addEventListener('error', () => thumbnail.replaceWith(playerPlaceholderCover(book)), { once: true });
  return thumbnail;
}

export function refreshBookCoverDisplay(book) {
  if (book?.id == null) return;
  const id = CSS.escape(String(book.id));
  replaceCover(document.querySelector('.book-card[data-book-id="' + id + '"] .cover-button'), book, shelfCover);
  updateResumeCover(document.querySelector('.shelf-resume[data-resume-book-id="' + id + '"]'), book);
  replaceCover(document.querySelector('.player-cover-button[data-player-book-id="' + id + '"]'), book, playerCover);
}

function chooseCoverPalette(cover, book) {
  const title = book.title || book.fileName?.replace(/\.[^.]+$/u, '') || '星读';
  void coverPaletteIndex(title).then(value => { cover.dataset.palette = String(value); });
}

function windowControls(action) {
  if (!action.window) return null;
  return node('div', { class: 'window-controls', 'aria-label': '窗口控制' },
    button('最小化', () => action.window('minimize'), { glyph: 'minus', iconOnly: true }),
    button(action.maximized ? '还原' : '最大化', () => action.window('maximize'),
      { glyph: action.maximized ? 'copy' : 'square', iconOnly: true, id: 'window-maximize' }),
    button('关闭', () => action.window('close'), { glyph: 'x', iconOnly: true, tone: 'window-close' }));
}

export function listeningCaption(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '';
  const minutes = Math.floor(milliseconds / 60000);
  const duration = minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  return ` · 累计听书 ${duration}`;
}

export function canPauseWholeTranslation(progress) {
  return ['queued', 'scanning', 'running'].includes(progress?.status);
}

export function updateWholeTranslationMeter(meter, progress) {
  meter.hidden = !progress?.total || progress.status === 'queued';
  meter.max = progress?.total || 1;
  meter.value = progress?.completed || 0;
  meter.setAttribute('aria-label', progress?.meterLabel || '整本翻译进度');
}

export function restoreTranslationActionFocus(section, focused) {
  if (!focused?.closest('[hidden]')) return;
  const target = section.hidden ? null : section.querySelector('button:not([hidden], :disabled)');
  (target ?? document.getElementById('reading-stage'))?.focus({ preventScroll: true });
}

export function updateReaderWholeTranslationStatus(section, progress) {
  const focused = section.contains(document.activeElement) ? document.activeElement : null;
  section.hidden = !progress;
  section.dataset.status = progress?.status || '';
  const label = section.querySelector('#reader-whole-translation-label');
  const detail = section.querySelector('.reader-whole-translation-detail');
  const meter = section.querySelector('#reader-whole-translation-progress');
  const metric = section.querySelector('.reader-whole-translation-metric');
  const count = section.querySelector('.reader-whole-translation-count');
  const reason = section.querySelector('#reader-whole-translation-reason');
  const toggle = section.querySelector('#reader-whole-translation-toggle');
  const cancel = section.querySelector('#reader-whole-translation-cancel');

  const brief = progress?.status === 'completed' && !progress.error;
  const caption = brief ? (progress.count ? '已翻译' : '扫描完成') : progress?.caption || '';
  if (label.textContent !== caption) label.textContent = caption;
  label.title = progress?.text || progress?.caption || '';
  if (brief) label.setAttribute('aria-label', label.title);
  else label.removeAttribute('aria-label');
  const description = progress?.status === 'queued'
    ? (progress.waitingAhead ? `前面还有 ${progress.waitingAhead} 本` : '排在队首') : '';
  detail.hidden = !description;
  detail.textContent = description;
  detail.title = description;
  updateWholeTranslationMeter(meter, progress);
  metric.hidden = brief || !progress?.count;
  count.firstElementChild.textContent = progress?.completed ?? '';
  count.lastElementChild.textContent = progress?.count ? ` / ${progress.total} ${progress.pageUnit}` : '';
  count.title = progress?.text || '';

  reason.hidden = !progress?.error;
  reason.title = progress?.summary || '查看整本翻译失败原因';
  toggle.hidden = !progress || progress.status === 'completed';
  toggle.textContent = canPauseWholeTranslation(progress) ? '暂停整本'
    : progress?.status === 'error' ? '重试整本' : '继续整本';
  cancel.hidden = !progress || ['completed', 'idle'].includes(progress.status);
  restoreTranslationActionFocus(section, focused);
  // An informational result belongs beside the book. Interactive jobs stay
  // in their dedicated row with all buttons and the progress meter intact.
  const main = section.closest('.reader-main');
  const slot = main?.querySelector(brief ? '.reader-brand' : '.reader-translation-tray');
  if (slot && section.parentElement !== slot) slot.append(section);
}

export function updateBookTranslationStatus(button, progress) {
  const status = button.querySelector('.book-translation-status');
  const reading = button.querySelector('.book-metadata').dataset.label;
  status.hidden = !progress;
  const label = `查看书籍进度，${reading}${progress?.text ? '，' + progress.text : ''}`;
  if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
  if (!progress) return;

  const phase = progress.phase === 'scan' ? '扫描' : '翻译';
  const captions = {
    queued: '待' + phase,
    scanning: '扫描中',
    running: '翻译中',
    paused: phase + '暂停',
    error: phase + '中断',
    completed: progress.count ? '已翻译' : '扫描完成',
    idle: '已取消',
  };
  const caption = captions[progress.status] || '翻译进度';
  status.dataset.status = progress.status;
  status.toggleAttribute('data-quiet', progress.status === 'completed' && !progress.count && !progress.error);
  if (status.textContent !== caption) status.textContent = caption;
}

function hasReadingHistory(book) {
  return (Number.isFinite(book.lastOpenedAt) && book.lastOpenedAt > 0 && book.lastOpenedAt !== book.addedAt)
    || book.lastPage > 1 || book.playbackPage > 1 || book.sentenceIndex > 0
    || Boolean(book.readerAnchor || book.playableAnchor);
}

function sourceIssue(book) {
  if (book.sourceState === 'missing') return '原文件未找到';
  if (book.sourceState === 'changed') return '原文件已更改';
  return '';
}

export function bookReadingPosition(book) {
  const total = Math.max(1, book.pageCount || 1);
  const page = hasReadingHistory(book) ? Math.max(1, Math.min(book.lastPage || 1, total)) : 0;
  return { page, total };
}

// A reading marker denotes the *start* of the displayed page. Audio may
// be several sentences ahead, or on another page if following is disabled.
export function readingPageStart(page) {
  return Math.max(0, page - 1);
}

function paintShelfPage(metadata, page, total) {
  metadata.style.setProperty('--book-read', (readingPageStart(page) * 100 / total) + '%');
  metadata.dataset.label = page ? `第 ${page} / ${total} 页` : `未读，共 ${total} 页`;
  metadata.replaceChildren(node('strong', {}, String(page || total)), page ? ` / ${total} 页` : ' 页 · 未读');
}

function describeListen(button, page) {
  if (!button) return;
  button.title = `从第 ${page} 页继续听书`;
  button.setAttribute('aria-description', button.title);
}

// Update only the contents of the current book. Keep focus, open menus,
// thumbnail decoding, sort order and the scroll anchor intact.
export function refreshShelfPosition(shelf, book, progress) {
  if (!shelf) return;
  const id = CSS.escape(String(book.id));
  const { page, total } = bookReadingPosition(book);
  const resume = shelf.querySelector(`.shelf-resume[data-resume-book-id="${id}"]`);
  if (resume) {
    const position = resume.querySelector('.resume-position');
    if (position && page) position.replaceChildren('第 ', node('b', {}, String(page)), ` / ${total} 页`);
    const meter = resume.querySelector('.resume-meter');
    if (meter) {
      meter.max = total;
      meter.value = readingPageStart(page);
    }
    describeListen(resume.querySelector('.resume-listen'), validPage(book.playbackPage ?? page, total));
  }
  const card = shelf.querySelector(`.book-card[data-book-id="${id}"] .book-progress-link`);
  if (card) {
    paintShelfPage(card.querySelector('.book-metadata'), page, total);
    updateBookTranslationStatus(card, progress);
  }
}

function highlightedShelfTitle(title, query) {
  const hits = shelfTitleHits(title, query);
  if (!hits.length) return title;
  let at = 0;
  const parts = [];
  for (const [start, end] of hits) {
    parts.push(title.slice(at, start), node('mark', {}, title.slice(start, end)));
    at = end;
  }
  return [...parts, title.slice(at)];
}

function bookCard(book, action, query, roomy) {
  const title = bookDisplayTitle(book);
  const { page, total } = bookReadingPosition(book);
  const issue = sourceIssue(book);
  const canRelink = Boolean(issue && action.relink);
  const translation = wholeTranslationProgress(book, action.wholeTranslationAhead?.(book.id));
  const chevron = readingIcon('chevron-right');
  chevron.classList.add('book-progress-chevron');
  const metadata = node('span', { class: 'book-metadata', 'aria-hidden': 'true' });
  paintShelfPage(metadata, page, total);
  const progress = node('button', { type: 'button', class: 'book-progress-link',
    'aria-haspopup': 'dialog', disabled: !action.bookProgress, title: '查看书籍进度' },
    metadata,
    node('span', { class: 'book-translation-status', 'aria-hidden': 'true' }),
    chevron);
  updateBookTranslationStatus(progress, translation);
  const menu = button('书籍操作', event => action.bookMenu(book, event.currentTarget), { glyph: 'ellipsis', iconOnly: true });
  menu.setAttribute('aria-label', `书籍操作：${title}`);
  menu.setAttribute('aria-haspopup', 'dialog');
  const thumbnail = node('button', { type: 'button', class: 'cover-button', 'aria-hidden': 'true',
    tabindex: -1, disabled: canRelink, onpointerdown: event => event.preventDefault(), onclick: () => action.read(book.id) });
  replaceCover(thumbnail, book, shelfCover);
  return node('article', { class: 'book-card', 'aria-label': title, 'data-book-id': book.id }, thumbnail,
    node('div', { class: 'book-card-info' },
      node('span', { class: 'shelf-format' }, documentFormatLabel(book),
        book.favorite && node('span', { class: 'shelf-fav', title: '已收藏' }, ' ★'),
        book.finished && node('span', { class: 'shelf-done' }, ' · 已读完'),
        !!book.annotations?.length && node('span', { class: 'shelf-notes-count' }, ' · ' + book.annotations.length + ' 条笔记')),
      node('div', { class: 'card-title' },
        node('button', { class: 'title-button', 'aria-label': title, title: printableTitle(book.title) || title, disabled: canRelink,
          onclick: () => action.read(book.id) }, shelfTitleContent(book, title, query, roomy)), menu),
      progress,
      issue && node('p', { class: 'missing-source' }, canRelink
        ? node('button', { type: 'button', class: 'source-recovery', 'aria-label': `${issue} · 定位原文件`,
          title: '定位原文件', onclick: () => action.relink(book) }, `${issue} · 定位`)
        : issue)));
}

function resumeCard(book, action, hasHistory) {
  const title = bookDisplayTitle(book);
  const issue = sourceIssue(book);
  const heading = hasHistory ? '继续上次阅读' : '最近导入';
  const { page, total } = bookReadingPosition(book);
  const position = node('span', { class: 'resume-position' }, hasHistory ? '第 ' : '最近导入 · 共 ',
    node('b', {}, String(hasHistory ? page : total)), hasHistory ? ` / ${total} 页` : ' 页');
  const meter = hasHistory && !issue && node('progress', {
    class: 'resume-meter', value: readingPageStart(page), max: total, title: '阅读位置，按页首计算', 'aria-hidden': 'true',
  });
  let actions;
  if (issue && action.relink) {
    const repair = button('定位原文件', () => action.relink(book), { tone: 'primary', id: 'resume-source-recovery' });
    repair.setAttribute('aria-describedby', 'resume-source-status');
    actions = [repair];
  } else {
    const read = button(hasHistory ? '继续阅读' : '开始阅读', () => action.read(book.id),
      { tone: 'primary', disabled: Boolean(issue) });
    const listen = readingButton(hasHistory ? '继续听书' : '开始听书', () => action.listen(book.id),
      { glyph: 'headphones', disabled: Boolean(issue) });
    if (hasHistory && !issue) {
      listen.classList.add('resume-listen');
      describeListen(listen, validPage(book.playbackPage ?? page, total));
    }
    actions = [read, listen];
  }
  const resume = node('section', { class: 'shelf-resume', 'aria-label': heading, 'data-resume-book-id': book.id },
    node('div', { class: 'resume-symbol', 'aria-hidden': 'true' }),
    node('div', { class: 'resume-copy' },
      node('h2', { class: 'resume-title', title: printableTitle(book.title) || title }, bookHeading(book, title)),
      node('div', { class: 'resume-context' }, position, meter,
        issue && node('span', { id: 'resume-source-status' }, issue))),
    node('div', { class: 'resume-actions' }, actions));
  updateResumeCover(resume, book);
  return resume;
}

// Short windows scroll the header and list together. Tall windows pin the header.
export function shelfViewport(list) {
  return list && getComputedStyle(list).overflowY === 'visible' ? list.closest('.catalog') : list;
}

// Keep the leading book in view when the scroll owner or number of columns changes.
// Search and sort replace the grid and set their own positions.
function rememberShelfRow(list, saved) {
  const port = shelfViewport(list);
  const grid = list.querySelector('.book-grid');
  if (!grid?.childElementCount) return;
  const width = grid.clientWidth;
  const height = port.clientHeight;
  const top = port.getBoundingClientRect().top;
  const limit = Math.max(0, port.scrollHeight - height);
  if (saved?.grid === grid && (port !== saved.port || width !== saved.width || height !== saved.height)) {
    if (saved.start) port.scrollTop = 0;
    else if (saved.end) port.scrollTop = limit;
    else if (saved.book?.parentElement === grid) {
      const box = saved.book.getBoundingClientRect();
      port.scrollTop += box.top - top - Math.max(saved.offset, 1 - box.height);
    }
  }
  const start = port.scrollTop < 1;
  const end = limit - port.scrollTop < 1;
  if (start || end) return { grid, port, width, height, start, end };

  // Cards are in row order. Avoid forcing layout of every book in large libraries.
  const books = grid.children;
  let lo = 0, hi = books.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (books[mid].getBoundingClientRect().bottom <= top + 1) lo = mid + 1;
    else hi = mid;
  }
  const book = books[lo];
  return { grid, port, width, height, book, offset: book ? book.getBoundingClientRect().top - top : 0 };
}

export function watchShelfScrollEdges(scrollport) {
  const frame = scrollport.parentElement;
  const maxFadeDepth = 14;
  const catalog = scrollport.closest('.catalog');
  let previous, savedRow;
  function update() {
    if (!scrollport.isConnected) return;
    savedRow = rememberShelfRow(scrollport, savedRow);
    const visibleHeight = scrollport.clientHeight;
    const lastOffset = scrollport.scrollHeight - visibleHeight;
    const availableDepth = Math.min(maxFadeDepth, visibleHeight / 16);
    const offset = scrollport.scrollTop;
    const start = Math.min(availableDepth, Math.max(0, offset));
    const end = Math.min(availableDepth, Math.max(0, lastOffset - offset));
    const gutter = scrollport.offsetWidth - scrollport.clientWidth;
    const geometry = `${start}/${end}/${gutter}`;
    if (geometry === previous) return;
    previous = geometry;
    frame.style.setProperty('--catalog-fade-start', start + 'px');
    frame.style.setProperty('--catalog-fade-end', end + 'px');
    frame.style.setProperty('--catalog-scrollbar-width', gutter + 'px');
    frame.toggleAttribute('data-fade-start', start > 0);
    frame.toggleAttribute('data-fade-end', end > 0);
  }
  const resize = new ResizeObserver(update);
  resize.observe(scrollport);
  resize.observe(scrollport.firstElementChild);
  resize.observe(catalog);
  catalog.addEventListener('scroll', update, { passive: true });
  scrollport.addEventListener('scroll', update, { passive: true });
  update();
  return () => {
    scrollport.removeEventListener('scroll', update);
    catalog.removeEventListener('scroll', update);
    resize.disconnect();
  };
}

export function updateShelfImportReport(panel, report, actions) {
  panel.hidden = !report;
  panel.replaceChildren();
  if (!report) return;
  const relinking = report.kind === 'relink';
  panel.setAttribute('aria-label', relinking ? '原文件定位结果' : '导入结果');
  panel.append(node('p', { role: 'status' }, report.summary),
    node('div', { class: 'shelf-import-report-actions' },
      button('查看原因', event => actions.open(report, event.currentTarget), { id: 'shelf-import-report-details' }),
      button(relinking ? '关闭定位结果' : '关闭导入结果', actions.dismiss, { glyph: 'x', iconOnly: true })));
}

function welcomePanel(action) {
  return node('section', { class: 'library-welcome' },
    node('div', { class: 'library-intro' },
      node('span', { class: 'welcome-version' }, 'ASTRA   /   2.16.0'),
      node('h2', {}, '从一本书开始'),
      node('p', {}, '拖入书籍，或选择整个文件夹。'),
      node('div', { class: 'welcome-actions' },
        readingButton('选择书籍', action.import, { glyph: 'plus', id: 'shelf-import-button' }),
        readingButton('导入文件夹', action.folder, { glyph: 'folder', id: 'shelf-folder-button' }))),
    node('div', { class: 'library-tour' }, [
      ['books', '跨书搜索', '从不同书中找到同一段话，点击结果回到原文。'],
      ['notes', '划线与笔记', '选中正文，标注颜色、写下想法，随时导出。'],
      ['scan-text', '扫描书识别', '在本机提取扫描页文字，校对后可按页导出。'],
    ].map(([icon, title, detail]) => node('div', {}, readingIcon(icon), node('strong', {}, title), node('p', {}, detail)))),
    node('p', { class: 'library-formats' }, '支持 PDF、EPUB、MOBI、AZW3、TXT、DOCX 等格式及 ZIP / RAR 合集'));
}

function shelfPager(info, action) {
  const change = page => {
    action.filterBy({ page });
    document.querySelector('#shelf-page')?.focus({ preventScroll: true });
  };
  const input = node('input', { id: 'shelf-page', type: 'number', min: 1, max: info.count, value: info.page,
    'aria-label': '跳到书架第几页', onkeydown: event => {
      if (event.key !== 'Enter') return;
      event.preventDefault(); change(input.valueAsNumber || info.page);
    } });
  return node('nav', { class: 'library-pager', 'aria-label': '书架翻页' },
    readingButton('书架上一页', () => change(info.page - 1), { iconOnly: true, glyph: 'chevron-left', disabled: info.page <= 1 }),
    input, node('span', {}, '/ ' + info.count),
    readingButton('书架下一页', () => change(info.page + 1), { iconOnly: true, glyph: 'chevron-right', disabled: info.page >= info.count }));
}

// Keep the visible slice with its view. Observers must never retain a full
// library just to match the IDs of at most one page of cards and the hero.
const shelfPages = new WeakMap();
export const visibleShelfBooks = shelf => shelfPages.get(shelf) || [];

export function updateShelfResults(shelf, books, searchTerm, action) {
  const query = normalizeShelfSearch(searchTerm);
  const searching = Boolean(query);
  const previousSearch = shelf.hasAttribute('data-shelf-search');
  shelf.toggleAttribute('data-shelf-search', searching);
  const filter = action.filter || { group: 'all', format: 'all', page: 1 };
  const selected = {};
  for (const key of ['group', 'format']) {
    const choice = shelf.querySelector('#shelf-' + key);
    if (choice) {
      choice.value = filter[key];
      if (!choice.value) choice.value = 'all';
      selected[key] = choice.value;
      choice.classList.toggle('has-choice', choice.value !== 'all');
    }
  }
  const filtered = reconcileShelfFilter(filter, selected);
  shelf.querySelector('#shelf-reset-filter').hidden = !filtered;
  // Only sort matches. With no filters, the same array also supplies the resume card.
  const matches = filterShelfBooks(books, searchTerm);
  const needsPosition = ['reading', 'new'].includes(filter.group);
  const available = filtered
    ? matches.filter(book => matchesShelf(book, filter, needsPosition ? bookReadingPosition(book) : undefined))
    : matches;
  available.sort(compareBooksByRecency);
  const resumeBook = !searching && !filtered && available.length
    ? (available.find(hasReadingHistory) || available[0]) : undefined;
  if (action.preferences?.librarySort === 'title') available.sort(compareBooksByTitle);

  const headerActions = shelf.querySelector('.shelf-actions');
  const importButton = headerActions.querySelector('#shelf-import-button');
  if (!searching && !books.length) importButton?.remove();
  else if (!importButton) {
    headerActions.insertBefore(button('导入书籍', action.import, { glyph: 'plus', tone: 'primary', id: 'shelf-import-button' }),
      headerActions.querySelector('#shelf-settings'));
  }

  const header = shelf.querySelector('.catalog-header');
  const resume = header.querySelector('.shelf-resume');
  if (searching || filtered) resume?.remove();
  else if (!resume && resumeBook) {
    header.prepend(resumeCard(resumeBook, action, hasReadingHistory(resumeBook)));
  }
  header.querySelector('#shelf-results-title').textContent = searching ? '搜索结果' : filtered ? '筛选结果' : '我的藏书';
  header.querySelector('#shelf-results-count').textContent = `${available.length} 本书`;
  header.querySelector('#shelf-listening-time').hidden = searching || filtered;
  const sort = header.querySelector('.shelf-sort');
  const info = pageOf(available, filter.page);
  filter.page = info.page;
  shelfPages.set(shelf, coverCandidates(info.items, resumeBook));
  if (sort) {
    sort.querySelector('.library-pager')?.remove();
    if (info.count > 1) sort.prepend(shelfPager(info, action));
  }
  shelf.querySelector('.catalog-scroll').setAttribute('aria-label', searching ? '书架搜索结果' : '书籍列表');
  shelf.querySelector('.catalog-results').dataset.total = String(available.length);
  shelf.querySelector('.catalog-results').replaceChildren(
    available.length ? node('div', { class: 'book-grid', 'data-spread': info.items.length <= 6 },
      info.items.map(book => bookCard(book, action, query, info.items.length <= 6))) :
      searching || filtered ? node('section', { class: 'empty-shelf shelf-search-empty' },
        readingIcon('search'), node('h2', {}, '没有找到匹配的书籍'),
        searching && books.length > 0 ? button('在书中搜索这段文字', action.librarySearch, { tone: 'primary' }) : null,
        button('返回全部书籍', action.showAll || action.clearSearch)) : welcomePanel(action));

  const status = shelf.querySelector('#shelf-search-status');
  const caption = searching ? `找到 ${available.length} 本书` : previousSearch ? `已显示全部 ${books.length} 本书` : '';
  if (caption !== status.textContent) status.textContent = caption;
  const clear = shelf.querySelector('#shelf-clear-search');
  if (clear) clear.hidden = !shelf.querySelector('#library-search').value;
}

function shelfSearchBox(searchTerm, action) {
  const field = node('input', { type: 'search', class: 'shelf-search', id: 'library-search', 'aria-label': '搜索书架',
    title: '用空格组合关键词。↓ 进入结果，回车打开唯一匹配的书。', placeholder: '搜索书名、文件名或书单' });
  field.value = searchTerm;
  // The native caption buttons reduce the real input width independently of the window.
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(([{ contentRect }]) => {
      const hint = contentRect.width >= 155 ? '搜索书名、文件名或书单' : contentRect.width >= 118 ? '搜索书名或文件名' : contentRect.width >= 62 ? '搜索书名' : '搜索';
      if (field.placeholder !== hint) field.placeholder = hint;
    }).observe(field);
  }
  const clear = readingButton('清空搜索', action.clearSearch, { glyph: 'x', iconOnly: true, id: 'shelf-clear-search' });
  clear.classList.add('shelf-clear-search');
  clear.hidden = !searchTerm;
  function applyInput() {
    clear.hidden = !field.value;
    action.search(field.value);
  }
  field.addEventListener('compositionstart', () => { field.dataset.composing = ''; });
  field.addEventListener('compositionend', () => {
    delete field.dataset.composing;
    applyInput();
  });
  field.addEventListener('input', event => {
    if (event.isComposing || field.hasAttribute('data-composing')) return;
    applyInput();
  });
  field.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'Enter') return action.searchKey?.(event);
    if (event.key !== 'Escape' || !field.value || event.isComposing || event.keyCode === 229 || field.hasAttribute('data-composing')) return;
    event.preventDefault();
    action.clearSearch();
  });
  return node('div', { class: 'shelf-search-box' }, readingIcon('search'), field, clear);
}

export function shelfView(books, searchTerm, message, action, playingBook) {
  const sortMode = action.preferences?.librarySort === 'title' ? 'title' : 'recent';
  const settings = button('设置', action.settings, { glyph: 'settings-2', iconOnly: true });
  settings.title = '设置';
  settings.id = 'shelf-settings';
  const search = books.length ? shelfSearchBox(searchTerm, action) : null;
  function tool(id, label, glyph, shortcut, run) {
    const item = readingButton(label, run, { id, glyph, iconOnly: id === 'shelf-folder-button' });
    item.title = label + '  ' + shortcut;
    item.setAttribute('aria-keyshortcuts', shortcut.replace('Ctrl', 'Control'));
    return item;
  }
  const heading = node('header', { class: 'shelf-heading' }, node('h1', { id: 'shelf-page-title' },
    node('img', { class: 'brand-symbol', alt: '', src: './brand/astra-32.png' }),
    node('span', { class: 'library-wordmark' }, 'ASTRA'), '我的书架'),
    node('div', { class: 'shelf-actions' }, search, ...(books.length ? [
      tool('shelf-fulltext', '跨书搜索', 'books', 'Ctrl+Shift+F', action.librarySearch),
      tool('shelf-notes', '笔记本', 'notes', 'Ctrl+Shift+N', action.notes),
      tool('shelf-folder-button', '导入文件夹', 'folder', 'Ctrl+Shift+O', action.folder),
    ] : []), settings), windowControls(action));
  const sorting = select('书架排序', [['recent', '最近阅读'], ['title', '书名排序']], sortMode, action.sort);
  sorting.id = 'library-sort';
  const group = select('按书单或状态筛选', shelfChoices(books), action.filter?.group || 'all', value => action.filterBy({ group: value }));
  group.id = 'shelf-group';
  const formats = [...new Set(books.map(b => b.format).filter(Boolean))].sort();
  const format = select('按格式筛选', [['all','所有格式'], ...formats.map(k => [k, k.toUpperCase()])],
    action.filter?.format || 'all', value => action.filterBy({ format: value }));
  format.id = 'shelf-format';
  const reset = readingButton('清除筛选', () => {
    action.filterBy({ group:'all', format:'all' });
    group.focus({ preventScroll:true });
  }, { id:'shelf-reset-filter', glyph:'x' });
  reset.title = '清除书单、状态与格式筛选，保留关键词';
  const subheading = node('div', { class: 'shelf-subheading', hidden: !books.length },
    node('div', {}, node('strong', { id: 'shelf-results-title' }), node('span', { id: 'shelf-results-count' }),
      node('span', { id: 'shelf-listening-time' }, listeningCaption(action.preferences?.listeningMs)), reset),
    books.length ? node('div', { class: 'shelf-sort' }, group, formats.length > 1 ? format : null, sorting) : null);
  const importReport = node('section', {
    id: 'shelf-import-report', class: 'shelf-import-report', 'aria-label': '导入结果', hidden: true,
  });
  updateShelfImportReport(importReport, action.importReport, action.importReportActions);
  const shelfList = node('div', { class: 'catalog-content' }, importReport,
    message && node('div', { class: 'shelf-notice', role: 'status' }, node('span', {}, message.text),
      message.revert && button('撤销移除', message.revert, { glyph: 'chevron-left' })),
    node('div', { class: 'catalog-results' }));
  const catalog = node('section', { class: 'catalog', 'aria-labelledby': 'shelf-page-title' },
    node('div', { class: 'catalog-header' }, subheading),
    node('div', { class: 'catalog-scroll-frame' },
      node('div', { class: 'catalog-scroll', role: 'region', 'aria-label': '书籍列表', tabindex: 0 }, shelfList)));
  const shelf = node('div', {
    class: playingBook ? 'shelf-root has-player' : 'shelf-root',
    onclick: action.bookProgress && (event => {
      const progress = event.target.closest('.book-progress-link');
      if (progress && !progress.disabled) action.bookProgress(progress.closest('.book-card').dataset.bookId, progress);
    }),
  }, heading,
    node('div', { class: 'shelf-main' }, catalog),
    node('span', { id: 'shelf-search-status', class: 'shelf-search-announcement', role: 'status' }),
    node('footer', { class: 'statusbar', id: 'shelf-status', role: 'status' }, action.systemStatus),
    playingBook ? playerView(playingBook, action.preferences, action.player, false) : null);
  updateShelfResults(shelf, books, searchTerm, action);
  return shelf;
}

export function readerView(book, state, action) {
  const title = bookDisplayTitle(book);
  const scope = node('div', { class: 'reader-root', 'data-theme': state.theme, 'data-view': state.view });
  const viewSelect = select('阅读视图', book.kind === 'text' ? [['text','文字']]
    : [['text','文字'], ['layout','原版式文字'], ['original',book.kind === 'pdf' ? 'PDF 原页' : '原页'], ['compare','原页对照']], state.view, action.view);
  viewSelect.hidden = book.kind === 'text';
  viewSelect.title = '切换阅读视图';
  const exitCompare = readingButton('退出对照', () => action.view('layout'), { glyph: 'x', id: 'exit-compare', iconOnly: true });
  exitCompare.title = '退出原页对照';
  const collapse = readingButton('收起', action.shelf, { glyph: 'chevron-down', id: 'reader-collapse' });
  collapse.title = '收起到书架';
  const top = node('header', { class: 'reader-heading' },
    node('div', { class: 'reader-brand' }, collapse, node('h1', { title: printableTitle(book.title) || title }, bookHeading(book, title))),
    node('nav', { class: 'reader-tools', 'aria-label': '阅读工具' },
      node('div', { class: 'reader-mode-controls', role: 'group', 'aria-label': '阅读视图选项', hidden: viewSelect.hidden },
        viewSelect, exitCompare),
      node('div', { class: 'reader-tool-actions' },
        readingButton('目录', action.outline, { glyph: 'library-big', id: 'reader-navigation-toggle' }),
        readingButton('查找', action.search, { glyph: 'search', id: 'reader-find-toggle' }),
        readingButton('笔记', action.notes, { glyph: 'notes', id: 'reader-notes-toggle' }),
        button('Aa', action.appearance, { id: 'reader-appearance-toggle' }),
        readingButton('工具', action.tools, { glyph: 'ellipsis', id: 'reader-tools-toggle' }))));
  declarePanel(top.querySelector('#reader-tools-toggle'));
  top.querySelector('#reader-appearance-toggle').setAttribute('aria-label', '阅读外观');
  for (const control of top.querySelectorAll('#reader-navigation-toggle, #reader-find-toggle, #reader-notes-toggle, #reader-appearance-toggle, #reader-tools-toggle')) {
    control.title = control.getAttribute('aria-label');
  }
  const body = node('section', { class: 'reading-stage', id: 'reading-stage', tabindex: 0,
    'aria-label': '阅读区域', 'aria-keyshortcuts': 'Shift+F10 ContextMenu' });
  const find = node('div', { id: 'reader-find', hidden: true });
  const translationStatus = node('section', { id: 'reader-translation-status', class: 'reader-translation-status', hidden: true },
    node('p', { role: 'status', 'aria-label': '本地翻译状态与失败原因' }),
    node('div', { class: 'reader-translation-actions' },
      node('button', { class: 'button outline', type: 'button', id: 'reader-translation-view',
        'aria-label': '查看本页译文，不改变原页排版', onclick: action.viewTranslation, hidden: true }, '查看译文'),
      node('button', { class: 'button outline', type: 'button', id: 'reader-translation-retry',
        'aria-label': '重试未完成的本地翻译', onclick: action.retryTranslation, hidden: true }, '重试'),
      node('button', { class: 'button outline', type: 'button', id: 'reader-translation-reason',
        'aria-label': '查看完整翻译失败原因', onclick: action.translationFailure, hidden: true }, '原因'),
      node('button', { class: 'button outline', type: 'button', 'aria-label': '打开本地翻译设置',
        onclick: action.translationSettings }, '翻译设置')));
  const wholeJob = wholeTranslationProgress(book, action.wholeTranslationAhead?.(book.id));
  const wholeStatus = node('section', { id: 'reader-whole-translation', class: 'reader-whole-translation' },
    node('div', { class: 'reader-whole-translation-summary' },
      node('p', { id: 'reader-whole-translation-label', role: 'status' }),
      node('p', { class: 'reader-whole-translation-detail', hidden: true })),
    node('div', { class: 'reader-whole-translation-metric' },
      node('progress', { id: 'reader-whole-translation-progress' }),
      node('span', { class: 'reader-whole-translation-count' }, node('strong'), node('span'))),
    node('div', { class: 'reader-whole-translation-actions' },
      node('button', { class: 'button outline', type: 'button', id: 'reader-whole-translation-reason',
        'aria-label': '查看整本翻译完整失败原因', onclick: action.wholeTranslationFailure }, '查看原因'),
      node('button', { class: 'button outline', type: 'button', id: 'reader-whole-translation-toggle',
        onclick: action.toggleWholeTranslation }),
      node('button', { class: 'button plain', type: 'button', id: 'reader-whole-translation-cancel',
        'aria-label': '取消整本翻译', onclick: action.cancelWholeTranslation }, '取消')));
  const pageValue = node('input', {
    class: 'page-value', type: 'number', min: 1, max: book.pageCount, value: state.page,
    id: 'page-value', title: '输入页码（Ctrl+G），按 Enter 跳转', 'aria-keyshortcuts': 'Control+G Meta+G', 'aria-description': '输入页码后按回车键跳转',
    onblur: event => { event.target.value = event.target.defaultValue; },
    onkeydown: event => {
      if (event.isComposing || event.keyCode === 229 || !['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      const page = event.currentTarget.valueAsNumber;
      event.currentTarget.value = event.currentTarget.defaultValue;
      document.getElementById('reading-stage')?.focus({ preventScroll: true });
      if (event.key === 'Enter' && Number.isFinite(page)) action.page(page);
    },
  });
  const copySpatial = readingButton('复制同版文本', action.copySpatial, { glyph: 'copy', id: 'copy-spatial-page', iconOnly: true });
  copySpatial.title = '复制同版文本';
  copySpatial.hidden = book.kind !== 'pdf' || !['layout', 'compare'].includes(state.view);
  const returnPlayback = readingButton('回到当前播放', action.returnToPlayback, {
    glyph: 'locate-fixed', tone: 'return-playback', id: 'return-playback',
  });
  returnPlayback.title = '回到当前播放';
  const zoom = book.kind === 'pdf' && select('PDF 原页缩放',
    [[0, '适合宽度'], ...[.5, .75, 1, 1.25, 1.5, 2, 3].map(value => [value, value * 100 + '%'])],
    state.zoom, value => action.zoom(Number(value)));
  if (zoom) zoom.title = 'PDF 原页缩放';
  const pageBar = node('nav', { class: 'page-navigation', 'aria-label': '翻页与阅读位置' },
    node('div', { class: 'page-controls', role: 'group', 'aria-label': '浏览页码与跳转' },
      readingButton('返回跳转前的阅读位置', action.previousLocation, { glyph: 'undo-2', iconOnly: true, id: 'reading-history', disabled: !state.history.length }),
      node('span', { class: 'reader-location-divider', 'aria-hidden': 'true' }),
      readingButton('上一页', () => action.pageBy(-1), { glyph: 'chevron-left', iconOnly: true, id: 'previous-page' }),
      node('span', { class: 'reader-page-meter', style: `--page-meter-width: ${pageMeterWidth(book.pageCount)}px` },
        node('label', { class: 'reader-page-label', for: 'page-value' }, '跳页'),
        spinField(pageValue, action.page), node('span', { class: 'page-count' }, '/ ' + book.pageCount + ' 页')),
      readingButton('下一页', () => action.pageBy(1), { glyph: 'chevron-right', iconOnly: true, id: 'next-page' })),
    node('span', { id: 'reader-page-pending', role: 'status', hidden: true }),
    node('span', { id: 'bookmark-feedback', role: 'status', 'aria-atomic': 'true' }),
    node('div', { class: 'page-end-tools', role: 'group', 'aria-label': '播放位置与页面工具' },
      returnPlayback, zoom, copySpatial,
      readingButton('添加书签', action.bookmark, { glyph: 'bookmark', iconOnly: true, id: 'add-bookmark' })));
  viewSelect.id = 'reader-view';
  scope.append(
    node('div', { class: 'reader-window-bar', hidden: !action.window && !navigator.windowControlsOverlay?.visible },
      node('span', {}, node('img', { src: './brand/astra-32.png', alt: '' }), 'ASTRA / 星读'),
      windowControls({ window: action.window, maximized: state.windowMaximized })),
    node('div', { class: 'reader-workspace' },
      node('aside', { id: 'reader-navigation', hidden: true }),
      node('div', { class: 'reader-main' }, top, find,
        node('div', { class: 'reader-translation-tray' }, translationStatus, wholeStatus), body, pageBar),
      node('aside', { id: 'reader-appearance', hidden: true })),
    node('div', { class: 'statusbar reader-message', id: 'reader-message', role: 'status' }),
    playerView(book, state, action, true));
  updateReaderWholeTranslationStatus(wholeStatus, wholeJob);
  return scope;
}

export function paintPlaybackProgress(range, value) {
  const ticks = range.parentElement.querySelectorAll('.play-progress-ticks i');
  const maximum = Number(range.max);
  const ratio = maximum > 0 ? Math.max(0, Math.min(1, value / maximum)) : 0;
  range.closest('.reader-footer')?.style.setProperty('--playback-ratio', String(ratio));
  const filled = Math.ceil(ratio * ticks.length);
  for (const [index, tick] of ticks.entries()) tick.classList.toggle('active', index < filled);
}

function playerView(book, settings, action = {}, inReader) {
  const title = bookDisplayTitle(book);
  const rate = settings?.rate ?? 1;
  const playerButton = readingButton;
  const rateControl = select('朗读倍速', [...new Set([.5,.75,1,1.15,1.25,1.5,1.75,2,2.25,2.5,2.75,3,rate])]
    .sort((a, b) => a - b)
    .map(value => [value, (Number.isInteger(value) ? value.toFixed(1) : value) + '×']), String(rate), action.rate);
  rateControl.id = 'playback-rate';
  // Escape ends the gesture, even if the native thumb keeps sending events
  // until the physical pointer is released.
  let cancelledAt;
  function endCapture() {
    cancelledAt = undefined;
    action.cancelProgress();
  }
  const range = node('input', { id: 'play-progress', type: 'range', min: 0, max: 10000, value: 0,
    class: 'play-progress', 'aria-label': '整本阅读位置', 'data-pages': book.pageCount,
    onpointerdown: event => {
      if (event.isPrimary && event.button === 0) cancelledAt = undefined;
    },
    oninput: event => {
      if (cancelledAt !== undefined) {
        event.currentTarget.value = cancelledAt;
        return;
      }
      const value = Number(event.currentTarget.value);
      paintPlaybackProgress(event.currentTarget, value);
      action.previewProgress(value);
    },
    onchange: event => {
      if (cancelledAt === undefined) void action.seekBook(event.currentTarget.valueAsNumber);
      else event.currentTarget.value = cancelledAt;
    },
    onpointercancel: endCapture,
    // A drag back to its initial value releases capture without a change event.
    // cancelProgress ignores a seek that has already been committed.
    onlostpointercapture: endCapture,
    onkeydown: event => {
      const input = event.currentTarget;
      const held = input.parentElement.hasAttribute('data-astra-seek-grabbed');
      if (event.key === 'Escape') {
        if (held || input.parentElement.hasAttribute('data-seek-preview')) {
          event.preventDefault();
          action.cancelProgress();
          if (held) cancelledAt = input.value;
        }
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
      // A native step is a sub-page tick. Seeking commits whole pages.
      const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 1, PageDown: -1 }[event.key];
      if (!direction) return;
      event.preventDefault();
      if (held || !book.pageCount) return;
      const scale = createProgressScale(book.pageCount);
      const step = event.key.startsWith('Page') ? Math.max(1, Math.round(book.pageCount / 10)) : 1;
      const page = scale.pageAt(input.valueAsNumber) + direction * step;
      void action.seekBook(scale.valueAt({ page }));
    } });
  const play = playerButton('播放', action.toggle, { glyph: 'play', iconOnly: true, tone: 'primary play-button', id: 'play-button' });
  const label = inReader ? '收起阅读' : '展开阅读';
  const coverToggle = node('button', { type: 'button', class: 'player-cover-button', 'data-player-book-id': book.id,
    'aria-hidden': 'true', tabindex: -1, onpointerdown: event => event.preventDefault(), onclick: action.surface });
  replaceCover(coverToggle, book, playerCover);
  const titleToggle = node('button', { class: 'player-book-title', id: 'reader-surface',
    'aria-label': `${label}：${title}`, title: printableTitle(book.title) || title, onclick: action.surface },
    node('span', {}, node('b', {}, bookHeading(book, title, true)), node('p', { id: 'audio-position', 'data-short-count': book.pageCount < 10, 'data-long-count': book.pageCount >= 1000 }, book.progressLabel || `第 ${book.playbackPage || 1} / ${book.pageCount} 页`)),
    readingIcon(inReader ? 'chevron-down' : 'chevron-up'));
  const reason = node('button', { id: 'playback-failure-button', class: 'player-failure-button', type: 'button', hidden: true,
    'aria-label': '朗读中断，查看原因', title: '查看朗读中断原因', 'aria-haspopup': 'dialog', onclick: action.playbackFailure },
    readingIcon('circle-alert'), node('span', {}, '朗读中断'), readingIcon('chevron-right'));
  const bottom = node('footer', { class: 'reader-footer' },
    node('span', { id: 'playback-failure-status', class: 'player-status-announcement', role: 'status' }),
    node('div', { class: 'playback-progress' },
      node('astra-seek-lens', { class: 'astra-seek-lens', 'aria-hidden': 'true' }),
      node('span', { class: 'seek-preview', 'aria-hidden': 'true',
        style: `--hint-width: ${142 + 14 * (String(book.pageCount || 1).length - 1)}px` },
        node('b'), node('span')),
      node('span', { class: 'play-progress-ticks', 'aria-hidden': 'true' },
        Array.from({ length: 10 }, () => node('i'))), range),
    node('div', { class: 'transport' },
      node('div', { class: 'now-reading' }, coverToggle, node('div', { class: 'player-book-info' }, titleToggle, reason)),
      node('div', { class: 'transport-main' },
        playerButton('上一句', () => action.sentence(-1), { glyph: 'skip-back', iconOnly: true, id: 'previous-sentence' }), play,
        playerButton('下一句', () => action.sentence(1), { glyph: 'skip-forward', iconOnly: true, id: 'next-sentence' })),
      node('div', { class: 'transport-settings' },
        playerButton('选择朗读声音', action.voice, { glyph: 'headphones', id: 'voice-choice' }),
        rateControl,
        playerButton('播放设置', action.playback, { glyph: 'settings-2', tone: 'outline', id: 'player-settings-toggle' }))));
  bottom.querySelector('#player-settings-toggle').title = '播放设置';
  declarePanel(bottom.querySelector('#player-settings-toggle'));
  return bottom;
}

function declarePanel(control) {
  control.setAttribute('aria-haspopup', 'dialog');
  control.setAttribute('aria-expanded', 'false');
}

export function setButtonGlyph(element, name) {
  if (element.dataset.glyph === name) return;
  element.dataset.glyph = name;
  const visual = element.querySelector('.icon');
  if (visual?.classList.contains('reading-icon')) {
    const next = readingIcon(name);
    if (next) visual.replaceWith(next);
  } else if (visual) {
    visual.src = './vendor/icons/' + name + '.svg';
  }
}
