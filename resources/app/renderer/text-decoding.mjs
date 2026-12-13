function decode(bytes, encoding) {
  return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF/u, '');
}

// Consult only the ASCII declaration in the opening markup, not examples
// in a chapter or a plain-text file. No DOM, resource loading or execution.
function declaredEncoding(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 4096))
    .replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, '')
    .split(/<\/head\s*>|<body\b/iu, 1)[0];
  const xml = /^\s*<\?xml\s[^?>]*\sencoding\s*=\s*["']([\w.:-]+)["']/iu.exec(head);
  if (xml) return xml[1];
  for (const [tag] of head.matchAll(/<meta\s[^>]*>/giu)) {
    const attributes = new Map();
    for (const [, key, quoted, single, bare] of tag.matchAll(/\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/gu)) {
      attributes.set(key.toLowerCase(), (quoted ?? single ?? bare).trim());
    }
    if (attributes.get('charset')) return attributes.get('charset');
    if (attributes.get('http-equiv')?.toLowerCase() === 'content-type') {
      const charset = /(?:^|;)\s*charset\s*=\s*["']?([\w.:-]+)/iu.exec(attributes.get('content'));
      if (charset) return charset[1];
    }
  }
}

export function decodeText(input, { markup = false } = {}) {
  const bytes = input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  if (bytes[0] === 255 && bytes[1] === 254) return decode(bytes, 'utf-16le');
  if (bytes[0] === 254 && bytes[1] === 255) return decode(bytes, 'utf-16be');

  if (bytes.length >= 8 && bytes.length % 2 === 0) {
    let evenNulls = 0;
    let oddNulls = 0;
    const length = Math.min(2048, bytes.length);
    for (let index = 0; index < length; index++) {
      if (bytes[index]) continue;
      if (index % 2) oddNulls++;
      else evenNulls++;
    }
    const lowNulls = evenNulls <= length * .05;
    const highNulls = oddNulls <= length * .05;
    if (oddNulls >= length * .3 && lowNulls) return decode(bytes, 'utf-16le');
    if (evenNulls >= length * .3 && highNulls) return decode(bytes, 'utf-16be');
  }
  try {
    return decode(bytes, 'utf-8');
  } catch {
    // Keep valid UTF-8 and BOM/UTF-16 precedence, including re-saved pages
    // whose original charset declaration is now stale.
    const label = markup && declaredEncoding(bytes);
    if (label && !/^utf-?16/iu.test(label)) {
      try { return decode(bytes, label); }
      catch { /* Unsupported or stale declaration. Use the existing fallback. */ }
    }
    return decode(bytes, 'gb18030');
  }
}
