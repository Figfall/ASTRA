const groups = [
  ['zh-CN', '普通话', '夜色渐深，窗边的灯还亮着。翻开一本书，听见文字慢慢变成故事。'],
  ['en-US', '英语', 'The light by the window is still on. Open a book and listen as the words become a story.', 'Aria', 'Aria', 'Guy', 'Guy'],
  ['ja-JP', '日语', '窓辺の明かりがまだ灯っています。本を開くと、言葉はゆっくり物語になります。', 'Nanami', '七海', 'Keita', '圭太'],
  ['ko-KR', '韩语', '창가에 불이 아직 켜져 있습니다. 책을 펼치면 글자가 천천히 이야기가 됩니다.', 'SunHi', '선희', 'InJoon', '인준'],
  ['pt-BR', '葡萄牙语', 'A luz perto da janela ainda está acesa. Abra um livro e ouça as palavras se tornarem uma história.', 'Francisca', 'Francisca', 'Antonio', 'Antonio'],
  ['de-DE', '德语', 'Das Licht am Fenster brennt noch. Öffne ein Buch und höre, wie die Worte zu einer Geschichte werden.', 'Katja', 'Katja', 'Conrad', 'Conrad'],
  ['fr-FR', '法语', 'La lumière près de la fenêtre brille encore. Ouvre un livre et écoute les mots devenir une histoire.', 'Denise', 'Denise', 'Henri', 'Henri'],
];

export const voiceLanguages = groups.map(([locale, language]) => [locale, locale === 'zh-CN' ? '中文' : language]);
export const openMossMandarinVoice = 'local:zh-CN-narrator';
export const localReferenceVoice = 'local:zh-CN-reference';
const narrators = new Map([
  [localReferenceVoice, ['female']],
  ['local:zh-CN-zhixia', ['female', '明净轻快 · 日常故事']],
  ['local:zh-CN-chenzhou', ['male', '温润平和 · 人文长篇']],
  ['local:zh-CN-yuanshan', ['male', '浑厚从容 · 历史传记']],
]);
export const isLocalNarrator = id => narrators.has(id);
const retiredVoiceIds = new Set([
  'zh-cn-xiaoxiaoneural', 'zh-cn-yunxineural', 'local:zh-cn-female', 'local:zh-cn-male',
  openMossMandarinVoice.toLowerCase(), 'local:zh-cn-qwen', '沉浸天津口音男声',
  // The legacy SAPI worker stored the SHA-256 of the Windows Huihui Desktop token ID.
  'sapi:98dfb6a4e11c05dc56c5d39fa0bfcfcf7c7acb2ca31f441d01f5b9e8aec5996f',
  'microsoft huihui desktop - chinese (simplified)',
]);

export function isRetiredVoiceId(id) {
  return typeof id === 'string' && retiredVoiceIds.has(id.toLowerCase());
}

export function isRetiredVoice(voice) {
  return isRetiredVoiceId(voice?.voiceURI ?? voice?.id) || isRetiredVoiceId(voice?.name);
}

export function preferredMandarinNarrator(voices) {
  return voices.find(voice => voice.voiceURI === localReferenceVoice && voice.available)?.voiceURI;
}

export function migrateRetiredVoice(settings, voices, configuredAzureVoice) {
  const selected = settings.voice || (settings.engine === 'azure' ? configuredAzureVoice : undefined);
  if (!isRetiredVoiceId(selected) && !(settings.engine === 'local' && !selected)) return settings;
  const voice = preferredMandarinNarrator(voices);
  return { ...settings, ...(voice ? { engine: 'local', voice } : { engine: 'sapi', voice: '' }) };
}

const voiceIdPattern = /^([a-z]{2,3}(?:-[A-Za-z]{2,8}){1,3})-[A-Za-z0-9]+Neural$/;
const groupByLanguage = new Map(groups.map(group => [group[0].slice(0, 2), group]));
const onlineVoices = groups.flatMap(([lang, language, sample, female, femaleName, male, maleName]) => female ? [
  { voiceURI: `${lang}-${female}Neural`, name: femaleName, lang, language, sample, gender: 'female', engine: 'azure' },
  { voiceURI: `${lang}-${male}Neural`, name: maleName, lang, language, sample, gender: 'male', engine: 'azure' },
] : []);

export function isAzureVoiceId(id) {
  return typeof id === 'string' && id.length < 128 && voiceIdPattern.test(id);
}

function legacyVoice(id) {
  if (!isAzureVoiceId(id) || isRetiredVoiceId(id)) return null;
  const lang = voiceIdPattern.exec(id)[1];
  const [, language = lang, sample = groups[0][2]] = groupByLanguage.get(lang.slice(0, 2)) || [];
  return { voiceURI: id, name: id.slice(lang.length + 1, -6), lang, language, sample, gender: '', engine: 'azure' };
}

export function voiceSelectionLabel(id, installed = []) {
  if (isRetiredVoiceId(id)) return '';
  return onlineVoices.find(voice => voice.voiceURI === id)?.name ||
    installed.find(voice => voice.voiceURI === id)?.name || legacyVoice(id)?.name || '';
}

export function localVoiceCatalogue(entries, enabled) {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(entry => {
    if (isRetiredVoiceId(entry?.id)) return [];
    const group = groups.find(([locale]) => locale === entry?.locale);
    const gender = entry?.gender;
    const narrator = entry?.locale === 'zh-CN' && isLocalNarrator(entry.id) && narrators.get(entry.id)[0] === gender;
    if (!group || !['female', 'male'].includes(gender) || (!narrator && entry.id !== `local:${entry.locale}-${gender}`)) return [];
    const [lang, language, sample] = group;
    return [{ voiceURI: entry.id, name: entry.name || `${language}${gender === 'female' ? '女声' : '男声'}`,
      lang, language,
      sample, ...(narrator && narrators.get(entry.id)[1] ? { style: narrators.get(entry.id)[1] } : {}),
      gender, engine: 'local', available: !!enabled && entry.available === true }];
  });
}

export function voiceCatalogue(installed = [], legacyId, local = []) {
  const native = installed.flatMap(voice => {
    const group = groupByLanguage.get(voice.lang?.slice(0, 2).toLowerCase());
    if (!group) return [];
    const [lang, language, sample] = group;
    return [{
      ...voice, name: voice.name, voiceURI: voice.voiceURI,
      lang, language, sample, gender: voice.gender?.toLowerCase() || '', engine: 'sapi',
    }];
  });
  const legacy = legacyVoice(legacyId);
  const selectedLegacy = legacy && !onlineVoices.some(voice => voice.voiceURI === legacyId) ? [legacy] : [];
  return [...onlineVoices, ...selectedLegacy, ...local, ...native].filter(voice => !isRetiredVoice(voice));
}
