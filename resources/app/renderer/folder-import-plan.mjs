import { documentBaseTitle, documentFormatInfo } from './document-formats.mjs';
import { normalizeShelfSearch } from './shelf-search.mjs';

// A name match is a suggestion. Never infer identical contents from a title or
// modify the source file. Only the normal import pipeline knows source IDs.
const priority = new Map(['epub', 'azw3', 'mobi', 'pdf', 'fb2', 'azw', 'docx', 'txt', 'markdown', 'html',
  'odt', 'rtf', 'doc', 'prc', 'djvu', 'xps', 'chm', 'cbz', 'cbr'].map((format, rank) => [format, rank]));
const fold = value => String(value).normalize('NFC').toLowerCase();
const isArchive = name => /\.(?:rar|zip)$/iu.test(name);
const compare = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' }).compare;

export function planFolder(files, books = []) {
  const onShelf = new Set();
  for (const book of books) {
    if (book.fileName) onShelf.add(fold(documentBaseTitle(book.fileName)));
    if (book.title) onShelf.add(fold(book.title));
  }
  const grouped = new Map();
  const counts = new Map();
  let unsupported = 0, count = 0, root = '';
  for (const file of files) {
    const path = String(file.webkitRelativePath || file.name).replaceAll('\\', '/');
    const directory = path.slice(0, Math.max(path.lastIndexOf('/'), 0));
    if (!root && directory) root = directory.split('/')[0];
    const info = documentFormatInfo(file.name);
    if (!info) { unsupported++; continue; }
    const { id, label } = info;
    const title = documentBaseTitle(file.name) || file.name;
    const stem = fold(title);
    // An archive can contain many unrelated works. It never replaces a book
    // or another archive, even when the file stems match.
    const key = isArchive(file.name) ? Symbol() : fold(directory) + '\0' + stem;
    if (!grouped.has(key)) {
      grouped.set(key, { title, directory, stem: typeof key === 'symbol' ? key : stem,
        onShelf: typeof key === 'string' && onShelf.has(stem),
        search: normalizeShelfSearch(directory + ' ' + title), options: [] });
    }
    grouped.get(key).options.push({ file, id, label, rank: priority.get(id) ?? priority.size });
    counts.set(id, (counts.get(id) || 0) + 1);
    count++;
  }
  const groups = Array.from(grouped.values());
  groups.sort((a, b) => compare(a.directory, b.directory) || compare(a.title, b.title));
  for (const { options } of groups) options.sort((a, b) => a.rank - b.rank);
  return { groups, counts, count, unsupported, root };
}

// Scope every bulk action, including import, to what the user filtered.
export function filterFolder(groups, { term = '', format = '', shelf = '' } = {}) {
  const words = normalizeShelfSearch(term).split(' ').filter(Boolean);
  const visible = [];
  for (const group of groups) {
    if (shelf && group.onShelf !== (shelf === 'existing')) continue;
    if (!words.every(word => group.search.includes(word))) continue;
    if (!format) { visible.push(group); continue; }
    const options = group.options.filter(entry => entry.id === format);
    if (options.length) visible.push({ ...group, options });
  }
  return visible;
}

export function chooseFolder(groups, selection, mode) {
  const best = new Map();
  for (const group of groups) {
    for (const entry of group.options) {
      if (mode === 'all') selection.add(entry.file);
      else selection.delete(entry.file);
    }
    const first = group.options[0];
    if (mode === 'preferred') selection.add(first.file);
    if (mode === 'across' && (!best.has(group.stem) || first.rank < best.get(group.stem).rank)) {
      best.set(group.stem, first);
    }
  }
  for (const entry of best.values()) selection.add(entry.file);
  return selection;
}

export function folderSelection(groups, selection) {
  let bytes = 0;
  const files = [];
  for (const { options } of groups) {
    for (const { file } of options) if (selection.has(file)) {
      files.push(file);
      bytes += file.size || 0;
    }
  }
  return { bytes, files };
}

// If the preferred edition cannot be opened, let the reader explicitly
// preview other editions in its own directory. Never import them silently.
export function alternateEditions(groups, selected) {
  const alternates = new Map();
  const chosen = new Set(selected);
  for (const { options } of groups) {
    if (options.length < 2) continue;
    const files = options.map(option => option.file);
    const attempted = files.filter(file => chosen.has(file));
    if (attempted.length !== 1) continue;
    alternates.set(attempted[0], files.filter(file => !chosen.has(file)));
  }
  return alternates;
}

// Bounded batches let the main import queue release document handles and yield
// to the renderer. An archive may expand to many books, so it runs on its own.
export function* folderBatches(files) {
  let batch = [], bytes = 0;
  const names = new Set();
  for (const file of files) {
    const archive = isArchive(file.name);
    const size = file.size || 0;
    if (batch.length && (archive || batch.length >= 12 || bytes + size > 48 * 1024 ** 2 || names.has(file.name))) {
      yield batch;
      batch = [];
      bytes = 0;
      names.clear();
    }
    if (archive) { yield [file]; continue; }
    batch.push(file);
    names.add(file.name);
    bytes += size;
  }
  if (batch.length) yield batch;
}

export async function importFolder(files, { importBatch, signal, onProgress, onFinish }, previous) {
  const report = previous
    ? { ...previous, failures: [...previous.failures], retry: new Set(previous.retry), error: '' }
    : { processed: 0, added: 0, skipped: 0, failures: [], retry: new Set(), error: '' };
  try {
    for (const batch of folderBatches(files.slice(report.processed))) {
      if (signal.aborted) break;
      const archive = batch.length === 1 && isArchive(batch[0].name);
      const progress = ({ current, total, name }) => onProgress?.(report, { current, total, name, archive });
      progress({ current: 1, total: batch.length, name: batch[0].name });
      const result = await importBatch(batch, { signal, onProgress: progress });
      const { added = 0, skipped = 0, failures = [] } = result;
      report.added += added;
      report.skipped += skipped;
      report.processed += Number.isInteger(result.processed)
        ? Math.max(0, Math.min(batch.length, result.processed)) : batch.length;
      // Distinct names per batch preserve the right file handle even when
      // different subdirectories contain files of the same name.
      for (const { name, reason } of failures) {
        const file = archive ? batch[0] : batch.find(candidate => candidate.name === name);
        if (file) report.retry.add(file);
        report.failures.push({ name, reason, path: file?.webkitRelativePath || file?.name || name });
      }
      onProgress?.(report);
      if (signal.aborted || result.processed < batch.length) break;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  } catch (error) {
    report.error = String(error?.message || error);
  } finally {
    try { await onFinish?.(); }
    catch (error) {
      report.error = [report.error, '刷新书架失败，' + (error?.message || error)].filter(Boolean).join('\n');
    }
  }
  return report;
}
