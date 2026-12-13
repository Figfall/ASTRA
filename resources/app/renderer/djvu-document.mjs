import { imagesToPdf, pdfFromPages, rasterize } from './cbz-document.mjs';

const maxPages = 2000;
const maxDirectCanvasPixels = 16 * 1024 * 1024;
let documentConstructor;

function arrayBufferOf(input) {
  const bytes = input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

async function constructor() {
  if (typeof self === 'undefined') globalThis.self = globalThis;
  if (typeof ImageData === 'undefined') {
    globalThis.ImageData = class {
      constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    };
  }
  return documentConstructor ??= (await import('./vendor/djvu/DjVuDocument.js')).default;
}

async function pngBytes(imageData) {
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(imageData.width, imageData.height);
    canvas.getContext('2d').putImageData(imageData, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const { default: png } = await import('./vendor/pngjs.mjs');
  const encoded = png.PNG.sync.write(imageData);
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}

async function readPages(input, encode) {
  const buffer = arrayBufferOf(input);
  const signature = String.fromCharCode(...new Uint8Array(buffer, 0, Math.min(8, buffer.byteLength)));
  if (signature !== 'AT&TFORM') throw new Error('这不是有效的 DjVu 文档。');
  const DjVuDocument = await constructor();
  const document = new DjVuDocument(buffer);
  const count = document.getPagesQuantity();
  if (!count) throw new Error('DjVu 没有可读取的页面。');
  if (count > maxPages) throw new Error('DjVu 页数超出读取上限。');
  const pages = [];
  for (let number = 1; number <= count; number++) {
    const page = await document.getPage(number);
    try {
      const text = page.getText() || '';
      const imageData = page.getImageData();
      const encoded = await encode(imageData);
      pages.push({ name: `page${number}.png`, ...encoded,
        width: imageData.width, height: imageData.height, dpi: page.getDpi(), text });
    } finally {
      page.reset();
    }
  }
  return { pages, texts: pages.map(page => page.text) };
}

export async function readDjvu(input) {
  return readPages(input, async image => ({ bytes: await pngBytes(image) }));
}

function opaqueSrgb(image) {
  if (image.colorSpace !== 'srgb') return false;
  for (let index = 3; index < image.data.length; index += 4) {
    if (image.data[index] !== 255) return false;
  }
  return true;
}

async function jpegPage(image) {
  if (opaqueSrgb(image)) {
    if (image.width * image.height <= maxDirectCanvasPixels) {
      try { return await rasterize(image, 'image/png', { opaquePixels: true }); } catch {}
    }
    try { return await rasterize(image, 'image/png'); } catch {}
  }
  return rasterize(await pngBytes(image), 'image/png');
}

export async function djvuToPdf(input) {
  if (typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function' && globalThis.document?.createElement) {
    try {
      const { pages, texts } = await readPages(input, jpegPage);
      return { pdf: pdfFromPages(pages), texts };
    } catch {
      // Preserve the original error order if JPEG conversion fails before a later page is decoded.
    }
  }
  const { pages, texts } = await readDjvu(input);
  return { pdf: await imagesToPdf(pages), texts };
}
