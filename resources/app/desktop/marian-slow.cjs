'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function tokenizerProcess(python, script, directory, mode, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', script, mode, directory], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    const output = [];
    const diagnostics = [];
    let length = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Marian 原始分词处理超时。'));
    }, 20000);
    child.on('error', error => {
      clearTimeout(timer);
      reject(new Error('无法启动 Marian 原始分词组件。' + error.message));
    });
    child.stdout.on('data', block => {
      length += block.length;
      if (length <= 2 * 1024 * 1024) output.push(block);
    });
    child.stderr.on('data', block => {
      if (diagnostics.reduce((sum, item) => sum + item.length, 0) < 6000) diagnostics.push(block);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error('Marian 原始分词失败。' + Buffer.concat(diagnostics).toString('utf8').slice(-800)));
        return;
      }
      resolve(Buffer.concat(output).toString('utf8'));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

function createTokenizerSession(python, script, directory, spawnProcess) {
  const outputLimit = 2 * 1024 * 1024;
  const timeoutMs = 20_000;
  let child;
  let active;
  let closed = false;
  let queue = Promise.resolve();

  function finish(error, value) {
    const request = active;
    if (!request) return;
    active = undefined;
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(value);
  }

  function stop(process, error, kill = true) {
    if (!process || child !== process) return;
    child = undefined;
    finish(error);
    if (kill) process.kill();
  }

  function launch() {
    let process;
    try {
      process = spawnProcess(python, ['-I', '-B', script, 'stream', directory], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
      });
    } catch (error) {
      throw new Error('无法启动 Marian 原始分词组件。' + error.message);
    }
    child = process;
    let diagnostics = '';
    const interrupted = () => new Error('Marian 原始分词失败。' + diagnostics);
    process.stderr.setEncoding('utf8');
    process.stderr.on('data', text => { diagnostics = (diagnostics + text).slice(-800); });
    process.on('error', error => stop(process, new Error('无法启动 Marian 原始分词组件。' + error.message), false));
    process.on('close', () => stop(process, interrupted(), false));
    for (const stream of [process.stdin, process.stdout, process.stderr]) {
      stream.on('error', () => stop(process, interrupted()));
    }
    process.stdout.on('data', part => {
      if (process !== child) return;
      const newline = part.indexOf(10);
      const end = newline < 0 ? part.length : newline;
      if (!active || active.size + end > outputLimit || (newline >= 0 && newline !== part.length - 1)) {
        stop(process, new Error('Marian 原始分词返回了无效结果。'));
        return;
      }
      active.size += end;
      active.parts.push(part.subarray(0, end));
      if (newline < 0) return;
      let response;
      try { response = JSON.parse(Buffer.concat(active.parts, active.size).toString('utf8')); }
      catch {
        stop(process, new Error('Marian 原始分词返回了无效结果。'));
        return;
      }
      finish(null, response);
    });
    return process;
  }

  function request(mode, input) {
    const result = queue.then(() => {
      if (closed) throw new Error('Marian 原始分词已关闭。');
      const payload = JSON.stringify({ ...input, mode }) + '\n';
      const process = child || launch();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => stop(process, new Error('Marian 原始分词处理超时。')), timeoutMs);
        active = { resolve, reject, timer, parts: [], size: 0 };
        process.stdin.write(payload, error => {
          if (error) stop(process, new Error('Marian 原始分词失败。'));
        });
      });
    });
    queue = result.catch(() => {});
    return result;
  }

  return {
    request,
    close() {
      closed = true;
      stop(child, new Error('Marian 原始分词已关闭。'));
    },
  };
}

async function createSlowMarian(pair, runtime, modelRoot, { spawnProcess = spawn, firstText } = {}) {
  const directory = path.join(modelRoot, 'opus-mt-' + pair);
  const resources = path.dirname(path.dirname(modelRoot));
  const python = path.join(resources, 'rapid-runtime', 'python', 'python.exe');
  const script = path.join(__dirname, 'marian-tokenizer.py');
  if (!fs.existsSync(python) || !fs.existsSync(script)) throw new Error('Marian 原始分词运行组件不完整。');
  const session = pair === 'en-ko' ? createTokenizerSession(python, script, directory, spawnProcess) : null;
  let firstEncoding = session && typeof firstText === 'string' ? session.request('encode', { text: firstText }) : null;
  firstEncoding?.catch(() => {});
  let model;
  try {
    model = await runtime.AutoModelForSeq2SeqLM.from_pretrained(`Xenova/opus-mt-${pair}`, { quantized: true });
  } catch (error) {
    session?.close();
    throw error;
  }
  const request = session?.request || (async (mode, input) => {
    const result = await tokenizerProcess(python, script, directory, mode, input);
    return mode === 'encode' ? JSON.parse(result) : result;
  });
  return {
    async translate(text, { max_new_tokens = 512 } = {}) {
      const pending = firstEncoding;
      firstEncoding = null;
      const ids = await (pending && text === firstText ? pending : request('encode', { text }));
      if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 0)) {
        throw new Error('Marian 原始分词返回了无效输入。');
      }
      const input = new runtime.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
      const generated = await model.generate(input, { max_new_tokens });
      const rows = generated instanceof runtime.Tensor ? generated.tolist()
        : generated.map(item => typeof item.tolist === 'function' ? item.tolist() : item);
      const row = Array.isArray(rows[0]) ? rows[0] : rows;
      return request('decode', {
        ids: row.map(Number), skip_special_tokens: true,
      });
    },
    async dispose() {
      session?.close();
      await model.dispose();
    },
  };
}

module.exports = { createSlowMarian };
