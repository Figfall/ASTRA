'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Only a native save dialog may select a location. A title from a book is never a path.
async function exportText({ name, text, directory, choose }) {
  if (typeof name !== 'string' || !/\.(?:md|txt)$/iu.test(name) ||
      typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 64 * 1024 * 1024) {
    throw new Error('请导出有效文本，单个文件最多 64 MB。');
  }
  const ext = path.extname(name).slice(1).toLowerCase();
  let title = name.slice(0, -(ext.length + 1)).replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_')
    .slice(0, 100).trim().replace(/[. ]+$/gu, '') || 'ASTRA';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(title)) title = 'ASTRA-' + title;
  const choice = await choose({ title: '导出到本机', defaultPath: path.join(directory, title + '.' + ext),
    filters: [{ name: ext === 'md' ? 'Markdown' : 'UTF-8 文本', extensions: [ext] }] });
  if (choice.canceled) return false;
  const file = choice.filePath;
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.' + ext) throw new Error('请保留文件扩展名 .' + ext);
  const temporary = path.join(path.dirname(file), '.astra-' + randomUUID() + '.tmp');
  const handle = await fs.open(temporary, 'wx');
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
  return true;
}
module.exports = { exportText };
