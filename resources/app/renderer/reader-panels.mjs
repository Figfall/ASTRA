import { button, node, panelSlider, readingButton, select, spinField } from './views.mjs';
import { printableTitle } from './book-title.mjs';
import { readingIcon } from './reading-icons.mjs';
import { searchMatchRange, searchResultSnippet } from './search-excerpt.mjs';
import { visitSentences } from './playback.mjs';
import { bookmarkIndexAt } from './reader-position.mjs';
import { eInkPaper, paperTransparency, translucentPaper } from './reader-paper.mjs';

function normalized(text, singleSpaces = false) {
  const value = String(text).normalize('NFKC');
  return (singleSpaces && value === text ? value : value.replace(/\s+/g, ' ')).toLocaleLowerCase();
}
const outlineTextCache = new WeakMap();

export function normalizedOutlineTitle(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (!outlineTextCache.has(entry)) outlineTextCache.set(entry, normalized(printableTitle(entry.title)));
  return outlineTextCache.get(entry);
}
const themes = [
  ['light', '纸白'], [eInkPaper, '墨水屏'], ['warm', '暖纸'], ['ink', '护眼'],
  ['parchment', '羊皮'], [translucentPaper, '半透暖纸'], ['night', '夜读', '夜读 · 深色背景'],
];
// Use the same list when restoring older preferences and drawing the chooser.
export function supportedPaper(theme) {
  return themes.some(([id]) => id === theme) ? theme : 'light';
}

export const mixedOptions = [['auto', '自动识别'], ['en', '英语'], ['fr', '法语'], ['de', '德语'], ['pt', '葡萄牙语']];

function label(text, control) {
  return node('label', { class: 'label-field' }, text, control);
}

function checkbox(text, value, change) {
  return node('label', { class: 'label-field' },
    node('input', { type: 'checkbox', checked: value, onchange: event => change(event.target.checked) }), text);
}

export function flattenOutline(entries, depth = 0) {
  const result = [];
  const visited = new WeakSet();
  const pending = (Array.isArray(entries) ? entries : []).toReversed().map(entry => ({ entry, depth }));
  while (pending.length) {
    const { entry, depth: inherited } = pending.pop();
    if (!entry || typeof entry !== 'object' || visited.has(entry)) continue;
    visited.add(entry);
    result.push({ entry, depth: Number.isInteger(entry.level) ? Math.max(0, entry.level - 1) : inherited });
    const children = Array.isArray(entry.children) ? entry.children : [];
    for (let index = children.length - 1; index >= 0; index--) pending.push({ entry: children[index], depth: inherited + 1 });
  }
  return result;
}

export function outlineChapterAtPage(rows, page, preferred, offset) {
  const hasPosition = Number.isSafeInteger(offset);
  let current;
  let selected;
  for (const { entry } of rows) {
    if (!(entry.page > 0 && entry.page <= page)) continue;
    const position = entry.location?.offset ?? -1;
    if (hasPosition && entry.page === page && position > offset) continue;
    if (entry === preferred && (!hasPosition || !entry.location)) selected = entry;
    if (!current || entry.page > current.page || (hasPosition && entry.page === current.page &&
        position > (current.location?.offset ?? -1))) current = entry;
  }
  return selected && selected.page === current?.page ? selected : current;
}

const searchLimit = 200;

export function replaceChangedSearchHits(hits, changedPages, readPage, { limit, cachedPages }) {
  const changed = new Set(changedPages);
  const updated = hits.filter(hit => !changed.has(hit.page));
  for (const page of changed) updated.push(...readPage(page, limit));
  updated.sort((left, right) => left.page - right.page);
  const boundary = hits.length === limit ? hits.at(-1).page : Infinity;
  if (boundary === Infinity || !Array.from(changed).some(page => page <= boundary)) return updated.slice(0, limit);

  const complete = updated.filter(hit => hit.page < boundary).slice(0, limit);
  for (const page of cachedPages()) {
    if (complete.length === limit) break;
    if (page >= boundary) complete.push(...readPage(page, limit - complete.length));
  }
  return complete;
}

export function uncachedPages(pageCount, prepared) {
  return Math.max(0, pageCount - prepared.size);
}

export function createSearchBodyCache() {
  const pages = new Map();
  let characters = 0;
  return (page, text) => {
    if (typeof text !== 'string') return normalized(text);
    const prior = pages.get(page);
    if (prior?.text === text) return prior.body;
    if (prior) {
      characters -= prior.text.length + prior.body.length;
      pages.delete(page);
    }
    const body = normalized(text);
    const size = text.length + body.length;
    // Keep earlier pages when the budget is full so repeated linear scans still hit the cache.
    if (pages.size < 12_000 && characters + size <= 16_000_000) {
      pages.set(page, { text, body });
      characters += size;
    }
    return body;
  };
}

export function findLocations(layout, query, limit, searchBody) {
  if (!query || limit <= 0) return [];
  const hits = [];
  const add = (text, value, sentence, excluded) => {
    for (let from = 0; from < value.length && hits.length < limit;) {
      const match = value.indexOf(query, from);
      if (match === -1) break;
      hits.push({ sentence, text, excluded, offset: match });
      from = match + query.length;
    }
  };
  const body = searchBody ?? normalized(layout.text);
  if (body.includes(query)) {
    let index = 0;
    visitSentences(layout.text, ({ text }) => {
      add(text, normalized(text, true), index++);
      return hits.length === limit;
    });
    if (!hits.length) add(layout.text, normalized(layout.text), 0);
  }
  for (const block of layout.excluded || []) {
    if (hits.length === limit) break;
    add(block.text, normalized(block.text), 0, block);
  }
  return hits;
}

