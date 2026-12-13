const definitions = [
  { id: 'pdf', label: 'PDF', extensions: ['pdf'], kind: 'pdf', release: 'V1.0' },
  { id: 'txt', label: 'TXT', extensions: ['txt'], kind: 'text', release: 'V1.0' },
  { id: 'epub', label: 'EPUB', extensions: ['epub'], kind: 'text', release: 'V1.0' },
  { id: 'markdown', label: 'MD', extensions: ['md', 'markdown'], kind: 'text', release: 'V1.1' },
  { id: 'html', label: 'HTML', extensions: ['html', 'htm', 'xhtml'], kind: 'text', release: 'V1.1' },
  { id: 'docx', label: 'DOCX', extensions: ['docx'], kind: 'text', release: 'V1.1' },
  { id: 'mobi', label: 'MOBI', extensions: ['mobi'], kind: 'text', release: 'V1.2' },
  { id: 'azw3', label: 'AZW3', extensions: ['azw3'], kind: 'text', release: 'V1.2' },
  { id: 'fb2', label: 'FB2', extensions: ['fb2'], kind: 'text', release: 'V1.3' },
  { id: 'odt', label: 'ODT', extensions: ['odt'], kind: 'text', release: 'V1.3' },
  { id: 'rtf', label: 'RTF', extensions: ['rtf'], kind: 'text', release: 'V1.3' },
  { id: 'cbz', label: 'CBZ', extensions: ['cbz'], kind: 'pdf', release: 'V1.4' },
  { id: 'cbr', label: 'CBR', extensions: ['cbr'], kind: 'pdf', release: 'V1.5' },
  { id: 'doc', label: 'DOC', extensions: ['doc'], kind: 'text', release: 'V1.6' },
  { id: 'djvu', label: 'DjVu', extensions: ['djvu', 'djv'], kind: 'pdf', release: 'V1.7' },
  { id: 'azw', label: 'AZW', extensions: ['azw'], kind: 'text', release: 'V1.7' },
  { id: 'prc', label: 'PRC', extensions: ['prc'], kind: 'text', release: 'V1.7' },
  { id: 'xps', label: 'XPS', extensions: ['xps'], kind: 'pdf', release: 'V1.8' },
  { id: 'chm', label: 'CHM', extensions: ['chm'], kind: 'text', release: 'V1.9' },
  { id: 'zip', label: 'ZIP 合集', extensions: ['zip'], kind: 'text', release: 'V2.1' },
  { id: 'rar', label: 'RAR 合集', extensions: ['rar'], kind: 'text', release: 'V2.2' },
].map(definition => Object.freeze({ ...definition, extensions: Object.freeze(definition.extensions) }));

const byExtension = new Map(definitions.flatMap(definition => definition.extensions.map(extension => [extension, definition])));
const byId = new Map(definitions.map(definition => [definition.id, definition]));

export const documentFormats = Object.freeze(definitions);
export const supportedExtensions = Object.freeze(definitions.flatMap(definition => definition.extensions));
export const supportedDocumentMessage = '请选择 PDF、TXT、EPUB、Markdown、HTML、DOCX、MOBI、AZW3、FB2、ODT、RTF、CBZ、CBR、DOC、DjVu、AZW、PRC、XPS、CHM、ZIP 或 RAR 书籍合集。';
export const filePickerAccept = [
  ...supportedExtensions.map(extension => '.' + extension),
  'application/pdf', 'application/epub+zip', 'text/plain', 'text/markdown', 'text/html',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/x-mobipocket-ebook',
  'application/vnd.oasis.opendocument.text', 'application/x-fictionbook+xml', 'application/rtf',
  'application/vnd.comicbook+zip', 'application/vnd.comicbook+rar', 'application/msword', 'image/vnd.djvu',
  'application/vnd.ms-xpsdocument', 'application/vnd.chm', 'application/zip', 'application/vnd.rar',
].join(',');

export function documentFormatInfo(value) {
  const explicit = typeof value === 'object' && value !== null ? value.format : '';
  if (byId.has(explicit)) return byId.get(explicit);
  const name = typeof value === 'string' ? value : value?.fileName;
  const extension = typeof name === 'string' ? /\.([^.\\/]+)$/u.exec(name)?.[1]?.toLowerCase() : '';
  return byExtension.get(extension);
}

export function documentFormat(value) {
  return documentFormatInfo(value)?.id || '';
}

export function documentKind(value) {
  return documentFormatInfo(value)?.kind || 'text';
}

export function documentFormatLabel(value) {
  return documentFormatInfo(value)?.label || 'BOOK';
}

export function isSupportedDocumentName(name) {
  return Boolean(documentFormat(name));
}

export function assertSupportedDocumentName(name) {
  if (!isSupportedDocumentName(name)) throw new Error(supportedDocumentMessage);
}

export function documentBaseTitle(name) {
  const basename = String(name || '').split(/[\\/]/u).pop() || '';
  return basename.replace(/\.[^.]+$/u, '');
}
