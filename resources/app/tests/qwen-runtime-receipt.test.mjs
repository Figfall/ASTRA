import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { qwenInstallation } from '../desktop/local-voice-qwen.cjs';

const fixture = fileURLToPath(new URL('./qwen-runtime-receipt-fixture/', import.meta.url));
const voiceRoot = path.join(fixture, 'local-voice-runtime');
const qwenRoot = path.join(fixture, 'qwen-narrator');
const runtime = path.join(qwenRoot, 'runtime');
const executable = path.join(runtime, 'audiocpp_server.exe');
const weights = 'fixture.gguf';
const weightsBytes = 32;

function mockRuntime(t, serverBytes, { fft = false, incomplete = false, redirected = false } = {}) {
  const files = new Map(Object.entries({
    'audiocpp_server.exe': serverBytes,
    'ggml.dll': 66560,
    'ggml-base.dll': 686080,
    'ggml-cuda.dll': 258514944,
    'ggml-cpu-x64.dll': 806400,
    'cublas64_13.dll': 51870320,
    'cublasLt64_13.dll': 460301424,
    'cudart64_13.dll': 551024,
    ...(fft && { 'cufft64_12.dll': 256092784 }),
  }).map(([name, size]) => [path.join(runtime, name), size]));
  files.set(path.join(qwenRoot, weights), weightsBytes);
  if (incomplete) files.delete(path.join(runtime, 'ggml-cuda.dll'));
  const lstat = fs.lstatSync;
  const realpath = fs.realpathSync.native;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (files.has(file)) return { size: files.get(file), isFile: () => true };
    return lstat(file, ...args);
  });
  t.mock.method(fs.realpathSync, 'native', (file, ...args) => {
    if (redirected && file === executable) return path.join(runtime, 'different.exe');
    return files.has(file) ? file : realpath(file, ...args);
  });
  return () => qwenInstallation(voiceRoot, weights, weightsBytes)?.executable;
}

test('the compact Qwen runtime loads without cuFFT', t => {
  assert.equal(mockRuntime(t, 41150464)(), executable);
});

test('the stock Qwen runtime still loads with its cuFFT dependency', t => {
  assert.equal(mockRuntime(t, 42733056, { fft: true })(), executable);
});

test('the stock Qwen runtime still rejects a missing cuFFT dependency', t => {
  assert.equal(mockRuntime(t, 42733056)(), undefined);
});

test('the compact Qwen runtime requires intact shared DLLs', t => {
  assert.equal(mockRuntime(t, 41150464, { incomplete: true })(), undefined);
});

test('the compact Qwen runtime rejects a redirected executable', t => {
  assert.equal(mockRuntime(t, 41150464, { redirected: true })(), undefined);
});

test('the runtime rejects an unknown executable even if cuFFT is present', t => {
  assert.equal(mockRuntime(t, 41150463, { fft: true })(), undefined);
});