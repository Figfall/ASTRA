const sampleRate = 24_000;
const headerSize = 44;
const blockSize = sampleRate / 50;
const floorAttenuation = 1 - 10 ** (-8 / 20);
const peakCeiling = Math.floor(32767 * 10 ** (-1 / 20));

function highPass(frequency) {
  const angle = 2 * Math.PI * frequency / sampleRate;
  const cosine = Math.cos(angle);
  const alpha = Math.sin(angle) / Math.SQRT2;
  return [(1 + cosine) / 2, -1 - cosine, (1 + cosine) / 2, 1 + alpha, -2 * cosine, 1 - alpha];
}

function peaking(frequency, q, gain) {
  const amplitude = 10 ** (gain / 40);
  const angle = 2 * Math.PI * frequency / sampleRate;
  const beta = -2 * Math.cos(angle);
  const alpha = Math.sin(angle) / (2 * q);
  return [1 + alpha * amplitude, beta, 1 - alpha * amplitude, 1 + alpha / amplitude, beta, 1 - alpha / amplitude];
}

function highShelf(frequency, gain) {
  const amplitude = 10 ** (gain / 40);
  const angle = 2 * Math.PI * frequency / sampleRate;
  const cosine = Math.cos(angle);
  const beta = Math.sqrt(2 * amplitude) * Math.sin(angle);
  const sum = amplitude + 1;
  const difference = amplitude - 1;
  return [
    amplitude * (sum + difference * cosine + beta),
    -2 * amplitude * (difference + sum * cosine),
    amplitude * (sum + difference * cosine - beta),
    sum - difference * cosine + beta,
    2 * (difference - sum * cosine),
    sum - difference * cosine - beta,
  ];
}

