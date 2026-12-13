export function sourceMap(books) {
  const map = new Map();
  for (const book of books) if (book.source) map.set(book.source, book);
  return map;
}

export function importProgress(current, total, failures = 0) {
  const totalCount = Math.max(0, total);
  const currentCount = Math.min(Math.max(0, current), totalCount);
  const failedCount = Math.max(0, failures);
  return `正在导入 ${currentCount}/${totalCount} 本书${failedCount ? `，另有 ${failedCount} 本未导入` : ''}…`;
}

export function importSummary(count, acceptedCount, queued = 0) {
  if (count) return `已导入 ${count} 本书${queued ? `，${queued} 本已自动开始整本翻译` : ''}。`;
  return acceptedCount ? '所选书籍已在书架中，未创建新的整本任务。' : '没有书籍导入成功。';
}

export function nextFrame() {
  return new Promise(resolve => setTimeout(resolve, 0));
}
