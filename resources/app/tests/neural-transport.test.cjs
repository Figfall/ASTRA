'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { createSlowMarian } = require('../desktop/marian-slow.cjs');
const { createNeuralTranslator } = require('../desktop/neural-translator.cjs');
const { createSharedModelCache } = require('../desktop/shared-model-data.cjs');

const models = path.resolve(__dirname, '../../local-models/Xenova');
const hasTranslation = fs.existsSync(path.join(models, 'neural-model-manifest.json')) &&
  fs.existsSync(path.join(models, 'opus-mt-en-zh'));
const withMarian = {
  skip: ![
    path.resolve(__dirname, '../../rapid-runtime/python/python.exe'),
    ...['source.spm', 'target.spm', 'vocab.json'].map(file => path.join(models, 'opus-mt-en-ko', file)),
  ].every(file => fs.existsSync(file)) && '未提供 Marian 英韩分词器或外置 Python 运行时',
};

// The IPC worker only echoes requests. In a source checkout, exercise the
// same streaming verification and corruption checks with reproducible bytes.
function transportFiles() {
  if (hasTranslation) return models;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-transport-'));
  const model = path.join(root, 'opus-mt-en-zh');
  const filename = 'onnx/encoder_model_quantized.onnx';
  const data = Buffer.alloc(1024 * 1024 + 1, 0x61);
  const digest = createHash('sha256').update(data).digest('hex');
  const files = { [filename]: { size: data.length, sha256: digest } };
  fs.mkdirSync(path.join(model, 'onnx'), { recursive: true });
  fs.writeFileSync(path.join(model, filename), data);
  fs.writeFileSync(path.join(root, 'neural-model-manifest.json'), JSON.stringify({ models: { 'en-zh': { files } } }));
  test.after(() => {
    fs.unlinkSync(path.join(root, 'neural-model-manifest.json'));
    fs.unlinkSync(path.join(model, filename));
    for (const dir of [path.join(model, 'onnx'), model, root]) fs.rmdirSync(dir);
  });
  return root;
}

const ipcModels = transportFiles();
function fixture() {
  return createNeuralTranslator({
    modelRoot: ipcModels,
    worker: path.join(__dirname, 'fixtures', 'neural-worker.cjs'),
  });
}

const request = (text, extra = {}) => ({ id: randomUUID(), text, targetLanguage: 'zh-CN', sourceLanguage: 'en', ...extra });

test('模型进程崩溃后下一请求自动重启并恢复', async () => {
  const translator = fixture();
  try {
    await assert.rejects(translator.translate(request('CRASH')), /异常退出（17）/u);
    const recovered = await translator.translate(request('recovered'));
    assert.equal(recovered.text, 'ok:recovered');
  } finally { translator.close(); }
});

test('取消当前推理不会破坏后续请求', async () => {
  const translator = fixture();
  try {
    const controller = new AbortController();
    const pending = translator.translate(request('HANG'), controller.signal);
    setTimeout(() => controller.abort(), 80);
    await assert.rejects(pending, error => error.name === 'AbortError');
    const recovered = await translator.translate(request('after-cancel'));
    assert.equal(recovered.text, 'ok:after-cancel');
  } finally { translator.close(); }
});

test('并发调用保持串行执行且结果一一对应', async () => {
  const translator = fixture();
  try {
    const inputs = Array.from({ length: 16 }, (_, index) => `segment-${index}`);
    const results = await Promise.all(inputs.map(text => translator.translate(request(text))));
    assert.deepEqual(results.map(result => result.text), inputs.map(text => 'ok:' + text));
    assert.ok(results.every(result => result.maximumActive === 1));
  } finally { translator.close(); }
});

test('关闭服务会拒绝未完成请求且不能继续调用', async () => {
  const translator = fixture();
  const pending = translator.translate(request('HANG'));
  translator.close();
  await assert.rejects(pending, error => error.name === 'AbortError');
  await assert.rejects(translator.translate(request('closed')), error => error.name === 'AbortError');
});

