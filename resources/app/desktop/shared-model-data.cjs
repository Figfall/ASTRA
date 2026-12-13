'use strict';

const { createHash } = require('node:crypto');
const { existsSync, realpathSync } = require('node:fs');
const { open, readFile } = require('node:fs/promises');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { zstdDecompress } = require('node:zlib');
const { promisify } = require('node:util');
const decompressTokenizer = promisify(zstdDecompress);
const { restoreHalfDecoder, restorePlanarHalfDecoder, restoreFramedPlanarHalfDecoder } = require('./half-model-data.cjs');
const { createFramedModelSource, framedEncoderSignature, restoreFramedEncoder } = require('./framed-model-data.cjs');

const decoderName = 'decoder_model_merged_quantized.onnx';
const encoderName = 'encoder_model_quantized.onnx';
const tokenizerName = 'tokenizer.json';
const tokenizerArchive = tokenizerName + '.zst';
const maxTokenizerBytes = 16 * 1024 * 1024;
const mirroredTokenizerNames = {
  'vocab.json': 'vocab.json',
  'source.spm': 'target.spm',
  'target.spm': 'source.spm',
};
const maxDecoderBytes = 128 * 1024 * 1024;

function invalidModel() {
  return new Error('本地翻译共享解码模型校验失败。');
}

async function readExactly(file, output, from, to, length) {
  for (let read = 0; read < length;) {
    const { bytesRead } = await file.read(output, to + read, length - read, from + read);
    if (!bytesRead) throw invalidModel();
    read += bytesRead;
  }
}

async function restoreSharedDecoder(directory, { size, sha256, ranges }) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxDecoderBytes ||
      !Array.isArray(ranges) || ranges.length < 1 || ranges.length > 16 ||
      !/^[\da-f]{64}$/u.test(sha256)) throw invalidModel();

  let packed, encoder;
  try {
    packed = await open(path.join(directory, decoderName + '.part'), 'r');
    encoder = await open(path.join(directory, encoderName), 'r');
    const [stored, source] = await Promise.all([packed.stat(), encoder.stat()]);
    let end = 0;
    let shared = 0;
    for (const { decoderOffset, encoderOffset, length } of ranges) {
      if (![decoderOffset, encoderOffset, length].every(Number.isSafeInteger) ||
          decoderOffset < end || length <= 0 || decoderOffset + length > size ||
          encoderOffset < 0 || encoderOffset + length > source.size) throw invalidModel();
      end = decoderOffset + length;
      shared += length;
    }
    if (!stored.isFile() || !source.isFile() || stored.size + shared !== size) throw invalidModel();

    // Read each range directly into the final standalone buffer.
    const output = Buffer.allocUnsafeSlow(size);
    let decoderPosition = 0;
    let storedPosition = 0;
    for (const { decoderOffset, encoderOffset, length } of ranges) {
      const literal = decoderOffset - decoderPosition;
      await readExactly(packed, output, storedPosition, decoderPosition, literal);
      await readExactly(encoder, output, encoderOffset, decoderOffset, length);
      storedPosition += literal;
      decoderPosition = decoderOffset + length;
    }
    await readExactly(packed, output, storedPosition, decoderPosition, size - decoderPosition);
    if (createHash('sha256').update(output).digest('hex') !== sha256) throw invalidModel();
    return output.buffer;
  } finally {
    await Promise.all([packed?.close(), encoder?.close()]);
  }
}

function modelBuffer(bytes) {
  const { buffer, byteLength, byteOffset } = bytes;
  return byteOffset === 0 && byteLength === buffer.byteLength
    ? buffer : buffer.slice(byteOffset, byteOffset + byteLength);
}

async function readSignedEncoder(filename, { signature, expected }) {
  const { size, sha256 } = signature;
  if (!Number.isSafeInteger(size) || size <= 0 ||
      !/^[\da-f]{64}$/u.test(sha256) || expected?.size !== size || expected.sha256 !== sha256 ||
      realpathSync.native(filename) !== filename) throw invalidModel();
  const bytes = await readFile(filename);
  if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) throw invalidModel();
  return modelBuffer(bytes);
}

