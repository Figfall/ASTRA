function contentCharacters(text) {
  return Array.from(String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
}

function editAgreement(first, second) {
  let previous = second.map((_, index) => index + 1);
  previous.unshift(0);
  for (const [row, char] of first.entries()) {
    const next = [row + 1];
    for (const [column, other] of second.entries()) {
      next.push(Math.min(previous[column + 1] + 1, next[column] + 1, previous[column] + Number(char !== other)));
    }
    previous = next;
  }
  return 1 - previous.at(-1) / Math.max(first.length, second.length);
}

function bigramAgreement(first, second) {
  const counts = new Map();
  for (let index = 1; index < second.length; index++) {
    const gram = second[index - 1] + second[index];
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  let shared = 0;
  for (let index = 1; index < first.length; index++) {
    const gram = first[index - 1] + first[index];
    const count = counts.get(gram) ?? 0;
    if (count) {
      shared++;
      counts.set(gram, count - 1);
    }
  }
  return shared * 2 / (first.length + second.length - 2);
}

function sufficientlyRelated(preview, review) {
  const first = contentCharacters(preview);
  const second = contentCharacters(review);
  if (!first.length) return true;
  if (!second.length) return false;
  return Math.max(first.length, second.length) < 32
    ? editAgreement(first, second) >= .8
    : bigramAgreement(first, second) >= .45;
}

export function selectVerifiedText(preview, review) {
  const characters = text => Array.from(String(text ?? '').replace(/\s/gu, '')).length;
  const previewSize = characters(preview);
  const size = characters(review);
  if (size && size >= previewSize * .85 && (!previewSize || sufficientlyRelated(preview, review))) return review;
}

export function readingLayout(base, text, readingPass) {
  if (base.text === text) return { ...base, readingPass };
  const compact = value => {
    let normalized = '';
    const offsets = [0];
    for (let index = 0; index < value.length; index++) {
      if (/\s/u.test(value[index])) continue;
      normalized += value[index];
      offsets.push(index + 1);
    }
    return { normalized, offsets };
  };
  const target = compact(text);
  const recover = ranges => (ranges ?? []).flatMap(range => {
    const source = base.text.slice(range.start, range.end);
    if (source.trim().length < 4) return [];
    const start = text.indexOf(source);
    if (start >= 0) {
      if (text.indexOf(source, start + 1) >= 0) return [];
      return [{ ...range, start, end: start + source.length }];
    }
    // OCR may reflow lines without changing their words. Preserve sentence and
    // speech-exclusion ranges only when the compact text has one exact match.
    const needle = compact(source).normalized;
    if (needle.length < 4) return [];
    const match = target.normalized.indexOf(needle);
    if (match < 0 || target.normalized.indexOf(needle, match + 1) >= 0) return [];
    return [{ ...range, start: target.offsets[match], end: target.offsets[match + needle.length] }];
  }).sort((a, b) => a.start - b.start);
  return { ...base, text, readingPass, spans: recover(base.spans), speechExclusions: recover(base.speechExclusions) };
}