test('原生引擎无法启动时可使用随包 WebAssembly 完成翻译', { skip: !hasTranslation && '未提供本地英中神经翻译模型' }, async t => {
  const translator = createNeuralTranslator({
    modelRoot: path.join(__dirname, '..', '..', 'local-models', 'Xenova'),
    worker: path.join(__dirname, 'fixtures', 'neural-wasm-worker.cjs'),
  });
  t.after(() => translator.close());
  const result = await translator.translate(request('The little boat reached the island before the wind changed.'));
  assert.deepEqual(result.models, ['en-zh']);
  assert.match(result.text, /\p{Script=Han}/u);
});

test('完整校验较大的离线模型，发现等长损坏后可重新校验', async t => {
  const translator = fixture();
  t.after(() => translator.close());
  const open = fs.createReadStream;
  let corrupt = true;
  let chunks = 0;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = open(file, options);
    if (corrupt && /^encoder_model_quantized\.onnx(?:\.frames\.zst)?$/u.test(path.basename(file))) {
      let remaining = fs.statSync(file).size;
      stream.on('data', chunk => {
        chunks++;
        remaining -= chunk.length;
        if (remaining === 0) chunk[chunk.length - 1] ^= 1;
      });
    }
    return stream;
  });
  await assert.rejects(translator.translate(request('bad-model')), /模型校验失败/u);
  assert.equal(translator._inspect().childPid, null);
  assert.ok(chunks > 1 && chunks < 400, 'a large file remains streamed without thousands of small reads');
  corrupt = false;
  const recovered = await translator.translate(request('model-restored'));
  assert.equal(recovered.text, 'ok:model-restored');
});

test('共享解码模型在内存中重新组装原字节，并拒绝篡改或无效范围', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-shared-model-test-'));
  const model = path.join(root, 'opus-mt-en-zh');
  const onnx = path.join(model, 'onnx');
  fs.mkdirSync(onnx, { recursive: true });
  const encoder = path.join(onnx, 'encoder_model_quantized.onnx');
  const decoder = path.join(onnx, 'decoder_model_merged_quantized.onnx');
  const stored = decoder + '.part';
  t.after(() => {
    fs.unlinkSync(stored);
    fs.unlinkSync(encoder);
    for (const directory of [onnx, model, root]) fs.rmdirSync(directory);
  });
  fs.writeFileSync(encoder, '!CD?AB*');
  fs.writeFileSync(stored, 'acde');
  const original = Buffer.from('aABcCDde');
  const info = {
    size: original.length,
    sha256: createHash('sha256').update(original).digest('hex'),
    ranges: [
      { decoderOffset: 1, encoderOffset: 4, length: 2 },
      { decoderOffset: 4, encoderOffset: 1, length: 2 },
    ],
  };
  const cache = createSharedModelCache(root, { models: { 'en-zh': { sharedDecoder: info } } });
  assert.equal(createSharedModelCache(root, { models: { 'en-zh': {} } }), null);
  assert.equal(cache.match(encoder), undefined);
  assert.deepEqual(Buffer.from(await cache.match(decoder).arrayBuffer()), original);
  assert.deepEqual(Buffer.from(await new Response(cache.match(decoder).body).arrayBuffer()), original);
  assert.equal(fs.existsSync(decoder), false);

  fs.writeFileSync(stored, 'Acde');
  await assert.rejects(cache.match(decoder).arrayBuffer(), /模型校验失败/u);
  info.ranges[1].decoderOffset = 2;
  await assert.rejects(cache.match(decoder).arrayBuffer(), /模型校验失败/u);
});

