const { execFile, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { prepareLocalVoiceText } = require('./local-voice-text.cjs');
const { conditionReadingWave, createReadingPcmStream } = require('./local-voice-pauses.cjs');
const { playableWave, conditionReferenceWave: conditionCloneWave, createReferencePcmStream } = require('./reference-voice-tone.cjs');
const indexedModels = require('./qwen-indexed-models.json');

const qwenVoiceId = 'local:zh-CN-qwen';
const weights = 'qwen3-tts-12hz-0.6b-customvoice-bf16.gguf';
const qwenCloneVoiceId = 'local:zh-CN-reference';
const qwenCloneUnavailable = 'qwen-clone-unavailable';
const qwenPairUnavailable = 'qwen-pair-unavailable';
const qwenConnectionTimeout = 'qwen-loopback-timeout';
const cloneWeights = 'qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf';
const sampleRate = 24_000;
const waveHeaderBytes = 44;
const maxWavBytes = waveHeaderBytes + 180 * sampleRate * 2;
const runtimeFiles = {
  'ggml.dll': 66560, 'ggml-base.dll': 686080, 'ggml-cuda.dll': 258514944, 'ggml-cpu-x64.dll': 806400,
  'cublas64_13.dll': 51870320, 'cublasLt64_13.dll': 460301424, 'cudart64_13.dll': 551024,
};
const packedExecutableSize = 41167872;
const tensorShardExecutableSize = 41186304;
const prefetchExecutableSize = 41206784;
const runtimeLayouts = [
  { 'audiocpp_server.exe': prefetchExecutableSize, 'zstd.dll': 1233080 },
  { 'audiocpp_server.exe': tensorShardExecutableSize },
  { 'audiocpp_server.exe': packedExecutableSize },
  { 'audiocpp_server.exe': 41150464 },
  { 'audiocpp_server.exe': 42733056, 'cufft64_12.dll': 256092784 },
];

function matchesInstalledFile(file, size, sha256) {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.size === size && fs.realpathSync.native(file) === file &&
    (!sha256 || createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sha256);
}

function indexedQwen(root, variant, packed = false, tensorShards) {
  const directory = path.join(root, 'indexed-models');
  const model = path.join(directory, variant);
  const legacySpecification = path.join(model, 'qwen3_tts.json');
  try {
    const specFile = fs.lstatSync(legacySpecification, { throwIfNoEntry: false });
    if (!specFile?.isFile()) return null;
    const files = { ...indexedModels.common, ...indexedModels[variant] };
    const sharing = variant === 'reference' ? indexedModels.referenceSharing : null;
    const usingSharedReference = sharing && specFile.size === sharing.specification.size;
    if (usingSharedReference) {
      files['reference/qwen3_tts.json'] = sharing.specification;
      for (const file of sharing.files) {
        files['customvoice/' + file] = files['reference/' + file];
        delete files['reference/' + file];
      }
    }
    if (packed) {
      if (sharing && !usingSharedReference) return null;
      delete files['weights/shared-text-embedding.gguf'];
      Object.assign(files, indexedModels.packed.common, indexedModels.packed[variant]);
    }
    if (tensorShards) {
      for (const file of Object.keys(files)) {
        const replacement = tensorShards.files[file];
        if (!replacement) continue;
        delete files[file];
        files[replacement.file] = { size: replacement.size };
      }
      Object.assign(files, tensorShards[variant]);
    }
    if (Object.entries(files).every(([file, { size, sha256 }]) =>
      matchesInstalledFile(path.join(directory, file), size, sha256))) {
      const filename = tensorShards ? 'qwen3_tts.astgguf.json' : 'qwen3_tts.astemb.json';
      const specification = packed ? path.join(model, filename) : legacySpecification;
      return { model, specification };
    }
  } catch { /* An optional indexed installation may be incomplete. */ }
  return null;
}

function qwenInstallation(voiceRoot, weightsFile = weights, weightsSize = 2157322464) {
  if (typeof voiceRoot !== 'string' || !path.isAbsolute(voiceRoot)) return null;
  const root = path.join(path.dirname(voiceRoot), 'qwen-narrator');
  const runtime = path.join(root, 'runtime');
  const model = path.join(root, weightsFile);
  const executable = path.join(runtime, 'audiocpp_server.exe');
  try {
    const layout = runtimeLayouts.find(layout => Object.entries({ ...layout, ...runtimeFiles })
      .every(([name, size]) => matchesInstalledFile(path.join(runtime, name), size)));
    if (!layout) return null;
    let variant;
    if (weightsFile === weights && weightsSize === 2157322464) variant = 'customvoice';
    if (weightsFile === cloneWeights && weightsSize === 2695186240) variant = 'reference';
    const prefetched = layout['audiocpp_server.exe'] === prefetchExecutableSize;
    const tensorShards = prefetched ? indexedModels.prefetchedTensorShards :
      layout['audiocpp_server.exe'] === tensorShardExecutableSize ? indexedModels.tensorShards : undefined;
    const packed = tensorShards || layout['audiocpp_server.exe'] === packedExecutableSize;
    const indexed = variant && ((tensorShards && indexedQwen(root, variant, true, tensorShards)) ||
      (packed && indexedQwen(root, variant, true)) || indexedQwen(root, variant));
    if (indexed) return { root, executable, ...indexed, ...(prefetched ? { tensorPrefetch: true } : {}) };
    if (matchesInstalledFile(model, weightsSize)) return { root, model, executable };
  } catch { /* An optional runtime may be absent or only partially installed. */ }
  return null;
}

function verifiedCloneRoot(root) {
  const expected = path.resolve(__dirname, '..', '..', 'qwen-narrator');
  const canonical = fs.realpathSync.native(root);
  const stat = fs.lstatSync(root);
  if (path.relative(expected, root) || path.relative(expected, canonical) || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('本地参考声线目录不在当前 ASTRA 包内。');
  }
  return canonical;
}

function readCloneReference(root, basename) {
  const audio = path.join(root, basename + '.wav');
  const transcript = path.join(root, basename + '.txt');
  try {
    if (![audio, transcript].every(file => fs.realpathSync.native(file) === file && fs.lstatSync(file).isFile())) return null;
    const text = fs.readFileSync(transcript, 'utf8').trim();
    return text && playableWave(fs.readFileSync(audio)) ? { audio, text } : null;
  } catch {
    return null;
  }
}

function qwenCloneInstallation(voiceRoot) {
  const installation = qwenInstallation(voiceRoot, cloneWeights, 2695186240);
  if (!installation) return null;
  try {
    const root = verifiedCloneRoot(installation.root);
    const reference = readCloneReference(root, 'local-reference-near') || readCloneReference(root, 'local-reference');
    return reference ? { ...installation, root, reference } : null;
  } catch {
    return null;
  }
}

function cloneFailure(cause) {
  return Object.assign(new Error('本地 Qwen 参考引擎不可用。', { cause }), { code: qwenCloneUnavailable });
}

function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.once('error', reject);
    socket.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const { port } = socket.address();
      socket.close(error => error ? reject(error) : resolve(port));
    });
  });
}

