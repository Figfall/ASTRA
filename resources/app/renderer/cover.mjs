import { rasterImageInfo } from './raster-image-info.mjs';

const K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);
const rotate = (value, bits) => (value >>> bits) | (value << (32 - bits));
const initial = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];

function sha256(bytes) {
  const length = bytes.length;
  const paddedLength = ((length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, length * 8, false);
  const state = [...initial];
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index++) {
      const a = words[index - 15], b = words[index - 2];
      words[index] = (words[index - 16] + (rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3)) +
        words[index - 7] + (rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10))) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let index = 0; index < 64; index++) {
      const s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choose = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choose + K[index] + words[index]) >>> 0;
      const s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0; state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0; state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0; state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0; state[7] = (state[7] + h) >>> 0;
  }
  return state;
}

export { sha256 };

const paletteCache = new Map();
const paletteIndexCache = new Map();

function cached(cache, key, create, limit = 512) {
  if (cache.has(key)) {
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
  }
  const value = create();
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  return value;
}

export function coverPalette(title) {
  return cached(paletteCache, String(title || '星读'), () => {
    const seed = sha256(new TextEncoder().encode(String(title || '星读')))[0] >>> 16;
    return [
      ['#0b0d12', '#002fa7', '#ffffff', '#111318'],
      ['#002fa7', '#ffffff', '#0b0d12', '#ffffff'],
      ['#0b0d12', '#ffffff', '#002fa7', '#ffffff'],
    ][seed % 3];
  }, 8192);
}

export function coverPaletteIndex(title) {
  return cached(paletteIndexCache, String(title || '星读'), () => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return Promise.resolve(0);
    return subtle.digest('SHA-256', new TextEncoder().encode(String(title || '星读')))
      .then(hash => new DataView(hash).getUint16(0) % 3, () => 0);
  });
}

const maxCoverWidth = 512;
const maxCoverHeight = 760;
const maxCoverInput = 16 * 1024 * 1024;
const maxCoverPixels = 40_000_000;
const maxOriginalThumbnail = 256 * 1024;
const rasterCoverPrefix = /^data:(image\/(?:jpeg|png|webp|gif));base64,/iu;
const savedCoverPrefix = /^data:image\/(?:jpeg|png|webp);base64,/u;

function decodeCoverBytes(encoded) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(encoded);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function readDocumentCover(doc) {
  if (!doc || doc.protectedByPassword || typeof globalThis.Image !== 'function') return '';
  try {
    const source = typeof doc.cover === 'function' ? await doc.cover() : doc.cover;
    if (typeof source !== 'string' || source.length > maxCoverInput) return '';
    const prefix = rasterCoverPrefix.exec(source);
    if (!prefix) return '';

    const encoded = source.slice(prefix[0].length);
    const raster = rasterImageInfo(decodeCoverBytes(encoded));
    if (!raster?.width || !raster.height || raster.mime !== prefix[1].toLowerCase()
      || raster.width * raster.height > maxCoverPixels) return '';

    const image = new Image();
    image.src = 'data:' + raster.mime + ';base64,' + encoded;
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height) return '';

    const scale = Math.min(1, maxCoverWidth / width, maxCoverHeight / height);
    if (scale === 1 && raster.mime !== 'image/gif' && source.length <= maxOriginalThumbnail) return image.src;

    const canvas = globalThis.document?.createElement('canvas');
    if (!canvas) return '';
    try {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const context = canvas.getContext('2d');
      if (!context) return '';
      context.imageSmoothingQuality = 'high';
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      // Browsers without WebP encoding fall back to PNG, which also preserves transparency.
      const thumbnail = canvas.toDataURL('image/webp', 0.86);
      return savedCoverPrefix.test(thumbnail) ? thumbnail : '';
    } finally {
      canvas.width = canvas.height = 0;
    }
  } catch {
    return '';
  }
}
