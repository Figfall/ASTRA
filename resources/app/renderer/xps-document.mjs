import { openArchive } from './archive-documents.mjs';
import { cleanText, elements, firstElement, localName, parseMarkup } from './markup-document.mjs';
import { decodeText } from './text-decoding.mjs';
import { encodeCanvasJpeg, imagesToPdf } from './cbz-document.mjs';
import { cachedPdfValue } from './pdf-page-resources.mjs';

const maxPixels = 100_000_000;
const maxCachedImageBytes = 4 * 1024 * 1024;

function attribute(node, name) {
  return node?.getAttribute?.(name) || '';
}

function number(value, fallback = 0) {
  if (!String(value ?? '').trim()) return fallback;
  const parsed = Number(String(value).replace(/[^+\-\d.eE]/gu, ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function numbers(value, fallback) {
  const parts = String(value || '').trim().split(/[\s,]+/u).filter(Boolean).map(Number);
  return parts.length === 4 && parts.every(Number.isFinite) ? parts : fallback;
}

function escapeXml(value) {
  return String(value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;').replace(/'/gu, '&apos;');
}

function color(value, fallback = '#000000') {
  const text = String(value || '').trim();
  if (/^#[\da-f]{8}$/iu.test(text)) {
    const alpha = Number.parseInt(text.slice(1, 3), 16) / 255;
    return `rgba(${Number.parseInt(text.slice(3, 5), 16)},${Number.parseInt(text.slice(5, 7), 16)},${Number.parseInt(text.slice(7, 9), 16)},${alpha})`;
  }
  return /^#[\da-f]{6}$/iu.test(text) ? text : fallback;
}

function resolvePath(base, reference) {
  const target = decodeURIComponent(String(reference || '').split('#')[0]).replace(/\\/gu, '/');
  const parts = (target.startsWith('/') ? target : (base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '') + target).split('/');
  const output = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') output.pop();
    else output.push(part);
  }
  return output.join('/');
}

function imageDataUrl(bytes) {
  if (!bytes?.length || bytes.length > 50 * 1024 * 1024) return '';
  const mime = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
    : bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png'
      : String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' ? 'image/webp'
        : String.fromCharCode(...bytes.subarray(0, 3)) === 'GIF' ? 'image/gif' : '';
  if (!mime) return '';
  if (typeof bytes.toBase64 === 'function') return `data:${mime};base64,${bytes.toBase64()}`;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return `data:${mime};base64,${btoa(binary)}`;
}

function pageContent(document, pagePath, archive, imageUrls) {
  const output = [];
  const texts = [];
  function imageBrush(node) {
    const source = attribute(node, 'ImageSource');
    const path = resolvePath(pagePath, source);
    const bytes = archive.get(path);
    const data = bytes?.length <= maxCachedImageBytes
      ? cachedPdfValue(imageUrls, path, () => imageDataUrl(bytes), 8)
      : imageDataUrl(bytes);
    if (!data) return;
    const [x, y, width, height] = numbers(attribute(node, 'Viewport'), [0, 0, 100, 100]);
    output.push(`<image href="${data}" x="${x}" y="${y}" width="${Math.max(0, width)}" height="${Math.max(0, height)}" preserveAspectRatio="xMidYMid slice"/>`);
  }
  function visit(node) {
    if (node.nodeType !== 1) return;
    const name = localName(node);
    if (name === 'glyphs') {
      const text = attribute(node, 'UnicodeString');
      if (!text) return;
      const x = number(attribute(node, 'OriginX'));
      const y = number(attribute(node, 'OriginY'));
      const size = Math.max(1, number(attribute(node, 'FontRenderingEmSize'), 16));
      const fill = color(attribute(node, 'Fill'));
      const opacity = Math.max(0, Math.min(1, number(attribute(node, 'Opacity'), 1)));
      const weight = /bold/iu.test(attribute(node, 'StyleSimulations')) ? ' font-weight="700"' : '';
      output.push(`<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" fill="${fill}" opacity="${opacity}"${weight}>${escapeXml(text)}</text>`);
      texts.push(text);
      return;
    }
    if (name === 'path') {
      const brushes = elements(node, 'imagebrush');
      if (brushes.length) {
        brushes.forEach(imageBrush);
        return;
      }
      const data = attribute(node, 'Data');
      if (!data) return;
      const fill = color(attribute(node, 'Fill'), '#000000');
      const stroke = attribute(node, 'Stroke') ? color(attribute(node, 'Stroke')) : 'none';
      const thickness = Math.max(0, number(attribute(node, 'StrokeThickness'), 1));
      const opacity = Math.max(0, Math.min(1, number(attribute(node, 'Opacity'), 1)));
      const geometry = data.replace(/^F[01]\s*/iu, '');
      output.push(`<path d="${escapeXml(geometry)}" fill="${fill}" stroke="${stroke}" stroke-width="${thickness}" opacity="${opacity}"/>`);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  }
  visit(document.documentElement);
  return { markup: output.join(''), text: cleanText(texts.join(' ')) };
}

export function readXps(input) {
  const archive = openArchive(input, 'XPS');
  const imageUrls = new Map();
  const pageOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const names = [...archive.keys()].filter(name => name.toLowerCase().endsWith('.fpage'))
    .sort(pageOrder.compare);
  if (!names.length) throw new Error('XPS 没有可读取的 FixedPage 页面。');
  if (names.length > 2000) throw new Error('XPS 页数超出读取上限。');
  return names.map((name, index) => {
    const document = parseMarkup(decodeText(archive.get(name)));
    const root = firstElement(document, 'fixedpage') || document.documentElement;
    const width = Math.max(1, number(attribute(root, 'Width'), 793.7));
    const height = Math.max(1, number(attribute(root, 'Height'), 1122.5));
    if (width * height > maxPixels) throw new Error(`XPS 第 ${index + 1} 页尺寸超出读取上限。`);
    const content = pageContent(document, name, archive, imageUrls);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#ffffff"/>${content.markup}</svg>`;
    return { name: `page${index + 1}.jpg`, svg, text: content.text, width, height };
  });
}

async function svgToJpeg(page) {
  if (typeof Image !== 'function' || !globalThis.document?.createElement) {
    throw new Error('当前运行环境无法渲染 XPS 页面。');
  }
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('XPS 页面 SVG 渲染失败。'));
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(page.svg);
  });
  let canvas;
  try {
    canvas = document.createElement('canvas');
    canvas.width = Math.ceil(page.width);
    canvas.height = Math.ceil(page.height);
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    return await encodeCanvasJpeg(canvas);
  } finally {
    image.src = '';
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export async function xpsToPdf(input) {
  const pages = readXps(input);
  const entries = [];
  for (const page of pages) entries.push({ name: page.name, bytes: await svgToJpeg(page) });
  return { pdf: await imagesToPdf(entries), texts: pages.map(page => page.text) };
}
