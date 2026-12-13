'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { constants, createZstdDecompress, zstdDecompress } = require('node:zlib');
const { promisify } = require('node:util');
const { finished } = require('node:stream/promises');

const rawModelFiles = ['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx.part'];
const framedArchiveFiles = rawModelFiles.map(file => file + '.frames.zst');
const framedIndexFile = 'onnx/framed-model-index.json';
const framedEncoderFiles = Object.freeze({
  archive: framedArchiveFiles[0],
  index: 'onnx/framed-encoder-index.json',
});
const frameBytes = 2 * 1024 * 1024;
const maxModelBytes = 128 * 1024 * 1024;
const maxPlanarBytes = 384 * 1024 * 1024;
const framedPlanarFiles = Object.freeze({
  archive: 'onnx/decoder_model_merged_quantized.onnx.half.frames.zst',
  index: 'onnx/framed-half-index.json',
});
const decompressFrame = zstdDecompress && promisify(zstdDecompress);
const maxIndexBytes = 64 * 1024;
const signed256 = /^[\da-f]{64}$/u;

function invalidModel() {
  return new Error('本地翻译分帧模型校验失败。');
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function framedSignature(model) {
  if (model?.framedModel !== 1) return;
  const entries = [framedIndexFile, ...framedArchiveFiles].map(name => [name, model.files?.[name]]);
  if (entries.some(([name, signature]) => !Number.isSafeInteger(signature?.size) ||
      signature.size <= 0 || signature.size > (name === framedIndexFile ? maxIndexBytes : maxModelBytes) ||
      !signed256.test(signature.sha256))) return;
  return Object.fromEntries(entries);
}

function readIndex(directory, pair, signature) {
  const index = path.join(directory, path.basename(framedIndexFile));
  const expected = signature?.[framedIndexFile];
  if (!Number.isSafeInteger(expected?.size) || expected.size <= 0 || expected.size > maxIndexBytes ||
      fs.realpathSync.native(index) !== index || fs.statSync(index).size !== expected.size) throw invalidModel();
  const bytes = fs.readFileSync(index);
  if (bytes.length !== expected.size || sha256(bytes) !== expected.sha256) throw invalidModel();

  const result = JSON.parse(bytes.toString('utf8'));
  const { version, pair: actualPair, frameSize, assets } = result;
  if (version !== 1 || actualPair !== pair || frameSize !== frameBytes ||
      !Array.isArray(assets) || assets.length !== rawModelFiles.length) throw invalidModel();
  for (const [i, asset] of assets.entries()) {
    const expectedAsset = signature[framedArchiveFiles[i]];
    if (!expectedAsset || asset?.file !== path.basename(framedArchiveFiles[i]) ||
        asset.rawRelative !== rawModelFiles[i] || !signed256.test(asset.rawSha256) ||
        asset.size !== expectedAsset.size || asset.sha256 !== expectedAsset.sha256) throw invalidModel();
  }
  return result;
}

function frameLayout(asset, maximum = maxModelBytes) {
  const { size, rawSize, frames } = asset;
  const modelSize = n => Number.isSafeInteger(n) && n > 0 && n <= maximum;
  if (!modelSize(size) || !modelSize(rawSize) || !Array.isArray(frames) ||
      frames.length !== Math.ceil(rawSize / frameBytes)) throw invalidModel();

  let encoded = 0;
  let decoded = 0;
  let largest = 0;
  for (const frame of frames) {
    const expected = Math.min(frameBytes, rawSize - decoded);
    if (!modelSize(frame.length) || frame.length > frameBytes + 1024 * 1024 ||
        frame.rawLength !== expected || !signed256.test(frame.sha256)) throw invalidModel();
    encoded += frame.length;
    decoded += frame.rawLength;
    largest = Math.max(largest, frame.length);
  }
  if (encoded !== size || decoded !== rawSize) throw invalidModel();
  return largest;
}

async function readExactly(file, buffer, count, position) {
  for (let copied = 0; copied < count;) {
    const { bytesRead } = await file.read(buffer, copied, count - copied, position + copied);
    if (!bytesRead) throw invalidModel();
    copied += bytesRead;
  }
}

function writeFrame(stream, bytes) {
  return new Promise((resolve, reject) => stream.write(bytes, error => error ? reject(error) : resolve()));
}

async function readFrames(directory, asset, consume) {
  const largest = frameLayout(asset);
  const filename = path.join(directory, asset.file);
  if (fs.realpathSync.native(filename) !== filename) throw invalidModel();
  const file = await fs.promises.open(filename, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== asset.size) throw invalidModel();
    const scratch = Buffer.allocUnsafeSlow(largest);
    // The frames are independent. One decoder can process the concatenated stream in order.
    const decoder = createZstdDecompress({
      // Match the signed raw frame size to reduce output buffer allocations.
      chunkSize: frameBytes,
      params: { [constants.ZSTD_d_windowLogMax]: 21 },
    });
    const drained = finished(decoder);
    drained.catch(() => {});
    let decoded = 0;
    let expectedDecoded = 0;
    decoder.on('data', bytes => {
      try {
        if (decoded + bytes.length > expectedDecoded) throw invalidModel();
        consume(bytes, decoded);
        decoded += bytes.length;
      } catch (error) {
        decoder.destroy(error);
      }
    });

    try {
      let encoded = 0;
      for (const frame of asset.frames) {
        await readExactly(file, scratch, frame.length, encoded);
        const bytes = scratch.subarray(0, frame.length);
        // The parent-pinned index signs every byte range and its order.
        if (sha256(bytes) !== frame.sha256) throw invalidModel();
        expectedDecoded += frame.rawLength;
        await writeFrame(decoder, bytes);
        if (decoded !== expectedDecoded) throw invalidModel();
        encoded += frame.length;
      }
      decoder.end();
      await drained;
      if (decoded !== asset.rawSize || encoded !== asset.size) throw invalidModel();
    } finally {
      decoder.destroy();
      await drained.catch(() => {});
    }
  } finally {
    await file.close();
  }
}

