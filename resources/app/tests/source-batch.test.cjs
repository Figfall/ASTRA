'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { registerSources } = require('../desktop/sources.cjs');

async function fixture(t) {
  const base = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(path.join(base, 'astra-source-batch-'));
  t.after(async () => {
    assert.equal(await fs.realpath(root), root);
    assert.equal(path.dirname(root), base);
    assert(path.basename(root).startsWith('astra-source-batch-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'profile');
  const registry = path.join(profile, 'sources.json');
  const handlers = new Map();
  const open = () => registerSources({ handle: (name, fn) => handlers.set(name, fn) }, { userData: profile });
  const service = open();
  const make = async name => {
    const file = path.join(root, name);
    await fs.writeFile(file, '内容 ' + name);
    return file;
  };
  return { root, profile, registry, handlers, open, service, make };
}

test('登记按原顺序隔离失败，共享硬链接和重复路径，只替换一次磁盘记录', async t => {
  const { root, registry, handlers, open, service, make } = await fixture(t);
  const a = await make('a.txt'), b = await make('b.epub');
  const link = path.join(root, 'a-link.txt');
  await fs.link(a, link);
  const batch = handlers.get('astra:source-register-batch');
  const rename = fs.rename;
  let writes = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === registry) writes++;
    return rename(from, to);
  });
  const missing = path.join(root, 'missing.txt');
  const results = await batch({}, [a, null, missing, link, b, a, 'relative.txt', path.join(root, 'book.exe')]);
  assert.equal(writes, 1);
  assert.equal(results.length, 8);
  assert.deepEqual(results[0], results[3]);
  assert.deepEqual(results[0], results[5]);
  assert.deepEqual(Object.keys(results[0].entry).sort(), ['id', 'name', 'size']);
  assert.equal(results[0].entry.name, 'a.txt');
  assert.equal(results[4].entry.name, 'b.epub');
  for (const index of [1, 2, 6, 7]) {
    assert.equal(typeof results[index].error, 'string');
    assert.equal(results[index].entry, undefined);
  }
  const known = await service.registerBatch([b, a, link]);
  assert.deepEqual(known, [results[4], results[0], results[0]]);
  assert.equal(writes, 1);
  const { sources } = JSON.parse(await fs.readFile(registry, 'utf8'));
  assert.equal(sources.length, 2);
  const fresh = open();
  const id = results[4].entry.id;
  const { revision } = await fresh.status(id, { revision: true });
  const original = await fs.readFile(b);
  assert.equal(revision, createHash('sha256').update(original).digest('hex'));
  assert.deepEqual(await fresh.read({ id, revision, offset: 0, length: original.length }), new Uint8Array(original));
});

test('写入失败时路径、占位符和新 ID 均未发布，保留旧文件与原来的单项错误', async t => {
  const { root, registry, profile, service, open, make } = await fixture(t);
  const original = await make('original.txt');
  const moved = path.join(root, 'new-location.txt');
  const old = await service.register(original);
  const stable = await make('same.txt');
  const known = await service.register(stable);
  const placeholder = await service.registerLegacy(path.join(root, 'restored.txt'), { state: 'missing' });
  const restored = await make('restored.txt'), extra = await make('extra.epub');
  await fs.rename(original, moved);
  const before = await fs.readFile(registry, 'utf8');
  const rename = fs.rename;
  let stagedId, snapshot;
  const badWrite = t.mock.method(fs, 'rename', async (from, to) => {
    if (to !== registry) return rename(from, to);
    const { sources } = JSON.parse(await fs.readFile(from, 'utf8'));
    stagedId = sources.find(item => item.path === extra).id;
    snapshot = [await service.resolveRegisteredPath(old.id), (await service.status(placeholder.id)).state,
      (await service.status(stagedId)).state];
    throw Object.assign(new Error('fixture failure'), { code: 'EACCES' });
  });
  const failed = await service.registerBatch([moved, restored, extra, stable, null]);
  badWrite.mock.restore();
  assert.deepEqual(snapshot, [original, 'missing', 'unknown']);
  for (const result of failed.slice(0, 3)) {
    assert.match(result.error, /无法保存/u);
    assert.equal(result.entry, undefined);
  }
  assert.deepEqual(failed[3].entry, known);
  assert.match(failed[4].error, /本机文件/u);
  assert.equal(await fs.readFile(registry, 'utf8'), before);
  assert.deepEqual(await fs.readdir(profile), ['sources.json']);
  assert.equal(await service.resolveRegisteredPath(old.id), original);
  assert.equal((await service.status(placeholder.id)).state, 'missing');
  assert.equal((await service.status(stagedId)).state, 'unknown');
  const retried = await service.registerBatch([moved, restored, extra]);
  assert.equal(retried[0].entry.id, old.id);
  assert.equal(retried[1].entry.id, placeholder.id);
  assert.notEqual(retried[2].entry.id, stagedId);
  assert.equal(await open().resolveRegisteredPath(old.id), moved);
});

test('与普通登记、旧版来源和后续批次串行，批次之间保留全部成功记录', async t => {
  const { registry, service, make } = await fixture(t);
  const files = await Promise.all(Array.from({ length: 17 }, (_, i) => make('第' + i + '册.txt')));
  const [first, known, legacy, last] = await Promise.all([
    service.registerBatch(files.slice(0, 16)), service.register(files[15]),
    service.registerLegacy(files[0]), service.registerBatch([files[1], files[16]]),
  ]);
  assert.equal(first.length, 16);
  assert.deepEqual(known, first[15].entry);
  assert.deepEqual(legacy, first[0].entry);
  assert.deepEqual(last[0], first[1]);
  assert.equal(last[1].entry.name, path.basename(files[16]));
  assert.equal(JSON.parse(await fs.readFile(registry, 'utf8')).sources.length, 17);
  await assert.rejects(service.register(files[1], known.id), /另一条书架记录/u);
});

test('校验不完整读取和旧版指纹，失败项不影响其他文件', async t => {
  const { root, service, registry, make } = await fixture(t);
  const legacy = await service.registerLegacy(path.join(root, 'legacy.txt'), {
    state: 'missing', expectedFingerprint: '0'.repeat(32),
  });
  const old = await make('legacy.txt');
  const partial = await make('partial.txt');
  const ok = await make('ok.txt');
  const open = fs.open;
  t.mock.method(fs, 'open', async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === partial) t.mock.method(handle, 'read', async buffer => ({ bytesRead: 0, buffer }));
    return handle;
  });
  const results = await service.registerBatch([partial, old, ok]);
  assert.match(results[0].error, /变更/u);
  assert.match(results[1].error, /指纹/u);
  assert.equal((await service.status(legacy.id)).state, 'missing');
  assert.equal((await service.status(results[2].entry.id)).state, 'available');
  assert.equal(JSON.parse(await fs.readFile(registry, 'utf8')).sources.length, 2);
});

