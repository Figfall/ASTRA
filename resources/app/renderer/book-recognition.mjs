const parallelPages = 3;
const batchSize = 6;

export async function recognizeBookPages({ pageCount, startPage = 1, completed, readPage, recognizePage,
  priorityPage = () => startPage, ocrConcurrency = () => 1, commit, signal }) {
  const queue = new Set(Array.from({ length: pageCount }, (_, index) => 1 + (index + startPage - 1) % pageCount)
    .filter(page => !completed.has(page)));
  // Keep advancing the same iterator so consumed pages are skipped only once.
  const pendingPages = queue.values();
  let ocrCapacity;
  const runningOcr = new Set();
  const outcomes = [];
  let committing;
  let commitError;
  function flush() {
    committing ??= Promise.resolve().then(async () => {
      while (outcomes.length) await commit(outcomes.splice(0));
    }).catch(error => { commitError = error; }).finally(() => { committing = undefined; });
    return committing;
  }
  async function readQueue() {
    let lastYield = performance.now();
    while (queue.size && !signal?.aborted && !commitError) {
      if (committing) await committing;
      if (!queue.size || signal?.aborted || commitError) break;
      const priority = priorityPage();
      const page = queue.has(priority) ? priority : pendingPages.next().value;
      queue.delete(page);
      let result;
      let scanned = false;
      try {
        result = await readPage(page, signal);
        signal?.throwIfAborted();
        if (result.needsOcr) {
          scanned = true;
          const capacity = await (ocrCapacity ??= Promise.resolve().then(ocrConcurrency).then(count => count === 2 ? 2 : 1, () => 1));
          while (runningOcr.size >= capacity && !signal?.aborted && !commitError) await Promise.race(runningOcr);
          signal?.throwIfAborted();
          if (commitError) break;
          const job = recognizePage(page, result, signal);
          const finished = Promise.resolve(job).then(() => {}, () => {}).finally(() => runningOcr.delete(finished));
          runningOcr.add(finished);
          result = await job;
        }
        outcomes.push({ page, result });
      } catch (error) {
        if (!signal?.aborted) {
          outcomes.push({ page, result, error });
          scanned = true;
        }
      }
      if (!commitError && (scanned || outcomes.length >= batchSize || page === priority)) await flush();
      if (performance.now() - lastYield >= 24 && !signal?.aborted) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallelPages, queue.size) }, readQueue));
  if (!commitError && outcomes.length) await flush();
  if (commitError) throw commitError;
}
