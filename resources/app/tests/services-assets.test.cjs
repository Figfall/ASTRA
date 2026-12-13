'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const { runInNewContext } = require('node:vm');
const { makeWindowsOcrSession } = require('../desktop/windows-ocr-session.cjs');
const { registerServices } = require('../desktop/services.cjs');
const { models, runtimeFiles } = require('../desktop/local-model-files.json');

test('Paddle OCR hashes pinned assets in bounded large reads and rejects incorrect bytes', async t => {
  const bundleRoot = path.join(__dirname, '..', '..', 'local-models');
  const [firstFile] = runtimeFiles[0];
  const filename = path.join(bundleRoot, firstFile);
  if (!fs.existsSync(filename)) {
    t.skip('The offline PaddleOCR model bundle is absent');
    return;
  }
  const wrongBytes = fs.readFileSync(filename);
  wrongBytes[wrongBytes.length - 1] ^= 0xff;
  const opens = [];
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    if (file !== filename) return createReadStream(file, options);
    opens.push(options?.highWaterMark);
    return Readable.from([wrongBytes]);
  });

  const handlers = new Map();
  const services = registerServices({ handle: (name, callback) => handlers.set(name, callback) }, { bundleRoot });
  t.after(() => services.close());
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/vF4AAAAASUVORK5CYII=', 'base64');
  await assert.rejects(handlers.get('nova:ocr-image')(null, { image, engine: 'paddle-vl' }), /SHA-256 校验失败/u);
  assert.deepEqual(opens, [1024 * 1024, 1024 * 1024]);
});

test('Paddle inventory resolves every pinned file and avoids repeating package and file stats', async t => {
  const bundleRoot = path.join(__dirname, '..', '..', 'local-models');
  const binary = path.join(bundleRoot, runtimeFiles[0][0]);
  if (!fs.existsSync(binary)) {
    t.skip('The offline PaddleOCR model bundle is absent');
    return;
  }
  const required = [...runtimeFiles, ...models.paddle].map(([name]) => path.join(bundleRoot, name));
  const checks = new Map(required.map(file => [file, { realpath: 0, stat: 0 }]));
  const canonical = fs.realpathSync(bundleRoot);
  const outside = path.join(path.dirname(bundleRoot), 'elsewhere', path.basename(binary));
  const handlers = new Map();
  const services = registerServices({ handle: (name, callback) => handlers.set(name, callback) }, {
    bundleRoot, neuralTranslator: { status: () => ({}), close() {} },
  });
  t.after(() => services.close());

  const realpath = fs.realpathSync;
  const stat = fs.statSync;
  const exists = fs.existsSync;
  let rootChecks = 0;
  let redirect = false;
  t.mock.method(fs, 'realpathSync', (file, ...args) => {
    if (file === bundleRoot) rootChecks++;
    if (checks.has(file)) checks.get(file).realpath++;
    return redirect && file === binary ? outside : realpath(file, ...args);
  });
  t.mock.method(fs, 'statSync', (file, ...args) => {
    if (checks.has(file)) checks.get(file).stat++;
    return stat(file, ...args);
  });
  t.mock.method(fs, 'existsSync', file => path.basename(file).toLowerCase() === 'powershell.exe' ? false : exists(file));

  const status = handlers.get('nova:local-status');
  const installed = await status();
  assert.equal(installed.bundleRoot, canonical);
  assert.equal(installed.paddleVl.available, true);
  assert.equal(rootChecks, 2);
  for (const result of checks.values()) assert.deepEqual(result, { realpath: 1, stat: 1 });

  redirect = true;
  assert.equal((await status()).paddleVl.available, false);
});

