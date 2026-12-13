export const WHOLE_TRANSLATION_VERSION = 2;

const activeStatuses = ['queued', 'scanning', 'running'];
const scanCheckpointInterval = 350;

function abortError() {
  return new DOMException('整本翻译已暂停。', 'AbortError');
}

function validJob(book) {
  const job = book?.translationJob;
  return [1, WHOLE_TRANSLATION_VERSION].includes(job?.version) ? job : null;
}

function boundedCount(value, max = Number.MAX_SAFE_INTEGER) {
  return Math.max(0, Math.min(max, Math.trunc(Number(value) || 0)));
}

export function wholeTranslationErrorSummary(error, limit = 220) {
  const unwrapped = String(error ?? '').replace(/Error invoking remote method '[^']+':\s*Error:\s*/g, '');
  const reasons = [...new Set(unwrapped.split('；').map(part => part.trim()).filter(Boolean))]
    .filter((part, index, all) => !all.some((other, position) => position !== index && other.length > part.length && other.endsWith(part)));
  const summary = reasons.join('；');
  return summary.length <= limit ? summary : summary.slice(0, Math.max(1, limit - 1)).trimEnd() + '…';
}

export function wholeTranslationProgress(book, ahead = 0) {
  const job = validJob(book);
  if (!job) return null;
  const phase = job.phase === 'scan' ? 'scan' : 'translate';
  const scan = phase === 'scan';
  const legacy = !job.phase;
  const bookTotal = boundedCount(book.pageCount);
  const total = scan ? boundedCount(job.scanTotal ?? bookTotal) : boundedCount(job.total ?? bookTotal);
  const completed = boundedCount(scan ? job.scanned : job.completed, total);
  const meterLabel = scan ? '待译内容扫描进度' : '整本翻译进度';
  const labels = scan ? {
    queued: '等待扫描待译内容', scanning: '正在扫描待译内容', paused: '待译内容扫描已暂停',
    error: '待译内容扫描中断', idle: '整本翻译已取消',
  } : {
    queued: '等待整本翻译', running: '正在整本翻译', paused: '整本翻译已暂停',
    error: '整本翻译中断', completed: '整本翻译完成', idle: '整本翻译已取消',
  };
  const error = typeof job.error === 'string' ? job.error : '';
  const waitingAhead = job.status === 'queued' && ahead > 0 ? ahead : 0;
  const waiting = waitingAhead ? '（前面还有 ' + waitingAhead + ' 本）' : '';
  const noWork = job.status === 'completed' && !legacy && total === 0;
  const caption = noWork
    ? (job.scanPlan?.cachedPages ? '扫描完成，待译内容已有译文' : '扫描完成，未发现需要翻译的内容')
    : (labels[job.status] || '整本翻译');
  const count = noWork ? '' : completed + ' / ' + total;
  const pageUnit = scan || legacy ? '页' : '待译页';
  const text = noWork ? caption : caption + waiting + ' ' + count + ' ' + pageUnit;
  return {
    status: job.status, phase, meterLabel, completed, total, targetLanguage: job.targetLanguage || 'zh-CN',
    caption, count, pageUnit, waitingAhead, text, error, summary: wholeTranslationErrorSummary(error),
  };
}

function freshScan(pageCount, key = null) {
  return {
    phase: 'scan', scanned: 0, scanTotal: pageCount,
    scanPlan: { key, pages: [], cachedPages: 0 },
    completed: 0, total: 0, nextPage: 1,
  };
}

function reusableScan(job, key, pageCount) {
  const plan = job?.scanPlan;
  const scanned = job?.scanned;
  if (!key || plan?.key !== key || job.scanTotal !== pageCount || !Number.isSafeInteger(scanned) ||
      scanned < 0 || scanned > pageCount || !Array.isArray(plan.pages) ||
      !Number.isSafeInteger(plan.cachedPages) || plan.cachedPages < 0 || plan.cachedPages + plan.pages.length > scanned) return false;
  let last = 0;
  for (const entry of plan.pages) {
    if (!entry || !Number.isSafeInteger(entry.page) || entry.page <= last || entry.page > scanned ||
        typeof entry.fingerprint !== 'string' || !entry.fingerprint) return false;
    last = entry.page;
  }
  return job.phase === 'scan' || (job.phase === 'translate' && scanned === pageCount &&
    job.total === plan.pages.length && Number.isSafeInteger(job.completed) && job.completed >= 0 && job.completed <= job.total);
}

