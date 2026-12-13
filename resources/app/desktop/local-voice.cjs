const { fork } = require('node:child_process');
const fs = require('node:fs');
const { availableParallelism, totalmem } = require('node:os');
const path = require('node:path');
const { byId, catalogue, installedModels, zipvoiceReference } = require('./local-voice-config.cjs');
const { mossVoiceId } = require('./local-voice-moss.cjs');
const { qwenVoiceId, startQwenWorker, qwenCloneVoiceId,
  qwenCloneUnavailable, qwenPairUnavailable } = require('./local-voice-qwen.cjs');
const cloneFamily = 'qwen-clone';
const isQwenFamily = family => family === 'qwen' || family === cloneFamily;

const requestIdPattern = /^[A-Za-z0-9_-]{1,80}$/u;
const workerFile = path.join(__dirname, 'local-voice-worker.cjs');
const mossCacheLimit = 32 * 1024 * 1024;
const mossCacheClips = 48;
const mossReaderIdleTimeout = 900_000;
const cloneReaderIdleTimeout = 300_000;

function voiceWorkerExecutable(root) {
  if (!root) return null;
  const bundled = path.join(root, 'bin', 'node.exe');
  const stat = fs.lstatSync(bundled, { throwIfNoEntry: false });
  if (stat?.isFile() && stat.size > 0) return bundled;
  return process.execPath;
}

function voiceModel(voice) {
  if (voice === qwenVoiceId) return 'qwen';
  return byId.get(voice)?.model;
}

function normalizeRequest(input, allowLegacyNarrator = false) {
  const supported = id => id === qwenVoiceId ? allowLegacyNarrator : byId.has(id);
  const { requestId, text, voice, purpose = 'reading', generationRate = 1 } = input || {};
  if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) throw new Error('本地语音请求编号无效。');
  if (!supported(voice)) throw new Error('未找到这条本地声线。');
  if (purpose !== 'reading' && purpose !== 'preview') throw new Error('本地语音用途无效。');
  if (!Number.isFinite(generationRate) || generationRate < 1 || generationRate > 2) throw new Error('本地语音合成速度无效。');
  if (typeof text !== 'string' || !text.trim() || text.length > 5000) throw new Error('本地语音文字为空或超过长度限制。');
  let segments = [{ text, voice }];
  if (input.segments != null) {
    if (!Array.isArray(input.segments) || !input.segments.length || input.segments.length > 60) throw new Error('本地语音分段无效。');
    segments = input.segments.map(({ text: part, voice: speaker } = {}) => {
      if (typeof part !== 'string' || part.length > text.length || !supported(speaker)) {
        throw new Error('本地语音分段无效。');
      }
      return { text: part, voice: speaker };
    });
    if (segments.map(part => part.text).join('') !== text) throw new Error('本地语音分段与原文不一致。');
  }
  return { requestId, purpose, segments, generationRate, spellAcronyms: input.spellAcronyms === true };
}

