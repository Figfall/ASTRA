import { isAzureVoiceId, isRetiredVoice, localVoiceCatalogue, openMossMandarinVoice, voiceCatalogue, localReferenceVoice, isLocalNarrator } from './voice-catalog.mjs';
import { narrationWraps } from './speech-flow.mjs';
import { speechUnits } from './mixed-reading.mjs';
import { speechFootnoteRanges, speechPageNumberRanges, speechRunningHeaderRange } from './speech-footnotes.mjs';
import { validPage, validSentence } from './reader-position.mjs';
import { openFragmentedSpeech, supportsFragmentedSpeech } from './fragmented-speech.mjs';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const mandarinMaleNarrationPace = 1.15;
const openMossPassageLimit = 82;
const openMossPageJoinLimit = 90;
const openMossLookahead = 5;
const referencePassageLimit = 96;
const referenceSpeechUnitsPerSecond = 4.8;
const shortMandarinQuestion = /^[“「『]?\p{Script=Han}{2,14}[?？][”」』]?$/u;

function spokenText(text, options) {
  const rules = new Map((options.pronunciationRules || [])
    .map(rule => Array.isArray(rule) ? rule : [rule?.from, rule?.to])
    .filter(([from, to]) => typeof from === 'string' && from && typeof to === 'string' && to));
  if (!rules.size) return text;
  const pattern = [...rules.keys()].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return text.replace(new RegExp(pattern, 'gu'), match => rules.get(match));
}

function localClipSeconds(clip, playbackRate) {
  const { bytes, renderedRate } = clip;
  if (bytes.byteLength <= 44) return 0;
  const header = ArrayBuffer.isView(bytes) ? new DataView(bytes.buffer, bytes.byteOffset, 44) : new DataView(bytes, 0, 44);
  if (header.getUint32(0) !== 0x52494646 || header.getUint32(36) !== 0x64617461) return 0;
  const byteRate = header.getUint32(28, true);
  const length = header.getUint32(40, true);
  return byteRate && length <= bytes.byteLength - 44 ? length / byteRate * renderedRate / playbackRate : 0;
}

function openMossCueSeconds(clip, fraction) {
  const duration = localClipSeconds(clip, clip.renderedRate);
  const expected = duration * fraction;
  if (!duration) return;
  const { bytes } = clip;
  const pcm = ArrayBuffer.isView(bytes) ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new DataView(bytes);
  const sampleRate = pcm.getUint32(24, true);
  const stride = pcm.getUint16(32, true);
  if (![2, 4].includes(stride) || pcm.getUint16(34, true) !== 16 || !sampleRate) return expected;
  const frames = Math.floor(pcm.getUint32(40, true) / stride);
  const step = Math.max(1, Math.round(sampleRate * .015));
  const start = Math.round(Math.max(.075, expected - .6) * sampleRate);
  const end = Math.min(frames, Math.round((expected + .65) * sampleRate));
  let quietSince;
  let nearest = expected;
  let best = Infinity;
  for (let frame = start; frame + step <= end; frame += step) {
    let peak = 0;
    for (let sample = frame; sample < frame + step; sample += 3) {
      for (let channel = 0; channel < stride; channel += 2) {
        peak = Math.max(peak, Math.abs(pcm.getInt16(44 + sample * stride + channel, true)));
      }
    }
    if (peak < 360) quietSince ??= frame;
    else if (quietSince !== undefined) {
      if (frame - quietSince >= 3 * step) {
        const boundary = frame / sampleRate;
        const distance = Math.abs(boundary - expected);
        if (distance < best) { best = distance; nearest = boundary; }
      }
      quietSince = undefined;
    }
  }
  return nearest;
}

export function sentences(text) {
  const ranges = [];
  visitSentences(text, range => { ranges.push(range); });
  return ranges;
}

const abbreviationEnd = /\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|Eq|Vol)\.$/iu;
const initialEnd = /\b[A-Z]\.$/u;

