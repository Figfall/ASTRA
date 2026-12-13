import { paginateText } from './text-pagination.mjs';

const normalized = value => String(value || '').replace(/\s+/gu, ' ').trim();

function nearestRange(ranges, index) {
  if (!ranges.length) return null;
  const selected = ranges[Math.max(0, Math.min(index, ranges.length - 1))];
  if (selected?.end >= selected?.start) return selected;
  for (let distance = 1; distance < ranges.length; distance++) {
    const after = ranges[index + distance];
    if (after?.end >= after?.start) return after;
    const before = ranges[index - distance];
    if (before?.end >= before?.start) return before;
  }
  return null;
}

function snippetPage(pageText, range, needle, matches) {
  if (matches.has(needle)) return matches.get(needle);
  let match = null;
  for (let page = range.start; page <= range.end; page++) {
    if (!pageText(page).includes(needle)) continue;
    match = page;
    break;
  }
  matches.set(needle, match);
  return match;
}

function pageIllustrations(section, pages, firstPage, output) {
  if (!section.illustrations?.length) return;
  let cursor = 0, illustrationIndex = 0;
  const starts = [];
  for (const page of pages) {
    const start = section.text.indexOf(page, cursor);
    if (start < 0) return;
    starts.push(start);
    cursor = start + page.length;
  }
  for (const [index, page] of pages.entries()) {
    const boundary = starts[index + 1] ?? Infinity;
    const figures = [];
    while (section.illustrations[illustrationIndex]?.offset < boundary) {
      const illustration = section.illustrations[illustrationIndex++];
      const offset = Math.min(page.length, Math.max(0, illustration.offset - starts[index]));
      figures.push({ ...illustration, offset });
    }
    if (figures.length) output.set(firstPage + index, figures);
  }
}

const indexedOutlineMinPages = 1024;
const indexedOutlineMinQueries = 512;

function outlineSignature(text, index) {
  // Hash three UTF-16 code units without allocating a substring per page position.
  return Math.imul(text.charCodeAt(index) * 65536 + text.charCodeAt(index + 1), 0x9e3779b1) ^
    text.charCodeAt(index + 2);
}

function indexOutlineSnippets(pages, range, needles, matches) {
  const frequencies = new Map();
  for (const needle of needles) {
    for (let index = 0; index <= needle.length - 3; index++) {
      const signature = outlineSignature(needle, index);
      frequencies.set(signature, (frequencies.get(signature) ?? 0) + 1);
    }
  }

  const buckets = new Map();
  for (const needle of needles) {
    let rarest;
    let frequency = Infinity;
    for (let index = 0; index <= needle.length - 3; index++) {
      const signature = outlineSignature(needle, index);
      const count = frequencies.get(signature);
      if (count > frequency) continue;
      rarest = signature;
      frequency = count;
    }
    if (!buckets.has(rarest)) buckets.set(rarest, new Set());
    buckets.get(rarest).add(needle);
    matches.set(needle, null);
  }

  const tested = new Set();
  for (let page = range.start; page <= range.end && buckets.size; page++) {
    const text = normalized(pages[page - 1]);
    tested.clear();
    for (let index = 0; index <= text.length - 3 && buckets.size; index++) {
      const signature = outlineSignature(text, index);
      const candidates = buckets.get(signature);
      if (!candidates || tested.has(signature)) continue;
      tested.add(signature);
      // A signature selects candidates. Exact matches still use page order and includes().
      for (const needle of candidates) {
        if (!text.includes(needle)) continue;
        matches.set(needle, page);
        candidates.delete(needle);
      }
      if (!candidates.size) buckets.delete(signature);
    }
  }
}

