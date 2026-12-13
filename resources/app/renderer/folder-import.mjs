import { node, readingButton } from './views.mjs';
import { readingIcon } from './reading-icons.mjs';
import { documentFormats } from './document-formats.mjs';
import { alternateEditions, chooseFolder, filterFolder, folderSelection, importFolder, planFolder } from './folder-import-plan.mjs';

const number = new Intl.NumberFormat('zh-CN').format;
const pageSize = 36;
function sizeOf(bytes) {
  const unit = bytes >= 1024 ** 3 ? 3 : bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
  return Number((bytes / 1024 ** unit).toFixed(unit ? 1 : 0)) + ' ' + ['B', 'KB', 'MB', 'GB'][unit];
}
function action(label, click, className = '', attrs = {}) {
  return node('button', { type: 'button', class: className, onclick: click, ...attrs }, label);
}
function dropdown(label, pairs, onChange) {
  return node('select', { 'aria-label': label, onchange: onChange },
    pairs.map(([value, text]) => node('option', { value }, text)));
}
function statusText({ added, skipped, failures }) {
  return '已导入 ' + number(added) + ' 本　已在架 ' + number(skipped) + ' 本　失败 ' + number(failures.length) + ' 项';
}
function failureText({ path, name, reason }) {
  const detail = /no password given|password required|invalid password/iu.test(reason)
    ? '该文件需要密码，请用「导入书籍」单独打开。' : reason;
  return [path, path === name || path?.endsWith('/' + name) ? '' : name, detail].filter(Boolean).join('　');
}

