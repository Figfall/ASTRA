import { bookDisplayTitle } from './book-title.mjs';
import { readingIcon } from './reading-icons.mjs';
import { cleanAnnotations, copyNote, filterNotes, formattedDate, noteFocus, notebookMarkdown, notebookRows, noteColors,
  pageLabel, quotation, saveAnnotation, thoughtLimit } from './notebook-model.mjs';
import { selectedQuote, clearNotebookHighlights, noteAtPoint, paintNotes, revealQuote } from './notebook-ranges.mjs';

export { cleanAnnotations } from './notebook-model.mjs';

function element(tag, attrs, ...content) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === 'function') el.addEventListener(key, value);
    else if (value != null && value !== false) el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of content.flat()) if (child != null && child !== false) el.append(child);
  return el;
}

function button(label, click, glyph, className = '', iconOnly = false) {
  return element('button', { type: 'button', class: 'nb-btn ' + className, 'aria-label': label,
    title: iconOnly ? label : null, click }, glyph && readingIcon(glyph), !iconOnly && label);
}

function palette(action, prefix) {
  const holder = element('div', { class: 'nb-palette', role: 'group', 'aria-label': prefix });
  for (const [color, name] of Object.entries(noteColors)) {
    const swatch = button(prefix + name, () => action(color), null, 'nb-swatch', true);
    swatch.dataset.color = color;
    swatch.append(element('span', { 'aria-hidden': 'true' }));
    holder.append(swatch);
  }
  return holder;
}

function markChoice(holder, value) {
  for (const choice of holder.children) choice.setAttribute('aria-pressed', String(choice.dataset.color === value));
}

function modal(id, title) {
  return element('dialog', { id, class: 'nb-dialog', 'aria-label': title, keydown: event => event.stopPropagation() });
}

