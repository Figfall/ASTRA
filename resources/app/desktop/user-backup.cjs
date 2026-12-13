const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { constants: zlibConstants, crc32, inflateRawSync } = require('node:zlib');
const { collectLegacyMetadata, isLegacyMetadataMember, importLegacyAppearance } = require('./legacy-metadata.cjs');
const { packLegacyMembers, writeArchiveFile, bookmarkLine } = require('./legacy-backup-export.cjs');
const { localPath, localBookPath, pathKey, realLocation, withStableFile, readStableFile, readRange, readInto,
  READ_CHUNK_BYTES, probeLegacySource } = require('./legacy-files.cjs');
const { supportedName, documentKind } = require('./supported-documents.cjs');

const MAGIC = Buffer.from('ASTRA-NOVA-BACKUP-1\n', 'ascii');
const HASH_LENGTH = 32;
const PREFIX_LENGTH = MAGIC.length + 4 + HASH_LENGTH;
const MIB = 1024 * 1024;
const MAX_BOOK_SIZE = 200 * MIB;
const MAX_BACKUP_SIZE = 512 * MIB;
const MAX_METADATA_SIZE = 64 * MIB;
const MAX_LEGACY_SIZE = 768 * MIB;
const MAX_LEGACY_FILE_SIZE = 64 * MIB;
const MAX_LEGACY_TOTAL_SIZE = 512 * MIB;
const MAX_MANIFEST_SIZE = 16 * MIB;
const MAX_ITEMS = 20000;
const LEGACY_SOURCE_PROBE_CONCURRENCY = 4;
const LEGACY_MEMBER_READ_CONCURRENCY = 4;
const LEGACY_MEMBER_WRITE_CONCURRENCY = 4;
const FINGERPRINT = /^[a-f0-9]{32}$/u;
const CHECKSUM = /^[a-f0-9]{64}$/u;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const previews = new WeakMap();
const execute = promisify(execFile);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest();

function record(value, name) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`Invalid backup ${name}`);
  }
  return value;
}

function list(value, name) {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw new Error(`Invalid backup ${name} list`);
  return value;
}

function validateJson(value, depth = 0) {
  if (depth > 48) throw new Error('Backup metadata is nested too deeply');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const item of list(value, 'metadata')) validateJson(item, depth + 1);
    return;
  }
  for (const [key, item] of Object.entries(record(value, 'metadata'))) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid backup metadata key');
    validateJson(item, depth + 1);
  }
}

function parseJson(bytes) {
  let parsed;
  try {
    const source = UTF8.decode(bytes);
    parsed = JSON.parse(source);
    const token = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|[{}]/gu;
    const scopes = [];
    let match;
    while ((match = token.exec(source)) !== null) {
      if (match[0] === '{') scopes.push(new Set());
      else if (match[0] === '}') scopes.pop();
      else {
        let offset = token.lastIndex;
        while (' \n\r\t'.includes(source[offset] ?? '\u0000')) offset++;
        if (source[offset] !== ':') continue;
        const key = match[0].includes('\\') ? JSON.parse(match[0]) : match[0].slice(1, -1);
        const seen = scopes.at(-1);
        if (seen.has(key)) throw new Error('Duplicate JSON property');
        seen.add(key);
      }
    }
  } catch {
    throw new Error('Invalid backup JSON');
  }
  validateJson(parsed);
  return record(parsed, 'document');
}

function safeName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 512 &&
    !/[<>:"/\\|?*\x00-\x1f]/.test(name) && !/[. ]$/.test(name) &&
    !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name);
}

function bookMetadata(book, seenIds) {
  const { data: _data, ...metadata } = record(book, 'book');
  const { id, fileName, title } = metadata;
  if (typeof id !== 'string' || !id.length || id.length > 250 || /[\x00-\x1f]/.test(id) ||
      typeof title !== 'string' || title.length > 4096 || !safeName(fileName) || seenIds.has(id)) {
    throw new Error('Invalid backup book metadata or duplicate book ID');
  }
  if (metadata.cover && (typeof metadata.cover !== 'string' ||
      !/^data:image\/(?:jpeg|png|webp);base64,/.test(metadata.cover))) {
    throw new Error('Invalid backup book cover');
  }
  validateJson(metadata);
  seenIds.add(id);
  return metadata;
}

function bookBytes(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new Error('Invalid backup document bytes');
}

function checkDocument(book, bytes) {
  if (!bytes.length || bytes.length > MAX_BOOK_SIZE) throw new Error('Invalid backup document size');
  if (book.kind === 'text') {
    if (!supportedName.test(book.fileName) || documentKind(book.fileName) !== 'text') {
      throw new Error('Invalid backup text document file name');
    }
    return;
  }
  if (book.kind !== 'pdf' && book.kind !== undefined) throw new Error('Invalid backup document kind');
  const signature = bytes.subarray(0, 1029).indexOf('%PDF-');
  if (signature < 0) throw new Error('Invalid backup PDF file');
}

function readExactly(file, length, offset) {
  const bytes = Buffer.allocUnsafeSlow(length);
  let used = 0;
  while (used < length) {
    const count = fs.readSync(file, bytes, used, length - used, offset + used);
    if (!count) throw new Error('Truncated backup file');
    used += count;
  }
  return bytes;
}

function writeExactly(file, bytes) {
  let total = 0;
  while (total < bytes.length) {
    const count = fs.writeSync(file, bytes, total, bytes.length - total);
    if (!count) throw new Error('Incomplete backup write');
    total += count;
  }
}

