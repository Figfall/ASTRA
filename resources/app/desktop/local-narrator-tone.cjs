const { reshapeClosingPitch } = require('./local-narrator-intonation.cjs');

const headerSize = 44;

function upperQuartile(values) {
  const ordered = values.sort((left, right) => left - right);
  return ordered[Math.floor(ordered.length * .75)];
}

function periodicVoicing(samples, center, sampleRate) {
  const step = Math.max(1, Math.round(sampleRate / 8000));
  const analysisRate = sampleRate / step;
  const count = Math.round(analysisRate * .035);
  const first = Math.max(0, center - Math.floor(count / 2) * step);
  if (first + count * step >= samples.length) return false;
  const differences = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const offset = first + i * step;
    differences[i] = samples[offset + step] - samples[offset];
  }
  const low = Math.ceil(analysisRate / 360);
  const high = Math.floor(analysisRate / 75);
  for (let lag = low; lag <= high; lag++) {
    let correlation = 0;
    let left = 0;
    let right = 0;
    for (let i = 0; i + lag < count; i++) {
      const a = differences[i];
      const b = differences[i + lag];
      correlation += a * b;
      left += a * a;
      right += b * b;
    }
    if (correlation > .62 * Math.sqrt(left * right)) return true;
  }
  return false;
}

// Gently recover the voiced core of a short, weak closing assertion. Leave its release at unity.
function emphasizeClosure(samples, sampleRate, generationRate, characters, intonation) {
  const block = Math.round(sampleRate / 100);
  const phraseBlocks = Math.round(.19 * characters * 100 / generationRate);
  const offset = Math.max(0, Math.floor(samples.length / block) - (phraseBlocks * 3 + 20)) * block;
  const powers = [];
  for (let start = offset; start < samples.length; start += block) {
    const end = Math.min(start + block, samples.length);
    let power = samples[start] ** 2;
    let crossings = 0;
    for (let index = start + 1; index < end; index++) {
      power += samples[index] ** 2;
      if ((samples[index] < 0) !== (samples[index - 1] < 0)) crossings++;
    }
    powers.push(crossings <= (end - start) * .16 ? power / (end - start) : 0);
  }
  const floor = Math.max(96 ** 2, Math.max(...powers) * .02);
  const end = powers.findLastIndex(power => power >= floor) + 1;
  const start = end - phraseBlocks;
  if (start < phraseBlocks) return;
  const active = power => power >= floor;
  const accent = powers.slice(start, end).filter(active);
  const prior = powers.slice(start - phraseBlocks, start).filter(active);
  if (Math.min(accent.length, prior.length) < 5) return;
  const lift = Math.min(2.5, Math.max(0, 1.6 - 10 * Math.log10(upperQuartile(accent) / upperQuartile(prior))));
  if (lift) liftClosingVoice(samples, sampleRate, generationRate, powers, start, end, block, offset, floor, lift);
  if (intonation) reshapeClosingPitch(samples, offset + start * block, offset + end * block, sampleRate);
}

function liftClosingVoice(samples, sampleRate, generationRate, powers, start, end, block, offset, floor, lift) {
  const attack = Math.max(4, Math.round(8 / generationRate));
  const release = Math.max(5, Math.round(8 / generationRate));
  const voiced = powers.slice(start, end).map((power, index) => power >= floor &&
    periodicVoicing(samples, offset + (start + index) * block + Math.floor(block / 2), sampleRate));
  const gains = voiced.map((periodic, index) => {
    if (!periodic || (!voiced[index - 1] && !voiced[index + 1])) return 1;
    const progress = Math.max(0, Math.min(1, index / attack, (voiced.length - index - 1) / release));
    const energy = Math.max(0, Math.min(1, powers[start + index] / floor - 1));
    return 10 ** (lift * energy * progress / 20);
  });
  let previous = 1;
  for (let index = 0; index < gains.length; index++) {
    const gain = gains[index];
    const begin = offset + (start + index) * block;
    const frames = Math.min(block, samples.length - begin);
    const nextEdge = gains[index + 1] > 1 ? gain : 1;
    for (let frame = 0; frame < frames; frame++) {
      const position = (frame + 1) / frames;
      const weight = position <= .5 ? previous + (gain - previous) * position * 2
        : gain + (nextEdge - gain) * (position * 2 - 1);
      samples[begin + frame] *= weight;
    }
    previous = nextEdge;
  }
}

// A broad presence lift restores some articulation in the bundled Mandarin male voice.
function bringNarratorForward(wave, { emphasis = 0, generationRate = 1, intonation = false } = {}) {
  const sampleRate = wave.readUInt32LE(24);
  const omega = 2 * Math.PI * 2400 / sampleRate;
  const alpha = Math.sin(omega) / (2 * .65);
  const gain = 10 ** (1.5 / 40);
  const divisor = 1 + alpha / gain;
  const b0 = (1 + alpha * gain) / divisor;
  const b1 = -2 * Math.cos(omega) / divisor;
  const b2 = (1 - alpha * gain) / divisor;
  const a2 = (1 - alpha / gain) / divisor;

  const filtered = new Float32Array((wave.length - headerSize) / 2);
  let first = 0;
  let second = 0;
  for (let index = 0; index < filtered.length; index++) {
    const input = wave.readInt16LE(headerSize + 2 * index);
    const output = input * b0 + first;
    first = input * b1 - output * b1 + second;
    second = input * b2 - output * a2;
    filtered[index] = output;
  }
  if (emphasis) emphasizeClosure(filtered, sampleRate, generationRate, emphasis, intonation);
  let peak = 32767;
  for (const sample of filtered) peak = Math.max(peak, Math.abs(sample));
  const scale = 32767 / peak;
  for (let index = 0; index < filtered.length; index++) {
    wave.writeInt16LE(Math.round(filtered[index] * scale), headerSize + index * 2);
  }
  return wave;
}

module.exports = { bringNarratorForward };
