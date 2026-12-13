const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { makeRapidProvider } = require('../desktop/rapid-provider.cjs');

const image = 'data:image/png;base64,iVBORw0KGgo=';

function fixture({ failGpu = 0, loseGpu = 0 } = {}) {
  const starts = [];
  const received = [];
  let gpuStarts = 0;
  const provider = makeRapidProvider({
    python: process.execPath, packages: __dirname,
    directml: __dirname, parallelism: 4,
    spawnProcess(_python, args) {
      const gpu = args.includes('--directml');
      starts.push(gpu);
      const gpuOrdinal = gpu ? ++gpuStarts : 0;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      const executionProvider = gpu ? 'DmlExecutionProvider' : 'CPUExecutionProvider';
      const send = value => child.stdout.write(JSON.stringify(value) + '\n');
      queueMicrotask(() => {
        if (gpu && (failGpu === gpuOrdinal || failGpu === Infinity)) child.emit('error', new Error('test adapter unavailable'));
        else send({ type: 'ready', result: { available: true, executionProvider } });
      });
      let length;
      child.stdin.on('data', frame => {
        if (length === undefined) length = frame.readUInt32BE();
        else {
          assert.equal(frame.length, length);
          received.push(Buffer.from(frame));
          length = undefined;
          if (gpu && loseGpu === gpuOrdinal) child.emit('close', 1);
          else send({ type: 'result', result: { text: 'recognized', lines: [], executionProvider, gpuOrdinal } });
        }
      });
      return child;
    },
  });
  return { provider, starts, received };
}

test('待译扫描使用独立的 DirectML 会话，阅读仍按原先引擎工作', async t => {
  const { provider, starts } = fixture();
  t.after(() => provider.close());
  assert.equal((await provider.status()).scanParallelJobs, 2);
  assert.equal((await provider.recognize({ image })).executionProvider, 'CPUExecutionProvider');
  assert.equal((await provider.recognize({ image, forTranslation: true })).executionProvider, 'DmlExecutionProvider');
  assert.equal((await provider.recognize({ image, forTranslation: true })).executionProvider, 'DmlExecutionProvider');
  assert.deepEqual(starts, [false, true]);
});

test('无法启动显卡时使用 CPU 并避免后续扫描页重复启动显卡', async t => {
  const { provider, starts } = fixture({ failGpu: 1 });
  t.after(() => provider.close());
  assert.equal((await provider.recognize({ image, forTranslation: true })).executionProvider, 'CPUExecutionProvider');
  assert.equal((await provider.recognize({ image, forTranslation: true })).executionProvider, 'CPUExecutionProvider');
  assert.deepEqual(starts, [true, false]);
  assert.equal((await provider.status()).scanParallelJobs, 1);
});

test('待译并发请求在最多两个 DirectML 进程之间分配，再使用现有进程', async t => {
  const { provider, starts } = fixture();
  t.after(() => provider.close());
  const requests = Array.from({ length: 4 }, () => provider.recognize({ image, forTranslation: true }));
  const results = await Promise.all(requests);
  assert.deepEqual(results.map(result => result.gpuOrdinal), [1, 2, 1, 2]);
  assert.equal((await provider.recognize({ image, forTranslation: true })).gpuOrdinal, 1);
  assert.deepEqual(starts, [true, true]);
});

test('第二个 DirectML 进程无法启动时由现有 GPU 进程继续扫描', async t => {
  const { provider, starts } = fixture({ failGpu: 2 });
  t.after(() => provider.close());
  const recognize = () => provider.recognize({ image, forTranslation: true });
  const results = await Promise.all([recognize(), recognize()]);
  assert.deepEqual(results.map(result => result.gpuOrdinal), [1, 1]);
  await Promise.all([recognize(), recognize()]);
  assert.deepEqual(starts, [true, true]);
});

