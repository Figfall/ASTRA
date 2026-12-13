import test from 'node:test';
import assert from 'node:assert/strict';
import { detectImagePageSkew, drawStraightenedPage } from '../renderer/image-page-deskew.mjs';

function rules(degrees, drawRule) {
  const width = 300;
  const height = 420;
  const angle = degrees * Math.PI / 180;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const localX = x - width / 2;
      const localY = y - height / 2;
      const sourceX = cosine * localX + sine * localY + width / 2;
      const sourceY = -sine * localX + cosine * localY + height / 2;
      if (!drawRule(sourceX, sourceY)) continue;
      const index = 4 * (y * width + x);
      data.fill(38, index, index + 3);
    }
  }
  return { width, height, data };
}

const horizontalRules = (x, y) => x >= 38 && x < 262 && y >= 62 && y < 352 && (y - 62) % 29 < 3;
const verticalRules = (x, y) => y >= 45 && y < 375 && x >= 66 && x < 226 && (x - 66) % 43 < 3;

test('多条一致的水平或竖直线允许小角度校正', () => {
  for (const [angle, pattern] of [[3, horizontalRules], [-2.75, horizontalRules], [-4, verticalRules]]) {
    const estimate = detectImagePageSkew(rules(angle, pattern));
    assert.ok(Math.abs(estimate - angle) <= 0.4, '检测到 ' + estimate + '°，应接近 ' + angle + '°');
  }
});

test('正页、单根斜线和低对比度页保留原始方向', () => {
  assert.equal(detectImagePageSkew(rules(0, horizontalRules)), 0);
  assert.equal(detectImagePageSkew(rules(0, verticalRules)), 0);
  assert.equal(detectImagePageSkew(rules(5, (x, y) => x >= 38 && x < 262 && y >= 200 && y < 203)), 0);
  const blank = rules(0, () => false);
  blank.data.fill(235);
  assert.equal(detectImagePageSkew(blank), 0);
});

test('已有角度直接绘制，保持方向和尺寸且将源图四角全部收进画布', () => {
  const source = { width: 440, height: 630 };
  const operations = [];
  const context = Object.fromEntries(['clearRect', 'fillRect', 'save', 'restore', 'translate', 'rotate', 'scale', 'drawImage'].map(name => [
    name, (...argumentsList) => operations.push([name, ...argumentsList]),
  ]));
  const target = { getContext: () => context };
  assert.equal(drawStraightenedPage(source, target, -4), -4);
  assert.deepEqual([target.width, target.height], [source.width, source.height]);
  assert.deepEqual(operations.find(operation => operation[0] === 'drawImage'), ['drawImage', source, -220, -315]);
  const theta = operations.find(operation => operation[0] === 'rotate')[1];
  const factor = operations.find(operation => operation[0] === 'scale')[1];
  assert.ok(theta < 0 && factor < 1 && factor > 0.85);
  const rotatedWidth = factor * (Math.abs(Math.cos(theta)) * source.width + Math.abs(Math.sin(theta)) * source.height);
  const rotatedHeight = factor * (Math.abs(Math.sin(theta)) * source.width + Math.abs(Math.cos(theta)) * source.height);
  assert.ok(rotatedWidth <= source.width + 1e-6 && rotatedHeight <= source.height + 1e-6);
});

