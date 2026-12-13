import { createPagedDocument } from './paged-document.mjs';
import { firstElement, localName, markupContent, parseMarkup } from './markup-document.mjs';
import { createHuffCdicDecoder } from './huff-cdic.mjs';

const maxTextBytes = 512 * 1024 * 1024;
const maxCoverBytes = 12 * 1024 * 1024;

function bytesOf(input) {
  return input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
}

function ascii(bytes, offset, length) {
  let value = '';
  for (let index = offset; index < offset + length && index < bytes.length; index++) value += String.fromCharCode(bytes[index]);
  return value;
}

function u16(bytes, offset) {
  if (offset < 0 || offset + 2 > bytes.length) throw new Error('MOBI 文件头不完整。');
  return bytes[offset] * 0x100 + bytes[offset + 1];
}

function u32(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) throw new Error('MOBI 文件头不完整。');
  return (bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3]) >>> 0;
}

function recordsOf(bytes) {
  if (bytes.length < 78 || ascii(bytes, 60, 8) !== 'BOOKMOBI') throw new Error('这不是有效的 MOBI／AZW3 电子书。');
  const count = u16(bytes, 76);
  if (!count || 78 + count * 8 > bytes.length) throw new Error('MOBI 文件目录不完整。');
  const offsets = [];
  for (let index = 0; index < count; index++) offsets.push(u32(bytes, 78 + index * 8));
  const records = [];
  for (let index = 0; index < count; index++) {
    const start = offsets[index];
    const end = index + 1 < count ? offsets[index + 1] : bytes.length;
    if (start < 78 + count * 8 || end < start || end > bytes.length) throw new Error('MOBI 文件记录位置无效。');
    records.push(bytes.subarray(start, end));
  }
  return records;
}

function decode(bytes, encoding = 65001) {
  return new TextDecoder(encoding === 65001 ? 'utf-8' : 'windows-1252').decode(bytes);
}

function exthRecords(record, headerLength) {
  const result = new Map();
  const offset = 16 + headerLength;
  if ((u32(record, 128) & 0x40) === 0 || offset + 12 > record.length || ascii(record, offset, 4) !== 'EXTH') return result;
  const count = u32(record, offset + 8);
  let cursor = offset + 12;
  for (let index = 0; index < count; index++) {
    if (cursor + 8 > record.length) break;
    const type = u32(record, cursor);
    const length = u32(record, cursor + 4);
    if (length < 8 || cursor + length > record.length) break;
    if (!result.has(type)) result.set(type, record.subarray(cursor + 8, cursor + length));
    cursor += length;
  }
  return result;
}

function readHeader(records, index) {
  const record = records[index];
  if (!record || record.length < 244 || ascii(record, 16, 4) !== 'MOBI') throw new Error('MOBI 文件缺少有效的书籍头。');
  const headerLength = u32(record, 20);
  if (headerLength < 228 || 16 + headerLength > record.length) throw new Error('MOBI 文件头长度无效。');
  const exth = exthRecords(record, headerLength);
  return {
    index, record, exth,
    compression: u16(record, 0), textLength: u32(record, 4), textRecordCount: u16(record, 8),
    encryption: u16(record, 12), encoding: u32(record, 28), version: u32(record, 36),
    fullNameOffset: u32(record, 84), fullNameLength: u32(record, 88), firstImageIndex: u32(record, 108),
    huffIndex: index + u32(record, 112), huffCount: u32(record, 116),
    extraFlags: u32(record, 240) & 0xffff,
  };
}

function selectHeader(records) {
  const first = readHeader(records, 0);
  const boundary = first.exth.get(121);
  if (boundary?.length === 4) {
    const index = u32(boundary, 0);
    if (index > 0 && index + 1 < records.length && ascii(records[index], 0, 8) === 'BOUNDARY') {
      return readHeader(records, index + 1);
    }
  }
  return first;
}

function trailingSize(bytes, end) {
  let value = 0;
  for (let count = 0; count < 4; count++) {
    if (end <= 0) throw new Error('MOBI 文本记录的尾部数据无效。');
    const byte = bytes[--end];
    value = ((value << 7) | (byte & 0x7f)) >>> 0;
    if (byte & 0x80) return value;
  }
  throw new Error('MOBI 文本记录的尾部数据过长。');
}

