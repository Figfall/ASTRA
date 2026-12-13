const maxRecordBytes = 8 * 1024 * 1024;
const maxPhraseDepth = 20;

function ascii(bytes, offset, length) {
  let value = '';
  for (let index = offset; index < offset + length && index < bytes.length; index++) value += String.fromCharCode(bytes[index]);
  return value;
}

function u16(bytes, offset) {
  if (offset < 0 || offset + 2 > bytes.length) throw new Error('HUFF/CDIC 字典记录不完整。');
  return bytes[offset] * 0x100 + bytes[offset + 1];
}

function u32(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) throw new Error('HUFF/CDIC 字典记录不完整。');
  return (bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3]) >>> 0;
}

function readWord(bytes, offset) {
  // Bitwise conversion pads a partial word with zeros.
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function combine(chunks, length) {
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

export function createHuffCdicDecoder(huff, cdicRecords) {
  if (!huff || ascii(huff, 0, 4) !== 'HUFF' || u32(huff, 4) !== 0x18) throw new Error('MOBI 的 HUFF 码表无效。');
  const cacheOffset = u32(huff, 8);
  const baseOffset = u32(huff, 12);
  if (cacheOffset + 256 * 4 > huff.length || baseOffset + 64 * 4 > huff.length) throw new Error('MOBI 的 HUFF 码表不完整。');

  const cache = [];
  for (let index = 0; index < 256; index++) {
    const value = u32(huff, cacheOffset + index * 4);
    const length = value & 0x1f;
    if (!length) throw new Error('MOBI 的 HUFF 缓存码长无效。');
    cache.push({ length, terminal: Boolean(value & 0x80), max: value >>> 8 });
  }
  const mincode = [0];
  const maxcode = [0];
  for (let length = 1; length <= 32; length++) {
    mincode.push(u32(huff, baseOffset + (length - 1) * 8));
    maxcode.push(u32(huff, baseOffset + (length - 1) * 8 + 4));
  }

  const dictionary = [];
  let declaredPhrases = 0;
  for (const cdic of cdicRecords) {
    if (!cdic || ascii(cdic, 0, 4) !== 'CDIC' || u32(cdic, 4) !== 0x10) throw new Error('MOBI 的 CDIC 字典无效。');
    const phrases = u32(cdic, 8);
    const bits = u32(cdic, 12);
    if (!declaredPhrases) declaredPhrases = phrases;
    if (phrases !== declaredPhrases || bits > 24) throw new Error('MOBI 的 CDIC 字典参数无效。');
    const count = Math.min(2 ** bits, declaredPhrases - dictionary.length);
    if (count < 0 || 16 + count * 2 > cdic.length) throw new Error('MOBI 的 CDIC 偏移表不完整。');
    for (let index = 0; index < count; index++) {
      const relative = u16(cdic, 16 + index * 2);
      const lengthWord = u16(cdic, 16 + relative);
      const length = lengthWord & 0x7fff;
      const start = 18 + relative;
      if (start + length > cdic.length) throw new Error('MOBI 的 CDIC 短语超出字典边界。');
      dictionary.push({ data: cdic.subarray(start, start + length), literal: Boolean(lengthWord & 0x8000), expanding: false });
    }
  }
  if (!dictionary.length || dictionary.length > declaredPhrases) throw new Error('MOBI 的 CDIC 字典没有可用短语。');

  function decode(input, depth = 0) {
    if (depth > maxPhraseDepth) throw new Error('MOBI 的 HUFF/CDIC 短语嵌套过深。');
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const chunks = [];
    let outputLength = 0;
    let bitsLeft = bytes.length * 8;
    let high = readWord(bytes, 0);
    let low = readWord(bytes, 4);
    let position = 8;
    let available = 32;
    while (true) {
      if (available <= 0) {
        high = low;
        low = readWord(bytes, position);
        position += 4;
        available += 32;
      }
      const code = available === 32 ? high : ((high << (32 - available)) | (low >>> available)) >>> 0;
      const cached = cache[code >>> 24];
      let length = cached.length;
      let max = cached.max;
      if (!cached.terminal) {
        while (length <= 32 && (code >>> (32 - length)) < mincode[length]) length++;
        if (length > 32) throw new Error('MOBI 的 HUFF 码值超出码表范围。');
        max = maxcode[length];
      }
      available -= length;
      bitsLeft -= length;
      if (bitsLeft < 0) break;
      // The table stores the maximum prefix for the chosen code length.
      const phraseIndex = max - (code >>> (32 - length));
      if (phraseIndex < 0 || phraseIndex >= dictionary.length) {
        throw new Error('MOBI 的 HUFF/CDIC 短语索引越界。');
      }
      const phrase = dictionary[phraseIndex];
      if (!phrase.literal) {
        if (phrase.expanding) throw new Error('MOBI 的 HUFF/CDIC 字典存在循环引用。');
        phrase.expanding = true;
        try {
          phrase.data = decode(phrase.data, depth + 1);
          phrase.literal = true;
        } finally {
          phrase.expanding = false;
        }
      }
      chunks.push(phrase.data);
      outputLength += phrase.data.length;
      if (outputLength > maxRecordBytes) throw new Error('MOBI 的 HUFF/CDIC 单条记录解压后超出读取上限。');
    }
    return combine(chunks, outputLength);
  }

  return decode;
}