function createFilter([b0, b1, b2, a0, a1, a2]) {
  let input1 = 0;
  let input2 = 0;
  let output1 = 0;
  let output2 = 0;
  return samples => {
    // Keep the filter history local while processing each block.
    let x1 = input1;
    let x2 = input2;
    let y1 = output1;
    let y2 = output2;
    for (let frame = 0; frame < samples.length; frame++) {
      const input = samples[frame];
      const output = (b0 * input + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      samples[frame] = output;
      x2 = x1;
      x1 = input;
      y2 = y1;
      y1 = output;
    }
    input1 = x1;
    input2 = x2;
    output1 = y1;
    output2 = y2;
  };
}

function referenceFilters() {
  return [highPass(70), peaking(450, 0.85, -0.8), peaking(2100, 0.8, 2.3), highShelf(5400, -5.4)]
    .map(createFilter);
}

function applyFilters(samples, filters) {
  for (const filter of filters) filter(samples);
}

function quietSpans(samples) {
  const frames = [];
  const floorCandidates = [];
  for (let start = 0; start < samples.length; start += blockSize) {
    let squaredSum = 0;
    let peak = 0;
    const end = Math.min(start + blockSize, samples.length);
    for (let frame = start; frame < end; frame++) {
      const sample = samples[frame] / 32768;
      squaredSum += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    const rmsDb = 10 * Math.log10(squaredSum / (end - start));
    const peakDb = 20 * Math.log10(peak);
    frames.push({ rmsDb, peakDb });
    if (rmsDb > -100 && rmsDb < -52 && peakDb < -42) floorCandidates.push(rmsDb);
  }
  if (floorCandidates.length < 7) return [];
  floorCandidates.sort((left, right) => left - right);
  const floor = floorCandidates[Math.floor((floorCandidates.length - 1) / 4)];
  const quietLimit = Math.min(-52, floor + 12);
  const quiet = index => frames[index]?.rmsDb <= quietLimit && frames[index].peakDb <= -42;
  const spans = [];
  for (let start = 0; start < frames.length;) {
    if (!quiet(start)) {
      start++;
      continue;
    }
    let end = start + 1;
    while (quiet(end)) end++;
    // Retain 40 ms on either side of any sustained pause to protect soft consonants.
    if (end - start >= 5) spans.push([(start + 2) * blockSize, (end - 2) * blockSize]);
    start = end;
  }
  return spans;
}

function softenFloor(samples, spans) {
  for (const [start, end] of spans) {
    for (let frame = start; frame < end; frame++) {
      const blend = Math.min(1, (frame - start) / blockSize, (end - 1 - frame) / blockSize);
      samples[frame] *= 1 - floorAttenuation * blend;
    }
  }
}

function playableWave(wave) {
  return Buffer.isBuffer(wave) && wave.length > headerSize && !(wave.length % 2) &&
    wave.toString('ascii', 0, 4) === 'RIFF' && wave.readUInt32LE(4) === wave.length - 8 &&
    wave.toString('ascii', 8, 16) === 'WAVEfmt ' && wave.readUInt32LE(16) === 16 &&
    wave.readUInt16LE(20) === 1 && wave.readUInt16LE(22) === 1 && wave.readUInt32LE(24) === sampleRate &&
    wave.readUInt32LE(28) === sampleRate * 2 && wave.readUInt16LE(32) === 2 && wave.readUInt16LE(34) === 16 &&
    wave.toString('ascii', 36, 40) === 'data' && wave.readUInt32LE(40) === wave.length - headerSize;
}

// Samples use signed PCM units, but float storage preserves headroom before encoding.
function conditionReferenceSamples(samples) {
  const spans = quietSpans(samples);
  applyFilters(samples, referenceFilters());
  softenFloor(samples, spans);

  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  if (peak > peakCeiling) {
    const gain = peakCeiling / peak;
    for (let frame = 0; frame < samples.length; frame++) samples[frame] *= gain;
  }
  return Math.round(Math.min(peak, peakCeiling));
}

// Occasionally a short click follows a finished vowel just before a pause.
// At 5 ms per frame, require a 15 ms valley, a sharp rebound, then 30 ms of
// near-silence or the end of the clip. Never gate a continuous soft ending.
function softenPauseClicks(samples, power, reference, hop) {
  const floor = reference * 1e-6;
  const frames = power.length;
  for (let end = 12; end <= frames; end++) {
    if (power[end - 1] < floor || (end < frames && power[end] >= floor)) continue;
    const until = Math.min(end + 6, frames);
    let after = end;
    while (after < until && power[after] < floor) after++;
    if (after < until) continue;

    let peak = end - 1;
    for (let k = end - 2; k >= end - 9; k--) if (power[k] > power[peak]) peak = k;
    if (power[peak] < reference * .004) continue;
    const valley = Math.min(power[peak] * .045, reference * .012);
    let start = peak;
    while (start > 0 && power[start - 1] > valley) start--;
    if (start < 4 || peak - start >= 7 || end - start > 14) continue;
    if (power[start - 2] > valley || power[start - 3] > valley) continue;

    // Require a nearby preceding word so a short utterance stays intact.
    const earliest = Math.max(0, start - 50);
    let previous = start - 4;
    while (previous >= earliest && power[previous] < reference * .06) previous--;
    if (previous < earliest) continue;
    const from = (start - 2) * hop;
    const to = (end + 1) * hop;
    for (let i = from; i < to && i < samples.length; i++) {
      const blend = Math.min(1, (i - from) / (2 * hop), (to - i) / hop);
      samples[i] *= 1 - .96 * blend;
    }
  }
}

// ZipVoice supplies a complete clip, so the level detector can look ahead
// without adding audio latency. All gain and filtering precedes PCM quantization.
function conditionCloseSamples(samples, gainDb = 0) {
  const hop = sampleRate / 200; // 5 ms
  const frames = Math.ceil(samples.length / hop);
  if (!frames) return 0;
  applyFilters(samples, [
    highPass(80), peaking(230, .85, .95), peaking(670, 1.3, -1.05),
    peaking(2060, .81, 4.65), peaking(3670, 1.45, -1.35), highShelf(6320, 3.1),
  ].map(createFilter));

  const power = new Float64Array(frames);
  const high = new Float64Array(frames);
  const detect = createFilter(highPass(4400));
  const scratch = new Float64Array(hop);
  let maxPower = 0;
  for (let j = 0; j < frames; j++) {
    const start = j * hop;
    const count = Math.min(hop, samples.length - start);
    scratch.set(samples.subarray(start, start + count));
    detect(scratch);
    let total = 0, top = 0;
    for (let i = 0; i < count; i++) {
      total += samples[start + i] ** 2;
      top += scratch[i] ** 2;
    }
    power[j] = total / count;
    high[j] = top / count;
    maxPower = Math.max(maxPower, power[j]);
  }
  if (maxPower < 1) return 0;

  // Anchor the dynamics to speech, excluding pauses and the weakest tails.
  const levels = power.filter(value => value > maxPower * .003).sort();
  const reference = levels[Math.floor(levels.length * .84)];
  softenPauseClicks(samples, power, reference, hop);
  const gain = new Float64Array(frames);
  const deEss = new Float64Array(frames);
  // Ease into a new phrase after a sustained quiet gap. Ignore brief closures
  // inside words. The envelope follows speech activity, not the file boundary.
  let quiet = 18, onset = -100;
  const clamp = value => Math.max(0, Math.min(1, value));
  for (let j = 0; j < frames; j++) {
    let total = 0, top = 0, count = 0;
    for (let k = Math.max(0, j - 3); k <= Math.min(frames - 1, j + 3); k++) {
      total += power[k];
      top += high[k];
      count++;
    }
    const db = 10 * Math.log10(Math.max(total / count / reference, 1e-12));
    if (db < -24) quiet++;
    else {
      if (quiet >= 18) onset = j;
      quiet = 0;
    }
    const entry = clamp(1 - (j - onset) / 38);
    const speech = Math.max(-3.15, Math.min(2.4, -.29 * db));
    const tail = Math.min(13, Math.max(0, (-db - 14) * .65));
    const fraction = top / Math.max(total, 1);
    // Protect the air in soft consonants. Only the stronger, high-band
    // dominated peaks should switch to the darker shelf.
    deEss[j] = clamp((fraction - .145) * 1.95) * clamp((db + 23) / 13);
    const attack = 3.15 * entry * clamp((db + 15) / 12);
    gain[j] = 10 ** ((speech - tail - attack - 1.25 * deEss[j] - 2.25 + gainDb) / 20);
  }

  function smooth(values, index, radius) {
    let total = 0, weight = 0;
    for (let k = Math.max(0, index - radius); k <= Math.min(index + radius, frames - 1); k++) {
      const w = radius + 1 - Math.abs(k - index);
      total += values[k] * w;
      weight += w;
    }
    return total / weight;
  }

  // Only blend in the darker response where the high band dominates.
  const tame = createFilter(highShelf(4050, -9.0));
  const ceiling = Math.floor(32767 * 10 ** (-1.35 / 20));
  const limit = new Float64Array(frames);
  let level = gain[0], mix = deEss[0];
  for (let j = 0; j < frames; j++) {
    const next = smooth(gain, j, 4);
    const nextMix = smooth(deEss, j, 2);
    const start = j * hop;
    const count = Math.min(hop, samples.length - start);
    scratch.set(samples.subarray(start, start + count));
    tame(scratch);
    let peak = 0;
    for (let i = 0; i < count; i++) {
      const u = (i + 1) / count;
      const input = samples[start + i];
      const filtered = input + (scratch[i] - input) * (mix + (nextMix - mix) * u);
      samples[start + i] = filtered * (level + (next - level) * u);
      peak = Math.max(peak, Math.abs(samples[start + i]));
    }
    level = next;
    mix = nextMix;
    limit[j] = Math.min(1, ceiling / Math.max(peak, 1));
  }

  // At a boundary both adjacent blocks constrain the gain. A single loud
  // syllable therefore cannot turn down the entire paragraph.
  let before = 1, peak = 0;
  for (let j = 0; j <= frames; j++) {
    let after = 1;
    for (let k = Math.max(0, j - 23); k <= Math.min(frames - 1, j + 4); k++) {
      const distance = k >= j ? (k - j) / 5 : (j - k - 1) / 23;
      after = Math.min(after, limit[k] + distance * (1 - limit[k]));
    }
    if (j > 0) {
      const start = (j - 1) * hop;
      const end = Math.min(samples.length, j * hop);
      for (let i = start; i < end; i++) {
        samples[i] *= before + (after - before) * ((i - start) / hop);
        peak = Math.max(peak, Math.abs(samples[i]));
      }
    }
    before = after;
  }
  return Math.round(peak);
}

function readPcmSamples(bytes, offset = 0) {
  const samples = new Float64Array((bytes.length - offset) / 2);
  for (let frame = 0; frame < samples.length; frame++) {
    samples[frame] = bytes.readInt16LE(offset + frame * 2);
  }
  return samples;
}

function conditionReferenceWave(input) {
  if (!playableWave(input)) throw new Error('期望 24 kHz 单声道 PCM16 WAV。');
  const wave = Buffer.from(input);
  const samples = readPcmSamples(wave, headerSize);
  conditionReferenceSamples(samples);
  for (let frame = 0; frame < samples.length; frame++) {
    wave.writeInt16LE(Math.round(samples[frame]), headerSize + frame * 2);
  }
  return wave;
}

// Keep the same equalizer through transport boundaries. A short lookahead
// protects quiet syllables and lets the peak limiter smooth its gain.
function createReferencePcmStream({ tail = 'sentence' } = {}) {
  const blockBytes = blockSize * 2;
  const filters = referenceFilters();
  const floorLevels = new Uint32Array(49);
  const upcoming = [];
  const leading = [];
  const trailing = [];
  const output = [];
  let remainder = Buffer.alloc(0);
  let quietRun = 0;
  let floorCount = 0;
  let previousGate = false;
  let previousGain = 1;
  let started = false;
  let lastBlock;

  function classify(samples) {
    let peak = 0;
    let squaredSum = 0;
    for (const sample of samples) {
      peak = Math.max(peak, Math.abs(sample));
      squaredSum += sample * sample;
    }
    const rms = Math.sqrt(squaredSum / samples.length);
    const rmsDb = 20 * Math.log10(rms / 32768);
    const lowPeak = peak < 32768 * 10 ** (-42 / 20);
    if (rmsDb > -100 && rmsDb < -52 && lowPeak) {
      floorLevels[Math.floor(rmsDb) + 100]++;
      floorCount++;
    }
    let level = 0;
    let below = floorLevels[0];
    while (level < floorLevels.length - 1 && below <= (floorCount - 1) / 4) {
      below += floorLevels[++level];
    }
    quietRun = lowPeak && rmsDb <= Math.min(-52, level - 100 + 12) ? quietRun + 1 : 0;
    return { quietRun, speech: peak >= 128, quietEdge: peak < 64 && rms < 16 };
  }

  function queue(block) {
    if (lastBlock) output.push(lastBlock);
    lastBlock = block;
  }

  function taper(buffer, end) {
    const frames = Math.min(72, buffer.length / 2);
    for (let frame = 0; frame < frames; frame++) {
      const offset = end ? buffer.length - 2 - frame * 2 : frame * 2;
      buffer.writeInt16LE(Math.round(buffer.readInt16LE(offset) * frame / frames), offset);
    }
  }

  function publish(buffer, { speech, quietEdge }) {
    if (!started) {
      if (!speech) {
        leading.push(buffer);
        if (leading.length > 2) leading.shift();
        return;
      }
      started = true;
      taper(leading[0] || buffer, false);
      for (const block of leading) queue(block);
      leading.length = 0;
    }
    if (quietEdge) {
      trailing.push(buffer);
    } else {
      for (const block of trailing) queue(block);
      trailing.length = 0;
      queue(buffer);
    }
  }

  function emitBlock() {
    const block = upcoming.shift();
    const gateAt = (current, one, two) => floorCount >= 7 && current?.quietRun >= 3 &&
      one?.quietRun === current.quietRun + 1 && two?.quietRun === current.quietRun + 2;
    const gate = gateAt(block, upcoming[0], upcoming[1]);
    const nextGate = gateAt(upcoming[0], upcoming[1], upcoming[2]);
    const startGain = Math.min(block.peakGain, previousGain);
    const endGain = Math.min(block.peakGain, upcoming[0]?.peakGain ?? 1);
    const { samples } = block;
    const buffer = Buffer.allocUnsafe(samples.length * 2);
    if (!gate && startGain === endGain) {
      for (let frame = 0; frame < samples.length; frame++) {
        buffer.writeInt16LE(Math.round(samples[frame] * startGain), frame * 2);
      }
    } else {
      for (let frame = 0; frame < samples.length; frame++) {
        const blend = gate ? Math.min(previousGate ? 1 : frame / blockSize,
          nextGate ? 1 : (samples.length - 1 - frame) / blockSize) : 0;
        const gain = startGain + (endGain - startGain) * frame / samples.length;
        buffer.writeInt16LE(Math.round(samples[frame] * gain * (1 - floorAttenuation * blend)), frame * 2);
      }
    }
    previousGain = endGain;
    previousGate = gate;
    publish(buffer, block);
  }

  function addBlock(data) {
    const samples = readPcmSamples(data);
    const signal = classify(samples);
    applyFilters(samples, filters);
    let peak = peakCeiling;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    upcoming.push({ ...signal, samples, peakGain: peakCeiling / peak });
    if (upcoming.length > 3) emitBlock();
  }

  function drain() {
    const ready = Buffer.concat(output);
    output.length = 0;
    return ready;
  }

  return {
    push(bytes) {
      const data = remainder.length ? Buffer.concat([remainder, bytes]) : bytes;
      let offset = 0;
      for (; offset + blockBytes <= data.length; offset += blockBytes) addBlock(data.subarray(offset, offset + blockBytes));
      remainder = data.subarray(offset);
      return drain();
    },
    finish() {
      if (remainder.length % 2) throw new Error('本地千问返回了不完整的 PCM 采样。');
      if (remainder.length) addBlock(remainder);
      while (upcoming.length) emitBlock();
      const tailBlocks = tail === 'clause' ? 6 : 9;
      for (const block of trailing.slice(0, tailBlocks)) queue(block);
      if (lastBlock) {
        taper(lastBlock, true);
        output.push(lastBlock);
      }
      return drain();
    },
  };
}

module.exports = { playableWave, conditionReferenceWave, conditionReferenceSamples, conditionCloseSamples, createReferencePcmStream };