test('双向翻译从共享路径读取相同的分词器文件', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-shared-tokenizer-test-'));
  const canonical = path.join(root, 'opus-mt-en-de', 'tokenizer.json');
  const alias = path.join(root, 'opus-mt-de-en', 'tokenizer.json');
  fs.mkdirSync(path.dirname(canonical));
  const original = Buffer.from('{"model":{"type":"Unigram"}}');
  fs.writeFileSync(canonical, original);
  t.after(() => {
    fs.unlinkSync(canonical);
    fs.rmdirSync(path.dirname(canonical));
    fs.rmdirSync(root);
  });
  const cache = createSharedModelCache(root, { models: { 'de-en': { sharedTokenizerBytes: original.length } } });
  assert.ok(cache);
  assert.equal(cache.match(canonical), undefined);
  assert.equal(cache.match('opus-mt-de-en/tokenizer.json'), undefined);
  assert.deepEqual(Buffer.from(await cache.match(alias).arrayBuffer()), original);
  assert.deepEqual(Buffer.from(await new Response(cache.match(alias).body).arrayBuffer()), original);
  assert.equal(fs.existsSync(alias), false);
  fs.writeFileSync(canonical, '{}');
  await assert.rejects(cache.match(alias).arrayBuffer(), /分词器文件大小不符/u);
});

test('本地模型文件只读取一次，普通加载和进度加载的字节相同', {
  skip: !fs.existsSync(path.join(models, 'opus-mt-en-ko/tokenizer_config.json')) && '未提供英韩离线分词器配置',
}, async t => {
  const hub = path.join(__dirname, '..', 'node_modules', '@xenova', 'transformers', 'src', 'utils', 'hub.js');
  const [{ env }, { getModelFile }] = await Promise.all([
    import('@xenova/transformers'), import(pathToFileURL(hub).href),
  ]);
  const root = path.join(__dirname, '..', '..', 'local-models');
  const filename = 'tokenizer_config.json';
  const target = path.join(root, 'Xenova', 'opus-mt-en-ko', filename);
  const original = fs.readFileSync(target);
  const options = { localModelPath: root + path.sep, allowRemoteModels: false, useFSCache: false, useBrowserCache: false };
  const previous = Object.fromEntries(Object.keys(options).map(key => [key, env[key]]));
  Object.assign(env, options);
  t.after(() => Object.assign(env, previous));

  const read = fs.promises.readFile;
  let reads = 0;
  t.mock.method(fs.promises, 'readFile', (file, ...args) => {
    if (typeof file === 'string' && path.normalize(file) === target) reads++;
    return read(file, ...args);
  });
  assert.deepEqual(Buffer.from(await getModelFile('Xenova/opus-mt-en-ko', filename)), original);
  assert.equal(reads, 1);

  const events = [];
  const fromStream = await getModelFile('Xenova/opus-mt-en-ko', filename, true, {
    progress_callback: event => events.push(event.status),
  });
  assert.deepEqual(Buffer.from(fromStream), original);
  assert.equal(reads, 2);
  assert.ok(events.includes('progress'));
  assert.equal(events.at(-1), 'done');
});

test('英译韩半精度存储恢复对齐和未对齐的原始权重，拒绝越界索引', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-half-model-test-'));
  const model = path.join(root, 'opus-mt-en-ko');
  const onnx = path.join(model, 'onnx');
  fs.mkdirSync(onnx, { recursive: true });
  const decoder = path.join(onnx, 'decoder_model_merged_quantized.onnx');
  const half = decoder + '.half';
  const index = half + '.json';
  const floats = (type, ...values) => Buffer.from(new type(values).buffer);
  const packed = Buffer.concat([
    Buffer.from([65, 0]), floats(Float16Array, 1), Buffer.from([103, 97, 112, 0]),
    floats(Float16Array, -2.5, 4), Buffer.from('end'),
  ]);
  const original = Buffer.concat([
    Buffer.from('A'), floats(Float32Array, 1), Buffer.from('gap'),
    floats(Float32Array, -2.5, 4), Buffer.from('end'),
  ]);
  const sha256 = createHash('sha256').update(original).digest('hex');
  const layout = {
    version: 1, originalSize: original.length, originalSha256: sha256, packedSize: packed.length,
    ranges: [{ offset: 1, length: 4 }, { offset: 8, length: 8 }],
  };
  t.after(() => {
    for (const file of [index, half]) fs.unlinkSync(file);
    for (const directory of [onnx, model, root]) fs.rmdirSync(directory);
  });
  fs.writeFileSync(half, packed);
  fs.writeFileSync(index, JSON.stringify(layout));
  const cache = createSharedModelCache(root, {
    models: { 'en-ko': { halfDecoder: { size: original.length, sha256 } } },
  });
  assert.deepEqual(Buffer.from(await cache.match(decoder).arrayBuffer()), original);
  const body = cache.match(decoder).body;
  assert.deepEqual(Buffer.from(await new Response(body).arrayBuffer()), original);
  assert.equal(fs.existsSync(decoder), false);
  layout.ranges[1].offset = original.length;
  fs.writeFileSync(index, JSON.stringify(layout));
  await assert.rejects(cache.match(decoder).arrayBuffer(), /模型校验失败/u);
});

