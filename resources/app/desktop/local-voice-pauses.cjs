const sampleRate = 24_000;
const headerSize = 44;
const blockFrames = sampleRate / 100;
const fadeFrames = sampleRate * .003;
const quietPeak = 64;
const quietMeanPower = 16 ** 2;
const readingTailSeconds = { clause: .12, narration: .27, sentence: .18 };

function pcmOffset(frame) {
  return headerSize + frame * 2;
}

function isQuiet(wave, start, end) {
  let power = 0;
  for (let offset = pcmOffset(start), limit = pcmOffset(end); offset < limit; offset += 2) {
    const sample = wave.readInt16LE(offset);
    // A short peak can be part of a quiet consonant even when the rest of the block is silent.
    if (Math.abs(sample) >= quietPeak) return false;
    power += sample * sample;
  }
  return power < quietMeanPower * (end - start);
}

function internalCuts(wave, first, last, minimumPause, retainedPause) {
  const cuts = [];
  let quietStart;
  for (let start = first; start < last; start += blockFrames) {
    if (isQuiet(wave, start, Math.min(start + blockFrames, last))) {
      quietStart ??= start;
      continue;
    }
    if (quietStart !== undefined && start - quietStart >= minimumPause) {
      const keepAtStart = Math.floor(retainedPause / 2);
      cuts.push({ start: quietStart + keepAtStart, end: start - (retainedPause - keepAtStart) });
    }
    quietStart = undefined;
  }
  return cuts;
}

function taperQuietEdge(wave, frame, step) {
  const frames = Math.min(fadeFrames, Math.floor((wave.length - headerSize) / 2));
  taperPcm(wave, pcmOffset(frame), step, frames);
}

function taperPcm(buffer, offset, step, frames) {
  for (let index = 0; index < frames; index++, offset += step * 2) {
    const sample = buffer.readInt16LE(offset);
    buffer.writeInt16LE(Math.round(sample * index / frames), offset);
  }
}

// Local reading clips arrive as 24 kHz mono PCM in a canonical 44-byte WAV container.
function conditionReadingWave(wave, {
  generationRate = 1, tail = 'sentence', trimInternal = true, minTailSeconds = 0,
} = {}) {
  const frameCount = (wave.length - headerSize) / 2;
  const rate = Number.isFinite(generationRate) && generationRate >= 1 ? generationRate : 1;
  const framesAtSourceRate = seconds => Math.round(seconds * sampleRate / rate);
  let first = 0;
  while (first < frameCount && isQuiet(wave, first, Math.min(first + blockFrames, frameCount))) first += blockFrames;
  if (first >= frameCount) return wave;
  let last = frameCount;
  while (last > first && isQuiet(wave, Math.max(first, last - blockFrames), last)) last = Math.max(first, last - blockFrames);

  // The player compensates for faster synthesis by slowing its element, including pauses.
  const start = Math.max(0, first - framesAtSourceRate(.04));
  const tailSeconds = readingTailSeconds[tail] ?? .18;
  // Count existing quiet frames toward the pause. Ignore requests outside the
  // range of speech pauses so a bad value cannot allocate an unbounded buffer.
  const minimum = Number.isFinite(minTailSeconds) && minTailSeconds > 0 && minTailSeconds <= .5
    ? framesAtSourceRate(minTailSeconds) : 0;
  const end = Math.min(frameCount, last + Math.max(minimum, framesAtSourceRate(tailSeconds)));
  const padding = Math.max(0, last + minimum - end);
  const cuts = trimInternal ? internalCuts(wave, first, last, framesAtSourceRate(.68), framesAtSourceRate(.46)) : [];
  const keptFrames = cuts.reduce((count, cut) => count - (cut.end - cut.start), end - start);
  const result = Buffer.allocUnsafe(pcmOffset(keptFrames + padding));
  if (padding) result.fill(0, pcmOffset(keptFrames));
  wave.copy(result, 0, 0, headerSize);
  result.writeUInt32LE(result.length - 8, 4);
  result.writeUInt32LE(result.length - headerSize, 40);
  let source = start;
  let written = 0;
  for (const cut of cuts) {
    wave.copy(result, pcmOffset(written), pcmOffset(source), pcmOffset(cut.start));
    written += cut.start - source;
    source = cut.end;
    // Taper the quiet samples on both sides so that a residual noise floor cannot click.
    // The right side is copied in the next pass or by the final copy below.
    taperQuietEdge(result, written - 1, -1);
  }
  wave.copy(result, pcmOffset(written), pcmOffset(source), pcmOffset(end));
  let removed = start;
  for (const cut of cuts) {
    taperQuietEdge(result, cut.start - removed, 1);
    removed += cut.end - cut.start;
  }
  // Always ease the outer edges, even when the model returned no leading or
  // trailing silence to trim. This prevents non-zero PCM edges from clicking.
  // Limit both tapers to the original audio, even for clips shorter than a fade.
  const retained = padding ? result.subarray(0, pcmOffset(keptFrames)) : result;
  taperQuietEdge(retained, 0, 1);
  taperQuietEdge(retained, keptFrames - 1, -1);
  return result;
}

