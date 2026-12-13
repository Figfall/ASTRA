export const translucentPaper = 'translucent';
export const eInkPaper = 'e-ink';
export const defaultPaperTransparency = 30;
const tileSize = 160;
const inkColor = [228, 228, 225];
const warmColor = [245, 238, 224];
let grain;
let texture;

function paperGrain() {
  if (grain) return grain;
  const ranges = [1, 4, 10, 18, 24, 27, 28];
  grain = new Int8Array(tileSize * tileSize);
  let seed = 871;
  for (let pixel = 0; pixel < grain.length; pixel++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const shade = (seed >>> 16) % 28;
    grain[pixel] = ranges.findIndex(boundary => shade < boundary) - 3;
  }
  return grain;
}

export function eInkTexture(document) {
  if (texture) return texture;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = tileSize;
  const context = canvas.getContext('2d');
  const tile = context.createImageData(tileSize, tileSize);
  const offsets = paperGrain();
  for (let pixel = 0; pixel < offsets.length; pixel++) {
    const index = pixel * 4;
    for (let channel = 0; channel < 3; channel++) tile.data[index + channel] = inkColor[channel] + offsets[pixel];
    tile.data[index + 3] = 255;
  }
  context.putImageData(tile, 0, 0);
  texture = `url("${canvas.toDataURL()}")`;
  return texture;
}

export function paperTransparency(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value))) : defaultPaperTransparency;
}

function opaqueGrayscaleTones(color, opacity, textured) {
  const firstShade = textured ? -3 : 0;
  const lastShade = textured ? 3 : 0;
  const bytes = new Uint8ClampedArray((lastShade - firstShade + 1) * 256 * 4);
  for (let shade = firstShade; shade <= lastShade; shade++) {
    for (let gray = 0; gray < 256; gray++) {
      const paper = Math.max(0, (gray - 191) / 64);
      const offset = ((shade - firstShade) * 256 + gray) * 4;
      for (let channel = 0; channel < 3; channel++) {
        bytes[offset + channel] = gray * (1 - paper * (255 - color[channel] - shade) / 255);
      }
      bytes[offset + 3] = 255 * (1 - opacity * paper);
    }
  }
  // Pack the clamped RGBA bytes with the same native order used by the output block.
  return new Uint32Array(bytes.buffer);
}

// Only pale, nearly neutral PDF pixels behave like paper. Keep the original
// display pixels so changing themes never tints the same page twice.
export function applyPdfPaper(frame, theme, transparency) {
  const textured = theme === 'light' || theme === eInkPaper;
  const color = textured ? inkColor : theme === translucentPaper ? warmColor : null;
  const opacity = theme === translucentPaper ? transparency / 100 : 0;
  if (frame.paper?.theme === theme && frame.paper?.opacity === opacity) return;
  const { canvas } = frame;
  if (!frame.paper && !color) return;
  const context = canvas.getContext('2d');
  if (!color) {
    context.putImageData(frame.paper.original, 0, 0);
    delete frame.paper;
    return;
  }

  const original = frame.paper?.original ?? context.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = original;
  const offsets = textured ? paperGrain() : null;
  const rows = Math.min(height, Math.max(1, Math.floor(500_000 / width)));
  const block = context.createImageData(width, rows);
  const tones = opaqueGrayscaleTones(color, opacity, textured);
  const blockPixels = new Uint32Array(block.data.buffer, block.data.byteOffset, block.data.length / 4);
  for (let y = 0; y < height; y += rows) {
    for (let row = 0; row < Math.min(rows, height - y); row++) {
      const sourceStart = (y + row) * width * 4;
      const targetStart = row * width * 4;
      const grainStart = Math.floor((y + row) / 2) % tileSize * tileSize;
      for (let x = 0; x < width; x++) {
        const pixel = sourceStart + x * 4;
        const target = targetStart + x * 4;
        const red = data[pixel];
        const green = data[pixel + 1];
        const blue = data[pixel + 2];
        const alpha = data[pixel + 3];
        const delta = offsets ? offsets[grainStart + Math.floor(x / 2) % tileSize] : 0;
        if (red === green && red === blue && alpha === 255) {
          const shade = textured ? delta + 3 : 0;
          blockPixels[target / 4] = tones[shade * 256 + red];
          continue;
        }
        const low = Math.min(red, green, blue);
        const high = Math.max(red, green, blue);
        const highlight = Math.max(0, (low - 191) / 64);
        const neutral = Math.max(0, 1 - (high - low) * 14 / 255);
        const paper = highlight * neutral;
        block.data[target] = red * (1 - paper * (255 - color[0] - delta) / 255);
        block.data[target + 1] = green * (1 - paper * (255 - color[1] - delta) / 255);
        block.data[target + 2] = blue * (1 - paper * (255 - color[2] - delta) / 255);
        block.data[target + 3] = alpha * (1 - opacity * paper);
      }
    }
    context.putImageData(block, 0, y);
  }
  frame.paper = { original, theme, opacity };
}
