const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { crc32, deflateRawSync } = require('node:zlib');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { localPath, realLocation } = require('./legacy-files.cjs');
const { exportLegacyAppearance } = require('./legacy-metadata.cjs');
const { supportedName } = require('./supported-documents.cjs');

const execute = promisify(execFile);

const mib = 1024 * 1024;
const maxMembers = 10_000;
const sourceLookupConcurrency = 8;
const maxMemberSize = 16 * mib;
const maxMetadataSize = 64 * mib;
const catalogLayouts = ['auto', 'single', 'double'];
const correctionCacheVersion = 'tingye-reader-2.0.5-rapidocr-1.4.4';
const legacyFingerprint = /^[a-f0-9]{32}$/u;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const numberIn = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const index = (value, fallback = 0) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';

// Original manifests hash recursively sorted compact JSON encoded as UTF-8.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

// Optional ASTRA extension for the visible line inside a long sentence.
// Keep old readers compatible and never copy arbitrary input properties.
function bookmarkLine(value) {
  if (!Number.isSafeInteger(value?.offset) || value.offset < 0 || !Number.isFinite(value.y)) return;
  const line = { offset: value.offset, y: value.y };
  if (numberIn(value.typeSize, 14, 32)) line.typeSize = value.typeSize;
  return line;
}

function buildSettings(settings) {
  const old = exportLegacyAppearance(settings);
  if (['recent', 'title'].includes(settings.librarySort)) old.library_sort = settings.librarySort === 'title' ? 1 : 0;
  if (numberIn(settings.volume, 0, 1)) old.volume = Math.round(settings.volume * 100);
  const font = settings.typeSize ?? settings.fontSize;
  if (numberIn(font, 14, 32)) old.font_size = font;
  const legacyLineSpacing = [1.5, 1.75, 2];
  if (Number.isFinite(settings.lineHeight)) {
    old.line_spacing = legacyLineSpacing.reduce((nearest, value, index) =>
      Math.abs(settings.lineHeight - value) < Math.abs(settings.lineHeight - legacyLineSpacing[nearest]) ? index : nearest, 0);
  }
  if (['text', 'original', 'compare'].includes(settings.view)) {
    old.reader_view = settings.view === 'original' ? 1 : 0;
    old.reader_compare = settings.view === 'compare';
  }
  if (numberIn(settings.rate, 0.5, 3)) old.rate = old.speed = settings.rate;
  if (typeof settings.follow === 'boolean') old.follow = settings.follow;
  if (typeof settings.mixedReading === 'boolean') old.mixed_reading = settings.mixedReading;
  const foreignLanguage = typeof settings.mixedLanguage === 'string' && settings.mixedLanguage.split('-')[0];
  if (['auto','en','fr','de','pt'].includes(foreignLanguage)) old.foreign_language = foreignLanguage;
  if (typeof settings.readerNavigation === 'boolean') old.reader_navigation = settings.readerNavigation;
  if ([0,.5,.75,1,1.25,1.5,2,3].includes(settings.zoom)) old.pdf_zoom = settings.zoom;
  old.trim_margins = (settings.omitFurniture ?? settings.trimMargins) === true;
  const selectedLayout = settings.scanLayout === 'spread' ? 'double' : settings.scanLayout;
  const layout = catalogLayouts.indexOf(selectedLayout);
  old.layout = layout < 0 ? 0 : layout;
  old.ocr_engine = settings.detector === 'windows' ? 'windows' : 'rapid';
  const rules = settings.pronunciationRules;
  if (Array.isArray(rules)) {
    old.pronunciation_rules = rules.slice(0, maxMembers).flatMap(rule => {
      if (typeof rule?.from !== 'string' || !rule.from || typeof rule.to !== 'string') return [];
      if (rule.from.length > 4096 || rule.to.length > 4096) throw new Error('发音替换规则超过旧版备份长度。');
      if (!rule.to || ['__proto__', 'constructor', 'prototype'].includes(rule.from)) return [];
      return [[rule.from, rule.to]];
    });
  }
  return old;
}