test('Marian reuses its tokenizer and keeps the one-shot tokens and text', withMarian, async () => {
  const modelRoot = path.join(__dirname, '..', '..', 'local-models', 'Xenova');
  const children = [];
  const encoded = [];
  class Tensor {
    constructor(_type, ids) { this.ids = Array.from(ids, Number); encoded.push(this.ids); }
  }
  const runtime = { Tensor, AutoModelForSeq2SeqLM: {
    async from_pretrained() { return { async generate(input) { return [input.ids]; }, async dispose() {} }; },
  } };
  const service = await createSlowMarian('en-ko', runtime, modelRoot, {
    spawnProcess(...args) {
      const child = spawn(...args);
      children.push(child);
      return child;
    },
  });
  const cases = [
    ['Hello from the library!', [5286, 37, 5, 3557, 54, 2], '능 것의 자동으로 를'],
    ['Café déjà vu. 서울, 中文, and 🪴.', [17475, 1853, 2197, 1702, 0, 15, 21809, 3, 15, 0, 4, 15, 0, 4, 9, 15, 0, 3, 2],
      '제거할 특별 이게 옵션은7.3.은,은,을은.'],
  ];
  try {
    for (const [text, ids, decoded] of cases) {
      assert.equal(await service.translate(text), decoded);
      assert.deepEqual(encoded.shift(), ids);
    }
    assert.equal(children.length, 1);
    const failed = assert.rejects(service.translate(cases[0][0]), /Marian 原始分词失败/u);
    children[0].kill();
    await failed;
    assert.equal(await service.translate(cases[0][0]), cases[0][2]);
    assert.equal(children.length, 2);
  } finally {
    const last = children.at(-1);
    const stopped = last && last.exitCode === null && last.signalCode === null ? once(last, 'close') : undefined;
    await service.dispose();
    await stopped;
  }
});


test('Marian encodes the first text during model initialization and reuses those tokens', withMarian, async () => {
  const modelRoot = path.join(__dirname, '..', '..', 'local-models', 'Xenova');
  const firstText = 'Hello from the library!';
  const inputs = [];
  let openModel;
  const modelReady = new Promise(resolve => { openModel = resolve; });
  const runtime = { Tensor: class {}, AutoModelForSeq2SeqLM: {
    async from_pretrained() {
      await modelReady;
      return { async generate() { return [[5286, 37, 5, 3557, 54, 2]]; }, async dispose() {} };
    },
  } };
  let child;
  const loading = createSlowMarian('en-ko', runtime, modelRoot, {
    firstText,
    spawnProcess(...args) {
      child = spawn(...args);
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (line, ...rest) => {
        inputs.push(JSON.parse(line));
        return write(line, ...rest);
      };
      return child;
    },
  });
  try {
    await Promise.resolve();
    assert.deepEqual(inputs, [{ text: firstText, mode: 'encode' }]);
    openModel();
    const service = await loading;
    assert.equal(await service.translate(firstText), '능 것의 자동으로 를');
    assert.deepEqual(inputs.map(input => input.mode), ['encode', 'decode']);
  } finally {
    openModel();
    const service = await loading;
    const stopped = child && child.exitCode === null && child.signalCode === null ? once(child, 'close') : undefined;
    await service.dispose();
    await stopped;
  }
});