function decoderLayout({ size, sha256: hash, ranges }, encoderSize, partSize) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxModelBytes || !signed256.test(hash) ||
      !Array.isArray(ranges) || ranges.length < 1 || ranges.length > 16) throw invalidModel();
  let restored = 0;
  let stored = 0;
  const literals = [];
  for (const { decoderOffset, encoderOffset, length } of ranges) {
    if (![decoderOffset, encoderOffset, length].every(Number.isSafeInteger) || decoderOffset < restored ||
        length <= 0 || decoderOffset + length > size || encoderOffset < 0 || encoderOffset + length > encoderSize)
      throw invalidModel();
    const count = decoderOffset - restored;
    if (count) {
      literals.push({ target: restored, start: stored, length: count });
      stored += count;
    }
    restored = decoderOffset + length;
  }
  if (restored < size) {
    literals.push({ target: restored, start: stored, length: size - restored });
    stored += size - restored;
  }
  if (stored !== partSize) throw invalidModel();
  return literals;
}

function copyLiterals(target, sections) {
  let index = 0;
  return (bytes, position) => {
    for (let copied = 0; copied < bytes.length;) {
      const section = sections[index];
      if (!section) throw invalidModel();
      const offset = position + copied - section.start;
      const count = Math.min(bytes.length - copied, section.length - offset);
      if (offset < 0 || count <= 0) throw invalidModel();
      bytes.copy(target, section.target + offset, copied, copied + count);
      if (offset + count === section.length) index++;
      copied += count;
    }
  };
}

