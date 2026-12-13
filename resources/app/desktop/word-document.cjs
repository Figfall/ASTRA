const WordExtractor = require('word-extractor');

const maxDocumentBytes = 512 * 1024 * 1024;

function clean(value) {
  return String(value || '').replace(/\r\n?/gu, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '')
    .replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

async function extractWordDocument(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input instanceof ArrayBuffer ? new Uint8Array(input) : input);
  if (!bytes.length || bytes.length > maxDocumentBytes) throw new Error('DOC 文件为空或超出读取上限。');
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    throw new Error('这不是有效的传统 DOC（OLE）文档。');
  }
  let document;
  try {
    document = await new WordExtractor().extract(bytes);
  } catch (error) {
    throw new Error(`DOC 无法解析：${error.message || error}`);
  }
  let body = clean(document.getBody());
  if (!body) body = clean(document.getTextboxes({ includeHeadersAndFooters: false }));
  const result = {
    title: clean(body.split('\n').find(line => line.trim())).slice(0, 160),
    body,
    footnotes: clean(document.getFootnotes()),
    endnotes: clean(document.getEndnotes()),
    annotations: clean(document.getAnnotations()),
    headers: clean(document.getHeaders({ includeFooters: false })),
    footers: clean(document.getFooters()),
  };
  if (!result.body && !result.footnotes && !result.endnotes && !result.annotations && !result.headers && !result.footers) {
    throw new Error('DOC 没有可读取的正文内容。');
  }
  return result;
}

module.exports = { extractWordDocument };
