function estimatePeriod(samples, center, sampleRate) {
  const step = Math.max(1, Math.round(sampleRate / 8000));
  const analysisRate = sampleRate / step;
  const count = Math.round(analysisRate * .033);
  const left = center - Math.floor(count / 2) * step;
  if (left < 0 || left + count * step > samples.length) return;
  const signal = new Float64Array(count);
  let mean = 0;
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < step; j++) signal[i] += samples[left + i * step + j] / step;
    mean += signal[i] / count;
  }
  for (let i = 0; i < count; i++) signal[i] -= mean;
  const minimum = Math.ceil(analysisRate / 320);
  const maximum = Math.floor(analysisRate / 78);
  const scores = new Float64Array(maximum + 1);
  let best = 0;
  for (let lag = minimum; lag <= maximum; lag++) {
    let dot = 0;
    let a2 = 0;
    let b2 = 0;
    for (let i = 0; i + lag < count; i++) {
      const a = signal[i];
      const b = signal[i + lag];
      dot += a * b;
      a2 += a * a;
      b2 += b * b;
    }
    scores[lag] = dot / Math.max(1, Math.sqrt(a2 * b2));
    best = Math.max(best, scores[lag]);
  }
  if (best < .78) return;
  for (let lag = minimum + 1; lag < maximum; lag++) {
    const centerScore = scores[lag];
    const before = scores[lag - 1];
    const after = scores[lag + 1];
    if (centerScore < Math.max(.78, best - .10) || centerScore < before || centerScore <= after) continue;
    const curvature = before - 2 * centerScore + after;
    const fraction = curvature ? .5 * (before - after) / curvature : 0;
    return (lag + fraction) * step;
  }
}

function stableEnding(samples, from, to, sampleRate) {
  const hop = Math.round(sampleRate * .006);
  const half = Math.round(sampleRate * .012);
  let best;
  let run = [];
  for (let at = from + half; at + half <= to; at += hop) {
    let power = 0;
    for (let i = at - hop; i < at + hop; i++) power += samples[i] ** 2;
    const period = power >= 2 * hop * 120 ** 2 ? estimatePeriod(samples, at, sampleRate) : undefined;
    const last = run.at(-1)?.period;
    if (!period || (last && Math.abs(Math.log2(period / last)) > .32)) run = [];
    if (period) run.push({ at, period });
    if (run.length >= 7 && at > from + (to - from) * .55) best = run;
  }
  return best;
}

function quietResetPoint(samples, after, limit, sampleRate) {
  const block = Math.round(sampleRate * .005);
  const required = Math.round(sampleRate * .040);
  let quiet = 0;
  for (let start = after; start + block <= limit; start += block) {
    let energy = 0;
    for (let i = start; i < start + block; i++) energy += samples[i] ** 2;
    quiet = energy <= block * 120 ** 2 ? quiet + block : 0;
    if (quiet >= required) return start + block;
  }
}

// Raise the voiced turn gradually and return to the original timing in the
// following quiet region. Both joins have unity slope, preserving the release.
function reshapeClosingPitch(samples, from, to, sampleRate) {
  const track = stableEnding(samples, from, to, sampleRate);
  if (!track) return false;
  const turn = track.at(-1).at;
  const start = Math.max(track[0].at, turn - Math.round(sampleRate * .13));
  const end = quietResetPoint(samples, turn, Math.min(to, turn + Math.round(sampleRate * .12)), sampleRate);
  if (!end) return false;

  const crest = .104;
  const riseFrames = turn - start;
  const returnFrames = end - turn;
  const advanceAtTurn = riseFrames * crest / 2.5;
  const original = samples.slice(start, end + 1);
  for (let index = 1; index < original.length - 1; index++) {
    let advance;
    if (index < riseFrames) {
      advance = advanceAtTurn * (index / riseFrames) ** 2.5;
    } else {
      const t = (index - riseFrames) / returnFrames;
      advance = (1 - t) ** 2 * (advanceAtTurn * (1 + 2 * t) + crest * returnFrames * t);
    }
    const source = index + advance;
    const frame = Math.floor(source);
    samples[start + index] = original[frame] + (source - frame) * (original[frame + 1] - original[frame]);
  }
  return true;
}

module.exports = { reshapeClosingPitch };
