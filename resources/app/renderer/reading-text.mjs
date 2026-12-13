const outsideCircledNumbers = /[^\u2460-\u2473\u24EA\u3251-\u325F\u32B1-\u32BF]+/gu;

export function normalizeReadingGlyphs(text) {
  return text.replace(outsideCircledNumbers, part => part.normalize('NFKC'));
}
