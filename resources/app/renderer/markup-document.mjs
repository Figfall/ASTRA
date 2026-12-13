import { createPagedDocument } from './paged-document.mjs';
import { decodeText } from './text-decoding.mjs';

export function localName(node) {
  const name = String(node?.localName || node?.nodeName || '');
  return name.slice(name.lastIndexOf(':') + 1).toLowerCase();
}

export function elements(root, name, includeRoot = false) {
  const result = [];
  const expected = String(name).toLowerCase();
  function visit(node) {
    if (!node) return;
    if (node.nodeType === 1 && localName(node) === expected) result.push(node);
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  }
  if (includeRoot) visit(root);
  else for (let child = root?.firstChild; child; child = child.nextSibling) visit(child);
  return result;
}

export function firstElement(root, name) {
  const expected = String(name).toLowerCase();
  function find(parent) {
    for (let child = parent?.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1 && localName(child) === expected) return child;
      const match = find(child);
      if (match) return match;
    }
  }
  return find(root);
}

export function cleanText(value) {
  return String(value || '').replace(/\s+/gu, ' ').trim();
}

export function parseMarkup(source, html = false) {
  if (typeof DOMParser !== 'function') throw new Error('当前运行环境缺少文档解析能力。');
  const document = new DOMParser().parseFromString(source, html ? 'text/html' : 'application/xml');
  if (!document?.documentElement || (!html && elements(document, 'parsererror', true).length)) {
    throw new Error('文档标记结构无效。');
  }
  return document;
}

const skipped = new Set(['script', 'style', 'noscript', 'template', 'head', 'iframe', 'object', 'embed', 'svg', 'canvas', 'form', 'button', 'select']);
const blocks = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'header', 'hgroup', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'tfoot', 'thead', 'ul']);
const headingPattern = /^h([1-6])$/u;
const maxAnchors = 5000;

function normalizeMarkupText(value) {
  return String(value || '').replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n')
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/gu, '\n\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function shiftIllustrations(illustrations, first, prefix, trimStart = 0, remaining = Infinity) {
  for (let index = first; index < illustrations.length; index++) {
    const figure = illustrations[index];
    figure.offset = prefix + Math.min(remaining, Math.max(0, figure.offset - trimStart));
  }
}

function serialize(node, illustrationFor, illustrations) {
  if (node.nodeType === 3) return String(node.nodeValue || '').replace(/\s+/gu, ' ');
  if (node.nodeType !== 1) return '';
  const name = localName(node);
  if (skipped.has(name)) return '';
  if (name === 'br') return '\n';
  if (name === 'hr') return '\n\n';
  if (name === 'pre') return '\n' + String(node.textContent || '').replace(/\r\n?/gu, '\n') + '\n';
  if (name === 'img') {
    const figure = illustrationFor?.(node);
    if (figure) illustrations.push({ ...figure, offset: 0 });
    return '';
  }
  const first = illustrations.length;
  let content = '';
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const firstChild = illustrations.length;
    const part = serialize(child, illustrationFor, illustrations);
    shiftIllustrations(illustrations, firstChild, content.length);
    content += part;
  }
  const cell = name === 'td' || name === 'th';
  const list = name === 'li';
  const block = name === 'tr' || headingPattern.test(name) || blocks.has(name);
  const prefix = list ? '\n• ' : block ? '\n' : '';
  const suffix = cell ? '\t' : list || block ? '\n' : '';
  const trimmed = cell || list ? content.trim() : content;
  const trimStart = cell || list ? content.length - content.trimStart().length : 0;
  shiftIllustrations(illustrations, first, prefix.length, trimStart, trimmed.length);
  return prefix + trimmed + suffix;
}

function normalizedIllustrations(raw, text, illustrations) {
  // Markers are out of band, so whitespace normalization stays identical.
  // The next non-whitespace character determines the insertion point.
  const whitespace = /\s/u;
  let from = 0, to = 0;
  for (const figure of illustrations) {
    while (from < figure.offset) {
      if (!whitespace.test(raw[from])) {
        while (to < text.length && whitespace.test(text[to])) to++;
        to++;
      }
      from++;
    }
    while (to < text.length && whitespace.test(text[to])) to++;
    figure.offset = Math.min(to, text.length);
  }
  return illustrations;
}

export function markupContent(document, { illustrationFor } = {}) {
  const root = firstElement(document, 'body') || document.documentElement;
  // A local-name walk avoids namespace differences between HTML, XHTML and OPF.
  const outline = [];
  const anchors = [];
  function collect(node) {
    if (node.nodeType === 1) {
      const name = localName(node);
      const heading = headingPattern.exec(name);
      if (heading || anchors.length < maxAnchors) {
        const id = node.getAttribute?.('id') || '';
        const title = heading ? cleanText(node.textContent) : undefined;
        if (heading && title) outline.push({ title, level: Number(heading[1]), fragment: id });
        if (anchors.length < maxAnchors) {
          const anchorName = name === 'a' ? node.getAttribute?.('name') || '' : '';
          if (id || anchorName) anchors.push({ id, name: anchorName, text: (title ?? cleanText(node.textContent)).slice(0, 180) });
        }
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) collect(child);
  }
  collect(root);
  const title = cleanText(firstElement(document, 'title')?.textContent) || outline[0]?.title || '';
  const illustrations = [];
  const raw = serialize(root, illustrationFor, illustrations);
  const text = normalizeMarkupText(raw);
  return { text, headings: outline, anchors, title,
    ...(illustrations.length ? { illustrations: normalizedIllustrations(raw, text, illustrations) } : {}) };
}

function decodeEntities(value) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (match, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()] ?? match;
    const radix = entity[1]?.toLowerCase() === 'x' ? 16 : 10;
    const number = Number.parseInt(entity.slice(radix === 16 ? 2 : 1), radix);
    return Number.isFinite(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : match;
  });
}