function isSourcePath(value) {
  return typeof value === 'string' && value.length <= 32768 && !/[\u0000-\u001f]/u.test(value) &&
    /^(?:[A-Z]:[\\/]|\\\\[^\\]+\\[^\\]+\\|\/)/iu.test(value) && supportedName.test(value);
}

function flattenOutline(nodes) {
  const entries = [];
  function visit(layer, level) {
    for (const item of layer) {
      if (!item || level > 6 || !index(item.page) || !text(item.title, 4096).trim()) return false;
      const chapterLevel = Number.isInteger(item.level) && item.level >= 1 && item.level <= 6 ? item.level : level;
      if (entries.length >= maxMembers) return false;
      entries.push([chapterLevel, text(item.title, 4096), item.page]);
      if (Array.isArray(item.children) && !visit(item.children, chapterLevel + 1)) return false;
    }
    return true;
  }
  return visit(nodes, 1) ? entries : [];
}

function correctionMember(fingerprint, page, settings) {
  const values = [correctionCacheVersion, page - 1, settings.trim_margins, catalogLayouts[settings.layout], settings.ocr_engine];
  const input = '[' + values.map(value => JSON.stringify(value)).join(', ') + ']';
  return `pagecache/${fingerprint}/${sha256(input).slice(0, 24)}.correction.json`;
}

function legacyCorrection(value, { page }) {
  const body = { text: value.text, active: value.active !== false, page: page - 1 };
  if (Number.isFinite(value.savedAt) && value.savedAt >= 0) body.saved_at = value.savedAt >= 1e12 ? value.savedAt / 1000 : value.savedAt;
  if (Array.isArray(value.history)) {
    body.history = value.history.filter(item => typeof item === 'string').slice(0, 12).reverse().map(text => ({ text }));
  }
  return body;
}

function metadataWriter() {
  const members = [];
  let total = 0;
  function append(name, category, value) {
    const bytes = Buffer.from(canonicalJson(value), 'utf8');
    total += bytes.length;
    if (bytes.length > maxMemberSize || total > maxMetadataSize || members.length >= maxMembers) {
      throw new Error('阅读元数据超出旧版备份大小上限。');
    }
    members.push({ name, bytes, category });
  }
  return { members, append };
}

// Standard single-disk ZIP using DEFLATE and an ASCII/UTF-8 member-name whitelist.
function zipMetadata(files) {
  const local = [];
  const central = [];
  let offset = 0;
  let centralSize = 0;
  for (const { name, bytes } of files) {
    const filename = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(bytes);
    const member = Buffer.alloc(30);
    member.writeUInt32LE(0x04034b50);
    member.writeUInt16LE(20, 4);
    member.writeUInt16LE(0x0800, 6);
    member.writeUInt16LE(8, 8);
    member.writeUInt16LE(33, 12);
    member.writeUInt32LE(crc32(bytes), 14);
    member.writeUInt32LE(packed.length, 18);
    member.writeUInt32LE(bytes.length, 22);
    member.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(0x0314, 4);
    member.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(0x81800000, 38);
    entry.writeUInt32LE(offset, 42);
    local.push(member, filename, packed);
    central.push(entry, filename);
    offset += member.length + filename.length + packed.length;
    centralSize += entry.length + filename.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end], offset + centralSize + end.length);
}

function packLegacyMembers(members, books, summary, now = new Date()) {
  const entries = members.map(({ name, category, bytes }) => ({ category, path: name, sha256: sha256(bytes), size: bytes.length }));
  const manifest = { books, created_utc: now.toISOString().replace(/Z$/u, '+00:00'), entries,
    format: 'tingye-user-backup', format_version: 1, summary };
  const manifestMember = Buffer.from(canonicalJson({ ...manifest, manifest_sha256: sha256(canonicalJson(manifest)) }));
  if (manifestMember.length > 16 * mib) throw new Error('备份清单超出大小上限。');
  return zipMetadata([...members, { name: 'manifest.json', bytes: manifestMember }]);
}

