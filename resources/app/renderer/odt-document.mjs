import { openArchive } from './archive-documents.mjs';
import { createPagedDocument } from './paged-document.mjs';
import { cleanText, firstElement, localName, parseMarkup } from './markup-document.mjs';
import { decodeText } from './text-decoding.mjs';

function attribute(node, name) {
  return node?.getAttribute?.(name) || node?.getAttribute?.(name.split(':').pop()) || '';
}

function odtText(node) {
  function visit(current) {
    if (current.nodeType === 3) return current.nodeValue || '';
    if (current.nodeType !== 1) return '';
    const name = localName(current);
    if (['draw', 'image', 'object', 'script', 'annotation', 'note-citation'].includes(name)) return '';
    if (name === 's') return ' '.repeat(Math.max(1, Math.min(1000, Number(attribute(current, 'text:c')) || 1)));
    if (name === 'tab') return '\t';
    if (name === 'line-break') return '\n';
    return Array.from(current.childNodes || []).map(visit).join('');
  }
  return visit(node).replace(/\r\n?/gu, '\n').replace(/ +/gu, ' ')
    .replace(/[ \t]+\n/gu, '\n').replace(/\n[ \t]+/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

function listItem(node) {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    const name = localName(parent);
    if (name === 'list-item') return true;
    if (name === 'text') return false;
  }
  return false;
}

function odtContent(body) {
  const output = [];
  const headings = [];
  function collect(node) {
    if (node.nodeType !== 1) return;
    const name = localName(node);
    if (name === 'h' || name === 'p') {
      const text = odtText(node);
      if (text) {
        const level = Math.max(1, Math.min(6, Number(attribute(node, 'text:outline-level')) || 1));
        if (name === 'h') headings.push({ title: cleanText(text), level });
        output.push((name === 'p' && listItem(node) ? '• ' : '') + text);
      }
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) collect(child);
  }
  collect(body);
  return { text: output.join('\n\n'), headings, anchors: [] };
}

function thumbnail(bytes) {
  if (!bytes?.length || bytes.length > 12 * 1024 * 1024) return undefined;
  return async () => {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    return `data:image/png;base64,${btoa(binary)}`;
  };
}

export function openOdtDocument(input) {
  const archive = openArchive(input, 'ODT');
  const declaredType = archive.get('mimetype');
  if (declaredType && decodeText(declaredType).trim() !== 'application/vnd.oasis.opendocument.text') {
    throw new Error('这不是有效的 ODT 文本文档。');
  }
  const manifest = archive.get('META-INF/manifest.xml');
  if (manifest && /encryption-data/iu.test(decodeText(manifest))) throw new Error('受密码保护的 ODT 暂不支持。');
  const contentBytes = archive.get('content.xml');
  if (!contentBytes) throw new Error('ODT 缺少必要的 content.xml 内容。');
  const document = parseMarkup(decodeText(contentBytes));
  const officeBody = firstElement(document, 'body');
  const body = firstElement(officeBody, 'text') || firstElement(document, 'text');
  if (!body) throw new Error('ODT 没有可读取的正文。');
  const content = odtContent(body);
  let title = '';
  const meta = archive.get('meta.xml');
  if (meta) {
    try { title = cleanText(firstElement(parseMarkup(decodeText(meta)), 'title')?.textContent); }
    catch {}
  }
  return createPagedDocument({ format: 'odt', title: title || content.headings[0]?.title || '', sections: [content],
    cover: thumbnail(archive.get('Thumbnails/thumbnail.png')) });
}
