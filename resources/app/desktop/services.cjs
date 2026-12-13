'use strict';

const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { models, compatibleModels = [], legacyModels = {}, runtimeFiles } = require('./local-model-files.json');
const { makeWindowsOcrSession } = require('./windows-ocr-session.cjs');
const { createNeuralTranslator } = require('./neural-translator.cjs');

const MAX_IMAGE = 18 * 1024 * 1024;
const MAX_REPLY = 1024 * 1024;
const IMAGE_TIMEOUT = 40000;
const MODEL_TIMEOUT = 120000;
const IDLE_TIMEOUT = 60000;
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const translationId = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const POWERSHELL = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TRANSLATION_TARGETS = new Map([
  ['zh-CN', '简体中文'], ['zh-TW', '繁体中文'], ['en', 'English'],
  ['ja', 'Japanese'], ['ko', 'Korean'], ['fr', 'French'], ['de', 'German'],
  ['es', 'Spanish'], ['ru', 'Russian'],
]);

function jpegDimensions(bytes) {
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) break;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    offset += length;
  }
  return [0, 0];
}

function parseImage(value) {
  let bytes;
  let declared;
  if (typeof value === 'string' && value.length <= Math.ceil(MAX_IMAGE / 3) * 4 + 30) {
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (match) {
      declared = 'image/' + match[1];
      bytes = Buffer.from(match[2], 'base64');
    }
  } else if (value instanceof Uint8Array) {
    bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  } else if (value instanceof ArrayBuffer) {
    bytes = Buffer.from(value);
  }
  if (!bytes || bytes.length > MAX_IMAGE || bytes.length < 24) {
    throw new Error('请选择不超过 18 MB 的有效 PNG 或 JPEG 图片。');
  }
  const type = bytes.subarray(0, PNG.length).equals(PNG) ? 'image/png'
    : bytes.subarray(0, JPEG.length).equals(JPEG) ? 'image/jpeg' : '';
  if (!type || (declared && declared !== type)) throw new Error('图片格式无效或不支持。');
  const [width, height] = type === 'image/png'
    ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : jpegDimensions(bytes);
  if (!width || !height || width * height > 25_000_000) throw new Error('图片像素尺寸无效或过大。');
  return { bytes, type };
}

// The caller resolves the package root before inspecting individual files.
function localFile(root, relative) {
  relative = path.normalize(relative);
  const filename = fs.realpathSync(path.join(root, relative));
  if (path.relative(root, filename) !== relative) throw new Error('本地资源路径无效。');
  const information = fs.statSync(filename);
  if (!information.isFile()) throw new Error('本地资源路径无效。');
  return { filename, information };
}

function hashFile(filename, signal) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filename, { highWaterMark: 1024 * 1024, signal });
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function trustedSignatures(root, names) {
  return names.map(([relative, digest, length]) => {
    const { filename, information } = localFile(root, relative);
    if (information.size !== length) throw new Error('本地运行组件或模型的大小校验失败。');
    return { filename, digest, mtime: information.mtimeMs, ctime: information.ctimeMs, length };
  });
}

async function verifyAssets(files, cache, overlapModelReads = false) {
  const checks = files.map(entry => ({
    ...entry,
    signature: [entry.mtime, entry.ctime, entry.length, entry.digest].join(':'),
  }));
  const companion = overlapModelReads && checks.length === 2 ? checks[1] : null;
  const controller = companion && cache.get(companion.filename) !== companion.signature ? new AbortController() : null;
  const readAhead = controller ? hashFile(companion.filename, controller.signal) : null;
  void readAhead?.catch(() => {});
  try {
    // Commit verification in manifest order, even if the companion finishes reading first.
    for (const entry of checks) {
      const { filename, digest, mtime, ctime, length, signature } = entry;
      if (cache.get(filename) === signature) continue;
      const actualDigest = await (entry === companion && readAhead ? readAhead : hashFile(filename));
      if (actualDigest !== digest) throw new Error('本地运行组件或模型的 SHA-256 校验失败。');
      const current = fs.statSync(filename);
      if (current.mtimeMs !== mtime || current.ctimeMs !== ctime || current.size !== length) {
        throw new Error('本地资源在校验期间发生改动，请重试。');
      }
      cache.set(filename, signature);
    }
  } finally {
    if (controller) {
      controller.abort();
      await readAhead.catch(() => {});
    }
  }
}

function capability(available, reason) {
  return available ? { available: true } : { available: false, reason };
}

