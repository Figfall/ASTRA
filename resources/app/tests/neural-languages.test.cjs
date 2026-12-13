'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectSourceLanguage, translationRoute } = require('../desktop/neural-languages.cjs');
const { glossaryTranslation } = require('../desktop/translation-glossary.cjs');

test('本地语言识别覆盖主流语言样本', () => {
  const samples = [
    ['Freedom is the recognition of necessity.', 'en'],
    ['Die Freiheit ist die Einsicht in die Notwendigkeit.', 'de'],
    ['La liberté est la connaissance de la nécessité.', 'fr'],
    ['自由とは必然性の認識である。', 'ja'],
    ['자유는 필연성에 대한 인식이다.', 'ko'],
    ['La libertad es el reconocimiento de la necesidad.', 'es'],
    ['Свобода есть осознание необходимости.', 'ru'],
    ['自由是对必然的认识。', 'zh'],
  ];
  for (const [text, language] of samples) assert.equal(detectSourceLanguage(text), language, text);
});

test('中英与其他目标语言使用明确的本地模型路由', () => {
  assert.deepEqual(translationRoute('en', 'zh-CN'), ['en-zh']);
  assert.deepEqual(translationRoute('zh', 'en'), ['zh-en']);
  for (const language of ['de', 'fr', 'ja', 'ko', 'es', 'ru']) {
    assert.deepEqual(translationRoute(language, 'zh-CN'), [`${language}-en`, 'en-zh']);
    assert.deepEqual(translationRoute('zh', language), ['zh-en', `en-${language}`]);
  }
  assert.deepEqual(translationRoute('de', 'fr'), ['de-en', 'en-fr']);
});

test('术语表只处理明确的内联短语，不替换完整段落', () => {
  assert.equal(glossaryTranslation('ontological guarantee', 'en', 'zh-CN', true), '本体论保证');
  assert.equal(glossaryTranslation('Order of Being.', 'en', 'zh-CN', true), '存在秩序');
  assert.equal(glossaryTranslation('ontological guarantee', 'en', 'zh-CN', false), null);
  assert.equal(glossaryTranslation('A paragraph about ontology.', 'en', 'zh-CN', true), null);
});

test('群魔第86页的无重音法语短引文使用法语路由', () => {
  for (const text of ['Excellente amie①', 'Ces interminables mots russes!②']) {
    const language = detectSourceLanguage(text);
    assert.equal(language, 'fr', text);
    assert.deepEqual(translationRoute(language, 'zh-CN'), ['fr-en', 'en-zh']);
  }
});

test('短引文的法语证据需要多个词，保留英语判断和明确源语言', () => {
  assert.equal(detectSourceLanguage('Bonjour mon ami'), 'fr');
  for (const text of ['Excellent friend', 'Amie', 'CES 2026', 'Amie and the Russes']) {
    assert.equal(detectSourceLanguage(text), 'en', text);
  }
  assert.equal(detectSourceLanguage('Excellente amie', 'en'), 'en');
});
