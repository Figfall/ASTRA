const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { realpathSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { inspectBackup, inspectLegacyDirectory, restoreReadingData, writeBackup, writeBackupFromLegacyDirectory } = require('../desktop/user-backup.cjs');
const { encodeLegacyBackup, packLegacyMembers } = require('../desktop/legacy-backup-export.cjs');

async function fixture(t) {
  const base = realpathSync.native(path.join(__dirname, '..'));
  const root = await fs.mkdtemp(path.join(base, '.backup-references-test-'));
  t.after(async () => {
    assert.equal(realpathSync.native(root), root);
    assert.equal(path.dirname(root), base);
    assert(path.basename(root).startsWith('.backup-references-test-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const bookPaths = [];
  for (let index = 0; index < 10; index++) {
    const filename = path.join(root, `Chapter-${index}.txt`);
    bookPaths.push(filename);
    await fs.writeFile(filename, `Chapter ${index} source text`);
  }
  const missing = path.join(root, 'missing.txt');
  const directory = path.join(root, 'directory.txt');
  await fs.mkdir(directory);
  const books = bookPaths.map((filename, index) => ({ path: filename, page: index }));
  books.splice(1, 0, { path: bookPaths[0].toUpperCase(), page: 99 });
  books.push({ path: missing }, { path: directory });
  await fs.writeFile(path.join(root, 'state.json'), JSON.stringify({ schema: 3, books }));
  return { root, bookPaths, missing, directory };
}

test('legacy preview probes distinct book files concurrently and preserves order and states', async t => {
  const { root, bookPaths, missing, directory } = await fixture(t);
  const targets = new Set(bookPaths);
  const open = fs.open;
  const probed = [];
  let current = 0;
  let peak = 0;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (!targets.has(file)) return open(file, ...args);
    probed.push(file);
    current++;
    peak = Math.max(peak, current);
    try {
      await delay(8);
      return await open(file, ...args);
    } finally {
      current--;
    }
  });

  const result = await inspectLegacyDirectory(root);
  assert(peak > 1 && peak <= 4, `Expected up to four concurrent source probes, got ${peak}`);
  assert.deepEqual(probed.slice().sort(), bookPaths.slice().sort());
  assert.deepEqual(result.legacyBooks.map(book => book.path), [...bookPaths, missing, directory]);
  assert.equal(result.legacyBooks[0].playbackPage, 1);
  assert(result.legacyBooks.slice(0, 10).every(book => book.sourceState === 'available' && /^[a-f0-9]{32}$/u.test(book.fingerprint)));
  assert.deepEqual(result.legacyBooks.slice(-2).map(book => book.sourceState), ['missing', 'unverified']);
});

test('cancelling legacy preview stops before any later group of book probes', async t => {
  const { root, bookPaths } = await fixture(t);
  const targets = new Set(bookPaths);
  const controller = new AbortController();
  const reason = new Error('Stop preview');
  const open = fs.open;
  const probed = [];
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (!targets.has(file)) return open(file, ...args);
    probed.push(file);
    controller.abort(reason);
    return open(file, ...args);
  });
  await assert.rejects(inspectLegacyDirectory(root, { signal: controller.signal }), error => error === reason);
  assert(probed.length > 0 && probed.length <= 4);
  assert(probed.every(file => bookPaths.slice(0, 4).includes(file)));
});

test('legacy backup round trip preserves source fingerprints and distinguishes changed and missing books', async t => {
  const { root, bookPaths, missing, directory } = await fixture(t);
  const filename = path.join(root, 'library.tingyebackup');
  const preview = await inspectLegacyDirectory(root);
  const { summary } = await writeBackupFromLegacyDirectory(filename, preview);
  assert.equal(summary.books, bookPaths.length + 2);

  await fs.writeFile(bookPaths[2], 'Changed source text');
  const snapshot = await inspectBackup(filename);
  assert.deepEqual(snapshot.legacyBooks.map(book => book.path), [...bookPaths, missing, directory]);
  assert.equal(snapshot.legacyBooks[0].sourceState, 'available');
  assert.equal(snapshot.legacyBooks[2].sourceState, 'changed');
  assert.equal(snapshot.legacyBooks[2].fingerprint, preview.legacyBooks[2].fingerprint);
  assert.equal(snapshot.summary.missing_books, 1);
  assert.equal(snapshot.summary.changed_books, 1);
  assert.equal(snapshot.legacyBooks.at(-1).sourceState, 'unverified');
});

test('Nova preview verifies the whole archive using bounded buffers and retains book metadata', async t => {
  const { root } = await fixture(t);
  const filename = path.join(root, 'library.novabackup');
  const pdf = Buffer.alloc(6 * 1024 * 1024, 80);
  pdf.write('%PDF-1.7');
  const text = Buffer.from('星读双语文档\nA text file');
  const books = [
    { id: 'pdf', fileName: 'scan.pdf', title: '原页', kind: 'pdf', data: pdf, bookmarks: [3, 8] },
    { id: 'text', fileName: 'study.txt', title: '正文', kind: 'text', data: text },
  ];
  writeBackup(filename, { settings: { view: 'original' }, books });
  const archive = await fs.readFile(filename);
  const open = fs.open;
  const offered = [];
  const controller = new AbortController();
  const reason = new Error('Stop backup preview');
  let cancel = false;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file !== filename) return handle;
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (buffer, ...readArgs) => {
      const result = await read(buffer, ...readArgs);
      if (Buffer.isBuffer(buffer)) {
        offered.push(buffer.byteLength);
        if (cancel && buffer.byteLength > 1024) controller.abort(reason);
      }
      return result;
    });
    return handle;
  });

  const preview = await inspectBackup(filename, { includeBookData: false });
  assert.equal(preview.archiveSha256, createHash('sha256').update(archive).digest('hex'));
  assert(offered.length > 1 && Math.max(...offered) <= 4 * 1024 * 1024);
  assert.deepEqual(preview.books, books.map(({ data, ...book }) => ({ ...book, size: data.length })));
  const snapshot = await inspectBackup(filename);
  assert.deepEqual(snapshot.summary, preview.summary);
  assert.deepEqual(snapshot.settings, preview.settings);
  assert.deepEqual(snapshot.books.map(book => Buffer.from(book.data)), [pdf, text]);
  assert.equal(snapshot.books[1].data.byteLength, text.length);
  assert.equal(snapshot.archiveSha256, preview.archiveSha256);
  new Uint8Array(snapshot.books[0].data).fill(0);
  assert.deepEqual(Buffer.from(snapshot.books[1].data), text);
  cancel = true;
  await assert.rejects(inspectBackup(filename, { includeBookData: false, signal: controller.signal }), error => error === reason);
  cancel = false;
  archive[archive.length - 1] ^= 1;
  await fs.writeFile(filename, archive);
  await assert.rejects(inspectBackup(filename, { includeBookData: false }), /Backup document failed the integrity check/u);
});

