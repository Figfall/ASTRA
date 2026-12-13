const pageLimit = 24;
const characterLimit = 240_000;

function viewportEdge(surface) {
  return surface.getBoundingClientRect().top + surface.clientTop;
}

function textNodes(element) {
  const document = element.ownerDocument;
  const { SHOW_TEXT, FILTER_ACCEPT, FILTER_REJECT } = document.defaultView.NodeFilter;
  const walker = document.createTreeWalker(element, SHOW_TEXT, {
    acceptNode(text) {
      return element.hasAttribute('data-sentence') && text.parentElement.closest('.translation')
        ? FILTER_REJECT : FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) if (walker.currentNode.length) nodes.push(walker.currentNode);
  return nodes;
}

function characterRect(range, text, index) {
  range.setStart(text, index);
  range.setEnd(text, index + 1);
  return range.getBoundingClientRect();
}

function visibleTextAnchor(element, top) {
  const range = element.ownerDocument.createRange();
  let preceding = 0;
  for (const text of textNodes(element)) {
    range.selectNodeContents(text);
    if (range.getBoundingClientRect().bottom <= top) {
      preceding += text.length;
      continue;
    }
    // A wrapped sentence can occupy many lines. Find its first intersecting character
    // by measuring prefixes, whose bottom edge grows monotonically as lines wrap.
    let first = 0;
    let last = text.length - 1;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      range.setStart(text, 0);
      range.setEnd(text, middle + 1);
      if (range.getBoundingClientRect().bottom > top) last = middle;
      else first = middle + 1;
    }
    const rect = characterRect(range, text, first);
    if (rect.height > 0 && rect.bottom > top) return { offset: preceding + first, top: rect.top };
    preceding += text.length;
  }
  return null;
}

function textAnchorRect(element, offset) {
  if (!element) return null;
  const range = element.ownerDocument.createRange();
  let remaining = Math.max(0, offset || 0);
  const nodes = textNodes(element);
  for (const [index, text] of nodes.entries()) {
    if (remaining < text.length || index === nodes.length - 1) {
      const rect = characterRect(range, text, Math.min(remaining, text.length - 1));
      return rect.height ? rect : null;
    }
    remaining -= text.length;
  }
  return null;
}

export function captureReflowAnchor(surface, article, { pinEdges = false } = {}) {
  if (!article?.isConnected) return null;
  const page = Number(article.dataset.sourcePage);
  if (pinEdges) {
    const bottom = surface.scrollHeight - surface.clientHeight;
    if (surface.scrollTop <= 1) return { page, edge: 'start' };
    if (bottom > 1 && bottom - surface.scrollTop <= 1.5) return { page, edge: 'end' };
  }
  const top = viewportEdge(surface);
  const bounds = article.getBoundingClientRect();
  let nearest;
  for (const element of article.querySelectorAll('[data-sentence], [data-illustration-index], .translation')) {
    const box = element.getBoundingClientRect();
    if (box.bottom <= top || !box.height) continue;
    if (nearest && box.top > Math.max(top, nearest.top)) break;
    const { illustrationIndex, sentence } = element.dataset;
    if (illustrationIndex !== undefined) {
      const point = Math.max(top, box.top);
      return { page, illustration: Number(illustrationIndex), fraction: (point - box.top) / box.height, y: point - top };
    }
    const anchor = visibleTextAnchor(element, top);
    if (!anchor || (nearest && anchor.top >= nearest.top)) continue;
    if (sentence !== undefined) nearest = { ...anchor, sentence: Number(sentence) };
    else {
      const inline = element.classList.contains('translation-inline');
      const owner = inline ? element.parentElement : element.previousElementSibling;
      const marker = owner?.dataset.translationEnd;
      if (marker !== undefined) nearest = { ...anchor, translation: Number(marker), inline };
    }
  }
  if (nearest) {
    const { top: textTop, ...location } = nearest;
    return { page, ...location, y: textTop - top, articleY: bounds.top - top };
  }
  return { page, y: bounds.top - top };
}

export function restoreReflowAnchor(surface, article, anchor) {
  if (!anchor || !article?.isConnected || Number(article.dataset.sourcePage) !== anchor.page) return false;
  if (anchor.edge) {
    surface.scrollTop = anchor.edge === 'end' ? surface.scrollHeight : 0;
    return true;
  }
  const top = viewportEdge(surface);
  if (Number.isInteger(anchor.illustration)) {
    const figure = article.querySelector(`[data-illustration-index="${anchor.illustration}"]`);
    if (!figure) return false;
    const image = figure.getBoundingClientRect();
    surface.scrollTop += image.top + anchor.fraction * image.height - top - (anchor.y ?? 0);
    return true;
  }
  if (!Number.isFinite(anchor.y)) return false;
  const element = Number.isInteger(anchor.sentence) ? article.querySelector(`[data-sentence="${anchor.sentence}"]`)
    : Number.isInteger(anchor.translation) ? article.querySelector(`[data-translation-end="${anchor.translation}"]${
      anchor.inline ? ' > .translation-inline' : ' + .translation-block'}`) : null;
  const rect = textAnchorRect(element, anchor.offset);
  const target = rect ? rect.top - anchor.y : article.getBoundingClientRect().top - (anchor.articleY ?? anchor.y);
  surface.scrollTop += target - top;
  return true;
}

export function createContinuousText(surface, { pageCount, loadPage, onViewportPage, retryDelay = 800 }) {
  const document = surface.ownerDocument;
  const window = document.defaultView;
  const events = new AbortController();
  const pages = new Map();
  const pending = new Set();
  const unavailable = new Set();
  const retryAfter = new Map();
  const waiting = new Map();
  const previousOverflowAnchor = surface.style.overflowAnchor;
  surface.style.overflowAnchor = 'none';
  let activePage;
  let observedTop = surface.scrollTop;
  let deferredAnchor;
  let generation = 0;
  let settling;
  let selecting = false;

  function numbers() { return [...pages.keys()].sort((left, right) => left - right); }
  let characterCount = 0;
  function clearPages() {
    pages.clear();
    characterCount = 0;
  }
  function setPage(page, article) {
    const current = pages.get(page);
    if (current) characterCount -= current.textContent.length;
    pages.set(page, article);
    characterCount += article.textContent.length;
  }
  function deletePage(page) {
    characterCount -= pages.get(page)?.textContent.length ?? 0;
    pages.delete(page);
  }
  function selectionActive() {
    const selection = document.getSelection();
    return selecting || Boolean(selection && !selection.isCollapsed &&
      (surface.contains(selection.anchorNode) || surface.contains(selection.focusNode)));
  }

  function viewportArticle() {
    const top = surface.getBoundingClientRect().top + surface.clientTop;
    for (const page of numbers()) {
      const article = pages.get(page);
      if (article.getBoundingClientRect().bottom > top + 1) return article;
    }
    return pages.get(activePage);
  }

  function captureAnchor() {
    return captureReflowAnchor(surface, viewportArticle());
  }

  function restoreAnchor(anchor) {
    if (!restoreReflowAnchor(surface, pages.get(anchor?.page), anchor)) return false;
    observedTop = surface.scrollTop;
    return true;
  }

  function trim(focus) {
    while (pages.size > pageLimit || (pages.size > 2 && characterCount > characterLimit)) {
      const list = numbers();
      const first = list[0];
      const last = list.at(-1);
      const farthest = last - focus > focus - first ? last : first;
      pages.get(farthest).remove();
      deletePage(farthest);
    }
  }

  function addNeighbor(page, article) {
    const list = numbers();
    if (page !== list[0] - 1 && page !== list.at(-1) + 1) return false;
    // An initial jump into the last lines may be clamped until the next
    // article is available. Never move the reader back after a new scroll.
    if (surface.scrollTop !== observedTop) deferredAnchor = undefined;
    const resume = deferredAnchor && page === deferredAnchor.page + 1;
    const anchor = resume ? deferredAnchor : captureAnchor();
    if (resume) deferredAnchor = undefined;
    article.dataset.sourcePage = page;
    if (page < list[0]) surface.prepend(article);
    else surface.append(article);
    setPage(page, article);
    trim(anchor?.page ?? activePage);
    restoreAnchor(anchor);
    return pages.has(page);
  }

  function schedule() {
    if (settling !== undefined || events.signal.aborted) return;
    settling = window.requestAnimationFrame(() => {
      settling = undefined;
      if (!surface.isConnected || surface.getAttribute('aria-busy') === 'true') return;
      if (surface.scrollTop !== observedTop) {
        deferredAnchor = undefined;
        observedTop = surface.scrollTop;
        const page = Number(viewportArticle()?.dataset.sourcePage);
        if (pages.has(page) && page !== activePage) {
          activePage = page;
          onViewportPage(page);
        }
      }
      requestNeighbors();
    });
  }

  function requestPage(page) {
    if (page < 1 || page > pageCount || pending.has(page) || unavailable.has(page) || waiting.has(page)) return;
    const retry = retryAfter.get(page) ?? 0;
    if (retry > Date.now()) return;
    retryAfter.delete(page);
    const ticket = generation;
    pending.add(page);
    Promise.resolve().then(() => loadPage(page)).then(article => {
      if (ticket !== generation || events.signal.aborted || !surface.isConnected) return;
      retryAfter.delete(page);
      if (!article) unavailable.add(page);
      else if (selectionActive()) waiting.set(page, article);
      else if (addNeighbor(page, article)) schedule();
    }).catch(() => {
      if (ticket === generation) retryAfter.set(page, Date.now() + retryDelay);
    }).finally(() => {
      if (ticket === generation) pending.delete(page);
    });
  }

  function requestNeighbors() {
    if (!pages.size || selectionActive() || events.signal.aborted || surface.getAttribute('aria-busy') === 'true') return;
    const margin = Math.max(160, surface.clientHeight * 1.5);
    for (const [page, article] of waiting) {
      waiting.delete(page);
      addNeighbor(page, article);
    }
    const list = numbers();
    const first = list[0];
    const last = list.at(-1);
    const full = pages.size >= pageLimit;
    if (surface.scrollTop <= margin && (!full || activePage - first < last - activePage)) requestPage(first - 1);
    if (surface.scrollHeight - surface.clientHeight - surface.scrollTop <= margin &&
        (!full || last - activePage < activePage - first)) requestPage(last + 1);
  }

  function showPage(page, { bottom = false } = {}) {
    const article = pages.get(page);
    if (!article) return false;
    activePage = page;
    deferredAnchor = undefined;
    const rect = article.getBoundingClientRect();
    const viewport = surface.getBoundingClientRect();
    surface.scrollTop += bottom ? rect.bottom - viewport.bottom : rect.top - viewport.top - surface.clientTop;
    observedTop = surface.scrollTop;
    schedule();
    return true;
  }

  function holdViewport(page, anchor) {
    if (pages.has(page)) activePage = page;
    deferredAnchor = anchor?.page === activePage && page < pageCount && !pages.has(page + 1) &&
      surface.scrollHeight - surface.clientHeight - surface.scrollTop < 1.5 ? anchor : undefined;
    observedTop = surface.scrollTop;
    schedule();
  }

  function commit(page, article, { bottom = false } = {}) {
    const current = pages.get(page);
    const replacing = Boolean(current && current.parentElement === surface && pages.size === surface.childElementCount);
    // Same-page verification keeps adjacent loads; page moves still invalidate them.
    if (!replacing) {
      generation++;
      pending.clear();
      waiting.clear();
    }
    unavailable.delete(page);
    retryAfter.delete(page);
    article.dataset.sourcePage = page;
    const list = numbers();
    if ((current && current.parentElement !== surface) || pages.size !== surface.childElementCount) clearPages();
    if (replacing) current.replaceWith(article);
    else if (pages.size && page === list[0] - 1) surface.prepend(article);
    else if (pages.size && page === list.at(-1) + 1) surface.append(article);
    else {
      surface.replaceChildren(article);
      clearPages();
      unavailable.clear();
      retryAfter.clear();
    }
    setPage(page, article);
    trim(page);
    showPage(page, { bottom });
  }

  surface.addEventListener('scroll', schedule, { signal: events.signal });
  surface.addEventListener('pointerdown', () => { selecting = true; }, { signal: events.signal });
  for (const type of ['pointerup', 'pointercancel']) {
    document.addEventListener(type, () => { selecting = false; schedule(); }, { signal: events.signal });
  }
  document.addEventListener('selectionchange', schedule, { signal: events.signal });

  return {
    commit, showPage, holdViewport, resident: page => pages.get(page), captureAnchor, restoreAnchor, requestNeighbors,
    textAvailable(page) {
      const retry = retryAfter.delete(page);
      if (retry || unavailable.delete(page)) schedule();
    },
    unavailableAtEdge(direction) {
      const list = numbers();
      const page = direction < 0 ? list[0] - 1 : list.at(-1) + 1;
      return unavailable.has(page) ? page : null;
    },
    destroy() {
      events.abort();
      if (settling !== undefined) window.cancelAnimationFrame(settling);
      surface.style.overflowAnchor = previousOverflowAnchor;
      pending.clear();
      waiting.clear();
      retryAfter.clear();
      clearPages();
    },
  };
}
