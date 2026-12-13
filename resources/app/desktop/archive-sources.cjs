const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { unzipSync } = require('fflate');
const { supportedName } = require('./supported-documents.cjs');

const archiveLimits = {
  maxArchiveBytes: 512 * 1024 * 1024,
  maxBooks: 200,
  maxExpandedBytes: 512 * 1024 * 1024,
};

function archiveEntryName(name) {
  const characters = Array.from(name);
  if (characters.some(character => character.charCodeAt(0) > 255)) return name;
  try {
    return new TextDecoder('gb18030', { fatal: true }).decode(Uint8Array.from(characters, character => character.charCodeAt(0)));
  } catch {
    return name;
  }
}

function normalizedEntryName(name) {
  return archiveEntryName(name).replace(/\\/gu, '/').replace(/^\.\//u, '');
}

function safeBasename(name) {
  const extension = path.extname(name);
  const base = path.win32.basename(name, extension).replace(/[\u0000-\u001f<>:"/\\|?*]/gu, '_').replace(/^[ .]+|[ .]+$/gu, '');
  const stem = (base || 'book').slice(0, 100);
  return `${stem}${extension.toLowerCase()}`;
}

function supportedArchiveEntry(name) {
  const basename = path.win32.basename(name);
  return Boolean(name && !name.endsWith('/') && !name.startsWith('/') && !name.split('/').includes('..') &&
    !name.startsWith('__MACOSX/') && !basename.startsWith('._') && !/\.(?:zip|rar)$/iu.test(basename) && supportedName.test(basename));
}

async function extractedFileMatches(filename, bytes) {
  const handle = await fs.open(filename, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size !== BigInt(bytes.length)) return false;
    const block = Buffer.allocUnsafe(Math.min(bytes.length, 4 * 1024 * 1024));
    let offset = 0;
    while (offset < bytes.length) {
      const size = Math.min(block.length, bytes.length - offset);
      const { bytesRead } = await handle.read(block, 0, size, offset);
      if (!bytesRead || !block.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) return false;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    return after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
  } finally {
    await handle.close();
  }
}

async function registerExtractedEntries(entries, sources, archiveDigest, label) {
  if (entries.length > archiveLimits.maxBooks || entries.reduce((total, entry) => total + entry.bytes.length, 0) > archiveLimits.maxExpandedBytes) {
    throw new Error(`${label} 合集的成员数量或展开大小超出读取上限。`);
  }
  // Older profiles retain the last member at this path. Give only earlier
  // aliases a stable suffix, so existing notes still point to the same bytes.
  const lastMember = new Map(entries.map(({ name }, index) => [name, index]));
  const registered = [];
  for (const [index, entry] of entries.entries()) {
    const entryDigest = createHash('sha256').update(entry.name).digest('hex').slice(0, 24);
    const name = safeBasename(entry.name);
    const key = lastMember.get(entry.name) === index ? entryDigest : entryDigest + '-' + index;
    const directory = path.join(sources.userData, 'archived-documents', archiveDigest, key);
    const output = path.join(directory, name);
    await fs.mkdir(directory, { recursive: true });
    if (!(await extractedFileMatches(output, entry.bytes).catch(() => false))) {
      const temporary = output + '.pending';
      await fs.writeFile(temporary, entry.bytes);
      await fs.rename(temporary, output);
    }
    registered.push(await sources.register(output));
  }
  return registered;
}

async function registerArchiveSources(filename, sources) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || !/\.zip$/iu.test(filename)) {
    throw new Error('请选择 ZIP 书籍合集。');
  }
  const canonical = await fs.realpath(filename);
  const stat = await fs.stat(canonical);
  if (!stat.isFile() || stat.size > archiveLimits.maxArchiveBytes) throw new Error('ZIP 合集大小超出读取上限。');
  const bytes = await fs.readFile(canonical);
  const archiveDigest = createHash('sha256').update(bytes).digest('hex');
  let expanded = 0;
  let books = 0;
  let entries;
  try {
    entries = unzipSync(bytes, {
      filter(file) {
        const name = normalizedEntryName(file.name);
        if (!supportedArchiveEntry(name)) return false;
        books++;
        expanded += file.originalSize;
        if (books > archiveLimits.maxBooks || expanded > archiveLimits.maxExpandedBytes) throw new Error('ZIP 合集的成员数量或展开大小超出读取上限。');
        return true;
      },
    });
  } catch (error) {
    if (/读取上限/u.test(error?.message || '')) throw error;
    throw new Error('ZIP 合集损坏、已加密或格式无效。');
  }
  const extracted = Object.entries(entries).map(([name, bytes]) => ({ name: normalizedEntryName(name), bytes }));
  // unzipSync returns an object keyed by raw member name, losing exact duplicates.
  if (extracted.length !== books) throw new Error('ZIP 合集中的书籍路径重复。请先将同名成员改名后再导入。');
  if (!extracted.length) throw new Error('ZIP 中没有支持的电子书；图片漫画 ZIP 请改名为 .cbz 后导入。');
  return registerExtractedEntries(extracted, sources, archiveDigest, 'ZIP');
}

module.exports = { archiveEntryName, archiveLimits, normalizedEntryName, registerArchiveSources, registerExtractedEntries, safeBasename, supportedArchiveEntry };