// Streams the fixed-rate reading waveform while keeping every internal pause.
function createReadingPcmStream({ tail = 'sentence' } = {}) {
  const empty = Buffer.alloc(0);
  const tailFrames = Math.round((readingTailSeconds[tail] ?? .18) * sampleRate);
  const onset = new Int16Array(blockFrames);
  const window = new Int16Array(blockFrames);
  const lastSpeechEnd = new Float64Array(blockFrames);
  let frameCount = 0;
  let onsetLength = 0;
  let onsetPower = 0;
  let onsetPeak = 0;
  let windowPower = 0;
  let windowPeaks = 0;
  let firstSpeech;
  let start;
  let remainder;
  let finished = false;
  let head;
  let lastChunk;
  let queuedFrom = 0;

  function take(end, copy = true) {
    const length = (end - queuedFrom) * 2;
    const output = copy ? Buffer.allocUnsafe(length) : empty;
    for (let written = 0; written < length;) {
      const count = Math.min(length - written, head.bytes.length);
      if (copy) head.bytes.copy(output, written, 0, count);
      written += count;
      if (count === head.bytes.length) head = head.next;
      else head.bytes = head.bytes.subarray(count);
    }
    if (!head) lastChunk = undefined;
    queuedFrom = end;
    return output;
  }

  function trackSpeech(sample, end) {
    const phase = end % blockFrames;
    const removed = window[phase];
    window[phase] = sample;
    windowPower += sample * sample - removed * removed;
    windowPeaks += Number(Math.abs(sample) >= quietPeak) - Number(Math.abs(removed) >= quietPeak);
    const count = Math.min(blockFrames, end - firstSpeech);
    if (windowPeaks || windowPower >= quietMeanPower * count) lastSpeechEnd[phase] = end;
  }

  function checkOnset() {
    if (onsetPeak >= quietPeak || onsetPower >= quietMeanPower * onsetLength) {
      firstSpeech = frameCount - onsetLength;
      start = Math.max(0, firstSpeech - Math.round(.04 * sampleRate));
      lastSpeechEnd.fill(firstSpeech);
      for (let index = 0; index < onsetLength; index++) trackSpeech(onset[index], firstSpeech + index + 1);
      take(start, false);
    }
    onsetLength = 0;
    onsetPower = 0;
    onsetPeak = 0;
  }

  return {
    push(bytes) {
      if (finished) throw new Error('本地千问 PCM 流已经结束。');
      if (!bytes.length) return empty;
      const data = remainder === undefined ? Buffer.from(bytes) : Buffer.concat([Buffer.of(remainder), bytes]);
      const length = data.length - data.length % 2;
      remainder = length < data.length ? data[length] : undefined;
      if (!length) return empty;
      const chunk = { bytes: data.subarray(0, length), next: undefined };
      if (lastChunk) lastChunk.next = chunk;
      else head = chunk;
      lastChunk = chunk;

      for (let offset = 0; offset < length; offset += 2) {
        const sample = data.readInt16LE(offset);
        frameCount++;
        if (firstSpeech !== undefined) {
          trackSpeech(sample, frameCount);
          continue;
        }
        onset[onsetLength++] = sample;
        onsetPower += sample * sample;
        onsetPeak = Math.max(onsetPeak, Math.abs(sample));
        if (onsetLength === blockFrames) checkOnset();
      }
      if (firstSpeech === undefined) return empty;

      // WAV silence detection starts at the end. Until its phase is known, a
      // sample can be sent only if every possible end phase keeps it.
      const safeEnd = Math.min(frameCount, Math.min(...lastSpeechEnd) + tailFrames);
      const ready = safeEnd - fadeFrames;
      if (safeEnd - start < fadeFrames * 2 || ready <= queuedFrom) return empty;
      const first = queuedFrom === start;
      const output = take(ready);
      if (first) taperPcm(output, 0, 1, fadeFrames);
      return output;
    },

    finish() {
      if (finished) return empty;
      finished = true;
      if (remainder !== undefined) {
        head = lastChunk = undefined;
        throw new Error('本地千问返回了不完整的 PCM 采样。');
      }
      if (firstSpeech === undefined && onsetLength) checkOnset();
      if (firstSpeech === undefined) return take(frameCount);

      const end = Math.min(frameCount, lastSpeechEnd[frameCount % blockFrames] + tailFrames);
      const first = queuedFrom === start;
      const output = take(end);
      const frames = Math.min(fadeFrames, end - start);
      if (first) taperPcm(output, 0, 1, frames);
      taperPcm(output, output.length - 2, -1, frames);
      head = lastChunk = undefined;
      return output;
    },
  };
}

module.exports = { conditionReadingWave, createReadingPcmStream };