// Keep the longest abbreviation plus its preceding character for the word boundary.
const sentenceSuffixLength = 6;
const quoteMarks = /[“”‘’「」『』"]/gu;
const openQuoteAtEnd = /[“‘「『"']$/u;
const openingQuote = { '”': '“', '’': '‘', '」': '「', '』': '『' };
const emptyQuoteBalance = { '“': 0, '‘': 0, '「': 0, '『': 0, '"': 0 };

function updateQuoteBalance(balance, text) {
  const marks = text.match(quoteMarks);
  if (!marks) return balance;
  balance ??= { ...emptyQuoteBalance };
  for (const mark of marks) {
    const opening = openingQuote[mark];
    if (opening) balance[opening]--;
    else balance[mark]++;
  }
  return balance;
}

function unfinishedQuotation(balance, suffix) {
  return balance['“'] > 0 || balance['‘'] > 0 || balance['「'] > 0 || balance['『'] > 0 ||
    (balance['"'] % 2 === 1 && suffix.endsWith('"'));
}

export function visitSentences(value, visit) {
  const source = String(value || '');
  let previous;
  let quoteBalance;
  let suffix = '';
  for (const { segment, index } of segmenter.segment(source)) {
    const withoutTrailingSpace = segment.trimEnd();
    const trimmed = withoutTrailingSpace.trimStart();
    if (!trimmed) continue;
    const text = trimmed.replace(/\s+/g, ' ');
    const end = index + withoutTrailingSpace.length;
    let suffixInput = text;
    if (previous) {
      const space = openQuoteAtEnd.test(suffix) ? '' : ' ';
      previous.text += space + text;
      previous.end = end;
      if (text.length < sentenceSuffixLength) suffixInput = suffix + space + text;
    } else {
      const start = end - trimmed.length;
      previous = { text, start, end };
      quoteBalance = undefined;
    }
    suffix = suffixInput.slice(-sentenceSuffixLength);
    quoteBalance = updateQuoteBalance(quoteBalance, text);
    if (!abbreviationEnd.test(suffix) && !initialEnd.test(suffix) && !(quoteBalance && unfinishedQuotation(quoteBalance, suffix))) {
      if (visit(previous)) return;
      previous = undefined;
    }
  }
  if (previous) visit(previous);
}

export function narrationPrewarmDelay(voice, sinceLastPage = Infinity) {
  // Fast page browsing must not launch a native synthesis on every step.
  if (sinceLastPage < 750) return 520;
  return (voice === openMossMandarinVoice || isLocalNarrator(voice)) ? 50 : 220;
}

function usesOpenMoss(options) {
  return options.engine === 'local' && options.voice === openMossMandarinVoice;
}

function localSpeechError(error) {
  if (error?.message?.includes('连接本机千问语音服务超时')) {
    return new Error('连接本机语音服务超时。请切换声线或稍后重试。', { cause: error });
  }
  if (!/qwen|dylan|千问/i.test(error?.message ?? String(error))) return error;
  return new Error('本机语音合成失败，请重试。', { cause: error });
}

function usesReferenceNarrator(options) {
  return options.engine === 'local' && isLocalNarrator(options.voice);
}

function localClauses(text, semantic = false, maximum) {
  const limit = maximum ?? (semantic ? openMossPassageLimit : 46);
  if (text.length <= limit) return [text];
  const cuts = [];
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if ('（(［[【《“‘'.includes(char)) depth++;
    if ('）)］]】》”’'.includes(char)) depth = Math.max(0, depth - 1);
    if (!depth && /[，,；;：:]/u.test(char) && !text.startsWith('://', index) &&
        !(/\d/u.test(text[index - 1] ?? '') && /\d/u.test(text[index + 1] ?? ''))) {
      cuts.push(index + 1);
    }
  }
  const parts = [];
  let start = 0;
  while (text.length - start > limit) {
    const viable = cuts.filter(end => end >= start + 12 && end <= text.length - 12);
    const within = viable.filter(end => end <= start + (semantic || maximum ? limit : 42));
    const strong = semantic ? within.findLast(end => end - start >= 24 && /[；;：:]/u.test(text[end - 1])) : undefined;
    const end = strong ?? within.at(-1) ?? viable[0];
    if (end === undefined) break;
    parts.push(text.slice(start, end).trim());
    start = end;
  }
  parts.push(text.slice(start).trim());
  return parts;
}

export function createSpeechTransport(bridge, browser = window, { purpose = 'reading' } = {}) {
  const speech = purpose === 'reading' ? browser.speechSynthesis : undefined;
  const clock = browser.performance ?? globalThis.performance;
  const sapi = purpose === 'preview' ? {
    sapiSpeak: bridge?.sapiPreviewSpeak,
    sapiStatus: bridge?.sapiPreviewStatus,
    sapiPause: bridge?.sapiPreviewPause,
    sapiResume: bridge?.sapiPreviewResume,
    sapiStop: bridge?.sapiPreviewStop,
  } : bridge;
  let sequence = 0;
  let ticket;
  const prepared = [];
  let voiceChoice;
  let buffering = false;
  let recording;
  let stopRecordingSource;
  let startRecording;
  let playingStream;
  let url;
  let paused = false;
  let rate = 1;
  let recordingRate = 1;
  let recordingPace = 1;
  let audioVolume = 1;
  let temporaryGain = 1;
  let mode = 'system';
  let activeVoice;
  let cancellation = Promise.resolve();
  let orderedCancellation = cancellation;
  let nativeState;
  let localState;
  let localCatalogueRequest;
  let localParallelism = 1;
  let referenceStreaming;
  const localSynthesis = new Set();
  let mossSynthesisPerUnit;
  let sapiJob;
  let sapiPoll;

  function releaseAudio(audio, objectUrl, stop) {
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.ontimeupdate = null;
      audio.pause();
      audio.removeAttribute('src');
    }
    stop?.();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }

  function disposeAudio() {
    releaseAudio(recording, url, stopRecordingSource);
    recording = undefined;
    stopRecordingSource = undefined;
    startRecording = undefined;
    url = undefined;
    recordingRate = 1;
    recordingPace = 1;
  }

  function openAudio(clip) {
    if (clip.fragmentId) {
      return openFragmentedSpeech(browser, async () => {
        try { return await bridge.localVoiceStreamRead(clip.fragmentId); }
        catch (error) { throw localSpeechError(error); }
      });
    }
    const objectUrl = clip.streamUrl ? undefined : URL.createObjectURL(new Blob([clip.bytes], { type: clip.mimeType }));
    try {
      const audio = new (browser.Audio || globalThis.Audio)(clip.streamUrl ?? objectUrl);
      audio.preload = 'auto';
      return { audio, objectUrl };
    } catch (error) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      throw error;
    }
  }

  function discardWarmClip() {
    discardFileSpeech(voiceChoice);
    voiceChoice = undefined;
  }

  function disposePreparedAudio(slot) {
    if (!slot?.media) return;
    releaseAudio(slot.media.audio, slot.media.objectUrl, slot.media.stop);
    slot.media = undefined;
  }

  function preloadSuccessor() {
    // Normal WAVs need only one spare element. A prepared stream URL can be attached only once.
    for (const slot of prepared.slice(1)) {
      if (!slot.preloadClip?.streamUrl) disposePreparedAudio(slot);
    }
    const first = prepared[0];
    if (!first?.preloadClip || first.media) return;
    try { first.media = openAudio(first.preloadClip); } catch { /* Playing can still retry with a fresh element. */ }
  }
  function cancel(keepPrepared = false) {
    sequence++;
    paused = false;
    buffering = false;
    speech?.cancel();
    disposeAudio();
    discardFileSpeech(playingStream);
    playingStream = undefined;
    discardFileSpeech(ticket);
    ticket = undefined;
    if (!keepPrepared) discardPrepared();
    const old = sapiJob;
    sapiJob = undefined;
    clearTimeout(sapiPoll);
    if (old) cancellation = orderedCancellation = cancellation.then(async () => {
      const id = old.id ?? (await old.pending)?.utteranceId;
      if (Number.isInteger(id)) await sapi.sapiStop(id);
    }).catch(() => {});
    return cancellation;
  }

  async function catalog() {
    if (!bridge?.sapiAvailable) return [];
    try {
      const response = await bridge.sapiAvailable();
      if (response.ok) nativeState = {
        audioOutputs: response.audioOutputs,
        voices: response.voices.filter(item => !isRetiredVoice(item))
          .map(item => ({ ...item, voiceURI: item.id, lang: item.locale || '', localService: true })),
      };
    } catch {
      nativeState = { voices: [], audioOutputs: 0 };
    }
    return nativeState?.voices || [];
  }

  function localCatalog() {
    if (!bridge?.localVoiceStatus) return Promise.resolve([]);
    localCatalogueRequest ??= Promise.resolve().then(() => bridge.localVoiceStatus()).then(status => {
      // The desktop may reserve a third worker for voice-change prewarming;
      // normal playback lookahead remains capped at two workers.
      localParallelism = status?.readingParallelism >= 2 ? 2 : 1;
      referenceStreaming = status?.referenceStreaming;
      return localState = localVoiceCatalogue(status?.voices, status?.available);
    }).catch(() => {
      localParallelism = 1;
      referenceStreaming = false;
      return localState = [];
    }).finally(() => { localCatalogueRequest = undefined; });
    return localCatalogueRequest;
  }

  async function takeLocalSlot(job, limit) {
    const competing = () => [...localSynthesis].filter(active => active.family === job.family);
    while (!job.cancelled && competing().length >= limit) {
      await Promise.race(competing().map(active => active.released));
    }
    if (job.cancelled) return false;
    const slot = Promise.withResolvers();
    job.released = slot.promise;
    job.release = () => {
      if (localSynthesis.delete(job)) slot.resolve();
    };
    localSynthesis.add(job);
    return true;
  }

  function discardFileSpeech(job) {
    if (!job || job.cancelled) return;
    job.cancelled = true;
    disposePreparedAudio(job);
    if (job.synthesis) discardFileSpeech(job.synthesis);
    const id = job.id ?? job.streamId;
    if (!id) {
      job.release?.();
      return;
    }
    const stop = () => job.cancel?.(id);
    if (!job.id) {
      void Promise.resolve().then(stop).catch(() => {});
      return;
    }
    const stopping = (job.cooperativeCancel ? Promise.resolve().then(stop) : cancellation.then(stop))
      .catch(() => {}).finally(() => job.release?.());
    if (!job.cooperativeCancel) orderedCancellation = stopping;
    cancellation = Promise.all([cancellation, stopping]).then(() => {});
  }

  function fileSpeechKey(text, { engine, voice, mixedReading, mixedLanguage }) {
    return JSON.stringify([engine, text, voice || '', Boolean(mixedReading), mixedLanguage || 'auto']);
  }

  function queuedSpeechIndex(key, options, prime) {
    if (prepared[0]?.key === key) return 0;
    return options.engine === 'local' && (prime || options.voice === openMossMandarinVoice)
      ? prepared.findIndex(slot => slot.key === key) : -1;
  }

  function discardPrepared(from = 0) {
    for (const slot of prepared.splice(from)) discardFileSpeech(slot);
  }

  function canStreamReference() {
    return referenceStreaming === true && typeof bridge?.localVoiceStreamOpen === 'function' &&
      typeof bridge?.localVoiceStreamWait === 'function';
  }

  function canStreamNarrator(voice) {
    return voice === localReferenceVoice && referenceStreaming !== false;
  }

  function fileSpeech(text, options, { allowStream = true, prepareStream = false } = {}) {
    const local = options.engine === 'local';
    const synthesize = local ? bridge?.localVoiceSynthesize : bridge?.voiceSynthesize;
    const dispatch = Promise.withResolvers();
    const job = { key: fileSpeechKey(text, options), cancel: local ? bridge?.localVoiceCancel : bridge?.voiceCancel,
      dispatched: dispatch.promise };
    job.result = (async () => {
      if (!synthesize) throw new Error(local ? '本机合成引擎不可用。' : 'Azure 语音不可用。');
      let voice;
      let speakers;
      if (local) {
        const installed = purpose === 'preview' ? await localCatalog() : localState || await localCatalog();
        speakers = installed.filter(entry => entry.available);
        voice = options.voice || speakers[0]?.voiceURI;
        if (!speakers.some(entry => entry.voiceURI === voice)) throw new Error('所选本机合成声线不可用。');
      } else {
        voice = isAzureVoiceId(options.voice) ? options.voice : undefined;
        if (!voice && options.mixedReading && bridge.voiceStatus) {
          const configured = await bridge.voiceStatus();
          if (isAzureVoiceId(configured.voice)) voice = configured.voice;
        }
      }
      if (job.cancelled) return;
      const preserveVoice = (voice === openMossMandarinVoice || isLocalNarrator(voice));
      const units = voice && !preserveVoice && options.mixedReading
        ? speechUnits(text, speakers || voiceCatalogue([], voice), { ...options, voice }) : [];
      const segments = units.length <= 48 && units.some(part => part.voice.voiceURI !== voice)
        ? units.map(part => ({ text: part.text, voice: part.voice.voiceURI })) : undefined;
      const referenceVoice = isLocalNarrator(voice);
      // Serialize the reference voice so lookahead cannot contend with playback.
      job.family = referenceVoice ? 'reference' : voice === openMossMandarinVoice ? 'openmoss' : 'sherpa';
      const parallelism = referenceVoice ? 1 : localParallelism;
      if (local && purpose === 'reading' && !await takeLocalSlot(job, parallelism)) return;
      if (job.cancelled) { job.release?.(); return; }
      const id = crypto.randomUUID();
      job.cooperativeCancel = purpose === 'reading' && preserveVoice;
      job.id = id;
      const release = () => {
        job.id = undefined;
        job.release?.();
      };
      try {
        const generationRate = referenceVoice ? 1
          : options.rate >= 2 ? 2 : purpose === 'reading' && options.rate >= 1 ? 1.6 : 1;
        const request = { requestId: id, text, voice, purpose, segments, ...(local ? { generationRate } : {}),
          ...(prepareStream && canStreamNarrator(voice) ? { prepareStream: true } : {}) };
        if (allowStream && canStreamNarrator(voice) && purpose === 'reading' &&
            bridge.localVoiceStreamOpen && bridge.localVoiceStreamWait) {
          const useFragments = bridge.localVoiceStreamRead && supportsFragmentedSpeech(browser);
          const consume = useFragments ? { ...request, fragments: true } : request;
          const stream = await Promise.resolve().then(() => bridge.localVoiceStreamOpen(consume)).catch(() => undefined);
          if (job.cancelled) {
            if (stream?.url) await bridge.localVoiceCancel?.(id);
            return;
          }
          if (stream === null) referenceStreaming = false;
          if (typeof stream?.url === 'string' && stream.url.startsWith('astra-audio:')) {
            job.streamId = id;
            // Synthesis can finish before the player reaches the end of the buffered PCM.
            // Keep the single worker slot until the producer, rather than the audio element, finishes.
            job.streamFinished = Promise.resolve().then(() => bridge.localVoiceStreamWait(id)).then(result => {
              globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'stream-complete',
                purpose, voice, text, timing: result?.timing });
              return result;
            }).catch(() => {}).finally(release);
            dispatch.resolve();
            return { streamUrl: stream.url, renderedRate: 1, ...(useFragments && stream.fragments ? { fragmentId: id } : {}) };
          }
        }
        const { prepareStream: _prepareStream, ...waveRequest } = request;
        const pending = synthesize(waveRequest);
        dispatch.resolve();
        const result = await pending;
        globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'clip', purpose, voice, text, cacheHit: result?.timing?.cacheHit === true });
        if (job.cancelled) return;
        const mimeType = local ? result?.mimeType : 'audio/mpeg';
        const bytes = local ? result?.audio : result;
        if (!['audio/wav', 'audio/mpeg'].includes(mimeType) || !bytes?.byteLength) throw new Error('合成引擎没有返回可播放的音频。');
        const synthesisMs = result?.timing?.synthesisMs;
        if (job.cooperativeCancel && Number.isFinite(synthesisMs) && synthesisMs > 0) {
          const unitsSpoken = speechLength(text);
          if (unitsSpoken >= 12) {
            const cost = synthesisMs / 1000 / unitsSpoken;
            mossSynthesisPerUnit = mossSynthesisPerUnit === undefined ? cost : .65 * mossSynthesisPerUnit + .35 * cost;
          }
        }
        const renderedRate = local && Number.isFinite(result.generationRate) && result.generationRate >= 1 && result.generationRate <= 2
          ? result.generationRate : 1;
        return { mimeType, bytes, renderedRate };
      } catch (error) {
        throw local ? localSpeechError(error) : error;
      } finally {
        if (!job.streamId) release();
      }
    })();
    const settleDispatch = () => dispatch.resolve();
    void job.result.then(settleDispatch, settleDispatch);
    return job;
  }

  function warmOpeningModel(options) {
    if (options.engine === 'local' && options.voice === openMossMandarinVoice &&
        options.rate === 2 && bridge?.localVoiceWarmup) {
      const warmup = {};
      warmup.completion = Promise.resolve().then(() => bridge.localVoiceWarmup(options.voice)).then(loaded => {
        if (loaded === true) warmup.readyAt = clock.now();
      }).catch(() => {});
      return warmup;
    }
  }

  function queueSpeech(texts, options, { opening, modelWarmup, idle = false } = {}) {
    if (purpose !== 'reading' || (mode !== 'azure' && mode !== 'local')) return;
    const openMoss = usesOpenMoss(options);
    const reference = usesReferenceNarrator(options) && canStreamReference();
    const wants = [];
    let seconds = 0;
    const goal = reference ? 8 : 6;
    for (const text of texts.slice(0, openMoss ? openMossLookahead : mode === 'local' ? 3 : 1)) {
      const spoken = spokenText(text, options);
      const key = fileSpeechKey(spoken, options);
      wants.push({ text: spoken, key });
      if (!openMoss && !reference) continue;
      const existing = prepared.find(slot => slot.key === key);
      const measured = reference ? existing?.media?.audio.duration : existing?.mediaSeconds;
      const expected = Math.max(.5, speechLength(spoken) / (reference ? referenceSpeechUnitsPerSecond : 6));
      seconds += (measured > 0 && measured < 60 ? measured : expected) / (options.rate || 1);
      if (seconds >= goal && (reference || wants.length >= 2)) break;
    }
    const retained = 0;
    const previous = prepared.splice(0);
    const matches = wants.map(({ key }) => {
      const match = previous.findIndex(slot => slot.key === key);
      return match < 0 ? undefined : previous.splice(match, 1)[0];
    });
    for (const slot of previous) discardFileSpeech(slot);
    // OpenMOSS loads and synthesizes the first sentence without another worker
    // competing for the same CPU and model files. Normal lookahead follows.
    const prioritizeOpening = openMoss && (options.rate ?? 1) <= 1.25 && (opening || idle);
    for (let index = retained; index < wants.length; index++) {
      if (matches?.[index]) {
        prepared.push(matches[index]);
        continue;
      }
      const { text, key } = wants[index];
      const stopping = cancellation;
      const first = opening || prepared[0];
      const nextIndex = idle ? 1 : 0;
      const next = prepared[nextIndex];
      const dispatch = Promise.withResolvers();
      const slot = { key, textLength: text.length, speechUnits: speechLength(text), dispatched: dispatch.promise };
      if (idle && index === 0 && modelWarmup) slot.modelWarmup = modelWarmup;
      slot.result = (async () => {
        await stopping;
        if (first && prioritizeOpening) await first.result.catch(() => {});
        // At high rates the just-warmed opening worker renders the immediate
        // successor. The later clip can afford a second worker's model load.
        if (first && modelWarmup) {
          if (index === nextIndex) await first.result.catch(() => {});
          else if (index === nextIndex + 1) {
            // Reserve the warmed worker for the opening before starting speculative work.
            await first.dispatched;
            await Promise.race([modelWarmup.completion, first.result.catch(() => {})]);
            if (localParallelism === 1 && next) await next.result.catch(() => {});
          } else if (next) await next.result.catch(() => {});
        }
        // A long immediate successor takes priority over speculative later
        // audio, since its larger waveform can cover the next generation.
        if (openMoss && index > nextIndex && next?.textLength >= 72) await next.result.catch(() => {});
        if (slot.cancelled) return;
        slot.synthesis = fileSpeech(text, options);
        dispatch.resolve(slot.synthesis.dispatched);
        void slot.synthesis.dispatched.then(() => { slot.dispatchedAt = clock.now(); });
        const clip = await slot.synthesis.result;
        slot.ready = Boolean(clip);
        if (openMoss && clip) slot.mediaSeconds = localClipSeconds(clip, 1);
        if (clip && options.engine === 'local' && !slot.cancelled) {
          slot.preloadClip = clip;
          preloadSuccessor();
        }
        return clip;
      })();
      prepared.push(slot);
      const settleDispatch = () => dispatch.resolve();
      void slot.result.then(settleDispatch, settleDispatch);
    }
    if (options.engine === 'local') preloadSuccessor();
  }

  function prepare(texts, options) {
    if (options.engine !== mode || (!recording && !ticket) || (ticket && !usesReferenceNarrator(options))) return false;
    queueSpeech(Array.isArray(texts) ? texts : [texts], options, { opening: ticket });
    return true;
  }

  function prewarm(texts, options) {
    if (purpose !== 'reading' || options.engine !== 'local' || recording || ticket || buffering) return;
    mode = 'local';
    const modelWarmup = texts.length > 1 ? warmOpeningModel(options) : undefined;
    queueSpeech(texts, options, { idle: true, modelWarmup });
  }

  async function startSapi(text, options, request, onEnd, onError) {
    const available = purpose === 'preview' ? await catalog() : nativeState?.voices || await catalog();
    if (request !== sequence) return;
    if (!available.length) { onError(new Error('未检测到本机 SAPI 语音。')); return; }
    if (purpose === 'preview' && !available.some(voice => voice.voiceURI === options.voice)) {
      onError(new Error('所选本机语音已不可用。'));
      return;
    }
    const units = speechUnits(text, available, options);
    const begin = async (index) => {
      if (request !== sequence) return;
      if (index >= units.length) { sapiJob = undefined; onEnd(); return; }
      const unit = units[index];
      const job = {};
      sapiJob = job;
      try {
        job.pending = sapi.sapiSpeak({ text: unit.text, voiceId: unit.voice?.id, rate: options.rate, volume: options.volume });
        const result = await job.pending;
        if (request !== sequence) return;
        if (!result.ok || result.state === 'error') throw new Error('本机 SAPI 无法播放' + (result.code ? '（' + result.code + '）' : '') + '。');
        job.id = result.utteranceId;
        if (paused) await sapi.sapiPause(job.id);
        const poll = async () => {
          if (request !== sequence) return;
          try {
            const status = await sapi.sapiStatus();
            if (request !== sequence) return;
            if (!status.ok || status.state === 'error') throw new Error('本机语音已停止（' + (status.code || 'SAPI') + '）。');
            if (status.utteranceId !== job.id) throw new Error('本机语音流已切换。');
            if (status.state === 'completed') { await begin(index + 1); return; }
            if (status.state !== 'stopped') sapiPoll = setTimeout(() => void poll(), 110);
          } catch (error) {
            if (request === sequence) { sapiJob = undefined; onError(error); }
          }
        };
        await poll();
      } catch (error) {
        if (request === sequence) { sapiJob = undefined; onError(error); }
      }
    };
    await begin(0);
  }

  async function start(text, options, onEnd, onError, { successors = [], prime = false, explicit = false, sentenceCue, sentenceCues } = {}) {
    text = spokenText(text, options);
    const key = fileSpeechKey(text, options);
    const queuedIndex = queuedSpeechIndex(key, options, prime);
    const chosen = voiceChoice?.key === key ? voiceChoice : undefined;
    globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'start', purpose, voice: options.voice, text, key, queuedIndex, explicit, voicePrepared: chosen?.ready === true });
    let warmed;
    if (chosen) {
      warmed = chosen;
      voiceChoice = undefined;
    } else if (queuedIndex >= 0) {
      for (const skipped of prepared.splice(0, queuedIndex)) discardFileSpeech(skipped);
      warmed = prepared.shift();
    }
    const independentVoiceSwitch = explicit && mode === 'local' && options.engine === 'local' &&
      activeVoice && activeVoice !== options.voice;
    const stopping = cancel(Boolean(warmed));
    const request = sequence;
    mode = options.engine || 'system';
    activeVoice = options.voice;
    buffering = mode === 'local';
    if (warmed) ticket = warmed;
    setRate(options.rate);
    setVolume(options.volume ?? 1);
    if (!warmed && explicit && mode === 'local' && purpose === 'reading' &&
        options.voice === localReferenceVoice && referenceStreaming === true && bridge?.localVoiceCachedStream) {
      const input = { requestId: crypto.randomUUID(), text, voice: options.voice };
      const cached = await Promise.resolve().then(() => bridge.localVoiceCachedStream(input)).catch(() => undefined);
      if (request !== sequence) return;
      if (cached?.mimeType === 'audio/wav' && cached.audio?.byteLength) {
        const clip = { bytes: cached.audio, mimeType: cached.mimeType, renderedRate: 1 };
        warmed = ticket = { key, ready: true, result: Promise.resolve(clip) };
        globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'cached-stream',
          voice: options.voice, text });
      }
    }
    // Different local narrators have independent workers. Do not hold the new
    // voice behind cancellation of the old one; same-voice requests stay ordered.
    const completeWave = warmed?.ready && !warmed?.preloadClip?.streamUrl;
    if (!independentVoiceSwitch && !completeWave) {
      await (explicit && usesOpenMoss(options) ? orderedCancellation : stopping);
    }
    if (request !== sequence) return;
    if (mode === 'sapi') {
      if (sapi?.sapiSpeak) await startSapi(text, options, request, onEnd, onError);
      else onError(new Error('本机语音不可用。'));
      return;
    }
    if (mode === 'azure' || mode === 'local') {
      try {
        const pace = mode === 'local' && options.voice === 'local:zh-CN-male' ? mandarinMaleNarrationPace : 1;
        const modelWarmup = prime && successors.length
          ? warmed?.modelWarmup ?? (warmed?.ready ? undefined : warmOpeningModel(options)) : undefined;
        ticket = warmed || fileSpeech(text, options);
        if (mode === 'local') queueSpeech(successors, options, { opening: prime ? ticket : undefined, modelWarmup });
        let clip;
        try { clip = await ticket.result; }
        catch (error) {
          if (request !== sequence) return;
          if (!warmed) throw error;
          discardPrepared();
          await cancellation;
          if (request !== sequence) return;
          ticket = fileSpeech(text, options);
          if (mode === 'local') queueSpeech(successors, options, { opening: prime ? ticket : undefined });
          clip = await ticket.result;
        }
        if (request !== sequence) return;
        if (clip.streamUrl) playingStream = ticket.synthesis ?? ticket;
        ticket = undefined;
        if (prime && !explicit && usesOpenMoss(options)) {
          let runway = localClipSeconds(clip, rate * pace);
          for (const successor of prepared.slice(0, rate > 2 ? 2 : 1)) {
            if (successor.ready) {
              runway += successor.mediaSeconds / (rate * pace);
              continue;
            }
            const inFlight = (clock.now() - (successor.dispatchedAt ?? clock.now())) / 1000;
            const estimate = (mossSynthesisPerUnit ?? .075) * successor.speechUnits;
            const lead = (estimate + Math.max(.25, estimate * .2) - inFlight - runway) * 1000;
            if (lead > 0) {
              let timer;
              try {
                const buffered = new Promise(resolve => { timer = setTimeout(resolve, lead); });
                await Promise.race([successor.result.catch(() => {}), buffered]);
              } finally { clearTimeout(timer); }
              if (request !== sequence) return;
            }
            break;
          }
        } else if (mode === 'local' && prime && !explicit && usesOpenMoss(options)) {
          let runway = localClipSeconds(clip, rate * pace);
          for (const successor of prepared.slice(0, rate > 2 ? 2 : 1)) {
            // A long opening clip gives the workers time to render the next phrase. Only a short
            // opening needs extra buffering before sound starts.
            const inFlight = (clock.now() - (successor.dispatchedAt ?? clock.now())) / 1000;
            const needed = Math.max(1.15, successor.textLength * .085 - inFlight);
            const measured = (clock.now() - (modelWarmup?.readyAt ?? Infinity)) / 1000;
            const measuredPassage = successor.textLength >= 72 || (successor.textLength >= 48 && runway >= 3.5);
            if (!warmed && usesOpenMoss(options) && rate === 2 && measuredPassage &&
                !successor.ready && measured >= .5 && runway > 1) {
              // Use the same hot worker's observed first render to budget a
              // lead-in for a long successor. Avoid waiting for its entire WAV.
              const estimate = measured * Math.max(1, successor.textLength / Math.max(1, text.length));
              const margin = Math.max(.45, estimate * .25);
              const holdMs = (estimate + margin - inFlight - runway) * 1000;
              if (holdMs > 0) {
                let timer;
                try {
                  const buffered = new Promise(resolve => { timer = setTimeout(resolve, holdMs); });
                  await Promise.race([successor.result.catch(() => {}), buffered]);
                } finally { clearTimeout(timer); }
                if (request !== sequence) return;
              }
              break;
            }
            if (runway >= needed && !successor.ready) {
              if (modelWarmup && rate === 2 && runway < needed + .65) {
                const projected = measured * Math.max(1, successor.textLength / Math.max(1, text.length));
                // Use a successful cold opening as a forecast only when it measured real
                // synthesis and the first clip can cover the next clip with room to spare.
                if (!warmed && localParallelism === 2 && runway >= 2.4 && measured >= .5 &&
                    runway >= projected + .15) break;
                // Allow a short startup buffer when the next render has little slack.
                let timer;
                try {
                  const buffer = new Promise(resolve => { timer = setTimeout(resolve, 180); });
                  await Promise.race([successor.result.catch(() => {}), buffer]);
                } finally { clearTimeout(timer); }
                if (request !== sequence) return;
              }
              break;
            }
            const next = await successor.result.catch(() => {});
            if (request !== sequence) return;
            if (next) runway += localClipSeconds(next, rate * pace);
          }
        }
        function releasePlayback() {
          disposeAudio();
          discardFileSpeech(playingStream);
          playingStream = undefined;
        }

        async function fallBackToWave() {
          // No part of the stream has played. A normal WAV can safely begin the same text.
          releasePlayback();
          discardPrepared();
          await cancellation;
          if (request !== sequence) return;
          ticket = fileSpeech(text, options, { allowStream: false });
          queueSpeech(successors, options, { opening: prime ? ticket : undefined });
          const fallback = await ticket.result;
          if (request !== sequence) return;
          ticket = undefined;
          return mountAudio(fallback);
        }

        async function mountAudio(mediaClip, preparedSlot) {
          const streamed = Boolean(mediaClip.streamUrl);
          if (preparedSlot?.media?.audio.error) {
            disposePreparedAudio(preparedSlot);
            if (streamed) return fallBackToWave();
          }
          let media;
          try {
            media = preparedSlot?.media ?? openAudio(mediaClip);
          } catch (error) {
            if (streamed) return fallBackToWave();
            throw error;
          }
          if (preparedSlot) preparedSlot.media = undefined;
          const { audio, objectUrl, stop, fault } = media;
          url = objectUrl;
          recording = audio;
          stopRecordingSource = stop;
          recordingRate = mediaClip.renderedRate;
          recordingPace = pace;
          buffering = streamed;
          audio.preservesPitch = true;
          audio.playbackRate = rate * recordingPace / recordingRate;
          audio.volume = audioVolume * temporaryGain;
          if (sentenceCue && usesOpenMoss(options)) {
            const boundary = openMossCueSeconds(mediaClip, sentenceCue.fraction);
            if (boundary !== undefined) audio.ontimeupdate = () => {
              if (!paused && request === sequence && audio.currentTime >= boundary && sentenceCue.advance() !== false) {
                audio.ontimeupdate = null;
              }
            };
          }
          if (sentenceCues?.length && usesReferenceNarrator(options)) {
            const forecast = speechLength(text) / referenceSpeechUnitsPerSecond;
            let cueIndex = 0;
            audio.ontimeupdate = () => {
              if (paused || request !== sequence) return;
              // A streamed WAV can advertise a provisional duration before its true end is known.
              const duration = audio.duration >= forecast * .65 && audio.duration <= forecast * 1.6 ? audio.duration : forecast;
              while (cueIndex < sentenceCues.length) {
                const cue = sentenceCues[cueIndex];
                if (audio.currentTime < duration * cue.fraction || cue.advance() === false) break;
                cueIndex++;
              }
              if (cueIndex === sentenceCues.length) audio.ontimeupdate = null;
            };
          }
          const openingError = streamed ? Promise.withResolvers() : null;
          void openingError?.promise.catch(() => {});
          let heard = false;
          const current = () => request === sequence && recording === audio;
          const unheard = () => !heard && !(audio.currentTime > 0);
          audio.onended = () => { if (current()) { releasePlayback(); onEnd(); } };
          audio.onerror = () => {
            if (!current()) return;
            const error = new Error('合成语音无法播放。');
            if (openingError && unheard()) openingError.reject(error);
            else { releasePlayback(); onError(error); }
          };
          startRecording = async () => {
            try {
              const play = audio.play();
              await (openingError ? Promise.race([play, openingError.promise, ...(fault ? [fault] : [])]) : play);
              if (current() && !paused) {
                heard = true;
                buffering = false;
              }
            } catch (error) {
              // Pausing can reject an in-progress media startup without breaking the recording.
              if (!current() || (paused && error?.name === 'AbortError')) return;
              if (streamed && unheard()) return fallBackToWave();
              throw error;
            }
          };
          if (!paused) await startRecording();
        }

        await mountAudio(clip, warmed);
        if (mode === 'azure' && request === sequence && successors.length) prepare(successors, options);
      } catch (error) {
        if (request === sequence) {
          discardFileSpeech(ticket);
          ticket = undefined;
          buffering = false;
          disposeAudio();
          discardFileSpeech(playingStream);
          playingStream = undefined;
          onError(error);
        }
      }
      return;
    }
    if (!speech) { onError(new Error('本机朗读不可用。')); return; }
    const voices = speech.getVoices().filter(voice => voice.localService && !isRetiredVoice(voice));
    if (!voices.length) { onError(new Error('未检测到本机语音。')); return; }
    if (speech.paused && !paused) speech.resume();
    const chunks = speechUnits(text, voices, options);
    const speak = index => {
      if (request !== sequence) return;
      if (index >= chunks.length) { onEnd(); return; }
      const part = chunks[index];
      const utterance = new browser.SpeechSynthesisUtterance(part.text);
      utterance.voice = part.voice;
      utterance.lang = part.voice?.lang || 'zh-CN';
      utterance.rate = options.rate;
      utterance.volume = options.volume;
      utterance.onend = () => speak(index + 1);
      utterance.onerror = event => {
        if (request === sequence) onError(new Error('本机语音无法播放（' + event.error + '）。'));
      };
      speech.speak(utterance);
      if (paused) speech.pause();
    };
    speak(0);
  }

  function setRate(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.5 || value > 4) return;
    rate = value;
    if (recording) recording.playbackRate = rate * recordingPace / recordingRate;
  }

  function setVolume(value) {
    if (!Number.isFinite(value) || value < 0 || value > 1) return;
    audioVolume = value;
    if (recording) recording.volume = audioVolume * temporaryGain;
  }

  return {
    start, prepare, prewarm, canStreamReference, cancel: (preservePrepared = false) => cancel(preservePrepared), setRate, setVolume,
    discardWarmClip,
    warmClip(text, options) {
      if (options.engine !== 'local' || purpose !== 'reading') return Promise.resolve(undefined);
      const key = fileSpeechKey(text, options);
      if (voiceChoice?.key === key) return voiceChoice.completion;
      discardWarmClip();
      const synthesis = fileSpeech(text, options, { prepareStream: true });
      const slot = { key, synthesis, dispatched: synthesis.dispatched };
      voiceChoice = slot;
      function preload(clip) {
        slot.preloadClip = clip;
        try { slot.media = openAudio(clip); } catch { /* Playback can open a fresh media element. */ }
      }
      slot.result = synthesis.result.then(clip => {
        if (!clip || slot.cancelled) return;
        slot.ready = !clip.streamUrl;
        preload(clip);
        return clip;
      }, error => {
        if (voiceChoice === slot) voiceChoice = undefined;
        throw error;
      });
      slot.completion = slot.result.then(async clip => {
        if (!clip?.streamUrl) return clip;
        const completed = await synthesis.streamFinished;
        if (slot.cancelled || !completed?.audio?.byteLength || completed.mimeType !== 'audio/wav') return;
        const wave = { bytes: completed.audio, mimeType: completed.mimeType, renderedRate: clip.renderedRate };
        // An early apply already owns the stream. A later apply can reuse its
        // identical finished PCM as a regular WAV, including decoder preload.
        if (voiceChoice === slot) {
          disposePreparedAudio(slot);
          discardFileSpeech(synthesis);
          slot.ready = true;
          slot.result = Promise.resolve(wave);
          preload(wave);
        }
        return wave;
      });
      return slot.completion;
    },
    ready(text, options, { prime = false } = {}) {
      const key = fileSpeechKey(spokenText(text, options), options);
      const index = queuedSpeechIndex(key, options, prime);
      const slot = voiceChoice?.key === key ? voiceChoice : prepared[index];
      return Boolean(slot?.ready && (!slot.preloadClip?.streamUrl ||
        (!slot.media?.audio.error && slot.media?.audio.readyState >= 2)));
    },
    isBuffering() { return buffering; },
    canFade() { return mode === 'azure' || mode === 'local'; },
    setTemporaryGain(value) {
      temporaryGain = value;
      if (recording) recording.volume = audioVolume * temporaryGain;
    },
    pause() {
      paused = true;
      if (mode === 'azure' || mode === 'local') recording?.pause();
      else if (mode === 'sapi' && sapiJob?.id != null) void sapi.sapiPause(sapiJob.id).catch(() => {});
      else speech?.pause();
    },
    async resume() {
      paused = false;
      if (mode === 'azure' || mode === 'local') await startRecording?.();
      else if (mode === 'sapi' && sapiJob?.id != null) {
        const response = await sapi.sapiResume(sapiJob.id);
        if (response?.ok === false) throw new Error(response.message || '无法继续本机朗读。');
      } else speech?.resume();
    },
    catalog,
    localCatalog,
    localVoices() { return localState || []; },
    localAvailable() { return localState?.some(voice => voice.available) || false; },
    voices() { return nativeState?.voices || speech?.getVoices().filter(voice => voice.localService && !isRetiredVoice(voice)) || []; },
    audioAvailable() { return nativeState ? nativeState.audioOutputs > 0 : false; },
  };
}