test('old library reads a bounded group of corrections and reports errors in member order', async t => {
  const { root } = await fixture(t);
  const relative = path.join('pagecache', 'a'.repeat(32));
  const directory = path.join(root, relative);
  await fs.mkdir(directory, { recursive: true });
  const names = Array.from({ length: 7 }, (_, i) => i.toString(16).padStart(24, '0') + '.correction.json');
  const bytes = Buffer.from('{"text":"手工校对的文本。","active":true}');
  await Promise.all(names.map(name => fs.writeFile(path.join(directory, name), bytes)));

  const originalOpen = fs.open;
  let active = 0;
  let peak = 0;
  let phase = 'preview';
  const opened = [];
  const stop = new AbortController();
  const reason = new Error('Stop reading correction files');
  t.mock.method(fs, 'open', async (filename, ...args) => {
    if (path.dirname(filename) !== directory) return originalOpen(filename, ...args);
    const name = path.basename(filename);
    opened.push(name);
    active++;
    peak = Math.max(peak, active);
    try {
      if (phase === 'cancel') stop.abort(reason);
      // Deliberately finish some earlier names after their successors.
      await delay(name === names[0] ? 13 : 2);
      return await originalOpen(filename, ...args);
    } finally {
      active--;
    }
  });

  const first = await inspectLegacyDirectory(root);
  assert.equal(first.summary.corrections, names.length);
  assert(peak > 1 && peak <= 4, 'Expected at most four parallel correction file reads');
  const digest = createHash('sha256');
  const members = new Map([['state.json', await fs.readFile(path.join(root, 'state.json'))],
    ...names.map(name => [path.join(relative, name).replaceAll(path.sep, '/'), bytes])]);
  for (const name of [...members.keys()].sort()) {
    digest.update(name).update('\u0000').update(createHash('sha256').update(members.get(name)).digest());
  }
  assert.equal(first.archiveSha256, digest.digest('hex'));

  phase = 'cancel';
  opened.length = 0;
  await assert.rejects(inspectLegacyDirectory(root, { signal: stop.signal }), error => error === reason);
  assert(opened.length > 0 && opened.every(name => names.slice(0, 4).includes(name)));

  phase = 'failure';
  await fs.writeFile(path.join(directory, names[0]), '{');
  await fs.unlink(path.join(directory, names[1]));
  await fs.mkdir(path.join(directory, names[1]));
  await assert.rejects(inspectLegacyDirectory(root), { message: 'Invalid backup JSON' });
});

