'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createHalfPlaneKernel } = require('./half-plane-kernel.cjs');
const { readPlanarFrames } = require('./framed-model-data.cjs');

const chunkBytes = 4 * 1024 * 1024;
const maxDecoderBytes = 768 * 1024 * 1024;

function invalidModel() {
  return new Error('本地翻译解码模型校验失败。');
}

function readExactly(file, buffer, offset, length, position) {
  while (length > 0) {
    const count = fs.readSync(file, buffer, offset, length, position);
    if (!count) throw invalidModel();
    offset += count;
    position += count;
    length -= count;
  }
}

function readLayout(filename, { size, sha256, mapSha256 }, version) {
  const data = fs.readFileSync(filename + '.json');
  if (version === 2 && createHash('sha256').update(data).digest('hex') !== mapSha256) throw invalidModel();
  const { version: storedVersion, originalSize, originalSha256, packedSize, ranges, chunkBytes: storedChunkBytes } =
    JSON.parse(data.toString('utf8'));
  if (storedVersion !== version || originalSize !== size || originalSha256 !== sha256 ||
      (version === 2 && storedChunkBytes !== chunkBytes) ||
      !Number.isSafeInteger(size) || size <= 0 || size > maxDecoderBytes ||
      !Number.isSafeInteger(packedSize) || packedSize <= 0 || packedSize >= size ||
      !Array.isArray(ranges) || ranges.length < 1 || ranges.length > 1024) throw invalidModel();

  let decodedOffset = 0;
  let encodedOffset = 0;
  for (const { offset, length } of ranges) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
        offset < decodedOffset || length <= 0 || length % 4 || offset + length > size) throw invalidModel();
    encodedOffset += offset - decodedOffset;
    encodedOffset += encodedOffset % 2 + length / 2;
    decodedOffset = offset + length;
  }
  if (encodedOffset + size - decodedOffset !== packedSize) throw invalidModel();
  return { packedSize, ranges };
}

function restoreHalfDecoder(filename, signature) {
  const { size } = signature;
  const { packedSize, ranges } = readLayout(filename, signature, 1);
  const file = fs.openSync(filename, 'r');
  try {
    if (fs.fstatSync(file).size !== packedSize) throw invalidModel();
    const result = Buffer.allocUnsafeSlow(size);
    const halfValues = new Float16Array(chunkBytes / 4);
    const floats = new Float32Array(chunkBytes / 4);
    const packed = Buffer.from(halfValues.buffer);
    const unaligned = Buffer.from(floats.buffer);
    let encodedOffset = 0;
    let decodedOffset = 0;
    for (const { offset, length } of ranges) {
      const literalBytes = offset - decodedOffset;
      readExactly(file, result, decodedOffset, literalBytes, encodedOffset);
      encodedOffset += literalBytes;
      encodedOffset += encodedOffset % 2;
      for (let start = 0; start < length; start += chunkBytes) {
        const bytes = Math.min(chunkBytes, length - start);
        const count = bytes / 4;
        const destination = offset + start;
        readExactly(file, packed, 0, bytes / 2, encodedOffset + start / 2);
        const incoming = halfValues.subarray(0, count);
        if (destination % 4 === 0) {
          new Float32Array(result.buffer, destination, count).set(incoming);
        } else {
          floats.set(incoming);
          unaligned.copy(result, destination, 0, bytes);
        }
      }
      encodedOffset += length / 2;
      decodedOffset = offset + length;
    }
    readExactly(file, result, decodedOffset, size - decodedOffset, encodedOffset);
    return result.buffer;
  } finally {
    fs.closeSync(file);
  }
}

function createPlanarWidener() {
  const { memory, widen } = createHalfPlaneKernel();
  const outputAddress = chunkBytes / 2;
  const input = Buffer.from(memory.buffer, 0, outputAddress);
  const output = Buffer.from(memory.buffer, outputAddress, chunkBytes);
  const widened = new Float32Array(memory.buffer, outputAddress, chunkBytes / 4);
  const tail = new Float16Array(15);
  const tailBits = new Uint16Array(tail.buffer);

  function widenInto(target, offset, bytes) {
    const count = bytes / 4;
    const blocks = Math.floor(count / 16);
    widen(0, count, outputAddress, blocks);
    const processed = blocks * 16;
    for (let i = processed; i < count; i++) tailBits[i - processed] = input[i] | (input[count + i] << 8);
    widened.set(tail.subarray(0, count - processed), processed);
    output.copy(target, offset, 0, bytes);
  }
  return { input, widenInto };
}

