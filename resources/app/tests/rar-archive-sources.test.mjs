import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { registerRarArchiveSources } from '../desktop/rar-archive-sources.cjs';
import { registerSources } from '../desktop/sources.cjs';
import { storedRar } from './stored-rar.mjs';

async function workspace() {
  const root = await fs.mkdtemp(path.join(process.cwd(), '.rar-archive-sources-test-'));
  const ipc = { handle() {} };
  const sources = registerSources(ipc, { userData: root });
  sources.userData = root;
  return { root, sources };
}

test('RAR 书籍合集展开现有格式并稳定去重', async () => {
  const { root, sources } = await workspace();
  try {
    const archive = path.join(root, 'books.rar');
    await fs.writeFile(archive, storedRar([
      { name: '书籍/说明.txt', data: Buffer.from('第一章正文') },
      { name: 'book.pdf', data: Buffer.from('%PDF-1.4\n') },
      { name: '../escape.txt', data: Buffer.from('不得写出目录') },
      { name: 'nested.rar', data: Buffer.from('不得递归') },
    ]));
    const first = await registerRarArchiveSources(archive, sources);
    assert.equal(first.length, 2);
    assert.deepEqual(first.map(item => item.name).sort(), ['book.pdf', '说明.txt']);
    const second = await registerRarArchiveSources(archive, sources);
    assert.deepEqual(second.map(item => item.id).sort(), first.map(item => item.id).sort());
    assert.equal(await fs.stat(path.join(root, 'escape.txt')).catch(() => null), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('无电子书或损坏 RAR 返回明确错误', async () => {
  const { root, sources } = await workspace();
  try {
    const images = path.join(root, 'images.rar');
    await fs.writeFile(images, storedRar([{ name: 'page1.jpg', data: Buffer.from('image') }]));
    await assert.rejects(() => registerRarArchiveSources(images, sources), /没有支持的电子书/u);
    const damaged = path.join(root, 'damaged.rar');
    await fs.writeFile(damaged, 'not rar');
    await assert.rejects(() => registerRarArchiveSources(damaged, sources), /损坏|无效/u);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('RAR 同一原始路径出现两次时在写入前提示用户', async () => {
  const { root, sources } = await workspace();
  try {
    const archive = path.join(root, 'twins.rar');
    await fs.writeFile(archive, storedRar([
      { name: 'one.txt', data: Buffer.from('A') },
      { name: 'one.txt', data: Buffer.from('B') },
    ]));
    await assert.rejects(registerRarArchiveSources(archive, sources), /路径重复/u);
    assert.deepEqual(await fs.readdir(root), ['twins.rar']);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
