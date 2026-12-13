import { ocrReadingText } from './ocr-review.mjs';
import { suspectFootnoteOpening } from './ocr-acquisition.mjs';

const speechRules = 2;
export const ocrLayoutVersion = 2;

export function savedReviewedText(book, page) {
  const edit = book?.corrections?.[page];
  if (typeof edit?.text === 'string' && edit.active !== false) return edit.text;
  const review = book?.reviewedPages?.[page];
  if (!review) return undefined;
  const text = ocrReadingText(review);
  const hasManualChanges = Array.isArray(review.corrections) &&
    review.corrections.some(change => change?.source === 'manual' && change.active);
  return text.trim() || hasManualChanges ? text : undefined;
}

export function createAutomaticReading({ cache, bookId, revision, pageCount } = {}) {
  const readings = new Map();
  const persistent = cache && typeof bookId === 'string' && bookId &&
    typeof revision === 'string' && /^[a-f\d]{64}$/u.test(revision) &&
    Number.isSafeInteger(pageCount) && pageCount > 0;

  function state({ detector = 'rapid', scanLayout = 'auto', verification = false } = {}) {
    const variant = `${verification ? 'ocr-verified-v1' : 'ocr-reading-v1'}/${detector}/${scanLayout}`;
    if (!readings.has(variant)) readings.set(variant, { pages: new Map(), load: undefined });
    return { variant, reading: readings.get(variant) };
  }

  function valid(page, text) {
    return Number.isSafeInteger(page) && page >= 1 && (pageCount === undefined || page <= pageCount) &&
      typeof text === 'string';
  }

  const isLegacy = entry => entry?.text.trim() && (!(entry.ocrLayoutVersion >= 1) ||
    (entry.ocrLayoutVersion < ocrLayoutVersion && suspectFootnoteOpening(entry.text)));

  return {
    async load(options) {
      if (!persistent) return;
      const { variant, reading } = state(options);
      reading.load ??= Promise.resolve()
        .then(() => cache.load(bookId, revision, variant, pageCount))
        .then(rows => {
          for (const { page, layout } of rows) {
            if (valid(page, layout?.text) && !reading.pages.has(page)) reading.pages.set(page, layout);
          }
        }).catch(() => { reading.load = undefined; });
      await reading.load;
    },
    get(page, options) {
      return state(options).reading.pages.get(page)?.text;
    },
    ocrSource(page, options, supplemental) {
      const entry = state(options).reading.pages.get(page);
      return entry?.ocrLayoutVersion === ocrLayoutVersion && entry.ocrEngine === options.detector &&
        entry.ocrSupplemental === supplemental ? entry.text : undefined;
    },
    speechExclusions(page, options, text) {
      const entry = state(options).reading.pages.get(page);
      return entry?.text === text && entry?.speechRules === speechRules ? entry.speechExclusions : undefined;
    },
    pages(options) {
      return state(options).reading.pages.keys();
    },
    legacy(page, options) {
      const entry = state(options).reading.pages.get(page);
      return isLegacy(entry) ? entry : undefined;
    },
    *legacyPages(options) {
      for (const [page, entry] of state(options).reading.pages) if (isLegacy(entry)) yield page;
    },
    async remember(batch, options) {
      const { variant, reading } = state(options);
      const rows = [];
      for (const { page, text, speechExclusions, positioned, ocrEngine, ocrSupplemental, legacy } of batch) {
        if (!valid(page, text)) continue;
        if (legacy && (reading.pages.get(page) !== legacy || !positioned || !text.trim())) continue;
        const layout = { text,
          ...(positioned && text.trim() ? { ocrLayoutVersion, ocrEngine, ocrSupplemental } : {}),
          ...(speechExclusions?.length ? { speechExclusions, speechRules } : {}) };
        reading.pages.set(page, layout);
        rows.push({ page, layout });
      }
      if (persistent && rows.length) {
        try { await cache.saveMany(bookId, revision, variant, rows); } catch {}
      }
      return rows.length;
    },
  };
}
