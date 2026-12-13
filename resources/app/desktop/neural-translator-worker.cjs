'use strict';

const path = require('node:path');
const { readFile } = require('node:fs/promises');
const { detectSourceLanguage, translationRoute } = require('./neural-languages.cjs');
const { glossaryTranslation } = require('./translation-glossary.cjs');
const { createSlowMarian } = require('./marian-slow.cjs');
const { createSharedModelCache } = require('./shared-model-data.cjs');
const { wrapSharedEmbedding } = require('./en-ko-shared-embedding.cjs');

const modelRoot = process.argv[2];
const verifiedHalf = process.argv[3] ? JSON.parse(process.argv[3]) : undefined;
const verifiedFrames = process.argv[4] ? JSON.parse(process.argv[4]) : undefined;
if (!modelRoot || !path.isAbsolute(modelRoot)) throw new Error('本地神经翻译模型目录无效。');

let transformers;
const pipelines = new Map();
let queue = Promise.resolve();
let closing = false;

async function loadRuntime() {
  if (transformers) return transformers;
  const [{ env, pipeline, AutoModelForSeq2SeqLM, Tensor }, modelCatalogue] = await Promise.all([
    import('@xenova/transformers'),
    readFile(path.join(modelRoot, 'neural-model-manifest.json'), 'utf8'),
  ]);
  env.localModelPath = path.dirname(path.resolve(modelRoot)) + path.sep;
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.useFSCache = false;
  env.useBrowserCache = false;
  const wasm = env.backends.onnx?.wasm;
  if (wasm) {
    wasm.wasmPaths = path.dirname(require.resolve('onnxruntime-web')) + path.sep;
    // The bundled Node worker cannot start the WASM binding's blob-based threads.
    wasm.numThreads = 1;
  }
  const catalogue = JSON.parse(modelCatalogue);
  const modelCache = wrapSharedEmbedding(modelRoot, catalogue.models?.['en-ko'],
    createSharedModelCache(modelRoot, catalogue, verifiedHalf, verifiedFrames));
  if (modelCache) {
    env.useCustomCache = true;
    env.customCache = modelCache;
  }
  if (env.backends.onnx?.env) env.backends.onnx.env.logLevel = 'error';
  transformers = { pipeline, AutoModelForSeq2SeqLM, Tensor };
  return transformers;
}

async function translator(pair, firstText) {
  if (pipelines.has(pair)) {
    const value = pipelines.get(pair);
    pipelines.delete(pair);
    pipelines.set(pair, value);
    return value;
  }
  // The separate-vocabulary en-ko model is much larger than the others.
  // Keep it as the only resident model instead of allowing a multi-GB overlap.
  if (pair === 'en-ko' || pipelines.has('en-ko')) {
    for (const [key, instance] of pipelines) {
      if (pair === 'en-ko' || key === 'en-ko') {
        pipelines.delete(key);
        await instance.dispose?.();
      }
    }
  }
  while (pipelines.size >= 2) {
    const [oldest, instance] = pipelines.entries().next().value;
    pipelines.delete(oldest);
    await instance.dispose?.();
  }
  const runtime = await loadRuntime();
  let instance;
  if (pair === 'en-ko') {
    const slow = await createSlowMarian(pair, runtime, modelRoot, { firstText });
    instance = async (text, options) => [{ translation_text: await slow.translate(text, options) }];
    instance.dispose = () => slow.dispose();
  } else {
    instance = await runtime.pipeline('translation', `Xenova/opus-mt-${pair}`, { quantized: true });
  }
  pipelines.set(pair, instance);
  return instance;
}

async function translate(message) {
  const sourceLanguage = detectSourceLanguage(message.text, message.sourceLanguage);
  const targetLanguage = message.targetLanguage || 'zh-CN';
  const curated = glossaryTranslation(message.text, sourceLanguage, targetLanguage, message.inline);
  if (curated) return { text: curated, engine: 'ASTRA Neural MT · 术语表', sourceLanguage, models: [] };
  const route = translationRoute(sourceLanguage, targetLanguage);
  const original = message.text.trim();
  const phraseStop = message.inline && sourceLanguage === 'en' && original.length <= 240 && !/[.!?。！？]$/u.test(original);
  let text = phraseStop ? original + '.' : message.text;
  for (const pair of route) {
    const instance = await translator(pair, text);
    const result = await instance(text, { max_new_tokens: 512 });
    const value = result?.[0]?.translation_text;
    if (typeof value !== 'string' || !value.trim()) throw new Error(`本地模型 ${pair} 没有返回可用译文。`);
    text = value.trim();
  }
  if (phraseStop) text = text.replace(/[。.]$/u, '').trim();
  return { text, engine: 'ASTRA Neural MT', sourceLanguage, models: route };
}

async function handle(message) {
  if (closing || message?.type !== 'translate') return;
  try {
    const result = await translate(message);
    process.send?.({ type: 'result', id: message.id, result });
  } catch (error) {
    process.send?.({ type: 'error', id: message.id, error: String(error?.message || error).slice(0, 1200) });
  }
}

process.on('message', message => {
  if (message?.type === 'shutdown') {
    closing = true;
    queue.then(async () => {
      for (const instance of pipelines.values()) await instance.dispose?.();
      process.exit(0);
    });
    return;
  }
  queue = queue.then(() => handle(message));
});

process.on('disconnect', () => process.exit(0));
process.send?.({ type: 'ready' });
