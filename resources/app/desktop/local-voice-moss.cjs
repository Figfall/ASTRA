const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { prepareLocalVoiceText } = require('./local-voice-text.cjs');

const mossVoiceId = 'local:zh-CN-narrator';
const maxResponse = 32 * 1024 * 1024;

function openMossInstallation(voiceRoot) {
  if (!voiceRoot || !path.isAbsolute(voiceRoot)) return null;
  const resources = path.dirname(voiceRoot);
  const root = path.join(resources, 'openmoss-narrator');
  const python = path.join(resources, 'rapid-runtime', 'python', 'python.exe');
  const onnxPackages = path.join(resources, 'rapid-runtime', 'packages');
  const fastOnnxPackages = path.join(resources, 'openmoss-ort');
  const verifiedFile = file => fs.realpathSync.native(file) === file && fs.statSync(file).isFile();
  try {
    const files = [python, path.join(root, 'ort_cpu_runtime.py'), path.join(root, 'bundle-receipt.json'),
      path.join(root, 'models', 'MOSS-TTS-Nano-100M-ONNX', 'browser_poc_manifest.json')];
    if (!files.every(verifiedFile)) return null;
    if (fs.realpathSync.native(onnxPackages) !== onnxPackages || !fs.statSync(onnxPackages).isDirectory()) return null;
  } catch { return null; }
  const installation = { root, python, onnxPackages };
  try {
    const files = ['onnxruntime/__init__.py', 'onnxruntime/capi/onnxruntime.dll',
      'onnxruntime/capi/onnxruntime_pybind11_state.pyd'];
    if (files.every(file => verifiedFile(path.join(fastOnnxPackages, file)))) {
      installation.fastOnnxPackages = fastOnnxPackages;
    }
  } catch { /* This bundle supports the baseline runtime as well. */ }
  return installation;
}

function launchMossWorker({ root, python, onnxPackages, fastOnnxPackages, preferPerformanceCores }, spawnProcess) {
  const script = path.join(__dirname, 'openmoss-narrator.py');
  const args = ['-I', '-B', '-u', '-X', 'utf8', script, '--root', root, '--onnx-packages', onnxPackages];
  if (preferPerformanceCores) args.push('--prefer-performance-cores');
  if (fastOnnxPackages) args.push('--fast-onnx-packages', fastOnnxPackages);
  const child = spawnProcess(python, args, {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const worker = new EventEmitter();
  let remaining = '';
  let failed = false;
  function fail(error) {
    if (failed) return;
    failed = true;
    if (worker.listenerCount('error')) worker.emit('error', error);
  }
  child.once('error', fail);
  child.once('exit', (code, signal) => worker.emit('exit', code, signal));
  child.stdin.on('error', fail);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (failed) return;
    remaining += chunk;
    if (remaining.length > maxResponse) { fail(new Error('本地说书音频超出限制。')); return; }
    let end;
    while ((end = remaining.indexOf('\n')) >= 0) {
      const line = remaining.slice(0, end);
      remaining = remaining.slice(end + 1);
      let reply;
      try { reply = JSON.parse(line); }
      catch { fail(new Error('本地说书模型返回了无效数据。')); return; }
      worker.emit('message', { id: reply.id, error: reply.ok !== true, errorCode: reply.error,
        warmed: reply.ok === true && !reply.audio,
        wave: reply.audio, generationRate: reply.generationRate, modelReady: reply.modelReady === true,
        timing: reply.timing });
    }
  });
  worker.kill = () => { failed = true; child.stdin.destroy(); child.kill(); };
  worker.send = (request, done) => {
    const payload = { id: request.requestId, op: request.warmup ? 'warmup' : 'synthesize', voice: 'Junhao' };
    if (!request.warmup) {
      const text = request.segments.map(segment => segment.text).join('');
      payload.text = prepareLocalVoiceText(text, 'openmoss', request.purpose, { spellAcronyms: request.spellAcronyms });
    }
    child.stdin.write(JSON.stringify(payload) + '\n', 'utf8', done);
  };
  worker.cancel = (id, done) => {
    child.stdin.write(JSON.stringify({ id, op: 'cancel' }) + '\n', 'utf8', done);
  };
  return worker;
}

function startMossWorker(installation, spawnProcess = spawn) {
  if (!installation.fastOnnxPackages) return launchMossWorker(installation, spawnProcess);
  const worker = new EventEmitter();
  const pending = new Map();
  let current;
  let canRetry = true;

  function sendTo(child, entry) {
    child.send(entry.request, error => {
      if (current !== child) return;
      if (error && retry(child)) return;
      const done = entry.done;
      entry.done = undefined;
      if (error) pending.delete(entry.request.requestId);
      done?.(error);
    });
  }

  function retry(child) {
    if (current !== child || !canRetry) return false;
    canRetry = false;
    current = undefined;
    child.kill();
    try {
      connect(false);
      for (const [id, entry] of pending) {
        if (entry.cancelling) {
          pending.delete(id);
          worker.emit('message', { id, error: true, errorCode: 'cancelled' });
        } else sendTo(current, entry);
      }
    } catch (error) {
      if (worker.listenerCount('error')) worker.emit('error', error);
    }
    return true;
  }

  function connect(fast) {
    const child = launchMossWorker(
      fast ? installation : { ...installation, fastOnnxPackages: undefined }, spawnProcess,
    );
    current = child;
    child.on('message', response => {
      const entry = pending.get(response.id);
      if (current !== child || !entry) return;
      if (!entry.cancelling && response.error &&
          (response.errorCode === 'warmup-failed' || response.errorCode === 'synthesis-failed') &&
          retry(child)) return;
      // Warmup only opens the graphs. Confirm the runtime after its first WAV.
      if (!response.error && response.wave) canRetry = false;
      pending.delete(response.id);
      worker.emit('message', response);
    });
    child.on('error', error => {
      if (current === child && !retry(child) && worker.listenerCount('error')) worker.emit('error', error);
    });
    child.on('exit', (code, signal) => {
      if (current === child && !retry(child)) worker.emit('exit', code, signal);
    });
  }

  try { connect(true); }
  catch {
    canRetry = false;
    connect(false);
  }
  worker.send = (request, done) => {
    const entry = { request, done };
    pending.set(request.requestId, entry);
    sendTo(current, entry);
  };
  worker.cancel = (id, done) => {
    const entry = pending.get(id);
    if (!entry) return done();
    entry.cancelling = true;
    const child = current;
    child.cancel(id, error => { if (current === child) done(error); });
  };
  worker.kill = () => {
    const child = current;
    current = undefined;
    pending.clear();
    child?.kill();
  };
  return worker;
}

module.exports = { mossVoiceId, openMossInstallation, startMossWorker };
