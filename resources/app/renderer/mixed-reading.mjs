import { voiceLanguages } from './voice-catalog.mjs';

export const mixedLanguageChoices = [['auto', '自动'], ...voiceLanguages.filter(([locale]) => locale !== 'zh-CN')];

const latinToken = String.raw`[\p{Script=Latin}\p{Nd}_][\p{Script=Latin}\p{Mark}\p{Nd}_]*(?:(?:[-’']|(?<=\p{Script=Latin})-[\p{Zs}\t]+(?=\p{Ll}))[\p{Script=Latin}\p{Mark}\p{Nd}_]+)*`;
const kanaOrHan = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+`;
const hangul = String.raw`\p{Script=Hangul}+(?:[ \t]+\p{Script=Hangul}+)*`;
const latinWords = new RegExp(latinToken, 'gu');
const candidates = new RegExp(String.raw`[（(“"「『]?(?:${latinToken}(?:[\s.,:/]+${latinToken})*|${kanaOrHan}|${hangul})[）)”"」』]?`, 'gu');
const symbol = /^(?:\p{Nd}|[\p{Lu}\p{Nd}_-]{1,8}$|[a-z]{1,2}-?\d{1,4}$|[a-z](?:-[a-z])*$)|_/u;
const punctuationOnly = /^[\s\p{P}]*$/u;

const markers = [
  ['fr-FR', new Set('bonjour vous avez avec nous suis êtes était sommes est vie ce cette ces et dans je ne sais quoi pourquoi pas une aux notre votre lequel elles ils toujours après'.split(' ')), /[àâèêëîôùûÿœ]/u, 1],
  ['de-DE', new Set('ich du wir sind bist ist nicht kein keine und für über das der die ein eine einen einem zum zur ins im noch sehr etwas diese dieser ihrem ihre ihnen viel'.split(' ')), /[äöüß]/u, 1],
  ['pt-BR', new Set('não são uma umas uns com estão você vocês muito isso isto ela elas nosso nossa nossas nossos pelo pelos pelas porquê também ainda obrigado sabemos nós depois'.split(' ')), /[ãõ]|ç(?:ão|ões)/u, 2],
];

function latinLocale(phrase, preference) {
  const words = [...phrase.matchAll(latinWords)].map(match => match[0]).filter(word => !symbol.test(word));
  if (words.length === 0 || (words.length === 1 && words[0].length < 4)) return;
  if (preference !== 'auto') return /^(en|fr|de|pt)-/.test(preference) ? preference : undefined;
  if (words.length < 2) return;
  const terms = new Set(words.map(word => word.normalize('NFC').toLowerCase()));
  const scores = markers.map(([locale, indicators, accents, accentWeight]) => {
    const score = [...terms].reduce((total, term) => total + Number(indicators.has(term)) + accentWeight * Number(accents.test(term)), 0);
    return { locale, score };
  }).sort((a, b) => b.score - a.score);
  if (scores[0].score >= 2 && scores[0].score > scores[1].score) return scores[0].locale;
}

function phraseLocale(text, preference) {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) {
    return preference === 'auto' || preference === 'ja-JP' ? 'ja-JP' : undefined;
  }
  if (/\p{Script=Hangul}/u.test(text)) return preference === 'auto' || preference === 'ko-KR' ? 'ko-KR' : undefined;
  if (/\p{Script=Latin}/u.test(text)) return latinLocale(text, preference);
}

export function speechUnits(text, voices, { voice: id, mixedReading, mixedLanguage } = {}) {
  if (!text) return [];
  const primary = voices.find(voice => voice.voiceURI === id) || voices[0];
  const locale = primary?.lang?.toLowerCase();
  if (!mixedReading || (locale !== 'zh-cn' && locale !== 'zh-hans-cn')) return [{ text, voice: primary }];

  const preference = mixedLanguageChoices.find(([value]) => value === mixedLanguage ||
    (mixedLanguage && value.startsWith(mixedLanguage + '-')))?.[0] || 'auto';
  const output = [];
  let cursor = 0;
  function append(value, voice) {
    if (!value) return;
    const previous = output.at(-1);
    if (previous && (previous.voice === voice || punctuationOnly.test(value))) previous.text += value;
    else if (previous && punctuationOnly.test(previous.text)) {
      previous.text += value;
      previous.voice = voice;
    } else output.push({ text: value, voice });
  }
  for (const match of text.matchAll(candidates)) {
    const target = phraseLocale(match[0], preference);
    if (!target) continue;
    const speakers = voices.filter(voice => voice.lang?.toLowerCase().startsWith(target.slice(0, 2)));
    const speaker = speakers.find(voice => voice.gender && voice.gender === primary.gender) || speakers[0];
    if (!speaker) continue;
    append(text.slice(cursor, match.index), primary);
    append(match[0], speaker);
    cursor = match.index + match[0].length;
  }
  append(text.slice(cursor), primary);
  return output;
}