function contentRecord(record, flags) {
  let end = record.length;
  for (let bit = 15; bit >= 1; bit--) {
    if ((flags & (1 << bit)) === 0) continue;
    const size = trailingSize(record, end);
    if (!size || size > end) throw new Error('MOBI 文本记录的尾部数据无效。');
    end -= size;
  }
  if (flags & 1) {
    if (!end) throw new Error('MOBI 文本记录缺少正文。');
    const size = (record[end - 1] & 3) + 1;
    if (size > end) throw new Error('MOBI 多字节边界数据无效。');
    end -= size;
  }
  return record.subarray(0, end);
}

export function decompressPalmDoc(input) {
  const bytes = bytesOf(input);
  // A two-byte reference emits at most ten bytes. Leave room for the final token before checking the limit.
  const capacity = Math.min(bytes.length * 5, maxTextBytes + 10);
  let output = new Uint8Array(Math.min(capacity, 16 * 1024));
  let offset = 0;
  let written = 0;
  while (offset < bytes.length) {
    if (output.length - written < 10 && output.length < capacity) {
      const expanded = new Uint8Array(Math.min(capacity, Math.max(written + 10, output.length * 2)));
      expanded.set(output);
      output = expanded;
    }
    const byte = bytes[offset++];
    if (byte <= 8) {
      if (byte === 0) output[written++] = 0;
      else {
        if (offset + byte > bytes.length) throw new Error('MOBI 的 PalmDOC 压缩数据不完整。');
        for (let index = 0; index < byte; index++) output[written++] = bytes[offset++];
      }
    } else if (byte <= 0x7f) output[written++] = byte;
    else if (byte <= 0xbf) {
      if (offset >= bytes.length) throw new Error('MOBI 的 PalmDOC 压缩数据不完整。');
      const next = bytes[offset++];
      const distance = ((byte & 0x3f) << 5) | (next >> 3);
      const length = (next & 7) + 3;
      if (!distance || distance > written) throw new Error('MOBI 的 PalmDOC 回引位置无效。');
      const start = written - distance;
      for (let index = 0; index < length; index++) output[written++] = output[start + index];
    } else {
      output[written++] = 0x20;
      output[written++] = byte ^ 0x80;
    }
    if (written > maxTextBytes) throw new Error('MOBI 解压后的正文超出读取上限。');
  }
  return written === output.length ? output : output.slice(0, written);
}

function textLimit(records, header, total) {
  let limit = Math.min(total, header.textLength || total);
  if (header.version < 8) return limit;
  const fdst = records[u32(header.record, 192)];
  if (!fdst || fdst.length < 20 || ascii(fdst, 0, 4) !== 'FDST' || !u32(fdst, 8)) return limit;
  const start = u32(fdst, 12);
  const end = u32(fdst, 16);
  return start === 0 && end > start && end <= limit ? end : limit;
}

function joinText(records, header) {
  if (header.encryption !== 0) throw new Error('受 DRM 保护的 MOBI／AZW3 暂不支持。');
  if (![1, 2, 17480].includes(header.compression)) throw new Error('MOBI 使用了暂不支持的文本压缩方式。');
  if (!header.textRecordCount || header.index + header.textRecordCount >= records.length) throw new Error('MOBI 没有可读取的文本记录。');
  const huffDecoder = header.compression === 17480 ? (() => {
    if (header.huffCount < 2) throw new Error('MOBI 缺少 HUFF/CDIC 字典记录。');
    return createHuffCdicDecoder(records[header.huffIndex],
      Array.from({ length: header.huffCount - 1 }, (_, index) => records[header.huffIndex + 1 + index]));
  })() : null;
  const chunks = [];
  let total = 0;
  for (let index = 0; index < header.textRecordCount; index++) {
    const record = records[header.index + 1 + index];
    if (!record) throw new Error('MOBI 文本记录不完整。');
    const content = contentRecord(record, header.extraFlags);
    let decoded;
    try {
      decoded = header.compression === 2 ? decompressPalmDoc(content)
        : header.compression === 17480 ? huffDecoder(content) : content;
    } catch (error) {
      throw new Error(`${error.message}（文本记录 ${index + 1}/${header.textRecordCount}，记录字节 ${content.length}）`);
    }
    chunks.push(decoded);
    total += decoded.length;
    if (total > maxTextBytes) throw new Error('MOBI 解压后的正文超出读取上限。');
  }
  const combined = new Uint8Array(textLimit(records, header, total));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.length, combined.length - offset));
    combined.set(part, offset);
    offset += part.length;
    if (offset >= combined.length) break;
  }
  return decode(combined, header.encoding).replace(/^\uFEFF|[\u0000]+$/gu, '');
}

