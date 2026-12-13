export function createProgressScale(pageCount) {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new RangeError('页数必须是正整数');
  const ticks = Math.max(1, Math.min(1000, Math.floor(0x7fffffff / pageCount)));
  const maximum = pageCount * ticks;

  return {
    ticks,
    maximum,
    pageAt(value) {
      const position = Number.isFinite(value) ? Math.max(0, value) : 0;
      return Math.min(pageCount, 1 + Math.floor(position / ticks));
    },
    valueAt({ page = 1, sentence = 0, total = 0, finished = false } = {}) {
      if (finished) return maximum;
      const currentPage = Number.isFinite(page) ? Math.min(pageCount, Math.max(1, Math.trunc(page))) : 1;
      const count = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0;
      const currentSentence = Number.isFinite(sentence) ? Math.max(0, Math.trunc(sentence)) : 0;
      const offset = Math.floor(Math.min(currentSentence, Math.max(0, count - 1)) * ticks / Math.max(1, count));
      return (currentPage - 1) * ticks + offset;
    },
    percent(value) {
      const position = Number.isFinite(value) ? Math.min(maximum, Math.max(0, value)) : 0;
      return `${(position / maximum * 100).toFixed(1)}%`;
    },
  };
}
