import { ocrLayoutVersion } from './automatic-reading.mjs';
import { imagePagePolicyVersion } from './pdf-image-pages.mjs';

const maximumStoredText = 200_000;
const revisionPattern = /^[a-f\d]{64}$/u;

function sourceVariant({ format, pageCount, orientation, omitFurniture, detector, scanLayout }, version) {
  return JSON.stringify([version, format, pageCount, ocrLayoutVersion, orientation, omitFurniture, detector, scanLayout]);
}

export function wholeTranslationSourceVariant(options) {
  return sourceVariant(options, 'whole-translation-source-v3/' + imagePagePolicyVersion);
}

function usableText(text) {
  return typeof text === 'string' && text.length <= maximumStoredText && Boolean(text.trim());
}

function missingPageRanges(pages, pageCount) {
  // A broad scan is cheaper when most pages are missing or the gaps are scattered.
  if (pages.size * 4 < pageCount) return undefined;
  const ranges = [];
  for (let page = 1; page <= pageCount; page++) {
    if (pages.has(page)) continue;
    if (ranges.length === 16) return undefined;
    const first = page;
    while (page < pageCount && !pages.has(page + 1)) page++;
    ranges.push([first, page]);
  }
  return ranges;
}

export async function openWholeTranslationSourceCache(options) {
  const { cache, bookId, revision, pageCount, format, orientation, omitFurniture, detector, scanLayout,
    protectedByPassword, signal } = options;
  if (!cache || protectedByPassword || !bookId || typeof revision !== 'string' || !revisionPattern.test(revision) ||
      !Number.isSafeInteger(pageCount) || pageCount < 1 || !format) return null;

  const variant = wholeTranslationSourceVariant(options);
  const validPage = page => Number.isSafeInteger(page) && page >= 1 && page <= pageCount;

  async function load(key, select, ranges) {
    const entries = new Map();
    try {
      for (const { page, layout } of await cache.load(bookId, revision, key, pageCount, ranges)) {
        if (!validPage(page)) continue;
        const value = select(layout);
        if (value !== undefined) entries.set(page, value);
      }
    } catch { /* A damaged or unavailable cache can be rebuilt from the original document. */ }
    signal?.throwIfAborted();
    return entries;
  }

  signal?.throwIfAborted();
  const selectText = layout => layout?.text === '' || usableText(layout?.text) ? layout.text : undefined;
  const pages = await load(variant, selectText);
  let native;
  let ocr;
  let legacy;
  if (pages.size < pageCount) {
    const ranges = missingPageRanges(pages, pageCount);
    [legacy, native, ocr] = await Promise.all([
      load(sourceVariant(options, 'whole-translation-source-v2'), selectText, ranges),
      load('native-v2/' + orientation + '/' + omitFurniture, layout => {
        if (typeof layout?.text !== 'string' || typeof layout.needsImageOcr !== 'boolean') return undefined;
        return { text: layout.text, needsImageOcr: layout.needsImageOcr };
      }, ranges),
      load('ocr-reading-v1/' + detector + '/' + scanLayout, layout => {
        if (layout?.ocrLayoutVersion !== ocrLayoutVersion || !usableText(layout.text) ||
            layout.ocrEngine !== detector || typeof layout.ocrSupplemental !== 'boolean') return undefined;
        return { text: layout.text, supplemental: layout.ocrSupplemental };
      }, ranges),
    ]);
  }

  const pending = new Map();
  let writes = Promise.resolve();
  return {
    get complete() { return pages.size === pageCount; },
    get(page) { return pages.get(page); },
    getLegacy(page) { return legacy?.get(page); },
    getNative(page) { return native?.get(page); },
    getOcr(page, supplemental) {
      const entry = ocr?.get(page);
      return entry?.supplemental === supplemental ? entry?.text : undefined;
    },
    remember(page, text, { needsOcr = false, usedEngine, verifiedBlank = false } = {}) {
      if (verifiedBlank && typeof text === 'string' && !text.trim()) text = '';
      if (!validPage(page) || (!usableText(text) && !(verifiedBlank && text === '')) || pages.get(page) === text ||
          ((needsOcr || usedEngine !== undefined) && usedEngine !== detector)) return;
      pages.set(page, text);
      pending.set(page, text);
    },
    flush() {
      writes = writes.then(async () => {
        if (!pending.size) return;
        const batch = [...pending].map(([page, text]) => ({ page, layout: { text } }));
        try { await cache.saveMany(bookId, revision, variant, batch); }
        catch { return; }
        for (const { page, layout } of batch) {
          if (pending.get(page) === layout.text) pending.delete(page);
        }
      });
      return writes;
    },
  };
}