function resolveDocumentOutline(pages, ranges, outline) {
  const normalizedPages = [];
  const pageText = page => (normalizedPages[page - 1] ??= normalized(pages[page - 1]));
  const lookups = new Map();
  const deferred = [];

  function pageFor(range, needle, shorter, matches, target, exact) {
    const match = needle && snippetPage(pageText, range, needle, matches);
    if (match) {
      const source = pages[match - 1];
      const offset = source.indexOf(needle);
      // A unique exact source match can locate a heading below the page start.
      if (exact && offset > 0 && source.indexOf(needle, offset + 1) < 0) target.location = { offset, text: needle };
      return match;
    }
    return (shorter && snippetPage(pageText, range, shorter, matches)) || Math.min(range.start, pages.length);
  }

  function locate(entry, target) {
    if (entry?.page === null) return null;
    if (Number.isInteger(entry?.page) && entry.page > 0) return Math.min(entry.page, pages.length);
    const range = nearestRange(ranges, Number.isInteger(entry?.section) ? entry.section : 0);
    if (!range) return null;
    const fragment = String(entry?.fragment || '').replace(/^#/u, '');
    let lookup = lookups.get(range);
    if (!lookup) {
      const anchors = new Map();
      for (const item of range.anchors || []) {
        if (!anchors.has(item.id)) anchors.set(item.id, item);
        if (!anchors.has(item.name)) anchors.set(item.name, item);
      }
      lookup = { anchors, matches: new Map() };
      lookups.set(range, lookup);
    }
    const hint = normalized(lookup.anchors.get(fragment)?.text || entry?.title);
    const needle = hint.slice(0, 160);
    const exact = needle === hint;
    const shorter = needle.length > 60 ? needle.slice(0, 60) : '';
    if (needle.length >= 3 && range.end - range.start + 1 >= indexedOutlineMinPages) {
      lookup.needles ??= new Set();
      lookup.needles.add(needle);
      if (shorter) lookup.needles.add(shorter);
      deferred.push({ range, needle, shorter, lookup, target, exact });
      return null;
    }
    return pageFor(range, needle, shorter, lookup.matches, target, exact);
  }

  function resolveOutline(entries) {
    const result = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const titleText = normalized(entry?.title).slice(0, 240);
      if (!titleText) continue;
      const children = resolveOutline(entry.children);
      const target = { title: titleText, page: null, children,
        ...(Number.isInteger(entry.level) ? { level: Math.max(1, Math.min(6, entry.level)) } : {}) };
      target.page = locate(entry, target);
      result.push(target);
    }
    return result;
  }

  const embedded = resolveOutline(outline);
  const result = embedded.length ? embedded : ranges.flatMap((range, sectionIndex) => (range.headings || []).flatMap(heading => {
    const title = normalized(heading.title).slice(0, 240);
    if (!title) return [];
    const target = { title, level: Math.max(1, Math.min(6, heading.level || 1)), page: null, children: [] };
    target.page = locate({ section: sectionIndex, title: heading.title, fragment: heading.fragment }, target);
    return [target];
  }));

  for (const [range, lookup] of lookups) {
    if (lookup.needles?.size >= indexedOutlineMinQueries) indexOutlineSnippets(pages, range, lookup.needles, lookup.matches);
  }
  for (const { range, needle, shorter, lookup, target, exact } of deferred) {
    target.page = pageFor(range, needle, shorter, lookup.matches, target, exact);
  }
  return result;
}

// Retain an opening heading only where the first printed lines match the
// section's own markup. Do not add a title to the text or change its offsets.
function epubOpening(section, page) {
  const heading = section.headings?.[0];
  if (!heading?.title || heading.level > 3 || heading.title.length > 100 || !page) return;
  const compact = value => value.replace(/\s+/gu, '');
  const title = compact(heading.title);
  if (!title) return;
  let end = 0;
  for (let i = 0; i < 4; ++i) {
    const next = page.indexOf('\n', end);
    const printed = page.slice(0, next < 0 ? page.length : next).trimEnd();
    if (printed.length > 130) break;
    const line = compact(printed);
    if (line === title) return printed;
    if (next < 0 || !title.startsWith(line)) break;
    end = next + 1;
  }
}

/**
 * Shared reflowable-document adapter. Keeping the existing text layout shape means
 * bookmarks, progress, search, translation and narration work for every importer.
 */
export function createPagedDocument({ format, title = '', sections, outline = [], cover }) {
  if (!Array.isArray(sections)) throw new TypeError('Expected document sections');
  const pages = [];
  const illustrationsByPage = new Map();
  const openings = new Map();
  const ranges = sections.map(section => {
    const start = pages.length + 1;
    const sectionPages = paginateText(section.text || '');
    pageIllustrations(section, sectionPages, start, illustrationsByPage);
    if (format === 'epub') {
      const heading = epubOpening(section, sectionPages[0]);
      if (heading) openings.set(start, heading);
    }
    for (const page of sectionPages) pages.push(page);
    return { start, end: pages.length, headings: section.headings, anchors: section.anchors };
  });
  if (!pages.length || !pages.some(page => page.trim())) throw new Error('文件没有可读取的正文内容。');
  let outlineSource = { ranges, outline };
  let resolvedOutline;

  return {
    kind: 'text', format, title: normalized(title).slice(0, 240), pageCount: pages.length,
    async layout(pageNumber) {
      const illustrations = illustrationsByPage.get(pageNumber);
      return { pageNumber, text: pages[pageNumber - 1] || '', blocks: [], spans: [], excluded: [],
        ...(openings.has(pageNumber) ? { epubOpening: openings.get(pageNumber) } : {}),
        ...(illustrations ? { illustrations: illustrations.map(figure => ({ ...figure })) } : {}) };
    },
    async outline() {
      if (outlineSource) {
        resolvedOutline = resolveDocumentOutline(pages, outlineSource.ranges, outlineSource.outline);
        outlineSource = undefined;
      }
      return resolvedOutline;
    },
    ...(typeof cover === 'function' ? { cover } : {}),
    async close() {},
  };
}