export function createFolderImport({ state, application, importBatch, notify, onFinish }) {
  const input = node('input', { type: 'file', webkitdirectory: true, multiple: true, hidden: true });
  const dialog = node('dialog', { id: 'folder-import', 'aria-labelledby': 'folder-import-title' });
  document.body.append(input, dialog);
  let task, disposed = false;

  input.addEventListener('change', () => {
    const files = Array.from(input.files);
    input.value = '';
    open(files);
  });
  dialog.addEventListener('cancel', event => {
    if (task) { event.preventDefault(); task.abort(); }
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      task?.abort();
      dialog.replaceChildren(); // release all retained File handles after dismissal
    }
  });
  dialog.addEventListener('keydown', event => {
    event.stopPropagation();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      const search = dialog.querySelector('input[type=search]');
      search?.focus();
      search?.select();
    }
  });
  for (const type of ['dragover', 'drop']) {
    dialog.addEventListener(type, event => { event.preventDefault(); event.stopPropagation(); });
  }

  function heading(title, subtitle, ...controls) {
    return node('header', {},
      node('div', { class: 'fi-heading' }, node('h2', { id: 'folder-import-title' }, title),
        subtitle && node('span', { title: subtitle }, subtitle)),
      ...controls, task ? null : readingButton('关闭', () => dialog.close(), { glyph: 'x', iconOnly: true }));
  }

  function open(files, alternativesOnly = false) {
    if (disposed || task) return;
    if (!files) { input.value = ''; input.click(); return; }
    const plan = planFolder(files, state.books);
    const { groups, counts, count, unsupported, root } = plan;
    dialog.dataset.theme = application.querySelector('[data-theme]')?.dataset.theme || state.theme || 'light';
    dialog.dataset.phase = 'preview';
    const selection = chooseFolder(groups, new Set(), 'preferred');
    const shelfMatches = groups.filter(group => group.onShelf).length;
    let visible = groups, page = 1, rowUpdates = [];
    const search = node('input', { type: 'search', placeholder: '搜索书名或子文件夹', 'aria-label': '搜索书名或子文件夹',
      autocomplete: 'off', autofocus: true, oninput: filter });
    const format = dropdown('文件格式', [['', '全部格式 · ' + number(count)], ...documentFormats
      .filter(item => counts.has(item.id))
      .map(item => [item.id, item.label + ' · ' + number(counts.get(item.id))])], filter);
    const shelf = dropdown('在架情况', [['', '全部书名'], ['new', '排除在架同名'], ['existing', '在架同名 · ' + number(shelfMatches)]], filter);
    shelf.hidden = !shelfMatches;
    const headingText = root || '所选文件';
    const list = node('div', { class: 'fi-list', 'aria-label': '文件清单', role: 'group' });
    const countLabel = node('span', { class: 'fi-total' });
    const actions = node('div', { class: 'fi-bulk' }, countLabel,
      bulk('同目录优选', 'preferred', '每个子文件夹内，同名文件只选一种格式'),
      bulk('跨目录优选', 'across', '所有子文件夹中，文件名相同的书只选一份，合集单独保留'),
      bulk('全选', 'all', '选中筛选结果中的所有格式'), bulk('清空', 'none', '取消勾选筛选结果中的所有文件'));
    const previous = readingButton('上一页', () => go(page - 1), { glyph: 'chevron-left', iconOnly: true });
    const next = readingButton('下一页', () => go(page + 1), { glyph: 'chevron-right', iconOnly: true });
    const pageInput = node('input', { type: 'number', min: '1', 'aria-label': '清单页码',
      onchange: () => go(pageInput.valueAsNumber),
      onkeydown: event => { if (event.key === 'Enter') go(pageInput.valueAsNumber); } });
    const pages = node('span');
    const pager = node('nav', { 'aria-label': '清单翻页' }, previous, pageInput, pages, next);
    const total = node('span', { class: 'fi-summary', role: 'status' });
    const start = action('开始导入', () => {
      const { files: selected } = folderSelection(visible, selection);
      if (selected.length) void run(selected, alternateEditions(groups, selected));
    }, 'primary', { id: 'folder-import-start' });
    const note = alternativesOnly ? '这里只列出上次失败文件所在目录中的同名备选格式。请确认后再导入。' :
      '同名优先选 EPUB、AZW3、MOBI。点格式可多选。' + (unsupported ? '已略过 ' + number(unsupported) + ' 个不支持的文件。' : '');
    const header = heading(alternativesOnly ? '改选其他格式' : '文件夹导入', headingText, action('换文件夹', () => open(), 'fi-link'));
    dialog.replaceChildren(header,
      node('div', { class: 'fi-tools' }, node('label', {}, readingIcon('search'), search), format, shelf),
      node('div', { class: 'fi-note' }, note),
      actions, list, node('footer', {}, pager, total, start));
    if (!dialog.open) dialog.showModal();
    draw();
    search.focus();

    function filter() {
      page = 1;
      visible = filterFolder(groups, { term: search.value, format: format.value, shelf: shelf.value });
      draw();
    }
    function go(value) {
      page = Math.min(Math.max(1, Math.ceil(visible.length / pageSize)), Math.max(1, Math.trunc(value) || page));
      draw();
    }
    function updateSummary() {
      const { files, bytes } = folderSelection(visible, selection);
      const scope = format.value || shelf.value || search.value.trim() ? '筛选内已选 ' : '已选 ';
      total.textContent = scope + number(files.length) + ' 个文件 · ' + sizeOf(bytes);
      start.disabled = !files.length;
    }
    function bulk(label, mode, title) {
      return action(label, () => {
        chooseFolder(visible, selection, mode);
        for (const update of rowUpdates) update();
        updateSummary();
      }, 'fi-link', { title, 'data-bulk': mode });
    }
    function row(group) {
      const { title, directory, options } = group;
      const mark = node('input', { type: 'checkbox', 'aria-label': '选择 ' + title, onchange: () => {
        if (mark.checked) selection.add(options[0].file);
        else for (const entry of options) selection.delete(entry.file);
        update();
        updateSummary();
      } });
      const choices = options.map(({ file, label }) => {
        const description = file.name + ' · ' + sizeOf(file.size || 0);
        return action(label, () => {
          if (selection.has(file)) selection.delete(file);
          else selection.add(file);
          update();
          updateSummary();
        }, 'fi-format', { title: description, 'aria-label': description });
      });
      const item = node('div', { class: 'fi-row' },
        node('label', { title: options[0].file.webkitRelativePath || title }, mark,
          node('span', { class: 'fi-file' }, node('strong', {}, title), node('small', {}, directory || '所选文件')),
          group.onShelf && node('span', { class: 'fi-same', title: '书架上有同名记录，内容可能不同' }, '在架同名')),
        node('div', { class: 'fi-choices', role: 'group', 'aria-label': title + ' 的格式' }, choices));
      function update() {
        mark.checked = options.some(({ file }) => selection.has(file));
        choices.forEach((choice, i) => choice.setAttribute('aria-pressed', String(selection.has(options[i].file))));
      }
      rowUpdates.push(update);
      update();
      return item;
    }
    function draw() {
      const last = Math.max(1, Math.ceil(visible.length / pageSize));
      pageInput.value = String(page);
      pageInput.max = String(last);
      pages.textContent = '/ ' + number(last);
      previous.disabled = page <= 1;
      next.disabled = page >= last;
      pager.hidden = last <= 1;
      countLabel.textContent = number(visible.length) + ' 组';
      for (const control of actions.querySelectorAll('button')) control.disabled = !visible.length;
      rowUpdates = [];
      const startAt = (page - 1) * pageSize;
      const rendered = visible.slice(startAt, startAt + pageSize).map(row);
      list.replaceChildren(...(rendered.length ? rendered : [
        node('p', { class: 'fi-empty' }, count ? '没有匹配的书，试试其他书名或格式。' : '此文件夹中没有可导入的书籍。'),
      ]));
      list.scrollTop = 0;
      updateSummary();
    }
  }

  async function run(files, alternates, previous) {
    if (disposed || task || !files.length) return;
    const controller = task = new AbortController();
    const { signal } = controller;
    const stop = action('停止导入', () => controller.abort(), 'fi-stop');
    const name = node('p', { class: 'fi-current' });
    const position = node('span');
    const meter = node('progress', { max: files.length, 'aria-label': '文件导入进度' });
    const status = node('div', { class: 'fi-stats', role: 'status' });
    signal.addEventListener('abort', () => { stop.disabled = true; stop.textContent = '正在停止…'; }, { once: true });
    dialog.dataset.phase = 'progress';
    dialog.replaceChildren(heading('正在导入'), node('div', { class: 'fi-progress' },
      node('div', { class: 'fi-current-line' }, name, position), meter, status),
      node('footer', {}, node('span', { class: 'fi-reminder' }, '停止后已导入的书会保留。'), stop));
    stop.focus();

    const report = await importFolder(files, { signal, importBatch, onFinish, onProgress(info, detail) {
      const complete = detail && !detail.archive ? info.processed + detail.current - 1 : info.processed;
      meter.value = complete;
      position.textContent = number(complete) + ' / ' + number(files.length);
      status.textContent = statusText(info);
      name.textContent = detail ? detail.name + (detail.archive && detail.total > 1
        ? '（合集 ' + number(detail.current) + ' / ' + number(detail.total) + '）' : '') :
        complete === files.length || signal.aborted ? '正在刷新书架…' : '准备下一批…';
    } }, previous);
    task = undefined;
    if (disposed || !dialog.open) return;
    const remaining = files.length - report.processed;
    const title = report.error ? '导入遇到问题' : remaining ? '导入已停止' : '导入完成';
    const finish = action('完成', () => dialog.close(), 'primary');
    const results = node('div', { class: 'fi-results' },
      report.error && node('p', { class: 'fi-error', role: 'alert' }, report.error),
      remaining ? node('p', {}, '还有 ' + number(remaining) + ' 个文件未处理。关闭窗口后将结束本次导入。') : null);
    const actions = node('footer', {});
    if (report.failures.length) {
      const errors = node('ol', { 'aria-label': '导入失败清单' });
      const more = action('显示更多', showMore, 'fi-link');
      const copy = action('复制失败清单', async () => {
        const text = report.failures.map(failureText).join('\n');
        try {
          if (window.astraDesktop?.copyText) await window.astraDesktop.copyText(text);
          else await navigator.clipboard.writeText(text);
          copy.textContent = '已复制';
        } catch { copy.textContent = '复制失败'; }
      }, 'fi-link');
      let cursor = 0;
      function showMore() {
        const rows = report.failures.slice(cursor, cursor + 40);
        errors.append(...rows.map(error => node('li', {}, failureText(error))));
        cursor += rows.length;
        more.hidden = cursor >= report.failures.length;
      }
      showMore();
      results.append(errors, more);
      actions.append(copy);
    }
    if (remaining) actions.append(action('继续剩余文件', () => void run(files, alternates, report)));
    else if (report.retry.size) {
      const fallback = [...report.retry].flatMap(file => alternates.get(file) || []);
      if (fallback.length) actions.append(action('改选其他格式', () => open(fallback, true)));
      actions.append(action('重试失败文件', () => void run([...report.retry], alternates)));
    }
    actions.append(finish);
    dialog.dataset.phase = 'report';
    dialog.replaceChildren(heading(title), node('div', { class: 'fi-stats', role: 'status' }, statusText(report)), results, actions);
    finish.focus();
    if (report.added) notify?.('已导入 ' + number(report.added) + ' 本书。');
  }

  return { open, destroy() {
    disposed = true;
    task?.abort();
    if (dialog.open) dialog.close();
    dialog.remove();
    input.remove();
  } };
}
