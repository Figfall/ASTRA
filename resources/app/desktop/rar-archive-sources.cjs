const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { archiveLimits, normalizedEntryName, registerExtractedEntries, supportedArchiveEntry } = require('./archive-sources.cjs');

let decoderPromise;
function decoder() {
  return decoderPromise ??= import(pathToFileURL(path.join(__dirname, '../renderer/vendor/unrar/index.esm.js')).href);
}

async function registerRarArchiveSources(filename, sources) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || !/\.rar$/iu.test(filename)) {
    throw new Error('请选择 RAR 书籍合集。');
  }
  const canonical = await fs.realpath(filename);
  const stat = await fs.stat(canonical);
  if (!stat.isFile() || stat.size > archiveLimits.maxArchiveBytes) throw new Error('RAR 合集大小超出读取上限。');
  const [bytes, wasmBinary] = await Promise.all([
    fs.readFile(canonical),
    fs.readFile(path.join(__dirname, '../renderer/vendor/unrar/js/unrar.wasm')),
  ]);
  const { createExtractorFromData } = await decoder();
  let extractor;
  try {
    extractor = await createExtractorFromData({ data: bytes, wasmBinary });
  } catch (error) {
    throw new Error(`RAR 合集损坏或格式无效：${error.message || error}`);
  }
  try {
    let headers;
    try {
      headers = [...extractor.getFileList().fileHeaders];
    } catch (error) {
      throw new Error(`RAR 合集目录无法读取，文件损坏或格式无效：${error.message || error}`);
    }
    const selected = headers.filter(header => !header.flags.directory && supportedArchiveEntry(normalizedEntryName(header.name)));
    if (selected.some(header => header.flags.encrypted)) throw new Error('受密码保护的 RAR 书籍合集暂不支持。');
    if (!selected.length) throw new Error('RAR 中没有支持的电子书；图片漫画 RAR 请改名为 .cbr 后导入。');
    if (selected.length > archiveLimits.maxBooks || selected.reduce((total, header) => total + Number(header.unpSize || 0), 0) > archiveLimits.maxExpandedBytes) {
      throw new Error('RAR 合集的成员数量或展开大小超出读取上限。');
    }
    const names = selected.map(header => header.name);
    if (new Set(names).size !== names.length) throw new Error('RAR 合集中的书籍路径重复。请先将同名成员改名后再导入。');
    let files;
    try {
      files = [...extractor.extract({ files: names }).files];
    } catch (error) {
      throw new Error(`RAR 合集成员解压失败：${error.message || error}`);
    }
    const byName = new Map(files.map(file => [file.fileHeader.name, file.extraction]));
    const entries = selected.map(header => ({ name: normalizedEntryName(header.name), bytes: byName.get(header.name) }));
    if (entries.some(entry => !entry.bytes)) throw new Error('RAR 合集成员解压结果不完整。');
    const archiveDigest = createHash('sha256').update(bytes).digest('hex');
    return registerExtractedEntries(entries, sources, archiveDigest, 'RAR');
  } finally {
    if (extractor?._archive) extractor.closeArc();
  }
}

module.exports = { registerRarArchiveSources };