test('legacy restore rejects an archive replaced after staging and keeps the target untouched', async t => {
  const { root } = await fixture(t);
  const filename = path.join(root, 'original.tingyebackup');
  const target = path.join(root, 'restored');
  const state = Buffer.from('{"schema":3,"books":[]}');
  const pack = day => packLegacyMembers([{ name: 'state.json', category: 'state', bytes: state }],
    [], { books: 0 }, new Date(Date.UTC(2020, 6, day)));
  await fs.writeFile(filename, pack(1));
  const snapshot = await inspectBackup(filename);
  const originalOpen = fs.open;
  let replaced = false;
  t.mock.method(fs, 'open', async (file, ...options) => {
    if (path.basename(file) === '.astra-profile.json') {
      await fs.writeFile(filename, pack(2));
      replaced = true;
    }
    return originalOpen(file, ...options);
  });
  await assert.rejects(restoreReadingData(snapshot, target, { profileMarker: true }),
    { message: '原资料已更改，请重新预览后恢复。' });
  assert(replaced);
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  assert(!(await fs.readdir(root)).some(name => name.startsWith('.astra-restore-')));
});

test('backup rejects a new correction added after the other directory files were checked', async t => {
  const { root } = await fixture(t);
  const destination = path.join(root, 'library.tingyebackup');
  const corrections = path.join(root, 'pagecache', 'f'.repeat(32));
  await fs.mkdir(corrections, { recursive: true });
  await fs.writeFile(path.join(corrections, '0'.repeat(24) + '.correction.json'), '{"text":"已核对"}');
  const snapshot = await inspectLegacyDirectory(root);
  const originalOpen = fs.open;
  let changed = false;
  t.mock.method(fs, 'open', async (file, ...options) => {
    if (path.dirname(file) === root && /^\.astra-backup-.*\.tmp$/u.test(path.basename(file))) {
      await fs.writeFile(path.join(corrections, '1'.repeat(24) + '.correction.json'), '{"text":"校验后新增"}');
      changed = true;
    }
    return originalOpen(file, ...options);
  });
  await assert.rejects(writeBackupFromLegacyDirectory(destination, snapshot),
    { message: '原资料已更改，请重新预览后备份。' });
  assert(changed);
  await assert.rejects(fs.lstat(destination), { code: 'ENOENT' });
  assert(!(await fs.readdir(root)).some(name => name.startsWith('.astra-backup-')));
});

test('restore overlaps staged flushes and waits for every handle before cleaning a failed batch', async t => {
  const { root } = await fixture(t);
  const filename = path.join(root, 'library.tingyebackup');
  const target = path.join(root, 'restored');
  const members = [{ name: 'state.json', category: 'state', bytes: Buffer.from('{"schema":3,"books":[]}') }];
  for (let idx = 1; idx <= 6; idx++) {
    members.push({ name: 'pagecache/' + '6'.repeat(32) + '/' + String(idx).padStart(24, '0') + '.correction.json',
      category: 'correction', bytes: Buffer.from('{"text":"校对文字 ' + idx + '"}') });
  }
  await fs.writeFile(filename, packLegacyMembers(members, [], { books: 0 }));
  const snapshot = await inspectBackup(filename);
  const primeError = new Error('The first staged file could not be flushed');
  const originalOpen = fs.open;
  const originalRemove = fs.rm;
  const overlapping = Promise.withResolvers();
  const timeout = new AbortController();
  let active = 0;
  let peak = 0;
  let cleaned = false;
  const opened = [];
  const inStage = file => path.relative(root, file).split(path.sep)[0].startsWith('.astra-restore-');
  t.mock.method(fs, 'open', async (file, ...options) => {
    const handle = await originalOpen(file, ...options);
    if (!inStage(file)) return handle;
    const basename = path.basename(file);
    opened.push(basename);
    active++;
    peak = Math.max(peak, active);
    const sync = handle.sync.bind(handle);
    const close = handle.close.bind(handle);
    handle.sync = async () => {
      if (basename === 'state.json') {
        await Promise.race([overlapping.promise, delay(250, undefined, { signal: timeout.signal })]);
        timeout.abort();
        throw primeError;
      }
      overlapping.resolve();
      await delay(12);
      return sync();
    };
    handle.close = async () => { try { await close(); } finally { active--; } };
    return handle;
  });
  t.mock.method(fs, 'rm', async (dir, options) => {
    if (inStage(dir)) {
      assert.equal(active, 0);
      cleaned = true;
    }
    return originalRemove(dir, options);
  });
  await assert.rejects(restoreReadingData(snapshot, target), error => error === primeError);
  assert(peak > 1 && peak <= 4, 'Expected bounded overlapping writes');
  assert(cleaned);
  assert(opened.every(name => members.slice(0, 4).some(member => path.basename(member.name) === name)));
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  assert(!(await fs.readdir(root)).some(name => name.startsWith('.astra-restore-')));
});