function invalidTokenizerAlias() {
  return new Error('本地翻译共享分词资源校验失败。');
}

async function readSignedTokenizer({ canonical, size, sha256 }) {
  if (realpathSync.native(canonical) !== canonical) throw invalidTokenizerAlias();
  const file = await open(canonical, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size) throw invalidTokenizerAlias();
    const bytes = await file.readFile();
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw invalidTokenizerAlias();
    }
    return modelBuffer(bytes);
  } finally {
    await file.close();
  }
}

async function readPackedTokenizer(filename, { raw, packed }) {
  if (existsSync(filename)) throw invalidTokenizerAlias();
  const archive = filename + '.zst';
  if (realpathSync.native(archive) !== archive) throw invalidTokenizerAlias();
  const file = await open(archive, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== packed.size) throw invalidTokenizerAlias();
    const bytes = await file.readFile();
    if (bytes.length !== packed.size || createHash('sha256').update(bytes).digest('hex') !== packed.sha256)
      throw invalidTokenizerAlias();
    const restored = await decompressTokenizer(bytes, { maxOutputLength: raw.size }).catch(() => {
      throw invalidTokenizerAlias();
    });
    if (restored.length !== raw.size || createHash('sha256').update(restored).digest('hex') !== raw.sha256)
      throw invalidTokenizerAlias();
    return modelBuffer(restored);
  } finally {
    await file.close();
  }
}

function packedTokenizerSignature(model) {
  const raw = model.packedTokenizer;
  const packed = model.files?.[tokenizerArchive];
  const valid = signature => Number.isSafeInteger(signature?.size) && signature.size > 0 &&
    signature.size <= maxTokenizerBytes && /^[\da-f]{64}$/u.test(signature.sha256);
  if (raw?.version !== 1 || model.sharedTokenizerBytes || model.files?.[tokenizerName] ||
      !valid(raw) || !valid(packed) || packed.size >= raw.size) throw invalidTokenizerAlias();
  return { raw, packed };
}

