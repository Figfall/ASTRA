'use strict';

const test = require('node:test');
const { createHash, randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const { realpathSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { registerSources } = require('../desktop/sources.cjs');

async function workspace(t) {
  const base = realpathSync.native(path.join(__dirname, '..'));
  const root = await fs.mkdtemp(path.join(base, '.source-registry-test-'));
  const profile = path.join(root, 'profile');
  const open = () => registerSources({ handle() {} }, { userData: profile });
  t.after(async () => {
    assert.equal(realpathSync.native(root), root);
    assert.equal(path.dirname(root), base);
    assert(path.basename(root).startsWith('.source-registry-test-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, filename: path.join(profile, 'sources.json'), open };
}

test('re-registering a known source leaves unrelated historical paths untouched', async t => {
  const { root, filename, open } = await workspace(t);
  const book = path.join(root, 'book.txt');
  await fs.writeFile(book, 'The existing book.');
  const first = await open().register(book);
  const records = JSON.parse(await fs.readFile(filename, 'utf8'));
  const historical = path.join(root, 'historical.txt');
  records.sources.unshift({ ...records.sources[0],
    id: '00000000-0000-4000-8000-000000000000', path: historical, name: 'historical.txt', inode: '0',
  });
  await fs.writeFile(filename, JSON.stringify(records));

  const service = open();
  assert.equal((await service.status(first.id)).state, 'available');
  const normalize = path.normalize;
  const calls = [];
  t.mock.method(path, 'normalize', value => {
    if (value === historical) calls.push(value);
    return normalize(value);
  });
  assert.deepEqual(await service.register(book), first);
  assert.deepEqual(await service.registerLegacy(book), first);
  assert.deepEqual(calls, []);
});

test('source indexing follows successful rebinds and preserves hard-link identity', async t => {
  const { root, filename, open } = await workspace(t);
  const book = path.join(root, 'book.txt');
  const link = path.join(root, 'linked.txt');
  const moved = path.join(root, 'moved.txt');
  const service = open();
  await fs.writeFile(book, 'The existing book.');
  const same = await Promise.all([service.register(book), service.register(book)]);
  assert.deepEqual(same[0], same[1]);
  const first = same[0];
  await fs.link(book, link);
  assert.equal((await service.register(link)).id, first.id);
  assert.equal(await service.resolveRegisteredPath(first.id), book);

  await fs.rename(book, moved);
  const rename = fs.rename;
  const failed = t.mock.method(fs, 'rename', (from, to) => {
    if (to === filename) return Promise.reject(Object.assign(new Error('Fixture write failure'), { code: 'EACCES' }));
    return rename(from, to);
  });
  await assert.rejects(service.register(moved, first.id), error => error.state === 'unavailable');
  failed.mock.restore();
  assert.equal(await service.resolveRegisteredPath(first.id), book);

  assert.equal((await service.register(moved, first.id)).id, first.id);
  assert.equal(await service.resolveRegisteredPath(first.id), moved);
  await fs.writeFile(book, 'A different book.');
  const replacement = await service.register(book);
  assert.notEqual(replacement.id, first.id);
  assert.deepEqual(await service.register(book), replacement);
  assert.equal((await open().status(first.id)).state, 'available');
});

test('a registered legacy placeholder becomes the same available source record', async t => {
  const { root, open } = await workspace(t);
  const book = path.join(root, 'missing.txt');
  const service = open();
  const placeholder = await service.registerLegacy(book, { state: 'missing' });
  assert.equal((await service.status(placeholder.id)).state, 'missing');

  await fs.writeFile(book, 'Restored source.');
  const source = await service.register(book);
  assert.equal(source.id, placeholder.id);
  assert.equal((await service.status(source.id)).state, 'available');
  assert.deepEqual(await service.registerLegacy(book), source);
});

test('batch shelf status returns ordered source states with the existing validation', async t => {
  const { root, filename } = await workspace(t);
  const handlers = new Map();
  const service = registerSources({ handle: (key, handler) => handlers.set(key, handler) }, {
    userData: path.dirname(filename),
  });
  const current = path.join(root, 'working.txt');
  const revised = path.join(root, 'revised.txt');
  await fs.writeFile(current, 'Working source.');
  await fs.writeFile(revised, 'Original bytes.');
  const available = await service.register(current);
  const changed = await service.register(revised);
  const missing = await service.registerLegacy(path.join(root, 'missing.txt'), { state: 'missing' });
  await fs.appendFile(revised, ' Changed.');
  const handler = handlers.get('astra:source-statuses');
  assert.equal(typeof handler, 'function');
  assert.deepEqual(await handler({}, [changed.id, 'bad id', available.id, missing.id, changed.id]),
    ['changed', 'unknown', 'available', 'missing', 'changed']);
  await assert.rejects(handler({}, Array(257).fill(available.id)), { state: 'unavailable' });
});

test('linked files transfer a verified larger range and reject oversized requests or changes', async t => {
  const { root, open } = await workspace(t);
  const file = path.join(root, 'larger.txt');
  const original = new Uint8Array(6 * 1024 * 1024).fill(17);
  await fs.writeFile(file, original);
  const service = open();
  const entry = await service.register(file);
  const { revision } = await service.status(entry.id, { revision: true });
  const read = (offset, length) => service.read({ id: entry.id, offset, length, revision });
  const bytes = await read(0, original.length);
  assert.deepEqual(bytes, original);
  assert.equal(bytes.buffer.byteLength, original.length);
  assert.deepEqual(await read(original.length - 2, 6), new Uint8Array([17, 17]));
  await assert.rejects(read(0, 8 * 1024 * 1024 + 1), { state: 'unavailable' });
  await fs.appendFile(file, 'Changed.');
  await assert.rejects(read(0, original.length), { state: 'changed' });
});

test('a persisted duplicate source path is rejected without repairing or rewriting the registry', async t => {
  const { root, filename, open } = await workspace(t);
  const book = path.join(root, 'book.txt');
  await fs.writeFile(book, 'The original text.');
  await open().register(book);
  const data = JSON.parse(await fs.readFile(filename, 'utf8'));
  data.sources.push({ ...data.sources[0], id: '00000000-0000-4000-8000-000000000000' });
  const invalid = JSON.stringify(data);
  await fs.writeFile(filename, invalid);

  await assert.rejects(open().register(book), { state: 'unavailable', message: '无法读取原文件记录，现有记录已保留。' });
  assert.equal(await fs.readFile(filename, 'utf8'), invalid);
});

test('source registration hashes short reads in order and rejects an incomplete file without saving it', async t => {
  const { root, filename, open } = await workspace(t);
  const service = open();
  const smallPath = path.join(root, 'small.txt');
  const largePath = path.join(root, 'large.txt');
  const interrupted = path.join(root, 'interrupted.txt');
  const small = randomBytes(522197);
  const large = randomBytes(2 * 1024 * 1024 + 177);
  await Promise.all([fs.writeFile(smallPath, small), fs.writeFile(largePath, large), fs.writeFile(interrupted, large)]);
  const originalOpen = fs.open;
  t.mock.method(fs, 'open', async (file, ...options) => {
    const handle = await originalOpen(file, ...options);
    if (![smallPath, largePath, interrupted].includes(file)) return handle;
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (buffer, offset, length, position) => {
      if (file === interrupted && position >= 1024 * 1024) return { bytesRead: 0, buffer };
      return read(buffer, offset, Math.min(length, 129023), position);
    });
    return handle;
  });
  for (const [file, original] of [[smallPath, small], [largePath, large]]) {
    const registration = await service.register(file);
    const status = await service.status(registration.id, { revision: true });
    assert.equal(status.revision, createHash('sha256').update(original).digest('hex'));
  }
  const previous = await fs.readFile(filename, 'utf8');
  await assert.rejects(service.register(interrupted), { state: 'changed' });
  assert.equal(await fs.readFile(filename, 'utf8'), previous);
});

test('来源登记首读短暂失败后可原进程重试，单批访问只读取一次登记文件', async t => {
  const { root, filename, open } = await workspace(t);
  const file = path.join(root, 'first.txt');
  await fs.writeFile(file, 'books');
  const first = await open().register(file);
  const original = await fs.readFile(filename, 'utf8');
  const handlers = new Map();
  const service = registerSources({ handle: (key, handler) => handlers.set(key, handler) }, {
    userData: path.dirname(filename),
  });
  const readFile = fs.readFile;
  let attempts = 0;
  t.mock.method(fs, 'readFile', async (name, ...args) => {
    if (name === filename && ++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return readFile(name, ...args);
  });
  const ids = ['bad id', ...Array(255).fill(first.id)];
  const statuses = handlers.get('astra:source-statuses');
  assert.deepEqual(await statuses({}, ids), ['unknown', ...Array(255).fill(undefined)]);
  assert.equal(attempts, 1);
  const [status, bytes, entry] = await Promise.all([
    service.status(first.id), service.read({ id: first.id, offset: 0, length: 5 }), service.register(file),
  ]);
  assert.equal(attempts, 2);
  assert.equal(status.state, 'available');
  assert.equal(new TextDecoder().decode(bytes), 'books');
  assert.deepEqual(entry, first);
  assert.equal(await readFile(filename, 'utf8'), original);
});

test('登记文件持续损坏时不覆盖，外部恢复原文件后重新使用原 ID', async t => {
  const { root, filename, open } = await workspace(t);
  const file = path.join(root, 'first.txt');
  await fs.writeFile(file, 'books');
  const first = await open().register(file);
  const original = await fs.readFile(filename, 'utf8');
  await fs.writeFile(filename, 'broken');
  const service = open();
  await assert.rejects(service.register(file), { state: 'unavailable' });
  assert.match((await service.registerBatch([file]))[0].error, /保留/u);
  assert.equal(await fs.readFile(filename, 'utf8'), 'broken');
  await fs.writeFile(filename, original);
  assert.deepEqual(await service.register(file), first);
});
