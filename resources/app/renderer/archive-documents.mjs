import { unzipSync } from './vendor/fflate/index.mjs';
import { decodeText } from './text-decoding.mjs';
import { createPagedDocument } from './paged-document.mjs';
import { rasterImageInfo } from './raster-image-info.mjs';
import { cleanText, elements, firstElement, localName, markupContent, parseMarkup } from './markup-document.mjs';

const maxEntries = 10_000;
const maxExpandedBytes = 512 * 1024 * 1024;

function bytesOf(input) {
  return input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
}

export function storedArchiveInput(input) {
  const bytes = bytesOf(input);
  const { buffer } = bytes;
  const canShare = Object.getPrototypeOf(bytes) === Uint8Array.prototype &&
    buffer instanceof ArrayBuffer && !buffer.resizable;
  return { bytes, viewBuffer: canShare ? buffer : undefined };
}

export function openArchive(input, label, { skipStored, storedAsViews } = {}) {
  const bytes = bytesOf(input);
  if (bytes.length && bytes.subarray(0, Math.min(4096, bytes.length)).every(value => value === 0)) {
    throw new Error(`${label} 文件头为全零数据，源文件已损坏。`);
  }
  let expanded = 0;
  let entries = 0;
  try {
    const files = unzipSync(bytes, {
      storedAsViews,
      filter(file) {
        entries++;
        expanded += file.originalSize;
        if (entries > maxEntries || expanded > maxExpandedBytes) throw new Error(`${label} 解压后的内容超出读取上限。`);
        return !skipStored || file.compression !== 0 || file.size !== file.originalSize || !skipStored(file.name);
      },
    });
    const archive = new Map();
    for (const [name, bytes] of Object.entries(files)) {
      const normalized = name.replace(/\\/gu, '/').replace(/^\.\//u, '');
      if (!normalized || normalized.endsWith('/') || normalized.startsWith('/') || normalized.split('/').includes('..')) continue;
      archive.set(normalized, bytes);
    }
    return archive;
  } catch (error) {
    if (error?.message?.includes('读取上限')) throw error;
    throw new Error(`${label} 文件损坏、已加密或格式无效。`);
  }
}

function required(archive, name, label) {
  const bytes = archive.get(name);
  if (!bytes) throw new Error(`${label} 缺少必要的 ${name} 内容。`);
  return bytes;
}

function decoded(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function resolvePath(base, reference) {
  const target = decoded(String(reference || '').split('#')[0].split('?')[0]).replace(/\\/gu, '/');
  const rooted = target.startsWith('/');
  const parts = (rooted ? target : (base.includes('/') ? base.slice(0, base.lastIndexOf('/') + 1) : '') + target).split('/');
  const output = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!output.length) return '';
      output.pop();
    } else output.push(part);
  }
  return output.join('/');
}

function fragmentOf(reference) {
  const value = String(reference || '');
  const index = value.indexOf('#');
  return index < 0 ? '' : decoded(value.slice(index + 1));
}

function archiveText(archive, name, label) {
  return decodeText(required(archive, name, label), { markup: true });
}

function archiveXml(archive, name, label) {
  try { return parseMarkup(archiveText(archive, name, label).replace(/<!--[\s\S]*?-->/gu, '')); }
  catch { throw new Error(`${label} 中的 ${name} 无法解析。`); }
}

function attribute(node, name) {
  return node?.getAttribute?.(name) || node?.getAttribute?.(name.replace(/^.*:/u, '')) || '';
}

function childDepth(node, parentName) {
  const expected = parentName.toLowerCase();
  let depth = 0;
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (localName(parent) === expected) depth++;
  }
  return depth;
}

function targetEntry(reference, base, manifestByPath, title, level) {
  const path = resolvePath(base, reference);
  const target = manifestByPath.get(path);
  return { title: cleanText(title), page: target ? undefined : null,
    section: target?.section ?? 0, fragment: fragmentOf(reference), level };
}

function epubNavigation(document, navPath, manifestByPath) {
  const candidates = elements(document, 'nav');
  const navigation = candidates.find(node => {
    const type = attribute(node, 'epub:type') || attribute(node, 'type');
    const role = attribute(node, 'role');
    return /(?:^|\s)doc-toc(?:\s|$)/iu.test(type) || /(?:^|\s)doc-toc(?:\s|$)/iu.test(role);
  }) || candidates.find(node => elements(node, 'a').length);
  if (!navigation) return [];
  return elements(navigation, 'a').flatMap(anchor => {
    const href = attribute(anchor, 'href');
    const title = cleanText(anchor.textContent);
    if (!href || !title) return [];
    return [targetEntry(href, navPath, manifestByPath, title, Math.max(1, childDepth(anchor, 'ol')))];
  });
}

