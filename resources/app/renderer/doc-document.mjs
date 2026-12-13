import { createPagedDocument } from './paged-document.mjs';

function bytesOf(input) {
  return input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
}

export async function openDocDocument(input) {
  const bridge = globalThis.astraDesktop?.wordDocument;
  if (typeof bridge !== 'function') throw new Error('当前运行环境缺少传统 DOC 解析能力。');
  const result = await bridge(bytesOf(input));
  if (!result || typeof result !== 'object') throw new Error('DOC 解析结果无效。');
  const sections = [
    ['', result.body],
    ['脚注', result.footnotes],
    ['尾注', result.endnotes],
    ['批注', result.annotations],
    ['页眉', result.headers],
    ['页脚', result.footers],
  ].filter(([, value]) => typeof value === 'string' && value.trim());
  if (!sections.length) throw new Error('DOC 没有可读取的正文内容。');
  const text = sections.map(([label, value]) => (label ? `\n\n${label}\n\n` : '') + value.trim()).join('').trim();
  const title = typeof result.title === 'string' ? result.title.trim().slice(0, 160) : '';
  return createPagedDocument({ format: 'doc', title, sections: [{ text, headings: [], anchors: [] }] });
}
