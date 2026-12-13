import { createPagedDocument } from './paged-document.mjs';

const destinations = new Set([
  'author', 'colortbl', 'comment', 'company', 'datafield', 'filetbl', 'fldinst', 'fonttbl', 'footer', 'footertitle',
  'generator', 'header', 'info', 'keywords', 'listoverridetable', 'listtable', 'manager', 'object', 'operator',
  'pict', 'revtbl', 'rsidtbl', 'stylesheet', 'subject', 'title', 'xmlnstbl',
]);

function bytesOf(input) {
  return input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
}

function encoding(codepage) {
  if (codepage === 65001) return 'utf-8';
  if (codepage === 936 || codepage === 54936) return 'gb18030';
  if (codepage === 950) return 'big5';
  if (codepage === 932) return 'shift_jis';
  if (codepage === 949) return 'euc-kr';
  if (codepage === 1250 || codepage === 1251 || codepage === 1253 || codepage === 1254) return `windows-${codepage}`;
  return 'windows-1252';
}

function decode(bytes, codepage, decoders) {
  const label = encoding(codepage);
  try {
    if (!decoders.has(label)) decoders.set(label, new TextDecoder(label));
    return decoders.get(label).decode(bytes);
  } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

function hexDigit(value) {
  if (value >= 0x30 && value <= 0x39) return value - 0x30;
  const lower = value | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
}

function letter(byte) {
  return byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122;
}

export function rtfText(input) {
  const bytes = bytesOf(input);
  let prefix = '';
  for (let index = 0; index < Math.min(16, bytes.length); index++) prefix += String.fromCharCode(bytes[index]);
  if (!/^\s*\{\\rtf/u.test(prefix)) throw new Error('这不是有效的 RTF 文档。');

  const output = [];
  const groups = [];
  const decoders = new Map();
  const pending = new Uint8Array(Math.min(65_536, bytes.length));
  let state = { skip: false, codepage: 1252, uc: 1 };
  let pendingLength = 0;
  let pendingCodepage = 1252;
  let fallback = 0;
  let offset = 0;
  function flush() {
    if (!pendingLength) return;
    output.push(decode(pending.subarray(0, pendingLength), pendingCodepage, decoders));
    pendingLength = 0;
  }
  function text(value) {
    flush();
    output.push(value);
  }
  function byte(value) {
    if (pendingCodepage !== state.codepage) {
      flush();
      pendingCodepage = state.codepage;
    }
    pending[pendingLength++] = value;
    if (pendingLength === pending.length) flush();
  }

  while (offset < bytes.length) {
    const current = bytes[offset];
    if (fallback > 0) {
      if (current === 92 && bytes[offset + 1] === 39 && offset + 3 < bytes.length) offset += 4;
      else if (current === 92 && offset + 1 < bytes.length) offset += 2;
      else offset++;
      fallback--;
      continue;
    }
    if (current === 123) {
      groups.push({ ...state });
      offset++;
      continue;
    }
    if (current === 125) {
      flush();
      if (groups.length) state = groups.pop();
      offset++;
      continue;
    }
    if (state.skip) {
      offset++;
      continue;
    }
    if (current === 10 || current === 13 || current === 0) {
      offset++;
      continue;
    }
    if (current !== 92) {
      byte(current);
      offset++;
      continue;
    }
    const next = bytes[offset + 1];
    if (next === 39 && offset + 3 < bytes.length) {
      const high = hexDigit(bytes[offset + 2]);
      const low = hexDigit(bytes[offset + 3]);
      if (high >= 0 && low >= 0) byte(high * 16 + low);
      offset += 4;
      continue;
    }
    if (next === 42) {
      state.skip = true;
      offset += 2;
      continue;
    }
    if (next === 92 || next === 123 || next === 125) {
      byte(next);
      offset += 2;
      continue;
    }
    if (next === 126) {
      text(' ');
      offset += 2;
      continue;
    }
    if (next === 45) {
      offset += 2;
      continue;
    }
    if (next === 95) {
      text('‑');
      offset += 2;
      continue;
    }
    if (!letter(next)) {
      offset += 2;
      continue;
    }

    let cursor = offset + 1;
    let word = '';
    while (cursor < bytes.length && letter(bytes[cursor])) word += String.fromCharCode(bytes[cursor++]);
    let parameter = '';
    if (bytes[cursor] === 45) parameter += String.fromCharCode(bytes[cursor++]);
    while (cursor < bytes.length && bytes[cursor] >= 48 && bytes[cursor] <= 57) parameter += String.fromCharCode(bytes[cursor++]);
    if (bytes[cursor] === 32) cursor++;
    else if (bytes[cursor] === 13 && bytes[cursor + 1] === 10) cursor += 2;
    offset = cursor;
    word = word.toLowerCase();
    const value = parameter ? Number(parameter) : 0;
    if (destinations.has(word)) {
      state.skip = true;
      continue;
    }
    if (word === 'ansicpg' && Number.isFinite(value)) {
      if (pendingCodepage !== value) flush();
      state.codepage = value;
      continue;
    }
    if (word === 'uc') {
      state.uc = Math.max(0, Math.min(16, value));
      continue;
    }
    if (word === 'u') {
      const codepoint = value < 0 ? value + 65536 : value;
      if (codepoint >= 0 && codepoint <= 0xffff) text(String.fromCharCode(codepoint));
      fallback = state.uc;
      continue;
    }
    if (word === 'par' || word === 'line' || word === 'row') text('\n');
    else if (word === 'sect' || word === 'page') text('\n\n');
    else if (word === 'tab' || word === 'cell') text('\t');
    else if (word === 'emdash') text('—');
    else if (word === 'endash') text('–');
    else if (word === 'lquote') text('‘');
    else if (word === 'rquote') text('’');
    else if (word === 'ldblquote') text('“');
    else if (word === 'rdblquote') text('”');
    else if (word === 'bullet') text('•');
    else if (word === 'ellipsis') text('…');
  }
  flush();
  return output.join('').replace(/\r\n?/gu, '\n').replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n')
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/gu, '\n\n').replace(/\n{3,}/gu, '\n\n').trim();
}

export function openRtfDocument(input) {
  const text = rtfText(input);
  if (!text) throw new Error('RTF 没有可读取的正文内容。');
  return createPagedDocument({ format: 'rtf', sections: [{ text, headings: [], anchors: [] }] });
}