// Keep the source title intact, including its spaces. Match offsets are in the
// folded title and can span a number, a separator and the first line of verse.
function outlineHeading(entry, query) {
  const text = printableTitle(entry.title);
  const range = query && searchMatchRange(text, query, normalizedOutlineTitle(entry).indexOf(query));
  function part(start, end) {
    if (!range || range[0] >= end || range[1] <= start) return [text.slice(start, end)];
    const from = Math.max(start, range[0]);
    const to = Math.min(end, range[1]);
    return [text.slice(start, from), node('mark', {}, text.slice(from, to)), text.slice(to, end)];
  }

  const title = node('span', { class: 'chapter-name' });
  const heading = text.match(/^(第[一二三四五六七八九十百千零〇两0-9]{1,10}[回章节卷部篇])(\s*)(\S.*)$/u);
  if (!heading || /^[，。！？、：:·—-]/u.test(heading[3])) {
    title.append(...part(0, text.length));
    return title;
  }
  const [, ordinal, gap, body] = heading;
  const first = ordinal.length + gap.length;
  const pair = ordinal.endsWith('回') && body.match(/^(\S{5,10}\s+)\S{5,10}$/u);
  title.classList.add('chapter-numbered');
  title.append(node('span', { class: 'chapter-number' }, node('span', {}, part(0, first))));
  if (pair) {
    const split = first + pair[1].length;
    title.classList.add('chapter-couplet');
    title.append(node('span', {}, part(first, split)), node('span', {}, part(split, text.length)));
  } else {
    title.append(node('span', {}, part(first, text.length)));
  }
  return title;
}

function listViewport(list) {
  const top = list.getBoundingClientRect().top + list.clientTop;
  return { top, bottom: top + list.clientHeight };
}

function listItemInView(list, control) {
  const viewport = listViewport(list);
  const row = control.getBoundingClientRect();
  return row.bottom > viewport.top && row.top < viewport.bottom;
}

function revealListItem(list, control) {
  if (!control || !list.clientHeight) return;
  const viewport = listViewport(list);
  const row = control.getBoundingClientRect();
  const chapter = control.parentElement?.hasAttribute('data-chapter-depth');
  const inset = list.id === 'reader-find-results' ? 6 : chapter ? 5 : 0;
  // A stacked result group keeps its page number pinned above the excerpt.
  const heading = list.id === 'reader-find-results' && control.parentElement?.previousElementSibling;
  const pinned = heading && getComputedStyle(list).position === 'fixed' ? heading.offsetHeight : 0;
  const top = viewport.top + inset + pinned;
  if (row.top < top || row.height + pinned + 2 * inset > list.clientHeight) {
    list.scrollTop -= top - row.top;
  } else if (row.bottom > viewport.bottom - inset) {
    const limit = row.bottom - list.clientHeight + inset;
    let start = limit;
    if (chapter) {
      // Move by complete titles, including wrapped ones. Only measure the
      // preceding screenful on an automatic reveal. Wheel scrolling is free.
      start = row.top;
      for (let item = control.parentElement.previousElementSibling; item; item = item.previousElementSibling) {
        const y = item.getBoundingClientRect().top;
        if (y < limit) break;
        start = y;
      }
    }
    list.scrollTop += start - viewport.top;
  }
}

function focusListItem(list, control) {
  control?.focus({ preventScroll: true });
  revealListItem(list, control);
}

function browseListKeys(event, selector) {
  const list = event.currentTarget;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const key = event.key;
  if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(key)) return;
  const controls = Array.from(list.querySelectorAll(selector));
  const index = controls.indexOf(event.target);
  if (index < 0) return;
  // A page of short chapter labels and a page of couplets have different lengths.
  let page = 1;
  if (key === 'PageDown' || key === 'PageUp') {
    const step = key === 'PageDown' ? 1 : -1;
    const origin = event.target.getBoundingClientRect();
    const height = list.clientHeight;
    while (controls[index + step * (page + 1)]) {
      const edge = controls[index + step * (page + 1)].getBoundingClientRect();
      if ((step > 0 ? edge.bottom - origin.top : origin.bottom - edge.top) > height) break;
      page++;
    }
  }
  const offsets = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page };
  const next = key === 'Home' ? 0 : key === 'End' ? controls.length - 1
    : Math.min(controls.length - 1, Math.max(0, index + offsets[key]));
  event.preventDefault();
  focusListItem(list, controls[next]);
}

