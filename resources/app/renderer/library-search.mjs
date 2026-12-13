import { node } from './views.mjs';
import { readingIcon } from './reading-icons.mjs';
import { bookDisplayTitle } from './book-title.mjs';
import { documentFormatLabel } from './document-formats.mjs';
import { collectionNames } from './library-workspace.mjs';
import { searchLibrary, parseLibraryQuery, relaxLibraryPhrase, maxResults, maxPagesPerBook } from './library-search-engine.mjs';
import { openLibrarySearchStore } from './library-search-store.mjs';

const batchSize = 24;
const explain = '首次搜索会逐本建立本地索引。扫描页只查找已识别的文字，可在阅读器的目录中先识别整本书。';
const count = number => number.toLocaleString('zh-CN');
const phaseText = { check: '正在检查', open: '正在读取', index: '正在索引', search: '正在搜索' };
const textError = error => String(error?.message || error || '读取失败')
  .replace(/^Error invoking remote method '[^']+': Error: /u, '').slice(0, 240);

export function createLibrarySearch({ state, application, getRevision, openSource, goTo, notify,
  openStore = openLibrarySearchStore }) {
  let storePromise, dialog, ui, job, destroyed = false, lastQuery = '', priorScope = '';
  let pendingJob = Promise.resolve(), sequence = 0, shelfKey = '', cached = [], storageDisabled = false;
  const dirty = new Set();
  const removals = new Map();
  const store = () => storePromise ??= openStore().catch(() => null);
  function books() {
    return state.books.map(book => book.id === state.active?.id ? state.active : book);
  }
  function invalidate(id) {
    if (!id || destroyed || dirty.has(id)) return removals.get(id) || Promise.resolve();
    dirty.add(id);
    shelfKey = '';
    cached = cached.filter(row => row.id !== id);
    const pending = store().then(database => database?.remove(id)).catch(() => {
      // A failed purge must never resurrect a stale page during this session.
      storePromise = Promise.resolve(null);
    }).finally(() => removals.delete(id));
    removals.set(id, pending);
    return pending;
  }
  function remove(id) {
    if (dialog) {
      shelfKey = '';
      ui.results.replaceChildren();
      ui.issues.replaceChildren();
      if (job) job.controller.abort();
    }
    return invalidate(id);
  }

  function build() {
    const query = node('input', { type: 'search', id: 'library-body-query', autocomplete: 'off',
      maxlength: 256, placeholder: '搜索书中的文字', 'aria-label': '搜索书架正文', spellcheck: 'false' });
    const scope = node('select', { class: 'ls-scope', 'aria-label': '搜索范围' });
    const submit = node('button', { type: 'submit', class: 'ls-submit' }, '搜索');
    const form = node('form', { class: 'ls-form', onsubmit(event) {
      event.preventDefault();
      if (job) stop();
      else if (parseLibraryQuery(query.value).length) start(false, true);
      else { query.focus(); status.textContent = '请输入要查找的文字'; }
    } }, node('label', { class: 'ls-field' }, readingIcon('search'), query), submit);
    const close = node('button', { type: 'button', class: 'ls-close', title: '关闭', 'aria-label': '关闭跨书搜索',
      onclick: () => dialog.close() }, readingIcon('x'));
    const status = node('div', { class: 'ls-status', role: 'status' });
    const progress = node('progress', { class: 'ls-progress', max: 1, value: 0, hidden: true, 'aria-label': '搜索进度' });
    const issues = node('div', { class: 'ls-issues' });
    const results = node('div', { class: 'ls-results' });
    const body = node('div', { class: 'ls-body' }, issues, results);
    const prepare = node('button', { type: 'button', class: 'ls-prepare',
      onclick: () => start(prepare.dataset.rebuild === 'true', false) });
    const footer = node('span', { class: 'ls-info' });
    dialog = node('dialog', { class: 'library-search-dialog', 'aria-labelledby': 'ls-title' },
      node('header', { class: 'ls-heading' }, node('h2', { id: 'ls-title' }, '跨书搜索'), close),
      form,
      node('div', { class: 'ls-options' }, scope,
        node('span', { class: 'ls-instruction' }, '空格分隔同页关键词，双引号匹配短语')),
      status, progress, body, node('footer', { class: 'ls-footer' }, footer, prepare));
    document.body.append(dialog);
    ui = { query, scope, submit, status, progress, issues, results, body, footer, prepare };
    dialog.addEventListener('close', () => { if (!dialog.open) stop(); });
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        query.focus();
        query.select();
      }
      if (event.altKey || event.ctrlKey || event.metaKey || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      if (event.target !== query && !event.target.classList.contains('ls-hit')) return;
      const list = Array.from(results.querySelectorAll('.ls-hit'));
      if (!list.length) return;
      const next = list.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
      event.preventDefault();
      if (next < 0) query.focus();
      else if (next < list.length) list[next].focus();
      else results.querySelector('.ls-more')?.focus();
    });
    query.addEventListener('input', () => {
      if (job) stop();
      if (query.value !== lastQuery) reset();
    });
    scope.addEventListener('change', () => {
      priorScope = scope.value;
      reset();
      if (parseLibraryQuery(query.value).length) start(false, true);
    });
  }

  function targets() {
    const selected = ui.scope.value;
    return books().filter(book => {
      if (book.protected) return false;
      if (selected === 'favorite') return book.favorite;
      if (selected?.startsWith('collection/')) return book.collections?.includes(selected.slice(11));
      return !selected || selected === book.id;
    });
  }
  function empty(icon, title, help) {
    ui.results.replaceChildren(node('div', { class: 'ls-empty' }, readingIcon(icon),
      node('strong', {}, title), node('p', {}, help)));
  }
  function reset() {
    ui.issues.replaceChildren();
    const size = targets().length;
    ui.status.textContent = '';
    ui.body.scrollTop = 0;
    if (!size) empty('library-big', '还没有可搜索的书籍', '请先在书架导入书籍。受密码保护的文档不会建立正文索引。');
    else empty('scan-search', '查找原文，直接跳到书中', explain);
    updateFooter();
  }
  function updateFooter() {
    const selected = new Set(targets().map(book => book.id));
    const records = cached.filter(row => selected.has(row.id));
    const done = records.filter(row => row.visited === row.pages).length;
    const pages = records.reduce((total, row) => total + row.readable, 0);
    const complete = done > 0 && done === selected.size;
    const fallback = storageDisabled;
    ui.prepare.disabled = Boolean(job || !selected.size || fallback);
    ui.prepare.dataset.rebuild = String(complete);
    ui.prepare.title = complete ? '重新读取所选范围中的书籍，刷新文字索引' : '预先读取正文，已建好的索引会保留';
    ui.prepare.replaceChildren(readingIcon(complete ? 'rotate-ccw' : 'scan-text'),
      complete ? '重建索引' : records.length ? '继续建索引' : '建立索引');
    ui.footer.textContent = fallback ? '本地索引不可用，搜索将直接读取原书' :
      `已索引 ${count(done)} / ${count(selected.size)} 本 · ${count(pages)} 页正文`;
    ui.footer.title = ui.footer.textContent;
    if (!job) ui.submit.disabled = !selected.size;
  }
  async function loadCoverage(token) {
    const database = await store();
    const rows = await database?.list().catch(() => null);
    if (token !== sequence || destroyed || job) return;
    cached = (rows || []).filter(row => !dirty.has(row.id));
    storageDisabled = !rows;
    updateFooter();
  }
  function busy(active) {
    ui.submit.disabled = false;
    ui.submit.textContent = active ? '停止' : '搜索';
    ui.scope.disabled = ui.prepare.disabled = active;
    ui.progress.hidden = !active;
    ui.query.readOnly = active;
    dialog.toggleAttribute('data-running', active);
  }
  function stop() {
    if (!job) return;
    job.controller.abort();
    ui.submit.disabled = true;
    ui.submit.textContent = '停止中';
  }
  function start(rebuild, withQuery) {
    const selected = targets();
    if (!selected.length) return;
    const terms = withQuery ? parseLibraryQuery(ui.query.value) : [];
    if (withQuery && !terms.length) return;
    const work = { controller: new AbortController(), token: ++sequence };
    job?.controller.abort();
    job = work;
    busy(true);
    ui.progress.value = 0;
    ui.status.textContent = withQuery ? '正在准备搜索…' : '正在准备本地索引…';
    ui.body.scrollTop = 0;
    ui.issues.replaceChildren();
    ui.results.replaceChildren();
    lastQuery = ui.query.value;
    pendingJob = pendingJob.catch(() => {}).then(() => run(work, selected, terms, rebuild)).catch(error => {
      if (work.token !== sequence || destroyed) return;
      ui.status.textContent = '搜索未完成';
      empty('circle-alert', '无法完成这次搜索', textError(error));
    }).finally(() => {
      if (job !== work || destroyed) return;
      job = null;
      busy(false);
      updateFooter();
      void loadCoverage(work.token);
    });
  }

  async function jump(bookId, { page, start, end, text }) {
    stop();
    dialog.close();
    try { await goTo(bookId, { page, start, end, text }); }
    catch (error) { notify?.(textError(error)); }
  }
  function resultFeed() {
    const hits = [];
    let shown = 0, group, previous;
    const more = node('button', { class: 'ls-more', type: 'button', onclick() {
      const index = shown;
      draw(batchSize);
      ui.results.querySelectorAll('.ls-hit')[index]?.focus({ preventScroll: true });
    } });
    function draw(limit) {
      more.remove();
      const end = Math.min(hits.length, shown + limit);
      while (shown < end) {
        const { book, hit } = hits[shown++];
        if (previous !== book.id) {
          const title = bookDisplayTitle(book);
          group = node('section', { class: 'ls-group' },
            node('h3', {}, node('span', { title }, title), node('small', {}, documentFormatLabel(book))));
          ui.results.append(group);
          previous = book.id;
        }
        group.append(node('button', { type: 'button', class: 'ls-hit',
          onclick: () => jump(book.id, hit) },
          node('span', { class: 'ls-page' }, `第 ${hit.page} 页`),
          node('span', { class: 'ls-snippet' }, hit.pieces.map(piece =>
            piece.match ? node('mark', {}, piece.value) : piece.value)),
          readingIcon('chevron-right')));
      }
      if (shown < hits.length) {
        more.textContent = `显示更多（剩余 ${count(hits.length - shown)} 页）`;
        ui.results.append(more);
      }
    }
    return (book, hit) => {
      hits.push({ book, hit });
      if (shown < batchSize) draw(1);
      else if (!more.isConnected) draw(0);
      else more.textContent = `显示更多（剩余 ${count(hits.length - shown)} 页）`;
    };
  }

  async function run(work, selected, terms, rebuild) {
    const { signal } = work.controller;
    const querying = terms.length > 0;
    const database = await store();
    const ids = new Set(selected.map(book => book.id));
    await Promise.all([...removals].filter(([id]) => ids.has(id)).map(([, promise]) => promise));
    if (destroyed || job !== work) return;
    if (!signal.aborted) for (const id of ids) dirty.delete(id);
    const append = resultFeed();
    const issues = [];
    let last = 0, summary;
    const matches = result => `命中 ${count(result.books)} 本，共 ${count(result.matched)} 页`;
    function report({ type, book, hit, result, entry, error, page, pages, phase }) {
      if (job !== work || signal.aborted) return;
      summary = result;
      if (type === 'hit') append(book, hit);
      if (type === 'error') issues.push([book, textError(error)]);
      if (type === 'complete' && entry.failed) issues.push([book, `${entry.failed} 页未能读取，请重建索引重试`]);
      if (type === 'complete' && !entry.readable && !entry.failed) issues.push([book, '暂无可搜索文字，可先在阅读器中识别']);
      if (type !== 'progress') return;
      if (last && performance.now() - last < 90) return;
      last = performance.now();
      ui.progress.value = (result.done + (pages ? page / pages : 0)) / selected.length;
      ui.status.textContent = `${result.done + 1} / ${selected.length} 本 · ${phaseText[phase]}《${bookDisplayTitle(book)}》` +
        (page && phase === 'index' ? `  ${page} / ${pages} 页` : '');
      if (querying) ui.footer.textContent = matches(result);
    }
    try {
      summary = await searchLibrary({ books: selected, terms, store: database, getRevision,
        openSource, rebuild, signal, report, isCurrent: id => !dirty.has(id) });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (job !== work || destroyed) return;
    const stopped = signal.aborted;
    const { done = 0, matched = 0, shown = 0, readable = 0, writeErrors = 0, unavailable = 0 } = summary || {};
    const note = stopped ? '已停止' : done === unavailable ? '没有可读取的书籍' :
      querying ? `已查 ${count(done - unavailable)} 本` : '索引处理完毕';
    ui.status.textContent = querying && summary ? `${note} · ${matches(summary)}` : note;
    if (!matched) {
      if (stopped) empty('pause', '已停止', '已保存的索引分块可在下一次搜索时继续使用。');
      else if (!readable) empty('scan-text', '未读取到正文', '检查原书是否可用。图片或扫描书可先识别文字，再重建索引。');
      else if (querying) {
        const retry = relaxLibraryPhrase(ui.query.value);
        empty('search', '没有找到匹配的文字', retry
          ? '可以去掉引号，查找这些关键词同时出现的页面。'
          : '试试缩短关键词，或扩大搜索范围。多个关键词需要出现在同一页。');
        if (retry) ui.results.querySelector('.ls-empty').append(node('button', {
          type: 'button', class: 'ls-separate', onclick() {
            ui.query.value = retry;
            ui.query.focus();
            start(false, true);
          },
        }, '分开搜索关键词'));
      }
      else empty('library-big', `已读取 ${count(readable)} 页正文`, '输入要查找的文字，按回车开始搜索。');
    }
    if (writeErrors) ui.issues.append(node('p', {}, '部分索引未能保存，请检查可用磁盘空间。'));
    if (matched > shown) ui.issues.append(node('p', {},
      `每本展示前 ${maxPagesPerBook} 页，最多 ${maxResults} 页。可缩小范围或补充关键词。`));
    if (issues.length) ui.issues.append(node('details', {},
      node('summary', {}, `${issues.length} 本书没有文字或未完整读取`),
      ...issues.slice(0, 80).map(([book, reason]) => node('p', {}, `《${bookDisplayTitle(book)}》${reason}`)),
      issues.length > 80 && node('p', {}, '仅列出前 80 本')));
  }

  function open(query, bookId) {
    if (destroyed) return;
    if (!dialog) build();
    const shelf = books().filter(book => !book.protected);
    const key = JSON.stringify(shelf.map(({ id, favorite, collections }) => [id, favorite, collections]).sort());
    const changed = key !== shelfKey;
    const requestedScope = bookId ?? (query === undefined ? priorScope : '');
    const groups = collectionNames(shelf).map(name => ['collection/' + name, '书单 · ' + name]);
    if (shelf.some(book => book.favorite)) groups.unshift(['favorite', '我的收藏']);
    const selected = shelf.some(book => book.id === requestedScope) || groups.some(([key]) => key === requestedScope)
      ? requestedScope : '';
    if (changed || selected !== priorScope || query !== undefined) {
      stop();
      shelfKey = key;
      priorScope = selected;
      ui.scope.replaceChildren(node('option', { value: '' }, `全部书籍（${count(shelf.length)}）`),
        ...groups.map(([value, label]) => node('option', { value }, label)),
        node('optgroup', { label: '单本书籍' }, shelf.map(book => node('option', { value: book.id },
          `${bookDisplayTitle(book)} · ${documentFormatLabel(book)}`))));
      ui.scope.value = selected;
      ui.query.value = String(query ?? lastQuery).replace(/\s+/gu, ' ').slice(0, 256);
      reset();
    }
    dialog.dataset.theme = application?.querySelector('.reader-root')?.dataset.theme || 'light';
    if (!dialog.open) dialog.showModal();
    if (query !== undefined && parseLibraryQuery(ui.query.value).length) start(false, true);
    else if (!job) void loadCoverage(sequence);
    ui.query.focus();
    ui.query.select();
  }
  function destroy() {
    destroyed = true;
    stop();
    dialog?.remove();
    if (storePromise) void pendingJob.finally(() => storePromise.then(database => database?.close()));
  }
  return { open, remove, invalidate, destroy };
}