function inspectedPage(inspection) {
  if (!Number.isSafeInteger(inspection?.requiredCount) || !Number.isSafeInteger(inspection.pendingCount) ||
      inspection.pendingCount < 0 || inspection.pendingCount > inspection.requiredCount ||
      typeof inspection.fingerprint !== 'string' || !inspection.fingerprint) {
    throw new Error('未能识别页面的待译内容。');
  }
  return inspection;
}

function prefetchPages(read, first, last, limit) {
  const pending = new Map();
  let next = first;
  function fill() {
    while (next <= last && pending.size < limit) {
      const page = next++;
      const result = Promise.resolve().then(() => read(page));
      // Later pages may fail before the ordered consumer reaches them.
      void result.catch(() => {});
      pending.set(page, result);
    }
  }
  fill();
  return async page => {
    const source = await pending.get(page);
    pending.delete(page);
    fill();
    return source;
  };
}

/**
 * Scan the whole source before submitting model requests. Persist only page
 * identifiers and fingerprints. The current run reuses page text from memory,
 * while a reopened document checks its revision and any reloaded page.
 */
export function createWholeTranslationQueue(options) {
  const entries = new Map();
  const now = options.now || Date.now;
  const scanConcurrency = boundedCount(options.scanConcurrency, 8) || 1;
  let pumping = false;
  let closed = false;
  let pausedSources;

  async function save(id, patch, current = () => !closed) {
    if (!current()) return undefined;
    const value = await options.edit(id, book => {
      if (!current()) return {};
      return { translationJob: {
        ...validJob(book), ...patch, version: WHOLE_TRANSLATION_VERSION, updatedAt: now(),
      } };
    });
    if (value && current()) options.changed?.(value);
    return current() ? value : undefined;
  }

  function entryFor(id) {
    let entry = entries.get(id);
    if (!entry) {
      entry = { id, queued: false, ready: false, running: false, stopping: false, generation: 0, controller: null };
      entries.set(id, entry);
    }
    return entry;
  }

  function release(entry) {
    if (entries.get(entry.id) === entry && !entry.queued && !entry.running && !entry.stopping) entries.delete(entry.id);
  }

  async function enqueue(id, settings = {}) {
    if (closed || (settings.restoring && entries.has(id))) return null;
    if (settings.restart && pausedSources?.id === id) pausedSources = undefined;
    let targetLanguage = settings.targetLanguage || options.target?.() || 'zh-CN';
    const entry = entryFor(id);
    if ((entry.queued || (entry.running && !entry.controller?.signal.aborted)) && !settings.restart &&
        (!settings.targetLanguage || settings.targetLanguage === entry.targetLanguage)) {
      return (await options.get(id))?.translationJob;
    }
    const generation = ++entry.generation;
    entry.controller?.abort(abortError());
    entry.controller = new AbortController();
    entry.ready = false;
    entry.queued = true;
    entry.stopping = false;
    entry.targetLanguage = targetLanguage;
    entry.checkpoint = null;
    const { signal } = entry.controller;
    const current = () => !closed && entry.generation === generation && !signal.aborted;
    try {
      const book = await options.get(id);
      if (!current() || !book || book.protected || !book.pageCount) return null;
      const previous = validJob(book);
      if (settings.restoring) {
        if (!activeStatuses.includes(previous?.status)) return null;
        targetLanguage = previous.targetLanguage || 'zh-CN';
        entry.targetLanguage = targetLanguage;
      }
      const resume = !settings.restart && previous?.version === WHOLE_TRANSLATION_VERSION &&
        previous.targetLanguage === targetLanguage && previous.scanPlan && ['scan', 'translate'].includes(previous.phase) &&
        [...activeStatuses, 'paused', 'error', 'idle'].includes(previous.status);
      const job = await save(id, {
        ...(resume ? {} : freshScan(book.pageCount)),
        status: 'queued', targetLanguage, error: '',
      }, current);
      if (job && current()) entry.ready = true;
      return job?.translationJob || null;
    } finally {
      if (current() && !entry.ready) {
        entry.queued = false;
        release(entry);
      }
      pump();
    }
  }

  async function run(entry, generation) {
    const { id, controller } = entry;
    const { signal } = controller;
    const current = () => !closed && entry.generation === generation && !signal.aborted;
    const check = () => { if (!current()) throw abortError(); };
    let doc;
    let ownedSources;
    const flushScan = () => Promise.resolve().then(() => options.flushScan?.(doc)).catch(() => {});
    try {
      check();
      const book = await options.get(id);
      check();
      const job = validJob(book);
      if (!job || book.protected) return;
      const targetLanguage = job.targetLanguage;
      doc = await options.open(book, signal);
      check();
      const pageCount = doc.pageCount;
      if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new Error('无法读取整本页数。');
      const candidateKey = await options.scanKey?.(doc, book);
      check();
      const key = typeof candidateKey === 'string' && candidateKey ? candidateKey : null;
      const reuse = reusableScan(job, key, pageCount);
      let progress = reuse ? job : freshScan(pageCount, key);
      const cached = pausedSources?.id === id ? pausedSources : undefined;
      const sources = reuse && cached?.key === key && cached.targetLanguage === targetLanguage ? cached.sources : new Map();
      if (cached) pausedSources = undefined;
      entry.sources = ownedSources = { generation, id, key, targetLanguage, sources };
      // Updating the checkpoint before an asynchronous save preserves the last
      // fully inspected page if the reader is paused during a database write.
      const checkpoint = (status, next) => {
        progress = { ...next, status };
        entry.checkpoint = progress;
      };
      const inspect = async (source, page, existing = book) => {
        check();
        const info = inspectedPage(await options.scanPage(source, existing, page, targetLanguage, signal));
        check();
        return info;
      };
      const saveScanProgress = async () => {
        const snapshot = { ...progress, scanPlan: { ...progress.scanPlan, pages: progress.scanPlan.pages.slice() } };
        await Promise.all([save(id, snapshot, current), flushScan()]);
      };
      // If OCR returned different text after reopening, reconstruct the plan
      // before sending that page to the model. Completed translations stay cached.
      for (;;) {
        if (progress.phase === 'scan') {
          let { scanned } = progress;
          let { cachedPages } = progress.scanPlan;
          const pages = progress.scanPlan.pages.slice();
          checkpoint('scanning', progress);
          await save(id, progress, current);
          check();
          let lastReport = now();
          const reader = new AbortController();
          const readingSignal = AbortSignal.any([signal, reader.signal]);
          const take = prefetchPages(page => options.readPage(doc, book, page, readingSignal),
            scanned + 1, pageCount, scanConcurrency);
          try {
            for (let page = scanned + 1; page <= pageCount; page++) {
              check();
              try {
                const source = await take(page);
                const info = await inspect(source, page);
                if (info.pendingCount > 0) {
                  pages.push({ page, fingerprint: info.fingerprint });
                  sources.set(page, source);
                } else if (info.requiredCount > 0) cachedPages++;
              } catch (error) {
                check();
                throw new Error('扫描第 ' + page + ' 页失败：' + (error?.message || error));
              }
              scanned = page;
              checkpoint('scanning', { ...progress, phase: 'scan', scanned, scanTotal: pageCount,
                scanPlan: { key, pages, cachedPages } });
              if (scanned < pageCount && now() - lastReport >= scanCheckpointInterval) {
                await saveScanProgress();
                lastReport = now();
              }
            }
          } finally {
            reader.abort();
          }
          checkpoint(pages.length ? 'running' : 'completed', {
            ...progress, phase: 'translate', total: pages.length, completed: 0, nextPage: pages[0]?.page ?? pageCount + 1,
          });
          await saveScanProgress();
        } else {
          checkpoint('running', progress);
          await save(id, progress, current);
        }
        check();
        if (!progress.total) return;

        const { pages } = progress.scanPlan;
        let stale = false;
        for (let index = progress.completed; index < pages.length; index++) {
          check();
          const latest = await options.get(id);
          check();
          if (!latest) return;
          const { page, fingerprint } = pages[index];
          let source = sources.get(page);
          let pending = true;
          if (source === undefined) {
            source = await options.readPage(doc, latest, page, signal);
            const reloaded = await inspect(source, page, latest);
            if (reloaded.fingerprint !== fingerprint) {
              stale = true;
              break;
            }
            pending = reloaded.pendingCount > 0;
          }
          if (pending) {
            const result = await options.translatePage(source, latest, page, targetLanguage, signal);
            check();
            if (!result) throw abortError();
            if (result.failures?.length) {
              const detail = result.failures.map(item => item?.message).filter(Boolean).join('；');
              throw new Error('第 ' + page + ' 页有 ' + result.failures.length + ' 段未完成' + (detail ? '：' + detail : ''));
            }
          }
          sources.delete(page);
          checkpoint(index + 1 === pages.length ? 'completed' : 'running', {
            ...progress, completed: index + 1, nextPage: pages[index + 1]?.page ?? pageCount + 1, error: '',
          });
          await save(id, progress, current);
        }
        if (!stale) return;
        sources.clear();
        checkpoint('scanning', freshScan(pageCount, key));
      }
    } catch (error) {
      if (current()) {
        await save(id, {
          ...entry.checkpoint, status: 'error', error: String(error?.message || error).slice(0, 1200),
        }, current).catch(() => {});
      }
    } finally {
      if (doc) await flushScan();
      // An asynchronous PDF shutdown must not block other books.
      if (doc) void Promise.resolve().then(() => doc.close()).catch(() => {});
      entry.running = false;
      if (entry.sources === ownedSources) entry.sources = undefined;
      release(entry);
    }
  }

  function nextEntry() {
    return [...entries.values()].find(entry => entry.queued && !entry.running);
  }

  function pump() {
    if (pumping || closed || !nextEntry()?.ready) return;
    pumping = true;
    void (async () => {
      try {
        while (!closed) {
          const entry = nextEntry();
          if (!entry?.ready) break;
          entry.ready = false;
          entry.queued = false;
          entry.running = true;
          await run(entry, entry.generation);
        }
      } finally {
        pumping = false;
        if (!closed && nextEntry()?.ready) pump();
      }
    })();
  }

  async function stop(id, status) {
    if (closed) return;
    const entry = entryFor(id);
    const inFlight = entry.sources;
    if (status === 'paused' && inFlight?.generation === entry.generation && inFlight.key) pausedSources = inFlight;
    else if (status === 'idle' && pausedSources?.id === id) pausedSources = undefined;
    const generation = ++entry.generation;
    entry.queued = false;
    entry.ready = false;
    entry.stopping = true;
    entry.controller?.abort(abortError());
    const current = () => !closed && entry.generation === generation;
    try {
      // Records for completed translations advance only through a committed
      // queue write. A scan can safely keep its last in-memory inspection.
      const scan = entry.checkpoint?.phase === 'scan' ? entry.checkpoint : null;
      await save(id, { ...scan, status, error: '' }, current);
    } finally {
      if (entry.generation === generation) entry.stopping = false;
      release(entry);
      pump();
    }
  }

  return {
    enqueue,
    pause: id => stop(id, 'paused'),
    cancel: id => stop(id, 'idle'),
    waitingAhead(id) {
      return Math.max(0, [...entries.values()].filter(entry => entry.queued || entry.running)
        .findIndex(entry => entry.id === id));
    },
    async restore() {
      if (closed) return;
      const books = await options.list();
      for (const listed of books) {
        if (!activeStatuses.includes(validJob(listed)?.status)) continue;
        await enqueue(listed.id, { restoring: true });
      }
    },
    close() {
      closed = true;
      for (const entry of entries.values()) entry.controller?.abort(abortError());
      entries.clear();
      pausedSources = undefined;
    },
    _inspect() {
      return { pumping, entries: [...entries.values()].map(({ id, queued, running, generation }) => ({ id, queued, running, generation })) };
    },
  };
}