/** Resolve source ids only in the main process. The resolver can provide a verified legacy fingerprint. */
async function encodeLegacyBackup(payload, { resolveSource, now = new Date(), signal } = {}) {
  signal?.throwIfAborted();
  if (!payload || typeof payload !== 'object' || typeof resolveSource !== 'function') throw new TypeError('需要本机书架快照及原文件登记。');
  const list = payload.books ?? [];
  if (!Array.isArray(list) || list.length > maxMembers) throw new Error('旧版书架记录数量无效。');
  const settings = buildSettings(payload.settings ?? {});
  const omitted = { protectedBooks: 0, unregisteredBooks: 0, corrections: 0, outlines: 0 };
  const resolved = [];
  const fingerprints = new Map();
  const paths = new Set();

  for (let offset = 0; offset < list.length; offset += sourceLookupConcurrency) {
    signal?.throwIfAborted();
    const batch = list.slice(offset, offset + sourceLookupConcurrency);
    const lookups = await Promise.allSettled(Array.from(batch, async book => {
      signal?.throwIfAborted();
      if (book?.protected || book?.encrypted || book?.protectedByPassword || book?.sessionOnly) return { book, protectedBook: true };
      const source = typeof book?.source === 'string' && book.source ? await resolveSource(book.source) : null;
      return { book, source };
    }));
    for (const lookup of lookups) {
      if (lookup.status === 'rejected') throw lookup.reason;
      signal?.throwIfAborted();
      const { book, source, protectedBook } = lookup.value;
      if (protectedBook) {
        omitted.protectedBooks++;
        continue;
      }
      if (!isSourcePath(source?.path) || paths.has(source.path.toLowerCase())) {
        omitted.unregisteredBooks++;
        continue;
      }
      paths.add(source.path.toLowerCase());
      const fingerprint = typeof source.legacyFingerprint === 'string' &&
        legacyFingerprint.test(source.legacyFingerprint) ? source.legacyFingerprint : null;
      if (fingerprint) fingerprints.set(fingerprint, (fingerprints.get(fingerprint) ?? 0) + 1);
      resolved.push({ book, source, fingerprint });
    }
  }

  const bookmarks = [];
  const books = [];
  const manifestBooks = [];
  const exports = [];
  const summary = { bookmarks: 0, books: 0, changed_books: 0, corrections: 0, manual_toc_entries: 0, manual_tocs: 0, missing_books: 0 };
  for (const { book, source, fingerprint: candidate } of resolved) {
    signal?.throwIfAborted();
    const fingerprint = fingerprints.get(candidate) === 1 ? candidate : null;
    const latest = Math.max(1, index(book.lastPage, 1));
    const playing = Math.max(1, index(book.playbackPage, latest));
    const title = text(book.title, 4096) || path.win32.basename(source.path).replace(/\.[^.]+$/u, '');
    const legacyBook = { path: source.path, title, page: playing - 1, segment: index(book.sentenceIndex), pages: index(book.pageCount) };
    if (playing !== latest || book.readerAnchor) legacyBook.reader_position = { page: latest - 1 };
    if (book.readerAnchor) legacyBook.reader_position.anchor = book.readerAnchor;
    if (book.playableAnchor) legacyBook.playback_position = { page: playing - 1, anchor: book.playableAnchor };
    if (Number.isFinite(book.lastOpenedAt) && book.lastOpenedAt >= 0) legacyBook.last_opened = book.lastOpenedAt / 1000;
    // Optional extension fields are ignored by older readers, like missing fields in pre-2.15 backups.
    if (Array.isArray(book.annotations) && book.annotations.length) {
      legacyBook.astra_annotations = book.annotations;
      summary.annotations = (summary.annotations || 0) + book.annotations.length;
    }
    if (book.favorite || book.finished || book.collections?.length) {
      legacyBook.astra_shelf = { favorite: !!book.favorite, finished: !!book.finished,
        collections: Array.isArray(book.collections) ? book.collections : [] };
    }
    books.push(legacyBook);

    const status = { available: 'unchanged', changed: 'changed', missing: 'missing' }[source.state] || 'not_checked';
    if (status === 'changed') summary.changed_books++;
    if (status === 'missing') summary.missing_books++;
    manifestBooks.push({ path: source.path, title, status, exists_at_backup: status !== 'missing',
      fingerprint_at_backup: fingerprint, current_fingerprint: status === 'unchanged' ? fingerprint : null });

    for (const bookmark of Array.isArray(book.bookmarks) ? book.bookmarks : []) {
      if (!index(bookmark?.page)) continue;
      if (bookmarks.length >= maxMembers) throw new Error('书签数量超出旧版备份上限。');
      const row = { path: source.path, page: bookmark.page - 1, segment: index(bookmark.segment), label: text(bookmark.label, 1024) };
      if (bookmark.anchor) row.reader_anchor = bookmark.anchor;
      const line = bookmarkLine(bookmark.line);
      if (line) row.astra_line = line;
      bookmarks.push(row);
    }

    for (const [key, value] of Object.entries(book.corrections ?? {})) {
      const page = Number(key);
      if (!fingerprint || !index(page) || typeof value?.text !== 'string') { omitted.corrections++; continue; }
      const name = correctionMember(fingerprint, page, settings);
      exports.push([name, 'correction', legacyCorrection(value, { page })]);
      summary.corrections++;
    }
    if (Array.isArray(book.manualOutline) && book.manualOutline.length) {
      const entries = fingerprint ? flattenOutline(book.manualOutline) : [];
      if (!entries.length) { omitted.outlines++; continue; }
      exports.push([`bookindex/${fingerprint}/manual.json`, 'manual_toc', { version: 1, fingerprint, entries }]);
      summary.manual_tocs++;
      summary.manual_toc_entries += entries.length;
    }
  }
  summary.books = books.length;
  summary.bookmarks = bookmarks.length;
  const { members, append } = metadataWriter();
  append('state.json', 'state', { schema: 3, last_path: books[0]?.path ?? '', books, bookmarks, settings,
    ...(settings.pronunciation_rules?.length && { pronunciation: Object.fromEntries(settings.pronunciation_rules) }),
    stats: { listening_seconds: Number.isFinite(payload.settings?.listeningMs) ? Math.max(0, Math.floor(payload.settings.listeningMs / 1000)) : 0 } });
  const names = new Set();
  for (const [name, category, value] of exports) {
    if (names.has(name)) throw new Error('旧版备份元数据记录重复。');
    names.add(name);
    append(name, category, value);
  }
  return { bytes: packLegacyMembers(members, manifestBooks, summary, now), summary, omitted };
}