function makeLocalVoice({ root, timeout = 90_000, idleTimeout = 60_000, mossCancelTimeout = 900,
  parallelism = availableParallelism(), memoryBytes = totalmem(), forkProcess = fork,
  // Use the bundled offline reference model. Native server backends require explicit injection.
  qwenInstallation = null, forkQwen = startQwenWorker,
  cloneInstallation = null, forkClone = startQwenWorker,
  forkPairedQwen = forkQwen === startQwenWorker && forkClone === startQwenWorker ? startQwenWorker : undefined } = {}) {
  const referenceRequests = new Set();
  const gpuShutdowns = new Map();
  let cloneDisabled = false;
  let nativeRetryAt = 0;
  const connectionFailure = () => new Error('连接本机千问语音服务超时（127.0.0.1）。请稍后重试或选择其他声线。');
  let pairEnabled = Boolean(forkPairedQwen && qwenInstallation?.executable &&
    qwenInstallation.executable === cloneInstallation?.executable && qwenInstallation.root === cloneInstallation.root);
  const narrators = {
    qwen: { id: qwenVoiceId, name: '沉浸天津口音男声', installation: qwenInstallation, launch: forkQwen },
    [cloneFamily]: { id: qwenCloneVoiceId, get installation() { return cloneDisabled || performance.now() < nativeRetryAt ? null : cloneInstallation; },
      launch: forkClone },
  };
  const readingParallelism = parallelism >= 6 && memoryBytes >= 8 * 1024 ** 3
    ? parallelism >= 8 && memoryBytes >= 24 * 1024 ** 3 ? 3 : 2 : 1;
  const workers = new Set();
  const keepNarratorReaderWarm = memoryBytes >= 16 * 1024 ** 3;
  const mossClips = new Map();
  let mossCacheBytes = 0;
  let messageSequence = 0;
  let closed = false;

  function finishWarmup(state, loaded) {
    const warming = state.warming;
    if (!warming) return;
    state.warming = null;
    clearTimeout(warming.timer);
    if (loaded) state.models.add(warming.model);
    warming.resolve(loaded);
  }

  function finishCancellation(active) {
    clearTimeout(active.cancellation.timer);
    active.reject(new Error('本地语音请求已取消。'));
    active.cancellation.resolve(true);
  }

  function scheduleIdle(state) {
    if (state.pending || state.warming) return;
    clearTimeout(state.timer);
    const primary = keepNarratorReaderWarm && state.purpose === 'reading' &&
      ['openmoss', 'qwen', cloneFamily].some(model => state.models.has(model)) &&
      [...workers].find(worker => worker.purpose === 'reading' && worker.family === state.family) === state;
    const readerIdleTimeout = state.family === cloneFamily ? cloneReaderIdleTimeout : mossReaderIdleTimeout;
    const limit = primary ? Math.max(idleTimeout, readerIdleTimeout) : idleTimeout;
    state.timer = setTimeout(() => retire(state), limit);
    state.timer.unref();
  }

  function retire(state, error) {
    if (!workers.delete(state)) return;
    clearTimeout(state.timer);
    finishWarmup(state, false);
    const active = state.pending;
    state.pending = null;
    if (active?.cancellation) finishCancellation(active);
    else active?.reject(error ?? new Error('本地语音请求已取消。'));
    if (isQwenFamily(state.family) && state.worker.stopped) {
      const stopped = state.worker.stopped;
      gpuShutdowns.set(stopped, state.family);
      void stopped.then(() => gpuShutdowns.delete(stopped));
    }
    state.worker.kill();
  }

  function startSherpa() {
    const execPath = voiceWorkerExecutable(root);
    if (!execPath) throw new Error('未安装本地语音运行时。');
    const env = { ...process.env };
    // A separately installed Node binary can use a different V8 serializer.
    const binaryWave = execPath === process.execPath;
    if (binaryWave && process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    else delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    return forkProcess(workerFile, binaryWave ? [root, '--binary-wave'] : [root], {
      execPath, cwd: root, execArgv: [], windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: binaryWave ? 'advanced' : 'json',
      env,
    });
  }

  function failureFor(state, message) {
    const error = new Error(message);
    if (state.paired && !closed && !state.pending?.cancellation && !state.pending?.deliveredAudio &&
        (state.pending || state.warming)) {
      if (state.warming && !state.pending) pairEnabled = false;
      error.code = qwenPairUnavailable;
      return error;
    }
    if (state.family === cloneFamily && !closed && !state.pending?.cancellation && (state.pending || state.warming)) {
      cloneDisabled = true;
      error.code = qwenCloneUnavailable;
    }
    return error;
  }

  function claimGpu(family, purpose) {
    if (!isQwenFamily(family)) return true;
    if (pairEnabled) {
      const native = [...workers].filter(state => isQwenFamily(state.family));
      const state = native[0];
      if (native.length === 1 && state.paired && !state.abandoned && !state.pending && !state.warming) {
        state.family = family;
        state.purpose = purpose;
        return true;
      }
    }
    if (family === cloneFamily) {
      const readers = [...workers];
      if (readers.some(state => state.family === 'qwen' && (state.pending || state.warming))) return false;
      const clone = readers.find(state => state.family === cloneFamily);
      if (clone && clone.purpose !== purpose) {
        if (clone.pending || clone.warming) return false;
        clone.purpose = purpose;
      }
      for (const state of readers) if (state.family === 'qwen') retire(state);
    } else {
      const clone = [...workers].find(state => state.family === cloneFamily);
      if (clone?.pending || clone?.warming) return false;
      if (clone) retire(clone);
    }
    return true;
  }

  function start(purpose, family) {
    const narrator = narrators[family];
    let installation = narrator?.installation;
    if (family === 'openmoss') {
      // Constraining both narrators to the same cores can delay lookahead.
      const preferPerformanceCores = purpose === 'reading' &&
        ![...workers].some(worker => worker.purpose === 'reading' && worker.family === family);
      installation = { ...installation, preferPerformanceCores };
    }
    const shuttingDown = isQwenFamily(family) ? [...gpuShutdowns.keys()] : [];
    const paired = pairEnabled && !cloneDisabled && isQwenFamily(family) &&
      ![...workers].some(state => isQwenFamily(state.family));
    const options = shuttingDown.length ? { beforeStart: Promise.all(shuttingDown) } : {};
    const worker = paired ? forkPairedQwen(installation, { ...options,
      companion: family === cloneFamily ? qwenInstallation : cloneInstallation })
      : narrator ? narrator.launch(installation, options) : startSherpa();
    const state = { purpose, family, worker, paired, pending: null, warming: null, timer: null, models: new Set() };
    workers.add(state);
    const failed = () => {
      if (workers.has(state)) retire(state, failureFor(state, '无法运行本地语音合成进程。'));
    };
    worker.once('error', failed);
    worker.once('exit', failed);
    worker.once('disconnect', failed);
    worker.on('message', response => {
      if (!workers.has(state)) return;
      const activeFamily = state.family;
      // Startup is shared by warmup and foreground synthesis. A timed-out
      // loopback connection affects both Qwen voices, including a paired process.
      if (isQwenFamily(activeFamily) && response?.connectionTimedOut &&
          (response.id === state.warming?.messageId || response.id === state.pending?.messageId)) {
        nativeRetryAt = performance.now() + 5000;
        const error = connectionFailure();
        if (activeFamily === cloneFamily && !state.pending?.deliveredAudio) error.code = qwenCloneUnavailable;
        retire(state, error);
        return;
      }
      if (state.warming && response?.id === state.warming.messageId) {
        if (state.paired && response.errorCode === qwenPairUnavailable) pairEnabled = false;
        if (activeFamily === cloneFamily && response.errorCode === qwenCloneUnavailable) cloneDisabled = true;
        finishWarmup(state, response.warmed === true && !response.error);
        scheduleIdle(state);
        return;
      }
      const active = state.pending;
      if (!active || response?.id !== active.messageId) return;
      const chunk = response.pcm;
      if (Buffer.isBuffer(chunk) || typeof chunk === 'string') {
        if (!active.onChunk || active.cancellation) return;
        const pcm = Uint8Array.from(typeof chunk === 'string' ? Buffer.from(chunk, 'base64') : chunk);
        if (!pcm.length || pcm.length % 2) return;
        try {
          active.deliveredAudio = true;
          active.onChunk({ requestId: active.id, pcm, sampleRate: 24_000 });
        } catch (error) {
          retire(state, error);
        }
        return;
      }
      clearTimeout(state.timer);
      state.pending = null;
      const wave = response.wave;
      const binaryWave = Buffer.isBuffer(wave);
      if (active.cancellation) {
        if (isQwenFamily(activeFamily) && response.reusable === true) state.abandoned = false;
        if (response.modelReady || (!response.error && (binaryWave || typeof wave === 'string'))) {
          for (const model of active.models) state.models.add(model);
        }
        finishCancellation(active);
        scheduleIdle(state);
        return;
      }
      const audio = binaryWave ? wave : typeof wave === 'string' ? Buffer.from(wave, 'base64') : null;
      if (response.error || !audio || audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF') {
        const error = new Error('本地语音模型未生成有效音频。');
        if (activeFamily === 'openmoss') error.code = 'openmoss-synthesis';
        if (state.paired && !active.deliveredAudio && response.errorCode === qwenPairUnavailable) error.code = qwenPairUnavailable;
        if (activeFamily === cloneFamily && response.errorCode === qwenCloneUnavailable) {
          cloneDisabled = true;
          error.code = qwenCloneUnavailable;
        }
        active.reject(error);
      } else {
        for (const model of active.models) state.models.add(model);
        const result = { audio: Uint8Array.from(audio), mimeType: 'audio/wav', generationRate: narrators[activeFamily] ? 1 : active.generationRate };
        if (isQwenFamily(activeFamily) || active.models.has('zipvoice')) {
          const synthesisMs = response.timing?.synthesisMs;
          result.timing = { backend: isQwenFamily(activeFamily) ? activeFamily : 'zipvoice',
            ...(Number.isFinite(synthesisMs) ? { synthesisMs } : {}) };
          if (active.onChunk) {
            result.timing.streamed = response.timing?.streamed === true;
            const firstPcmMs = response.timing?.firstPcmMs;
            if (Number.isFinite(firstPcmMs)) result.timing.firstPcmMs = firstPcmMs;
          }
        }
        if (activeFamily === 'openmoss') {
          const load = response.timing?.modelLoadMs;
          const synthesis = response.timing?.synthesisMs;
          result.timing = { cacheHit: false, workerWarm: active.workerWarm,
            workerElapsedMs: Math.round(performance.now() - active.dispatchedAt),
            ...(Number.isFinite(load) && load >= 0 ? { modelLoadMs: load } : {}),
            ...(Number.isFinite(synthesis) && synthesis >= 0 ? { synthesisMs: synthesis } : {}),
          };
          if (typeof response.timing?.workerWarm === 'boolean') result.timing.workerWarm = response.timing.workerWarm;
        }
        active.resolve(result);
      }
      scheduleIdle(state);
    });
    return state;
  }

  const hasReference = id => !byId.get(id)?.reference || Boolean(root && zipvoiceReference(root, id));

  function status() {
    const installed = !closed && voiceWorkerExecutable(root) ? installedModels(root) : new Set();
    const voices = catalogue.map(({ id, name, locale, gender, model }) => ({ id, name, locale, gender,
      available: (installed.has(model) && hasReference(id)) || (!closed && id === qwenCloneVoiceId && !!narrators[cloneFamily].installation) }));
    for (const { id, name, installation } of Object.values(narrators)) {
      if (installation && !closed && !byId.has(id)) voices.push({ id, name, locale: 'zh-CN', gender: 'male', available: true });
    }
    return { available: voices.some(voice => voice.available), voices, readingParallelism,
      referenceStreaming: canStreamReference(), dylanStreaming: canStreamDylan() };
  }

  function send(state, request, failed) {
    const onSend = error => { if (error) failed(); };
    try { state.worker.send(request, onSend); } catch { failed(); }
  }

  async function warmup(voice) {
    const model = voice === qwenCloneVoiceId && narrators[cloneFamily].installation ? cloneFamily : voiceModel(voice);
    if (closed || !model || !hasReference(voice)) return false;
    const narrator = narrators[model];
    const family = narrator ? model : 'sherpa';
    if (narrator ? !narrator.installation : !installedModels(root).has(model) || !voiceWorkerExecutable(root)) return false;
    if (isQwenFamily(family) && performance.now() < nativeRetryAt) return false;
    if (!claimGpu(family, 'reading')) return false;
    const allReading = [...workers].filter(state => state.purpose === 'reading');
    const reading = allReading.filter(state => state.family === family);
    const loaded = reading.find(state => !state.paired && state.models.has(model));
    if (loaded) {
      if (keepNarratorReaderWarm && (family === 'openmoss' || family === cloneFamily)) scheduleIdle(loaded);
      return true;
    }
    const alreadyWarming = reading.find(state => state.warming)?.warming;
    if (alreadyWarming) return alreadyWarming.model === model ? alreadyWarming.promise : false;
    if (allReading.some(state => state.pending)) return false;
    if (!reading.length && allReading.length >= readingParallelism) retire(allReading[0]);
    const state = reading[0] || start('reading', family);
    clearTimeout(state.timer);
    const { promise, resolve } = Promise.withResolvers();
    const warming = { model, messageId: `voice-${++messageSequence}`, promise, resolve };
    state.warming = warming;
    warming.timer = setTimeout(() => {
      if (state.pending) finishWarmup(state, false);
      else retire(state, failureFor(state, '本地语音预热超时。'));
    }, timeout);
    warming.timer.unref();
    send(state, { requestId: warming.messageId, warmup: model }, () => {
      if (state.warming === warming) retire(state, failureFor(state, '无法向本地语音进程提交请求。'));
    });
    const warmed = await promise;
    // Let an in-flight synthesis handle the paired-to-standalone retry. It may
    // still be waiting for the worker's failure message or exit notification.
    if (!warmed && (state.pending || !workers.has(state))) return false;
    if (!warmed && state.paired && !pairEnabled && !closed) {
      retire(state);
      return warmup(voice);
    }
    return !warmed && family === cloneFamily && cloneDisabled && !closed ? warmup(voice) : warmed;
  }

  async function renderRequest(request, preferredModel, onChunk) {
    if (closed) throw new Error('本地语音服务已关闭。');
    const models = new Set(preferredModel ? [preferredModel] : request.segments.map(segment => voiceModel(segment.voice)));
    const family = [...models].find(model => narrators[model]) || 'sherpa';
    const narrator = narrators[family];
    if (isQwenFamily(family) && performance.now() < nativeRetryAt) throw connectionFailure();
    if (narrator && models.size > 1) throw new Error('当前本机朗读引擎请使用同一声线。');
    let available = false;
    if (!closed) {
      if (narrator) available = Boolean(narrator.installation);
      else {
        const installed = installedModels(root);
        available = [...models].every(model => installed.has(model)) && request.segments.every(part => hasReference(part.voice));
      }
    }
    if (!available) throw new Error('未安装所选本地声线。');
    const { purpose, requestId } = request;
    // Let the player handle rate changes for Supertonic and reference speech.
    const generationRate = models.has('supertonic') || models.has('zipvoice') || family === cloneFamily ? 1 : request.generationRate;
    if ([...workers].some(state => state.pending?.id === requestId)) throw new Error('本地语音请求编号重复。');
    if (!claimGpu(family, purpose)) throw new Error('本地语音正在合成，请稍后重试。');
    const existing = [...workers];
    // PCM streams cancelled at the transport and requests that never reached
    // the model can reuse the worker. Replace a session with abandoned work.
    if (isQwenFamily(family)) {
      for (const state of existing) {
        if (state.purpose === purpose && state.family === family && state.abandoned && !state.pending) retire(state);
      }
    }
    const candidates = existing.filter(state => workers.has(state) && state.purpose === purpose);
    const free = candidates.filter(state => !state.pending && state.family === family);
    const idle = free.find(state => models.has(state.warming?.model))
      || free.find(state => [...models].every(model => state.models.has(model))) || free[0];
    if (!idle && purpose === 'reading' && isQwenFamily(family) && candidates.some(state => state.family === family)) {
      throw new Error('本地语音正在合成，请稍后重试。');
    }
    if (!idle && purpose === 'reading' && candidates.length >= readingParallelism) {
      const replace = candidates.find(state => !state.pending && state.family !== family);
      if (!replace) throw new Error('本地语音正在合成，请稍后重试。');
      retire(replace);
    }
    if (!idle && purpose === 'preview' && candidates.length) {
      retire(candidates[0], new Error('本地语音请求已取消。'));
    }
    const state = idle || start(purpose, family);
    clearTimeout(state.timer);
    const pending = new Promise((resolve, reject) => {
      const active = { id: requestId, messageId: `voice-${++messageSequence}`, generationRate, models, resolve, reject,
        onChunk, workerWarm: state.models.has('openmoss'), dispatchedAt: performance.now() };
      state.pending = active;
      state.timer = setTimeout(() => retire(state, failureFor(state, '本地语音合成超时。')), timeout);
      send(state, { ...request, requestId: active.messageId, generationRate, ...(onChunk ? { stream: true } : {}) }, () => {
        if (state.pending === active) retire(state, failureFor(state, '无法向本地语音进程提交请求。'));
      });
    });
    try { return await pending; }
    catch (error) {
      if (closed || error.code !== qwenPairUnavailable) throw error;
      pairEnabled = false;
      retire(state);
      return renderRequest(request, preferredModel, onChunk);
    }
  }

  function rememberNarratorClip(key, result) {
    if (closed || result.audio.byteLength > mossCacheLimit) return;
    const previous = mossClips.get(key);
    if (previous) mossCacheBytes -= previous.audio.byteLength;
    mossClips.delete(key);
    mossClips.set(key, { audio: result.audio.slice(), mimeType: result.mimeType, generationRate: result.generationRate,
      ...(result.timing?.backend ? { timing: { backend: result.timing.backend } } : {}) });
    mossCacheBytes += result.audio.byteLength;
    while (mossCacheBytes > mossCacheLimit || mossClips.size > mossCacheClips) {
      const oldest = mossClips.keys().next().value;
      mossCacheBytes -= mossClips.get(oldest).audio.byteLength;
      mossClips.delete(oldest);
    }
  }

  function cachedNarratorClip(key, requestId) {
    const cached = mossClips.get(key);
    if (!cached) return undefined;
    if ([...workers].some(state => state.pending?.id === requestId)) throw new Error('本地语音请求编号重复。');
    mossClips.delete(key);
    mossClips.set(key, cached);
    return { ...cached, audio: cached.audio.slice(), timing: { ...cached.timing, cacheHit: true } };
  }

  function referenceClipKey(request, stream) {
    return JSON.stringify([cloneFamily, stream, request.purpose, request.segments.map(segment => segment.text).join('')]);
  }

  function canStreamReference() {
    return !closed && Boolean(narrators[cloneFamily].installation);
  }

  function canStreamDylan() {
    return !closed && Boolean(narrators.qwen.installation);
  }

  function narratorClipKey(voice, request, stream) {
    return JSON.stringify([voice, request.purpose, stream, request.segments.map(segment => segment.text).join('')]);
  }

  function cachedReadingWave(input) {
    const request = normalizeRequest(input, Boolean(qwenInstallation));
    if (request.purpose !== 'reading' || request.segments.length !== 1) return undefined;
    const { voice } = request.segments[0];
    if (voice === qwenVoiceId && canStreamDylan()) {
      return cachedNarratorClip(narratorClipKey(voice, request, true), request.requestId);
    }
    if (voice === qwenCloneVoiceId && canStreamReference()) {
      return cachedNarratorClip(referenceClipKey(request, true), request.requestId);
    }
  }

  async function streamDylan(input, _owner, onChunk) {
    const request = normalizeRequest(input, Boolean(qwenInstallation));
    if (request.purpose !== 'reading' || !request.segments.every(segment => segment.voice === qwenVoiceId) ||
        typeof onChunk !== 'function') throw new Error('流式语音只用于 Dylan 声线的朗读。');
    if (!canStreamDylan()) throw new Error('本地 Qwen Dylan 引擎不可用。');
    const key = narratorClipKey(qwenVoiceId, request, true);
    const cached = cachedNarratorClip(key, request.requestId);
    if (cached) return { ...cached, timing: { ...cached.timing, streamed: false } };
    const result = await renderRequest(request, 'qwen', onChunk);
    rememberNarratorClip(key, result);
    return result;
  }

  async function streamReference(input, _owner, onChunk) {
    const request = normalizeRequest(input, Boolean(qwenInstallation));
    const id = request.requestId;
    if (request.purpose !== 'reading' || !request.segments.every(segment => segment.voice === qwenCloneVoiceId) ||
        typeof onChunk !== 'function') throw new Error('流式语音只用于所选参考声线的朗读。');
    if (referenceRequests.has(id)) throw new Error('本地语音请求编号重复。');
    if (!canStreamReference()) throw new Error('本地 Qwen 参考引擎不可用。');
    referenceRequests.add(id);
    try {
      const key = referenceClipKey(request, true);
      const cached = cachedNarratorClip(key, id);
      if (cached) return { ...cached, timing: { ...cached.timing, streamed: false } };
      const result = await renderRequest(request, cloneFamily, onChunk);
      rememberNarratorClip(key, result);
      return result;
    } finally {
      referenceRequests.delete(id);
    }
  }

  async function synthesizeReference(request) {
    const id = request.requestId;
    if (referenceRequests.has(id)) throw new Error('本地语音请求编号重复。');
    referenceRequests.add(id);
    try {
      // A packaged CPU voice is independent of the optional streaming backend.
      // Do not reuse clips from a temporary backend fallback or merge segments.
      if (!cloneInstallation && !closed && request.segments.length === 1) {
        const key = narratorClipKey(qwenCloneVoiceId, request, false);
        const cached = cachedNarratorClip(key, id);
        if (cached) return cached;
        const result = await renderRequest(request);
        rememberNarratorClip(key, result);
        return result;
      }
      if (!narrators[cloneFamily].installation || closed) return await renderRequest(request);
      try {
        const key = referenceClipKey(request, false);
        const cached = cachedNarratorClip(key, id);
        if (cached) return cached;
        const result = await renderRequest(request, cloneFamily);
        rememberNarratorClip(key, result);
        return result;
      } catch (error) {
        if (closed || error.code !== qwenCloneUnavailable || !installedModels(root).has('zipvoice') || !voiceWorkerExecutable(root)) throw error;
        return await renderRequest(request);
      }
    } finally {
      referenceRequests.delete(id);
    }
  }

  async function synthesize(input) {
    const request = normalizeRequest(input, Boolean(qwenInstallation));
    if (request.segments.every(segment => segment.voice === qwenCloneVoiceId)) return synthesizeReference(request);
    if (referenceRequests.has(request.requestId)) throw new Error('本地语音请求编号重复。');
    // Both neural narrators use deterministic synthesis and their own waveform
    // rate. Cache by voice and exact spoken text so seeking and voice changes can
    // reuse an already rendered passage without touching the model process.
    const narratorVoice = request.segments.length === 1 &&
      ([mossVoiceId, qwenVoiceId].includes(request.segments[0].voice) || byId.get(request.segments[0].voice)?.reference) ? request.segments[0].voice : undefined;
    const narratorKey = narratorVoice ? narratorClipKey(narratorVoice, request, false) : undefined;
    const cached = cachedNarratorClip(narratorKey, request.requestId);
    if (cached) return cached;
    try {
      const result = await renderRequest(request);
      if (narratorKey !== undefined) rememberNarratorClip(narratorKey, result);
      return result;
    }
    catch (error) {
      if (error.code === 'openmoss-synthesis' && !request.spellAcronyms &&
          request.segments.some(part => /(?<![\p{L}])([\p{Lu}]{2,})(?![\p{L}])/u.test(part.text))) {
        try {
          const result = await renderRequest({ ...request, spellAcronyms: true });
          if (narratorKey !== undefined) rememberNarratorClip(narratorKey, result);
          return result;
        } catch { /* Keep the original error when the alternative also fails. */ }
      }
      if (request.purpose !== 'preview' || error.code !== 'openmoss-synthesis' || closed || !narrators.qwen.installation) throw error;
      const segments = request.segments.map(segment => ({ ...segment, voice: qwenVoiceId }));
      return renderRequest({ ...request, segments });
    }
  }

  function cancel(id) {
    for (const state of workers) {
      const active = state.pending;
      if (!active || active.id !== id) continue;
      if (!(state.family === 'openmoss' || isQwenFamily(state.family)) || state.purpose !== 'reading' || typeof state.worker.cancel !== 'function') {
        retire(state, new Error('本地语音请求已取消。'));
        return true;
      }
      if (active.cancellation) return active.cancellation.promise;
      if (isQwenFamily(state.family)) state.abandoned = true;
      const { promise, resolve } = Promise.withResolvers();
      const abandon = () => { if (state.pending === active) retire(state); };
      const timer = setTimeout(abandon, mossCancelTimeout);
      timer.unref();
      active.cancellation = { promise, resolve, timer };
      try { state.worker.cancel(active.messageId, error => { if (error) abandon(); }); }
      catch { abandon(); }
      return promise;
    }
    return false;
  }

  function close() {
    closed = true;
    mossClips.clear();
    mossCacheBytes = 0;
    for (const state of workers) retire(state, new Error('本地语音服务已关闭。'));
  }

  return { status, warmup, synthesize, cachedReadingWave, canStreamReference, streamReference,
    canStreamDylan, streamDylan, cancel, close };
}

module.exports = { makeLocalVoice, normalizeRequest };
