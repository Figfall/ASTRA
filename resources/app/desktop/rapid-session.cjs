function makeRapidSession(spawn, executable, args, options, outputLimit) {
  let child;
  try { child = spawn(executable, args, options); }
  catch (error) {
    error.rapidStartup = true;
    throw error;
  }

  const queue = [];
  let active;
  let available = true;
  let started = false;
  let idleTimer;
  let size = 0;
  let pieces = [];
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  void ready.catch(() => {});
  const startupTimer = setTimeout(() => fail('RapidOCR 本地识别超时。'), 20_000);

  function fail(message, kill = true) {
    if (!available) return;
    available = false;
    clearTimeout(startupTimer);
    clearTimeout(idleTimer);
    const error = new Error(message);
    if (!started) {
      error.rapidStartup = true;
      rejectReady(error);
    }
    if (active) {
      clearTimeout(active.timer);
      active.reject(error);
      active = undefined;
    }
    for (const item of queue.splice(0)) item.reject(error);
    if (kill) child.kill();
  }

  function next() {
    if (!available || !started || active) return;
    clearTimeout(idleTimer);
    active = queue.shift();
    if (!active) {
      idleTimer = setTimeout(() => fail('RapidOCR 本地识别服务已空闲关闭。'), 90_000);
      return;
    }
    active.timer = setTimeout(() => fail('RapidOCR 本地识别超时。'), 120_000);
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(active.bytes.length);
    child.stdin.write(header);
    child.stdin.write(active.bytes);
  }

  function message(frame) {
    if (!started) {
      if (frame?.type !== 'ready' || frame.result?.available !== true) {
        return fail('无法启动 RapidOCR 本地运行环境。');
      }
      started = true;
      clearTimeout(startupTimer);
      resolveReady(frame.result);
    } else {
      if (!active || !['result', 'error'].includes(frame?.type)) return fail('RapidOCR 返回了无法读取的识别结果。');
      clearTimeout(active.timer);
      if (frame.type === 'result') active.resolve(frame.result);
      else active.reject(new Error('RapidOCR 本地识别失败。请检查运行环境或图片。'));
      active = undefined;
    }
    next();
  }

  child.stdout.on('data', part => {
    for (let position = 0; available && position < part.length;) {
      const separator = part.indexOf(10, position);
      const end = separator < 0 ? part.length : separator;
      size += end - position;
      if (size > outputLimit) return fail('RapidOCR 返回结果过大。');
      pieces.push(part.subarray(position, end));
      if (separator < 0) break;
      let frame;
      try { frame = JSON.parse(Buffer.concat(pieces, size).toString('utf8')); }
      catch { return fail('RapidOCR 返回了无法读取的识别结果。'); }
      pieces = [];
      size = 0;
      position = end + 1;
      message(frame);
    }
  });
  child.stderr.resume();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream.on('error', () => fail('RapidOCR 本地识别进程异常中断。'));
  }
  child.on('error', () => fail('无法启动 RapidOCR 本地运行环境。', false));
  child.on('close', () => fail('RapidOCR 本地识别进程异常中断。', false));

  return {
    ready,
    get available() { return available; },
    get workload() { return queue.length + (active ? 1 : 0); },
    send(bytes) {
      return new Promise((resolve, reject) => {
        if (!available) {
          reject(new Error('RapidOCR 本地识别进程异常中断。'));
          return;
        }
        queue.push({ bytes, resolve, reject });
        next();
      });
    },
    close() { fail('本地 OCR 服务已关闭。'); },
  };
}

module.exports = { makeRapidSession };
