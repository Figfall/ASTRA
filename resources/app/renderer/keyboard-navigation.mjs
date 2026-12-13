export function isPageFocusShortcut(event) {
  return Boolean((event.ctrlKey || event.metaKey) && event.key?.toLowerCase() === 'g' &&
    !event.altKey && !event.shiftKey && !event.repeat && !event.isComposing && event.keyCode !== 229);
}

export function documentShortcutPage(key, control, pageCount) {
  if (!control || !Number.isSafeInteger(pageCount) || pageCount < 1) return null;
  if (key === 'home') return 1;
  if (key === 'end') return pageCount;
  return null;
}
