function u16(bytes, offset) {
  if (offset < 0 || offset + 2 > bytes.length) throw new Error('CBZ 中的 JPEG 图片结构不完整。');
  return bytes[offset] * 0x100 + bytes[offset + 1];
}

export function jpegInfo(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error('CBZ 中的 JPEG 图片无效。');
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0 || marker === 1 || marker === 0xd8 || marker >= 0xd0 && marker <= 0xd7) continue;
    const length = u16(bytes, offset);
    if (length < 2 || offset + length > bytes.length) throw new Error('CBZ 中的 JPEG 图片段不完整。');
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8) throw new Error('CBZ 中的 JPEG 尺寸信息不完整。');
      const height = u16(bytes, offset + 3);
      const width = u16(bytes, offset + 5);
      const components = bytes[offset + 7];
      if (!width || !height || ![1, 3, 4].includes(components)) throw new Error('CBZ 中的 JPEG 尺寸或色彩通道无效。');
      return { width, height, components };
    }
    offset += length;
  }
  throw new Error('CBZ 中的 JPEG 缺少有效尺寸。');
}

function ascii(bytes, start, end) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function webpSize(bytes, view) {
  if (bytes.length < 30 || ascii(bytes, 8, 12) !== 'WEBP') return null;
  const kind = ascii(bytes, 12, 16);
  if (kind === 'VP8X') {
    const size = offset => view.getUint16(offset, true) + bytes[offset + 2] * 65536 + 1;
    return { width: size(24), height: size(27) };
  }
  if (kind === 'VP8L' && bytes[20] === 0x2f) {
    const packed = view.getUint32(21, true);
    return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
  }
  if (kind === 'VP8 ' && ascii(bytes, 23, 26) === '\x9d\x01\x2a') {
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  }
  return null;
}

export function rasterImageInfo(bytes) {
  if (bytes.length < 10) return null;
  const prefix = ascii(bytes, 0, 8);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (prefix.startsWith('\xff\xd8\xff')) {
    try {
      const { width, height } = jpegInfo(bytes);
      return { mime: 'image/jpeg', width, height };
    } catch { return null; }
  }
  if (prefix === '\x89PNG\r\n\x1a\n' && bytes.length >= 24 && ascii(bytes, 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (/^GIF8[79]a/u.test(prefix)) {
    return { mime: 'image/gif', width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  const webp = prefix.startsWith('RIFF') && webpSize(bytes, view);
  return webp ? { mime: 'image/webp', ...webp } : null;
}
