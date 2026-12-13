export function cachedPdfValue(cache, key, create, limit) {
  if (cache.has(key)) {
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
  }
  const value = create();
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  return value;
}

export function boundedPdfPages(getPage, limit = 12) {
  const recent = new Map();
  return async function pageWithResources(number) {
    const page = await getPage(number);
    recent.delete(number);
    recent.set(number, page);
    if (recent.size > limit) {
      const [oldNumber, oldPage] = recent.entries().next().value;
      recent.delete(oldNumber);
      // PDF.js delays cleanup when the proxy still has an active render task.
      oldPage.cleanup();
    }
    return page;
  };
}
