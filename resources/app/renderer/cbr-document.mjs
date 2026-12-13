import { createExtractorFromData } from './vendor/unrar/index.esm.js';
import { imagesToPdf } from './cbz-document.mjs';

const imageExtensions = /\.(?:jpe?g|png|webp|gif)$/iu;
const maxPages = 2000;
const maxExpandedBytes = 512 * 1024 * 1024;
let wasmPromise;

function arrayBufferOf(input) {
  const bytes = input instanceof Uint8Array ? input : ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function loadWasm() {
  return wasmPromise ??= new Promise((resolve, reject) => {
    const url = new URL('./vendor/unrar/js/unrar.wasm', import.meta.url).href;
    const request = new XMLHttpRequest();
    request.open('GET', url, true);
    request.responseType = 'arraybuffer';
    request.onload = () => {
      if ((request.status === 200 || request.status === 0) && request.response) resolve(request.response);
      else reject(new Error('CBR 解码组件加载失败。'));
    };
    request.onerror = () => reject(new Error('CBR 解码组件加载失败。'));
    request.send(null);
  });
}

export async function cbrToPdf(input, options = {}) {
  const wasmBinary = options.wasmBinary || await loadWasm();
  let extractor;
  try {
    extractor = await createExtractorFromData({ data: arrayBufferOf(input), wasmBinary: arrayBufferOf(wasmBinary) });
  } catch (error) {
    throw new Error(`CBR 文件损坏或格式无效：${error.message || error}`);
  }
  try {
    let headers;
    try {
      headers = [...extractor.getFileList().fileHeaders];
    } catch (error) {
      throw new Error(`CBR 文件目录无法读取：${error.message || error}`);
    }
    const selected = headers.filter(header => {
      const name = header.name.replace(/\\/gu, '/');
      const basename = name.split('/').pop();
      return !header.flags.directory && imageExtensions.test(basename) && !name.startsWith('__MACOSX/') && !basename.startsWith('._');
    });
    if (selected.some(header => header.flags.encrypted)) throw new Error('受密码保护的 CBR 暂不支持。');
    if (!selected.length) throw new Error('CBR 没有可读取的图片页面。');
    if (selected.length > maxPages) throw new Error('CBR 图片页数超出读取上限。');
    const expanded = selected.reduce((total, header) => total + Number(header.unpSize || 0), 0);
    if (expanded > maxExpandedBytes) throw new Error('CBR 解压后的内容超出读取上限。');
    selected.sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }));
    const names = selected.map(header => header.name);
    let files;
    try {
      files = [...extractor.extract({ files: names }).files];
    } catch (error) {
      throw new Error(`CBR 图片解压失败：${error.message || error}`);
    }
    const byName = new Map(files.map(file => [file.fileHeader.name, file.extraction]));
    return imagesToPdf(names.map(name => ({ name, bytes: byName.get(name) })));
  } finally {
    if (extractor?._archive) extractor.closeArc();
  }
}