// Use a direct socket so neither redirects nor environment proxies can receive reader text.
function loopbackRequest(url, { method = 'GET', headers, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { agent: false, method, headers, signal }, response => {
      resolve({ ok: response.statusCode === 200, status: response.statusCode, body: response, headers: new Headers(response.headers) });
    });
    request.once('error', reject);
    request.end(body);
  });
}

async function boundedBody(response, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('本地千问响应超出限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function hasAudibleSamples(pcm, start = 0) {
  for (let offset = start; offset < pcm.length; offset += 2) {
    if (Math.abs(pcm.readInt16LE(offset)) >= 128) return true;
  }
  return false;
}

function requestSpeech(request, origin, body, signal) {
  const json = JSON.stringify(body);
  return request(origin + '/v1/audio/speech', { method: 'POST', signal, body: json,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) } });
}

function pcmWave(pcmChunks, dataBytes) {
  const header = Buffer.alloc(waveHeaderBytes);
  header.write('RIFF', 0);
  header.writeUInt32LE(dataBytes + header.length - 8, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, ...pcmChunks], header.length + dataBytes);
}

async function readPcmStream(response, { condition, signal, onPcm }) {
  if (!response.ok || response.headers?.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
    await boundedBody(response, 64 * 1024);
    return;
  }
  let receivedBytes = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    receivedBytes += chunk.length;
    if (receivedBytes > maxWavBytes - waveHeaderBytes) throw new Error('本地千问响应超出限制。');
    onPcm(condition.push(chunk));
  }
  signal.throwIfAborted();
  onPcm(condition.finish());
}

