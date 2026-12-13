import { codePointOffset } from './reader-position.mjs';

export const TRANSLATION_VERSION = 5;
const TRANSLATION_ROUTING_REVISION = 2;

const foreign = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Thai}\p{Script=Hebrew}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Gujarati}\p{Script=Gurmukhi}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Mongolian}\p{Script=Tibetan}]/u;
const han = /\p{Script=Han}/u;
const sentenceSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'sentence' }) : null;
const encoder = new TextEncoder();
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const latin = /\p{Script=Latin}/u;
const letters = /\p{L}/u;
const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const korean = /\p{Script=Hangul}/u;
const latinRun = /[\p{Script=Latin}][\p{Script=Latin}\p{M}\p{Number} \t.,;:!?'"’‘“”()\-–—/&+]*/gu;
const parenthesized = /[（(][^（）()\r\n]{1,240}[）)]/g;
const trailingSeparator = /[\s.,;:!?'"’‘“”(\-–—/&+]+$/g;

// Only standalone labels are metadata. "Press Enter", a publisher used as
// the subject of a sentence, or a line of prose below an imprint still needs MT.
const publisherLine = /^(?:(?:[\p{Lu}\d][\p{Script=Latin}\p{M}\d'’.-]*|and|of|the|&)[,\t ]+){1,12}(?:Publishing|Press|Verlag|Inc|Ltd|Corporation|Company)(?:[,\t ]+(?:Inc|Ltd))?\.?$/u;
const productLine = /^ASTRA(?:[ \t]+(?:Unity|Reader))?(?:[ \t]+v?\d+(?:\.\d+)*)?$/iu;

function ignoredLatin(text) {
  const value = text.trim().replace(/^[（(]+|[）)]+$/gu, '').trim();
  const normalized = value.normalize('NFKC');
  if (/^(?:PDF|OCR)(?:[ \t]+[0-9]+)?\.?$/iu.test(normalized) ||
    /^(?:p|pp|no|vol|fig|nr)\.?\s*[0-9]+(?:\s*[-–—./]\s*[0-9]+)*\.?$/iu.test(normalized) ||
    /^[A-Z](?:[ .\t-]+[A-Z]){1,5}(?:[ .\t-]+[0-9]+(?:[.-][0-9]+)*)?\.?$/u.test(normalized) ||
    /^[a-z][A-Z][ \t]+[0-9]{2,}(?:[.-][0-9]+)*\.?$/u.test(normalized)) return true;
  const abbreviation = value.replace(/\b([A-Z])\s+(?=[A-Z])/gu, '$1');
  return productLine.test(value) || publisherLine.test(value) || /^[A-Za-z]$/u.test(value) || /^(?:CC|TF|DLCi|cuC)\b/iu.test(abbreviation) || /^(?:isbn|issn|doi|cip)\b/iu.test(abbreviation) ||
    /^(?:https?:\/\/|www\.|(?:[a-z\d-]+\.)+[a-z]{2,}\b)/iu.test(value) ||
    /^(?:stphbooks|shtphbooks|wscgraphic)\b/iu.test(value) || /^(?:[a-z]+\d{2,}|mtsmapple|wydyy|ZmJ|indd)\b/iu.test(value) ||
    /^[IVXLCDM]+\s*\.\s*(?:[①-⑳\d]+(?:\s*[A-Z]{1,3}\d+(?:[.-]\d+)*)?|[A-Z]{1,3}\d+(?:[.-]\d+)*)$/u.test(value) ||
    /^(?:[IVXLCDM]+\s*\.\s*)+[①-⑳]?$/u.test(value) || /^[A-Z]{1,3}\d+(?:[.-]\d+)*$/u.test(value) ||
    /^(?:mm|cm|km|kg|mg|ml|px|pt|em)(?:\s*[\d/.-].*)?$/iu.test(value);
}

export function paragraphs(text) {
  const result = [];
  const boundary = /\r?\n[ \t]*(?:\r?\n)+/g;
  let cursor = 0;
  const include = end => {
    const source = text.slice(cursor, end);
    const trimmed = source.trim();
    if (trimmed) result.push({ start: cursor, end, text: trimmed, inline: false });
  };
  for (const next of text.matchAll(boundary)) {
    include(next.index);
    cursor = next.index + next[0].length;
  }
  include(text.length);
  return result;
}

function withoutOuterParentheses(text) {
  const pairs = [['(', ')'], ['（', '）']];
  for (const [opening, closing] of pairs) {
    if (text.startsWith(opening) && text.endsWith(closing)) return text.slice(1, -1).trim();
  }
  return text;
}

function inlineValue(paragraph, start, end) {
  const text = paragraph.text.slice(start, end);
  return {
    start: paragraph.start + start,
    end: paragraph.start + end,
    text,
    requestText: withoutOuterParentheses(text),
    inline: true,
  };
}

function inlineLatin(paragraph, excluded = []) {
  const result = [];
  for (const match of paragraph.text.matchAll(latinRun)) {
    const trimmed = match[0].replace(trailingSeparator, '');
    const letters = trimmed.match(/\p{Script=Latin}/gu) || [];
    if (letters.length < 2 || ignoredLatin(trimmed)) continue;
    // Skip citation markers such as “E-69”, but keep ordinary one-word terms.
    if (!/\p{Ll}/u.test(trimmed) && !/\s/.test(trimmed)) continue;
    let start = match.index;
    let end = start + trimmed.length;
    if (start > 0 && ['(', '（'].includes(paragraph.text[start - 1])) start -= 1;
    if ([')', '）'].includes(paragraph.text[end])) end += 1;
    if (excluded.some(item => start < item.end && end > item.start)) continue;
    result.push(inlineValue(paragraph, start, end));
  }
  return result;
}

function inlineCjk(paragraph) {
  const result = [];
  for (const match of paragraph.text.matchAll(parenthesized)) {
    const text = withoutOuterParentheses(match[0]);
    if (!japanese.test(text) && !korean.test(text)) continue;
    result.push({ start: match.index, end: match.index + match[0].length });
  }
  return result;
}

function outsideRanges(text, ranges) {
  let cursor = 0;
  let result = '';
  for (const range of ranges) {
    result += text.slice(cursor, range.start);
    cursor = range.end;
  }
  return result + text.slice(cursor);
}

export function translationParagraphs(text, targetLanguage = 'zh-CN') {
  const relevant = targetLanguage === 'zh-CN' ? foreign : han;
  if (typeof text === 'string' && !relevant.test(text)) return [];
  const result = [];
  for (const paragraph of paragraphs(text)) {
    if (ignoredLatin(paragraph.text) || (paragraph.text.includes('\n') &&
      paragraph.text.split(/\r?\n/u).every(line => !letters.test(line) || ignoredLatin(line)))) continue;
    if (targetLanguage !== 'zh-CN') {
      // Chinese prose is translated as a complete paragraph so the result stays coherent.
      // Japanese / Korean Han-containing prose is not mistaken for Chinese source text.
      if (!han.test(paragraph.text) || japanese.test(paragraph.text) || korean.test(paragraph.text)) continue;
      result.push(paragraph);
      continue;
    }
    if (!foreign.test(paragraph.text)) continue;
    const cjkTerms = inlineCjk(paragraph);
    const outside = outsideRanges(paragraph.text, cjkTerms);
    // A Japanese or Korean paragraph can contain Han characters and parentheses too.
    // Foreign kana / Hangul outside a quoted term means the whole paragraph is foreign.
    if (japanese.test(outside) || korean.test(outside)) {
      result.push(paragraph);
      continue;
    }
    if (cjk.test(paragraph.text)) {
      const terms = [
        ...cjkTerms.map(item => inlineValue(paragraph, item.start, item.end)),
        ...inlineLatin(paragraph, cjkTerms),
      ];
      if (terms.length) result.push(...terms);
      else if (!latin.test(paragraph.text)) result.push(paragraph);
    } else {
      result.push(paragraph);
    }
  }
  return result.sort((a, b) => a.start - b.start || a.end - b.end);
}

function exceedsChunk(text, limit) {
  return text.length > limit && codePointOffset(text, limit) < text.length;
}

function splitLong(text, limit) {
  if (!exceedsChunk(text, limit)) return [text];
  const result = [];
  let current = '';
  for (const [word] of text.matchAll(/\s+|\S+/g)) {
    if (exceedsChunk(current + word, limit) && current.trim()) {
      result.push(current);
      current = '';
    }
    if (exceedsChunk(word, limit)) {
      if (current) { result.push(current); current = ''; }
      for (let start = 0; start < word.length;) {
        const end = codePointOffset(word, limit, start);
        result.push(word.slice(start, end));
        start = end;
      }
    } else current += word;
  }
  if (current) result.push(current);
  return result;
}

function chunks(text, limit = 320) {
  const sentences = sentenceSegmenter ? sentenceSegmenter.segment(text) : [{ segment: text }];
  const result = [];
  let current = '';
  for (const { segment } of sentences) {
    for (const portion of splitLong(segment, limit)) {
      if (exceedsChunk(current + portion, limit) && current) {
        result.push(current);
        current = '';
      }
      current += portion;
    }
  }
  if (current) result.push(current);
  return result.length ? result : [text];
}

function paragraphKey(paragraph) {
  return [paragraph.start, paragraph.end].join('/');
}

function translatedText(entry) {
  return typeof entry?.text === 'string' ? entry.text.trim() : '';
}

export function translationCovers(record, ranges) {
  const values = Array.isArray(record?.values) ? record.values : [];
  const keys = new Set(values.filter(translatedText).map(paragraphKey));
  return ranges.every(range => keys.has(paragraphKey(range)));
}

// A completed older page may have silently skipped whole paragraphs.
// Keep its valid translations and schedule just the newly eligible ranges.
export function translationNeedsRefresh(record, source, targetLanguage) {
  if (!record || record.routingRevision >= TRANSLATION_ROUTING_REVISION || record.failures?.length) return false;
  return !translationCovers(record, translationParagraphs(source, targetLanguage));
}

function translationCache(previous, fingerprint, targetLanguage) {
  const compatible = previous?.version === TRANSLATION_VERSION && previous.fingerprint === fingerprint &&
    (previous.targetLanguage || 'zh-CN') === targetLanguage;
  const values = compatible && Array.isArray(previous.values) ? previous.values : [];
  const failures = compatible && Array.isArray(previous.failures) ? previous.failures : [];
  // An older failed page may also contain a successful result from the wrong route.
  if (compatible && previous.routingRevision === undefined && targetLanguage === 'zh-CN' &&
    failures.some(entry => entry?.message?.includes('本地模型 en-zh 没有返回可用译文。'))) {
    return { cached: new Map(), partial: new Map() };
  }
  return {
    cached: new Map(values.filter(translatedText).map(entry => [paragraphKey(entry), entry])),
    partial: new Map(failures.map(entry => [paragraphKey(entry),
      new Map((entry.parts || []).filter(translatedText).map(part => [part.index, translatedText(part)]))])),
  };
}

function* translationWork(text, targetLanguage) {
  for (const paragraph of translationParagraphs(text, targetLanguage)) {
    yield { paragraph, key: paragraphKey(paragraph), parts: chunks(paragraph.requestText || paragraph.text) };
  }
}

export async function inspectTranslationPage(text, targetLanguage = 'zh-CN', previous, fingerprint) {
  const hash = fingerprint ?? await textFingerprint(text);
  const { cached, partial } = translationCache(previous, hash, targetLanguage);
  let requiredCount = 0;
  let pendingCount = 0;
  for (const { key, parts } of translationWork(text, targetLanguage)) {
    const saved = cached.has(key);
    const savedParts = partial.get(key);
    for (const [index, part] of parts.entries()) {
      if (!letters.test(part)) continue;
      requiredCount++;
      if (!saved && !savedParts?.has(index)) pendingCount++;
    }
  }
  return { requiredCount, pendingCount, fingerprint: hash };
}

// The Chinese-English model can drop embedded Latin names. Mask at most two
// unambiguous names in ordinary prose and restore them only on an exact match.
function markedNames(source) {
  if (!han.test(source) || /(?:abc|xyz|[:/@\\_]|https?)/iu.test(source)) return;
  const names = [...source.matchAll(/[A-Za-z][A-Za-z0-9]*(?:[ \t]+[A-Za-z][A-Za-z0-9]*)*/gu)];
  if (!names.length || names.length > 2) return;
  const slots = ['ABC', 'XYZ'];
  let masked = source;
  for (let i = names.length - 1; i >= 0; i--) {
    const { 0: name, index } = names[i];
    if (!/^(?:[A-Z]{2,10}|[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+){1,4})$/u.test(name)) return;
    if (/[\p{N}\p{Script=Latin}\p{M}.'’&+-]/u.test(source[index - 1] || '') ||
        /[\p{N}\p{Script=Latin}\p{M}.'’&+-]/u.test(source[index + name.length] || '')) return;
    masked = masked.slice(0, index) + slots[i] + masked.slice(index + name.length);
  }
  return {
    masked,
    restore(text) {
      if (!text || !/[a-z]{2,}/u.test(text)) return;
      const tokens = text.match(/abc|xyz/giu) || [];
      if (tokens.length !== names.length || !names.every((_, i) => tokens.includes(slots[i]))) return;
      if ((text.match(/\b(?:ABC|XYZ)\b/gu) || []).length !== names.length) return;
      // Source digits, including decimal fractions and repetitions, must
      // survive. Written Chinese quantities can add digits ("十年" → 10 years).
      const numbers = value => value.match(/\d+(?:\.\d+)?/gu) || [];
      const remaining = numbers(text);
      for (const number of numbers(source)) {
        const i = remaining.indexOf(number);
        if (i < 0) return;
        remaining.splice(i, 1);
      }
      if (remaining.length) {
        const digit = ch => ch.length === 1 ? '零一二三四五六七八九'.indexOf(ch) : -1;
        const written = source.replaceAll('两', '二').replaceAll('〇', '零').match(/[零一二三四五六七八九十百千万亿]+/gu) || [];
        for (const word of written) {
          const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(word);
          const n = tens ? digit(tens[1] || '一') * 10 + digit(tens[2] || '零') : digit(word);
          const i = remaining.indexOf(String(n));
          if (i >= 0) remaining.splice(i, 1);
        }
        if (remaining.length) return;
      }
      return text.replace(/\b(ABC|XYZ)\b/gu, token => names[slots.indexOf(token)][0]);
    },
  };
}

export async function translateParagraphs(text, request, stillCurrent = () => true, previous, targetLanguage = 'zh-CN') {
  const values = [];
  const failures = [];
  const fingerprint = await textFingerprint(text);
  const { cached, partial } = translationCache(previous, fingerprint, targetLanguage);
  for (const { paragraph, key, parts } of translationWork(text, targetLanguage)) {
    if (!stillCurrent()) return null;
    const saved = cached.get(key);
    if (saved) {
      values.push({ ...saved, inline: paragraph.inline });
      continue;
    }
    const result = [];
    const completedParts = [];
    const savedParts = partial.get(key);
    const owner = paragraph.inline
      ? paragraphs(text).find(item => paragraph.start >= item.start && paragraph.end <= item.end) : undefined;
    const preceding = owner?.text.slice(0, Math.max(0, paragraph.start - owner.start)).trim().slice(-1200);
    const context = paragraph.inline ? preceding || owner?.text : undefined;
    const sourceLanguage = targetLanguage !== 'zh-CN' ? 'zh' : japanese.test(paragraph.text) ? 'ja' : korean.test(paragraph.text) ? 'ko'
      : /\p{Script=Cyrillic}/u.test(paragraph.text) ? 'ru' : undefined;
    try {
      for (const [index, part] of parts.entries()) {
        if (!letters.test(part)) {
          const exact = part.trim();
          const before = parts[index - 1];
          // A long number can cross the splitter's budget without an actual separator.
          if (exact && result.length && before?.trim() && !letters.test(before) && !/\s$/u.test(before) && !/^\s/u.test(part)) {
            result[result.length - 1] += exact;
          } else if (exact) result.push(exact);
          continue;
        }
        const prior = savedParts?.get(index);
        if (prior) {
          result.push(prior);
          completedParts.push({ index, text: prior });
          continue;
        }
        const names = targetLanguage === 'en' && markedNames(part);
        const translate = text => request({ text, targetLanguage, context, sourceLanguage, inline: paragraph.inline });
        let clean;
        if (names) {
          const attempt = await translate(names.masked);
          if (!stillCurrent()) return null;
          clean = names.restore(translatedText(attempt));
        }
        if (!clean) clean = translatedText(await translate(part));
        if (!stillCurrent()) return null;
        if (!clean) throw new Error('本地翻译未返回结果，请重试。');
        result.push(clean);
        completedParts.push({ index, text: clean });
      }
      values.push({ start: paragraph.start, end: paragraph.end, text: result.join(' '), inline: paragraph.inline });
    } catch (error) {
      if (!stillCurrent()) return null;
      failures.push({ start: paragraph.start, end: paragraph.end, inline: paragraph.inline, message: String(error?.message || error), parts: completedParts });
    }
  }
  return { version: TRANSLATION_VERSION, routingRevision: TRANSLATION_ROUTING_REVISION,
    fingerprint, values, failures, targetLanguage };
}

export function withTranslationTarget(book, page, result, targetLanguage) {
  const current = book.translations?.[page];
  const sameSource = current?.version === TRANSLATION_VERSION && current.fingerprint === result.fingerprint;
  const targets = sameSource ? { ...(current.targets || {}) } : {};
  if (sameSource) {
    const { targets: nested, ...record } = current;
    targets[current.targetLanguage || 'zh-CN'] ||= record;
  }
  targets[targetLanguage] = result;
  return { ...result, targets };
}

export async function textFingerprint(text) {
  const binary = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(binary), value => value.toString(16).padStart(2, '0')).join('');
}