const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /u, '');
const copyText = text => window.astraDesktop?.copyText ? window.astraDesktop.copyText(text) : navigator.clipboard.writeText(text);
const safeName = name => name.replace(/[<>:"/\\|?*\x00-\x1f]/gu, '').trim().slice(0, 70);
const afterPaint = () => new Promise(resolve => requestAnimationFrame(resolve));

// Keep all UI and highlight state scoped to this reader instance. No document
// contents are written outside the book metadata unless the reader exports them.
export function createNotebook({ state, application, updateBook, goTo, notify, saveText, getReading }) {
  const events = new AbortController();
  const { signal } = events;
  const panel = modal('astra-notebook', '阅读笔记');
  const editor = modal('astra-note-editor', '编辑笔记');
  const bar = element('div', { class: 'notebook-bar', role: 'group', 'aria-label': '划线与笔记', hidden: true,
    mousedown: event => event.preventDefault() });
  document.body.append(bar, panel, editor);
  let draft, pointerDown = false, pendingSave = false, selectionFrame = 0, refreshFrame = 0;
  let selectedColor = 'sun';
  let feedbackTimer, hadNotes = false;
  const current = id => state.active?.id === id ? state.active : state.books.find(book => book.id === id);
  const reading = () => state.screen === 'reader' && state.active && !state.active.protected;
  function hideBar() {
    draft = undefined;
    bar.hidden = true;
    preview.textContent = '';
    cancelAnimationFrame(selectionFrame);
  }
  function refresh() {
    if (signal.aborted || refreshFrame) return;
    refreshFrame = requestAnimationFrame(() => {
      refreshFrame = 0;
      if (!reading() || draft && draft.bookId !== state.active.id) hideBar();
      const book = reading() ? state.active : null;
      hadNotes = !!book?.annotations?.length;
      paintNotes(application, book);
    });
  }
  const observer = new MutationObserver(changes => {
    if (!reading() || !state.active.annotations?.length) {
      if (!bar.hidden && (!reading() || !draft?.range.startContainer.isConnected)) hideBar();
      if (hadNotes) {
        // Detached DOM Ranges retain their documents even when a minimized
        // window defers the next animation frame.
        clearNotebookHighlights();
        hadNotes = false;
      }
      return;
    }
    if (draft && (draft.bookId !== state.active.id || !draft.range.startContainer.isConnected)) hideBar();
    if (changes.some(({ target, addedNodes, removedNodes }) => target === application
      || target.closest?.('#reading-stage') || [...addedNodes, ...removedNodes].some(item =>
        item.matches?.('#reading-stage, .reader-main') || item.querySelector?.('#reading-stage')))) refresh();
  });
  observer.observe(application, { childList: true, subtree: true });

  async function change(id, transform) {
    const result = await updateBook(id, book => {
      if (!book || book.protected) throw new Error('这本书不能保存笔记。');
      return { annotations: transform(book) };
    });
    if (!result) throw new Error('未能保存笔记，请检查书籍是否仍在书架中。');
    refresh();
  }

  function draftSelection() {
    if (!reading() || document.querySelector('dialog[open], .sentence-menu')) return;
    const selection = selectedQuote(application, getReading);
    if (!selection) return;
    const { entry, range } = selection;
    const book = state.active;
    const existing = book.annotations?.find(item => item.page === entry.page && item.start === entry.start
      && item.text === entry.text && quotation(item) === quotation(entry));
    return { bookId: book.id, title: bookDisplayTitle(book), range, entry: existing || entry };
  }

  function showBar(hit) {
    hideBar();
    if (pointerDown) return;
    try {
      draft = hit ? { ...hit, bookId: state.active.id, title: bookDisplayTitle(state.active) } : draftSelection();
    }
    catch (error) { notify(errorText(error)); return; }
    if (!draft) return;
    const frame = application.querySelector('#reading-stage').getBoundingClientRect();
    const visible = draft.rect ? [draft.rect] : Array.from(draft.range.getClientRects()).filter(box =>
      box.width && box.height && box.top < frame.bottom && box.bottom > frame.top && box.right > frame.left && box.left < frame.right);
    if (!visible.length) { hideBar(); return; }
    preview.hidden = !draft.entry.note;
    if (!preview.hidden) {
      preview.textContent = draft.entry.note;
      preview.dataset.color = draft.entry.color;
    }
    markChoice(barPalette, draft.entry.color);
    annotate.lastChild.textContent = draft.entry.id ? '编辑笔记' : '写想法';
    annotate.setAttribute('aria-label', annotate.lastChild.textContent);
    bar.hidden = false;
    const width = bar.offsetWidth, height = bar.offsetHeight;
    const above = visible[0].top - height - 9;
    const below = visible.at(-1).bottom + 9;
    const placeAbove = above >= frame.top || below + height > frame.bottom && above > 4;
    const rect = placeAbove ? visible[0] : visible.at(-1);
    const x = Math.max(8, Math.min(innerWidth - width - 8, (rect.left + rect.right - width) / 2));
    const y = Math.max(6, Math.min(innerHeight - height - 6, placeAbove ? above : below));
    bar.style.left = Math.round(x) + 'px';
    bar.style.top = Math.round(y) + 'px';
  }

  function queueBar() {
    cancelAnimationFrame(selectionFrame);
    if (pointerDown || !reading()) return;
    selectionFrame = requestAnimationFrame(() => showBar());
  }

  function capture() {
    if (editor.open || panel.open) return;
    if (state.active?.protected) { notify('受密码保护的书籍不保存摘录。'); return; }
    try {
      const value = draft || draftSelection();
      if (!value) { notify('请先选中要摘录的正文。'); return; }
      hideBar();
      edit(value);
    } catch (error) { notify(errorText(error)); }
  }

  async function quickMark(color) {
    if (!draft || pendingSave || draft.bookId !== state.active?.id) return;
    const { bookId, entry } = draft;
    pendingSave = true;
    hideBar();
    try {
      await change(bookId, book => saveAnnotation(book, { ...entry, color }));
      selectedColor = color;
      if (state.active?.id === bookId) document.getSelection()?.removeAllRanges();
      notify(entry.id ? '已更新划线颜色' : '划线已保存到阅读笔记');
    } catch (error) { notify(errorText(error)); }
    finally { pendingSave = false; }
  }

  const barPalette = palette(quickMark, '划线 · ');
  const annotate = button('写想法', capture, 'pencil');
  const preview = element('p', { class: 'nb-preview', hidden: true });
  bar.append(preview, barPalette, annotate, button('复制原文', async () => {
    if (!draft) return;
    try { await copyText(quotation(draft.entry)); notify('已复制原文'); hideBar(); }
    catch (error) { notify(errorText(error)); }
  }, 'copy', 'nb-icon', true));

  document.addEventListener('pointerdown', event => {
    if (bar.contains(event.target)) return;
    hideBar();
    pointerDown = true;
  }, { capture: true, signal });
  document.addEventListener('pointerup', event => {
    pointerDown = false;
    if (event.button === 0 && !bar.contains(event.target) && event.target.closest?.('#reading-stage')) queueBar();
  }, { capture: true, signal });
  document.addEventListener('pointercancel', () => { pointerDown = false; hideBar(); }, { signal });
  application.addEventListener('click', event => {
    if (!reading() || !state.active.annotations?.length || event.defaultPrevented || event.button !== 0
      || event.detail > 1 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || !document.getSelection()?.isCollapsed) return;
    const hit = noteAtPoint(event.target, event.clientX, event.clientY);
    if (hit) showBar(hit);
  }, { signal });
  document.addEventListener('selectionchange', () => {
    if (document.getSelection()?.isCollapsed) {
      if (!draft?.rect) hideBar();
    }
    else if (!pointerDown && !document.querySelector('dialog[open]')) queueBar();
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !bar.hidden) {
      event.preventDefault();
      hideBar();
    }
  }, { capture: true, signal });
  document.addEventListener('contextmenu', hideBar, { capture: true, signal });
  application.addEventListener('scroll', hideBar, { capture: true, passive: true, signal });
  window.addEventListener('resize', hideBar, { signal });
  window.addEventListener('blur', () => { pointerDown = false; hideBar(); }, { signal });

  function edit({ bookId, title, entry }, changed) {
    if (editor.open) return;
    let color = entry.color || selectedColor;
    const initial = color;
    let saving = false, confirming = false;
    const colors = palette(value => {
      color = value;
      quote.dataset.color = color;
      markChoice(colors, color);
      resetCancel();
    }, '笔记颜色 · ');
    markChoice(colors, color);
    const quote = element('blockquote', { class: 'nb-quote', 'data-color': color }, quotation(entry));
    const heading = element('h2', {}, entry.id ? '编辑笔记' : '写想法');
    const thought = element('textarea', { maxlength: thoughtLimit, 'aria-label': '我的想法', placeholder: '记下你的想法，留空仅保存划线…', autofocus: true });
    thought.value = entry.note || '';
    const info = element('span', { class: 'nb-info', role: 'status' });
    const cancel = button('取消', dismiss);
    const submit = button('保存', save, null, 'nb-primary');
    submit.title = '保存  Ctrl + Enter';
    const close = button('关闭', dismiss, 'x', 'nb-icon', true);
    function resetCancel() {
      confirming = false;
      info.textContent = thought.value.length + ' / ' + thoughtLimit;
      cancel.textContent = '取消';
      cancel.classList.remove('nb-danger');
    }
    function dismiss() {
      if (saving) return;
      if (!confirming && (thought.value !== (entry.note || '') || color !== initial)) {
        confirming = true;
        info.textContent = '尚未保存更改';
        cancel.textContent = '放弃更改';
        cancel.classList.add('nb-danger');
        cancel.focus();
      } else editor.close();
    }
    async function save() {
      if (saving) return;
      saving = true;
      submit.disabled = true;
      thought.readOnly = true;
      try {
        await change(bookId, book => saveAnnotation(book, { ...entry, note: thought.value.trim(), color }));
        selectedColor = color;
        editor.close();
        document.getSelection()?.removeAllRanges();
        if (changed) changed();
        else notify('已保存到阅读笔记');
      } catch (error) {
        info.textContent = errorText(error);
      } finally {
        saving = false;
        submit.disabled = false;
        thought.readOnly = false;
      }
    }
    resetCancel();
    thought.addEventListener('input', resetCancel);
    thought.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void save();
      }
    });
    editor.oncancel = event => { event.preventDefault(); dismiss(); };
    editor.onclose = () => {
      if (editor.open) return;
      editor.replaceChildren();
      editor.oncancel = editor.onclose = null;
    };
    editor.replaceChildren(element('header', { class: 'nb-head' }, heading, close),
      element('div', { class: 'nb-editor-source' }, element('span', { title }, title), pageLabel(entry)),
      quote, colors, thought, element('footer', { class: 'nb-foot' }, info, cancel, submit));
    editor.showModal();
    thought.focus({ preventScroll: true });
    thought.setSelectionRange(thought.value.length, thought.value.length);
  }

  async function jump({ bookId, entry }) {
    panel.close();
    try {
      const { page, start, end, text } = entry;
      const moved = await goTo(bookId, { page, start, end, text });
      if (moved === false) return;
      await afterPaint();
      if (state.active?.id !== bookId || state.screen !== 'reader') return;
      const target = paintNotes(application, state.active, entry.id);
      if (!revealQuote(target)) notify('已打开摘录页，当前版式未能精确定位原文。');
    } catch (error) { notify(errorText(error)); }
  }

  function open(bookId) {
    if (document.querySelector('dialog[open]')) return;
    hideBar();
    const books = () => state.books.map(book => state.active?.id === book.id ? state.active : book);
    let rows = notebookRows(books()), matches = [], limit = 40, color = '', busy = false;
    const query = element('input', { type: 'search', 'aria-label': '搜索阅读笔记', placeholder: '搜索书名、摘录或想法', autofocus: true });
    const source = element('select', { 'aria-label': '按书籍筛选' });
    const order = element('select', { 'aria-label': '笔记排序' }, element('option', { value: 'recent' }, '最近编辑'),
      element('option', { value: 'page' }, '按页码'));
    const all = button('全部颜色', () => setColor(''), null, 'nb-filter');
    const colors = palette(value => setColor(color === value ? '' : value), '筛选 · ');
    const thoughts = element('input', { type: 'checkbox' });
    const list = element('div', { class: 'nb-list', role: 'list', 'aria-label': '摘录列表', tabindex: 0 });
    const info = element('span', { class: 'nb-info', role: 'status' });
    const count = element('span', { class: 'nb-count', 'aria-live': 'polite' });
    const download = button('导出 Markdown', exportNotes, null, 'nb-export');
    const close = button('关闭', () => panel.close(), 'x', 'nb-icon', true);
    const more = button('显示更多', loadMore, null, 'nb-more');
    function populate(id) {
      const titles = new Map(rows.map(row => [row.bookId, row.title]));
      if (id && !titles.has(id) && current(id)) titles.set(id, bookDisplayTitle(current(id)));
      source.replaceChildren(element('option', { value: '' }, '全部书籍'));
      for (const [key, title] of [...titles].sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'))) {
        source.append(element('option', { value: key }, title));
      }
      if (id && titles.has(id)) source.value = id;
      source.title = source.selectedOptions[0]?.textContent || '';
    }
    function feedback(message) {
      clearTimeout(feedbackTimer);
      info.textContent = message;
      feedbackTimer = setTimeout(() => { info.textContent = ''; }, 3800);
    }
    function reload(message) {
      rows = notebookRows(books());
      populate(source.value);
      render(true);
      feedback(message);
    }
    function setColor(value) {
      color = value;
      all.setAttribute('aria-pressed', String(!value));
      markChoice(colors, value);
      render();
    }
    function clear() {
      source.value = color = query.value = '';
      thoughts.checked = false;
      setColor('');
      query.focus();
    }
    async function exportNotes() {
      if (busy || !matches.length) return;
      busy = download.disabled = true;
      const name = source.value ? safeName(source.selectedOptions[0].textContent) : 'ASTRA';
      const count = matches.length;
      try {
        if (await saveText(name + '-阅读笔记.md', notebookMarkdown(matches))) feedback('已导出 ' + count + ' 条');
      } catch (error) { feedback(errorText(error)); }
      finally { busy = false; download.disabled = !matches.length; }
    }
    function rowElement(row) {
      const { title, quote, entry, bookId } = row;
      const actions = element('div', { class: 'nb-actions' });
      const highlight = element('blockquote', { class: 'nb-quote', 'data-color': entry.color, title: noteColors[entry.color] });
      const thought = entry.note && element('p', { class: 'nb-thought' });
      const sourceTitle = element('span', { title });
      const foldable = quote.length + entry.note.length > 400 || (quote + entry.note).split('\n').length > 8;
      function paint(field, text, collapsed) {
        if (!field) return;
        const [before, match, after] = noteFocus(text, query.value, collapsed);
        if (match) field.replaceChildren(before, element('mark', { class: match.length <= 12 && !match.includes('\n') ? 'nb-word' : null }, match), after);
        else field.textContent = text;
      }
      function present(collapsed) {
        paint(highlight, quote, collapsed);
        paint(thought, entry.note, collapsed);
      }
      paint(sourceTitle, title, true);
      present(foldable);
      const copy = button('复制', async () => {
        try { await copyText(copyNote(row)); feedback('已复制摘录和出处'); }
        catch (error) { feedback(errorText(error)); }
      }, 'copy', 'nb-icon', true);
      const editButton = button('编辑', () => edit(row, () => reload('笔记已更新')), 'pencil');
      const jumpButton = button('回到原文', () => jump(row), 'locate-fixed', 'nb-go');
      const remove = button('删除', () => {
        const confirm = button('确认删除', async () => {
          confirm.disabled = true;
          try {
            await change(bookId, book => cleanAnnotations(book.annotations).filter(note => note.id !== entry.id));
            reload('笔记已删除');
          } catch (error) { feedback(errorText(error)); confirm.disabled = false; }
        }, null, 'nb-danger');
        const cancel = button('取消', () => { restore(); remove.focus(); });
        actions.replaceChildren(element('span', {}, '删除这条笔记？'), cancel, confirm);
        cancel.focus();
      });
      function restore() { actions.replaceChildren(copy, editButton, remove, jumpButton); }
      restore();
      const box = element('article', { class: 'nb-item', role: 'listitem' },
        element('div', { class: 'nb-origin' }, sourceTitle, pageLabel(entry),
          element('time', {}, formattedDate(entry.updatedAt))),
        highlight, thought, actions);
      if (foldable) {
        box.classList.add('nb-folded');
        const expand = button('展开全文', () => {
          const collapsed = box.classList.toggle('nb-folded');
          present(collapsed);
          expand.textContent = collapsed ? '展开全文' : '收起';
          expand.setAttribute('aria-expanded', String(!collapsed));
        }, null, 'nb-expand');
        expand.setAttribute('aria-expanded', 'false');
        box.insertBefore(expand, actions);
      }
      return box;
    }
    function loadMore() {
      const first = limit;
      limit += 40;
      more.remove();
      list.append(...matches.slice(first, limit).map(rowElement));
      if (matches.length > limit) list.append(more);
    }
    function render(keep = false) {
      const scroll = keep ? list.scrollTop : 0;
      if (!keep) limit = 40;
      matches = filterNotes(rows, { query: query.value, color, bookId: source.value, order: order.value, thoughts: thoughts.checked });
      count.textContent = matches.length + ' 条';
      source.title = source.selectedOptions[0]?.textContent || '';
      download.disabled = busy || !matches.length;
      download.title = '导出当前筛选的 ' + matches.length + ' 条笔记';
      list.replaceChildren(...matches.slice(0, limit).map(rowElement));
      if (!matches.length) {
        const filtered = !!(rows.length || query.value || color || thoughts.checked);
        list.append(element('div', { class: 'nb-empty' }, readingIcon(filtered ? 'search' : 'pencil'),
          element('h3', {}, filtered ? '没有符合条件的笔记' : '还没有摘录'),
          filtered ? button('清除筛选', clear, null, 'nb-go')
            : element('p', {}, '在阅读页选中一段正文，点颜色划线，或选择「写想法」。')));
      } else if (matches.length > limit) list.append(more);
      list.scrollTop = scroll;
    }
    query.addEventListener('input', () => render());
    for (const field of [thoughts, source, order]) field.addEventListener('change', () => render());
    panel.onclose = () => {
      if (panel.open) return;
      panel.replaceChildren();
      panel.onclose = null;
      clearTimeout(feedbackTimer);
    };
    populate(bookId);
    panel.replaceChildren(
      element('header', { class: 'nb-head' }, element('h2', {}, '阅读笔记'), count, download, close),
      element('div', { class: 'nb-search' }, element('label', {}, readingIcon('search'), query), source),
      element('div', { class: 'nb-tools' }, all, colors, element('label', {}, thoughts, '只看想法'), order),
      list, element('footer', { class: 'nb-foot' }, info, element('span', {}, '选中正文后按 Ctrl + Alt + N 写想法')));
    setColor('');
    panel.showModal();
    query.focus({ preventScroll: true });
  }

  function destroy() {
    events.abort();
    observer.disconnect();
    clearTimeout(feedbackTimer);
    cancelAnimationFrame(refreshFrame);
    hideBar();
    for (const dialog of [editor, panel]) {
      if (dialog.open) dialog.close();
      dialog.remove();
    }
    bar.remove();
    clearNotebookHighlights();
  }
  return { open, refresh, capture, hideBar, destroy };
}