export function makePlayback({ getPage, pageCount, transport, preferences, changed, failed, continueAcrossPages = true }) {
  let revision = 0;
  let state = { status: 'idle', page: 1, sentence: 0, total: 0, finished: false };
  let readyVoice = false;
  let resuming = false;
  let idlePreparation;
  let previousPlan;
  let priorPlan;
  let activeNarration;
  let pausedContinuation;
  let timer;
  let fadeTimer;
  let deadline = 0;
  let sleepMinutes = 0;
  let voicePreparationGeneration = 0;

  function clearFade() {
    if (fadeTimer === undefined) return;
    clearInterval(fadeTimer);
    fadeTimer = undefined;
    transport.setTemporaryGain(1);
  }

  function sleepExpired() {
    deadline = 0;
    sleepMinutes = 0;
    if (state.failure) return;
    if (state.status !== 'playing' || !transport.canFade?.()) {
      api.stop();
      return;
    }
    const duration = 30_000;
    const end = Date.now() + duration;
    fadeTimer = setInterval(() => {
      const remaining = end - Date.now();
      if (remaining <= 0 || !transport.canFade()) api.stop();
      else transport.setTemporaryGain(Math.min(remaining / duration, 1));
    }, 1000);
  }

  function publish(patch) {
    state = { ...state, ...patch };
    changed({ ...state });
  }
  function reportFailure(cause, position, fromPlayback = true) {
    const error = cause || new Error('无法朗读。');
    publish({ ...position, status: 'idle', failure: fromPlayback ? error : undefined });
    failed(error);
  }
  function invalidate(preservePrepared = false) {
    revision++;
    readyVoice = false;
    resuming = false;
    idlePreparation = undefined;
    pausedContinuation = undefined;
    void transport.cancel(preservePrepared);
    return revision;
  }

  async function resume() {
    if (resuming) return;
    resuming = true;
    const generation = revision;
    try {
      await transport.resume();
      if (generation === revision && state.status === 'paused') publish({ status: transport.isBuffering?.() ? 'loading' : 'playing' });
    } catch (error) {
      if (generation === revision && state.status === 'paused') {
        invalidate();
        clearFade();
        reportFailure(error);
      }
    } finally {
      if (generation === revision) resuming = false;
    }
  }
  function usePlan(plan) {
    // Concurrent reads of the same look-ahead page must not occupy both slots.
    // Keep the most recent two distinct pages so the current page survives.
    const other = [previousPlan, priorPlan].find(cached => cached && cached.page !== plan.page);
    previousPlan = plan;
    priorPlan = other;
    return plan.sentences;
  }
  function planSentences(content, omitFurniture, page) {
    const layout = typeof content === 'string' ? { text: content } : content;
    const source = layout?.text;
    const exclusions = layout?.speechExclusions;
    const spatial = layout?.spatial;
    const blocks = layout?.blocks;
    const cached = [previousPlan, priorPlan].find(plan => plan && plan.page === page && plan.source === source &&
      plan.exclusions === exclusions && plan.spatial === spatial && plan.blocks === blocks && plan.omitFurniture === omitFurniture);
    if (cached) return usePlan(cached);
    const sentences = speechSentences(layout, omitFurniture);
    return usePlan({ page, source, exclusions, spatial, blocks, omitFurniture, sentences });
  }

  async function readSentences(page, { allowCached = false, lookahead = false } = {}) {
    const omitFurniture = preferences().omitFurniture;
    const cached = allowCached && [previousPlan, priorPlan].find(plan =>
      plan?.page === page && plan.omitFurniture === omitFurniture);
    globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'readPage', page, allowCached, cached: Boolean(cached) });
    if (cached) return usePlan(cached);
    const content = await getPage(page, { lookahead });
    globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'readPageDone', page });
    return planSentences(content, omitFurniture, page);
  }

  function preparePosition(page, sentence, text, options) {
    const selected = Math.max(0, Math.min(text.length - 1, sentence));
    const openMoss = usesOpenMoss(options);
    const reference = usesReferenceNarrator(options) && transport.canStreamReference?.();
    const limit = openMoss ? openMossLookahead : reference || options.rate > 2 ? 3 : 2;
    const clips = followingText(text, text[selected]?.joinedTo ?? selected, limit,
      (source, index) => localClauses(source, openMoss && !unfinishedPageTail(page, text, index),
        reference ? referencePassageLimit : undefined), openMoss, reference);
    if (!clips.length) return;
    idlePreparation = { page, sentence };
    transport.prewarm(clips, options);
  }

  function nextAudible(text, start) {
    while (start < text.length && (!text[start].text || /^[\s\p{P}]*$/u.test(text[start].text))) start++;
    return start;
  }

  function unfinishedPageTail(page, text, index) {
    return page < pageCount && nextAudible(text, index + 1) === text.length &&
      !text[index].structuralEdge && !sentenceEnd.test(text[index].text);
  }

  function readAhead(page) {
    const ahead = { promise: readSentences(page + 1, { lookahead: true }) };
    void ahead.promise.then(next => { ahead.text = next; }).catch(() => {});
    return ahead;
  }

  async function loadPosition(current, sentence, { playing, stepForward, generation, upcoming, consumed = false, prime = false, explicit = false }) {
    let text;
    let selected;
    try {
      do {
        text = upcoming ? await upcoming.catch(() => generation === revision ? readSentences(current, { allowCached: prime && explicit }) : [])
          : await readSentences(current, { allowCached: prime && explicit });
        upcoming = undefined;
        if (generation !== revision) return;
        selected = Math.max(0, Math.min(text.length - 1, sentence));
        if (playing) selected = nextAudible(text, text[selected]?.joinedTo ?? selected);
        if (selected < text.length || current === pageCount || (!playing && !text.length)) break;
        current++;
        sentence = 0;
        stepForward = true;
      } while (current <= pageCount);
    } catch (error) {
      if (generation === revision) {
        if (prime && preferences().engine === 'local') void transport.cancel();
        clearFade();
        const position = playing ? { page: current, sentence, total: 0 } : { total: 0 };
        reportFailure(error, position, playing);
      }
      return;
    }
    publish({ page: current, sentence: selected, total: text.length });
    if (!playing) {
      const options = preferences();
      if (generation === revision && options.engine === 'local' && options.voice === openMossMandarinVoice && transport.prewarm) {
        preparePosition(current, selected, text, options);
      }
      return;
    }
    if (state.status !== 'loading') return;
    if (!text[selected]?.text) {
      if (consumed && current === pageCount) {
        clearFade();
        publish({ status: 'idle', finished: true });
        return;
      }
      if (prime && preferences().engine === 'local') void transport.cancel();
      clearFade();
      reportFailure(new Error('这一页没有可朗读文字。'));
      return;
    }
    let ahead;
    const options = preferences();
    if (usesOpenMoss(options) && continueAcrossPages && current < pageCount &&
        nextAudible(text, selected + openMossLookahead) >= text.length) {
      let tail = text.length - 1;
      while (tail > selected && !text[tail].text) tail--;
      if (unfinishedPageTail(current, text, tail)) {
        ahead = readAhead(current);
        // Cached continuations can enter the first lookahead request. An OCR miss
        // must not block the opening clip.
        let timer;
        try {
          await Promise.race([ahead.promise.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 28); })]);
        } finally { clearTimeout(timer); }
        if (generation !== revision || state.status !== 'loading') return;
      }
    }
    await playSentence(current, text, selected, generation, prime, ahead, undefined, 0, explicit);
  }

  async function seek(page, sentence, { playing = state.status === 'playing', stepForward = false, continuation, explicit = false } = {}) {
    globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'seek', page, sentence, explicit });
    const current = validPage(page, pageCount);
    const selectedSentence = validSentence(sentence);
    const warmedPosition = idlePreparation?.page === current && idlePreparation.sentence === selectedSentence;
    const onCurrentPage = state.page === current && ['loading', 'playing', 'paused'].includes(state.status);
    const options = preferences();
    const preserve = options.engine === 'local' && (playing ? warmedPosition || onCurrentPage
      : onCurrentPage && options.voice === openMossMandarinVoice && Boolean(transport.prewarm));
    const generation = invalidate(preserve);
    const status = playing ? 'loading' : state.status === 'idle' ? 'idle' : 'paused';
    publish({ status, page: current, sentence: selectedSentence, finished: false, failure: undefined });
    return loadPosition(current, selectedSentence, {
      playing, stepForward, generation, prime: true, explicit,
      ...(continuation && { upcoming: Promise.resolve(continuation), consumed: true }),
    });
  }

  function passageAt(text, selected, split, openMoss, reference = false) {
    const source = text[selected].text;
    const following = nextAudible(text, selected + 1);
    const next = text[following];
    if (openMoss && next && !text[selected].structuralEdge && !next.structuralEdge &&
        shortMandarinQuestion.test(source) && !shortMandarinQuestion.test(next.text) &&
        sentenceEnd.test(next.text) && source.length + 1 + next.text.length <= openMossPassageLimit &&
        !/^[“‘"'「『]/u.test(next.text)) {
      const clip = source + ' ' + next.text;
      return { clips: [clip], following: nextAudible(text, following + 1), cue: {
        sentence: following, fraction: speechLength(source) / speechLength(clip),
      } };
    }
    if (reference && !text[selected].structuralEdge && sentenceEnd.test(source) && !sectionStart.test(source)) {
      let combined = source;
      let index = following;
      const cues = [];
      while (index < text.length && cues.length < 3) {
        const next = text[index];
        if (next.structuralEdge || !sentenceEnd.test(next.text) || sectionStart.test(next.text)) break;
        const joined = combined + ' ' + next.text;
        if (speechLength(joined) > referencePassageLimit) break;
        cues.push({ sentence: index, length: speechLength(combined) });
        combined = joined;
        index = nextAudible(text, index + 1);
      }
      if (cues.length) {
        const length = speechLength(combined);
        return { clips: [combined], following: index, cues: cues.map(cue => ({ sentence: cue.sentence, fraction: cue.length / length })) };
      }
    }
    return { clips: split(source, selected), following };
  }

  function followingText(text, start, limit, split, openMoss, reference = false) {
    const next = [];
    for (let index = nextAudible(text, start); index < text.length && next.length < limit;) {
      const passage = passageAt(text, index, split, openMoss, reference);
      next.push(...passage.clips.slice(0, limit - next.length));
      index = passage.following;
    }
    return next;
  }

  function joinPageBoundary(text, next, split, wholeSentence, reference = false) {
    if (!continueAcrossPages || !next.length) return;
    let last = text.length - 1;
    while (last >= 0 && !text[last].text) last--;
    const index = nextAudible(next, 0);
    if (last < 0 || index === next.length || text[last].structuralEdge || next[index].structuralEdge) return;
    const tail = text[last].text;
    const head = next[index].text;
    const depth = openParentheses(tail);
    if (!isContinuingProse(tail, head, depth)) return;

    const whole = wholeSentence && sentenceEnd.test(head) &&
      tail.length + head.length + 1 <= (reference ? referencePassageLimit : openMossPageJoinLimit);
    const clips = whole ? [tail] : split(tail, last);
    const lastClip = clips.at(-1);
    const room = (reference ? referencePassageLimit : 56) - speechLength(lastClip);
    const prefix = whole ? head : continuingPrefix(head, room, depth);
    if (!prefix) return;
    const hanContinuation = /\p{Script=Han}$/u.test(lastClip) && /^[\p{Script=Han}\p{Nd}（《「『“‘]/u.test(prefix);
    const unspaced = /[（《「『“‘，、：；·\u00ad-]$/u.test(lastClip) || /^[，。、；：！？）)\]}”’»]/u.test(prefix);
    clips[clips.length - 1] = lastClip + (hanContinuation || unspaced ? '' : ' ') + prefix;
    // Only automatic playback consumes the words already spoken on the previous page.
    const remainder = next.slice();
    remainder[index] = { ...next[index], text: head.slice(prefix.length).trimStart() };
    return { last, clips, remainder };
  }

  async function playSentence(current, text, selected, generation, prime = false, ahead, clauses, part = 0, explicit = false) {
    const options = preferences();
    const local = options.engine === 'local' && typeof transport.ready === 'function';
    const openMoss = local && usesOpenMoss(options);
    const reference = local && usesReferenceNarrator(options) && transport.canStreamReference?.();
    const limit = openMoss ? openMossLookahead : local ? 3 : 1;
    const split = local ? (source, index) => localClauses(source, openMoss &&
      !unfinishedPageTail(current, text, index), reference ? referencePassageLimit : undefined) : source => [source];
    const splitNext = openMoss
      ? (next, source, index) => localClauses(source, !unfinishedPageTail(current + 1, next, index))
      : (_next, source) => split(source);
    const passage = passageAt(text, selected, split, openMoss, reference);
    const { following } = passage;
    const boundary = ahead?.text ? joinPageBoundary(text, ahead.text, split, (openMoss || reference) && !part, reference) : undefined;
    const joined = boundary?.last === selected ? boundary : undefined;
    clauses = joined?.clips ?? clauses ?? passage.clips;
    const sameSentence = clauses.slice(part + 1, part + 1 + limit);
    const more = next => {
      const futureTail = following < text.length || part + 1 < clauses.length;
      const upcomingJoin = joined ?? (futureTail
        ? joinPageBoundary(text, next, split, (openMoss || reference) && following < text.length, reference) : undefined);
      const splitLater = upcomingJoin ? (value, index) => index === upcomingJoin.last ? upcomingJoin.clips : split(value) : split;
      const remaining = upcomingJoin?.last === selected ? upcomingJoin.clips.slice(part + 1, part + 1 + limit) : sameSentence;
      const samePage = [...remaining, ...followingText(text, following, limit - remaining.length, splitLater, openMoss, reference)];
      const nextPage = upcomingJoin?.remainder ?? next;
      return [...samePage, ...followingText(nextPage, 0, limit - samePage.length,
        (value, index) => splitNext(nextPage, value, index), openMoss, reference)];
    };
    const successors = more(ahead?.text ?? []);
    const earlyLookahead = local && usesReferenceNarrator(options) && current < pageCount;
    let queuedAhead = earlyLookahead && Boolean(ahead?.text);
    function prepareAhead(next) {
      if (queuedAhead || generation !== revision || !readyVoice) return;
      const upcomingText = more(next);
      if (upcomingText.length && transport.prepare) {
        queuedAhead = transport.prepare(local ? upcomingText : upcomingText[0], preferences()) !== false;
      }
    }
    function complete() {
      if (generation !== revision) return;
      const nextGeneration = ++revision;
      readyVoice = false;
      resuming = false;
      if (following >= text.length && !sameSentence.length && current === pageCount) {
        clearFade();
        publish({ status: 'idle', finished: true });
      } else if (state.status === 'paused') {
        if (!sameSentence.length) {
          pausedContinuation = joined?.remainder;
          publish(following < text.length ? { sentence: following } : { page: current + 1, sentence: 0, total: 0 });
        }
      } else if (sameSentence.length) {
        void playSentence(current, text, selected, nextGeneration, false, ahead, clauses, part + 1);
      } else if (following < text.length) {
        void playSentence(current, text, following, nextGeneration, false, ahead);
      } else {
        publish({ status: 'loading', page: current + 1, sentence: 0 });
        const upcoming = joined ? Promise.resolve(joined.remainder) : ahead?.promise;
        void loadPosition(current + 1, 0, { playing: true, stepForward: true, generation: nextGeneration, upcoming, consumed: Boolean(joined) });
      }
    }
    function error(cause) {
      if (generation === revision && readyVoice) {
        invalidate();
        clearFade();
        reportFailure(cause);
      }
    }
    readyVoice = true;
    const waitForAudio = local && ((prime && successors.length) || !transport.ready(clauses[part], options, { prime }));
    const status = waitForAudio ? 'loading' : 'playing';
    if (state.status !== status || state.page !== current || state.sentence !== selected || state.total !== text.length) {
      publish({ status, page: current, sentence: selected, total: text.length });
    }
    if (generation !== revision || !readyVoice) return;
    try {
      const sentenceCue = passage.cue && { fraction: passage.cue.fraction, advance() {
        if (generation !== revision || state.status !== 'playing') return false;
        publish({ sentence: passage.cue.sentence });
      } };
      activeNarration = { generation, page: current, sentence: selected, text: clauses[part], sentences: text,
        joined: Boolean(joined), aheadText: ahead?.text };
      const sentenceCues = passage.cues?.map(cue => ({ fraction: cue.fraction, advance() {
        if (generation !== revision || state.status !== 'playing') return false;
        activeNarration.sentence = cue.sentence;
        publish({ sentence: cue.sentence });
      } }));
      const starting = transport.start(clauses[part], options, complete, error, { successors, prime, explicit, sentenceCue, sentenceCues });
      if (earlyLookahead) {
        ahead ??= readAhead(current);
        void ahead.promise.then(prepareAhead).catch(() => {});
      }
      await starting;
    } catch (cause) {
      error(cause);
      return;
    }
    if (generation !== revision || !readyVoice) return;
    if (state.status === 'loading') publish({ status: 'playing' });
    if (current < pageCount && (continueAcrossPages || local || following >= text.length)) {
      ahead ??= readAhead(current);
      void ahead.promise.then(prepareAhead).catch(() => {});
    }
  }
  const api = {
    get state() { return { ...state }; },
    async stepSentence(offset) {
      const { page, sentence, status } = state;
      const playing = status === 'playing' || status === 'loading';
      const generation = revision;
      let text = [previousPlan, priorPlan].find(plan => plan?.page === page)?.sentences;
      if (!text) {
        try { text = await readSentences(page); }
        catch (error) { if (generation === revision) failed(error); return; }
        if (generation !== revision || state.page !== page || state.sentence !== sentence || state.status !== status) return;
      }
      const current = text[sentence]?.joinedTo ?? sentence;
      if (offset > 0) {
        const next = nextAudible(text, current + 1);
        if (next < text.length) return seek(page, next, { explicit: true, playing });
        if (page < pageCount) return seek(page + 1, 0, { explicit: true, playing, stepForward: true });
        return;
      }
      for (let i = Math.min(current, text.length) - 1; i >= 0; i--) {
        if (text[i].text && !/^[\s\p{P}]*$/u.test(text[i].text)) return seek(page, i, { explicit: true, playing });
      }
    },
    spokenThrough(page, index) {
      const plan = [previousPlan, priorPlan].find(item => item?.page === page);
      return plan?.sentences[index]?.through ?? index;
    },
    get sleepRemaining() { return Math.max(0, deadline - Date.now()); },
    get sleepMinutes() { return sleepMinutes; },
    restore(position) {
      publish({ status: 'idle', page: validPage(position.page, pageCount), sentence: validSentence(position.sentence),
        total: 0, finished: false, failure: undefined });
    },
    async prepareVoice(voice) {
      if (!transport.warmClip) return false;
      const preparation = ++voicePreparationGeneration;
      const options = { ...preferences(), engine: 'local', voice };
      const openMoss = usesOpenMoss(options);
      const reference = usesReferenceNarrator(options) && transport.canStreamReference?.();
      const maximum = reference ? referencePassageLimit : undefined;
      const active = activeNarration;
      let text;
      if (active?.generation === revision) {
        const split = (value, index) => localClauses(value,
          openMoss && !unfinishedPageTail(active.page, active.sentences, index), maximum);
        let boundary;
        if (active.joined || ((openMoss || reference) && continueAcrossPages && active.page < pageCount &&
            unfinishedPageTail(active.page, active.sentences, active.sentence))) {
          const next = active.aheadText ?? await readSentences(active.page + 1, { lookahead: true });
          boundary = joinPageBoundary(active.sentences, next, split, openMoss || reference, reference);
        }
        if (boundary?.last === active.sentence) text = boundary.clips[0];
        else if (active.joined) text = active.text;
        else {
          // Re-segment the source for the target narrator. Different engines do
          // not necessarily split a sentence at the same clause boundary.
          text = passageAt(active.sentences, active.sentence, split, openMoss, reference).clips[0];
        }
      }
      if (!text && ['playing', 'paused', 'loading'].includes(state.status)) {
        // A clip can end between opening the voice panel and pausing it. Resolve
        // the newly published sentence instead of silently skipping prewarm.
        const page = state.page;
        const source = await readSentences(page);
        const selected = nextAudible(source, source[state.sentence]?.joinedTo ?? state.sentence);
        if (selected < source.length) {
          const passage = passageAt(source, selected,
            (value, index) => localClauses(value, openMoss && !unfinishedPageTail(page, source, index), maximum), openMoss, reference);
          text = passage.clips[0];
        }
      }
      if (!text || preparation !== voicePreparationGeneration) return false;
      const spoken = spokenText(text, options);
      globalThis.__astraVoiceTrace?.push({ at: Math.round(performance.now()), type: 'prepareVoice', voice, text: spoken,
        page: state.page, sentence: state.sentence, activeText: active?.text });
      const clip = await transport.warmClip(spoken, options);
      return Boolean(clip);
    },
    cancelVoicePreparation() {
      voicePreparationGeneration++;
      transport.discardWarmClip?.();
    },
    prewarm(page, sentence, layout) {
      const options = preferences();
      if (state.status !== 'idle' || state.finished || state.failure || options.engine !== 'local' || !transport.prewarm) return;
      preparePosition(page, sentence, planSentences(layout, options.omitFurniture, page), options);
    },
    cancelPrewarm() {
      if (!idlePreparation) return;
      idlePreparation = undefined;
      void transport.cancel();
    },
    seek,
    toggle(page) {
      if (state.status === 'playing' || state.status === 'loading') {
        if (readyVoice) transport.pause();
        publish({ status: 'paused' });
      } else if (state.status === 'paused' && readyVoice) {
        void resume();
      } else if (state.status === 'paused' || state.page === page) {
        void seek(state.page, state.sentence, { playing: true, stepForward: Boolean(pausedContinuation), continuation: pausedContinuation });
      } else void seek(page, 0, { playing: true });
    },
    stop() {
      api.cancelVoicePreparation();
      invalidate();
      previousPlan = undefined;
      priorPlan = undefined;
      clearTimeout(timer);
      clearFade();
      deadline = 0;
      sleepMinutes = 0;
      publish({ status: 'idle', finished: false, failure: undefined });
    },
    sleep(minutes) {
      if (!Number.isFinite(minutes) || minutes < 0) return;
      clearTimeout(timer);
      clearFade();
      // Browser timers use signed 32-bit millisecond delays. Clamp impractical
      // values instead of letting an overflow fire the sleep timer immediately.
      minutes = Math.min(minutes, Math.floor(2_147_483_647 / 60_000));
      sleepMinutes = minutes;
      deadline = minutes > 0 ? Date.now() + minutes * 60000 : 0;
      if (deadline) timer = setTimeout(sleepExpired, minutes * 60000);
    },
  };
  return api;
}

