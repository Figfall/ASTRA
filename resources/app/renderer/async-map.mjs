export async function mapWithConcurrency(items, worker, limit = 4) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('并发数必须是正整数');
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}