test('Marian closes a tokenizer started alongside a model that fails to load', withMarian, async () => {
  const modelRoot = path.join(__dirname, '..', '..', 'local-models', 'Xenova');
  let rejectModel;
  const modelReady = new Promise((_, reject) => { rejectModel = reject; });
  let child;
  const loading = createSlowMarian('en-ko', { AutoModelForSeq2SeqLM: {
    from_pretrained() { return modelReady; },
  } }, modelRoot, {
    firstText: 'First text.',
    spawnProcess(...args) {
      child = spawn(...args);
      return child;
    },
  });
  try {
    await Promise.resolve();
    const stopped = child && once(child, 'close');
    rejectModel(new Error('Cannot open test model'));
    await assert.rejects(loading, /Cannot open test model/u);
    assert.ok(stopped, 'the tokenizer starts before the model is ready');
    await stopped;
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'close');
      child.kill();
      await stopped;
    }
  }
});

test('Marian rejects an expired operation and starts a clean tokenizer on retry', withMarian, async t => {
  const modelRoot = path.join(__dirname, '..', '..', 'local-models', 'Xenova');
  const blocked = new EventEmitter();
  blocked.stdin = new PassThrough();
  blocked.stdout = new PassThrough();
  blocked.stderr = new PassThrough();
  blocked.kill = () => blocked.emit('close', null, 'SIGTERM');
  let processCount = 0;
  const runtime = { Tensor: class {}, AutoModelForSeq2SeqLM: {
    async from_pretrained() { return { async generate() { return [[5286, 37, 5, 3557, 54, 2]]; }, async dispose() {} }; },
  } };
  const service = await createSlowMarian('en-ko', runtime, modelRoot, {
    spawnProcess(...args) { return ++processCount === 1 ? blocked : spawn(...args); },
  });
  t.after(() => service.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = once(blocked.stdin, 'data');
  const failed = assert.rejects(service.translate('Hello from the library!'), /Marian 原始分词处理超时/u);
  await sent;
  t.mock.timers.tick(20_000);
  await failed;
  t.mock.timers.reset();
  assert.equal(await service.translate('Hello from the library!'), '능 것의 자동으로 를');
  assert.equal(processCount, 2);
});

test('英译韩字节平面存储逐位恢复原模型，只接受父进程校验的权重和索引', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-planar-model-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const onnx = path.join(root, 'opus-mt-en-ko', 'onnx');
  fs.mkdirSync(onnx, { recursive: true });
  const decoder = path.join(onnx, 'decoder_model_merged_quantized.onnx');
  const half = decoder + '.half';
  const words = Uint16Array.from([
    0x3c00, 0xba00, 0x8000, 0x0001, 0x7c00, 0xfc00, 0x7e27, 0xfe07,
    0x0400, 0x03ff, 0x7bff, 0x0000, 0x5361, 0x7c03, 0x0120, 0xfc10, 0x3c00, 0x0801,
  ]);
  const floats = new Float32Array(words.length);
  floats.set(new Float16Array(words.buffer));
  const literal = Buffer.from([75]);
  const tail = Buffer.from([91, 92]);
  const original = Buffer.concat([literal, Buffer.from(floats.buffer), tail]);
  const packed = Buffer.alloc(2 + words.byteLength + tail.length);
  literal.copy(packed);
  for (let i = 0; i < words.length; i++) {
    packed[2 + i] = words[i] & 255;
    packed[2 + words.length + i] = words[i] >>> 8;
  }
  tail.copy(packed, 2 + words.byteLength);
  const sha = value => createHash('sha256').update(value).digest('hex');
  const decoderInfo = { version: 2, size: original.length, sha256: sha(original) };
  const layout = Buffer.from(JSON.stringify({
    version: 2, originalSize: original.length, originalSha256: decoderInfo.sha256,
    packedSize: packed.length, ranges: [{ offset: literal.length, length: floats.byteLength }], chunkBytes: 4194304,
  }));
  fs.writeFileSync(half, packed);
  fs.writeFileSync(half + '.json', layout);
  const encoder = path.join(onnx, 'encoder_model_quantized.onnx');
  const weights = Buffer.from([0xaa, 0x33, 0x55]);
  const encoderInfo = { size: weights.length, sha256: sha(weights) };
  fs.writeFileSync(encoder, weights);
  const files = { 'onnx/encoder_model_quantized.onnx': encoderInfo };
  const manifest = { models: { 'en-ko': { halfDecoder: decoderInfo, files } } };
  const signed = { ...decoderInfo, encoder: encoderInfo,
    packedSize: packed.length, packedSha256: sha(packed), mapSha256: sha(layout) };
  const cache = createSharedModelCache(root, manifest, signed);
  assert.deepEqual(Buffer.from(await cache.match(decoder).arrayBuffer()), original);
  const checkedEncoder = cache.match(encoder);
  assert.ok(checkedEncoder, 'signed encoder comes from the verified model cache');
  assert.deepEqual(Buffer.from(await checkedEncoder.arrayBuffer()), weights);
  const changedWeights = Buffer.from([0xaa, 0x33, 0x54]);
  fs.writeFileSync(encoder, changedWeights);
  await assert.rejects(cache.match(encoder).arrayBuffer(), /校验失败/u);
  const changedSign = { size: changedWeights.length, sha256: sha(changedWeights) };
  const changedManifest = { models: { 'en-ko': { halfDecoder: decoderInfo,
    files: { 'onnx/encoder_model_quantized.onnx': changedSign } } } };
  const stale = createSharedModelCache(root, changedManifest, signed);
  await assert.rejects(stale.match(encoder).arrayBuffer(), /校验失败/u);
  fs.writeFileSync(encoder, weights);
  assert.deepEqual(Buffer.from(await cache.match(encoder).arrayBuffer()), weights);

  const changedPad = Buffer.from(packed);
  changedPad[1] = 1;
  fs.writeFileSync(half, changedPad);
  await assert.rejects(cache.match(decoder).arrayBuffer(), /校验失败/u);
  fs.writeFileSync(half, packed);

  const changedLayout = Buffer.from(layout.toString('utf8').replace('"offset":1', '"offset":2'));
  assert.equal(changedLayout.length, layout.length);
  fs.writeFileSync(half + '.json', changedLayout);
  await assert.rejects(cache.match(decoder).arrayBuffer(), /校验失败/u);
});