test('backup source lookups settle a failed group and report its earliest error', async () => {
  const books = Array.from({ length: 12 }, (_, index) => ({ source: String(index) }));
  const firstError = new Error('The first source lookup failed');
  const laterError = new Error('A later source completed with an error first');
  const peer = Promise.withResolvers();
  const timer = new AbortController();
  const started = [];
  let active = 0;
  const resolveSource = async source => {
    started.push(source);
    active++;
    try {
      if (source === '0') {
        await Promise.race([peer.promise, delay(250, undefined, { signal: timer.signal })]);
        timer.abort();
        throw firstError;
      }
      if (source === '1') {
        peer.resolve();
        throw laterError;
      }
      await delay(12);
      return null;
    } finally {
      active--;
    }
  };
  await assert.rejects(encodeLegacyBackup({ books }, { resolveSource }), error => error === firstError);
  assert.equal(active, 0);
  assert.deepEqual(started, books.slice(0, 8).map(book => book.source));
});


test('重排书签在完整备份和恢复后保留句内行位置，旧书签仍可读', async t => {
  const { root, bookPaths } = await fixture(t);
  const { recoveredBook } = await import('../renderer/library.mjs');
  const expected = { offset: 128, y: -8.75, typeSize: 20 };
  const bookmarks = [
    { page: 1, segment: 3, label: '同一句的第五行', line: { ...expected, extra: 'omit' } },
    { page: 1, segment: 4, label: '无行锚点' },
    { page: 1, segment: 5, line: { offset: -1, y: 42 } },
  ];
  const { bytes } = await encodeLegacyBackup({books:[{ source:'src', pageCount:1, bookmarks }]},
    { resolveSource:async () => ({ path:bookPaths[0], state:'available' }) });
  const file = path.join(root, 'lines.tingyebackup');
  await fs.writeFile(file, bytes);
  const preview = await inspectBackup(file);
  const target = path.join(root, 'line-restore');
  await restoreReadingData(preview, target, { profileMarker:true });
  const book = recoveredBook((await inspectLegacyDirectory(target)).legacyBooks[0]);
  assert.equal(book.bookmarks.length, 3);
  assert.deepEqual(book.bookmarks[0].line, expected);
  assert.equal(book.bookmarks[0].segment, 3);
  assert.equal(book.bookmarks[1].line, undefined);
  assert.equal(book.bookmarks[2].line, undefined);
});

test('旧目录中的书签行锚点只接受有效的数字字段', async t => {
  const { root, bookPaths } = await fixture(t);
  const source = bookPaths[0];
  const lines = [{ offset:0, y:0, typeSize:18, payload:1 }, {offset:1, y:'8'}, {offset:1.1, y:0}, {offset:-1, y:0}];
  await fs.writeFile(path.join(root,'state.json'), JSON.stringify({ schema:3, books:[{ path:source, page:0 }],
    bookmarks: lines.map((astra_line, segment) => ({ path:source, page:0, segment, astra_line })) }));
  const [book] = (await inspectLegacyDirectory(root)).legacyBooks;
  assert.deepEqual(book.bookmarks.map(mark => mark.line), [{offset:0, y:0, typeSize:18}, undefined, undefined, undefined]);
});