function compactTitle(value) {
  const title = String(value || '').replace(/\s+/gu, ' ').trim();
  if (title.length <= 48) return title;
  const prefix = title.split(/[（(]/u, 1)[0].trim();
  return prefix.length >= 2 && prefix.length <= 80 ? prefix : title;
}

function titleOf(bytes, header) {
  const updated = header.exth.get(503);
  const fullName = header.fullNameOffset + header.fullNameLength <= header.record.length
    ? decode(header.record.subarray(header.fullNameOffset, header.fullNameOffset + header.fullNameLength), header.encoding).trim() : '';
  const title = (updated ? decode(updated, header.encoding).trim() : '') || fullName;
  const databaseEnd = bytes.subarray(0, 32).indexOf(0);
  const databaseName = decode(bytes.subarray(0, databaseEnd < 0 ? 32 : databaseEnd), header.encoding).trim();
  const fallback = title.length > 160 && /^[\p{L}\p{N}_ .-]+$/u.test(databaseName) && !/_/.test(databaseName) ? databaseName : '';
  return compactTitle(fallback || title);
}

function rasterType(bytes) {
  if (!bytes?.length) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'png';
  if (ascii(bytes, 0, 6) === 'GIF89a' || ascii(bytes, 0, 6) === 'GIF87a') return 'gif';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  return '';
}

function imageCover(bytes, type = rasterType(bytes)) {
  if (!type || bytes.length > maxCoverBytes) return undefined;
  return async () => {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    return `data:image/${type};base64,${btoa(binary)}`;
  };
}

function coverOf(records, header) {
  const value = header.exth.get(201);
  if (!value || value.length !== 4 || !header.firstImageIndex || header.firstImageIndex === 0xffffffff) return undefined;
  return imageCover(records[header.firstImageIndex + u32(value, 0)]);
}

function readPublication(input) {
  const bytes = bytesOf(input);
  const records = recordsOf(bytes);
  const header = selectHeader(records);
  return { bytes, records, header, source: joinText(records, header) };
}

function parseMobiMarkup(source) {
  return parseMarkup(source.replace(/<mbp:pagebreak\b[^>]*>/giu, '<hr/>'), true);
}

export function readMobiSource(input) {
  const { bytes, records, header, source } = readPublication(input);
  return { source, title: titleOf(bytes, header), cover: coverOf(records, header), version: header.version };
}

function mobiTextDocument({ bytes, records, header, source }, format, readMarkup) {
  if (!source.trim()) throw new Error('MOBI／AZW3 文件没有可读取的正文内容。');
  const content = markupContent(readMarkup());
  return createPagedDocument({ format, title: titleOf(bytes, header) || content.title,
    sections: [content], cover: coverOf(records, header) });
}

export function openMobiDocument(input, format = 'mobi') {
  const publication = readPublication(input);
  return mobiTextDocument(publication, format, () => parseMobiMarkup(publication.source));
}

export function openMobiPublication(input, format) {
  const publication = readPublication(input);
  let markup;
  const readMarkup = () => markup ??= parseMobiMarkup(publication.source);
  let book;
  try { book = mobiTextDocument(publication, format, readMarkup); }
  catch (error) {
    if (!/没有可读取的正文内容/u.test(error?.message || '')) throw error;
    return { images: mobiImageDocument(publication, format, readMarkup(), false) };
  }
  if (book.pageCount <= 16 && publication.bytes.byteLength >= 512 * 1024) {
    try {
      const images = mobiImageDocument(publication, format, readMarkup(), true);
      if (images) return { book, images };
    } catch { /* Keep the readable text edition when its image edition is invalid. */ }
  }
  return { book };
}

function imageRecordNumber(element) {
  const index = element.getAttribute('recindex')?.trim();
  if (/^\d{1,10}$/u.test(index || '')) return Number(index);
  const reference = element.getAttribute('src') || element.getAttribute('xlink:href') || element.getAttribute('href') || '';
  const match = /^kindle:embed:([0-9a-v]{1,8})(?:[?#]|$)/iu.exec(reference.trim());
  return match ? Number.parseInt(match[1], 32) : 0;
}

const hiddenMobiElements = new Set(['head', 'script', 'style', 'template', 'iframe', 'object', 'embed', 'noscript', 'button', 'select']);
const mobiParagraph = /^(?:address|article|aside|blockquote|div|figcaption|figure|footer|header|h[1-6]|li|main|nav|p|pre|section|tr|ul|ol)$/u;

function isImageDominant(pages, texts, bookBytes) {
  const assets = new Set(pages.map(page => page.bytes));
  if (assets.size < 24 || assets.size < pages.length * .6) return false;
  let substantial = 0;
  let imageBytes = 0;
  for (const bytes of assets) {
    if (bytes.length >= 3072) substantial++;
    imageBytes += bytes.length;
  }
  if (substantial < assets.size * .7 || imageBytes < bookBytes * .6) return false;
  const characters = texts.reduce((total, text) => total + (text.match(/[\p{L}\p{N}]/gu)?.length || 0), 0);
  if (characters <= Math.min(5000, assets.size * 18)) return true;
  return assets.size >= 100 && imageBytes >= bookBytes * .95 &&
    characters <= Math.min(12000, assets.size * 50);
}

export function openMobiImageDocument(input, format = 'mobi', { onlyIfDominant = false } = {}) {
  const publication = readPublication(input);
  return mobiImageDocument(publication, format, parseMobiMarkup(publication.source), onlyIfDominant);
}

function mobiImageDocument({ bytes, records, header }, format, document, onlyIfDominant) {
  const body = firstElement(document, 'body') || document.documentElement;
  const firstResource = header.firstImageIndex > 0 && header.firstImageIndex < records.length
    ? header.firstImageIndex : header.index ? readHeader(records, 0).firstImageIndex : 0;
  const pages = [];
  const texts = [];
  let pendingText = '';
  function takeText() {
    const text = pendingText.replace(/[^\S\n]+/gu, ' ').replace(/ *\n */gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
    pendingText = '';
    return text;
  }
  // Resource records can be unordered. Both MOBI and KF8 refer to them using
  // one-based indexes; reading the HTML references preserves the book order.
  function visit(node) {
    if (pages.length > 5000) return;
    if (node.nodeType === 3) {
      pendingText += (node.nodeValue || '').replace(/\s+/gu, ' ');
      return;
    }
    const tag = localName(node);
    if (hiddenMobiElements.has(tag)) return;
    // KF8 panel zoom targets repeat the source page inside an interaction overlay.
    if (header.version >= 8 && /^reg-\d+-magTarget(?:Parent)?$/iu.test(node.getAttribute?.('id') || '')) return;
    const paragraph = mobiParagraph.test(tag);
    if (paragraph || tag === 'br' || tag === 'hr') pendingText += '\n';
    if (node.nodeType === 1 && (tag === 'img' || tag === 'image')) {
      const reference = imageRecordNumber(node);
      const asset = reference > 0 && firstResource > 0 ? records[firstResource + reference - 1] : undefined;
      const type = rasterType(asset);
      if (type) {
        const extension = type === 'jpeg' ? 'jpg' : type;
        pages.push({ name: `page-${pages.length + 1}.${extension}`, bytes: asset });
        texts.push(takeText());
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
    if (paragraph) pendingText += '\n';
  }
  if (body) visit(body);
  if (pages.length > 5000) {
    if (onlyIfDominant) return null;
    throw new Error('MOBI／AZW3 图片页数超出读取上限。');
  }
  if (!pages.length) {
    if (onlyIfDominant) return null;
    throw new Error('MOBI／AZW3 文件没有可读取的正文或图片。');
  }
  const trailing = takeText();
  if (trailing) texts[texts.length - 1] = [texts.at(-1), trailing].filter(Boolean).join('\n\n');
  if (onlyIfDominant && !isImageDominant(pages, texts, bytes.length)) return null;

  const title = titleOf(bytes, header) || firstElement(document, 'title')?.textContent?.trim() || '';
  const cover = coverOf(records, header) || imageCover(pages[0].bytes);
  return { kind: 'mobi-images', format, title, pageCount: pages.length, pages, cover,
    ...(texts.some(Boolean) ? { texts } : {}) };
}