test('Paddle overlaps the two cold model reads but commits signatures in input order', async () => {
  const source = fs.readFileSync(require.resolve('../desktop/services.cjs'), 'utf8');
  const verification = source.slice(source.indexOf('function hashFile('), source.indexOf('function capability('));
  const entries = ['model', 'projector'].map(filename => {
    const bytes = Buffer.from(filename);
    return { filename, length: bytes.length, mtime: 1, ctime: 2, digest: createHash('sha256').update(bytes).digest('hex') };
  });
  function scenario({ damaged = false, changed = false } = {}) {
    const starts = [];
    const cancellations = [];
    const own = new Map(entries.map(entry => [entry.filename, entry]));
    const testFs = {
      createReadStream(filename, { signal } = {}) {
        starts.push(filename);
        const stream = new PassThrough();
        if (filename === 'projector' && damaged) {
          signal?.addEventListener('abort', () => {
            cancellations.push(filename);
            stream.destroy(new Error('Cancelled companion model read'));
          }, { once: true });
        } else queueMicrotask(() => stream.end(damaged ? 'damaged model' : filename));
        return stream;
      },
      statSync(filename) {
        return { mtimeMs: 1, ctimeMs: changed && filename === 'projector' ? 3 : 2, size: own.get(filename).length };
      },
    };
    const verify = runInNewContext(verification + '\nverifyAssets', {
      fs: testFs, AbortController, createHash, Map, Promise,
    });
    return { starts, cancellations, verify, cache: new Map() };
  }
  const good = scenario();
  const pending = good.verify(entries, good.cache, true);
  const startedBeforeFirstDigest = [...good.starts].sort();
  await pending;
  assert.deepEqual(startedBeforeFirstDigest, ['model', 'projector']);
  assert.deepEqual([...good.cache.keys()], ['model', 'projector']);
  await good.verify(entries, good.cache, true);
  assert.equal(good.starts.length, 2);

  const bad = scenario({ damaged: true });
  await assert.rejects(bad.verify(entries, bad.cache, true), /SHA-256 校验失败/u);
  assert.deepEqual(bad.cancellations, ['projector']);
  assert.equal(bad.cache.size, 0);

  const changed = scenario({ changed: true });
  await assert.rejects(changed.verify(entries, changed.cache, true), /校验期间发生改动/u);
  assert.deepEqual([...changed.cache.keys()], ['model']);
});

function testOcrWorker() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {},
  });
}

test('Windows OCR sends bounded metadata with raw images and resumes the queue after a rejected page', async t => {
  const worker = testOcrWorker();
  const session = makeWindowsOcrSession(() => worker, 'powershell.exe', []);
  t.after(() => session.close());

  const sent = [];
  worker.stdin.on('data', part => sent.push(part));
  const image = Buffer.alloc(37, 0xff);
  image[0] = 0x0a;
  const first = session.recognize({ image, language: 'zh-Hans-CN' });
  const second = session.recognize({ image, language: undefined });
  first.catch(() => {});
  second.catch(() => {});
  assert.deepEqual(sent, []);

  const reply = frame => worker.stdout.write(JSON.stringify(frame) + '\n');
  function checkFrame(metadata) {
    const frame = Buffer.concat(sent.splice(0));
    assert.equal(frame.readUInt32LE(0), image.length);
    assert.equal(frame.readUInt32LE(4), Buffer.byteLength(metadata));
    assert.equal(frame.toString('utf8', 8, 8 + Buffer.byteLength(metadata)), metadata);
    assert.deepEqual(frame.subarray(8 + Buffer.byteLength(metadata)), image);
  }
  reply({ type: 'ready', protocol: 1, languages: ['zh-Hans-CN'] });
  assert.deepEqual(await session.ready, ['zh-Hans-CN']);
  checkFrame('{"language":"zh-Hans-CN"}');

  reply({ type: 'error', code: 'NOVA_OCR_LANGUAGE_MISSING' });
  await assert.rejects(first, /语言包/u);
  checkFrame('{}');

  const result = { text: '读取成功', lines: [] };
  reply({ type: 'result', result });
  assert.deepEqual(await second, result);
});

test('Windows OCR treats an incompatible worker protocol as a startup failure', async t => {
  const worker = testOcrWorker();
  const session = makeWindowsOcrSession(() => worker, 'powershell.exe', []);
  t.after(() => session.close());
  worker.stdout.write('{"type":"ready","languages":[]}\n');
  await assert.rejects(session.ready, { windowsOcrStartup: true });
  assert.equal(session.available, false);
});