test('一个活跃 DirectML 进程异常退出时由另一个 GPU 进程接管', async t => {
  const { provider, starts } = fixture({ loseGpu: 1 });
  t.after(() => provider.close());
  const recognize = () => provider.recognize({ image, forTranslation: true });
  const results = await Promise.all([recognize(), recognize()]);
  assert.deepEqual(results.map(result => result.gpuOrdinal), [2, 2]);
  assert.equal((await recognize()).gpuOrdinal, 2);
  assert.deepEqual(starts, [true, true]);
});

test('并发 DirectML 进程都无法启动时回退 CPU，后续不反复尝试', async t => {
  const { provider, starts } = fixture({ failGpu: Infinity });
  t.after(() => provider.close());
  const recognize = () => provider.recognize({ image, forTranslation: true });
  const results = await Promise.all([recognize(), recognize()]);
  assert.deepEqual(results.map(result => result.executionProvider), ['CPUExecutionProvider', 'CPUExecutionProvider']);
  await recognize();
  assert.deepEqual(starts, [true, true, false]);
});

test('RapidOCR 接受三种规范尾长，拒绝解码到同一图片的非零填充位', async t => {
  const { provider, starts } = fixture();
  t.after(() => provider.close());
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (const size of [8, 10]) {
    const data = Buffer.concat([signature, Buffer.alloc(size - signature.length)]).toString('base64');
    const last = data.indexOf('=') - 1;
    const alternate = data.slice(0, last) + alphabet[alphabet.indexOf(data[last]) + 1] + data.slice(last + 1);
    assert.deepEqual(Buffer.from(alternate, 'base64'), Buffer.from(data, 'base64'));
    await assert.rejects(provider.recognize({ image: 'data:image/png;base64,' + alternate }), /编码或体积无效/u);
    await assert.rejects(provider.recognize({ image: 'data:image/png;base64,' + data.slice(0, -1) }), /编码或体积无效/u);
  }
  assert.deepEqual(starts, []);
  for (const size of [8, 9, 10]) {
    const data = Buffer.concat([signature, Buffer.alloc(size - signature.length)]).toString('base64');
    const result = await provider.recognize({ image: 'data:image/png;base64,' + data });
    assert.equal(result.text, 'recognized');
  }
});

test('RapidOCR accepts bounded binary PNG scans for translation and snapshots the request bytes', async t => {
  const { provider, starts, received } = fixture();
  t.after(() => provider.close());
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const backing = new Uint8Array(signature.length + 6);
  backing.set(signature, 3);
  const image = backing.subarray(3, 3 + signature.length);
  await assert.rejects(provider.recognize({ image }), /格式或体积无效/u);
  await assert.rejects(provider.recognize({ image: new Uint8Array(20_000_001), forTranslation: true }), /格式或体积无效/u);
  await assert.rejects(provider.recognize({ image: Uint8Array.of(0xff, 0xd8, 0xff), forTranslation: true }), /内容与格式不符/u);
  assert.deepEqual(starts, []);

  const result = provider.recognize({ image, forTranslation: true });
  backing.fill(0);
  assert.equal((await result).text, 'recognized');
  assert.deepEqual(received, [signature]);
});

test('RapidOCR preserves decoded pixels, detection tensors, CTC scores and word quad ordering', t => {
  const portableRoot = path.join(__dirname, '..', '..');
  const runtime = path.join(portableRoot, 'rapid-runtime');
  const python = path.join(runtime, 'python', 'python.exe');
  const packages = path.join(runtime, 'packages');
  if (!fs.existsSync(python) || !fs.existsSync(packages)) {
    t.skip('The portable RapidOCR runtime is absent');
    return;
  }
  const workdir = fs.realpathSync.native(path.join(__dirname, '..'));
  const fixture = path.join(__dirname, 'fixtures', 'rapid-image-loader.py');
  const worker = path.join(workdir, 'desktop', 'rapid-evidence.py');
  const result = spawnSync(python, ['-X', 'utf8', '-I', '-B', fixture, packages, worker], {
    cwd: workdir, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, TMP: workdir, TEMP: workdir, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || result.error);
});
