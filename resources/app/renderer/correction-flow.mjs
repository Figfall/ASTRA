import { sentences } from './playback.mjs';

export function correctionAnchor(text, index) {
  const parts = sentences(text);
  const selected = parts[index];
  if (!selected) return { index };
  return { index, text: selected.text, offset: selected.start,
    before: parts[index - 1]?.text, after: parts[index + 1]?.text };
}

export function resolveCorrectionAnchor(text, anchor) {
  const parts = sentences(text);
  let selected = Math.max(0, Math.min(parts.length - 1, anchor.index));
  let bestScore = -1;
  let nearest = Infinity;
  for (const [index, sentence] of parts.entries()) {
    if (sentence.text !== anchor.text) continue;
    const score = Number(parts[index - 1]?.text === anchor.before) + Number(parts[index + 1]?.text === anchor.after);
    const distance = Math.abs(sentence.start - anchor.offset);
    if (score > bestScore || (score === bestScore && distance < nearest)) {
      bestScore = score;
      nearest = distance;
      selected = index;
    }
  }
  return selected;
}

export function revisePageCorrection(current, text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('请输入校对文字。');
  const previous = [current?.text, ...(current?.history || [])].filter(value => typeof value === 'string' && value !== text);
  return { ...current, text, active: true, history: [...new Set(previous)].slice(0, 5) };
}