test('Windows OCR keeps word corner order and clips rotated and fractional bounds', t => {
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (process.platform !== 'win32' || !fs.existsSync(executable)) {
    t.skip('Windows PowerShell is absent');
    return;
  }

  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'windows-ocr.ps1'), 'utf8');
  const geometry = source.match(/^function New-Clipped-Bounds\([\s\S]+?(?=^function Invoke-Ocr\()/m)?.[0];
  assert.ok(geometry, 'The word geometry functions must be available to the worker');
  const body = [
    "$ErrorActionPreference = 'Stop'",
    geometry,
    '$imageWidth = 100; $imageHeight = 80; $centerX = 50.0; $centerY = 40.0',
    '$cosine = .8; $sine = .6',
    "$rotated = [pscustomobject]@{ Text = 'rotation'; BoundingRect = [pscustomobject]@{ X = 0; Y = -10; Width = 20; Height = 55; Left = 0; Right = 20; Top = -10; Bottom = 45 } }",
    '$a = Convert-Word $rotated',
    '$cosine = 1.0; $sine = 0.0',
    "$upright = [pscustomobject]@{ Text = 'fractional'; BoundingRect = [pscustomobject]@{ X = 92.5; Y = 74.25; Width = 15.25; Height = 10.5; Left = 92.5; Right = 107.75; Top = 74.25; Bottom = 84.75 } }",
    '$b = Convert-Word $upright',
    'ConvertTo-Json -Depth 8 -Compress -InputObject @($a, $b)',
  ].join('\n');
  const workdir = fs.realpathSync.native(path.join(__dirname, '..'));
  const result = spawnSync(executable, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64'),
  ], {
    cwd: workdir, windowsHide: true, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, TMP: workdir, TEMP: workdir },
  });
  assert.equal(result.status, 0, result.stderr || result.error);
  assert.deepEqual(JSON.parse(result.stdout), [
    {
      text: 'rotation', x: 7, y: 0, width: 49, height: 26,
      quad: [[40, -30], [56, -18], [23, 26], [7, 14]],
      nativeBox: { x: 0, y: -10, width: 20, height: 55 },
      confidence: null, confidenceStatus: 'not_provided',
    },
    {
      // The worker clips these fractional corner coordinates to integer bounds.
      text: 'fractional', x: 92, y: 74, width: 8, height: 6,
      quad: [[92.5, 74.25], [107.75, 74.25], [107.75, 84.75], [92.5, 84.75]],
      nativeBox: { x: 92.5, y: 74.25, width: 15.25, height: 10.5 },
      confidence: null, confidenceStatus: 'not_provided',
    },
  ]);
});


test('Paddle checks readiness closely after launch and backs off for a slow load', async () => {
  const source = fs.readFileSync(require.resolve('../desktop/services.cjs'), 'utf8');
  const implementation = source.slice(source.indexOf('function createModel('), source.indexOf('function locateRapid('));
  let elapsed = 0;
  const checks = [];
  const child = Object.assign(new EventEmitter(), { kill() {} });
  const createModel = runInNewContext(implementation + '\ncreateModel', {
    path, process, MODEL_TIMEOUT: 120_000, IDLE_TIMEOUT: 60_000, SYSTEM_ROOT: process.env.SystemRoot || 'C:\\Windows',
    Date: { now: () => elapsed }, performance: { now: () => elapsed },
    reservePort: async () => 1, randomBytes: () => Buffer.alloc(32), spawn: () => child,
    clearTimeout() {}, setTimeout: () => ({ unref() {} }),
    delay: async milliseconds => { elapsed += milliseconds; },
    async localRequest(_port, _secret, route, _input, deadline) {
      if (route === '/v1/models') {
        assert.equal(deadline, 1500);
        checks.push(elapsed);
        return { data: [{ id: elapsed < 4500 ? 'loading' : 'nova-paddle-vl' }] };
      }
      assert.equal(route, '/v1/chat/completions');
      assert.equal(deadline, 120_000);
      assert(elapsed >= 4500);
      return { choices: [{ message: { content: 'OCR' } }] };
    },
  });
  const model = createModel('nova-paddle-vl', 'llama-server.exe', ['model.gguf'], true, new Set());
  try {
    assert.equal(await model.complete([], {}), 'OCR');
    assert.deepEqual(checks.slice(0, 4), [0, 75, 150, 225]);
    assert.deepEqual(checks.slice(-4), [3975, 4050, 4350, 4650]);
  } finally {
    model.close();
  }
});

