const { toRomaji } = require('./vendor/wanakana/index.js');

const punctuationOnly = /^[\s\p{P}]*$/u;
const kana = /[\u3040-\u30ff]/u;
const decorativeEdge = /^[\s●•■▪◆◇○◎◦◉◌◍※]+|[\s●•■▪◆◇○◎◦◉◌◍※]+$/gu;
const ocrHyphenSpace = /(?<=\p{Script=Latin})-[\p{Zs}\t]+(?=\p{Ll})/gu;
const latinAside = /[(（]\s*(\p{Script=Latin}[\p{Script=Latin}\p{Mark}\d'’ -]*)\s*[)）]/gu;
const radicalReading = { '\u2EDB': '风', '\u2ECB': '车' };
const joinedPdfRadical = /(?<=\p{Unified_Ideograph})[\u2EDB\u2ECB]|[\u2EDB\u2ECB](?=\p{Unified_Ideograph})/gu;
const unspacedNameSeparator = /(?<=\p{Unified_Ideograph}{2})·(?=\p{Unified_Ideograph}{2})/gu;
const reportingNamePause = /((?:才|刚刚?|终于)(?:得知|获悉|听说))[，,][\p{Zs}\t]*(?=\p{Unified_Ideograph}{2,10}·\p{Unified_Ideograph}{2})/gu;
const causalAsideTopic = /^((?:(?:但是|可是|然而|不过)[，,][\p{Zs}\t]*)?[\p{Unified_Ideograph}·]{2,36}的\p{Unified_Ideograph}{2,8})[，,][\p{Zs}\t]*/u;
const causalAsideQuote = /^((?:由于|因为)[\p{Zs}\t]*(?:\(\p{Unified_Ideograph}{2,8}\)|（\p{Unified_Ideograph}{2,8}）)[\p{Zs}\t]*(?:“[^“”\r\n。！？?!]{2,42}”|「[^「」\r\n。！？?!]{2,42}」))[\p{Zs}\t]+(?=\p{Unified_Ideograph})/u;
const shortClosure = /[，,]\s*(\p{Unified_Ideograph}{3,7})[。.][”’"'）)】》」』]*$/u;
const emphaticClosure = /^(?:[不未没却]|并不|仍未|仍不)/u;
const mandarinDigits = '零一二三四五六七八九';

function mandarinNumber(value) {
  if (/^\d{4,}$/u.test(value)) return [...value].map(digit => mandarinDigits[Number(digit)]).join('');
  const number = Number(value);
  if (number < 10) return mandarinDigits[number];
  if (number < 20) return '十' + (number % 10 ? mandarinDigits[number % 10] : '');
  if (number < 100) return mandarinDigits[Math.floor(number / 10)] + '十' + (number % 10 ? mandarinDigits[number % 10] : '');
  const hundreds = Math.floor(number / 100);
  const remainder = number % 100;
  return mandarinDigits[hundreds] + '百' + (remainder ? (remainder < 10 ? '零' : remainder < 20 ? '一' : '') + mandarinNumber(String(remainder)) : '');
}

// ZipVoice's Mandarin lexicon drops Arabic numerals. Expand only the speech
// input. Keep the original text (including offsets for highlighting) intact.
function speakMandarinNumbers(text) {
  if (!/[0-9０-９]/u.test(text) || !/[\p{Script=Han}]/u.test(text) && /[a-z]/iu.test(text)) return text;
  const digits = value => [...value].map(ch => mandarinDigits[Number(ch)]).join('');
  function cardinal(value) {
    if (/^0\d/u.test(value) || value.length > 8) return digits(value);
    if (value.length <= 3) return mandarinNumber(value);
    const places = value.length === 4 ? 3 : 4;
    const tail = Number(value.slice(-places));
    const head = cardinal(value.slice(0, -places)) + (places === 3 ? '千' : '万');
    if (!tail) return head;
    return head + (tail < 10 ** (places - 1) ? '零' : '') +
      (tail >= 10 && tail < 20 ? '一' : '') + cardinal(String(tail));
  }
  return text.replace(/[０-９％．]/gu, c => c.normalize('NFKC'))
    .replace(/(?<![\dA-Za-z./-])([12]\d{3})([-/.])(\d{1,2})\2(\d{1,2})(?![\dA-Za-z]|[./-]\d)/gu,
      (match, year, separator, month, day, i, source) => {
        const before = source.slice(Math.max(0, i - 12), i).trimEnd();
        const after = source.slice(i + match.length);
        if (!/(?:于|在|写着|日期|时间|生于|截至|自|从|定于|今天|昨天|明天|出版|发行|签署|落款)[为是]?[：:]?$/u.test(before)
            && !/^(?:日|当天|这天|那天)/u.test(after)) return match;
        const m = Number(month), d = Number(day);
        if (!m || m > 12 || !d || d > new Date(Date.UTC(Number(year), m, 0)).getUTCDate()) return match;
        return digits(year) + '年' + cardinal(String(m)) + '月' + cardinal(String(d)) + (after.startsWith('日') ? '' : '日');
      })
    .replace(/(?<![\d,])\d{1,3}(?:,\d{3})+(?![\d,])/gu, value => value.replaceAll(',', ''))
    .replace(/(?<=\d)[ \t]*(?:℃|°[ \t]*C(?![a-z]))/giu, '摄氏度')
    .replace(/(?<=\d)[ \t]*(?:℉|°[ \t]*F(?![a-z]))/giu, '华氏度')
    // A leading sign is distinct from a range, ISO date or hyphenated ID.
    .replace(/(?<![\da-zA-Z])[-−－](?=\d)/gu, (sign, i, source) => {
      if (/(?:零下|负)$/u.test(source.slice(0, i).trimEnd())) return '';
      return /^\d+(?:\.\d+)?[ \t]*(?:摄氏度|华氏度|度)/u.test(source.slice(i + 1)) ? '零下' : '负';
    })
    .replace(/(?<![\d:：])([01]?\d|2[0-3])[:：]([0-5]\d)(?![\d:：])/gu, (match, h, m, index, source) => {
      const before = source.slice(Math.max(0, index - 10), index).trimEnd();
      const after = source.slice(index + match.length).trimStart();
      if (/(比分|比率|比例|战成|落后|领先|分数|配比)[为是]?$/u.test(before)) return match;
      if (!/(时间|凌晨|早晨|清晨|早上|上午|中午|下午|傍晚|晚上|今晚|明早|今天|定于|将于|将在|钟表|半夜|深夜|夜里|午夜)$/u.test(before)
          && !/^(出发|抵达|到站|起飞|开门|关门|开车|发车|集合|开始|结束|分)/u.test(after)
          && (before || after)) return match;
      const minute = m === '00' ? (after.startsWith('分') ? '零' : '整') : (m[0] === '0' ? '零' : '') + cardinal(String(Number(m))) + '分';
      return cardinal(String(Number(h))) + '点' + (after.startsWith('分') ? minute.replace(/分$/u, '') : minute);
    })
    .replace(/(\d+)(?:\.(\d+))?([ \t]*%)?/gu, (match, whole, fraction, percent, index, source) => {
      const next = source.slice(index + match.length);
      const year = !fraction && !percent && whole.length === 4 && /^\s*年/u.test(next);
      const id = /[a-zA-Z]/u.test(source[index - 1] || '') || /^[a-zA-Z]/u.test(next);
      const number = year || id ? digits(whole) : cardinal(whole);
      return (percent ? '百分之' : '') + number + (fraction ? '点' + digits(fraction) : '');
    });
}

function mandarinClosingPhrase(text) {
  const closure = shortClosure.exec(text);
  if (!closure) return;
  const prefix = text.slice(0, closure.index);
  if (/[。！？.!?\n]/u.test(prefix)) return;
  const han = [...text.matchAll(/\p{Unified_Ideograph}/gu)].length;
  if (han < 12 || han > 36) return;
  return { emphasis: emphaticClosure.test(closure[1]) ? [...closure[1]].length : 0 };
}

function smoothCausalAside(text) {
  const topic = causalAsideTopic.exec(text);
  if (!topic) return text;
  const remainder = text.slice(topic[0].length);
  const cause = causalAsideQuote.exec(remainder);
  // The two punctuation cues act together. Removing either one on its own can
  // lengthen an OpenMOSS pause. Leave other comma and quote boundaries intact.
  return cause ? topic[1] + cause[1] + remainder.slice(cause[0].length) : text;
}

const kanaRun = /[\u3040-\u30ff]+/gu;
const smallKana = /^[ぁぃぅぇぉゃゅょゎァィゥェォヵヶャュョヮ]$/u;
const sokuon = /^[っッ]$/u;

function romanizeKana(text) {
  return text.replace(kanaRun, run => {
    const clusters = [];
    for (const character of run) {
      const previous = clusters.at(-1);
      if (previous && (character === 'ー' || smallKana.test(character) || sokuon.test(previous))) {
        clusters[clusters.length - 1] += character;
      } else {
        clusters.push(character);
      }
    }
    const chunks = [];
    // Unbroken romaji is not an English word the Mandarin narrator knows. Two
    // kana clusters per chunk proved stable without spelling individual letters.
    for (let index = 0; index < clusters.length; index += 2) {
      chunks.push(toRomaji(clusters.slice(index, index + 2).join('')));
    }
    return ` ${chunks.join(' ')} `;
  }).replace(/\s+/gu, ' ').trim();
}

// The Kokoro lexicon looks up adjacent Latin letters and parentheses as one word.
// Keep its words separate without adding the longer silence of an artificial sentence break.
function prepareLocalVoiceText(text, model, purpose, { spellAcronyms = false } = {}) {
  if (typeof text !== 'string' || punctuationOnly.test(text)) return '';
  let spoken = text.trim().replace(decorativeEdge, '')
    .replace(ocrHyphenSpace, '-')
    .replace(joinedPdfRadical, glyph => radicalReading[glyph]);
  if (!spoken || punctuationOnly.test(spoken)) return '';
  // Neural narrators can treat a parenthesized fragment as a non-speech stage
  // direction or generate a very long invalid take. Keep its contents but remove
  // container brackets, including unmatched OCR brackets.
  if (model === 'qwen' || model === 'openmoss') {
    spoken = spoken.replace(/[\p{Ps}\p{Pe}]/gu, '').trim();
    if (!spoken || punctuationOnly.test(spoken)) return '';
  }
  // OpenMOSS is a Mandarin narrator and returns no waveform for Japanese kana.
  // Preserve the selected voice with chunked romaji instead of an unbroken token.
  const hasKana = model === 'openmoss' && kana.test(spoken);
  if (hasKana) spoken = romanizeKana(spoken);
  if (model === 'openmoss') {
    // All-caps Latin words can produce an empty take. Use pronounceable title
    // case for words and explicit letters for short acronyms such as PDF/CIP.
    spoken = spoken.replace(/(?<![\p{L}])([\p{Lu}]{2,})(?![\p{L}])/gu,
      word => spellAcronyms || word.length <= 3 ? [...word].join(' ') : word[0] + word.slice(1).toLocaleLowerCase());
  }
  if (model === 'openmoss' && /^[A-Za-z]$/u.test(spoken)) return '字母' + spoken;
  // Normalize names and reporting clauses before completing short utterances,
  // so the early return cannot leave an unsupported middle dot in place.
  if (model === 'openmoss' && purpose === 'reading') {
    spoken = smoothCausalAside(spoken.replace(reportingNamePause, '$1').replace(unspacedNameSeparator, ''));
  }
  if (model === 'openmoss' && /^\d+$/u.test(spoken)) return mandarinNumber(spoken);
  // The OpenMOSS talker can wait indefinitely for a sentence boundary after a
  // short title, romanized kana, or an unterminated Latin/mixed-language title.
  if (model === 'openmoss' && ([...spoken].length <= 12 || hasKana || /[A-Za-z]$/u.test(spoken)) &&
      /[\p{L}\p{N}]$/u.test(spoken)) return spoken + '。';
  if (model === 'zipvoice') return speakMandarinNumbers(spoken);
  if (model !== 'kokoro') return spoken;
  return spoken
    .replace(latinAside, (_aside, words) => ` ${words.trim()} `)
    .replace(/[\p{Zs}\t]*—+[\p{Zs}\t]*/gu, '，')
    .replace(/\.{3,}|…{2,}/gu, '…')
    .replace(/[\p{Zs}\t]+(?=[,.;:!?，。；：！？、])/gu, '')
    .replace(/[\p{Zs}\t]+/gu, ' ')
    .trim();
}

module.exports = { prepareLocalVoiceText, mandarinClosingPhrase };