async function writeArchiveFile(file, bytes, { beforeCommit, signal } = {}) {
  signal?.throwIfAborted();
  file = localPath(file);
  if (!file || !/\.tingyebackup$/iu.test(file)) throw new Error('请选择 .tingyebackup 保存位置。');
  await realLocation(path.dirname(file), 'directory');
  const temporary = path.join(path.dirname(file), `.astra-backup-${randomUUID()}.tmp`);
  let handle;
  let created = false;
  try {
    const existing = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (existing) throw new Error('备份文件已存在，请选择新文件名。');
    handle = await fs.open(temporary, 'wx', 0o600);
    created = true;
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await beforeCommit?.();
    await realLocation(path.dirname(file), 'directory');
    signal?.throwIfAborted();
    try {
      await fs.link(temporary, file);
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'ENOTSUP', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
      const command = '[IO.File]::Move($env:ASTRA_BACKUP_STAGE, $env:ASTRA_BACKUP_OUTPUT)';
      await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true, timeout: 10_000,
        env: { ...process.env, ASTRA_BACKUP_STAGE: temporary, ASTRA_BACKUP_OUTPUT: file },
      });
      created = false;
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (created) await fs.unlink(temporary).catch(() => {});
  }
}

async function writeLegacyBackup(file, payload, options) {
  const { bytes, summary, omitted } = await encodeLegacyBackup(payload, options);
  await writeArchiveFile(file, bytes, { signal: options?.signal });
  return { summary, omitted };
}

module.exports = { encodeLegacyBackup, writeLegacyBackup, packLegacyMembers, writeArchiveFile, bookmarkLine };