function createFramedModelSource(directory, pair, signature, expectedDecoder) {
  const { assets, sharedDecoder } = readIndex(directory, pair, signature);
  if (!expectedDecoder || sharedDecoder?.size !== expectedDecoder.size || sharedDecoder.sha256 !== expectedDecoder.sha256)
    throw invalidModel();
  const [encoderAsset, decoderAsset] = assets;
  frameLayout(encoderAsset);
  frameLayout(decoderAsset);
  const sections = decoderLayout(sharedDecoder, encoderAsset.rawSize, decoderAsset.rawSize);
  let prepared;

  async function restore() {
    const encoder = Buffer.allocUnsafeSlow(encoderAsset.rawSize);
    const decoder = Buffer.allocUnsafeSlow(sharedDecoder.size);
    const lanes = await Promise.allSettled([
      readFrames(directory, encoderAsset, (chunk, position) => {
        chunk.copy(encoder, position);
        for (const { encoderOffset, decoderOffset, length } of sharedDecoder.ranges) {
          const begin = Math.max(encoderOffset, position);
          const end = Math.min(encoderOffset + length, position + chunk.length);
          if (begin < end) chunk.copy(decoder, decoderOffset + begin - encoderOffset, begin - position, end - position);
        }
      }),
      readFrames(directory, decoderAsset, copyLiterals(decoder, sections)),
    ]);
    // A failed lane never leaves its peer holding file handles or buffers during a retry.
    const failure = lanes.find(lane => lane.status === 'rejected');
    if (failure) throw failure.reason;
    if (sha256(decoder) !== sharedDecoder.sha256) throw invalidModel();
    return [encoder.buffer, decoder.buffer];
  }

  function read(which) {
    // Transformers initializes the two sessions in parallel. Share this restoration once.
    const bit = 1 << which;
    if (!prepared || (prepared.requested & bit)) prepared = { requested: 0, buffers: restore() };
    const current = prepared;
    current.requested |= bit;
    if (current.requested === 3) prepared = null;
    return current.buffers.then(buffers => {
      const buffer = buffers[which];
      buffers[which] = null;
      return buffer;
    }, error => {
      if (prepared === current) prepared = null;
      throw error;
    });
  }

  return { sizes: [encoderAsset.rawSize, sharedDecoder.size], read };
}

function framedEncoderSignature(model) {
  const raw = model?.framedEncoder;
  if (raw?.version !== 1 || model.files?.[rawModelFiles[0]]) return;
  const archive = model.files?.[framedEncoderFiles.archive];
  const index = model.files?.[framedEncoderFiles.index];
  if (!validSignature(raw, maxModelBytes) || !validSignature(archive, maxModelBytes) ||
      !validSignature(index, maxIndexBytes) || archive.size >= raw.size) return;
  return { raw: { size: raw.size, sha256: raw.sha256 }, archive, index };
}

async function restoreFramedEncoder(filename, expected) {
  if (path.basename(filename) !== path.basename(rawModelFiles[0]) ||
      !validSignature(expected?.raw, maxModelBytes) ||
      !validSignature(expected?.archive, maxModelBytes) ||
      !validSignature(expected?.index, maxIndexBytes) || fs.existsSync(filename)) throw invalidModel();
  const directory = path.dirname(filename);
  const index = path.join(directory, path.basename(framedEncoderFiles.index));
  if (fs.realpathSync.native(index) !== index || fs.statSync(index).size !== expected.index.size) throw invalidModel();
  const bytes = fs.readFileSync(index);
  if (bytes.length !== expected.index.size || sha256(bytes) !== expected.index.sha256) throw invalidModel();
  const { version, frameSize, asset } = JSON.parse(bytes.toString('utf8'));
  if (version !== 1 || frameSize !== frameBytes ||
      asset?.file !== path.basename(framedEncoderFiles.archive) ||
      asset.rawRelative !== rawModelFiles[0] || asset.size !== expected.archive.size ||
      asset.sha256 !== expected.archive.sha256 || asset.rawSize !== expected.raw.size ||
      asset.rawSha256 !== expected.raw.sha256) throw invalidModel();
  const output = Buffer.allocUnsafeSlow(asset.rawSize);
  await readFrames(directory, asset, (chunk, position) => chunk.copy(output, position));
  if (sha256(output) !== asset.rawSha256) throw invalidModel();
  return output.buffer;
}

