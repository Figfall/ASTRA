const fs = require('node:fs');
const path = require('node:path');
const { endianness } = require('node:os');
const { byId, sherpaConfig, zipvoiceReference } = require('./local-voice-config.cjs');
const { conditionReadingWave } = require('./local-voice-pauses.cjs');
const { conditionCloseSamples } = require('./reference-voice-tone.cjs');
const { prepareLocalVoiceText, mandarinClosingPhrase } = require('./local-voice-text.cjs');
const { bringNarratorForward } = require('./local-narrator-tone.cjs');

const rate = 24000;
const maxFrames = rate * 180;
const waveHeaderSize = 44;
const littleEndian = endianness() === 'LE';

function encodeWave(audio, { reading = false, generationRate = 1, tail, peakCeiling, referenceTone = false, gainDb = 0 } = {}) {
  let frameCount = 0;
  const parts = audio.map(({ samples, sampleRate }) => {
    if (!ArrayBuffer.isView(samples) || !samples.length || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
      throw new Error('语音采样格式无效。');
    }
    const count = Math.round(samples.length * rate / sampleRate);
    frameCount += count;
    if (frameCount > maxFrames) throw new Error('本地语音结果超出时长限制。');
    return { count, samples, sampleRate };
  });
  let gain = 1;
  if (peakCeiling) {
    // Reference-based synthesis can exceed full scale. Preserve dynamics while
    // leaving headroom before conversion to signed PCM.
    let sourcePeak = 0;
    for (const { samples } of parts) {
      for (const sample of samples) sourcePeak = Math.max(sourcePeak, Math.abs(sample));
    }
    if (sourcePeak > peakCeiling) gain = peakCeiling / sourcePeak;
  }
  const referenceSamples = referenceTone ? new Float64Array(frameCount) : null;
  const pcmSize = frameCount * 2;
  const wave = Buffer.alloc(waveHeaderSize + pcmSize);
  const output = littleEndian ? new Int16Array(wave.buffer, wave.byteOffset + waveHeaderSize, frameCount) : null;
  wave.write('RIFF'); wave.writeUInt32LE(pcmSize + 36, 4); wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24); wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(pcmSize, 40);
  let offset = waveHeaderSize;
  let peak = 0;
  for (const { count, samples, sampleRate } of parts) {
    const alreadyAtOutputRate = sampleRate === rate && samples instanceof Float32Array;
    for (let frame = 0; frame < count; frame++) {
      let value;
      if (alreadyAtOutputRate) value = samples[frame];
      else {
        const position = frame * sampleRate / rate;
        const first = Math.floor(position);
        const fraction = position - first;
        const left = samples[Math.min(first, samples.length - 1)];
        const right = samples[Math.min(first + 1, samples.length - 1)];
        value = left * (1 - fraction) + right * fraction;
      }
      if (!Number.isFinite(value)) throw new Error('语音采样包含无效数值。');
      if (referenceSamples) referenceSamples[(offset - waveHeaderSize) / 2] = value * 32767;
      else {
        const pcm = Math.round(Math.max(-1, Math.min(1, value * gain)) * 32767);
        peak = Math.max(peak, Math.abs(pcm));
        if (output) output[(offset - waveHeaderSize) / 2] = pcm;
        else wave.writeInt16LE(pcm, offset);
      }
      offset += 2;
    }
  }
  if (referenceSamples) {
    peak = conditionCloseSamples(referenceSamples, gainDb);
    if (output && Number.isFinite(peak)) {
      for (let frame = 0; frame < referenceSamples.length; frame++) output[frame] = Math.round(referenceSamples[frame]);
    } else {
      for (let frame = 0; frame < referenceSamples.length; frame++) {
        wave.writeInt16LE(Math.round(referenceSamples[frame]), waveHeaderSize + frame * 2);
      }
    }
  }
  if (peak < 4) throw new Error('本地语音只返回了静音。');
  return reading ? conditionReadingWave(wave, { generationRate, tail, trimInternal: !referenceTone }) : wave;
}

