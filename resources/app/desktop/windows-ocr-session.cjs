const workerError = '本地识别失败，请检查图片以及识别组件。';

function windowsOcrError(code) {
  if (code === 'NOVA_OCR_LANGUAGE_MISSING') return new Error('Windows 未安装所选语言的 OCR 语言包。');
  if (code === 'NOVA_OCR_DIMENSIONS') return new Error('图片超过 Windows OCR 的尺寸限制。');
  return new Error(workerError);
}

function makeWindowsOcrSession(spawn, executable, args, { pendingLimit = 3, replyLimit = 1024 * 1024,
  timeoutMs = 40_000, idleMs = 60_000 } = {}) {
  let child;
  try {
    child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    throw Object.assign(new Error(workerError), { windowsOcrStartup: true });
  }

  const queue = [];
  let active;
  let available = true;
  let started = false;
  let timer;
  let parts = [];
  let received = 0;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  void ready.catch(() => {});

  function fail(message, kill = true) {
    if (!available) return;
    available = false;
    clearTimeout(timer);
    const error = new Error(message);
    if (!started) {
      error.windowsOcrStartup = true;
      rejectReady(error);
    }
    active?.reject(error);
    active = undefined;
    for (const item of queue.splice(0)) item.reject(error);
    if (kill) child.kill();
  }

  function next() {
    if (!started || !available || active) return;
    clearTimeout(timer);
    active = queue.shift();
    if (!active) {
      timer = setTimeout(() => fail('Windows OCR 识别组件已空闲关闭。'), idleMs);
      return;
    }
    timer = setTimeout(() => fail('本地识别处理超时，请缩小图片后重试。'), timeoutMs);
    // Frame the image and UTF-8 metadata lengths before sending the bytes.
    const metadata = Buffer.from(JSON.stringify({ language: active.input.language }));
    const header = Buffer.allocUnsafe(8 + metadata.length);
    header.writeUInt32LE(active.input.image.length, 0);
    header.writeUInt32LE(metadata.length, 4);
    metadata.copy(header, 8);
    child.stdin.cork();
    child.stdin.write(header);
    child.stdin.write(active.input.image);
    child.stdin.uncork();
  }

  function message(frame) {
    if (!started) {
      if (frame?.type !== 'ready' || frame.protocol !== 1 || !Array.isArray(frame.languages)) return fail(workerError);
      started = true;
      resolveReady(frame.languages);
    } else if (active && frame?.type === 'error') {
      active.reject(windowsOcrError(frame.code));
      active = undefined;
    } else if (active && frame?.type === 'result' && typeof frame.result?.text === 'string' && Array.isArray(frame.result.lines)) {
      active.resolve(frame.result);
      active = undefined;
    } else {
      return fail('本地识别组件返回了无效结果。');
    }
    next();
  }

  timer = setTimeout(() => fail('本地识别组件启动超时。'), timeoutMs);
  child.stdout.on('data', chunk => {
    for (let position = 0; available && position < chunk.length;) {
      const newline = chunk.indexOf(10, position);
      const end = newline < 0 ? chunk.length : newline;
      received += end - position;
      if (received > replyLimit) return fail('本地识别结果过长。');
      parts.push(chunk.subarray(position, end));
      if (newline < 0) break;
      let frame;
      try { frame = JSON.parse(Buffer.concat(parts, received).toString('utf8')); }
      catch { return fail('本地识别组件返回了无效结果。'); }
      parts = [];
      received = 0;
      position = newline + 1;
      message(frame);
    }
  });
  child.stderr.resume();
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => fail(workerError));
  child.on('error', () => fail(workerError, false));
  child.on('close', () => fail(workerError, false));

  return {
    ready,
    get available() { return available; },
    recognize(input) {
      if (!available) return Promise.reject(windowsOcrError());
      if (queue.length + Number(Boolean(active)) >= pendingLimit) return Promise.reject(new Error('Windows OCR 当前识别任务较多。'));
      return new Promise((resolve, reject) => { queue.push({ input, resolve, reject }); next(); });
    },
    close() { fail('本地识别操作已取消。'); },
  };
}

module.exports = { makeWindowsOcrSession, windowsOcrError };
