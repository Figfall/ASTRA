const maximumSkew = 8;
const sampleDimension = 480;
const degreesToRadians = Math.PI / 180;

function grayscale({ data, width, height }) {
  const gray = new Uint8Array(width * height);
  for (let pixel = 0; pixel < gray.length; pixel++) {
    const offset = pixel * 4;
    const light = (54 * data[offset] + 183 * data[offset + 1] + 19 * data[offset + 2]) >> 8;
    gray[pixel] = 255 - (255 - light) * data[offset + 3] / 255;
  }
  return gray;
}

function edgeSamples(image) {
  const { width, height } = image;
  const gray = grayscale(image);
  const horizontal = [];
  const vertical = [];
  const marginX = Math.max(2, Math.floor(width * .025));
  const marginY = Math.max(2, Math.floor(height * .025));
  for (let y = marginY; y < height - marginY; y++) {
    for (let x = marginX; x < width - marginX; x++) {
      const index = y * width + x;
      const across = Math.abs(gray[index + 1] - gray[index - 1]);
      const down = Math.abs(gray[index + width] - gray[index - width]);
      if (down >= 24 && down >= across * 1.3) {
        horizontal.push({ along: x, cross: y, weight: Math.min(64, down) });
      }
      if (across >= 24 && across >= down * 1.3) {
        vertical.push({ along: y, cross: x, weight: Math.min(64, across) });
      }
    }
  }
  return { horizontal, vertical };
}

function axisTilt(samples, alongSize, crossSize, sign) {
  if (samples.length < alongSize * .7) return null;
  let start = alongSize;
  let end = 0;
  for (const sample of samples) {
    start = Math.min(start, sample.along);
    end = Math.max(end, sample.along);
  }
  const span = end - start;
  if (span < Math.max(38, alongSize * .18)) return null;

  // Lines must coincide across separate strips. A cluster of nearby edges alone
  // cannot make a page look rotated.
  for (const sample of samples) sample.band = Math.min(2, Math.floor(3 * (sample.along - start) / span));
  const center = (start + end) / 2;
  const padding = Math.ceil(Math.tan(maximumSkew * degreesToRadians) * span / 2) + 3;
  const size = crossSize + padding * 2;
  const strips = Array.from({ length: 3 }, () => new Float32Array(size));
  const alignedLines = new Float32Array(size);

  function alignment(angle) {
    for (const strip of strips) strip.fill(0);
    const slope = sign * Math.tan(angle * degreesToRadians);
    for (const { along, cross, weight, band } of samples) {
      const projected = cross + padding - (along - center) * slope;
      const index = Math.floor(projected);
      const fraction = projected - index;
      strips[band][index] += weight * (1 - fraction);
      strips[band][index + 1] += weight * fraction;
    }

    const [first, middle, last] = strips;
    let score = 0;
    let peakIndex = 0;
    let peak = 0;
    for (let index = 0; index < size; index++) {
      const aligned = first[index] * middle[index] + middle[index] * last[index] + first[index] * last[index];
      alignedLines[index] = aligned;
      score += aligned;
      if (aligned > peak) {
        peak = aligned;
        peakIndex = index;
      }
    }

    const separation = Math.max(9, crossSize * .025);
    let independentPeak = 0;
    for (let index = 0; index < size; index++) {
      if (Math.abs(index - peakIndex) >= separation) independentPeak = Math.max(independentPeak, alignedLines[index]);
    }
    return { angle, score, support: peak > 0 ? independentPeak / peak : 0 };
  }

  const angles = [];
  let best = { angle: 0, score: 0 };
  for (let step = -4 * maximumSkew; step <= 4 * maximumSkew; step++) {
    const result = alignment(step / 4);
    angles.push(result);
    if (result.score > best.score) best = result;
  }

  if (Math.abs(best.angle) < .5 || Math.abs(best.angle) >= maximumSkew || best.support < .15) return null;
  const straight = angles[4 * maximumSkew].score;
  const rival = angles.reduce((score, result) => Math.abs(result.angle - best.angle) >= 1.25
    ? Math.max(score, result.score) : score, 0);
  if (best.score < straight * 1.16 || best.score < rival * 1.055) return null;
  return { angle: best.angle, confidence: best.score / Math.max(1, straight) };
}

export function detectImagePageSkew(image) {
  if (!image || image.width < 60 || image.height < 60 || image.data.length !== image.width * image.height * 4) return 0;
  const { width, height } = image;
  const { horizontal, vertical } = edgeSamples(image);
  const rows = axisTilt(horizontal, width, height, 1);
  const columns = axisTilt(vertical, height, width, -1);
  if (rows && columns && Math.abs(rows.angle - columns.angle) > 1.25) return 0;
  return (rows && columns ? (rows.confidence >= columns.confidence ? rows : columns) : rows || columns)?.angle || 0;
}

function canvasSkew(source) {
  const sample = source.ownerDocument.createElement('canvas');
  const ratio = Math.min(1, sampleDimension / Math.max(source.width, source.height));
  sample.width = Math.max(1, Math.round(source.width * ratio));
  sample.height = Math.max(1, Math.round(source.height * ratio));
  const context = sample.getContext('2d', { willReadFrequently: true });
  if (!context) return 0;
  try {
    context.drawImage(source, 0, 0, sample.width, sample.height);
    return detectImagePageSkew(context.getImageData(0, 0, sample.width, sample.height));
  } catch {
    return 0;
  }
}

// Returns the correction in degrees. Callers can reuse it when rerendering the
// same page at another zoom, and zero avoids any resampling of the original.
export function drawStraightenedPage(source, target, previousCorrection) {
  const { width, height } = source;
  if (source === target || !width || !height) return 0;
  const correction = Number.isFinite(previousCorrection) && Math.abs(previousCorrection) < maximumSkew
    ? previousCorrection : -canvasSkew(source);
  if (target.width !== width) target.width = width;
  if (target.height !== height) target.height = height;
  const context = target.getContext('2d');
  if (!context) return 0;
  context.clearRect(0, 0, width, height);
  if (!correction) {
    context.drawImage(source, 0, 0);
    return 0;
  }

  const angle = correction * degreesToRadians;
  const sine = Math.abs(Math.sin(angle));
  const cosine = Math.abs(Math.cos(angle));
  const fit = Math.min(width / (width * cosine + height * sine), height / (width * sine + height * cosine));
  context.save();
  context.translate(width / 2, height / 2);
  context.rotate(angle);
  context.scale(fit, fit);
  context.drawImage(source, -width / 2, -height / 2);
  context.restore();
  return correction;
}