function runWorker(command, args, input, children) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    children.add(child);
    const output = [];
    const diagnostics = [];
    let length = 0;
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      children.delete(child);
      if (error) {
        child.kill();
        reject(error);
      } else {
        resolve(value);
      }
    };
    const timeout = setTimeout(() => finish(new Error('本地识别处理超时，请缩小图片后重试。')), IMAGE_TIMEOUT);
    child.on('error', () => finish(new Error('无法启动本地识别组件。')));
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length <= MAX_REPLY) output.push(chunk);
      else finish(new Error('本地识别结果过长。'));
    });
    let stderrLength = 0;
    child.stderr.on('data', chunk => {
      if (stderrLength < 8192) diagnostics.push(chunk);
      stderrLength += chunk.length;
    });
    child.stdin.on('error', () => {});
    child.on('close', code => {
      if (code !== 0) {
        const diagnostic = Buffer.concat(diagnostics).toString('utf8');
        let message = '本地识别失败，请检查图片以及识别组件。';
        if (diagnostic.includes('NOVA_OCR_LANGUAGE_MISSING')) message = 'Windows 未安装所选语言的 OCR 语言包。';
        if (diagnostic.includes('NOVA_OCR_DIMENSIONS')) message = '图片超过 Windows OCR 的尺寸限制。';
        finish(new Error(message));
        return;
      }
      try {
        finish(null, JSON.parse(Buffer.concat(output).toString('utf8')));
      } catch {
        finish(new Error('本地识别组件返回了无效结果。'));
      }
    });
    child.stdin.end(input);
  });
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const lease = net.createServer();
    lease.on('error', reject);
    lease.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const { port } = lease.address();
      lease.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function localRequest(port, secret, route, data, timeout, signal) {
  return new Promise((resolve, reject) => {
    const body = data ? JSON.stringify(data) : null;
    const headers = { Authorization: 'Bearer ' + secret };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const request = http.request({
      hostname: '127.0.0.1', port, path: route, headers,
      method: body ? 'POST' : 'GET', agent: false, signal,
    }, response => {
      const result = [];
      let length = 0;
      response.on('error', reject);
      response.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_REPLY) request.destroy(new Error('本地模型结果过长。'));
        else result.push(chunk);
      });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error('本地模型尚未就绪或处理失败。'));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(result).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    const timer = setTimeout(() => request.destroy(new Error('本地模型请求超时。')), timeout);
    request.on('close', () => clearTimeout(timer));
    request.on('error', reject);
    request.end(body);
  });
}

function createModel(name, binary, files, gpu, children) {
  let child;
  let start;
  let idleTimer;
  let cancelled = false;
  let queued = Promise.resolve();

  function stop() {
    clearTimeout(idleTimer);
    if (child) {
      child.kill();
      child = undefined;
    }
    start = undefined;
  }

  async function launch(signal) {
    const port = await reservePort();
    signal?.throwIfAborted();
    if (cancelled) throw new Error('本地模型操作已取消。');
    const secret = randomBytes(32).toString('hex');
    const directory = path.dirname(binary);
    const args = [
      '--model', files[0], '--alias', name, '--host', '127.0.0.1', '--port', String(port),
      '--api-key', secret, '--offline', '--no-webui', '--log-disable', '--ctx-size', '4096',
      '--threads', '4', '--parallel', '1',
    ];
    if (files[1]) args.push('--mmproj', files[1], '--image-max-tokens', '3072');
    if (gpu) {
      args.push('--device', 'Vulkan0', '--gpu-layers', '99');
    } else {
      args.push('--device', 'none', '--gpu-layers', '0', '--no-op-offload');
      if (files[1]) args.push('--no-mmproj-offload');
    }
    const proc = spawn(binary, args, {
      cwd: directory, windowsHide: true, stdio: 'ignore', shell: false,
      env: {
        PATH: directory + path.delimiter + path.join(SYSTEM_ROOT, 'System32'),
        SystemRoot: SYSTEM_ROOT, WINDIR: SYSTEM_ROOT, TEMP: process.env.TEMP,
        TMP: process.env.TMP, HF_HUB_OFFLINE: '1',
      },
    });
    child = proc;
    children.add(proc);
    let failed = false;
    proc.on('error', () => { failed = true; children.delete(proc); });
    proc.on('close', () => { failed = true; children.delete(proc); });
    const until = Date.now() + MODEL_TIMEOUT;
    // Back off after the initial window for models that take longer to load.
    const fastProbeUntil = performance.now() + 4000;
    while (Date.now() < until && !failed && !cancelled) {
      signal?.throwIfAborted();
      const loaded = await localRequest(port, secret, '/v1/models', null, 1500, signal).catch(() => null);
      if (loaded?.data?.some(item => item.id === name)) return { port, secret };
      await delay(performance.now() < fastProbeUntil ? 75 : 300, undefined, { signal });
    }
    throw new Error(cancelled ? '本地模型操作已取消。' : '本地模型启动失败，请检查运行组件、内存和显卡。');
  }

  function complete(content, parameters, signal) {
    const result = queued.then(async () => {
      if (cancelled) throw new Error('本地模型操作已取消。');
      signal?.throwIfAborted();
      clearTimeout(idleTimer);
      try {
        start ||= launch(signal);
        const { port, secret } = await start;
        const reply = await localRequest(port, secret, '/v1/chat/completions', {
          model: name, messages: [{ role: 'user', content }],
          stream: false, cache_prompt: false, ...parameters,
        }, MODEL_TIMEOUT, signal);
        const choice = reply.choices?.[0];
        const text = choice?.message?.content;
        if (choice?.finish_reason === 'length') throw new Error('本地模型输出超过长度限制，请缩小输入范围。');
        if (typeof text !== 'string' || !text.trim()) throw new Error('本地模型没有返回可用文本。');
        idleTimer = setTimeout(stop, IDLE_TIMEOUT);
        idleTimer.unref();
        return text.trim();
      } catch (error) {
        stop();
        throw error;
      }
    });
    queued = result.catch(() => {});
    return result;
  }
  return {
    complete,
    close() {
      cancelled = true;
      stop();
    },
  };
}

