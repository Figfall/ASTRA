import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { zipSync, strToU8 } from '../node_modules/fflate/esm/index.mjs';
import { archiveEntryName, registerArchiveSources, safeBasename } from '../desktop/archive-sources.cjs';
import { registerSources } from '../desktop/sources.cjs';

const require = createRequire(import.meta.url);
const iconv = require('iconv-lite');

async function workspace() {
  const root = await fs.mkdtemp(path.join(process.cwd(), '.archive-sources-test-'));
  const handlers = {};
  const ipc = { handle: (channel, handler) => { handlers[channel] = handler; } };
  const sources = registerSources(ipc, { userData: root });
  sources.userData = root;
  return { root, sources };
}

test('ZIP 合集安全展开、稳定去重并拒绝路径穿越', async () => {
  const { root, sources } = await workspace();
  try {
    const archive = path.join(root, 'collection.zip');
    await fs.writeFile(archive, zipSync({
      '书籍/章节.txt': strToU8('第一章正文'),
      'book.epub': strToU8('epub placeholder'),
      '../escape.txt': strToU8('不得写出目录'),
      '__MACOSX/._章节.txt': strToU8('垃圾元数据'),
      'image.png': new Uint8Array([1, 2, 3]),
      'nested.zip': strToU8('不得递归'),
    }));
    const first = await registerArchiveSources(archive, sources);
    assert.equal(first.length, 2);
    assert.deepEqual(first.map(item => item.name).sort(), ['book.epub', '章节.txt']);
    for (const item of first) {
      const registered = await sources.read({ id: item.id, offset: 0, length: 1024 });
      assert.ok(registered.length > 0);
    }
    const second = await registerArchiveSources(archive, sources);
    assert.deepEqual(second.map(item => item.id).sort(), first.map(item => item.id).sort());
    const copy = path.join(root, 'same-content.zip');
    await fs.copyFile(archive, copy);
    const third = await registerArchiveSources(copy, sources);
    assert.deepEqual(third.map(item => item.id).sort(), first.map(item => item.id).sort());
    assert.equal(await fs.stat(path.join(root, 'escape.txt')).catch(() => null), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ZIP 中文 GBK 文件名与 Windows 文件名清理', () => {
  const encoded = iconv.encode('章节 标题.txt', 'gbk');
  const latin1 = Array.from(encoded, value => String.fromCharCode(value)).join('');
  assert.equal(archiveEntryName(latin1), '章节 标题.txt');
  assert.equal(safeBasename('目录/章节：一?.TXT'), '章节：一_.txt');
});

test('损坏或没有电子书的 ZIP 返回明确错误', async () => {
  const { root, sources } = await workspace();
  try {
    const damaged = path.join(root, 'damaged.zip');
    await fs.writeFile(damaged, 'not zip');
    await assert.rejects(() => registerArchiveSources(damaged, sources), /损坏|加密|无效/u);
    const empty = path.join(root, 'empty.zip');
    await fs.writeFile(empty, zipSync({ 'image.png': new Uint8Array([1]) }));
    await assert.rejects(() => registerArchiveSources(empty, sources), /没有支持的电子书/u);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('重复导入分块核对同尺寸旧文件，并修复前后任一处不同的字节', async t => {
  const { root, sources } = await workspace();
  try {
    const archive = path.join(root, 'collection.zip');
    const chunkSize = 4 * 1024 * 1024;
    const content = new Uint8Array(chunkSize + 13).fill(65);
    await fs.writeFile(archive, zipSync({ 'book.txt': content }, { level: 0 }));
    const first = await registerArchiveSources(archive, sources);
    const output = await sources.resolveRegisteredPath(first[0].id);
    const readFile = fs.readFile;
    const open = fs.open;
    let fullReads = 0;
    let partialRead = true;
    const reads = [];
    t.mock.method(fs, 'readFile', (file, ...args) => {
      if (file === output) fullReads++;
      return readFile(file, ...args);
    });
    t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file !== output || args[0] !== 'r') return handle;
      return {
        stat: handle.stat.bind(handle),
        close: handle.close.bind(handle),
        async read(buffer, offset, length, position) {
          const result = await handle.read(buffer, offset, partialRead && position === 0 ? 17 : length, position);
          reads.push({ length, position, actual: result.bytesRead });
          return result;
        },
      };
    });

    assert.deepEqual(await registerArchiveSources(archive, sources), first);
    assert.equal(fullReads, 0);
    assert.deepEqual(reads, [
      { length: chunkSize, position: 0, actual: 17 },
      { length: chunkSize - 4, position: 17, actual: chunkSize - 4 },
    ]);

    partialRead = false;
    for (const position of [0, content.length - 1]) {
      reads.length = 0;
      const handle = await open(output, 'r+');
      try { await handle.write(Buffer.of(0), 0, 1, position); }
      finally { await handle.close(); }
      assert.deepEqual(await registerArchiveSources(archive, sources), first);
      assert.equal(reads.reduce((total, read) => total + read.actual, 0), position === 0 ? chunkSize : content.length);
      assert.deepEqual(await sources.read({ id: first[0].id, offset: position, length: 1 }), Uint8Array.of(65));
    }
    assert.equal(fullReads, 0);
  } finally {
    assert.equal(await fs.realpath(root), root);
    assert.equal(path.dirname(root), await fs.realpath(process.cwd()));
    assert(path.basename(root).startsWith('.archive-sources-test-'));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ZIP 不让规范化后同名的成员相互覆盖，重导仍定位各自的正文', async () => {
  const { root, sources } = await workspace();
  try {
    const archive = path.join(root, 'aliases.zip');
    await fs.writeFile(archive, zipSync({
      'book.txt': strToU8('第一册'),
      './book.txt': strToU8('第二册'),
      'dir/part.txt': strToU8('第三册'),
      'dir\\part.txt': strToU8('第四册'),
    }));
    const first = await registerArchiveSources(archive, sources);
    assert.equal(new Set(first.map(entry => entry.id)).size, 4);
    assert.deepEqual(await registerArchiveSources(archive, sources), first);
    const texts = await Promise.all(first.map(async ({ id }) =>
      new TextDecoder().decode(await sources.read({ id, offset: 0, length: 64 }))));
    assert.deepEqual(texts, ['第一册', '第二册', '第三册', '第四册']);
    // In older profiles the last member occupied the unsuffixed directory.
    const legacy = path.dirname(await sources.resolveRegisteredPath(first[1].id));
    assert.match(path.basename(legacy), /^[\da-f]{24}$/u);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ZIP 同一原始路径出现两次时在写入前提示用户', async () => {
  const { root, sources } = await workspace();
  try {
    const archive = path.join(root, 'twins.zip');
    const bytes = Buffer.from(zipSync({ 'one.txt': strToU8('A'), 'two.txt': strToU8('B') }));
    // Give the local and central headers the same filename in both records.
    for (let i = bytes.indexOf('two.txt'); i >= 0; i = bytes.indexOf('two.txt', i + 7)) bytes.write('one.txt', i);
    await fs.writeFile(archive, bytes);
    await assert.rejects(registerArchiveSources(archive, sources), /路径重复/u);
    assert.deepEqual(await fs.readdir(root), ['twins.zip']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