function ncxNavigation(document, navPath, manifestByPath) {
  return elements(document, 'navPoint').flatMap(point => {
    const content = firstElement(point, 'content');
    const label = firstElement(point, 'navLabel');
    const href = attribute(content, 'src');
    const title = cleanText(label?.textContent);
    if (!href || !title) return [];
    return [targetEntry(href, navPath, manifestByPath, title, Math.min(6, childDepth(point, 'navPoint') + 1))];
  });
}

const imageDataLimit = 12 * 1024 * 1024;

function imageDataUrl(bytes, mime) {
  const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
  if (!allowed.has(mime) || bytes.length > imageDataLimit) return '';
  if (typeof bytes.toBase64 === 'function') return `data:${mime};base64,${bytes.toBase64()}`;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 32768, bytes.length)));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

const epubRaster = /\.(?:jpe?g|png|webp|gif)$/iu;
const minimumIllustratedEpubSize = 512 * 1024;

function ownedEpubBytes(bytes, viewBuffer) {
  return viewBuffer && bytes.buffer === viewBuffer ? new Uint8Array(bytes) : bytes;
}

function loadEpub(input) {
  const label = 'EPUB';
  const { bytes, viewBuffer } = storedArchiveInput(input);
  const archive = openArchive(bytes, label, { storedAsViews: Boolean(viewBuffer) });
  const encryption = archive.get('META-INF/encryption.xml');
  const encryptionText = encryption && new TextDecoder('utf-8', { fatal: false }).decode(encryption);
  if (encryption && /URI\s*=\s*["'][^"']+\.(?:x?html?|opf)(?:[?#][^"']*)?["']/iu.test(encryptionText)) {
    throw new Error('受 DRM 保护的 EPUB 暂不支持。');
  }
  const declaredType = archive.get('mimetype');
  if (declaredType && decodeText(declaredType).trim() !== 'application/epub+zip') throw new Error('这不是有效的 EPUB 电子书。');

  let packagePath = '';
  if (archive.has('META-INF/container.xml')) {
    const container = archiveXml(archive, 'META-INF/container.xml', label);
    packagePath = firstElement(container, 'rootfile')?.getAttribute('full-path') || '';
  }
  if (!packagePath) packagePath = [...archive.keys()].find(name => name.toLowerCase().endsWith('.opf')) || '';
  if (!packagePath || !archive.has(packagePath)) throw new Error('EPUB 缺少有效的内容清单。');

  const packageDocument = archiveXml(archive, packagePath, label);
  const manifest = new Map();
  for (const item of elements(packageDocument, 'item')) {
    const id = attribute(item, 'id');
    const href = attribute(item, 'href');
    if (!id || !href) continue;
    const path = resolvePath(packagePath, href);
    manifest.set(id, { id, path, href, mediaType: attribute(item, 'media-type'), properties: attribute(item, 'properties') });
  }
  const spine = elements(packageDocument, 'itemref').map(item => manifest.get(attribute(item, 'idref'))).filter(Boolean);
  const readingItems = spine.length ? spine : [...manifest.values()].filter(item =>
    /(?:xhtml|html)/iu.test(item.mediaType) || /\.(?:x?html?)$/iu.test(item.path));
  if (!readingItems.length) throw new Error('EPUB 没有可读取的章节。');

  const manifestByPath = new Map(readingItems.map((item, section) => [item.path, { ...item, section }]));
  const navigationItem = [...manifest.values()].find(item => /(?:^|\s)nav(?:\s|$)/iu.test(item.properties));
  const spineDocument = firstElement(packageDocument, 'spine');
  const ncxItem = manifest.get(attribute(spineDocument, 'toc')) ||
    [...manifest.values()].find(item => item.mediaType === 'application/x-dtbncx+xml');
  let outline = [];
  if (navigationItem && archive.has(navigationItem.path)) {
    try { outline = epubNavigation(parseMarkup(archiveText(archive, navigationItem.path, label), true), navigationItem.path, manifestByPath); }
    catch { /* Optional navigation may be malformed. */ }
  }
  if (!outline.length && ncxItem && archive.has(ncxItem.path)) {
    try { outline = ncxNavigation(archiveXml(archive, ncxItem.path, label), ncxItem.path, manifestByPath); }
    catch { /* Read the book even without its optional navigation. */ }
  }

  const metadata = firstElement(packageDocument, 'metadata');
  const title = cleanText(firstElement(metadata, 'title')?.textContent);
  const coverMeta = elements(metadata, 'meta').find(meta => attribute(meta, 'name').toLowerCase() === 'cover');
  const coverItem = [...manifest.values()].find(item => /(?:^|\s)cover-image(?:\s|$)/iu.test(item.properties)) ||
    manifest.get(attribute(coverMeta, 'content'));
  const sourceCover = coverItem && archive.get(coverItem.path);
  let cover;
  if (sourceCover) {
    const bytes = sourceCover.length <= imageDataLimit ? ownedEpubBytes(sourceCover, viewBuffer) : undefined;
    // Raw image pages may refer to the same cover.
    if (bytes && bytes !== sourceCover) archive.set(coverItem.path, bytes);
    const mime = coverItem.mediaType;
    cover = async () => bytes ? imageDataUrl(bytes, mime) : '';
  }
  return { archive, readingItems, title, outline, cover, coverPath: coverItem?.path, viewBuffer };
}