function locateRapid(location) {
  if (!location) return undefined;
  try {
    if (typeof location === 'object') {
      const { python, packages, models: assets } = location;
      if (!path.isAbsolute(python) || !path.isAbsolute(packages) || assets?.length !== 3 ||
        assets.some(file => !path.isAbsolute(file))) return undefined;
      const executable = fs.realpathSync(python);
      const localPackages = fs.realpathSync(packages);
      if (!fs.statSync(executable).isFile() ||
        !fs.statSync(path.join(localPackages, 'rapidocr_onnxruntime', '__init__.py')).isFile()) return undefined;
      const localModels = assets.map(file => {
        const resolved = fs.realpathSync(file);
        if (!fs.statSync(resolved).isFile()) throw new Error('Invalid local model path');
        return resolved;
      });
      return { python: executable, packages: localPackages, models: localModels };
    }
    const root = fs.realpathSync(location);
    const { filename: python } = localFile(root, path.join('python', 'python.exe'));
    const packages = path.join(root, 'packages');
    const files = [
      path.join('packages', 'rapidocr_onnxruntime', '__init__.py'),
      path.join('models', 'ch_PP-OCRv4_det_infer.onnx'),
      path.join('models', 'ch_ppocr_mobile_v2.0_cls_infer.onnx'),
      path.join('models', 'PP-OCRv6_rec_small.onnx'),
    ].map(file => localFile(root, file).filename);
    return { python, packages, models: files.slice(1) };
  } catch {
    return undefined;
  }
}

