import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extractWordDocument } from '../desktop/word-document.cjs';
import { openDocument } from '../renderer/document.mjs';

const fixture = new URL('./fixtures/doc/introduction.doc', import.meta.url);

test('真实中文 DOC 通过主进程解析并进入统一阅读器', { skip: !fs.existsSync(fixture) && '未提供可选测试样本 tests/fixtures/doc/introduction.doc' }, async () => {
  const bytes = fs.readFileSync(fixture);
  const extracted = await extractWordDocument(bytes);
  assert.equal(extracted.title, '关于拉康派精神分析的简介');
  assert.match(extracted.body, /分析的过程与分析的结束/u);
  globalThis.astraDesktop = { wordDocument: async input => extractWordDocument(input) };
  try {
    const document = await openDocument('简介.doc', bytes);
    assert.equal(document.format, 'doc');
    assert.equal(document.kind, 'text');
    assert.equal(document.title, '关于拉康派精神分析的简介');
    const page = await document.layout(1);
    assert.match(page.text, /关于拉康派精神分析的简介/u);
    assert.match(page.text, /弗洛伊德/u);
    await document.close();
  } finally {
    delete globalThis.astraDesktop;
  }
});

test('非 OLE 文件和缺少解析桥时返回明确错误', async () => {
  await assert.rejects(async () => extractWordDocument(Buffer.from('not doc')), /有效的传统 DOC/u);
  await assert.rejects(async () => openDocument('bad.doc', Buffer.from('not doc')), /传统 DOC 解析能力/u);
});
