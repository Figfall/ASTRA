'use strict';

const LANGUAGES = new Set(['zh', 'en', 'de', 'fr', 'ja', 'ko', 'es', 'ru']);
const TARGETS = new Set(['zh-CN', 'en', 'de', 'fr', 'ja', 'ko', 'es', 'ru']);
const WORDS = {
  en: 'the and is are of to in that it for with as on be this by from or an we you they he she not have has was were'.split(' '),
  de: 'der die das und ist nicht ein eine zu den mit für auf des dem sich im ich du er sie wir werden wird von als auch'.split(' '),
  fr: 'le la les des une un est et dans pour que qui au aux du ce cette nous vous ils elles pas sur avec sont'.split(' '),
  es: 'el la los las de que y en un una es por para con no su al del se son como'.split(' '),
};

const FRENCH_SHORT_WORDS = new Set(('ces cet ceci cela ceux celles quel quels quelle quelles ' +
  'bonjour bonsoir merci jamais toujours seulement excellente excellentes ami amis amie amies mot mots russe russes').split(' '));

function normalizeLanguage(value) {
  const language = String(value || '').toLowerCase();
  if (language.startsWith('zh')) return 'zh';
  return LANGUAGES.has(language) ? language : '';
}

function detectSourceLanguage(text, hint) {
  const known = normalizeLanguage(hint);
  if (known) return known;
  if (/[\u3040-\u30ff]/u.test(text)) return 'ja';
  if (/[\uac00-\ud7af]/u.test(text)) return 'ko';
  if (/[\u0400-\u04ff]/u.test(text)) return 'ru';
  if (/[\u3400-\u9fff]/u.test(text)) return 'zh';
  const words = text.toLowerCase().match(/[\p{L}]+/gu) || [];
  const scores = Object.fromEntries(Object.keys(WORDS).map(language => [language, 0]));
  for (const word of words) {
    for (const [language, common] of Object.entries(WORDS)) if (common.includes(word)) scores[language] += 1;
  }
  if (/[äöüß]/iu.test(text) || /[a-zäöüß]+(?:heit|keit|ung|schaft|isch)\b/iu.test(text)) scores.de += 3;
  if (/[àâçèêëîïôœ]/iu.test(text)) scores.fr += 3;
  if (/[¿¡ñ]|\b(?:ción|aciones|amiento|imiento)\w*/iu.test(text)) scores.es += 3;
  if (/[éáíóú]/iu.test(text)) {
    if (/\b(?:le|la|les|des|une|est|et|dans|pour|que|qui)\b/iu.test(text)) scores.fr += 2;
    else if (/\b(?:el|los|las|de|y|en|una|es|por|para|con)\b/iu.test(text)) scores.es += 2;
  }
  const best = Object.entries(scores).sort((left, right) => right[1] - left[1])[0];
  if (best[1] > 0) return best[0];
  // Unaccented fragments may have no stop words. Require two different French
  // word forms so a single spelling shared with English keeps the usual fallback.
  return new Set(words.filter(word => FRENCH_SHORT_WORDS.has(word))).size >= 2 ? 'fr' : 'en';
}

function translationRoute(source, target) {
  const from = normalizeLanguage(source) || 'en';
  if (!TARGETS.has(target)) throw new Error('暂不支持这一翻译目标语言。');
  const to = target === 'zh-CN' ? 'zh' : target;
  if (from === to) return [];
  if (from === 'zh') return to === 'en' ? ['zh-en'] : ['zh-en', `en-${to}`];
  if (to === 'zh') return from === 'en' ? ['en-zh'] : [`${from}-en`, 'en-zh'];
  if (from === 'en') return [`en-${to}`];
  if (to === 'en') return [`${from}-en`];
  return [`${from}-en`, `en-${to}`];
}

module.exports = { LANGUAGES, TARGETS, normalizeLanguage, detectSourceLanguage, translationRoute };
