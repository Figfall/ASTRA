import { openArchive, storedArchiveInput } from './archive-documents.mjs';
import { jpegInfo } from './raster-image-info.mjs';

const imageExtensions = /\.(?:jpe?g|png|webp|gif)$/iu;
const jpegExtension = /\.jpe?g$/iu;
const maxPages = 2000;
const maxPixels = 100_000_000;
// Blob encoding pays off on larger canvases.
const minAsyncCanvasPixels = 2_000_000;

const pdfEncoder = new TextEncoder();
const pdfHeader = Uint8Array.of(...pdfEncoder.encode('%PDF-1.4\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 10);

function base64Bytes(value) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function encodeCanvasJpeg(canvas) {
  if (canvas.width * canvas.height >= minAsyncCanvasPixels && typeof canvas.toBlob === 'function') {
    try {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (blob?.type === 'image/jpeg' && blob.size) return new Uint8Array(await blob.arrayBuffer());
    } catch {}
  }
  return base64Bytes(canvas.toDataURL('image/jpeg', 0.92).split(',')[1]);
}

export async function rasterize(source, mime, { opaquePixels = false } = {}) {
  if (typeof createImageBitmap !== 'function' || !globalThis.document?.createElement) {
    throw new Error(`当前运行环境无法转换 CBZ 中的 ${mime} 图片。`);
  }
  const isImageData = typeof ImageData === 'function' && source instanceof ImageData;
  const direct = opaquePixels && isImageData;
  const bitmap = direct ? undefined : await createImageBitmap(isImageData ? source : new Blob([source], { type: mime }));
  let canvas;
  try {
    const { width, height } = bitmap ?? source;
    if (!width || !height || width * height > maxPixels) throw new Error('CBZ 图片像素尺寸超出读取上限。');
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (direct) context.putImageData(source, 0, 0);
    else {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0);
    }
    return { bytes: await encodeCanvasJpeg(canvas), width, height, components: 3 };
  } finally {
    bitmap?.close?.();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function concat(parts) {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function streamParts(dictionary, bytes) {
  return [pdfEncoder.encode(`<< ${dictionary} /Length ${bytes.length} >>\nstream\n`), bytes, pdfEncoder.encode('\nendstream')];
}

function pdfFingerprint(pages) {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (const { bytes } of pages) {
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index];
      first = Math.imul(first ^ byte, 16777619);
      second = Math.imul(second ^ ((byte + index) & 0xff), 2246822519);
    }
  }
  const values = [first, second, first ^ second, first + second];
  return values.map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

export function pdfFromPages(pages) {
  const objects = [null, [], []];
  const kids = [];
  for (const page of pages) {
    const imageId = objects.length;
    objects.push(streamParts(`/Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /${page.components === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode`, page.bytes));
    const content = pdfEncoder.encode(`q\n${page.width} 0 0 ${page.height} 0 0 cm\n/Im0 Do\nQ`);
    const contentId = objects.length;
    objects.push(streamParts('', content));
    const pageId = objects.length;
    objects.push([pdfEncoder.encode(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`)]);
    kids.push(`${pageId} 0 R`);
  }
  objects[1] = [pdfEncoder.encode('<< /Type /Catalog /Pages 2 0 R >>')];
  objects[2] = [pdfEncoder.encode(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`)];

  const parts = [pdfHeader];
  const end = pdfEncoder.encode('\nendobj\n');
  let length = parts[0].length;
  const offsets = [];
  for (let index = 1; index < objects.length; index++) {
    offsets[index] = length;
    const start = pdfEncoder.encode(`${index} 0 obj\n`);
    parts.push(start, ...objects[index], end);
    length += start.length + end.length;
    for (const part of objects[index]) length += part.length;
  }
  const xref = length;
  let table = `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let index = 1; index < objects.length; index++) table += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
  const fingerprint = pdfFingerprint(pages);
  table += `trailer\n<< /Size ${objects.length} /Root 1 0 R /ID [<${fingerprint}> <${fingerprint}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  parts.push(pdfEncoder.encode(table));
  return concat(parts);
}

function validatePage(name, page) {
  if (!page.width || !page.height || page.width * page.height > maxPixels) {
    throw new Error(`漫画图片 ${name} 的像素尺寸超出读取上限。`);
  }
}

function jpegPages(entries) {
  if (entries.length > maxPages) throw new Error('漫画图片页数超出读取上限。');
  const pages = [];
  for (const { name, bytes } of entries) {
    if (!jpegExtension.test(name)) return null;
    const info = jpegInfo(bytes);
    if (info.components === 4) return null;
    validatePage(name, info);
    pages.push({ bytes, ...info });
  }
  return pages;
}

export async function imagesToPdf(entries, options = {}) {
  if (entries.length > (options.maxPages || maxPages)) throw new Error('漫画图片页数超出读取上限。');
  const pages = [];
  for (const { name, bytes } of entries) {
    let page;
    if (jpegExtension.test(name)) {
      const info = jpegInfo(bytes);
      page = info.components === 4 ? await rasterize(bytes, 'image/jpeg') : { bytes, ...info };
    } else {
      const mime = /\.png$/iu.test(name) ? 'image/png' : /\.webp$/iu.test(name) ? 'image/webp' : 'image/gif';
      page = await rasterize(bytes, mime);
    }
    validatePage(name, page);
    pages.push(page);
  }
  return pdfFromPages(pages);
}

export async function cbzToPdf(input) {
  const { bytes, viewBuffer } = storedArchiveInput(input);
  const archive = openArchive(bytes, 'CBZ', { storedAsViews: Boolean(viewBuffer) });
  const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const names = [...archive.keys()].filter(name => {
    const basename = name.split('/').pop();
    return imageExtensions.test(basename) && !name.startsWith('__MACOSX/') && !basename.startsWith('._');
  }).sort(order.compare);
  if (!names.length) throw new Error('CBZ 没有可读取的图片页面。');
  const entries = names.map(name => ({ name, bytes: archive.get(name) }));
  if (!viewBuffer) return imagesToPdf(entries);
  // Finish direct JPEG output before yielding to the caller.
  const pages = jpegPages(entries);
  if (pages) return pdfFromPages(pages);
  // Own the source bytes before asynchronous rasterization.
  return imagesToPdf(entries.map(entry => entry.bytes.buffer === viewBuffer
    ? { ...entry, bytes: new Uint8Array(entry.bytes) } : entry));
}