function registerEpubIllustration(book, sources, source, { standalone = false } = {}) {
  if (!source || !epubRaster.test(source) || (!standalone && source === book.coverPath)) return false;
  if (sources.has(source)) return true;
  const bytes = book.archive.get(source);
  if (!bytes?.length || bytes.length > imageDataLimit) return false;
  const info = rasterImageInfo(bytes);
  if (!info?.width || !info.height || info.width * info.height > 100_000_000) return false;
  sources.set(source, info);
  return true;
}

function epubIllustration(node, item, book, sources) {
  const reference = attribute(node, 'src').trim();
  if (!reference || /^(?:[a-z][a-z\d+.-]*:|[/\\]{2})/iu.test(decoded(reference))) return;
  const source = resolvePath(item.path, reference);
  if (!registerEpubIllustration(book, sources, source)) return;

  const sibling = node.nextElementSibling;
  const isCaption = localName(sibling) === 'figcaption' ||
    /(?:^|\s)(?:kindle-cn-picture-txt[-\w]*|figcaption|(?:figure-|image-)?caption)(?=\s|$)/iu.test(attribute(sibling, 'class'));
  const caption = isCaption ? sibling : localName(node.parentElement) === 'figure' ? firstElement(node.parentElement, 'figcaption') : null;
  return { source, alt: cleanText(attribute(node, 'alt')).slice(0, 300), caption: cleanText(caption?.textContent).slice(0, 500) };
}

function epubTextSections(book, sources, imageSections) {
  const { archive, readingItems } = book;
  return readingItems.map(item => {
    let content = { text: '', headings: [], anchors: [], title: '' };
    let markup;
    if (epubRaster.test(item.path)) {
      if (sources && registerEpubIllustration(book, sources, item.path)) {
        content.illustrations = [{ source: item.path, offset: 0, alt: '', caption: '' }];
      }
    } else {
      try {
        markup = parseMarkup(archiveText(archive, item.path, 'EPUB'), true);
        const illustrationFor = sources && (node => epubIllustration(node, item, book, sources));
        content = markupContent(markup, { illustrationFor });
      } catch (error) {
        if (readingItems.length === 1) throw error;
      }
    }
    // An isolated cover in the spine is a real page. Resolve a raster
    // reference from its wrapper, without ever embedding the SVG or HTML.
    const standalone = sources && !content.text.trim() && !content.illustrations?.length;
    if (standalone || imageSections) {
      const images = epubSectionImages(archive, item, markup);
      if (imageSections) imageSections.push(images);
      if (standalone && images.length === 1) {
        const source = images[0].name;
        const cover = source === book.coverPath;
        if (registerEpubIllustration(book, sources, source, { standalone: true })) {
          content.illustrations = [{ source, offset: 0, alt: '', caption: '', ...(cover ? { cover: true } : {}) }];
        }
      }
    }
    return { ...content, path: item.path };
  });
}

const ignoredImageContainers = new Set(['head', 'script', 'style', 'template']);