function registerServices(ipcMain, options = {}) {
  const children = new Set();
  const verified = new Map();
  const engines = new Map();
  const translations = new Map();
  const packaged = process.resourcesPath && path.join(process.resourcesPath, 'local-models');
  const neural = options.neuralTranslator || createNeuralTranslator({
    modelRoot: options.neuralModelRoot || (packaged && path.join(packaged, 'Xenova')),
  });
  const rapidRoot = options.rapidRuntime || options.rapidRoot || process.env.ASTRA_NOVA_RAPIDOCR_PATH ||
    process.resourcesPath && path.join(process.resourcesPath, 'rapidocr');
  const windowsCode = fs.readFileSync(path.join(__dirname, 'windows-ocr.ps1'), 'utf8');
  const windowsArguments = code => [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64'),
  ];
  const windowsArgs = windowsArguments(windowsCode);
  const windowsStreamArgs = windowsArguments('$astraWindowsOcrStream = $true\n' + windowsCode.replace(/^\uFEFF/u, ''));
  let selected = options.bundleRoot;
  let windowsLanguages;
  let windowsSession;
  let windowsOneShot = false;
  let closed = false;

  function bundlePath() {
    return selected || options.getBundleRoot?.() || packaged || null;
  }
  function inspectBundle(root = bundlePath()) {
    const installed = {};
    if (!root) return { root, installed };
    try {
      const rootPath = fs.realpathSync(root);
      const runtime = trustedSignatures(rootPath, runtimeFiles);
      const directory = path.dirname(runtime.find(entry => path.basename(entry.filename) === 'llama-server.exe').filename);
      const expected = new Set(runtime.map(entry => path.basename(entry.filename).toLowerCase()));
      if (fs.readdirSync(directory).some(entry => /\.(dll|exe)$/i.test(entry) && !expected.has(entry.toLowerCase()))) {
        throw new Error('本地运行目录包含清单以外的可执行组件。');
      }
      for (const catalogue of [models, ...compatibleModels, legacyModels]) {
        for (const [engine, entries] of Object.entries(catalogue)) {
          if (installed[engine]) continue;
          try {
            installed[engine] = { files: trustedSignatures(rootPath, entries), runtime, directory };
          } catch {
            // The other catalogue may contain a complete pair.
          }
        }
      }
    } catch {
      // The status handler reports the missing or incompatible local runtime.
    }
    return { root, installed };
  }

  async function runWindows(input) {
    if (closed) throw new Error('本地识别操作已取消。');
    if (!windowsOneShot) {
      try {
        if (!windowsSession?.available) {
          windowsSession = makeWindowsOcrSession(spawn, POWERSHELL, windowsStreamArgs, {
            replyLimit: MAX_REPLY, timeoutMs: IMAGE_TIMEOUT, idleMs: IDLE_TIMEOUT,
          });
        }
        return await (input.probe ? windowsSession.ready.then(languages => ({ languages })) : windowsSession.recognize(input));
      } catch (error) {
        if (closed || !error.windowsOcrStartup) throw error;
        windowsOneShot = true;
      }
    }
    const request = input.probe ? input : { image: input.image.toString('base64'), language: input.language };
    return runWorker(POWERSHELL, windowsArgs, JSON.stringify(request), children);
  }

  async function windowsStatus() {
    if (process.platform !== 'win32' || !fs.existsSync(POWERSHELL)) return capability(false, '需要 Windows OCR。');
    windowsLanguages ||= runWindows({ probe: true })
      .then(result => result.languages?.length ? { available: true, languages: result.languages, parallelJobs: 1 }
        : capability(false, '请安装 Windows OCR 语言包。'))
      .catch(() => capability(false, 'Windows OCR 服务不可用。'));
    const result = await windowsLanguages;
    if (!result.available) windowsLanguages = undefined;
    return result;
  }

  async function status() {
    const { root, installed } = inspectBundle();
    const reason = '请选择包含本地模型与 llama.cpp 运行组件的目录。';
    let detectedRoot;
    try { detectedRoot = root && fs.realpathSync(root); } catch { detectedRoot = null; }
    return {
      windowsOcr: await windowsStatus(),
      rapidOcr: capability(Boolean(locateRapid(rapidRoot)), '未安装 RapidOCR 本地运行组件。'),
      paddleVl: capability(Boolean(installed.paddle), reason),
      translation: neural.status(),
      bundleRoot: detectedRoot,
    };
  }

  async function model(kind, gpu = false) {
    const { root, installed } = inspectBundle();
    const assets = installed[kind];
    if (closed) throw new Error('本地模型操作已取消。');
    if (!assets) throw new Error('请先选择完整的本地模型目录。');
    const id = kind + ':' + String(gpu) + ':' + root;
    const signatures = assets.runtime.concat(assets.files);
    const signature = JSON.stringify(signatures);
    const active = engines.get(id);
    if (active?.signature === signature) return active.ready;
    if (active) active.ready.then(instance => instance.close(), () => {});
    const ready = verifyAssets(assets.runtime, verified)
      .then(() => verifyAssets(assets.files, verified, true))
      .then(() => {
        if (closed || engines.get(id)?.ready !== ready) throw new Error('本地模型操作已取消。');
        return createModel('nova-paddle-vl',
          path.join(assets.directory, 'llama-server.exe'), assets.files.map(item => item.filename), gpu, children);
      });
    engines.set(id, { signature, ready });
    ready.catch(() => {
      if (engines.get(id)?.ready === ready) engines.delete(id);
    });
    return ready;
  }

  function closeModels() {
    for (const item of engines.values()) item.ready.then(instance => instance.close(), () => {});
    engines.clear();
    verified.clear();
  }

  async function translate(_event, payload) {
    const value = payload?.text;
    if (typeof value !== 'string' || !value.trim() || value.length > 3000) {
      throw new Error('请选择 1 到 3000 个字符进行翻译。');
    }
    const targetLanguage = payload.targetLanguage || 'zh-CN';
    if (!TRANSLATION_TARGETS.has(targetLanguage) || targetLanguage === 'zh-TW') {
      throw new Error('暂不支持这一翻译目标语言。');
    }
    const id = payload.requestId;
    if (id !== undefined && (typeof id !== 'string' || !translationId.test(id) || translations.has(id))) {
      throw new Error('本地翻译请求标识无效或重复。');
    }
    const controller = new AbortController();
    if (id !== undefined) translations.set(id, controller);
    try {
      return await neural.translate({
        id: id || randomBytes(16).toString('hex'), text: value, targetLanguage,
        sourceLanguage: payload.sourceLanguage, inline: payload.inline === true,
      }, controller.signal);
    } finally {
      if (id !== undefined) translations.delete(id);
    }
  }

  function cancelTranslation(_event, id) {
    if (typeof id === 'string' && translationId.test(id)) {
      translations.get(id)?.abort(new DOMException('本地翻译已取消。', 'AbortError'));
    }
  }

  async function ocr(_event, payload) {
    const source = payload?.image;
    const image = parseImage(source);
    if (closed) throw new Error('本地识别操作已取消。');
    const engine = payload.engine || 'windows';
    if (engine === 'windows') {
      const language = payload.language === 'auto' ? undefined : payload.language;
      if (language && (typeof language !== 'string' ||
        !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(language))) {
        throw new Error('OCR 语言参数无效。');
      }
      const bytes = typeof source === 'string' ? image.bytes : Buffer.from(image.bytes);
      const result = await runWindows({ image: bytes, language });
      return { ...result, engine };
    }
    if (engine === 'rapid') {
      const runtime = locateRapid(rapidRoot);
      if (!runtime) throw new Error('未安装 RapidOCR 本地运行组件。');
      const source = fs.readFileSync(path.join(__dirname, 'rapid-ocr.py'), 'utf8');
      const result = await runWorker(runtime.python, ['-I', '-B', '-c', source, runtime.packages, ...runtime.models],
        image.bytes, children);
      return { ...result, engine };
    }
    if (engine === 'paddle-vl') {
      const content = [
        { type: 'image_url', image_url: { url: 'data:' + image.type + ';base64,' + image.bytes.toString('base64') } },
        { type: 'text', text: 'OCR:' },
      ];
      const parameters = { temperature: 0, max_tokens: 2200 };
      let text;
      try {
        text = await (await model('paddle', true)).complete(content, parameters);
      } catch (error) {
        if (closed) throw error;
        text = await (await model('paddle')).complete(content, parameters);
      }
      return { text, lines: [], confidence: null, engine };
    }
    throw new Error('不支持这一 OCR 引擎。');
  }

  async function selectBundle() {
    if (!options.dialog) throw new Error('当前窗口无法选择模型目录。');
    const settings = { properties: ['openDirectory'], title: '选择离线模型目录' };
    const window = options.getWindow?.();
    const choice = await (window ? options.dialog.showOpenDialog(window, settings) : options.dialog.showOpenDialog(settings));
    if (!choice.canceled && choice.filePaths[0]) {
      const candidate = choice.filePaths[0];
      if (!Object.keys(inspectBundle(candidate).installed).length) {
        throw new Error('所选目录未包含兼容的本地模型及运行组件。');
      }
      await options.setBundleRoot?.(candidate);
      closeModels();
      selected = candidate;
    }
    return status();
  }

  const handlers = {
    'nova:local-status': status,
    'nova:local-select-bundle': selectBundle,
    'nova:ocr-image': ocr,
    'nova:translate-local': translate,
    'nova:translate-cancel': cancelTranslation,
  };
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  return {
    close() {
      closed = true;
      windowsSession?.close();
      for (const id of translations.keys()) cancelTranslation(null, id);
      neural.close();
      for (const channel of Object.keys(handlers)) ipcMain.removeHandler?.(channel);
      closeModels();
      for (const child of children) child.kill();
    },
  };
}

module.exports = { registerServices };