function writeBackup(filePath, payload) {
  const { settings = {}, books = [] } = record(payload, 'payload');
  validateJson(record(settings, 'settings'));
  const seenIds = new Set();
  const documents = [];
  let documentSize = 0;
  const entries = list(books, 'books').map((book) => {
    const metadata = bookMetadata(book, seenIds);
    const bytes = bookBytes(book.data);
    checkDocument(metadata, bytes);
    documentSize += bytes.length;
    if (documentSize > MAX_BACKUP_SIZE) throw new Error('备份文件不能超过 512 MB');
    documents.push(bytes);
    metadata.size = bytes.length;
    return { metadata, sha256: sha256(bytes).toString('hex') };
  });

  const metadata = Buffer.from(JSON.stringify({ version: 1, settings, books: entries }), 'utf8');
  if (metadata.length > MAX_METADATA_SIZE || PREFIX_LENGTH + metadata.length + documentSize > MAX_BACKUP_SIZE) {
    throw new Error('备份文件超过大小上限');
  }
  const prefix = Buffer.alloc(PREFIX_LENGTH);
  MAGIC.copy(prefix);
  prefix.writeUInt32LE(metadata.length, MAGIC.length);
  sha256(metadata).copy(prefix, MAGIC.length + 4);

  const temporary = path.join(path.dirname(filePath), `.nova-backup-${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      writeExactly(fd, prefix);
      writeExactly(fd, metadata);
      for (const document of documents) writeExactly(fd, document);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function novaMetadataLength(prefix, size) {
  if (prefix.length !== PREFIX_LENGTH) throw new Error('Truncated backup file');
  const length = prefix.readUInt32LE(MAGIC.length);
  if (!length || length > MAX_METADATA_SIZE || PREFIX_LENGTH + length > size) {
    throw new Error('Invalid backup metadata length');
  }
  return length;
}

function parseNovaMetadata(prefix, bytes) {
  if (!sha256(bytes).equals(prefix.subarray(MAGIC.length + 4))) {
    throw new Error('Backup metadata failed the integrity check');
  }
  const { version, settings, books } = parseJson(bytes);
  if (version !== 1) throw new Error('Unsupported Nova backup version');
  record(settings, 'settings');
  return { settings, books: list(books, 'books') };
}

function novaBookEntry(entry, remaining, seenIds) {
  const { metadata, sha256: checksum } = record(entry, 'book entry');
  if (!metadata || Object.hasOwn(metadata, 'data')) throw new Error('Invalid backup book metadata');
  const book = bookMetadata(metadata, seenIds);
  const { size } = book;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_BOOK_SIZE || size > remaining ||
      typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) {
    throw new Error('Invalid backup book size or checksum');
  }
  return { book, checksum };
}

function verifyNovaBook(book, signature, actual, expected) {
  if (actual !== expected) throw new Error('Backup document failed the integrity check');
  checkDocument(book, signature);
}

function readNova(file, size) {
  const prefix = readExactly(file, PREFIX_LENGTH, 0);
  const length = novaMetadataLength(prefix, size);
  const { settings, books } = parseNovaMetadata(prefix, readExactly(file, length, PREFIX_LENGTH));
  const seenIds = new Set();
  let offset = PREFIX_LENGTH + length;
  const restored = books.map(entry => {
    const { book, checksum } = novaBookEntry(entry, size - offset, seenIds);
    const bytes = readExactly(file, book.size, offset);
    offset += book.size;
    verifyNovaBook(book, bytes, sha256(bytes).toString('hex'), checksum);
    return { ...book, data: bytes.buffer };
  });
  if (offset !== size) throw new Error('Unexpected data after the backup documents');
  return { format: 'nova', settings, books: restored, warnings: [] };
}

async function readNovaSnapshot(handle, prefix, size, includeBookData, signal) {
  if (size > MAX_BACKUP_SIZE) throw new Error('备份超出读取大小上限。');
  const length = novaMetadataLength(prefix, size);
  const metadata = await readRange(handle, PREFIX_LENGTH, length, signal);
  const { settings, books } = parseNovaMetadata(prefix, metadata);
  const archiveHash = createHash('sha256').update(prefix).update(metadata);
  const seenIds = new Set();
  const restored = [];
  let offset = PREFIX_LENGTH + length;
  const scratch = includeBookData ? null : Buffer.allocUnsafe(Math.min(size - offset, READ_CHUNK_BYTES));
  for (const entry of books) {
    const { book, checksum } = novaBookEntry(entry, size - offset, seenIds);
    const bytes = scratch ?? Buffer.allocUnsafeSlow(book.size);
    const hash = createHash('sha256');
    let signature;
    for (let used = 0; used < book.size;) {
      const count = Math.min(book.size - used, READ_CHUNK_BYTES);
      const chunk = scratch ? scratch.subarray(0, count) : bytes.subarray(used, used + count);
      await readInto(handle, offset + used, chunk, signal);
      hash.update(chunk);
      archiveHash.update(chunk);
      if (scratch && used === 0) signature = Buffer.from(chunk.subarray(0, 1029));
      used += count;
    }
    offset += book.size;
    verifyNovaBook(book, signature ?? bytes, hash.digest('hex'), checksum);
    restored.push(scratch ? book : { ...book, data: bytes.buffer });
  }
  if (offset !== size) throw new Error('Unexpected data after the backup documents');
  return {
    format: 'nova', version: 1, archiveSha256: archiveHash.digest('hex'), settings, books: restored, warnings: [],
    summary: { books: restored.length, bookmarks: restored.reduce((sum, item) => sum + (item.bookmarks?.length ?? 0), 0),
      corrections: 0, manual_tocs: 0, manual_toc_entries: 0, missing_books: 0, changed_books: 0 },
  };
}

function locateZipEnd(zip) {
  const limit = Math.max(0, zip.length - 65557);
  for (let index = zip.length - 22; index >= limit; index -= 1) {
    if (zip.readUInt32LE(index) === 0x06054b50 && index + 22 + zip.readUInt16LE(index + 20) === zip.length) {
      return index;
    }
  }
  throw new Error('Invalid legacy backup ZIP directory');
}

function indexLegacyZip(zip) {
  const end = locateZipEnd(zip);
  const total = zip.readUInt16LE(end + 10);
  const centralSize = zip.readUInt32LE(end + 12);
  const centralStart = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== total ||
      total > MAX_ITEMS + 1 || centralStart + centralSize !== end) {
    throw new Error('Unsupported legacy backup ZIP layout');
  }
  const entries = new Map();
  let index = centralStart;
  for (let count = 0; count < total; count += 1) {
    if (index + 46 > end || zip.readUInt32LE(index) !== 0x02014b50) {
      throw new Error('Invalid legacy backup ZIP entry');
    }
    const flags = zip.readUInt16LE(index + 8);
    const method = zip.readUInt16LE(index + 10);
    const checksum = zip.readUInt32LE(index + 16);
    const packedSize = zip.readUInt32LE(index + 20);
    const size = zip.readUInt32LE(index + 24);
    const nameSize = zip.readUInt16LE(index + 28);
    const attributes = zip.readUInt32LE(index + 38);
    const offset = zip.readUInt32LE(index + 42);
    const next = index + 46 + nameSize + zip.readUInt16LE(index + 30) + zip.readUInt16LE(index + 32);
    if (next > end || offset >= centralStart || zip.readUInt16LE(index + 34) !== 0 || zip.readUInt16LE(index + 30) !== 0 ||
        ![0, 0x8000].includes(attributes >>> 16 & 0xf000) || (attributes & 0x410) !== 0 ||
        (flags & ~0x080e) !== 0 || ![0, 8].includes(method)) {
      throw new Error('Invalid legacy backup ZIP bounds');
    }
    const name = UTF8.decode(zip.subarray(index + 46, index + 46 + nameSize));
    const key = name.toLowerCase();
    if (!(name === 'manifest.json' || category(name)) || entries.has(key) ||
        size > (name === 'manifest.json' ? MAX_MANIFEST_SIZE : MAX_LEGACY_FILE_SIZE)) {
      throw new Error('Invalid or duplicate legacy backup ZIP name');
    }
    entries.set(key, { name, flags, method, checksum, packedSize, size, offset, centralStart });
    index = next;
  }
  if (index !== end) throw new Error('Invalid legacy backup ZIP entry count');
  return entries;
}

function category(name) {
  if (name === 'state.json') return 'state';
  if (!isLegacyMetadataMember(name)) return undefined;
  return name.startsWith('pagecache/') ? 'correction' : 'manual_toc';
}

function readZipJson(zip, entry, name) {
  if (!entry || entry.name !== name || entry.offset + 30 > entry.centralStart ||
      !entry.size || zip.readUInt32LE(entry.offset) !== 0x04034b50) {
    throw new Error(`Invalid legacy backup member ${name}`);
  }
  const { offset } = entry;
  const nameSize = zip.readUInt16LE(offset + 26);
  const start = offset + 30 + nameSize + zip.readUInt16LE(offset + 28);
  const end = start + entry.packedSize;
  if (end > entry.centralStart || zip.readUInt16LE(offset + 28) !== 0 || zip.readUInt16LE(offset + 6) !== entry.flags ||
      zip.readUInt16LE(offset + 8) !== entry.method ||
      (!(entry.flags & 8) && (zip.readUInt32LE(offset + 14) !== entry.checksum ||
        zip.readUInt32LE(offset + 18) !== entry.packedSize || zip.readUInt32LE(offset + 22) !== entry.size)) ||
      UTF8.decode(zip.subarray(offset + 30, offset + 30 + nameSize)) !== name) {
    throw new Error(`Invalid legacy backup bounds for ${name}`);
  }
  const compressed = zip.subarray(start, end);
  const bytes = entry.method === 0 ? compressed : inflateRawSync(compressed, {
    maxOutputLength: entry.size,
    // Leave space to finish a small member without allocating another output block.
    chunkSize: Math.max(zlibConstants.Z_MIN_CHUNK, Math.min(256 * 1024, entry.size + 1)),
  });
  if (bytes.length !== entry.size || crc32(bytes) !== entry.checksum) {
    throw new Error(`Legacy backup member ${name} failed the integrity check`);
  }
  return { bytes, json: parseJson(bytes), start: offset, end };
}

function compatibleSettings(state) {
  const oldSettings = record(state.settings ?? {}, 'legacy settings');
  const settings = importLegacyAppearance(oldSettings);
  const listening = state.stats?.listening_seconds;
  if (Number.isFinite(listening) && listening > 0 && listening <= Number.MAX_SAFE_INTEGER / 1000) settings.listeningMs = listening * 1000;
  if (oldSettings.library_sort === 0 || oldSettings.library_sort === 1) settings.librarySort = oldSettings.library_sort === 1 ? 'title' : 'recent';
  const { volume, font_size: typeSize, line_spacing: spacing, rate, speed, layout, reader_view: view } = oldSettings;
  if (Number.isFinite(volume) && volume >= 0 && volume <= 100) settings.volume = volume / 100;
  if (Number.isFinite(typeSize) && typeSize >= 14 && typeSize <= 32) settings.typeSize = typeSize;
  if (Number.isInteger(spacing) && spacing >= 0 && spacing <= 2) settings.lineHeight = [1.5, 1.75, 2][spacing];
  else if (Number.isFinite(spacing) && spacing >= 1.35 && spacing <= 2.4) settings.lineHeight = spacing;
  for (const value of [rate, speed]) {
    const multiplier = value >= 50 ? value / 100 : value;
    if (Number.isFinite(multiplier) && multiplier >= 0.5 && multiplier <= 3) {
      settings.rate = multiplier;
      break;
    }
  }
  if (Number.isInteger(layout) && layout >= 0 && layout <= 2) settings.scanLayout = ['auto', 'single', 'spread'][layout];
  else if (['auto', 'single', 'double'].includes(layout)) settings.scanLayout = layout === 'double' ? 'spread' : layout;
  if (view === 0 || view === 1) settings.view = view === 0 ? 'text' : 'original';
  if (oldSettings.reader_compare === true) settings.view = 'compare';
  if (['rapid', 'windows'].includes(oldSettings.ocr_engine)) settings.detector = oldSettings.ocr_engine;
  if (typeof oldSettings.mixed_reading === 'boolean') settings.mixedReading = oldSettings.mixed_reading;
  if (['auto','en','fr','de','pt'].includes(oldSettings.foreign_language)) settings.mixedLanguage = oldSettings.foreign_language;
  if (typeof oldSettings.reader_navigation === 'boolean') settings.readerNavigation = oldSettings.reader_navigation;
  if ([0,.5,.75,1,1.25,1.5,2,3].includes(oldSettings.pdf_zoom)) settings.zoom = oldSettings.pdf_zoom;
  if (typeof oldSettings.trim_margins === 'boolean') settings.trimMargins = oldSettings.trim_margins;
  if (typeof oldSettings.follow === 'boolean') settings.follow = oldSettings.follow;
  const legacyRules = state.pronunciation && typeof state.pronunciation === 'object' && !Array.isArray(state.pronunciation)
    ? Object.entries(state.pronunciation) : oldSettings.pronunciation_rules;
  if (Array.isArray(legacyRules)) {
    settings.pronunciationRules = legacyRules.slice(0, MAX_ITEMS).flatMap(rule => {
      const [from, to] = Array.isArray(rule) ? rule : [rule?.from, rule?.to];
      return typeof from === 'string' && typeof to === 'string' && from && to && from.length <= 4096 && to.length <= 4096
        ? [{ from, to }] : [];
    });
  }
  return settings;
}

function legacyPositions(state, metadataByPath, bookSources) {
  const byPath = new Map();
  const validIndex = (value) => Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
  const position = (value) => validIndex(value) ? value : 0;
  for (const item of list(state.books ?? [], 'legacy books')) {
    const book = record(item, 'legacy book');
    const key = book.path.toLowerCase();
    if (byPath.has(key)) continue;
    const fileName = path.win32.basename(book.path);
    if (!safeName(fileName) || !supportedName.test(fileName)) continue;
    const title = typeof book.title === 'string' ? book.title.slice(0, 4096) : fileName;
    const source = bookSources.get(key);
    const playbackPage = position(book.page) + 1;
    const lastPage = validIndex(book.reader_position?.page) ? book.reader_position.page + 1 : playbackPage;
    byPath.set(key, {
      path: book.path, fileName, title, kind: documentKind(fileName),
      pageCount: Math.max(1, position(book.pages ?? book.page_count), lastPage, playbackPage),
      lastPage, playbackPage, sentenceIndex: position(book.segment), bookmarks: [],
      lastOpenedAt: Number.isFinite(book.last_opened) && book.last_opened > 0 ? Math.floor(book.last_opened * 1000) : 0,
      ...(Array.isArray(book.astra_annotations) ? { annotations: book.astra_annotations } : {}),
      ...(book.astra_shelf ? { favorite: book.astra_shelf.favorite === true, finished: book.astra_shelf.finished === true,
        collections: Array.isArray(book.astra_shelf.collections) ? book.astra_shelf.collections : [] } : {}),
      readerAnchor: book.reader_position?.anchor,
      playableAnchor: book.playback_position?.anchor,
      sourceState: source?.state ?? 'unverified', fingerprint: source?.fingerprint ?? null,
      ...(source?.state === 'changed' || source?.state === 'unverified' ? {} : metadataByPath.get(key)),
    });
  }
  for (const [index, item] of list(state.bookmarks ?? [], 'legacy bookmarks').entries()) {
    const bookmark = record(item, 'legacy bookmark');
    if (typeof bookmark.path !== 'string') continue;
    const book = byPath.get(bookmark.path.toLowerCase());
    if (!book || !validIndex(bookmark.page)) continue;
    const label = typeof bookmark.label === 'string' && bookmark.label ? bookmark.label : bookmark.excerpt;
    const line = bookmarkLine(bookmark.astra_line);
    book.bookmarks.push({
      id: sha256(`${bookmark.path.toLowerCase()}\u0000${index}`).toString('hex').slice(0, 24),
      page: bookmark.page + 1,
      segment: position(bookmark.segment),
      label: typeof label === 'string' ? label.slice(0, 1024) : '',
      ...(line && { line }),
      ...((bookmark.reader_anchor || bookmark.anchor) && { anchor: bookmark.reader_anchor || bookmark.anchor }),
    });
  }
  return [...byPath.values()];
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

function validateLegacyState(state) {
  for (const key of ['books', 'bookmarks']) {
    if (!Object.hasOwn(state, key)) continue;
    for (const item of list(state[key], key)) {
      if (typeof record(item, key).path !== 'string') throw new Error('书库记录缺少原文件路径。');
    }
  }
  if (Object.hasOwn(state, 'settings')) record(state.settings, 'settings');
}

function readTingye(zip, signal) {
  signal?.throwIfAborted();
  const entries = indexLegacyZip(zip);
  const manifestMember = readZipJson(zip, entries.get('manifest.json'), 'manifest.json');
  const manifest = manifestMember.json;
  const { manifest_sha256: manifestHash, ...body } = manifest;
  if (manifest.format !== 'tingye-user-backup' || manifest.format_version !== 1) {
    throw new Error('Unsupported legacy Tingye backup format');
  }
  if (!CHECKSUM.test(manifestHash) || sha256(canonicalJson(body)).toString('hex') !== manifestHash) {
    throw new Error('Legacy backup manifest failed the integrity check');
  }
  if (typeof manifest.created_utc !== 'string') throw new Error('Invalid legacy backup date');
  record(manifest.summary, 'legacy summary');
  for (const book of list(manifest.books, 'legacy manifest books')) {
    const row = record(book, 'legacy book');
    if (typeof row.path !== 'string' || typeof row.title !== 'string' ||
        (row.fingerprint_at_backup != null && !FINGERPRINT.test(row.fingerprint_at_backup))) {
      throw new Error('Invalid legacy backup book reference');
    }
  }
  const manifestEntries = list(manifest.entries, 'legacy manifest');
  const members = new Map();
  let metadataSize = 0;
  for (const raw of manifestEntries) {
    signal?.throwIfAborted();
    const { path: name, size, sha256: checksum, category: declared } = record(raw, 'legacy member');
    if (!category(name) || category(name) !== declared || members.has(name)) throw new Error('Invalid legacy backup category or duplicate entry');
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_LEGACY_FILE_SIZE || !CHECKSUM.test(checksum) ||
        metadataSize + size > MAX_LEGACY_TOTAL_SIZE || entries.get(name)?.size !== size) {
      throw new Error('Invalid legacy backup metadata size');
    }
    const member = readZipJson(zip, entries.get(name), name);
    member.contentHash = sha256(member.bytes);
    if (member.contentHash.toString('hex') !== checksum) {
      throw new Error(`Legacy backup member ${name} failed the integrity check`);
    }
    metadataSize += size;
    members.set(name, member);
  }
  if (!members.has('state.json') || members.size + 1 !== entries.size) throw new Error('Legacy ZIP members do not match the manifest');
  const ranges = [...members.values(), manifestMember].sort((a, b) => a.start - b.start);
  if (ranges.some((item, index) => index > 0 && ranges[index - 1].end > item.start)) throw new Error('Overlapping legacy ZIP member');
  validateLegacyState(members.get('state.json').json);
  return { manifest, members };
}

function projectLegacy(format, archiveSha256, { manifest, members }, bookSources) {
  const state = members.get('state.json').json;
  const metadata = collectLegacyMetadata(manifest, state, new Map([...members].map(([name, item]) => [name, item.json])));
  const legacyBooks = legacyPositions(state, metadata.byPath, bookSources);
  const warnings = [...metadata.warnings];
  if (state.settings?.voice) warnings.push('请在星读设置中重新选择适用的本机语音。');
  const summary = { books: legacyBooks.length, bookmarks: (state.bookmarks ?? []).length, corrections: 0,
    manual_tocs: 0, manual_toc_entries: 0, missing_books: 0, changed_books: 0, unverified_books: 0 };
  for (const [name, { json }] of members) {
    if (category(name) === 'correction') summary.corrections++;
    if (category(name) === 'manual_toc') {
      summary.manual_tocs++;
      if (Array.isArray(json.entries)) summary.manual_toc_entries += json.entries.length;
    }
  }
  for (const book of legacyBooks) {
    if (book.annotations?.length) summary.annotations = (summary.annotations || 0) + book.annotations.length;
    if (book.sourceState === 'missing') summary.missing_books++;
    if (book.sourceState === 'changed') summary.changed_books++;
    if (book.sourceState === 'unverified') summary.unverified_books++;
  }
  return {
    format, version: format === 'tingye' ? 1 : (state.schema ?? 1), archiveSha256, summary, settings: compatibleSettings(state),
    lastPath: typeof state.last_path === 'string' ? state.last_path : '', books: [], legacyBooks, warnings,
  };
}

function readBackup(filePath) {
  const file = fs.openSync(filePath, 'r');
  try {
    const { size } = fs.fstatSync(file);
    if (size < 4 || size > MAX_LEGACY_SIZE) throw new Error('Invalid backup file size');
    const magic = readExactly(file, Math.min(MAGIC.length, size), 0);
    if (magic.equals(MAGIC) && size <= MAX_BACKUP_SIZE) return readNova(file, size);
    if (magic.readUInt32LE(0) === 0x04034b50 && size <= MAX_LEGACY_SIZE) {
      const archive = readExactly(file, size, 0);
      const data = readTingye(archive);
      const references = new Map(data.manifest.books.map(book => [book.path.toLowerCase(), {
        fingerprint: book.fingerprint_at_backup, state: book.exists_at_backup === false ? 'missing' : 'available',
      }]));
      return projectLegacy('tingye', sha256(archive).toString('hex'), data, references);
    }
    throw new Error('Unsupported backup file format');
  } finally {
    fs.closeSync(file);
  }
}

async function sourceReferences(state, declared, signal) {
  const baselines = new Map();
  const ambiguous = new Set();
  for (const item of declared ?? []) {
    const key = item.path.toLowerCase();
    const previous = baselines.get(key);
    const next = item.fingerprint_at_backup ?? null;
    if (previous !== undefined && previous !== next) ambiguous.add(key);
    baselines.set(key, next);
  }
  const references = new Map();
  const establish = declared === undefined;
  const probes = [];
  for (const item of state.books ?? []) {
    signal?.throwIfAborted();
    const key = item.path.toLowerCase();
    if (references.has(key)) continue;
    // Preserve the first path and insertion order even if checks finish out of order.
    references.set(key, undefined);
    const baseline = !ambiguous.has(key) && baselines.get(key) || null;
    probes.push(probeLegacySource(item.path, baseline, establish).then(probe => {
      references.set(key, { state: probe.state, fingerprint: baseline ?? (establish ? probe.currentFingerprint : null) });
    }));
    if (probes.length === LEGACY_SOURCE_PROBE_CONCURRENCY) {
      await Promise.all(probes);
      probes.length = 0;
    }
  }
  await Promise.all(probes);
  signal?.throwIfAborted();
  return references;
}

function snapshotTingye(archive, signal) {
  const data = readTingye(archive, signal);
  return { ...data, digest: sha256(archive).toString('hex') };
}

function membersDigest(members) {
  const fingerprint = createHash('sha256');
  for (const name of [...members.keys()].sort()) fingerprint.update(name).update('\u0000').update(members.get(name).contentHash);
  return fingerprint.digest('hex');
}

async function readLegacyDirectory(directory, signal, cached) {
  signal?.throwIfAborted();
  const { filename: root } = await realLocation(directory, 'directory');
  const members = new Map();
  let total = 0;
  let reused = 0;
  async function append(names) {
    for (let start = 0; start < names.length;) {
      signal?.throwIfAborted();
      const available = MAX_ITEMS - members.size;
      if (!available) throw new Error('旧书库的阅读数据记录过多。');
      const remaining = MAX_LEGACY_TOTAL_SIZE - total;
      // Reserve each reader its full per-file limit before starting a group.
      const slots = Math.max(1, Math.floor(remaining / MAX_LEGACY_FILE_SIZE));
      const batch = names.slice(start, start + Math.min(available, slots, LEGACY_MEMBER_READ_CONCURRENCY));
      const limit = Math.min(MAX_LEGACY_FILE_SIZE, remaining);
      const reads = await Promise.allSettled(batch.map(name => readStableFile(path.join(root, name), limit, signal)));
      for (const [index, read] of reads.entries()) {
        if (read.status === 'rejected') throw read.reason;
        const bytes = read.value;
        const name = batch[index];
        const previous = cached?.members.get(name);
        if (previous && bytes.equals(previous.bytes)) {
          members.set(name, previous);
          reused++;
        } else {
          members.set(name, { bytes, json: parseJson(bytes), contentHash: sha256(bytes) });
        }
        total += bytes.length;
      }
      start += batch.length;
    }
  }
  async function namesAt(relative) {
    signal?.throwIfAborted();
    try {
      const { filename } = await realLocation(path.join(root, relative), 'directory');
      return (await files.readdir(filename)).sort();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  await append(['state.json']);
  validateLegacyState(members.get('state.json').json);
  for (const area of ['bookindex', 'pagecache']) {
    for (const book of (await namesAt(area)).filter(value => FINGERPRINT.test(value))) {
      const directory = area + '/' + book;
      const names = await namesAt(directory);
      await append(names.map(name => directory + '/' + name).filter(category));
    }
  }
  const digest = cached && reused === members.size && reused === cached.members.size ? cached.digest : membersDigest(members);
  const state = members.get('state.json').json;
  let knownBooks;
  const markerFile = path.join(root, '.astra-profile.json');
  const markerBytes = await readStableFile(markerFile, MAX_MANIFEST_SIZE, signal).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (markerBytes) {
    const marker = parseJson(markerBytes);
    if (marker.version !== 1 || !['legacy-directory', 'tingye'].includes(marker.importedFrom) ||
        marker.metadataSha256 !== digest || !Array.isArray(marker.sourceFingerprints) ||
        marker.sourceFingerprints.length !== (state.books ?? []).length ||
        marker.sourceFingerprints.some(value => value !== null && (typeof value !== 'string' || !FINGERPRINT.test(value)))) {
      throw new Error('此恢复资料的书籍指纹记录已变更或损坏。');
    }
    knownBooks = (state.books ?? []).map((book, index) => ({ path: book.path, fingerprint_at_backup: marker.sourceFingerprints[index] }));
  }
  return { members, digest, knownBooks };
}

function remember(snapshot, origin, references, state) {
  const sourceFingerprints = (state.books ?? []).map(book => references.get(book.path.toLowerCase())?.fingerprint ?? null);
  previews.set(snapshot, { origin: localPath(origin), format: snapshot.format, digest: snapshot.archiveSha256, sourceFingerprints });
}

async function inspectLegacyDirectory(directory, { signal } = {}) {
  const data = await readLegacyDirectory(directory, signal);
  const state = data.members.get('state.json').json;
  const sources = await sourceReferences(state, data.knownBooks, signal);
  signal?.throwIfAborted();
  data.manifest = { books: (state.books ?? []).map(book => {
    const source = sources.get(book.path.toLowerCase());
    return { path: book.path, fingerprint_at_backup: source.fingerprint, exists_at_backup: source.state !== 'missing' };
  }) };
  const snapshot = projectLegacy('legacy-directory', data.digest, data, sources);
  remember(snapshot, directory, sources, state);
  return snapshot;
}

async function writeBackupFromLegacyDirectory(filename, snapshot, { signal } = {}) {
  signal?.throwIfAborted();
  const preview = previews.get(snapshot);
  if (preview?.format !== 'legacy-directory') throw new Error('请先预览原版资料目录。');
  const data = await readLegacyDirectory(preview.origin, signal);
  if (data.digest !== preview.digest) throw new Error('原资料已更改，请重新预览后备份。');
  const state = data.members.get('state.json').json;
  const references = await sourceReferences(state, data.knownBooks, signal);
  const books = (state.books ?? []).map(book => {
    const source = references.get(book.path.toLowerCase());
    return { path: book.path, title: typeof book.title === 'string' ? book.title : path.basename(book.path),
      status: { available: 'unchanged', missing: 'missing', changed: 'changed', unverified: 'not_checked' }[source.state],
      exists_at_backup: source.state === 'available', fingerprint_at_backup: source.fingerprint ?? null,
      current_fingerprint: source.fingerprint ?? null };
  });
  data.manifest = { books };
  const { summary } = projectLegacy('legacy-directory', data.digest, data, references);
  const members = [...data.members].map(([name, member]) => ({ name, category: category(name), bytes: member.bytes }));
  await writeArchiveFile(filename, packLegacyMembers(members, books, summary), {
    signal,
    beforeCommit: async () => {
      if ((await readLegacyDirectory(preview.origin, signal, data)).digest !== preview.digest) throw new Error('原资料已更改，请重新预览后备份。');
    },
  });
  return { summary, omitted: {} };
}

async function inspectBackup(filename, { signal, includeBookData = true } = {}) {
  signal?.throwIfAborted();
  const contents = await withStableFile(filename, async (handle, { size }) => {
    if (size > BigInt(MAX_LEGACY_SIZE)) throw new Error('文件超出读取大小上限。');
    const length = Number(size);
    const prefix = await readRange(handle, 0, Math.min(PREFIX_LENGTH, length), signal);
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC)) {
      return { bytes: await readRange(handle, 0, length, signal) };
    }
    try {
      return { snapshot: await readNovaSnapshot(handle, prefix, length, includeBookData, signal) };
    } catch (error) {
      // Check the file identity before reporting a content error from a changing archive.
      signal?.throwIfAborted();
      return { error };
    }
  });
  signal?.throwIfAborted();
  if (contents.error) throw contents.error;
  if (contents.snapshot) return contents.snapshot;
  const { bytes } = contents;
  const data = snapshotTingye(bytes, signal);
  const state = data.members.get('state.json').json;
  const references = await sourceReferences(state, data.manifest.books, signal);
  signal?.throwIfAborted();
  const snapshot = projectLegacy('tingye', data.digest, data, references);
  remember(snapshot, filename, references, state);
  return snapshot;
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function nested(candidate, root) {
  const partial = path.relative(pathKey(root), pathKey(candidate));
  return partial === '' || (!path.isAbsolute(partial) && partial !== '..' && !partial.startsWith(`..${path.sep}`));
}

async function readTarget(target) {
  try {
    const { stat } = await realLocation(target, 'directory');
    if ((await files.readdir(target)).length) throw new Error('恢复目录已有文件，请选择空目录或新目录。');
    return stat;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // A dangling link is still an occupied target.
    const entry = await files.lstat(target).catch(problem => {
      if (problem.code === 'ENOENT') return null;
      throw problem;
    });
    if (entry) throw error;
    return null;
  }
}

async function ensureEmptyVolume(target) {
  if (process.platform !== 'win32') return;
  const command = '[IO.DriveInfo]::new([IO.Path]::GetPathRoot($env:ASTRA_BACKUP_VOLUME_PATH)).DriveFormat';
  const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, timeout: 10_000, env: { ...process.env, ASTRA_BACKUP_VOLUME_PATH: target },
  });
  if (!['NTFS', 'REFS'].includes(stdout.trim().toUpperCase())) throw new Error('此磁盘上的已有空目录不可恢复，请选择新的恢复目录。');
}

async function clearOwnedStage(stage, identity) {
  if (!identity) return;
  const current = await realLocation(stage, 'directory').catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!current) return;
  if (!sameIdentity(identity, current.stat)) throw new Error('暂存目录已被其他进程替换，临时资料已保留。');
  await files.rm(current.filename, { recursive: true, force: false });
}

async function writeDataFile(filename, bytes) {
  const file = await files.open(filename, 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function recoveryTarget(snapshot, target, { activeDirectory, signal } = {}) {
  signal?.throwIfAborted();
  const preview = previews.get(snapshot);
  const directory = localPath(target);
  if (!preview || !directory) throw new Error('请先预览有效备份并选择本地恢复目录。');
  for (const protectedRoot of [localPath(activeDirectory), preview.format === 'legacy-directory' ? preview.origin : null].filter(Boolean)) {
    if (nested(directory, protectedRoot) || nested(protectedRoot, directory)) throw new Error('请选择与当前资料分开的恢复目录。');
  }
  const parent = path.dirname(directory);
  await realLocation(parent, 'directory');
  const previous = await readTarget(directory);
  if (previous) await ensureEmptyVolume(directory);
  signal?.throwIfAborted();
  return { preview, directory, previous, parent };
}

async function checkRecoveryTarget(snapshot, target, options) {
  const { directory, previous } = await recoveryTarget(snapshot, target, options);
  return { directory, existing: Boolean(previous) };
}

async function stableArchiveDigest(filename, signal) {
  signal?.throwIfAborted();
  return withStableFile(filename, async (handle, { size }) => {
    if (size > BigInt(MAX_LEGACY_SIZE)) throw new Error('文件超出读取大小上限。');
    const length = Number(size);
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, length));
    const hash = createHash('sha256');
    for (let offset = 0; offset < length;) {
      const bytes = buffer.subarray(0, Math.min(buffer.length, length - offset));
      await readInto(handle, offset, bytes, signal);
      hash.update(bytes);
      offset += bytes.length;
    }
    return hash.digest('hex');
  });
}

async function stageRecoveryMembers(stage, members, signal) {
  const pending = [];
  async function writeMember(name, bytes) {
    signal?.throwIfAborted();
    const out = path.join(stage, name);
    const parent = path.dirname(out);
    await files.mkdir(parent, { recursive: true });
    await realLocation(parent, 'directory');
    signal?.throwIfAborted();
    await writeDataFile(out, bytes);
  }
  async function finishBatch() {
    // The batch owns the staging handles until all writes and closes settle.
    const results = await Promise.allSettled(pending);
    pending.length = 0;
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  for (const [name, { bytes }] of members) {
    pending.push(writeMember(name, bytes));
    if (pending.length === LEGACY_MEMBER_WRITE_CONCURRENCY) await finishBatch();
  }
  if (pending.length) await finishBatch();
}

async function restoreReadingData(snapshot, target, { activeDirectory, profileMarker = false, signal } = {}) {
  const { preview, directory, previous, parent } = await recoveryTarget(snapshot, target, { activeDirectory, signal });
  const changedMessage = '原资料已更改，请重新预览后恢复。';
  const reread = cached => preview.format === 'tingye'
    ? readStableFile(preview.origin, MAX_LEGACY_SIZE, signal).then(bytes => snapshotTingye(bytes, signal))
    : readLegacyDirectory(preview.origin, signal, cached);
  const data = await reread();
  if (data.digest !== preview.digest) throw new Error(changedMessage);

  const stage = await files.mkdtemp(path.join(parent, '.astra-restore-'));
  let stageIdentity;
  let heldEmpty;
  let committed = false;
  try {
    stageIdentity = (await realLocation(stage, 'directory')).stat;
    await stageRecoveryMembers(stage, data.members, signal);
    if (profileMarker) await writeDataFile(path.join(stage, '.astra-profile.json'), JSON.stringify({
      version: 1, importedFrom: preview.format, archiveSha256: preview.digest,
      metadataSha256: membersDigest(data.members), sourceFingerprints: preview.sourceFingerprints,
    }) + '\n');
    if (preview.format === 'tingye') {
      if ((await stableArchiveDigest(preview.origin, signal)) !== preview.digest) {
        // Keep the existing validation errors for a changed or damaged archive.
        await reread();
        throw new Error(changedMessage);
      }
    } else if ((await reread(data)).digest !== preview.digest) throw new Error(changedMessage);
    signal?.throwIfAborted();
    const finalTarget = await readTarget(directory);
    if (Boolean(previous) !== Boolean(finalTarget) || (previous && !sameIdentity(previous, finalTarget))) {
      throw new Error('恢复目录已被其他程序更改，请重新选择。');
    }
    if (previous) {
      heldEmpty = path.join(parent, `.astra-empty-${randomUUID()}`);
      await files.rename(directory, heldEmpty);
      const held = await readTarget(heldEmpty);
      if (!held || !sameIdentity(previous, held)) throw new Error('恢复目录已被其他程序更改，请重新选择。');
    }
    if (await readTarget(directory)) throw new Error('恢复目录已被其他程序使用，请重新选择。');
    signal?.throwIfAborted();
    await files.rename(stage, directory);
    committed = true;
    if (heldEmpty) await files.rmdir(heldEmpty).catch(() => {});
    return { directory, summary: snapshot.summary };
  } catch (error) {
    if (heldEmpty) {
      try {
        await files.lstat(heldEmpty);
        if (!(await readTarget(directory))) await files.rename(heldEmpty, directory);
      } catch {}
    }
    throw error;
  } finally {
    if (!committed) await clearOwnedStage(stage, stageIdentity);
  }
}

module.exports = { writeBackup, readBackup, inspectBackup, inspectLegacyDirectory, checkRecoveryTarget, restoreReadingData, writeBackupFromLegacyDirectory };