test('拒绝超大请求，损坏的来源库不会被覆盖', async t => {
  const { profile, registry, service, make } = await fixture(t);
  const file = await make('a.txt');
  await assert.rejects(service.registerBatch(Array(17).fill(file)), /16/u);
  await assert.rejects(service.registerBatch(file), /16/u);
  assert.deepEqual(await service.registerBatch([]), []);
  await fs.mkdir(profile);
  await fs.writeFile(registry, 'broken');
  const result = await service.registerBatch([file, file]);
  assert.equal(result.length, 2);
  assert.ok(result.every(item => !item.entry && /无法读取/u.test(item.error)));
  assert.equal(await fs.readFile(registry, 'utf8'), 'broken');
});

test('预加载桥仅使用 Electron 提供的原生 File 路径，保留错误位置并限制单批长度', async () => {
  const preload = await fs.readFile(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
  const native = {}, synthetic = {};
  let api;
  const calls = [];
  vm.runInNewContext(preload, {
    require(module) {
      assert.equal(module, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
        ipcRenderer: { invoke: (name, items) => { calls.push([name, Array.from(items)]); } },
        webUtils: { getPathForFile(item) {
          if (item === native) return 'native.epub';
          if (item === synthetic) return '';
          throw new TypeError('Expected a File');
        } },
      };
    },
  });
  await api.registerDocuments([native, 'injected.txt', { path: 'forged.pdf' }, synthetic]);
  await assert.rejects(api.registerDocuments(Array(17).fill(native)), /16/u);
  assert.deepEqual(calls, [['astra:source-register-batch', ['native.epub', null, null, null]]]);
});
