const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { supportedName } = require('./supported-documents.cjs');

const windows = process.platform === 'win32';
const pathKey = value => windows ? path.normalize(value).toLowerCase() : path.normalize(value);
const sameFileVersion = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const maxPathUnits = 32_767;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

function localPath(value) {
  if (typeof value !== 'string' || !value || value.length > maxPathUnits || /[\u0000-\u001f]/u.test(value) ||
      !path.isAbsolute(value) || value.startsWith('\\\\') || value.startsWith('//')) return null;
  if (windows && (!/^[A-Z]:[\\/]/iu.test(value) || /[<>:"|?*]/u.test(value.slice(2)) ||
      value.slice(3).split(/[\\/]/u).some(part => part && (/[. ]$/u.test(part) ||
        /^(?:CON(?:IN\$|OUT\$)?|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:[ .]|$)/iu.test(part))))) return null;
  return path.normalize(value);
}

function localBookPath(value) {
  const filename = localPath(value);
  return filename && supportedName.test(filename) ? filename : null;
}

async function realLocation(value, type) {
  const filename = localPath(value);
  if (!filename || pathKey(await fs.realpath(filename)) !== pathKey(filename)) {
    throw new Error('请选择无链接的本地路径。');
  }
  const stat = await fs.lstat(filename, { bigint: true });
  if (type === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
    throw new Error(type === 'directory' ? '请选择数据目录。' : '数据项必须是普通文件。');
  }
  return { filename, stat };
}

async function withStableFile(value, operation) {
  const { filename, stat } = await realLocation(value, 'file');
  const handle = await fs.open(filename, readFlags);
  try {
    if (!sameFileVersion(await handle.stat({ bigint: true }), stat)) throw new Error('文件在读取前发生变化。');
    const result = await operation(handle, stat, filename);
    const after = await realLocation(filename, 'file');
    if (!sameFileVersion(await handle.stat({ bigint: true }), stat) || !sameFileVersion(after.stat, stat)) {
      throw new Error('文件在读取期间发生变化。');
    }
    return result;
  } finally {
    await handle.close();
  }
}

async function readInto(handle, start, bytes, signal) {
  let offset = 0;
  while (offset < bytes.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, READ_CHUNK_BYTES), start + offset);
    if (!bytesRead) throw new Error('文件长度与读取结果不一致。');
    offset += bytesRead;
  }
  return bytes;
}

function readRange(handle, start, length, signal) {
  return readInto(handle, start, Buffer.allocUnsafe(length), signal);
}

async function readStableFile(filename, limit, signal) {
  signal?.throwIfAborted();
  return withStableFile(filename, (handle, { size }) => {
    if (size > BigInt(limit)) throw new Error('文件超出读取大小上限。');
    return readRange(handle, 0, Number(size), signal);
  });
}

async function legacyFingerprint(handle, filename, fileSize, modified) {
  const size = Number(fileSize);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('原书大小超出校验范围。');
  const sampleSize = 32 * 1024;
  const hash = createHash('sha256').update(pathKey(filename)).update(`${fileSize}:${modified}`);
  hash.update(await readRange(handle, 0, Math.min(size, sampleSize)));
  if (size > sampleSize) hash.update(await readRange(handle, size - sampleSize, sampleSize));
  return hash.digest('hex').slice(0, 32);
}

async function probeLegacySource(value, expectedFingerprint, establish = false) {
  const filename = localBookPath(value);
  if (!filename) return { state: 'unverified' };
  try {
    const currentFingerprint = await withStableFile(filename, (handle, { size, mtimeNs }) =>
      legacyFingerprint(handle, filename, size, mtimeNs));
    if (expectedFingerprint) return { state: currentFingerprint === expectedFingerprint ? 'available' : 'changed', currentFingerprint };
    return { state: establish ? 'available' : 'unverified', currentFingerprint };
  } catch (error) {
    return { state: ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'unverified' };
  }
}

module.exports = { legacyFingerprint, localPath, localBookPath, pathKey, realLocation, withStableFile, readStableFile, readRange, readInto, READ_CHUNK_BYTES, probeLegacySource };
