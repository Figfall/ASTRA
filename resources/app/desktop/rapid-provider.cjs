const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { availableParallelism } = require('node:os');
const path = require('node:path');
const { makeRapidSession } = require('./rapid-session.cjs');

const byteLimit = 20_000_000;
const outputLimit = 16_000_000;
const encodedLimit = Math.ceil(byteLimit / 3) * 4 + 32;
const primaryEngines = new Set(['rapid', 'rapid-primary']);
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function existingPath(value, type) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  try {
    const resolved = fs.realpathSync.native(value);
    const stat = fs.statSync(resolved);
    return (type === 'directory' ? stat.isDirectory() : stat.isFile()) ? resolved : null;
  } catch {
    return null;
  }
}

function imageBytes(image, forTranslation) {
  if (forTranslation && image instanceof Uint8Array) {
    if (image.byteLength > byteLimit) throw new Error('OCR 图片格式或体积无效。');
    // Keep the scan snapshot stable while the request is queued.
    const bytes = Buffer.from(image);
    if (!bytes.subarray(0, pngSignature.length).equals(pngSignature)) throw new Error('OCR 图片内容与格式不符。');
    return bytes;
  }
  if (typeof image !== 'string' || image.length > encodedLimit) {
    throw new Error('OCR 图片格式或体积无效。');
  }
  const match = /^data:image\/(png|jpeg|webp|bmp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(image);
  if (!match || match[0] !== image) throw new Error('OCR 需要本页截图的图片数据。');
  const [, format, encoded] = match;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  // The alphabet is already validated. Only the unused bits of the final symbol
  // can make a correctly sized Base64 string noncanonical.
  const unusedBits = (1 << (padding * 2)) - 1;
  const lastSymbol = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(encoded.at(-1 - padding));
  if (encoded.length % 4 || (encoded.length / 4) * 3 - padding > byteLimit || (lastSymbol & unusedBits)) {
    throw new Error('OCR 图片编码或体积无效。');
  }
  const bytes = Buffer.from(encoded, 'base64');
  const header = format === 'png' ? bytes.subarray(0, 8).equals(pngSignature)
    : format === 'jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : format === 'webp' ? bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
        bytes.subarray(8, 12).toString('ascii') === 'WEBP'
        : bytes[0] === 0x42 && bytes[1] === 0x4d;
  if (!header) throw new Error('OCR 图片内容与格式不符。');
  return bytes;
}

function makeRapidProvider({ python, packages, worker = path.join(__dirname, 'rapid-evidence.py'),
  legacyModel, directml, spawnProcess = spawn, persistent = true, parallelism = availableParallelism() } = {}) {
  const executable = existingPath(python, 'file');
  const packageRoot = existingPath(packages, 'directory');
  const script = existingPath(worker, 'file');
  const legacy = existingPath(legacyModel ?? (packageRoot
    ? path.join(packageRoot, 'rapidocr', 'models', 'ch_PP-OCRv4_rec_mobile.onnx')
    : null), 'file');
  const configured = Boolean(executable && packageRoot && script);
  const directmlRoot = existingPath(directml, 'directory');
  const directmlWorkers = Array.from({ length: 2 }, () => ({ session: null, pending: 0, failed: false }));
  let directmlUnavailable = false;
  const jobs = new Set();
  const sessions = new Map();
  const incompatible = new Set();
  const parallelRejected = new Set();
  let activeRequests = 0;
  let ready;
  let closed = false;

  function workerArguments(legacyVariant) {
    const args = ['-X', 'utf8', '-I', '-B', script, '--packages', packageRoot];
    if (legacyVariant) args.push('--variant', 'legacy', '--legacy-model', legacy);
    return args;
  }

  function workerOptions() {
    return {
      cwd: packageRoot,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1',
        HF_HUB_OFFLINE: '1', PIP_NO_INDEX: '1' },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    };
  }

  function runCold(bytes, { probe, legacyVariant }) {
    const args = workerArguments(legacyVariant);
    if (probe) args.push('--probe');
    return new Promise((resolve, reject) => {
      const child = spawnProcess(executable, args, workerOptions());
      const pieces = [];
      let size = 0;
      let settled = false;
      const timer = setTimeout(() => {
        child.kill();
        finish(new Error('RapidOCR 本地识别超时。'));
      }, probe ? 20_000 : 120_000);
      const cancel = () => {
        child.kill();
        finish(new Error('本地 OCR 服务已关闭。'));
      };
      jobs.add(cancel);

      function finish(error, result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        jobs.delete(cancel);
        if (error) reject(error);
        else resolve(result);
      }

      child.stdout.on('data', part => {
        if (settled) return;
        size += part.length;
        if (size > outputLimit) {
          child.kill();
          finish(new Error('RapidOCR 返回结果过大。'));
          return;
        }
        pieces.push(part);
      });
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.on('error', () => finish(new Error('无法启动 RapidOCR 本地运行环境。')));
      child.on('close', code => {
        if (settled) return;
        if (code !== 0) {
          finish(new Error('RapidOCR 本地识别失败。请检查运行环境或图片。'));
          return;
        }
        try {
          const result = JSON.parse(Buffer.concat(pieces, size).toString('utf8'));
          if (!result || typeof result !== 'object') throw new TypeError();
          finish(null, result);
        } catch {
          finish(new Error('RapidOCR 返回了无法读取的识别结果。'));
        }
      });
      child.stdin.end(bytes);
    });
  }

  function canParallel(legacyVariant) {
    return persistent && parallelism >= 12 && !incompatible.has(legacyVariant) && !parallelRejected.has(legacyVariant);
  }

  function activeSessions(legacyVariant) {
    const live = (sessions.get(legacyVariant) || []).filter(session => session.available);
    sessions.set(legacyVariant, live);
    return live;
  }

  function selectSession(legacyVariant, probe) {
    const live = activeSessions(legacyVariant);
    if (probe && live.length) return live[0];
    const preferred = live.reduce((best, current) => !best || current.workload < best.workload ? current : best, undefined);
    // Keep one optional slot across both variants so evidence checking cannot create four models.
    const spareUsed = [...sessions.values()].some(group => group.filter(session => session.available).length > 1);
    if (preferred && (!preferred.workload || !canParallel(legacyVariant) || spareUsed)) return preferred;
    const session = makeRapidSession(spawnProcess, executable, [...workerArguments(legacyVariant), '--stream'],
      workerOptions(), outputLimit);
    live.push(session);
    return session;
  }

  async function runWarm(bytes, { probe, legacyVariant }) {
    let session;
    try {
      session = selectSession(legacyVariant, probe);
      return await (probe ? session.ready : session.send(bytes));
    } catch (error) {
      if (closed || !error.rapidStartup) throw error;
      const alternate = activeSessions(legacyVariant).find(worker => worker !== session);
      if (!alternate) throw error;
      parallelRejected.add(legacyVariant);
      return probe ? alternate.ready : alternate.send(bytes);
    }
  }

  function canUseDirectML() {
    return persistent && directmlRoot && !directmlUnavailable;
  }

  async function readDirectML(worker, bytes) {
    worker.pending++;
    let session;
    try {
      if (!worker.session?.available) {
        worker.session = makeRapidSession(spawnProcess, executable,
          [...workerArguments(false), '--directml', directmlRoot, '--stream'], workerOptions(), outputLimit);
      }
      session = worker.session;
      const capability = await session.ready;
      if (capability.executionProvider !== 'DmlExecutionProvider') {
        session.close();
        throw new Error('RapidOCR 显卡加速不可用。');
      }
      const result = await session.send(bytes);
      if (result?.executionProvider !== 'DmlExecutionProvider' || !Array.isArray(result.lines) || typeof result.text !== 'string') {
        session.close();
        throw new Error('RapidOCR 显卡识别结果无效。');
      }
      return result;
    } catch (error) {
      if (error.rapidStartup || !session?.available) worker.failed = true;
      throw error;
    } finally {
      worker.pending--;
    }
  }

  async function runDirectML(bytes) {
    const candidates = directmlWorkers.filter(worker => !worker.failed);
    // Reuse a ready slot for sequential requests. A second persistent session
    // lets preprocessing and inference overlap when the scan supplies work.
    let worker = candidates.find(item => item.session?.available && !item.pending) ??
      candidates.reduce((best, item) => !best || item.pending < best.pending ? item : best, undefined);
    while (worker) {
      try {
        return await readDirectML(worker, bytes);
      } catch (error) {
        if (closed || !worker.failed) throw error;
        // A degraded GPU pool may keep its other live session. Avoid new
        // allocations after a device or process failure during this run.
        worker = directmlWorkers.find(item => !item.failed && item.session?.available);
        if (!worker) {
          directmlUnavailable = true;
          throw error;
        }
      }
    }
    throw new Error('RapidOCR 显卡加速不可用。');
  }

  async function run(bytes, { probe = false, legacyVariant = false, forTranslation = false } = {}) {
    if (closed) throw new Error('本地 OCR 服务已关闭。');
    if (!configured) throw new Error('未配置可用的 RapidOCR Python 环境。');
    if (legacyVariant && !legacy) throw new Error('未配置备用 RapidOCR 识别模型。');
    if (activeRequests >= 4) throw new Error('RapidOCR 当前识别任务较多。');
    activeRequests++;
    try {
      if (forTranslation && !legacyVariant && canUseDirectML()) {
        try {
          return await runDirectML(bytes);
        } catch (error) {
          if (closed) throw error;
        }
      }
      if (persistent && !incompatible.has(legacyVariant)) {
        try {
          return await runWarm(bytes, { probe, legacyVariant });
        } catch (error) {
          if (closed || !error.rapidStartup) throw error;
          incompatible.add(legacyVariant);
        }
      }
      return await runCold(bytes, { probe, legacyVariant });
    } finally {
      activeRequests--;
    }
  }

  async function status() {
    if (closed || !configured) {
      return { available: false, variants: [], parallelJobs: 1,
        reason: closed ? '本地 OCR 服务已关闭。' : '未配置可用的 RapidOCR Python 环境。' };
    }
    ready ??= Promise.all([
      run(undefined, { probe: true }),
      legacy ? run(undefined, { probe: true, legacyVariant: true }).catch(() => null) : null,
    ]).then(([main, secondary]) => {
      if (main.available !== true) return { available: false, variants: [], reason: 'RapidOCR 运行组件或模型校验失败。' };
      return secondary?.available === true && secondary.modelFingerprint !== main.modelFingerprint
        ? { ...main, variants: ['rapid-primary', 'rapid-legacy'], legacyModel: secondary.model,
          legacyModelFingerprint: secondary.modelFingerprint }
        : { ...main, variants: ['rapid-primary'] };
    }, () => ({ available: false, variants: [], reason: 'RapidOCR 本地运行环境启动失败。' }));
    const result = await ready;
    if (!result.available) ready = null;
    const parallelJobs = result.available && canParallel(false) ? 2 : 1;
    return { ...result, parallelJobs, scanParallelJobs: result.available && canUseDirectML() ? 2 : parallelJobs };
  }

  async function recognize({ image, engine = 'rapid', forTranslation = false } = {}) {
    if (closed) throw new Error('本地 OCR 服务已关闭。');
    const legacyVariant = engine === 'rapid-legacy';
    if (!primaryEngines.has(engine) && !legacyVariant) throw new Error('该 RapidOCR 识别引擎未配置。');
    const bytes = imageBytes(image, forTranslation === true);
    const result = await run(bytes, { legacyVariant, forTranslation: forTranslation === true });
    if (!Array.isArray(result?.lines) || typeof result.text !== 'string') {
      throw new Error('RapidOCR 返回了无法读取的识别数据。');
    }
    return { ...result, engine };
  }

  return {
    status,
    recognize,
    close() {
      closed = true;
      for (const worker of directmlWorkers) worker.session?.close();
      for (const group of sessions.values()) for (const session of group) session.close();
      sessions.clear();
      for (const cancel of jobs) cancel();
    },
  };
}

module.exports = { makeRapidProvider };
