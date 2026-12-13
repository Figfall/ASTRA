function scrollRatio(element, horizontal = false) {
  const extent = horizontal ? element.scrollWidth - element.clientWidth : element.scrollHeight - element.clientHeight;
  if (extent <= 0) return undefined;
  const position = horizontal ? element.scrollLeft : element.scrollTop;
  return Math.min(1, Math.max(0, position / extent));
}

export function syncComparisonScroll(source, target) {
  if (!source || !target || source === target) return false;
  const vertical = scrollRatio(source);
  const horizontal = scrollRatio(source, true);
  const top = vertical === undefined ? target.scrollTop : vertical * Math.max(0, target.scrollHeight - target.clientHeight);
  const left = horizontal === undefined ? target.scrollLeft : horizontal * Math.max(0, target.scrollWidth - target.clientWidth);
  let changed = false;
  if (Math.abs(target.scrollTop - top) > 1) {
    target.scrollTop = top;
    changed = true;
  }
  if (Math.abs(target.scrollLeft - left) > 1) {
    target.scrollLeft = left;
    changed = true;
  }
  return changed;
}

export function createComparisonScrollSync(root) {
  const events = new AbortController();
  const mirroredPositions = new WeakMap();
  root.addEventListener('scroll', event => {
    const source = event.target;
    if (!(source instanceof Element) || !source.matches('.pdf-surface, .comparison-text-surface')) return;

    // A browser scroll event can arrive after the mirrored write and round its position.
    const mirrored = mirroredPositions.get(source);
    mirroredPositions.delete(source);
    if (mirrored?.top === source.scrollTop && mirrored.left === source.scrollLeft) return;
    const parent = source.parentElement;
    if (!parent?.classList.contains('has-comparison')) return;
    const target = parent.querySelector(source.classList.contains('pdf-surface')
      ? ':scope > .comparison-text-surface' : ':scope > .pdf-surface');
    if (syncComparisonScroll(source, target)) {
      mirroredPositions.set(target, { top: target.scrollTop, left: target.scrollLeft });
    }
  }, { capture: true, signal: events.signal });
  return {
    rememberPosition: element => mirroredPositions.set(element, { top: element.scrollTop, left: element.scrollLeft }),
    disconnect: () => events.abort(),
  };
}


export function revealComparisonContent(body) {
  const surface = body.querySelector(':scope > .comparison-text-surface');
  if (!surface) return false;
  const bounds = surface.getBoundingClientRect();
  const runs = [...surface.querySelectorAll('.positioned-text-run')].filter(element => element.textContent.trim());
  if (!runs.length) return false;
  const rectangles = runs.map(element => element.getBoundingClientRect());
  const overlapY = rect => Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top);
  const visible = rectangles.some(rect => overlapY(rect) >= Math.min(48, Math.max(1, rect.height * 0.35)));
  const contentTop = Math.min(...rectangles.map(rect => rect.top));
  const contentBottom = Math.max(...rectangles.map(rect => rect.bottom));
  const contentLeft = Math.min(...rectangles.map(rect => rect.left));
  const contentRight = Math.max(...rectangles.map(rect => rect.right));
  const viewportHeight = bounds.height ?? bounds.bottom - bounds.top;
  const viewportWidth = bounds.width ?? bounds.right - bounds.left;
  const fitsY = rectangles.length > 1 && contentBottom - contentTop <= viewportHeight;
  const fitsX = fitsY && contentRight - contentLeft <= viewportWidth;
  const groupVisible = fitsX && contentTop >= bounds.top - 1 && contentBottom <= bounds.bottom + 1 &&
    contentLeft >= bounds.left - 1 && contentRight <= bounds.right + 1;
  if (groupVisible) return false;
  if (fitsY && (!visible || fitsX)) {
    let changed = false;
    const deltaY = (contentTop + contentBottom - bounds.top - bounds.bottom) / 2;
    if (Math.abs(deltaY) > 1) {
      surface.scrollTop += deltaY;
      changed = true;
    }
    if (fitsX) {
      const deltaX = (contentLeft + contentRight - bounds.left - bounds.right) / 2;
      if (Math.abs(deltaX) > 1) {
        surface.scrollLeft += deltaX;
        changed = true;
      }
    }
    if (changed) return true;
  }
  if (visible) return false;
  if (rectangles.length > 1) {
    const first = rectangles[0];
    surface.scrollTop += (first.top + first.bottom - bounds.top - bounds.bottom) / 2;
    surface.scrollLeft += (first.left + first.right - bounds.left - bounds.right) / 2;
  } else {
    runs[0].scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  return true;
}


export function revealComparisonContentAfterLayout(body, isCurrent = () => true) {
  const reveal = () => isCurrent() ? revealComparisonContent(body) : false;
  const revealed = reveal();
  // Translation status and font metrics can change geometry in the same render pass.
  requestAnimationFrame(reveal);
  return revealed;
}


export function readerPointerWithin(pointer, ...containers) {
  if (!pointer) return undefined;
  return containers.some(container => container?.contains(pointer.target)) ? pointer : undefined;
}
