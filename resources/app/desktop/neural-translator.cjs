'use strict';

const { fork } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { detectSourceLanguage, translationRoute } = require('./neural-languages.cjs');
const { sharedEmbeddingSignature, sharedEmbeddingArchives } = require('./en-ko-shared-embedding.cjs');
const { framedArchiveFiles, framedSignature, framedPlanarFiles, framedPlanarSignature,
  framedEncoderFiles, framedEncoderSignature } = require('./framed-model-data.cjs');

const IDLE_MS = 120000;
const REQUEST_TIMEOUT = 180000;
const MODEL_READ_BYTES = 512 * 1024;
const halfEncoderFile = 'onnx/encoder_model_quantized.onnx';
const halfDecoderFile = 'onnx/decoder_model_merged_quantized.onnx.half';

function digest(filename) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filename, { highWaterMark: MODEL_READ_BYTES });
    stream.on('error', reject);
    stream.on('data', block => hash.update(block));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function cancelled() {
  return new DOMException('本地翻译已取消。', 'AbortError');
}

function createNeuralTranslator(options = {}) {
  const root = options.modelRoot || (process.resourcesPath && path.join(process.resourcesPath, 'local-models', 'Xenova'));
  const worker = options.worker || path.join(__dirname, 'neural-translator-worker.cjs');
  const manifestPath = path.join(root || '', 'neural-model-manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { manifest = { models: {} }; }
  const enKo = manifest.models?.['en-ko'];
  const sharedEmbedding = sharedEmbeddingSignature(enKo);
  const half = enKo?.halfDecoder;
  const halfFrames = framedPlanarSignature(enKo);
  const encoderFrames = framedEncoderSignature(enKo);
  const halfMap = enKo?.files?.[halfDecoderFile + '.json'];
  const storedHalf = half?.frameVersion === undefined ? enKo?.files?.[halfDecoderFile] :
    halfFrames && { size: half.packedSize, sha256: half.packedSha256 };
  // The bundled worker verifies the planar input and encoder during its reads.
  // Injected workers still receive full parent verification.
  const verifiedHalf = !options.worker && half?.version === 2 && storedHalf && halfMap ? {
    size: half.size,
    sha256: half.sha256,
    packedSize: storedHalf.size,
    packedSha256: storedHalf.sha256,
    mapSha256: halfMap.sha256,
    encoder: enKo.files?.[halfEncoderFile],
    ...(encoderFrames && { encoderFrames }),
    ...(halfFrames && { frames: halfFrames }),
  } : null;
  const framed = Object.create(null);
  for (const [pair, model] of Object.entries(manifest.models ?? {})) {
    if (!/^[a-z]{2}-[a-z]{2}$/u.test(pair)) continue;
    const signature = framedSignature(model);
    if (signature) framed[pair] = signature;
  }
  const framedArgument = Object.keys(framed).length ? JSON.stringify(framed) : null;
  const verified = new Map();
  let child;
  let current;
  let queue = Promise.resolve();
  let idle;
  let diagnostics = '';
  let closed = false;
  let pending = 0;

  function available() {
    try {
      return Boolean(root && fs.statSync(worker).isFile() && ['en-zh', 'zh-en'].every(pair =>
        Object.entries(manifest.models?.[pair]?.files || {}).length && Object.entries(manifest.models[pair].files)
          .every(([file, expected]) => fs.statSync(path.join(root, 'opus-mt-' + pair, file)).size === expected.size)));
    } catch { return false; }
  }

  async function verify(pair) {
    if (verified.has(pair)) return verified.get(pair);
    const expected = manifest.models?.[pair]?.files;
    const promise = (async () => {
      if (!expected || !root) throw new Error(`尚未安装 ${pair} 本地翻译模型。`);
      const base = fs.realpathSync(path.join(root, 'opus-mt-' + pair));
      if (pair === 'en-ko' && enKo.sharedEmbedding !== undefined && !sharedEmbedding)
        throw new Error('本地英译韩共享词嵌入校验失败。');
      if (pair === 'en-ko' && enKo.framedEncoder !== undefined &&
          (!encoderFrames || half?.version !== 2 || fs.existsSync(path.join(base, halfEncoderFile))))
        throw new Error('本地英译韩分帧编码器校验失败。');
      if (path.relative(fs.realpathSync(root), base).startsWith('..')) throw new Error('本地翻译模型路径无效。');
      for (const [file, signature] of Object.entries(expected)) {
        const filename = fs.realpathSync(path.join(base, file));
        const deferredHalf = verifiedHalf && pair === 'en-ko' &&
          (file === (verifiedHalf.frames ? framedPlanarFiles.archive : halfDecoderFile) ||
          (file === halfEncoderFile && verifiedHalf.encoder) ||
          (file === framedEncoderFiles.archive && verifiedHalf.encoderFrames));
        const deferredEmbedding = !options.worker && sharedEmbedding && pair === 'en-ko' && sharedEmbeddingArchives.includes(file);
        const deferred = deferredHalf || deferredEmbedding ||
          (!options.worker && framed[pair] && framedArchiveFiles.includes(file));
        if (path.relative(base, filename).startsWith('..') || fs.statSync(filename).size !== signature.size ||
          (!deferred && await digest(filename) !== signature.sha256)) throw new Error(`${pair} 本地翻译模型校验失败。`);
      }
    })();
    verified.set(pair, promise);
    promise.catch(() => verified.delete(pair));
    return promise;
  }

  function settle(error, result) {
    if (!current) return;
    const request = current;
    current = undefined;
    clearTimeout(request.timer);
    request.signal?.removeEventListener('abort', request.abort);
    if (error) request.reject(error);
    else request.resolve(result);
  }

  function stop(error) {
    clearTimeout(idle);
    if (child) {
      const process = child;
      child = undefined;
      process.removeAllListeners('exit');
      process.kill();
    }
    settle(error);
  }

  function launch() {
    if (closed) throw cancelled();
    if (child) return child;
    diagnostics = '';
    const args = verifiedHalf || framedArgument ? [root, verifiedHalf ? JSON.stringify(verifiedHalf) : ''] : [root];
    if (framedArgument) args.push(framedArgument);
    const process = fork(worker, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...processEnvironment(), ELECTRON_RUN_AS_NODE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    });
    child = process;
    process.stderr.on('data', block => { diagnostics = (diagnostics + block.toString('utf8')).slice(-6000); });
    process.on('message', message => {
      if (!current || message?.id !== current.id) return;
      if (message.type === 'result') settle(null, message.result);
      else if (message.type === 'error') settle(new Error(message.error || '本地神经翻译失败。'));
      if (!current) {
        clearTimeout(idle);
        idle = setTimeout(() => stop(), IDLE_MS);
        idle.unref();
      }
    });
    process.on('error', () => {
      if (child !== process) return;
      child = undefined;
      settle(new Error('无法启动本地神经翻译进程。'));
    });
    process.on('exit', code => {
      if (child === process) child = undefined;
      if (current) settle(new Error(code ? `本地神经翻译进程异常退出（${code}）。${diagnostics.slice(-600)}` : '本地神经翻译进程已停止。'));
    });
    return process;
  }

  function processEnvironment() {
    return { ...process.env };
  }

  async function execute(payload, signal) {
    signal?.throwIfAborted();
    if (closed) throw cancelled();
    const prepared = { ...payload, sourceLanguage: detectSourceLanguage(payload.text, payload.sourceLanguage) };
    for (const pair of translationRoute(prepared.sourceLanguage, prepared.targetLanguage || 'zh-CN')) await verify(pair);
    signal?.throwIfAborted();
    clearTimeout(idle);
    const process = launch();
    return new Promise((resolve, reject) => {
      const request = { id: prepared.id, resolve, reject, signal };
      request.abort = () => stop(signal.reason || cancelled());
      request.timer = setTimeout(() => stop(new Error('本地神经翻译请求超时，请重试。')), REQUEST_TIMEOUT);
      request.timer.unref();
      current = request;
      signal?.addEventListener('abort', request.abort, { once: true });
      process.send({ type: 'translate', ...prepared }, error => {
        if (error && current === request) stop(new Error('无法向本地神经翻译进程发送文本。'));
      });
    });
  }

  return {
    status() {
      const ok = available();
      return ok ? { available: true, engine: 'ASTRA Neural MT', local: true, remote: false } :
        { available: false, reason: '本地 ASTRA Neural MT 模型或运行组件不完整。' };
    },
    translate(payload, signal) {
      pending++;
      const result = queue.then(() => execute(payload, signal));
      queue = result.catch(() => {});
      result.then(() => { pending--; }, () => { pending--; });
      return result;
    },
    cancel(id) {
      if (current?.id === id) stop(cancelled());
    },
    close() {
      closed = true;
      stop(cancelled());
      verified.clear();
    },
    _inspect() {
      return { childPid: child?.pid || null, currentId: current?.id || null, pending, verifiedPairs: [...verified.keys()] };
    },
  };
}

module.exports = { createNeuralTranslator };