const sentenceEnd = /[。！？!?.…][”’"'）)】》」』\]]*$/u;
const sectionStart = /^(?:第[一二三四五六七八九十百零〇\d]+[章节篇部卷]|(?:Chapter|Part|Section|Volume|Appendix)\s+(?:\d+|[IVXLCDM]+)\b|(?:目录|前言|后记|序言|参考文献)(?:\s|[:：]|$)|[\d一二三四五六七八九十]+[.．、)](?:\s|\p{L})|[●•■])/iu;

function openParentheses(text) {
  let depth = 0;
  for (const character of text) {
    if ('(（'.includes(character)) depth++;
    else if (')）'.includes(character)) depth = Math.max(0, depth - 1);
  }
  return depth;
}

function isContinuingProse(tail, head, depth) {
  if (sentenceEnd.test(tail) || sectionStart.test(head) || sectionStart.test(tail) ||
      /^\p{Nd}+\s*(?:分|项|条)?[：:]$/u.test(tail)) return false;
  if (/^[“‘"'「『]/u.test(head)) return /[:：]$/u.test(tail);
  if (/^\p{N}/u.test(head)) {
    const citation = depth > 0 && /\d[\s\S]*[)）]/u.test(head);
    const date = /^\p{Nd}{1,4}(?:年|月|日|点|时)/u.test(head) && /[于在自至到]$/u.test(tail);
    return citation || date;
  }
  if (/^\p{Lu}/u.test(head)) return depth > 0 || /[,，:：;；—–]$/u.test(tail) ||
    /\b(?:of|and|the|a|an|to|for|with|by|as|in|on|upon|from)$/iu.test(tail);
  return /^[\p{L}\p{M}（(《〈，、,]/u.test(head);
}

function speechLength(text) {
  let length = 0;
  for (const character of text) length += /[\p{Script=Latin}0-9\s]/u.test(character) ? .5 : 1;
  return length;
}

function continuingPrefix(text, room, depth) {
  let length = 0;
  let offset = 0;
  for (const character of text) {
    offset += character.length;
    length += speechLength(character);
    if (length > room) return;
    if ('（([“‘「『《'.includes(character)) depth++;
    else if ('）)]”’」』》'.includes(character)) depth = Math.max(0, depth - 1);
    if (offset > 1 && depth === 0 && /[，,；;]/u.test(character) &&
        !(/\d/u.test(text[offset - 2]) && /\d/u.test(text[offset]))) return text.slice(0, offset);
  }
  return text;
}

function detachedOcrEdge(layout, sentence, atStart) {
  if (!Array.isArray(layout.spatial?.rows)) return false;
  const compact = value => value.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const spoken = compact(sentence.text);
  const rows = layout.spatial.rows.filter(row => typeof row?.text === 'string' && row.direction !== 'ttb' &&
    [row.y, row.width, row.height].every(Number.isFinite));
  const body = rows.filter(row => row.width >= .59);
  return rows.some(row => {
    if (row.width >= .52 || (atStart ? row.y > .105 : row.y < .88)) return false;
    const label = compact(row.text);
    if (label.length < 4 || !(atStart ? spoken.startsWith(label) : spoken.endsWith(label))) return false;
    const distances = body.map(line => atStart ? line.y - row.y : row.y - line.y).filter(gap => gap > 0);
    return distances.length > 0 && Math.min(...distances) >= Math.max(.029, row.height * 1.5);
  });
}

function markStructuralEdges(layout, plan) {
  let first = 0;
  while (first < plan.length && !plan[first].text) first++;
  let last = plan.length - 1;
  while (last >= first && !plan[last].text) last--;
  if (last < first) return plan;

  const blockAt = offset => layout.blocks?.find(block => block.start <= offset && offset < block.end &&
    block.text === layout.text.slice(block.start, block.end));

  const initial = plan[first];
  const final = plan[last];
  const headBlock = blockAt(initial.spokenStart ?? initial.start);
  const tailBlock = blockAt((final.spokenEnd ?? final.end) - 1);
  const shortHeading = initial.text.length < 30 && !sentenceEnd.test(initial.text) &&
    /^[ \t\r]*\n[ \t\r]*\n/u.test(layout.text.slice(initial.spokenEnd ?? initial.end));
  if ((headBlock?.type && headBlock.type !== 'paragraph') || shortHeading || detachedOcrEdge(layout, initial, true)) {
    initial.structuralEdge = true;
  }
  if ((tailBlock?.type && tailBlock.type !== 'paragraph') || detachedOcrEdge(layout, final, false)) final.structuralEdge = true;
  return plan;
}

function boundaryText(text, omissions) {
  let normalized = '';
  let cursor = 0;
  for (const { start, end, reason } of omissions) {
    if (end <= cursor) continue;
    let left = Math.max(cursor, start);
    let right = end;
    if (reason === 'folio' || reason === 'margin-note') {
      const before = text.slice(cursor, left);
      const after = text.slice(right);
      const gapBefore = /\s+$/u.exec(before)?.[0] ?? '';
      const gapAfter = /^\s+/u.exec(after)?.[0] ?? '';
      if (gapBefore.includes('\n') && gapAfter.includes('\n') &&
          /[\p{L}\p{N},，、]$/u.test(before.trimEnd()) && /^\p{L}/u.test(after.trimStart())) {
        left -= gapBefore.length;
        right += gapAfter.length;
      }
    }
    normalized += text.slice(cursor, left) + ' '.repeat(right - left);
    cursor = right;
  }
  normalized += text.slice(cursor);
  return normalized
    .replace(/(?<![\p{Script=Latin}\d])(?:[A-Z]\.[ \t]*){2,4}(?=[A-Z][a-z])/gu,
      initial => initial.replaceAll('.', '·'))
    .replace(/(?<!\p{Script=Latin})(?:Mr|Mrs|Ms|Dr|Prof)\.(?=[ \t]+[A-Z][a-z])/gu,
      title => title.replace('.', '·'))
    .replace(/[。！？!?](?=[”」』][ \t]*(?:我|他|她|那人)(?:低声|轻声|大声|笑着)?(?:说道?|问道?|答道?)(?:[。！？!?，,：:]|$))/gu, '·');
}

function speechSentences(layout, omitFurniture) {
  const text = layout?.text || '';
  if (!text) return [];
  const suppress = [
    ...(layout?.speechExclusions || []),
    ...speechFootnoteRanges(text, layout?.spatial),
    ...speechPageNumberRanges(text, layout?.spatial),
  ];
  const header = omitFurniture && speechRunningHeaderRange(text, layout?.spatial);
  if (header) suppress.push(header);
  const { gaps, prefix } = narrationWraps(layout, suppress);
  suppress.push(...gaps);
  const omissions = suppress.filter(({ start, end }) => Number.isInteger(start) && Number.isInteger(end) &&
    start >= 0 && end > start && end <= text.length).sort((left, right) => left.start - right.start);
  const spokenBoundaries = boundaryText(text, omissions);
  const original = sentences(text);
  if (spokenBoundaries === text) return markStructuralEdges(layout, original);

  // The reader, search and saved positions use the original sentence indices.
  // A combined utterance belongs to its first source sentence.
  const result = original.map(sentence => ({ ...sentence, text: '' }));
  let index = 0;
  let firstOmission = 0;
  for (const { start, end } of sentences(spokenBoundaries)) {
    while (index < original.length && original[index].end <= start) index++;
    if (index === original.length) break;
    const fragments = prefix && start === 0 ? [prefix] : [];
    let cursor = start;
    while (firstOmission < omissions.length && omissions[firstOmission].end <= start) firstOmission++;
    for (let part = firstOmission; part < omissions.length && omissions[part].start < end; part++) {
      const range = omissions[part];
      if (range.end <= cursor) continue;
      if (range.start > cursor) fragments.push(text.slice(cursor, range.start));
      cursor = Math.min(end, range.end);
    }
    if (cursor < end) fragments.push(text.slice(cursor, end));
    const spoken = fragments.join('').trim().replace(/\s+/gu, ' ');
    if (!spoken) continue;
    result[index].text = [result[index].text, spoken].filter(Boolean).join(' ');
    result[index].spokenStart ??= start;
    result[index].spokenEnd = end;
    for (let next = index + 1; next < original.length && original[next].start < end; next++) {
      const source = original[next];
      if (spokenBoundaries.slice(source.start, Math.min(end, source.end)).trim() || (prefix && next === 1)) {
        result[next].joinedTo = index;
        if ((result[index].through ?? index) === next - 1) result[index].through = next;
      }
    }
  }
  return markStructuralEdges(layout, result);
}
