const sourceChunk = 4 * 1024 * 1024;
export const linkedFileChunk = 8 * 1024 * 1024;

export async function readPdfRange(source, begin, end, isStopped = () => false) {
  if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end < begin || end > source.size) {
    throw new RangeError('请求的原文件读取范围无效。');
  }
  const length = end - begin;
  if (!length) return new Uint8Array();
  const chunkSize = source.chunkSize === linkedFileChunk ? linkedFileChunk : sourceChunk;

  function checkRunning() {
    if (isStopped()) throw new DOMException('原文件读取已取消。', 'AbortError');
  }

  async function readChunk(offset, count) {
    const input = await source.read(offset, count);
    const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== count) throw new Error('原文件读取不完整。');
    return bytes;
  }

  if (length <= chunkSize) {
    checkRunning();
    const bytes = await readChunk(begin, length);
    // Linked-file IPC hands over exclusive ownership of each complete buffer.
    const { buffer } = bytes;
    if (source.returnsFreshBytes === true && buffer instanceof ArrayBuffer && !buffer.resizable &&
      bytes.byteOffset === 0 && bytes.byteLength === buffer.byteLength) return bytes;
    return new Uint8Array(bytes);
  }

  const result = new Uint8Array(length);
  let cursor = begin;
  async function worker() {
    while (cursor < end) {
      checkRunning();
      const offset = cursor;
      const count = Math.min(chunkSize, end - offset);
      cursor += count;
      result.set(await readChunk(offset, count), offset - begin);
    }
  }
  await Promise.all([worker(), worker()]);
  return result;
}

export function createPdfRange(Transport, source, onFailure) {
  let stopped = false;
  const pending = new Map();
  const completed = new Map();
  return new class extends Transport {
    constructor() { super(source.size, null, true); }
    requestDataRange(begin, end) {
      if (stopped) return;
      const key = `${begin}:${end}`;
      let job = pending.get(key);
      if (!job && completed.has(key)) {
        const bytes = completed.get(key);
        completed.delete(key);
        completed.set(key, bytes);
        job = Promise.resolve(bytes);
      }
      if (!job) {
        job = readPdfRange(source, begin, end, () => stopped);
        pending.set(key, job);
        const finished = bytes => {
          if (pending.get(key) === job) pending.delete(key);
          if (!stopped) {
            completed.set(key, bytes);
            if (completed.size > 16) completed.delete(completed.keys().next().value);
          }
        };
        const failed = () => { if (pending.get(key) === job) pending.delete(key); };
        void job.then(finished, failed);
      }
      void job.then(bytes => {
        // PDF.js transfers delivery buffers to its worker, detaching them here.
        if (!stopped) this.onDataRange(begin, new Uint8Array(bytes));
      }).catch(error => {
        if (stopped) return;
        stopped = true;
        onFailure(error);
      });
    }
    abort() {
      stopped = true;
      completed.clear();
    }
  }();
}