let planeKernel;

function restorePlanarHalfDecoder(filename, signature) {
  const { size, packedSha256, mapSha256 } = signature;
  if (!/^[\da-f]{64}$/u.test(packedSha256) || !/^[\da-f]{64}$/u.test(mapSha256)) throw invalidModel();
  const { packedSize, ranges } = readLayout(filename, signature, 2);
  if (packedSize !== signature.packedSize) throw invalidModel();

  const file = fs.openSync(filename, 'r');
  try {
    if (fs.fstatSync(file).size !== packedSize) throw invalidModel();
    const result = Buffer.allocUnsafeSlow(size);
    const hash = createHash('sha256');
    const { input, widenInto } = (planeKernel ??= createPlanarWidener());

    function readSigned(buffer, offset, length, position) {
      if (!length) return;
      readExactly(file, buffer, offset, length, position);
      hash.update(buffer.subarray(offset, offset + length));
    }

    let encodedOffset = 0;
    let decodedOffset = 0;
    for (const { offset, length } of ranges) {
      const literalBytes = offset - decodedOffset;
      readSigned(result, decodedOffset, literalBytes, encodedOffset);
      encodedOffset += literalBytes;
      if (encodedOffset % 2) {
        // Alignment bytes are part of the signed packed asset.
        readSigned(input, 0, 1, encodedOffset++);
      }
      for (let start = 0; start < length; start += chunkBytes) {
        const bytes = Math.min(chunkBytes, length - start);
        readSigned(input, 0, bytes / 2, encodedOffset + start / 2);
        widenInto(result, offset + start, bytes);
      }
      encodedOffset += length / 2;
      decodedOffset = offset + length;
    }
    readSigned(result, decodedOffset, size - decodedOffset, encodedOffset);
    if (hash.digest('hex') !== packedSha256) throw invalidModel();
    return result.buffer;
  } finally {
    fs.closeSync(file);
  }
}

async function restoreFramedPlanarHalfDecoder(filename, signature) {
  const { size, packedSha256, mapSha256 } = signature;
  const layout = filename + '.json';
  if (!/^[\da-f]{64}$/u.test(packedSha256) || !/^[\da-f]{64}$/u.test(mapSha256) ||
      fs.realpathSync.native(layout) !== layout) throw invalidModel();
  const { packedSize, ranges } = readLayout(filename, signature, 2);
  if (packedSize !== signature.packedSize) throw invalidModel();

  const sections = [];
  let packedOffset = 0;
  let decodedOffset = 0;
  function append(kind, length, target) {
    if (!length) return;
    sections.push({ kind, length, target });
    packedOffset += length;
  }
  for (const { offset, length } of ranges) {
    append('literal', offset - decodedOffset, decodedOffset);
    append('padding', packedOffset % 2);
    for (let start = 0; start < length; start += chunkBytes) {
      append('weights', Math.min(chunkBytes, length - start) / 2, offset + start);
    }
    decodedOffset = offset + length;
  }
  append('literal', size - decodedOffset, decodedOffset);
  if (packedOffset !== packedSize) throw invalidModel();

  const result = Buffer.allocUnsafeSlow(size);
  const { input, widenInto } = createPlanarWidener();
  let current = 0;
  let received = 0;
  await readPlanarFrames(path.dirname(filename), signature, bytes => {
    for (let copied = 0; copied < bytes.length;) {
      const section = sections[current];
      if (!section) throw invalidModel();
      const count = Math.min(bytes.length - copied, section.length - received);
      if (section.kind === 'literal') bytes.copy(result, section.target + received, copied, copied + count);
      if (section.kind === 'weights') bytes.copy(input, received, copied, copied + count);
      copied += count;
      received += count;
      if (received === section.length) {
        if (section.kind === 'weights') widenInto(result, section.target, section.length * 2);
        current++;
        received = 0;
      }
    }
  });
  if (current !== sections.length || received) throw invalidModel();
  return result.buffer;
}

module.exports = { restoreHalfDecoder, restorePlanarHalfDecoder, restoreFramedPlanarHalfDecoder };