// A single request may contain several complete sentences. Retain the
// original quiet edges and add only the missing pause at real punctuation.
// A hard split for the model's character limit must not create a full stop.
function encodeReferenceSpeech(parts, { reading, generationRate = 1 }) {
  let bytes = 0;
  const clips = parts.map(({ text, ...part }, index) => {
    // Per-voice trim precedes the look-ahead peak limiter, including during auditions.
    const wave = encodeWave([part], { referenceTone: true, gainDb: part.gainDb });
    const ended = text.replace(/[”’"'）)】》」』\s]+$/u, '');
    const clause = /[,，、;；:：]$/u.test(ended);
    const sentence = /[。！？.!?…]$/u.test(ended);
    const pause = clause ? .10 : sentence ? .205 : 0;
    // In previews only the gaps between sentences need to be filled.
    const lastPreview = !reading && index === parts.length - 1;
    const clip = lastPreview ? wave : conditionReadingWave(wave, {
      generationRate, tail: clause ? 'clause' : 'sentence', trimInternal: false, minTailSeconds: pause,
    });
    bytes += clip.length - waveHeaderSize;
    if (bytes > maxFrames * 2) throw new Error('本地语音结果超出时长限制。');
    return index ? clip.subarray(waveHeaderSize) : clip;
  });
  if (!clips.length) throw new Error('本地语音只返回了静音。');
  if (clips.length === 1) return clips[0];
  const wave = Buffer.concat(clips);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.writeUInt32LE(bytes, 40);
  return wave;
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function speechChunks(text) {
  const chunks = [];
  for (const { segment } of sentences.segment(text)) {
    const characters = Array.from(segment.trim());
    let start = 0;
    while (start < characters.length) {
      let end = Math.min(characters.length, start + 135);
      if (end < characters.length) {
        let boundary = end;
        while (boundary > start + 90 && !/[\s，、；;,:：]/u.test(characters[boundary - 1])) boundary--;
        if (boundary > start + 90) end = boundary;
      }
      const chunk = characters.slice(start, end).join('').trim();
      if (chunk) chunks.push(chunk);
      start = end;
    }
  }
  return chunks;
}

function serve(root, binaryWave) {
  process.chdir(root);
  const api = require(path.join(root, 'node_modules', 'sherpa-onnx-node'));
  // Electron requires audio to live in an ArrayBuffer owned by V8.
  const enableExternalBuffer = !process.versions.electron;
  const engines = new Map();
  const references = new Map();
  function referenceOptions(voice) {
    if (references.has(voice.id)) return references.get(voice.id);
    const pair = zipvoiceReference(root, voice.id);
    if (!pair) throw new Error('找不到本地声线的参考音频和逐字稿。');
    const { samples, sampleRate } = api.readWave(pair.audio, enableExternalBuffer) || {};
    const referenceText = fs.readFileSync(pair.text, 'utf8').trim();
    if (!(samples instanceof Float32Array) || !samples.length || sampleRate !== rate || !referenceText) {
      throw new Error('参考声线需要 24 kHz WAV 和对应的逐字稿。');
    }
    // The master sets the base delivery. The player applies the user's speed once.
    const reference = { referenceAudio: samples, referenceSampleRate: sampleRate, referenceText,
      ...(pair.speed ? { speed: pair.speed } : {}),
      numSteps: 4, extra: { min_char_in_sentence: 10 } };
    references.set(voice.id, reference);
    return reference;
  }
  function engineFor(model) {
    if (!engines.has(model)) engines.set(model, new api.OfflineTts(sherpaConfig(model)));
    return engines.get(model);
  }
  process.on('message', request => {
    try {
      if (request.warmup) {
        engineFor(request.warmup);
        process.send({ id: request.requestId, warmed: true });
        return;
      }
      let sampleCount = 0;
      let usesReference = false;
      let closing;
      const audio = [];
      for (const segment of request.segments) {
        const voice = byId.get(segment.voice);
        const prepared = prepareLocalVoiceText(segment.text, voice.model);
        if (!prepared) continue;
        const engine = engineFor(voice.model);
        const referenceConfig = voice.model === 'zipvoice' ? referenceOptions(voice) : undefined;
        usesReference ||= referenceConfig !== undefined;
        for (const text of speechChunks(prepared)) {
          if (/^[\s\p{P}]*$/u.test(text)) continue;
          const narrator = voice.id === 'local:zh-CN-male';
          closing = narrator ? mandarinClosingPhrase(text) : undefined;
          const languageOptions = voice.model === 'supertonic' ? { numSteps: 8, extra: { lang: voice.language } }
            : narrator ? { extra: { min_words_in_sentence: closing ? 23 : 16, max_words_in_sentence: 36 } } : {};
          const generationConfig = new api.GenerationConfig({ sid: voice.sid, speed: request.generationRate, silenceScale: .65,
            ...languageOptions, ...referenceConfig });
          const result = engine.generate({ text, generationConfig, enableExternalBuffer });
          if (!Number.isFinite(result.sampleRate) || !result.samples?.length) throw new Error('没有生成语音。');
          sampleCount += Math.round(result.samples.length * rate / result.sampleRate);
          if (sampleCount > maxFrames) throw new Error('本地语音结果超出时长限制。');
          audio.push({ samples: result.samples, sampleRate: result.sampleRate, text, gainDb: voice.gainDb });
        }
      }
      const narrator = request.segments.every(segment => segment.voice === 'local:zh-CN-male');
      const tail = /[,，、;；:：][”’"'）)】》」』]*\s*$/u.test(request.segments.at(-1).text)
        ? 'clause' : narrator && !closing ? 'narration' : 'sentence';
      const referenceTone = usesReference && request.segments.every(segment => byId.get(segment.voice)?.model === 'zipvoice');
      const playback = { reading: request.purpose === 'reading', generationRate: request.generationRate };
      const wave = referenceTone ? encodeReferenceSpeech(audio, playback) : encodeWave(audio, {
        ...playback, tail, peakCeiling: usesReference ? 0.89 : undefined,
      });
      const result = narrator ? bringNarratorForward(wave, {
        ...closing,
        generationRate: request.generationRate,
        intonation: request.purpose === 'reading',
      }) : wave;
      process.send({ id: request.requestId, wave: binaryWave ? result : result.toString('base64') });
    } catch {
      process.send({ id: request.requestId, error: true });
    }
  });
  process.on('disconnect', () => process.exit(0));
}

if (require.main === module && process.send) serve(process.argv[2], process.argv[3] === '--binary-wave');

module.exports = { encodeWave, encodeReferenceSpeech };
