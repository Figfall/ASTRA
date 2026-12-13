import { passage, partsOf, quoteLimit, resolvePassage, noteColors } from './notebook-model.mjs';

// Source whitespace belongs to the text stream. Generated translations, images
// and search feedback must not be recorded or painted over.
const omitted = '.translation, .translation-source, .filtered-hit, .missing-text, figure, [hidden], [aria-hidden="true"]';
export function sourceMap(article) {
  const walker = article.ownerDocument.createTreeWalker(article, 4); // SHOW_TEXT
  const runs = [];
  let text = '';
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.length || node.parentElement.closest(omitted)) continue;
    runs.push({ node, start: text.length, end: text.length + node.length });
    text += node.data;
  }
  return { text, runs };
}

function selectedPart(article, range) {
  const { text, runs } = sourceMap(article);
  let start, end;
  for (const run of runs) {
    if (!range.intersectsNode(run.node)) continue;
    const a = run.node === range.startContainer ? range.startOffset : 0;
    const b = run.node === range.endContainer ? range.endOffset : run.node.length;
    if (b <= a) continue;
    start ??= run.start + a;
    end = run.start + b;
  }
  if (start != null) return passage(Number(article.dataset.sourcePage), text, start, end);
}

function articleFor(node) {
  return (node.nodeType === 1 ? node : node.parentElement)?.closest('.reflow-text[data-source-page]');
}

export function selectedQuote(application, getReading) {
  const selection = application.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const stage = application.querySelector('#reading-stage');
  if (!stage || stage.getAttribute('aria-busy') === 'true') return;
  const range = selection.getRangeAt(0);
  const first = articleFor(range.startContainer), last = articleFor(range.endContainer);
  if (!first || !last || !stage.contains(first) || !stage.contains(last)) return;
  const parts = [];
  let length = 0;
  for (const article of stage.querySelectorAll('.reflow-text[data-source-page]')) {
    if (!range.intersectsNode(article)) continue;
    let part = selectedPart(article, range);
    if (!part) continue;
    length += part.text.length;
    if (length > quoteLimit) throw new Error('一次最多摘录 32,768 个字符。请缩短选区。');
    // Resolve positional OCR against the original page for stable jumps when
    // the user switches between the comparison and reflow views.
    const source = getReading?.(article)?.text;
    if (source && !source.startsWith(part.text, part.start)) {
      const offsets = resolvePassage(source, part);
      if (offsets) part = passage(part.page, source, offsets.start, offsets.end) ?? part;
    }
    parts.push(part);
  }
  if (!parts.length) return;
  const [head, ...continuation] = parts;
  return { range, entry: { ...head, continuation } };
}

function matchingRanges(article, index, offsets) {
  const ranges = [];
  for (const run of index.runs) {
    if (run.start >= offsets.end) break;
    if (run.end <= offsets.start || !run.node.data.trim()) continue;
    const range = article.ownerDocument.createRange();
    range.setStart(run.node, Math.max(0, offsets.start - run.start));
    range.setEnd(run.node, Math.min(run.node.length, offsets.end - run.start));
    ranges.push(range);
  }
  return ranges;
}

const names = Object.keys(noteColors).map(color => 'astra-note-' + color);
const owners = new WeakMap();

// Only examine painted fragments in the clicked sentence. A wrapped line may
// have whitespace inside its bounding box, so use the real line rectangles.
export function noteAtPoint(target, x, y) {
  const registry = globalThis.CSS?.highlights;
  if (!registry || !target?.closest?.('.reflow-text')) return;
  for (const name of names.toReversed()) {
    for (const range of registry.get(name) || []) {
      if (!owners.has(range) || !target.contains(range.startContainer)) continue;
      const rect = Array.from(range.getClientRects()).find(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
      if (rect) return { range, rect, entry: owners.get(range) };
    }
  }
}

export function clearNotebookHighlights() {
  for (const name of names) globalThis.CSS?.highlights?.delete(name);
}

export function paintNotes(application, book, targetId) {
  const registry = globalThis.CSS?.highlights;
  const canPaint = registry && typeof Highlight === 'function';
  if (!book?.annotations?.length || book.protected) {
    clearNotebookHighlights();
    return;
  }
  const pages = new Map(), highlights = new Map();
  for (const entry of book.annotations) {
    if (!entry || !Object.hasOwn(noteColors, entry.color)) continue;
    for (const part of partsOf(entry)) {
      if (!pages.has(part.page)) pages.set(part.page, []);
      pages.get(part.page).push({ entry, part });
    }
  }
  let target;
  for (const article of application.querySelectorAll('#reading-stage .reflow-text[data-source-page]')) {
    const parts = pages.get(Number(article.dataset.sourcePage));
    if (!parts) continue;
    const index = sourceMap(article);
    for (const { entry, part } of parts) {
      const offsets = resolvePassage(index.text, part, index);
      if (!offsets) continue;
      const ranges = matchingRanges(article, index, offsets);
      if (entry.id === targetId && entry === part) target = ranges[0];
      if (!canPaint || !ranges.length) continue;
      const key = 'astra-note-' + entry.color;
      if (!highlights.has(key)) {
        const mark = new Highlight();
        mark.priority = -1; // Keep ASTRA's narration and full-text search above the ink.
        highlights.set(key, mark);
      }
      for (const range of ranges) {
        highlights.get(key).add(range);
        owners.set(range, entry);
      }
    }
  }
  if (canPaint) for (const name of names) {
    if (highlights.has(name)) registry.set(name, highlights.get(name));
    else registry.delete(name);
  }
  return target;
}

export function revealQuote(range) {
  if (!range?.startContainer.isConnected) return false;
  const article = articleFor(range.startContainer);
  const surface = article?.closest('.comparison-text-surface, #reading-stage');
  const first = Array.from(range.getClientRects()).find(box => box.width && box.height);
  if (!surface || !first) return false;
  const frame = surface.getBoundingClientRect();
  surface.scrollTop += first.top - frame.top - Math.min(140, surface.clientHeight * .31);
  if (first.left < frame.left || first.right > frame.right) {
    surface.scrollLeft += first.left - frame.left - 18;
  }
  return true;
}
