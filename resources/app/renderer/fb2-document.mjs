import { createPagedDocument } from './paged-document.mjs';
import { cleanText, elements, firstElement, localName, parseMarkup } from './markup-document.mjs';
import { decodeText } from './text-decoding.mjs';

const skipped = new Set(['binary', 'document-info', 'title-info', 'stylesheet', 'style', 'script', 'image']);
const paragraphs = new Set(['p', 'v', 'text-author', 'subtitle', 'date']);
const blocks = new Set(['annotation', 'body', 'blockquote', 'citation', 'epigraph', 'poem', 'section', 'stanza', 'table', 'tr']);

function attribute(node, name) {
  return node?.getAttribute?.(name) || node?.getAttribute?.(name.split(':').pop()) || '';
}

function normalize(value) {
  return value.replace(/\r\n?/gu, '\n').replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n')
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/gu, '\n\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function fb2Content(root) {
  const headings = [];
  function visit(node, depth) {
    if (node.nodeType === 3) return String(node.nodeValue || '').replace(/\s+/gu, ' ');
    if (node.nodeType !== 1) return '';
    const name = localName(node);
    if (skipped.has(name)) return '';
    if (name === 'title') {
      const title = cleanText(node.textContent);
      if (!title) return '';
      headings.push({ title, level: Math.max(1, Math.min(6, depth)) });
      return `\n${title}\n`;
    }
    if (name === 'empty-line' || name === 'br') return '\n\n';
    const content = Array.from(node.childNodes || []).map(child => visit(child, name === 'section' ? depth + 1 : depth)).join('');
    if (paragraphs.has(name)) return '\n' + content.trim() + '\n';
    if (blocks.has(name)) return '\n' + content + '\n';
    return content;
  }
  return { text: normalize(visit(root, 0)), headings, anchors: [] };
}

function fb2Cover(document) {
  const image = firstElement(firstElement(document, 'coverpage'), 'image');
  const reference = attribute(image, 'xlink:href') || attribute(image, 'href') || attribute(image, 'l:href');
  const id = reference.startsWith('#') ? reference.slice(1) : '';
  if (!id) return undefined;
  const binary = elements(document, 'binary').find(node => attribute(node, 'id') === id);
  const mime = attribute(binary, 'content-type').toLowerCase();
  const data = cleanText(binary?.textContent).replace(/\s+/gu, '');
  if (!binary || !data || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) return undefined;
  if (data.length > 16 * 1024 * 1024 || !/^[a-z\d+/]+={0,2}$/iu.test(data)) return undefined;
  return async () => `data:${mime};base64,${data}`;
}

export function openFb2Document(input) {
  const document = parseMarkup(decodeText(input, { markup: true }));
  if (localName(document.documentElement) !== 'fictionbook') throw new Error('这不是有效的 FB2 电子书。');
  const titleInfo = firstElement(document, 'title-info');
  const title = cleanText(firstElement(titleInfo, 'book-title')?.textContent);
  const bodies = elements(document, 'body');
  if (!bodies.length) throw new Error('FB2 没有可读取的正文。');
  const sections = bodies.map(fb2Content).filter(section => section.text);
  return createPagedDocument({ format: 'fb2', title, sections, cover: fb2Cover(document) });
}