test('Paddle accepts an explicitly selected legacy bundle alongside the bundled quantized release', async () => {
  const manifest = {
    runtimeFiles: [['recognition-vlm/bin/llama-server.exe', 'server', 6]],
    models: { paddle: [['recognition-vlm/models/q8.gguf', 'q8', 8], ['recognition-vlm/models/vision-q8.gguf', 'vision-q8', 9]] },
    legacyModels: { paddle: [['recognition-vlm/models/bf16.gguf', 'bf16', 16], ['recognition-vlm/models/vision-bf16.gguf', 'vision-bf16', 17]] },
  };
  const fixture = path.join(__dirname, 'virtual-paddle-bundles');
  const packaged = path.join(fixture, 'resources', 'local-models');
  const legacy = path.join(fixture, 'legacy');
  const mixed = path.join(fixture, 'mixed');
  const directories = new Set([packaged, legacy, mixed]);
  const files = new Map([
    [path.join(packaged, 'recognition-vlm/bin/llama-server.exe'), 6],
    [path.join(packaged, 'recognition-vlm/models/q8.gguf'), 8],
    [path.join(packaged, 'recognition-vlm/models/vision-q8.gguf'), 9],
    [path.join(legacy, 'recognition-vlm/bin/llama-server.exe'), 6],
    [path.join(legacy, 'recognition-vlm/models/bf16.gguf'), 16],
    [path.join(legacy, 'recognition-vlm/models/vision-bf16.gguf'), 17],
    [path.join(mixed, 'recognition-vlm/bin/llama-server.exe'), 6],
    [path.join(mixed, 'recognition-vlm/models/q8.gguf'), 8],
    [path.join(mixed, 'recognition-vlm/models/vision-bf16.gguf'), 17],
  ]);
  const fsFixtures = {
    ...fs,
    existsSync: () => false,
    realpathSync(file) {
      if (directories.has(file) || files.has(file)) return file;
      throw new Error('Missing fixture file');
    },
    statSync(file) {
      if (!files.has(file)) throw new Error('Missing fixture file');
      return { size: files.get(file), isFile: () => true };
    },
    readdirSync: () => ['llama-server.exe'],
  };
  const filename = require.resolve('../desktop/services.cjs');
  const moduleUnderTest = { exports: {} };
  const load = require('node:module').createRequire(filename);
  runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: moduleUnderTest,
    __dirname: path.dirname(filename),
    Buffer,
    process: { ...process, resourcesPath: path.dirname(packaged) },
    require(name) {
      if (name === 'node:fs') return fsFixtures;
      if (name === './local-model-files.json') return manifest;
      return load(name);
    },
  }, { filename });
  const handlers = new Map();
  let chosen = legacy;
  const services = moduleUnderTest.exports.registerServices({
    handle: (name, callback) => handlers.set(name, callback),
  }, {
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [chosen] }) },
    neuralTranslator: { status: () => ({}), close() {} },
  });
  try {
    const bundled = await handlers.get('nova:local-status')();
    assert.equal(bundled.bundleRoot, packaged);
    assert.equal(bundled.paddleVl.available, true);
    const selected = await handlers.get('nova:local-select-bundle')();
    assert.equal(selected.bundleRoot, legacy);
    assert.equal(selected.paddleVl.available, true);
    chosen = mixed;
    await assert.rejects(handlers.get('nova:local-select-bundle')(), /未包含兼容的本地模型/u);
    assert.equal((await handlers.get('nova:local-status')()).bundleRoot, legacy);
  } finally {
    services.close();
  }
});
