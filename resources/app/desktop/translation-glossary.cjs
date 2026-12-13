'use strict';

// Curated, unambiguous philosophy terminology for short inline annotations.
// Full paragraphs always continue through the neural translation pipeline.
const EN_ZH = Object.freeze({
  'ontological guarantee': '本体论保证',
  'order of being': '存在秩序',
  'times of prohibition': '禁令时代',
  'blasphemous corruption': '亵渎性堕落',
  'indifferent mechanism': '冷漠机制',
  'desire qua inherent transgression': '欲望即内在越界',
  'sovereign good': '至善',
  'qualia': '感受质',
  'recognition of necessity': '对必然性的认识',
  'necessity': '必然性',
  'ontology': '本体论',
  'ontological': '本体论的',
  'epistemology': '认识论',
  'dialectic': '辩证法',
  'dialectical': '辩证的',
  'transgression': '越界',
  'subjectivity': '主体性',
  'intersubjective': '主体间的',
  'absolute knowledge': '绝对知识',
  'beautiful soul': '美丽灵魂',
  'master-slave dialectic': '主奴辩证法',
  'categorical imperative': '绝对命令',
  'thing-in-itself': '物自体',
  'self-consciousness': '自我意识',
  'being-in-itself': '自在存在',
  'being-for-itself': '自为存在',
  'negation of negation': '否定之否定',
  'absolute spirit': '绝对精神',
  'big other': '大他者',
  'symbolic order': '象征界',
  'limitation/constraint': '界限/约束',
});

function glossaryTranslation(text, sourceLanguage, targetLanguage, inline) {
  if (!inline || sourceLanguage !== 'en' || targetLanguage !== 'zh-CN') return null;
  const key = text.trim().replace(/[.!?。！？]+$/u, '').replace(/\s+/gu, ' ').toLowerCase();
  return EN_ZH[key] || null;
}

module.exports = { glossaryTranslation, EN_ZH };