test('Framed Marian restores both signed models before publishing either ONNX buffer', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-framed-model-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const onnx = path.join(root, 'opus-mt-de-en', 'onnx');
  fs.mkdirSync(onnx, { recursive: true });
  const encoderName = 'encoder_model_quantized.onnx';
  const decoderName = 'decoder_model_merged_quantized.onnx';
  const rawEncoder = 'onnx/' + encoderName;
  const rawPart = 'onnx/' + decoderName + '.part';
  const indexName = 'onnx/framed-model-index.json';
  const sha = value => createHash('sha256').update(value).digest('hex');
  const frameSize = 2 * 1024 * 1024;
  const { zstdCompressSync } = require('node:zlib');
  const encoder = Buffer.concat([Buffer.alloc(frameSize, 0x45), Buffer.from('0123456789')]);
  const part = Buffer.concat([Buffer.alloc(frameSize, 0x50), Buffer.from('ABCDWXYZ')]);
  const cut = { decoderOffset: frameSize + 4, encoderOffset: frameSize - 2, length: 6 };
  const decoder = Buffer.concat([
    part.subarray(0, cut.decoderOffset),
    encoder.subarray(cut.encoderOffset, cut.encoderOffset + cut.length),
    part.subarray(cut.decoderOffset),
  ]);
  const sharedDecoder = { size: decoder.length, sha256: sha(decoder), ranges: [cut] };
  const signatures = {};
  const assets = [[rawEncoder, encoder], [rawPart, part]].map(([relative, data]) => {
    const file = path.basename(relative) + '.frames.zst';
    const chunks = [];
    const frames = [];
    for (let offset = 0; offset < data.length; offset += frameSize) {
      const raw = data.subarray(offset, offset + frameSize);
      const compressed = zstdCompressSync(raw);
      chunks.push(compressed);
      frames.push({ length: compressed.length, rawLength: raw.length, sha256: sha(compressed) });
    }
    const packed = Buffer.concat(chunks);
    const signature = { size: packed.length, sha256: sha(packed) };
    fs.writeFileSync(path.join(onnx, file), packed);
    signatures['onnx/' + file] = signature;
    return {
      file, rawRelative: relative, rawSize: data.length, rawSha256: sha(data), ...signature,
      frames,
    };
  });
  function writeIndex() {
    const index = Buffer.from(JSON.stringify({ version: 1, pair: 'de-en', frameSize, assets, sharedDecoder }));
    fs.writeFileSync(path.join(root, 'opus-mt-de-en', indexName), index);
    signatures[indexName] = { size: index.length, sha256: sha(index) };
  }
  writeIndex();
  const manifest = { models: { 'de-en': { framedModel: 1, files: signatures, sharedDecoder } } };
  const newCache = () => createSharedModelCache(root, manifest, undefined, { 'de-en': signatures });
  const cache = newCache();
  const paths = [path.join(onnx, encoderName), path.join(onnx, decoderName)];
  assert.ok(cache.match(paths[0]));
  const decode = () => Promise.all(paths.map(file => cache.match(file).arrayBuffer()));
  assert.deepEqual((await decode()).map(bytes => Buffer.from(bytes)), [encoder, decoder]);

  const corrupted = path.join(onnx, assets[1].file);
  const bytes = fs.readFileSync(corrupted);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(corrupted, bytes);
  const outcomes = await Promise.allSettled(paths.map(file => cache.match(file).arrayBuffer()));
  assert.ok(outcomes.every(v => v.status === 'rejected' && /校验失败/u.test(v.reason.message)));

  // A valid signature must still be rejected when the decoded frame is short or oversized.
  const asset = assets[1];
  const tail = part.subarray(frameSize);
  const completeFrame = bytes.subarray(0, asset.frames[0].length);
  for (const wrongTail of [tail.subarray(1), Buffer.concat([tail, Buffer.of(0)])]) {
    const lastFrame = zstdCompressSync(wrongTail);
    const archive = Buffer.concat([completeFrame, lastFrame]);
    Object.assign(asset.frames[1], { length: lastFrame.length, sha256: sha(lastFrame) });
    const signature = { size: archive.length, sha256: sha(archive) };
    Object.assign(asset, signature);
    signatures['onnx/' + asset.file] = signature;
    fs.writeFileSync(corrupted, archive);
    writeIndex();
    const malformed = newCache();
    const rejected = await Promise.allSettled(paths.map(file => malformed.match(file).arrayBuffer()));
    assert.ok(rejected.every(value => value.status === 'rejected' && /校验失败/u.test(value.reason.message)));
  }

  const stockFiles = { [rawEncoder]: { size: encoder.length, sha256: sha(encoder) },
    [rawPart]: { size: part.length, sha256: sha(part) } };
  fs.writeFileSync(paths[0], encoder);
  fs.writeFileSync(path.join(root, 'opus-mt-de-en', rawPart), part);
  const legacy = createSharedModelCache(root, { models: { 'de-en': { files: stockFiles, sharedDecoder } } });
  assert.deepEqual(Buffer.from(await legacy.match(paths[1]).arrayBuffer()), decoder);
});

