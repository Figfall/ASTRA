const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function fold(text) {
  return text.normalize('NFKC').replace(/\s+/gu, ' ').toLocaleLowerCase();
}

export function searchMatchRange(text, query, offset) {
  const end = offset + query.length;
  if (offset < 0 || fold(text).slice(offset, end) !== query) return;
  if (fold(text.slice(0, offset)).length === offset && fold(text.slice(offset, end)) === query) {
    return [offset, end];
  }

  // Search offsets count normalized characters. Map changed widths back to the original graphemes.
  let consumed = 0;
  let first;
  let trailingSpace = false;
  for (const { segment, index } of graphemes.segment(text)) {
    const normalized = fold(segment);
    const part = trailingSpace && normalized.startsWith(' ') ? normalized.slice(1) : normalized;
    if (part) trailingSpace = part.endsWith(' ');
    consumed += part.length;
    if (first === undefined && consumed > offset) first = index;
    if (consumed >= end) return [first, index + segment.length];
  }
}

export function searchResultSnippet(hit, query = '', limit = 75) {
  const collapsed = String(hit?.text ?? '').replace(/\s+/gu, ' ');
  const text = collapsed.trim();
  const size = Math.max(1, Math.floor(Number(limit) || 75));
  const offset = Number.isFinite(hit?.offset) ? hit.offset : 0;
  const term = fold(query).trim();
  const range = term ? searchMatchRange(text, term, offset - (collapsed.startsWith(' ') ? 1 : 0)) : undefined;
  const position = range?.[0] ?? Math.max(0, Math.min(text.length, offset));
  const start = Math.max(0, Math.min(position - Math.floor(size / 3), text.length - size));
  const end = Math.min(text.length, start + size);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  if (!range) return { before: prefix + text.slice(start, end).trim() + suffix, match: '', after: '' };
  const [matchStart, matchEnd] = range;
  return {
    before: prefix + text.slice(start, matchStart).trimStart(),
    match: text.slice(matchStart, Math.min(end, matchEnd)),
    after: text.slice(matchEnd, end).trimEnd() + suffix,
  };
}

export function searchResultExcerpt(hit, limit = 75) {
  const { before, match, after } = searchResultSnippet(hit, '', limit);
  return before + match + after;
}
