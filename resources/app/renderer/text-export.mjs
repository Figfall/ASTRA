import { node, select } from './views.mjs';
import { bookDisplayTitle } from './book-title.mjs';

// Preserve source page numbers and blank/error placeholders. A failed page never shifts later references.
export async function collectReadingText({ title, from, to, total, read, scan, verify, format, signal, progress }) {
  if (![from, to, total].every(Number.isSafeInteger) || from < 1 || from > to || to > total) {
    throw new Error('请输入有效的起止页码。');
  }
  const md = format === 'md';
  const pages = [];
  const label = String(title).replace(/\s+/gu, ' ').trim();
  const sections = [(md ? '# ' + label.replace(/([\\<>[\]!*_`&])/gu, '\\$1') : label), '第 ' + from + '–' + to + ' 页 · 全书 ' + total + ' 页'];
  const report = { blank: [], failed: [], reviewed: 0, recognized: 0, characters: 0, written: 0 };
  const encoder = new TextEncoder();
  let size = 0, lastPaint = performance.now();
  for (let page = from; page <= to; page++) {
    signal.throwIfAborted();
    progress?.(page - from, page);
    let text = '', source = '原书正文';
    try {
      const entry = await read(page, scan, verify);
      if (typeof entry?.text !== 'string') throw new Error('未能读取本页。');
      text = entry.text.trim();
      if (text && entry.reviewed) { report.reviewed++; source = '已校对'; }
      else if (text && entry.recognized) {
        report.recognized++;
        source = entry.pass === 'verified' ? 'OCR 已复核' : entry.pass === 'preview' ? '快速 OCR' : 'OCR';
      }
      if (text) {
        report.characters += Array.from(text.replace(/\s/gu, '')).length;
        report.written++;
      } else {
        report.blank.push(page);
        source = '无文字';
        text = '〔未取得文字，可能是空白页或图片页〕';
      }
    } catch (error) {
      signal.throwIfAborted();
      report.failed.push(page);
      source = '读取失败';
      text = '〔此页读取或识别失败〕';
    }
    signal.throwIfAborted();
    pages.push({ page, source, text });
    const section = exportSection(page, text, md);
    size += encoder.encode(section).length + 2;
    if (size > 63 * 1024 * 1024) throw new Error('所选正文过长，请缩小页码范围后再导出。');
    sections.push(section);
    if (performance.now() - lastPaint > 26) {
      await new Promise(resolve => setTimeout(resolve, 0));
      lastPaint = performance.now();
    }
  }
  progress?.(to - from + 1, to);
  return { ...report, pages, get content() { return sections.join('\n\n') + '\n'; },
    replacePage(index, value) {
      const current = pages[index];
      if (!current || !value.trim()) throw new Error('请输入校对内容。');
      const missing = current.source === '无文字' || current.source === '读取失败';
      if (missing) {
        const list = current.source === '无文字' ? this.blank : this.failed;
        const at = list.indexOf(current.page);
        if (at >= 0) list.splice(at, 1);
        this.written++;
      }
      if (current.source !== '已校对') this.reviewed++;
      if (current.source.includes('OCR')) this.recognized--;
      this.characters += Array.from(value.replace(/\s/gu, '')).length -
        (missing ? 0 : Array.from(current.text.replace(/\s/gu, '')).length);
      current.text = value;
      current.source = '已校对';
      sections[index + 2] = exportSection(current.page, value, md);
    } };
}

function exportSection(page, text, md) {
  // Literal text in a Markdown indented block cannot become a link, HTML or an embedded image.
  return (md ? '## ' : '') + '第 ' + page + ' 页\n\n' + (md ? text.replace(/^/gmu, '    ') : text);
}

export function openTextExport({ book, page, read, saveText, notify, correct, capture, canVerify }) {
  if (!book || book.protected || document.querySelector('#text-export')) return;
  const title = bookDisplayTitle(book);
  const dialog = node('dialog', { id: 'text-export', 'aria-labelledby': 'text-export-title' });
  const total = book.pageCount;
  const number = (label, value) => node('input', { type: 'number', min: 1, max: total, step: 1, value, 'aria-label': label });
  const start = number('起始页', page), end = number('结束页', page);
  const format = select('文件格式', [['txt', '纯文本  .txt'], ['md', 'Markdown  .md']], 'txt', () => {});
  const scan = node('input', { type: 'checkbox', checked: book.kind === 'pdf' });
  const verify = node('input', { type: 'checkbox', checked: !!canVerify });
  const status = node('p', { role: 'status' });
  const meter = node('progress', { value: 0, max: 1 });
  const details = node('div', { class: 'te-details' });
  const control = (text, run, cls = '') => node('button', { type: 'button', class: cls, onclick: run }, text);
  let job, snapshot;
  const cancel = control('关闭', () => job ? job.abort() : dialog.requestClose());
  const run = control('提取文字', prepare, 'te-primary');
  const save = control('保存文件', async () => {
    if (!snapshot || job) return;
    save.disabled = true;
    try {
      const range = snapshot.from === snapshot.to ? snapshot.from : snapshot.from + '-' + snapshot.to;
      if (await saveText(title + '-正文-' + range + '.' + snapshot.format, snapshot.data.content)) {
        dialog.close();
        notify('已导出正文，共 ' + snapshot.data.written + ' 页有文字。');
      }
    } catch (error) { status.textContent = error.message; }
    finally { save.disabled = false; }
  }, 'te-primary');
  let editing = false;
  function refreshReport(result) {
    status.textContent = '有文字 ' + result.written + ' 页 · 校对 ' + result.reviewed + ' 页 · OCR ' +
      result.recognized + ' 页 · 共 ' + result.characters.toLocaleString('zh-CN') + ' 字';
    details.querySelectorAll('.te-alert').forEach(alert => alert.remove());
    for (const [pages, label] of [[result.blank, '无文字'], [result.failed, '失败']]) {
      if (pages.length) details.prepend(node('p', { class: 'te-alert' }, label + ' ' + pages.length + ' 页（' +
        pages.slice(0, 24).join('、') + (pages.length > 24 ? ' 等' : '') + '），导出时将保留页码和提示。'));
    }
  }
  function mountProof(record) {
    let index = 0, version = 0;
    const { pages } = record.data;
    const flagged = pages.flatMap(({source}, i) => ['快速 OCR','无文字','读取失败'].includes(source) ? [i] : []);
    dialog.classList.add('has-proof');
    const back = control('上一页', () => draw(index - 1));
    const next = control('下一页', () => draw(index + 1));
    const pick = number('预览页码', record.from);
    pick.min = record.from; pick.max = record.to;
    pick.addEventListener('change', () => draw((pick.valueAsNumber || record.from) - record.from));
    const flag = control('下一处待查', () => draw(flagged.find(i => i > index) ?? flagged[0]));
    flag.hidden = !flagged.length;
    const source = node('span', { class: 'te-pass' });
    const original = capture && node('div', { class: 'te-original', 'aria-label': '校对参考原页' });
    const field = node('textarea', { 'aria-label': '本页正文预览与校对', spellcheck: 'false', maxlength: 1000000 });
    const hint = node('span', { role: 'status' });
    const apply = control('保存本页校对', async () => {
      const entry = pages[index];
      if (!editing || !field.value.trim() || apply.disabled) return;
      const text = field.value;
      apply.disabled = revert.disabled = field.disabled = cancel.disabled = true;
      try {
        await correct(entry.page, text);
        record.data.replacePage(index, text);
        const at = flagged.indexOf(index);
        if (at >= 0) flagged.splice(at, 1);
        flag.hidden = !flagged.length;
        source.textContent = '已校对';
        refreshReport(record.data);
        change();
        hint.textContent = '校对结果已保存到本书。';
      } catch (error) { hint.textContent = error.message; }
      finally { field.disabled = cancel.disabled = false; change(false); }
    });
    const revert = control('恢复本页', () => { field.value = pages[index].text; change(); });
    const toolbar = node('div', { class: 'te-line te-nav' }, back, pick, next, source, flag);
    const proof = node('div', { class: 'te-proof' }, original, field);
    const actions = node('div', { class: 'te-line te-correct' }, hint, revert, apply);
    details.append(toolbar, proof, actions);
    function change(explain = true) {
      const current = pages[index];
      editing = field.value !== current.text;
      form.disabled = flag.disabled = pick.disabled = editing;
      save.disabled = editing || !record.data.written;
      back.disabled = editing || !index;
      next.disabled = editing || index === pages.length - 1;
      revert.hidden = !editing;
      revert.disabled = !editing;
      apply.disabled = !editing || !field.value.trim();
      if (explain) hint.textContent = editing ? '请先保存或恢复本页。' : '校对会同步到阅读器，原书保持不变。';
    }
    field.addEventListener('input', () => change());
    async function draw(value) {
      if (editing) return;
      const ticket = ++version;
      index = Math.max(0, Math.min(pages.length - 1, Math.trunc(value) || 0));
      const entry = pages[index];
      field.value = entry.text;
      field.scrollTop = 0;
      pick.value = entry.page;
      source.textContent = entry.source;
      change();
      if (!original) return;
      original.textContent = '正在载入原页…';
      try {
        const url = await capture(entry.page);
        if (ticket !== version || !original.isConnected) return;
        if (!url) throw new Error();
        const image = node('img', { src:url, alt:'第 ' + entry.page + ' 页原图', title:'点击放大或缩小原页' });
        image.addEventListener('click', () => image.classList.toggle('enlarged'));
        original.replaceChildren(image);
        original.scrollTop = original.scrollLeft = 0;
      } catch { if (ticket === version) original.textContent = '本页原图暂不可用。'; }
    }
    draw(0);
  }
  function reset() {
    snapshot = null;
    run.hidden = false;
    save.hidden = true;
    save.disabled = false;
    dialog.classList.remove('has-proof');
    details.replaceChildren();
    meter.hidden = true;
    status.textContent = '优先使用校对结果，其次使用已识别文字与原书正文。';
  }
  const choose = (a, b) => { start.value = a; end.value = b; reset(); };
  const form = node('fieldset', {},
    node('div', { class: 'te-line' }, node('strong', {}, '页码范围'), control('当前页', () => choose(page, page)),
      control('整本书', () => choose(1, total))),
    node('div', { class: 'te-line' }, start, '至', end, ' / ' + total + ' 页', format),
    book.kind === 'pdf' ? node('label', {}, scan, '自动识别缺少文字的页面，首次处理可能需要较长时间') : null,
    canVerify ? node('label', {}, verify, '使用设置中的引擎复核快速 OCR 结果，保留手工校对') : null);
  form.addEventListener('input', reset);
  async function prepare() {
    if (job) return;
    job = new AbortController();
    reset();
    const from = start.valueAsNumber, to = end.valueAsNumber;
    form.disabled = run.disabled = true;
    cancel.textContent = '停止提取';
    try {
      const result = await collectReadingText({ title, from, to, total, read, format: format.value,
        scan: scan.checked, verify: verify.checked, signal: job.signal, progress(done, at) {
          meter.hidden = false; meter.max = to - from + 1; meter.value = done;
          status.textContent = '正在提取第 ' + at + ' 页 · 已处理 ' + done + ' / ' + meter.max;
        } });
      job.signal.throwIfAborted();
      refreshReport(result);
      if (result.written || capture) {
        snapshot = { data: result, from, to, format: format.value };
        run.hidden = true; save.hidden = false;
        mountProof(snapshot);
        dialog.scrollTop = 0;
        if (!result.written) { save.disabled = true; status.textContent = '未取得文字，可对照原图补写正文。'; }
        else save.focus({ preventScroll: true });
      } else status.textContent = '没有取得可导出的正文，请检查页码或识别设置。';
    } catch (error) {
      status.textContent = job.signal.aborted ? '已停止提取，已识别的页面可继续使用。' : error.message;
      meter.hidden = true;
    } finally {
      form.disabled = run.disabled = false; cancel.textContent = '关闭'; job = null;
    }
  }
  dialog.addEventListener('cancel', event => {
    if (job) { event.preventDefault(); job.abort(); }
    else if (editing) { event.preventDefault(); status.textContent = '本页还有未保存的修改，请先保存或恢复本页。'; }
  });
  dialog.addEventListener('close', () => { job?.abort(); snapshot = null; dialog.remove(); }, { once: true });
  dialog.append(node('h2', { id: 'text-export-title' }, '导出正文与 OCR'), node('p', { class: 'te-title' }, title),
    form, meter, status, details, node('footer', {}, cancel, run, save));
  document.body.append(dialog);
  reset();
  dialog.showModal();
}
