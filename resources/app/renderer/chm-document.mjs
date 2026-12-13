import { ChmEnumerateFlags, ChmFile } from '../node_modules/chmlib-ts/dist/index.js';
import { chmReaderFromBuffer } from '../node_modules/chmlib-ts/dist/reader.js';
import { parseSystemInfo } from '../node_modules/chmlib-ts/dist/system.js';
import { parseToc } from '../node_modules/chmlib-ts/dist/toc.js';
import { parseBinaryToc } from './vendor/chm/binary-toc.js';
import { normalizeChmPath } from './vendor/chm/paths.js';
import { createPagedDocument } from './paged-document.mjs';
import { cleanText, markupContent, parseMarkup } from './markup-document.mjs';
import { decodeText } from './text-decoding.mjs';

const metadataPaths = new Set(['/#TOPICS', '/#TOCIDX', '/#STRINGS', '/#URLTBL', '/#URLSTR']);
const maxExpandedBytes = 512 * 1024 * 1024;
const maxCachedBlockBytes = 8 * 1024 * 1024;
const maxCachedBlocks = 256;

function bytesOf(input) {
  return input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
}

function tocOutline(nodes, byPath, depth = 1) {
  return nodes.map(node => {
    const key = normalizeChmPath(node.local || '').toLowerCase();
    const section = byPath.get(key);
    return {
      title: cleanText(node.name), section: section ?? 0, page: section === undefined ? null : undefined,
      level: Math.min(6, depth), children: tocOutline(node.children || [], byPath, depth + 1),
    };
  }).filter(entry => entry.title);
}

export async function openChmDocument(input) {
  const chm = await ChmFile.open(chmReaderFromBuffer(bytesOf(input)));
  const files = new Map();
  const htmlPaths = [];
  let expanded = 0;
  try {
    // Directory order revisits LZX blocks. Keep the cache bounded by block count and bytes.
    const blockLength = Number(chm.resetTable?.blockLen);
    if (Number.isSafeInteger(blockLength) && blockLength > 0) {
      const cacheSize = Math.min(maxCachedBlocks, Math.floor(maxCachedBlockBytes / blockLength));
      if (cacheSize > chm.cacheNumBlocks) chm.setCacheSize(cacheSize);
    }
    for await (const entry of chm.enumerate(ChmEnumerateFlags.All)) {
      const path = normalizeChmPath(entry.path);
      const lower = path.toLowerCase();
      const html = /\.(?:x?html?)$/iu.test(lower);
      const tocMetadata = lower.endsWith('.hhc') || lower.endsWith('.hhk') || metadataPaths.has(path);
      if (entry.length === 0n || (!html && !tocMetadata)) continue;
      expanded += Number(entry.length);
      if (expanded > maxExpandedBytes) throw new Error('CHM 解压后的文本内容超出读取上限。');
      const data = await chm.retrieve(entry);
      files.set(path, data);
      if (html) htmlPaths.push(path);
    }
    const raw = await chm.getSystemRaw();
    const system = raw ? parseSystemInfo(raw) : {};
    const sections = [];
    const unreadable = [];
    const pageOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    for (const path of htmlPaths.sort(pageOrder.compare)) {
      try {
        const content = markupContent(parseMarkup(decodeText(files.get(path), { markup: true }), true));
        if (content.text) sections.push({ ...content, path });
        else unreadable.push(path);
      } catch {
        unreadable.push(path);
      }
    }
    if (!sections.length) throw new Error('CHM 没有可读取的 HTML 正文。');

    const binary = parseBinaryToc(files);
    let toc = binary;
    if (!toc.length) {
      const tocPath = system.tocFile ? normalizeChmPath(system.tocFile) : [...files.keys()].find(path => path.toLowerCase().endsWith('.hhc'));
      if (tocPath && files.has(tocPath)) {
        try { toc = parseToc(decodeText(files.get(tocPath), { markup: true })).entries || []; }
        catch { toc = []; }
      }
    }
    const order = [];
    function flatten(nodes) {
      for (const node of nodes) {
        if (node.local) order.push(normalizeChmPath(node.local).toLowerCase());
        flatten(node.children || []);
      }
    }
    flatten(toc);
    const defaultTopic = system.defaultTopic ? normalizeChmPath(system.defaultTopic).toLowerCase() : '';
    const rank = new Map(order.map((path, index) => [path, index]));
    const topicOrder = new Intl.Collator(undefined, { numeric: true });
    sections.sort((left, right) => {
      const a = left.path.toLowerCase();
      const b = right.path.toLowerCase();
      if (a === defaultTopic || b === defaultTopic) return a === defaultTopic ? -1 : 1;
      return (rank.get(a) ?? 100000) - (rank.get(b) ?? 100000) || topicOrder.compare(a, b);
    });
    const byPath = new Map(sections.map((section, index) => [section.path.toLowerCase(), index]));
    const outline = tocOutline(toc, byPath);
    const title = system.title || sections[0]?.title || '';
    return createPagedDocument({ format: 'chm', title, sections, outline });
  } finally {
    chm.close();
  }
}