function queryDedicatedMemory(signal) {
  return new Promise(resolve => {
    if (process.platform !== 'win32' || !process.env.SystemRoot) { resolve(''); return; }
    const executable = path.resolve(process.env.SystemRoot, 'System32', 'nvidia-smi.exe');
    execFile(executable, ['--query-gpu=memory.total,memory.free', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 850, maxBuffer: 1024, signal },
      (error, output) => resolve(error ? '' : output));
  });
}

function residencyLimit(probe) {
  const match = typeof probe === 'string' && probe.trim().match(/^(\d+),\s*(\d+)$/u);
  if (!match) return 1;
  const total = Number(match[1]);
  const free = Number(match[2]);
  // Original models peaked at about 5.3 GiB in the measured session.
  return total >= 16_000 && free >= 8704 && free <= total ? 2 : 1;
}

function pairFailure(cause) {
  return Object.assign(new Error('无法共用本地千问语音进程。', { cause }), { code: qwenPairUnavailable });
}

function startQwenWorker(installation, { spawnProcess = spawn, request = loopbackRequest, temporaryRoot = tmpdir(),
  startupTimeout = 30_000, synthesisTimeout = 60_000, beforeStart, companion,
  getDedicatedMemory = queryDedicatedMemory } = {}) {
  const worker = new EventEmitter();
  const primary = installation.reference ? qwenCloneVoiceId : qwenVoiceId;
  const models = new Map([[primary, { installation, id: 'astra-' + randomUUID() }]]);
  if (companion) {
    models.set(primary === qwenVoiceId ? qwenCloneVoiceId : qwenVoiceId,
      { installation: companion, id: 'astra-' + randomUUID() });
  }
  const stopping = new AbortController();
  const active = new Map();
  const { promise: stopped, resolve: markStopped } = Promise.withResolvers();
  worker.stopped = stopped;
  let child;
  let temp;
  let directory;
  let owned;
  let startup;

  function cleanup() {
    if (!directory || !owned) return;
    try {
      const resolved = fs.realpathSync.native(directory);
      const stat = fs.lstatSync(directory, { bigint: true });
      if (resolved !== directory || path.dirname(resolved) !== temp || !stat.isDirectory() || stat.isSymbolicLink()
        || stat.dev !== owned.dev || stat.ino !== owned.ino) return;
      // Electron can exit before the native child's close event. Release the
      // config synchronously and retry locked scratch files on child close.
      const config = path.join(directory, 'server.json');
      if (fs.lstatSync(config, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(config);
      fs.rmSync(resolved, { recursive: true, force: true });
      owned = undefined;
      process.off('exit', cleanup);
    } catch { /* A native handle may briefly keep files locked on Windows. */ }
  }

  function kill() {
    try {
      if (!stopping.signal.aborted) {
        stopping.abort();
        if (child) child.kill();
      }
    } finally {
      cleanup();
      if (!child) markStopped();
    }
  }

  async function start() {
    if (beforeStart) await beforeStart;
    stopping.signal.throwIfAborted();
    const limit = companion ? residencyLimit(await getDedicatedMemory(stopping.signal).catch(() => '')) : 1;
    stopping.signal.throwIfAborted();
    const port = await freeLoopbackPort();
    stopping.signal.throwIfAborted();
    const hasReference = models.has(qwenCloneVoiceId);
    temp = hasReference ? verifiedCloneRoot(installation.root) : fs.realpathSync.native(temporaryRoot);
    directory = fs.mkdtempSync(path.join(temp, 'astra-qwen-'));
    owned = fs.lstatSync(directory, { bigint: true });
    process.once('exit', cleanup);
    const configPath = path.join(directory, 'server.json');
    const origin = `http://127.0.0.1:${port}`;
    fs.writeFileSync(configPath, JSON.stringify({
      host: '127.0.0.1', port, backend: 'cuda', threads: 4, lazy_load: Boolean(companion), max_loaded_models: limit,
      ...(limit === 2 ? { min_free_memory_mb: 2048 } : {}),
      log_request_body: false, max_request_body_bytes: 32768, busy_timeout_ms: companion ? 750 : 30_000,
      models: [...models].map(([voice, entry]) => ({
        id: entry.id, family: 'qwen3_tts', path: entry.installation.model.replaceAll('\\', '/'), task: 'tts', mode: 'streaming',
        ...(companion ? { lazy: voice !== primary } : {}),
        ...(entry.installation.specification ? { model_spec_override: entry.installation.specification.replaceAll('\\', '/') } : {}),
        ...(voice === qwenVoiceId ? { default_voice_preset: { voice_id: 'Dylan' } } : {}),
        session_options: { 'qwen3_tts.perf_mode': 'cuda_perf' },
      })),
    }), { flag: 'wx', mode: 0o600 });
    child = spawnProcess(installation.executable, ['--config', configPath, '--no-ui'], {
      cwd: hasReference ? temp : installation.root, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, TEMP: directory, TMP: directory, CUDA_CACHE_PATH: directory,
        ...(installation.tensorPrefetch ? { ASTRA_QWEN_PREFETCH_THREADS: '4' } : {}) },
    });
    child.once('error', error => {
      const wasRunning = !stopping.signal.aborted;
      stopping.abort();
      if (wasRunning && worker.listenerCount('error')) worker.emit('error', error);
    });
    child.once('exit', () => stopping.abort());
    child.once('close', (code, signal) => {
      stopping.abort();
      cleanup();
      process.off('exit', cleanup);
      markStopped();
      worker.emit('exit', code, signal);
    });

    async function list(signal) {
      const response = await request(origin + '/v1/models', { signal });
      const data = JSON.parse((await boundedBody(response, 64 * 1024)).toString('utf8'));
      return response.ok && Array.isArray(data.data) ? data.data : [];
    }
    function probe() {
      return AbortSignal.any([stopping.signal, AbortSignal.timeout(500)]);
    }
    const deadline = performance.now() + startupTimeout;
    let connectionTimedOut = false, timedOutSince;
    while (performance.now() < deadline) {
      stopping.signal.throwIfAborted();
      try {
        const ready = await list(probe());
        connectionTimedOut = false;
        timedOutSince = undefined;
        const configured = ready.filter(model => model.configured && model.family === 'qwen3_tts');
        if ([...models.values()].every(entry => configured.some(model => model.id === entry.id)) &&
            configured.some(model => model.id === models.get(primary).id && model.loaded)) {
          return { origin, isLoaded: async id => (await list(probe())).some(model => model.id === id && model.loaded) };
        }
      } catch (error) {
        // Connection refused is normal while CUDA starts. A TCP timeout is
        // distinct from a successfully connected model still loading.
        connectionTimedOut = error.code === 'ETIMEDOUT';
        if (!connectionTimedOut) timedOutSince = undefined;
        else {
          timedOutSince ??= performance.now();
          if (performance.now() - timedOutSince >= 3000) break;
        }
      }
      await wait(100, undefined, { signal: stopping.signal });
    }
    if (connectionTimedOut) throw Object.assign(new Error('本地千问语音服务连接超时。'), { code: qwenConnectionTimeout });
    throw new Error('本地千问语音启动超时。');
  }

  async function synthesize(message, transaction) {
    const cancelled = transaction.controller.signal;
    const voice = message.warmup
      ? message.warmup === 'qwen-clone' ? qwenCloneVoiceId : qwenVoiceId
      : message.segments[0]?.voice;
    const entry = models.get(voice);
    if (!entry || message.segments?.some(segment => segment.voice !== voice)) {
      throw new Error('本地千问请求含有其他声线。');
    }
    const { id, installation: { reference } } = entry;
    transaction.reference = Boolean(reference);
    startup ??= start();
    const { origin, isLoaded } = await startup.catch(error => {
      throw companion ? pairFailure(error) : reference ? cloneFailure(error) : error;
    });
    stopping.signal.throwIfAborted();
    cancelled.throwIfAborted();
    if (message.warmup) {
      const warmed = !companion || await isLoaded(id).catch(() => false);
      return { id: message.requestId, warmed };
    }
    const text = prepareLocalVoiceText(message.segments.map(segment => segment.text).join(''), 'qwen');
    if (!text) throw new Error('没有可以朗读的文字。');
    const startedAt = performance.now();
    const reading = message.purpose === 'reading';
    const tail = /[,，、;；:：][”’"'）)】》」』]*$/u.test(text) ? 'clause' : 'sentence';
    const cloneAudio = seed => ({ model: id, input: text, language: 'zh',
      voice_ref: reference.audio.replaceAll('\\', '/'), reference_text: reference.text,
      seed, do_sample: true, temperature: 0.75,
      options: { language: 'zh', seed, subtalker_do_sample: false, x_vector_only_mode: false },
    });
    const dylanAudio = seed => ({ model: id, voice: 'Dylan', input: text, language: 'zh', seed,
      instructions: '以清晰、稳定、自然的普通话准确朗读原文，保持连贯均匀的叙述，不添加任何原文之外的声音。',
      do_sample: false,
      options: { voice_id: 'Dylan', seed, language: 'zh', subtalker_do_sample: false },
    });
    const synthesisSignal = () => AbortSignal.any([stopping.signal, cancelled, AbortSignal.timeout(synthesisTimeout)]);
    transaction.nativeStarted = true;

    if (reading && message.stream === true) {
      const signal = synthesisSignal();
      const pcmChunks = [];
      const leading = [];
      const condition = reference ? createReferencePcmStream({ tail }) : createReadingPcmStream({ tail });
      let dataBytes = 0;
      let firstPcmMs;
      try {
        const response = await requestSpeech(request, origin, {
          ...(reference ? cloneAudio(237) : dylanAudio(237)), response_format: 'pcm', stream_format: 'audio', stream: true,
        }, signal);
        if (companion && (response.status === 503 || response.status === 507)) {
          await boundedBody(response, 64 * 1024);
          throw pairFailure();
        }
        transaction.pcmResponse = response.ok && response.headers?.get('content-type')?.split(';')[0] === 'application/octet-stream';
        const emit = pcm => {
          pcmChunks.push(pcm);
          dataBytes += pcm.length;
          if (!cancelled.aborted) worker.emit('message', { id: message.requestId, pcm });
        };
        await readPcmStream(response, { condition, signal, onPcm(pcm) {
          if (!pcm.length) return;
          if (!reference && firstPcmMs === undefined && !hasAudibleSamples(pcm)) {
            leading.push(pcm);
            return;
          }
          firstPcmMs ??= Math.round(performance.now() - startedAt);
          for (const prefix of leading.splice(0)) emit(prefix);
          emit(pcm);
        } });
        if (dataBytes) return { id: message.requestId, wave: pcmWave(pcmChunks, dataBytes),
          generationRate: 1, timing: { streamed: true, firstPcmMs, synthesisMs: Math.round(performance.now() - startedAt) } };
      } catch (error) {
        // Once any audio is delivered, do not restart the paragraph under it.
        if (dataBytes || cancelled.aborted || stopping.signal.aborted || error.code === qwenPairUnavailable) throw error;
        if (companion && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code)) throw pairFailure(error);
      }
    }

    transaction.pcmResponse = false;
    // Greedy decoding keeps the narration on the input text instead of sampling
    // coughs, breaths and other paralinguistic tokens into an otherwise clean take.
    let wave;
    let seedUsed;
    // A few short or mixed-language fragments can deterministically collapse to
    // near-silence. Try a bounded set of fixed greedy seeds, never random sampling.
    for (const seed of [237, 238, 239]) {
      const body = { ...(reference ? cloneAudio(seed) : dylanAudio(seed)), response_format: 'wav' };
      let response;
      let candidate;
      try {
        response = await requestSpeech(request, origin, body, synthesisSignal());
        candidate = await boundedBody(response, maxWavBytes);
      } catch (error) {
        if (companion && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(error.code)) throw pairFailure(error);
        throw reference ? cloneFailure(error) : error;
      }
      if (companion && (response.status === 503 || response.status === 507)) throw pairFailure();
      if (!response.ok || !playableWave(candidate)) {
        const error = new Error('本地千问模型未返回有效音频。');
        throw reference && (response.ok || response.status >= 500) ? cloneFailure(error) : error;
      }
      if (!hasAudibleSamples(candidate, waveHeaderBytes)) continue;
      wave = reference ? conditionCloneWave(candidate) : candidate;
      seedUsed = seed;
      break;
    }
    if (!wave) throw new Error('本地千问模型未能生成可听清的语音。');
    const audio = reading ? conditionReadingWave(wave, { tail, trimInternal: false }) : wave;
    return { id: message.requestId, wave: audio, generationRate: 1,
      timing: { synthesisMs: Math.round(performance.now() - startedAt), seed: seedUsed,
        retries: seedUsed === 237 ? 0 : seedUsed === 238 ? 1 : 2 } };
  }

  function cancelledReply(id, reusable = false, modelReady = false) {
    if (!stopping.signal.aborted) worker.emit('message', { id, error: true, errorCode: 'cancelled', reusable, modelReady });
  }

  worker.kill = kill;
  worker.cancel = (id, done) => {
    const transaction = active.get(id);
    if (!transaction) { done?.(); return; }
    if (!transaction.nativeStarted) {
      // A new sentence can attach to the same CUDA startup. No obsolete text
      // has reached the native model yet.
      transaction.cancelledBeforeNative = true;
      transaction.controller.abort();
      queueMicrotask(() => cancelledReply(id, true));
    } else {
      // Closing an active PCM response lets the bundled native server stop at
      // its next write and keeps the loaded voice available for the new text.
      transaction.controller.abort();
    }
    done?.();
  };
  worker.send = (message, done) => {
    if (stopping.signal.aborted) { done?.(new Error('本地千问进程已关闭。')); return; }
    const transaction = { controller: new AbortController() };
    active.set(message.requestId, transaction);
    done?.();
    void synthesize(message, transaction).then(response => {
      if (stopping.signal.aborted || transaction.cancelledBeforeNative) return;
      if (transaction.controller.signal.aborted) {
        cancelledReply(message.requestId, transaction.pcmResponse === true, transaction.pcmResponse === true);
      } else worker.emit('message', response);
    }, error => {
      if (stopping.signal.aborted || transaction.cancelledBeforeNative) return;
      if (transaction.controller.signal.aborted) {
        cancelledReply(message.requestId, transaction.pcmResponse === true, transaction.pcmResponse === true);
        return;
      }
      worker.emit('message', { id: message.requestId, error: true,
        connectionTimedOut: error.code === qwenConnectionTimeout || error.cause?.code === qwenConnectionTimeout,
        errorCode: transaction.reference || error.code === qwenPairUnavailable ? error.code : undefined });
      kill();
    }).finally(() => active.delete(message.requestId));
  };
  return worker;
}

module.exports = { qwenVoiceId, qwenInstallation, startQwenWorker, qwenCloneVoiceId, qwenCloneInstallation,
  qwenCloneUnavailable, qwenPairUnavailable, conditionCloneWave };