function epubSectionImages(archive, item, markup) {
  const pages = [];
  function add(path) {
    const bytes = epubRaster.test(path) && archive.get(path);
    // Kindle panel magnification can reference the same source page many
    // times within a single spine item.
    if (bytes?.length && pages.at(-1)?.name !== path) pages.push({ name: path, bytes });
  }

  function visit(node) {
    const name = localName(node);
    if (ignoredImageContainers.has(name)) return;
    if (name === 'img' || name === 'image') {
      const reference = attribute(node, 'src') || attribute(node, 'xlink:href') || attribute(node, 'href');
      if (reference && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(reference)) add(resolvePath(item.path, reference));
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  }

  if (epubRaster.test(item.path)) add(item.path);
  else if (markup) visit(firstElement(markup, 'body') || markup.documentElement);
  return pages;
}

function epubImages({ archive, readingItems }) {
  return readingItems.map(item => {
    let markup;
    if (!epubRaster.test(item.path)) {
      try { markup = parseMarkup(archiveText(archive, item.path, 'EPUB'), true); }
      catch { return []; }
    }
    return epubSectionImages(archive, item, markup);
  });
}

const minimumPageImageBytes = 18 * 1024;
const minimumPageImages = 12;

function hasEnoughLargeImages(archive) {
  let pages = 0;
  for (const [name, bytes] of archive) {
    if (epubRaster.test(name) && bytes.length >= minimumPageImageBytes && ++pages >= minimumPageImages) return true;
  }
  return false;
}

function isImageDominant(images, sections) {
  const distinct = new Set();
  let visualSections = 0;
  let smallDividerSections = 0;
  let textSize = 0;
  let substantialTextSections = 0;
  for (let section = 0; section < sections.length; section++) {
    const pictures = images[section].filter(page => page.bytes.length >= minimumPageImageBytes);
    const letters = sections[section].text.match(/[\p{L}\p{N}]/gu)?.length || 0;
    if (!pictures.length && letters > 650) substantialTextSections++;
    textSize += letters;
    if (pictures.length) visualSections++;
    else if (images[section].length && letters <= 80) smallDividerSections++;
    for (const picture of pictures) distinct.add(picture.name);
  }
  if (distinct.size < minimumPageImages || visualSections < Math.ceil(sections.length * .4)) return false;
  if (!substantialTextSections && textSize <= Math.min(4800, distinct.size * 24)) return true;
  // A long comic can still contain a few text-only forewords or appendices.
  return distinct.size >= 80 && visualSections + smallDividerSections >= Math.ceil(sections.length * .82) &&
    substantialTextSections <= Math.max(3, Math.floor(sections.length * .05)) &&
    textSize <= Math.min(12000, distinct.size * 55);
}

function epubImageResult(book, imageSections, textSections = []) {
  const pages = [];
  const ownedImages = new Map();
  const ranges = imageSections.map(section => {
    const start = pages.length + 1;
    for (const page of section) {
      if (page.bytes.buffer !== book.viewBuffer) {
        pages.push(page);
        continue;
      }
      let bytes = ownedImages.get(page.bytes);
      if (!bytes) {
        bytes = ownedEpubBytes(page.bytes, book.viewBuffer);
        ownedImages.set(page.bytes, bytes);
      }
      pages.push({ ...page, bytes });
    }
    return pages.length >= start ? { start, end: pages.length } : null;
  });
  if (!pages.length) throw new Error('EPUB 没有可读取的文字或图片页面。');

  const texts = Array(pages.length).fill('');
  const sectionPages = [];
  let nextPage = pages.length;
  for (let section = ranges.length - 1; section >= 0; section--) {
    nextPage = ranges[section]?.start || nextPage;
    sectionPages[section] = nextPage;
    const caption = textSections[section]?.text?.trim();
    if (caption) texts[nextPage - 1] = [caption, texts[nextPage - 1]].filter(Boolean).join('\n\n');
  }
  const outline = book.outline.flatMap(entry => {
    const title = cleanText(entry.title).slice(0, 240);
    if (!title) return [];
    const page = entry.page === null ? null : sectionPages[entry.section];
    return [{ title, page: page || null, children: [], ...(entry.level ? { level: entry.level } : {}) }];
  });
  return { kind: 'epub-images', format: 'epub', title: book.title, pageCount: pages.length, pages, outline, cover: book.cover,
    ...(texts.some(Boolean) ? { texts } : {}) };
}

export function openEpubDocument(input, { imagePages = false } = {}) {
  const book = loadEpub(input);
  const sources = new Map();
  const inspectImages = imagePages && bytesOf(input).byteLength >= minimumIllustratedEpubSize && hasEnoughLargeImages(book.archive);
  const images = inspectImages ? [] : undefined;
  const sections = epubTextSections(book, sources, images);
  if (imagePages && !sections.some(section => section.text.trim())) {
    return epubImageResult(book, images ?? epubImages(book));
  }
  if (images && isImageDominant(images, sections)) return epubImageResult(book, images, sections);
  const document = createPagedDocument({ format: 'epub', title: book.title, sections, outline: book.outline, cover: book.cover });
  if (sources.size) {
    for (const [source, info] of sources) {
      const bytes = ownedEpubBytes(book.archive.get(source), book.viewBuffer);
      sources.set(source, { ...info, bytes });
    }
    document.illustrationSource = source => {
      const info = sources.get(source);
      if (!info) return null;
      const { mime, width, height, bytes } = info;
      return { src: imageDataUrl(bytes, mime), width, height };
    };
  }
  return document;
}

export function openEpubImageDocument(input) {
  const book = loadEpub(input);
  const images = [];
  const sections = epubTextSections(book, undefined, images);
  return epubImageResult(book, images, sections);
}


const suppressedDocxText = new Set(['del', 'movefrom', 'instrtext', 'drawing', 'pict', 'object']);
const docxSeparators = new Map([['tab', '\t'], ['br', '\n'], ['cr', '\n'], ['nobreakhyphen', '‑']]);

function paragraphContent(paragraph, includeProperties = false) {
  const pieces = [];
  let style;
  let numbered = false;

  function visit(node, visible) {
    if (!visible && (!includeProperties || (style && numbered))) return;
    if (node.nodeType !== 1) {
      if (visible && node.nodeType === 3) pieces.push(node.nodeValue || '');
      return;
    }
    const name = localName(node);
    if (includeProperties) {
      if (!style && name === 'pstyle') style = node;
      if (name === 'numpr') numbered = true;
    }
    if (visible) {
      const separator = docxSeparators.get(name);
      if (name === 't' || separator || suppressedDocxText.has(name)) {
        if (name === 't') pieces.push(node.textContent || '');
        else if (separator) pieces.push(separator);
        visible = false;
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child, visible);
  }

  visit(paragraph, true);
  const text = pieces.join('').replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
  return { text, style, numbered };
}

function paragraphHeading(style, text) {
  if (!style) return null;
  const value = attribute(style, 'w:val') || attribute(style, 'val');
  const match = /^(?:heading|标题)\s*([1-6])$/iu.exec(value) || /^([1-6])$/u.exec(value);
  return match ? { title: text, level: Number(match[1]) } : null;
}

function noteText(document) {
  if (!document) return [];
  return elements(document, 'footnote').concat(elements(document, 'endnote')).flatMap(note => {
    const id = attribute(note, 'w:id') || attribute(note, 'id');
    if (id === '-1' || id === '0') return [];
    const paragraphs = elements(note, 'p').map(paragraph => paragraphContent(paragraph).text).filter(Boolean);
    return paragraphs.length ? [paragraphs.join('\n')] : [];
  });
}

export function openDocxDocument(input) {
  const label = 'DOCX';
  const archive = openArchive(input, label, {
    skipStored: name => /^word\/(?:media|embeddings)\//u.test(name),
  });
  if (!archive.has('[Content_Types].xml')) throw new Error('这不是有效的 DOCX 文档。');
  const document = archiveXml(archive, 'word/document.xml', label);
  const body = firstElement(document, 'body') || document.documentElement;
  const paragraphs = [];
  const headings = [];
  for (const paragraph of elements(body, 'p', true)) {
    const entry = paragraphContent(paragraph, true);
    if (!entry.text) continue;
    const heading = paragraphHeading(entry.style, entry.text);
    if (heading) headings.push(heading);
    paragraphs.push(entry.numbered ? '• ' + entry.text : entry.text);
  }
  const text = paragraphs.join('\n\n');
  const footnotes = archive.has('word/footnotes.xml') ? noteText(archiveXml(archive, 'word/footnotes.xml', label)) : [];
  const endnotes = archive.has('word/endnotes.xml') ? noteText(archiveXml(archive, 'word/endnotes.xml', label)) : [];
  const notes = [...footnotes, ...endnotes];
  const content = { text: text + (notes.length ? '\n\n注释\n\n' + notes.join('\n\n') : ''), headings, anchors: [] };
  let title = '';
  if (archive.has('docProps/core.xml')) {
    try { title = cleanText(firstElement(archiveXml(archive, 'docProps/core.xml', label), 'title')?.textContent); }
    catch {}
  }
  return createPagedDocument({ format: 'docx', title, sections: [content] });
}