test('Framed EN-to-KO streams the exact planar decoder and rejects signed-index and frame failures', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-framed-planar-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const onnx = path.join(root, 'opus-mt-en-ko', 'onnx');
  fs.mkdirSync(onnx, { recursive: true });
  const decoder = path.join(onnx, 'decoder_model_merged_quantized.onnx');
  const half = decoder + '.half';
  const archivePath = half + '.frames.zst';
  const indexPath = path.join(onnx, 'framed-half-index.json');
  const frameBytes = 2 * 1024 * 1024;
  const sha256 = data => createHash('sha256').update(data).digest('hex');
  const { zstdCompressSync } = require('node:zlib');
  const words = Uint16Array.from([
    0x3c00, 0xba00, 0x8000, 0x0001, 0x7c00, 0xfc00, 0x7e27, 0xfe07,
    0x0400, 0x03ff, 0x7bff, 0x0000, 0x5361, 0x7c03, 0x0120, 0xfc10, 0x3c00, 0x0801,
  ]);
  const floats = new Float32Array(words.length);
  floats.set(new Float16Array(words.buffer));
  const prefix = Buffer.alloc(frameBytes - 3, 101);
  const suffix = Buffer.alloc(frameBytes, 92);
  const low = Buffer.from(words.map(word => word & 0xff));
  const high = Buffer.from(words.map(word => word >>> 8));
  const packed = Buffer.concat([prefix, Buffer.of(0), low, high, suffix]);
  const original = Buffer.concat([prefix, Buffer.from(floats.buffer), suffix]);
  const model = {
    version: 2, size: original.length, sha256: sha256(original), frameVersion: 1,
    packedSize: packed.length, packedSha256: sha256(packed),
  };
  const layout = Buffer.from(JSON.stringify({
    version: 2, originalSize: original.length, originalSha256: model.sha256, packedSize: packed.length,
    chunkBytes: 2 * frameBytes, ranges: [{ offset: prefix.length, length: floats.byteLength }],
  }));
  const mapSha256 = sha256(layout);
  const chunks = [];
  const frames = [];
  for (let offset = 0; offset < packed.length; offset += frameBytes) {
    const raw = packed.subarray(offset, offset + frameBytes);
    const compressed = zstdCompressSync(raw);
    chunks.push(compressed);
    frames.push({ length: compressed.length, rawLength: raw.length, sha256: sha256(compressed) });
  }
  assert.equal(frames.length, 3);
  function prepare(check = {}) {
    const archive = Buffer.concat(check.chunks || chunks);
    const archiveInfo = { size: archive.length, sha256: sha256(archive) };
    const index = Buffer.from(JSON.stringify({
      version: 1, frameBytes, size: archiveInfo.size, rawSize: packed.length,
      encodedHalfSha256: model.packedSha256, layoutSha256: mapSha256,
      archiveSha256: archiveInfo.sha256, frames, ...check.index,
    }));
    const indexInfo = { size: index.length, sha256: sha256(index) };
    fs.writeFileSync(archivePath, archive);
    fs.writeFileSync(indexPath, index);
    const manifest = { models: { 'en-ko': { halfDecoder: { ...model, ...check.model } } } };
    const signature = { ...model, mapSha256, frames: { archive: archiveInfo, index: indexInfo } };
    const cache = createSharedModelCache(root, manifest, signature);
    return () => cache.match(decoder).arrayBuffer();
  }
  fs.writeFileSync(half + '.json', layout);
  const read = prepare();
  assert.deepEqual(Buffer.from(await read()), original);

  const damaged = fs.readFileSync(archivePath);
  damaged[damaged.length - 1] ^= 1;
  fs.writeFileSync(archivePath, damaged);
  await assert.rejects(read(), /校验失败/u);
  const newRead = prepare();
  const changedIndex = fs.readFileSync(indexPath);
  changedIndex[changedIndex.length - 2] ^= 1;
  fs.writeFileSync(indexPath, changedIndex);
  await assert.rejects(newRead(), /校验失败/u);

  // Corrupt framed assets must fail even if an old planar file is still beside them.
  fs.writeFileSync(half, packed);
  await assert.rejects(prepare({ model: { frameVersion: 2 } })(), /校验失败/u);
  await assert.rejects(prepare({ index: { version: 2 } })(), /校验失败/u);
  const shorterFrame = zstdCompressSync(packed.subarray(2 * frameBytes + 1));
  await assert.rejects(prepare({
    chunks: [chunks[0], chunks[1], shorterFrame],
    index: { frames: [frames[0], frames[1], { ...frames[2], length: shorterFrame.length, sha256: sha256(shorterFrame) }] },
  })(), /校验失败/u);
});