// Keep literal spans out of the markup passes, including table splitting.
// Equal-length runs pair in one pass, even when the example contains ticks.
function protectLiterals(line, literals) {
  const save = value => '\0' + (literals.push(value) - 1) + '\0';
  const escaped = value => value.replace(/\0|\\([\\\x60*{}\[\]()#+\-.!_<>|&])/gu,
    (match, character) => save(character ?? match));
  if (!line.includes('\x60')) return escaped(line);
  const runs = [...line.matchAll(/\x60+/gu)];
  const next = new Map();
  for (let i = runs.length - 1; i >= 0; i--) {
    const size = runs[i][0].length;
    runs[i].close = next.get(size);
    next.set(size, i);
  }
  let start = 0, result = '';
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (run.close === undefined) continue;
    let slash = run.index;
    while (slash > 0 && line[slash - 1] === '\\') slash--;
    if ((run.index - slash) % 2) continue;
    const end = runs[run.close].index;
    let body = line.slice(run.index + run[0].length, end);
    if (body.startsWith(' ') && body.endsWith(' ') && body.trim()) body = body.slice(1, -1);
    result += escaped(line.slice(start, run.index)) + save(body);
    start = end + run[0].length;
    i = run.close;
  }
  return result + escaped(line.slice(start));
}

function inlineMarkdown(value, table = false) {
  const literals = [];
  const line = protectLiterals(String(value || ''), literals);
  return table ? line.split('|').map(cell => renderInline(cell, literals)) : renderInline(line, literals);
}

function renderInline(text, literals) {
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/gu, '$1');
  text = text.replace(/<((?:https?:\/\/|mailto:)[^>]+)>/giu, '$1');
  text = text.replace(/(\*\*|__|~~)(.*?)\1/gu, '$2');
  text = text.replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/gu, '$1$2');
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/gu, '$1$2');
  text = text.replace(/<\/?[a-z][^>]*>/giu, '');
  if (!literals.length) return decodeEntities(text).trim();
  // Decode entities only in ordinary text, never inside literal examples.
  return text.split(/\0(\d+)\0/gu).map((part, i) => i % 2 ? literals[Number(part)] : decodeEntities(part)).join('').trim();
}

export function markdownContent(input) {
  const source = String(input || '').replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  const lines = source.split('\n');
  const output = [];
  const headings = [];
  let title = '';
  let fence = '';
  let indented = false;
  let index = 0;
  if (lines[0]?.trim() === '---') {
    const closing = lines.slice(1, 100).findIndex(line => /^(?:---|\.\.\.)\s*$/u.test(line));
    if (closing >= 0) {
      for (const line of lines.slice(1, closing + 1)) {
        const match = /^title\s*:\s*(.+)$/iu.exec(line);
        if (match) title = cleanText(match[1].replace(/^['"]|['"]$/gu, ''));
      }
      index = closing + 2;
    }
  }
  function heading(value, level) {
    const text = inlineMarkdown(value);
    if (!text) return;
    output.push(text);
    headings.push({ title: text, level });
    title ||= text;
  }
  for (; index < lines.length; index++) {
    const line = lines[index];
    // ASTRA's own Markdown export uses four spaces for literal page text.
    if (!fence && (indented || !lines[index - 1]?.trim()) && /^(?: {4}|\t)/u.test(line)) {
      output.push(line.replace(/^(?: {4}|\t)/u, ''));
      indented = true;
      continue;
    }
    indented = false;
    const marker = /^\s*(\x60{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = '';
      else output.push(line);
      continue;
    }
    if (marker && (marker[0] !== '`' || !line.trimStart().slice(marker.length).includes('`'))) {
      fence = marker;
      output.push('');
      continue;
    }
    if (!line.trim()) {
      output.push('');
      continue;
    }
    if (/^\s*(?:\[[^\]]+\]:\s+\S+|(?:[-*_]\s*){3,})$/u.test(line)) continue;
    const atx = /^\s{0,3}(#{1,6})\s+(.+)$/u.exec(line);
    if (atx) {
      heading(atx[2].replace(/\s+#+\s*$/u, ''), atx[1].length);
      continue;
    }
    if (index + 1 < lines.length && /^\s*(?:=+|-+)\s*$/u.test(lines[index + 1]) && line.trim()) {
      heading(line, lines[index + 1].trim()[0] === '=' ? 1 : 2);
      index++;
      continue;
    }
    const list = /^\s*(?:([-+*])|(\d+[.)]))\s+(.+)$/u.exec(line);
    if (list) {
      output.push((list[2] ? list[2] + ' ' : '• ') + inlineMarkdown(list[3]));
      continue;
    }
    const quote = /^\s*>\s?(.*)$/u.exec(line);
    if (quote) {
      output.push(inlineMarkdown(quote[1]));
      continue;
    }
    if (/^\s*\|.*\|\s*$/u.test(line)) {
      const row = line.trim().slice(1, -1);
      if (row.split('|').every(cell => /^:?-{3,}:?$/u.test(cell.replace(/\s/gu, '')))) continue;
      output.push(inlineMarkdown(row, true).join('\t'));
      continue;
    }
    output.push(inlineMarkdown(line));
  }
  return { text: normalizeMarkupText(output.join('\n')), headings, anchors: [], title };
}

export function openHtmlDocument(input) {
  const source = decodeText(input, { markup: true });
  const parsed = parseMarkup(source, true);
  const content = markupContent(parsed);
  return createPagedDocument({ format: 'html', title: content.title, sections: [content] });
}

export function openMarkdownDocument(input) {
  const content = markdownContent(decodeText(input));
  return createPagedDocument({ format: 'markdown', title: content.title, sections: [content] });
}