function modelResponse(size, restore) {
  let loaded;
  const load = () => (loaded ??= Promise.resolve().then(restore));
  const body = new ReadableStream({
    async pull(controller) {
      controller.enqueue(new Uint8Array(await load()));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const response = new Response(body, { headers: { 'Content-Length': String(size) } });
  response.arrayBuffer = load;
  return response;
}

function createSharedModelCache(root, manifest, verifiedHalf, verifiedFrames) {
  const encoders = new Map();
  const decoders = new Map();
  const framed = new Map();
  const tokenizers = new Map();
  const packedTokenizers = new Map();
  for (const [pair, model] of Object.entries(manifest.models ?? {})) {
    if (!/^[a-z]{2}-[a-z]{2}$/u.test(pair) || !model) continue;
    const directory = path.join(root, 'opus-mt-' + pair);
    if (model.packedTokenizer !== undefined) {
      packedTokenizers.set(path.join(directory, tokenizerName), packedTokenizerSignature(model));
    }
    if (model.framedModel === 1) {
      const onnx = path.join(directory, 'onnx');
      const entry = { pair, onnx, decoder: model.sharedDecoder, signature: verifiedFrames?.[pair], modelSource: null };
      framed.set(path.join(onnx, encoderName), { entry, which: 0 });
      framed.set(path.join(onnx, decoderName), { entry, which: 1 });
    } else if (model.sharedDecoder || model.halfDecoder) {
      decoders.set(path.join(directory, 'onnx', decoderName), model);
      if (pair === 'en-ko' && model.halfDecoder?.version === 2) {
        const filename = path.join(directory, 'onnx', encoderName);
        if (model.framedEncoder !== undefined) {
          encoders.set(filename, { packed: true,
            frames: verifiedHalf?.encoderFrames, expected: framedEncoderSignature(model) });
        } else if (verifiedHalf?.encoder) {
          encoders.set(filename, { signature: verifiedHalf.encoder,
            expected: model.files?.['onnx/' + encoderName] });
        }
      }
    }
    const [source, target] = pair.split('-');
    if (source === target) continue;
    const mirroredDirectory = path.join(root, 'opus-mt-' + target + '-' + source);
    const size = model.sharedTokenizerBytes;
    if (Number.isSafeInteger(size) && size > 0) {
      const canonical = path.join(mirroredDirectory, tokenizerName);
      tokenizers.set(path.join(directory, tokenizerName), { canonical, size });
    }
    for (const [name, signature] of Object.entries(model.tokenizerAliases ?? {})) {
      if (!Object.hasOwn(mirroredTokenizerNames, name) || !Number.isSafeInteger(signature?.size) ||
          signature.size <= 0 || !/^[\da-f]{64}$/u.test(signature.sha256)) throw invalidTokenizerAlias();
      const canonical = path.join(mirroredDirectory, mirroredTokenizerNames[name]);
      tokenizers.set(path.join(directory, name), { canonical, size: signature.size, sha256: signature.sha256 });
    }
  }
  if (!decoders.size && !framed.size && !tokenizers.size && !packedTokenizers.size) return null;
  return {
    match(filename) {
      if (typeof filename !== 'string' || !path.isAbsolute(filename)) return;
      const modelPath = path.normalize(filename);
      const directPacked = packedTokenizers.get(modelPath);
      if (directPacked) return modelResponse(directPacked.raw.size, () => readPackedTokenizer(modelPath, directPacked));
      const tokenizer = tokenizers.get(modelPath);
      if (tokenizer) {
        if (tokenizer.sha256) {
          if (existsSync(modelPath)) return;
          return modelResponse(tokenizer.size, () => readSignedTokenizer(tokenizer));
        }
        const mirroredPacked = packedTokenizers.get(tokenizer.canonical);
        if (mirroredPacked) {
          if (existsSync(modelPath) || mirroredPacked.raw.size !== tokenizer.size) throw invalidTokenizerAlias();
          return modelResponse(tokenizer.size, () => readPackedTokenizer(tokenizer.canonical, mirroredPacked));
        }
        return modelResponse(tokenizer.size, async () => {
          const bytes = await readFile(tokenizer.canonical);
          if (bytes.length !== tokenizer.size) throw new Error('本地翻译分词器文件大小不符。');
          return modelBuffer(bytes);
        });
      }
      const location = framed.get(modelPath);
      if (location) {
        const { entry, which } = location;
        const model = (entry.modelSource ??= createFramedModelSource(entry.onnx, entry.pair, entry.signature, entry.decoder));
        return modelResponse(model.sizes[which], () => model.read(which));
      }
      const encoder = encoders.get(modelPath);
      if (encoder?.packed) {
        const { frames, expected } = encoder;
        if (!frames || !isDeepStrictEqual(frames, expected)) throw invalidModel();
        return modelResponse(frames.raw.size, () => restoreFramedEncoder(modelPath, frames));
      }
      if (encoder) return modelResponse(encoder.signature.size, () => readSignedEncoder(modelPath, encoder));
      const model = decoders.get(modelPath);
      if (!model) return;
      if (model.halfDecoder) {
        const { version, size, sha256, frameVersion, packedSize, packedSha256 } = model.halfDecoder;
        return modelResponse(size, () => {
          if (frameVersion !== undefined) {
            if (version !== 2 || frameVersion !== 1 || !verifiedHalf?.frames ||
                verifiedHalf.size !== size || verifiedHalf.sha256 !== sha256 ||
                verifiedHalf.packedSize !== packedSize || verifiedHalf.packedSha256 !== packedSha256) throw invalidModel();
            return restoreFramedPlanarHalfDecoder(modelPath + '.half', verifiedHalf);
          }
          if (verifiedHalf?.frames) throw invalidModel();
          if (version !== 2) return restoreHalfDecoder(modelPath + '.half', model.halfDecoder);
          if (verifiedHalf?.size !== size || verifiedHalf.sha256 !== sha256) throw invalidModel();
          return restorePlanarHalfDecoder(modelPath + '.half', verifiedHalf);
        });
      }
      return modelResponse(model.sharedDecoder.size, () => restoreSharedDecoder(path.dirname(modelPath), model.sharedDecoder));
    },
    async put() { /* The bundled model cache is read-only. */ },
  };
}

module.exports = { createSharedModelCache };
