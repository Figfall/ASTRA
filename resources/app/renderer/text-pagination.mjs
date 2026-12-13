const pageSize = 1600;
const surrogatePair = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;

export function paginateText(source) {
  const normalized = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source;
  const hasSurrogatePairs = surrogatePair.test(normalized);
  const result = [];
  let pageStart = 0, pageEnd = 0, count = 0;

  // Full-length parts always start a page, so a page is one contiguous slice.
  function append(start, end, length) {
    if (count && count + length > pageSize) {
      result.push(normalized.slice(pageStart, pageEnd));
      count = 0;
    }
    if (!count) pageStart = start;
    pageEnd = end;
    count += length + 1;
  }

  for (let lineStart = 0; lineStart <= normalized.length;) {
    const newline = normalized.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? normalized.length : newline;
    if (!hasSurrogatePairs || !surrogatePair.test(normalized.slice(lineStart, lineEnd))) {
      const length = lineEnd - lineStart;
      if (length <= pageSize) append(lineStart, lineEnd, length);
      else for (let offset = lineStart; offset < lineEnd; offset += pageSize) {
        const end = Math.min(lineEnd, offset + pageSize);
        append(offset, end, end - offset);
      }
    } else {
      let start = lineStart;
      let length = 0;
      for (let offset = lineStart; offset < lineEnd;) {
        const high = normalized.charCodeAt(offset++);
        if (high >= 0xd800 && high <= 0xdbff) {
          const low = normalized.charCodeAt(offset);
          if (low >= 0xdc00 && low <= 0xdfff) offset++;
        }
        if (++length === pageSize || offset === lineEnd) {
          append(start, offset, length);
          start = offset;
          length = 0;
        }
      }
    }
    lineStart = lineEnd + 1;
  }
  if (count) result.push(normalized.slice(pageStart, pageEnd));
  return result;
}