export function installReaderPanels(root, api) {
  const nav = root.querySelector('#reader-navigation');
  const appearance = root.querySelector('#reader-appearance');
  const find = root.querySelector('#reader-find');
  const navTrigger = root.querySelector('#reader-navigation-toggle');
  const appearanceTrigger = root.querySelector('#reader-appearance-toggle');
  const stage = root.querySelector('#reading-stage');
  const findTrigger = root.querySelector('#reader-find-toggle');
  const zoom = root.querySelector('.page-end-tools select');
  // A floating outline is transient. Only a docked outline saves its visibility.
  const dockedNavigation = window.matchMedia('(min-width: 1120px)');
  let navigationInitialized = false;
  let compactNavigationOpen = false;
  let previousView = api.view();
  let appearanceEvents;
  let tab = 'outline';
  const scrollPositions = new Map();
  const motion = window.matchMedia('(prefers-reduced-motion: no-preference) and (forced-colors: none)');
  let tabArrival;
  let displayedOutline;
  let displayedQuery;
  let chapterEntries = [];
  let chapterControls = new Map();
  let displayedBookmarks;
  let preferredChapter;
  let matches = [];
  let resultChoices = [];
  let selected = -1;
  let generation = 0;
  let searchKey = '';
  let bookSearch;
  const normalizedSearchBody = createSearchBodyCache();
  const indexRun = api.indexState;

  navTrigger.setAttribute('aria-controls', nav.id);
  nav.setAttribute('aria-labelledby', 'reader-nav-heading');
  const tabBar = node('div', { class: 'tabs', role: 'tablist', 'aria-label': '本书导航' });
  const navHeader = node('div', { class: 'reader-panel-title reader-nav-header' },
    node('h2', { id: 'reader-nav-heading' }, '本书导航'), tabBar,
    readingButton('收起目录与书签', () => toggleNavigation(), { glyph: 'x', iconOnly: true }));
  const list = node('ul', { class: 'reader-nav-list' });
  const navContent = node('div', { id: 'reader-nav-content', role: 'tabpanel', class: 'reader-nav-content' });
  const query = node('input', { type: 'search', placeholder: '搜索章节', 'aria-label': '搜索本书章节', oninput: drawNavigation });
  query.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const first = list.querySelector('.reader-nav-entry:not(:disabled)');
    if (!first) return;
    event.preventDefault();
    focusListItem(list, first);
  });
  const locate = readingButton('定位当前章节', locateCurrentChapter, { glyph: 'locate-fixed', iconOnly: true });
  const source = node('span', { class: 'reader-nav-source', role: 'status' });
  const indexed = node('span', { class: 'reader-nav-index-status', role: 'status' });
  const progress = node('progress', { max: 100, value: 0, 'aria-label': '整本识别完成比例' });
  const indexButton = button('暂停', () => api.toggleIndex());
  const fastIndex = api.fastIndex && api.book().kind === 'pdf' ? button('快速识别', api.fastIndex) : null;
  const details = node('div', { class: 'reader-nav-footer' },
    node('details', { class: 'reader-nav-details' },
      node('summary', { title: '查看整本识别进度' }, source),
      node('div', { class: 'reader-nav-index-content' }, indexed, progress, node('div', { class: 'row' }, indexButton, fastIndex))),
    readingButton('编辑目录', api.editOutline, { glyph: 'pencil', iconOnly: true }));
  const queryRow = node('div', { class: 'row' }, query, locate);
  // Keep a previously visible chapter above the expanding index controls.
  // Leave a reader who scrolled elsewhere at their own position.
  const indexDetails = details.querySelector('details');
  indexDetails.querySelector('summary').addEventListener('click', () => {
    const current = currentChapter();
    if (indexDetails.open || !current || !listItemInView(list, current)) return;
    requestAnimationFrame(() => {
      if (indexDetails.open && current.isConnected && current === currentChapter()) revealListItem(list, current);
    });
  });
  nav.append(navHeader, navContent);
  list.addEventListener('keydown', event => browseListKeys(event, event.target.matches('.reader-bookmark-remove')
    ? '.reader-bookmark-remove' : 'li > .button:first-child:not(:disabled)'));

  function chooseTab(next, focus) {
    const switching = tab !== next;
    if (switching) {
      if (activeScroll === list) hideScrollHint();
      scrollPositions.set(tab, { top: list.scrollTop, page: api.page(), marker: currentChapter()?.parentElement.dataset.bookmarkId });
    }
    tab = next;
    const labels = [['outline', '目录'], ['bookmarks', '书签']];
    tabBar.replaceChildren(...labels.map(([value, text]) => {
      const control = button(text, () => chooseTab(value, true), { id: `reader-nav-${value}`, tone: tab === value ? 'selected' : 'plain' });
      control.setAttribute('role', 'tab');
      control.setAttribute('aria-controls', navContent.id);
      control.setAttribute('aria-selected', String(tab === value));
      control.tabIndex = tab === value ? 0 : -1;
      control.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        chooseTab(tab === 'outline' ? 'bookmarks' : 'outline', true);
      });
      return control;
    }));
    navContent.setAttribute('aria-labelledby', `reader-nav-${tab}`);
    navContent.replaceChildren(...(tab === 'outline' ? [queryRow, list, details] : [list]));
    drawNavigation();
    if (switching) {
      // The same list node hosts two independent scroll positions. An active
      // location takes precedence when opening a list on a different page.
      const saved = scrollPositions.get(tab);
      if (saved?.page === api.page() && saved.marker === currentChapter()?.parentElement.dataset.bookmarkId) {
        list.scrollTop = saved.top;
      } else {
        list.scrollTop = 0;
        if (tab === 'bookmarks' || !query.value) revealListItem(list, currentChapter());
      }
      tabArrival?.cancel();
      if (motion.matches && root.dataset.theme !== eInkPaper) {
        tabArrival = navContent.animate([{ opacity: .46, translate: '0 3px' }, { opacity: 1, translate: '0 0' }],
          { duration: 165, easing: 'cubic-bezier(.2,.72,.24,1)' });
      }
    }
    if (focus) tabBar.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
  }

  function currentChapter() {
    return list.querySelector('[aria-current="location"]');
  }

  function locateCurrentChapter() {
    if (!currentChapter() && query.value) {
      query.value = '';
      drawNavigation();
    }
    focusListItem(list, currentChapter());
  }

  // Linked panes both emit scroll. Only the pane that received input
  // should expose its thumb, never its follower or a restored position.
  let activeScroll;
  let scrollIdle;
  function hideScrollHint() {
    activeScroll?.removeAttribute('data-scroll-active');
    activeScroll = undefined;
    clearTimeout(scrollIdle);
  }
  function refreshScrollHint() {
    clearTimeout(scrollIdle);
    scrollIdle = setTimeout(hideScrollHint, 720);
  }
  function hintForInput(event) {
    if (event.ctrlKey || event.metaKey) return;
    if (event.type === 'keydown' && (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)
        || event.target.matches('input, textarea, select, [contenteditable]'))) return;
    if (event.type === 'pointerdown' && event.pointerType === 'mouse') return;
    const pane = event.target.closest('.reader-nav-list, #reader-find-results, .appearance-scroll, .has-comparison > .pdf-surface, .has-comparison > .comparison-text-surface, #reading-stage');
    if (!pane) return;
    if (activeScroll !== pane) {
      hideScrollHint();
      if (pane.scrollHeight <= pane.clientHeight + 1 && pane.scrollWidth <= pane.clientWidth + 1) return;
      activeScroll = pane;
      pane.setAttribute('data-scroll-active', '');
    }
    refreshScrollHint();
  }
  for (const type of ['wheel', 'keydown', 'pointerdown']) {
    root.addEventListener(type, hintForInput, { capture: true, passive: true });
  }
  root.addEventListener('scroll', event => {
    if (event.target === activeScroll) refreshScrollHint();
  }, { capture: true, passive: true });

  function emptyNavigation(kind, title) {
    const hint = kind === 'bookmarks'
      ? ['点翻页栏的', readingIcon('bookmark'), '添加书签']
      : kind === 'search' ? ['试试更短的关键词'] : [];
    const art = node('span', { class: 'nav-empty-art', 'aria-hidden': 'true' },
      node('span', { class: 'nav-empty-page' }), readingIcon(kind === 'search' ? 'search' : 'bookmark'));
    return node('li', { class: 'reader-nav-empty', 'data-empty-kind': kind, 'data-empty-label': title },
      art, node('strong', {}, title),
      hint.length > 0 && node('span', { class: 'nav-empty-hint' }, hint));
  }

  function drawBookmarks(bookmarks) {
    if (displayedBookmarks?.length === bookmarks.length && bookmarks.every((bookmark, index) => {
      const previous = displayedBookmarks[index];
      return bookmark.id === previous.id && bookmark.label === previous.label && bookmark.page === previous.page;
    })) return;
    const focused = document.activeElement;
    const row = focused?.closest('[data-bookmark-id]');
    const index = row?.parentElement === list ? Array.from(list.children).indexOf(row) : -1;
    displayedBookmarks = bookmarks;
    list.replaceChildren(...bookmarks.map(bookmark => {
      const pageLabel = `第 ${bookmark.page} 页`;
      const label = bookmark.label || pageLabel;
      const hasExcerpt = label !== pageLabel;
      const open = button(`书签，${pageLabel}${hasExcerpt ? '，' + label : ''}`, () => {
        const saved = api.book()?.bookmarks?.find(item => item.id === bookmark.id);
        if (saved) moveFromNavigation(saved.page, { sentence: saved.segment, sourceAnchor: saved.anchor, fromBookmark: true, bookmarkLine: saved.line, locate: true });
      });
      open.classList.add('reader-nav-entry');
      open.title = label;
      open.replaceChildren(
        node('span', { class: 'chapter-page', 'aria-hidden': 'true' }, readingIcon('bookmark'), pageLabel));
      if (hasExcerpt) open.append(node('span', { class: 'chapter-name' }, label));
      const remove = readingButton('删除书签', () => void api.removeBookmark(bookmark.id), { glyph: 'x', iconOnly: true });
      remove.classList.add('reader-bookmark-remove');
      remove.setAttribute('aria-label', `删除第 ${bookmark.page} 页的书签：${label}`);
      return node('li', { 'data-bookmark-id': bookmark.id }, open, remove);
    }));
    if (!bookmarks.length) list.append(emptyNavigation('bookmarks', '暂无书签'));
    if (index < 0) return;
    const retained = Array.from(list.children).find(item => item.dataset.bookmarkId === row.dataset.bookmarkId);
    if (retained) focusListItem(list, retained.children[focused === row.lastElementChild ? 1 : 0]);
    else if (bookmarks.length) focusListItem(list, list.children[Math.min(index, bookmarks.length - 1)].firstElementChild);
    else tabBar.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
  }

  function drawNavigation() {
    const book = api.book();
    if (!book) return;
    if (tab === 'bookmarks') {
      displayedOutline = undefined;
      drawBookmarks(book.bookmarks || []);
      syncBookmarkPosition();
      return;
    }
    displayedBookmarks = undefined;
    const entries = flattenOutline(api.outline());
    chapterEntries = entries;
    const origin = book.manualOutline?.length ? '已调整目录' : api.hasEmbeddedOutline() ? '内置目录' : '自动目录';
    const queryText = normalized(query.value);
    const rows = queryText ? entries.filter(({ entry }) => normalizedOutlineTitle(entry).includes(queryText)) : entries;
    const count = queryText ? `${rows.length} / ${entries.length}` : entries.length;
    const sourceLabel = `${origin} · ${count} 个章节`;
    if (source.textContent !== sourceLabel) source.textContent = sourceLabel;

    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const emptyLabel = queryText ? '没有匹配的章节' : '暂无章节';
    const queryChanged = displayedQuery !== queryText;
    const changed = queryChanged || displayedOutline?.length !== rows.length
      || (!rows.length && list.firstElementChild?.dataset.emptyLabel !== emptyLabel)
      || rows.some(({ entry, depth }, index) => displayedOutline[index].entry !== entry || displayedOutline[index].depth !== depth);
    if (changed) {
      const focusedRow = focused && displayedOutline?.[Array.from(list.children).indexOf(focused.parentElement)];
      displayedOutline = rows;
      displayedQuery = queryText;
      if (queryChanged) list.scrollTop = 0;
      chapterControls = new Map();
      list.replaceChildren(...rows.map(({ entry, depth }) => {
        const name = printableTitle(entry.title);
        const label = entry.page ? name + '，第 ' + entry.page + ' 页' : name;
        const control = button(label, () => {
          preferredChapter = entry.location ? undefined : entry;
          moveFromNavigation(entry.page, { chapterLocation: entry.location });
        }, { disabled: !entry.page });
        chapterControls.set(entry, control);
        control.classList.add('reader-nav-entry');
        control.title = name;
        control.replaceChildren(outlineHeading(entry, queryText),
          node('span', { class: 'chapter-page', 'aria-hidden': 'true' }, entry.page || ''));
        return node('li', { 'data-chapter-depth': depth, style: `--chapter-indent: ${Math.min(4, depth) * 8}px` }, control);
      }));
      if (!list.childElementCount) list.append(emptyNavigation(queryText ? 'search' : 'outline', emptyLabel));
      if (focusedRow) {
        const index = rows.findIndex(({ entry, depth }) => depth === focusedRow.depth
          && entry.title === focusedRow.entry.title && entry.page === focusedRow.entry.page
          && entry.location?.offset === focusedRow.entry.location?.offset);
        const restored = list.children[index]?.firstElementChild;
        if (restored && !restored.disabled) focusListItem(list, restored);
        else query.focus({ preventScroll: true });
      }
    }
    syncOutlinePosition();
  }

  function syncBookmarkPosition() {
    if (tab !== 'bookmarks' || nav.hidden || !displayedBookmarks?.length) return;
    const position = api.bookmarkTarget?.();
    const index = bookmarkIndexAt(displayedBookmarks, position);
    const current = list.children[index]?.firstElementChild;
    const previous = currentChapter();
    if (current !== previous) {
      previous?.removeAttribute('aria-current');
      current?.setAttribute('aria-current', 'location');
      if (current && !list.contains(document.activeElement) && (!previous || listItemInView(list, previous))) {
        revealListItem(list, current);
      }
      moveChapterIndicator(previous, current);
    }
  }

  // Only travel between nearby, visible rows. A jump across the book,
  // scrolling to a match and reduced-motion reading never sweep the list.
  function moveChapterIndicator(previous, control) {
    if (!control || !previous || root.dataset.theme === eInkPaper ||
        !motion.matches ||
        !listItemInView(list, previous) || !listItemInView(list, control)) return;
    const from = previous.getBoundingClientRect();
    const to = control.getBoundingClientRect();
    const distance = from.top + from.height / 2 - to.top - to.height / 2;
    if (Math.abs(distance) > list.clientHeight * 0.65) return;
    control.animate([
      { transform: 'translateY(' + distance + 'px)', opacity: 0.65 },
      { transform: 'translateY(0)', opacity: 1 },
    ], { pseudoElement: '::before', duration: 210, easing: 'cubic-bezier(.2,.74,.26,1)' });
  }

  function syncOutlinePosition() {
    if (tab === 'bookmarks') return syncBookmarkPosition();
    if (nav.hidden) return;
    const current = outlineChapterAtPage(chapterEntries, api.page(), preferredChapter, api.outlinePosition());
    if (current !== preferredChapter) preferredChapter = undefined;
    locate.disabled = !current;
    const previous = currentChapter();
    const control = chapterControls.get(current);
    if (previous !== control) {
      const followsReading = !query.value && !list.contains(document.activeElement)
        && (!previous || listItemInView(list, previous));
      previous?.removeAttribute('aria-current');
      control?.setAttribute('aria-current', 'location');
      if (followsReading || control === document.activeElement) revealListItem(list, control);
      moveChapterIndicator(previous, control);
    }
  }

  function showIndex() {
    const count = indexRun.completed.size;
    const failed = indexRun.failed.size;
    const labels = { idle: '等待整本识别', paused: '整本识别已暂停', running: '正在整本识别',
      completed: '整本识别完成', error: failed ? `${failed} 页识别失败，可重试` : '整本识别中断，可重试' };
    indexed.textContent = `${labels[indexRun.status]}\n${count} / ${api.book().pageCount} 页`;
    progress.value = 100 * count / api.book().pageCount;
    indexButton.textContent = { idle: '开始识别', paused: '继续识别', running: '暂停', completed: '已完成', error: '重试' }[indexRun.status];
    indexButton.disabled = indexRun.status === 'completed' || Boolean(indexRun.changingMode);
    indexButton.setAttribute('aria-label', indexButton.textContent);
    if (fastIndex) {
      fastIndex.textContent = indexRun.fastMode ? '按设置识别' : '快速识别';
      fastIndex.title = indexRun.fastMode ? '用设置中的识别引擎处理本书。' : '用 Windows OCR 快速识别整本书。识别结果可能与设置中的引擎不同。';
      fastIndex.disabled = Boolean(indexRun.changingMode);
    }
  }
  chooseTab(tab);
  showIndex();

  const size = node('input', { type: 'number', min: 14, max: 32, value: api.prefs().typeSize, 'aria-label': '阅读字号',
    onchange: event => {
      const value = event.target.valueAsNumber;
      const next = Number.isFinite(value) ? Math.min(32, Math.max(14, value)) : api.prefs().typeSize;
      event.target.value = next;
      api.settings({ typeSize: next });
    } });
  const spacing = select('阅读行距', [...new Set([1.5,1.75,2,api.prefs().lineHeight])].sort((a,b) => a-b)
    .map(value => [value, String(value)]), api.prefs().lineHeight, value => api.settings({ lineHeight: Number(value) }));
  size.title = 'Ctrl + 滚轮也可调整文字页字号';
  const sizeField = spinField(size, typeSize => api.settings({ typeSize }), 'px');
  const themeGrid = node('div', { class: 'appearance-themes' });
  const themeChoices = themes.map(([theme, caption, fullCaption = caption]) => {
    const input = node('input', { type: 'radio', name: 'reader-paper-theme', value: theme,
      'aria-label': fullCaption, checked: api.prefs().theme === theme,
      onchange: () => { if (input.checked) api.settings({ theme }); } });
    themeGrid.append(node('label', { class: 'appearance-theme', 'data-paper': theme, title: fullCaption },
      input, node('span', { class: 'appearance-theme-preview', 'aria-hidden': 'true' }, 'Aa'),
      node('span', { class: 'appearance-theme-label', 'aria-hidden': 'true' }, caption)));
    return input;
  });
  const transparency = node('input', { type: 'range', min: 0, max: 100, 'aria-label': '底色透出',
    title: '数值越高，透出的背景颜色越多。',
    oninput: event => api.settings({ paperTransparency: event.target.valueAsNumber }, { persist: false }),
    onchange: event => api.settings({ paperTransparency: event.target.valueAsNumber }) });
  const transparencyValue = node('output', { 'aria-hidden': 'true' });
  const transparencyRow = label('底色透出', panelSlider(transparency));
  transparencyRow.classList.add('paper-transparency');
  transparencyRow.append(transparencyValue);
  appearance.setAttribute('popover', 'auto');
  appearance.setAttribute('role', 'dialog');
  appearance.setAttribute('aria-labelledby', 'reader-appearance-title');
  appearanceTrigger.setAttribute('aria-haspopup', 'dialog');
  appearanceTrigger.setAttribute('aria-controls', appearance.id);
  appearanceTrigger.setAttribute('aria-pressed', 'false');
  // Register the invoker for light dismissal; the reader action positions and focuses the panel.
  appearanceTrigger.setAttribute('popovertarget', appearance.id);
  appearanceTrigger.addEventListener('click', event => event.preventDefault());
  appearance.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !appearance.querySelector('select:open')) {
      event.preventDefault();
      closeAppearance(true);
    }
  });
  appearance.addEventListener('toggle', event => {
    if (event.newState === 'closed' && !appearance.matches(':popover-open')) closeAppearance();
  });
  const typeOptions = node('div', { class: 'appearance-type' }, label('字号', sizeField), label('行距', spacing));
  const fixedHint = node('span');
  const zoomAction = zoom && button('调整缩放', () => {
    closeAppearance();
    zoom.focus({ preventScroll: true });
  });
  const fixedOptions = node('div', { class: 'appearance-fixed' }, fixedHint, zoomAction);
  const follow = checkbox('听书时跟随当前句', api.prefs().follow, value => api.settings({ follow: value }));
  follow.classList.add('appearance-follow');
  appearance.append(
    node('div', { class: 'reader-panel-title' }, node('h2', { id: 'reader-appearance-title' }, '阅读外观'),
      readingButton('关闭阅读外观', toggleAppearance, { glyph: 'x', iconOnly: true })),
    node('div', { class: 'appearance-scroll' },
      node('fieldset', { class: 'appearance-paper' }, node('legend', {}, '纸面主题'), themeGrid, transparencyRow),
      typeOptions, fixedOptions, follow));

  function sync() {
    const view = api.view();
    if (api.fullscreen() || (view === 'compare' && previousView !== view)) closeAppearance();
    previousView = view;
    const wasHidden = nav.hidden;
    const navHadFocus = nav.contains(document.activeElement);
    if (dockedNavigation.matches) compactNavigationOpen = false;
    const navigationOpen = dockedNavigation.matches ? api.prefs().readerNavigation : compactNavigationOpen;
    nav.hidden = api.fullscreen() || !navigationOpen || !find.hidden;
    if (wasHidden && !nav.hidden) {
      syncOutlinePosition();
      if (tab === 'bookmarks' || !query.value) revealListItem(list, currentChapter());
    }
    if (nav.hidden && navHadFocus) navTrigger.focus({ preventScroll: true });
    navTrigger.setAttribute('aria-pressed', String(!nav.hidden));
    if (navigationInitialized && wasHidden !== nav.hidden && dockedNavigation.matches) api.refit();
    navigationInitialized = true;
    syncAppearance();
  }

  function syncAppearance() {
    const view = api.view();
    const prefs = api.prefs();
    const imagePage = view === 'text' && Boolean(stage.querySelector(`.reader-image-page[data-source-page="${api.page()}"]`));
    const reflow = view === 'text' && !imagePage;
    find.toggleAttribute('data-large-print', reflow && prefs.typeSize * (prefs.lineHeight + 1.45) > 70);
    const moveFocus = !reflow && typeOptions.contains(document.activeElement);
    typeOptions.hidden = !reflow;
    fixedOptions.hidden = reflow;
    if (zoomAction) zoomAction.hidden = view === 'text';
    fixedHint.textContent = imagePage ? '本页按原图显示。' : '当前按原版式显示。';
    appearanceTrigger.title = reflow ? '字号、行距与纸面主题' : '纸面主题';
    if (zoom) zoom.title = view === 'layout' ? '缩放原版式文字' : '原页缩放';
    for (const choice of themeChoices) choice.checked = choice.value === prefs.theme;
    if (moveFocus) (themeChoices.find(choice => choice.checked) || themeChoices[0]).focus({ preventScroll: true });
    follow.querySelector('input').checked = prefs.follow;
    size.value = prefs.typeSize;
    spacing.value = String(prefs.lineHeight);
    transparencyRow.hidden = prefs.theme !== translucentPaper;
    transparency.value = paperTransparency(prefs.paperTransparency);
    transparencyValue.value = `${transparency.value}%`;
    transparency.setAttribute('aria-valuetext', transparencyValue.value);
  }
  async function exposeView() {
    if (api.fullscreen()) await api.leaveFullscreen();
  }
  async function toggleNavigation() {
    const show = nav.hidden;
    if (show && !find.hidden) closeFind();
    closeAppearance();
    await exposeView();
    if (!root.isConnected) return;
    if (!dockedNavigation.matches) compactNavigationOpen = show;
    else api.settings({ readerNavigation: show });
    sync();
    (show ? (tab === 'outline' ? query : tabBar.querySelector('[aria-selected="true"]')) : navTrigger).focus({ preventScroll: true });
    if (!dockedNavigation.matches) api.refit();
  }

  function closeCompactNavigation(focus = navTrigger) {
    if (dockedNavigation.matches || nav.hidden) return false;
    compactNavigationOpen = false;
    sync();
    focus.focus({ preventScroll: true });
    return true;
  }

  function moveFromNavigation(page, options) {
    closeCompactNavigation(stage);
    void api.move(page, options);
  }

  function closeAppearance(focus = false) {
    const open = appearance.matches(':popover-open');
    if (open) appearance.hidePopover();
    appearance.hidden = true;
    appearanceEvents?.abort();
    appearanceEvents = undefined;
    appearanceTrigger.setAttribute('aria-pressed', 'false');
    if (open && focus) appearanceTrigger.focus({ preventScroll: true });
    return open;
  }

  function positionAppearance() {
    const margin = 8;
    const anchor = appearanceTrigger.getBoundingClientRect();
    const workspace = root.querySelector('.reader-workspace').getBoundingClientRect();
    const top = Math.max(workspace.top + margin, Math.min(anchor.bottom + margin, innerHeight - 215));
    const width = appearance.offsetWidth;
    appearance.style.left = Math.max(margin, Math.min(anchor.right - width, innerWidth - width - margin)) + 'px';
    appearance.style.top = top + 'px';
    // Keep the player visible. The settings below the theme grid can scroll.
    const footer = root.querySelector('.reader-footer')?.getBoundingClientRect();
    const bottom = Math.min(innerHeight, footer?.height ? footer.top : innerHeight);
    appearance.style.maxHeight = Math.max(0, Math.min(innerHeight - top - margin,
      Math.max(138, bottom - top - margin))) + 'px';
  }

  async function toggleAppearance() {
    if (closeAppearance(true)) return;
    if (api.fullscreen()) await api.leaveFullscreen();
    if (!root.isConnected) return;
    syncAppearance();
    appearance.hidden = false;
    appearance.showPopover({ source: appearanceTrigger });
    positionAppearance();
    appearanceTrigger.setAttribute('aria-pressed', 'true');
    appearanceEvents = new AbortController();
    window.addEventListener('resize', positionAppearance, { signal: appearanceEvents.signal });
    const scroll = appearance.querySelector('.appearance-scroll');
    const active = themeChoices.find(choice => choice.checked) || themeChoices[0];
    scroll.scrollTop = 0;
    active.focus({ preventScroll: true });
    revealListItem(scroll, active.closest('.appearance-theme'));
  }

  const search = node('input', { type: 'search', 'aria-label': '在当前页查找文字', placeholder: '查找文字' });
  const scope = select('查找范围', [['page', '本页'], ['book', '全书']], 'page', value => {
    search.setAttribute('aria-label', value === 'book' ? '在全书查找文字' : '在当前页查找文字');
    resetSearch();
  });
  const status = node('span', { class: 'reader-find-status', role: 'status' });
  const results = node('div', {
    id: 'reader-find-results', class: 'reader-find-results', role: 'group', 'aria-label': '全书查找结果', hidden: true,
  });
  const resultsToggle = button('结果', toggleBookResults, { id: 'reader-find-results-toggle' });
  resultsToggle.setAttribute('aria-controls', results.id);
  resultsToggle.hidden = true;
  const previous = readingButton('查找上一处', () => void advance(-1), { glyph: 'chevron-left', iconOnly: true });
  const next = readingButton('查找下一处', () => void advance(1), { glyph: 'chevron-right', iconOnly: true });
  find.append(node('div', { class: 'reader-find-row' }, scope, node('label', { class: 'reader-find-field' }, readingIcon('search'), search),
    status, resultsToggle, previous, next, readingButton('关闭查找', closeFind, { glyph: 'x', iconOnly: true })), results);
  results.addEventListener('keydown', event => browseListKeys(event, 'button'));
  previous.disabled = next.disabled = true;
  search.addEventListener('input', resetSearch);
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown' && bookSearch && matches.length) {
      event.preventDefault();
      openBookResults();
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void advance(event.shiftKey ? -1 : 1);
  });

  function resetSearch() {
    previous.disabled = next.disabled = !search.value.trim();
    generation++;
    matches = [];
    selected = -1;
    searchKey = '';
    bookSearch = undefined;
    status.textContent = '';
    resultChoices = [];
    results.replaceChildren();
    syncBookResults();
    api.highlight(null);
  }
  function openFind() {
    if (!dockedNavigation.matches) compactNavigationOpen = false;
    find.hidden = false;
    findTrigger.setAttribute('aria-pressed', 'true');
    sync();
    search.focus();
    search.select();
  }
  function closeFind() {
    if (find.hidden) return false;
    find.hidden = true;
    search.value = '';
    resetSearch();
    findTrigger.setAttribute('aria-pressed', 'false');
    sync();
    root.querySelector('#reading-stage').focus({ preventScroll: true });
    return true;
  }
  function syncSearchResultsHeight() {
    if (results.hidden) return;
    if (getComputedStyle(results).position === 'fixed') {
      // Wide reflow pages reserve a column beside the text for results.
      results.removeAttribute('data-over-navigation');
      return;
    }
    const findBox = find.getBoundingClientRect();
    const stageBox = stage.getBoundingClientRect();
    const playerTop = root.querySelector('.reader-footer')?.getBoundingClientRect().top ?? Infinity;
    const listTop = results.getBoundingClientRect().top;
    const first = results.querySelector('button');
    const firstRowHeight = first ? Math.ceil(first.getBoundingClientRect().bottom - listTop + results.scrollTop) + 6 : 48;
    const belowFind = findBox.bottom + 4;
    const stageTop = Math.max(belowFind, stageBox.top + 4);
    const stageBottom = Math.min(stageBox.bottom, playerTop) - 6;
    const fitsStage = stageBottom - stageTop >= firstRowHeight;
    // A very short window can fit one full result only by borrowing the page controls' space.
    // Keep their layout intact and remove them from focus order while they are covered.
    const top = fitsStage ? stageTop : belowFind;
    const bottom = fitsStage ? stageBottom : Math.min(Math.max(stageBottom, top + firstRowHeight), playerTop - 8);
    results.toggleAttribute('data-over-navigation', bottom > stageBox.bottom);
    results.style.setProperty('--reader-find-results-top', (top - findBox.top) + 'px');
    results.style.setProperty('--reader-find-visible-height', Math.max(0, bottom - top) + 'px');
  }

  function syncBookResults(count = matches.length) {
    const available = Boolean(bookSearch && count);
    const toggleFocused = document.activeElement === resultsToggle;
    results.hidden = !available || !bookSearch.showResults;
    resultsToggle.hidden = !available;
    syncSearchResultsHeight();
    if (!available && toggleFocused) search.focus({ preventScroll: true });
    resultsToggle.setAttribute('aria-expanded', String(!results.hidden));
    resultsToggle.setAttribute('aria-label', results.hidden ? '显示全书查找结果' : '收起全书查找结果');
  }

  function toggleBookResults() {
    if (!bookSearch || !matches.length) return;
    if (results.hidden) openBookResults();
    else {
      bookSearch.showResults = false;
      syncBookResults();
    }
  }

  function openBookResults() {
    bookSearch.showResults = true;
    syncBookResults();
    focusListItem(results, resultChoices[Math.max(0, selected)]);
  }

  function dismissBookResults() {
    if (results.hidden || !find.contains(document.activeElement)) return false;
    const inList = results.contains(document.activeElement);
    bookSearch.showResults = false;
    syncBookResults();
    if (inList) resultsToggle.focus({ preventScroll: true });
    return true;
  }

  async function goTo(index) {
    const hit = matches[index];
    if (!hit) return;
    selected = index;
    if (bookSearch) showBookSearchStatus();
    else status.textContent = `${index + 1} / ${matches.length}`;
    for (const [position, item] of resultChoices.entries()) item.setAttribute('aria-current', String(position === index));
    revealListItem(results, resultChoices[index]);
    await api.highlight({ ...hit, query: normalized(search.value.trim()) });
  }

  function showBookSearchStatus() {
    const uncached = uncachedPages(api.book().pageCount, bookSearch.prepared);
    const current = selected >= 0 ? `${selected + 1} / ${matches.length}`
      : !uncached && !matches.length ? '没有匹配' : `找到 ${matches.length} 处`;
    const pending = uncached ? ` · ${uncached} 页未预读` : '';
    const limit = bookSearch.hits.length > searchLimit ? ` · 最多显示 ${searchLimit} 处` : '';
    status.textContent = current + pending + limit;
  }

  function sameExcluded(left, right) {
    if (left === right) return true;
    if (!left || !right || left.text !== right.text) return false;
    const boxOf = bounds => Array.isArray(bounds) ? bounds : [bounds?.left, bounds?.bottom, bounds?.right, bounds?.top];
    const other = boxOf(right.bounds);
    return boxOf(left.bounds).every((value, index) => value === other[index]);
  }

  function refreshBookSearch(page) {
    if (!bookSearch || find.hidden) return;
    const changedPages = Array.isArray(page) ? page : [page];
    const readPage = (number, limit) => {
      const layout = api.cachedSearchLayout(number);
      if (!layout) {
        bookSearch.prepared.delete(number);
        return [];
      }
      bookSearch.prepared.add(number);
      return limit ? findLocations(layout, bookSearch.query, limit, normalizedSearchBody(number, layout.text))
        .map(hit => ({ ...hit, page: number })) : [];
    };
    if (page === undefined) {
      bookSearch.prepared.clear();
      bookSearch.hits.length = 0;
      for (const number of api.cachedSearchPages()) {
        bookSearch.hits.push(...readPage(number, searchLimit + 1 - bookSearch.hits.length));
      }
    } else {
      bookSearch.hits = replaceChangedSearchHits(bookSearch.hits, changedPages, readPage,
        { limit: searchLimit + 1, cachedPages: api.cachedSearchPages });
    }
    const nextMatches = bookSearch.hits.slice(0, searchLimit);
    const focusIndex = resultChoices.indexOf(document.activeElement);
    syncBookResults(nextMatches.length);
    if (nextMatches.length !== matches.length || nextMatches.some((hit, index) => hit !== matches[index])) {
      const equivalentIndex = previous => !previous ? -1 : nextMatches.findIndex(hit => hit === previous ||
        hit.page === previous.page && hit.sentence === previous.sentence && hit.offset === previous.offset &&
        hit.text === previous.text && sameExcluded(hit.excluded, previous.excluded));
      const priorSelection = matches[selected];
      const focused = equivalentIndex(matches[focusIndex]);
      selected = equivalentIndex(priorSelection);
      matches = nextMatches;
      const groups = [];
      let previousPage;
      let rows;
      resultChoices = matches.map((hit, index) => {
        const page = `第 ${hit.page} 页`;
        if (hit.page !== previousPage) {
          previousPage = hit.page;
          const label = node('div', { class: 'reader-find-page', id: `reader-find-page-${hit.page}` }, page);
          rows = node('div', { class: 'reader-find-page-matches' });
          groups.push(node('div', { class: 'reader-find-page-group', role: 'group', 'aria-labelledby': label.id }, label, rows));
        }
        const { before, match, after } = searchResultSnippet(hit, bookSearch.query);
        const excerpt = before + match + after;
        const choice = button(`${page}，${excerpt}`, () => {
          bookSearch.showResults = false;
          syncBookResults();
          search.focus({ preventScroll: true });
          void goTo(index);
        });
        choice.replaceChildren(node('span', { class: 'reader-find-excerpt' },
          before, match && node('mark', {}, match), after));
        choice.setAttribute('aria-current', String(index === selected));
        rows.append(choice);
        return choice;
      });
      results.replaceChildren(...groups);
      syncSearchResultsHeight();
      if (focusIndex >= 0) {
        const replacement = resultChoices[focused >= 0 ? focused : Math.min(focusIndex, resultChoices.length - 1)];
        if (replacement && !results.hidden) focusListItem(results, replacement);
        else search.focus({ preventScroll: true });
      } else revealListItem(results, resultChoices[selected]);
      if (priorSelection && selected < 0) void api.highlight(null);
    }
    showBookSearchStatus();
  }

  async function advance(direction) {
    const queryText = normalized(search.value.trim());
    if (!queryText) return;
    const page = api.page();
    const entire = scope.value === 'book';
    const key = JSON.stringify([queryText, entire, entire ? 0 : page]);
    if (key === searchKey && matches.length) {
      const start = selected < 0 && direction < 0 ? 0 : selected;
      await goTo((start + direction + matches.length) % matches.length);
      return;
    }
    resetSearch();
    searchKey = key;
    if (entire) {
      bookSearch = { query: queryText, prepared: new Set(), hits: [], showResults: true };
      refreshBookSearch();
    } else {
      const ticket = generation;
      const layout = await api.layout(page).catch(() => null);
      if (ticket !== generation || !root.isConnected || page !== api.page()) return;
      if (layout) matches = findLocations(layout, queryText, searchLimit).map(hit => ({ ...hit, page }));
    }
    if (selected >= 0) return;
    if (matches.length) {
      await goTo(direction === -1 ? matches.length - 1 : 0);
      return;
    }
    if (!entire) status.textContent = '没有匹配';
  }
  sync();
  return { sync, syncAppearance, drawNavigation, showIndex, toggleNavigation, toggleAppearance, openFind, closeFind, refreshBookSearch,
    syncSearchResultsHeight, syncOutlinePosition,
    toggleFind: () => find.hidden ? openFind() : closeFind(),
    escape: () => closeAppearance(true) || dismissBookResults() || closeFind() || closeCompactNavigation() };
}