function framedPlanarSignature(model) {
  if (model?.halfDecoder?.frameVersion !== 1) return;
  const archive = model.files?.[framedPlanarFiles.archive];
  const index = model.files?.[framedPlanarFiles.index];
  if (!validSignature(archive, maxPlanarBytes) || !validSignature(index, maxIndexBytes)) return;
  return { archive, index };
}

function validSignature(signature, maximum) {
  return Number.isSafeInteger(signature?.size) && signature.size > 0 &&
    signature.size <= maximum && signed256.test(signature.sha256);
}

async function readPlanarFrames(directory, signature, consume) {
  const { packedSize, packedSha256, mapSha256, frames: expected } = signature;
  if (!decompressFrame || !validSignature(expected?.archive, maxPlanarBytes) || !validSignature(expected?.index, maxIndexBytes))
    throw invalidModel();

  const indexPath = path.join(directory, path.basename(framedPlanarFiles.index));
  if (fs.realpathSync.native(indexPath) !== indexPath || fs.statSync(indexPath).size !== expected.index.size)
    throw invalidModel();
  const index = fs.readFileSync(indexPath);
  if (index.length !== expected.index.size || sha256(index) !== expected.index.sha256) throw invalidModel();
  const asset = JSON.parse(index);
  if (asset.version !== 1 || asset.frameBytes !== frameBytes || asset.size !== expected.archive.size ||
      asset.archiveSha256 !== expected.archive.sha256 || asset.rawSize !== packedSize ||
      asset.encodedHalfSha256 !== packedSha256 || asset.layoutSha256 !== mapSha256 ||
      asset.size >= asset.rawSize) throw invalidModel();
  const largest = frameLayout(asset, maxPlanarBytes);

  const filename = path.join(directory, path.basename(framedPlanarFiles.archive));
  if (fs.realpathSync.native(filename) !== filename) throw invalidModel();
  const file = await fs.promises.open(filename, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== asset.size) throw invalidModel();
    const buffers = [Buffer.allocUnsafeSlow(largest), Buffer.allocUnsafeSlow(largest)];
    const pending = new Array(buffers.length);
    let encoded = 0;

    async function decode(frame, scratch, position) {
      await readExactly(file, scratch, frame.length, position);
      const bytes = scratch.subarray(0, frame.length);
      // The signed index authenticates each complete frame and its order.
      if (sha256(bytes) !== frame.sha256) throw invalidModel();
      const output = await decompressFrame(bytes, {
        chunkSize: frameBytes,
        maxOutputLength: frame.rawLength,
        params: { [constants.ZSTD_d_windowLogMax]: 21 },
      }).catch(() => { throw invalidModel(); });
      if (output.length !== frame.rawLength) throw invalidModel();
      return output;
    }

    function schedule(frameNumber) {
      const frame = asset.frames[frameNumber];
      const slot = frameNumber % buffers.length;
      pending[slot] = decode(frame, buffers[slot], encoded).then(bytes => ({ bytes }), error => ({ error }));
      encoded += frame.length;
    }

    for (let frame = 0; frame < Math.min(buffers.length, asset.frames.length); frame++) schedule(frame);
    try {
      for (let frame = 0; frame < asset.frames.length; frame++) {
        const { bytes, error } = await pending[frame % buffers.length];
        if (error) throw error;
        const next = frame + buffers.length;
        if (next < asset.frames.length) schedule(next);
        consume(bytes);
      }
    } finally {
      // Wait for the remaining read or decode before closing the handle on failure.
      await Promise.all(pending);
    }
  } finally {
    await file.close();
  }
}

module.exports = {
  framedArchiveFiles, framedSignature, createFramedModelSource,
  framedEncoderFiles, framedEncoderSignature, restoreFramedEncoder,
  framedPlanarFiles, framedPlanarSignature, readPlanarFrames,
};
