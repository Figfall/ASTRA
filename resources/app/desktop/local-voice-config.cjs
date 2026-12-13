const fs = require('node:fs');
const { availableParallelism } = require('node:os');
const path = require('node:path');

const runtimeVersion = '2.0.1';
const runtimePackages = ['sherpa-onnx-node', 'sherpa-onnx-win-x64'];
const models = {
  kokoro: {
    directory: 'kokoro-int8-multi-lang-v1_1',
    files: { model: 'model.int8.onnx', voices: 'voices.bin', tokens: 'tokens.txt' },
    lexicons: ['lexicon-us-en.txt', 'lexicon-zh.txt'],
    rules: ['date-zh.fst', 'number-zh.fst', 'phone-zh.fst'],
  },
  zipvoice: {
    directory: 'sherpa-onnx-zipvoice-distill-int8-zh-en-emilia',
    files: { encoder: 'encoder.int8.onnx', decoder: 'decoder.int8.onnx', vocoder: 'vocos_24khz.onnx',
      tokens: 'tokens.txt' },
    lexicons: ['lexicon.txt'],
    referenceNames: ['reference-near', 'reference'],
  },
  supertonic: {
    directory: 'sherpa-onnx-supertonic-3-tts-int8-2026-05-11',
    files: { durationPredictor: 'duration_predictor.int8.onnx', textEncoder: 'text_encoder.int8.onnx',
      vectorEstimator: 'vector_estimator.int8.onnx', vocoder: 'vocoder.int8.onnx', ttsJson: 'tts.json',
      unicodeIndexer: 'unicode_indexer.bin', voiceStyle: 'voice.bin' },
  },
};

const languages = [
  ['en-US', '英语', 'en', 'supertonic', 0, 5],
  ['ja-JP', '日语', 'ja', 'supertonic', 0, 5],
  ['ko-KR', '韩语', 'ko', 'supertonic', 0, 5],
  ['pt-BR', '葡萄牙语', 'pt', 'supertonic', 0, 5],
  ['de-DE', '德语', 'de', 'supertonic', 0, 5],
  ['fr-FR', '法语', 'fr', 'supertonic', 0, 5],
];
const catalogue = languages.flatMap(([locale, label, language, model, female, male]) => [
  { gender: 'female', sid: female, label: '女声' }, { gender: 'male', sid: male, label: '男声' },
].map(voice => ({
  id: `local:${locale}-${voice.gender}`, name: `星读${label}${voice.label}`, gender: voice.gender,
  locale, language, model, sid: voice.sid,
})));
catalogue.push({ id: 'local:zh-CN-reference', name: '沉浸普通话女声', locale: 'zh-CN', gender: 'female',
  language: 'zh', model: 'zipvoice', sid: 0 });
for (const [reference, name, gender, speed, gainDb] of [
  ['zhixia', '知夏', 'female', 1.008, 0], ['chenzhou', '沉舟', 'male', .98, .65], ['yuanshan', '远山', 'male', .973, 4.15],
]) {
  catalogue.push({ id: 'local:zh-CN-' + reference, name, locale: 'zh-CN', gender,
    language: 'zh', model: 'zipvoice', sid: 0, reference, speed, gainDb });
}
const byId = new Map(catalogue.map(voice => [voice.id, voice]));
const referencePair = stem => ({ audio: stem + '.wav', text: stem + '.txt' });
const zipvoiceReferences = models.zipvoice.referenceNames.map(name =>
  referencePair(path.join(models.zipvoice.directory, name)));
const packagedVoiceRoot = path.resolve(__dirname, '..', '..', 'local-voice-runtime');
const packagedZipvoiceReferences = [
  zipvoiceReferences[0],
  // The close-mic master and its exact transcript must always travel together.
  { ...referencePair(path.join('..', 'qwen-narrator', 'local-reference-close')), speed: .969 },
  referencePair(path.join('..', 'qwen-narrator', 'local-reference-near')),
  zipvoiceReferences[1],
  referencePair(path.join('..', 'qwen-narrator', 'local-reference')),
];

function isNonemptyFile(filename) {
  try {
    const stat = fs.lstatSync(filename);
    return stat.isFile() && stat.size > 0;
  } catch { return false; }
}

function zipvoiceReference(root, voiceId) {
  const voice = byId.get(voiceId);
  if (voice?.reference) {
    const pair = referencePair(path.join('narrators', voice.reference));
    if (!isNonemptyFile(path.join(root, pair.audio)) || !isNonemptyFile(path.join(root, pair.text))) return;
    return { ...pair, speed: voice.speed };
  }
  const candidates = path.relative(packagedVoiceRoot, root) ? zipvoiceReferences : packagedZipvoiceReferences;
  return candidates.find(({ audio, text }) =>
    isNonemptyFile(path.join(root, audio)) && isNonemptyFile(path.join(root, text)));
}

function requiredFiles(model) {
  return [...Object.values(model.files), ...(model.lexicons || [])];
}

function installedModels(root) {
  const available = new Set();
  if (typeof root !== 'string' || !path.isAbsolute(root)) return available;
  try {
    for (const name of runtimePackages) {
      const manifest = path.join(root, 'node_modules', name, 'package.json');
      const metadata = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (metadata.name !== name || metadata.version !== runtimeVersion) return available;
    }
    if (!fs.statSync(path.join(root, 'node_modules', 'sherpa-onnx-win-x64', 'sherpa-onnx.node')).isFile()) return available;
  } catch { return available; }
  for (const [name, model] of Object.entries(models)) {
    const modelPresent = requiredFiles(model).every(file => isNonemptyFile(path.join(root, model.directory, file)));
    if (modelPresent && (name !== 'zipvoice' || zipvoiceReference(root))) available.add(name);
  }
  return available;
}

function sherpaConfig(modelName) {
  const model = models[modelName];
  const fileAt = file => path.join(model.directory, file);
  const config = Object.fromEntries(Object.entries(model.files).map(([key, file]) => [key, fileAt(file)]));
  if (model.lexicons) config.lexicon = model.lexicons.map(fileAt).join(',');
  const rules = (model.rules || []).map(fileAt).filter(file => fs.existsSync(file));
  // Leave cores for the other reading worker and PDF/OCR when both are active.
  const numThreads = availableParallelism() >= 16 ? 4 : 2;
  return { model: { [modelName]: config, provider: 'cpu', numThreads, debug: false },
    maxNumSentences: 1, ...(rules.length ? { ruleFsts: rules.join(',') } : {}) };
}

module.exports = { byId, catalogue, installedModels, sherpaConfig, zipvoiceReference };
