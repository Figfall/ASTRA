import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { endianness } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localVoiceCatalogue, migrateRetiredVoice, preferredMandarinNarrator, voiceCatalogue, voiceLanguages, voiceSelectionLabel } from '../renderer/voice-catalog.mjs';
import localVoice from '../desktop/local-voice.cjs';
import localWorker from '../desktop/local-voice-worker.cjs';
import qwenWorker from '../desktop/local-voice-qwen.cjs';
import referenceTone from '../desktop/reference-voice-tone.cjs';
import readingPauses from '../desktop/local-voice-pauses.cjs';
import voiceConfig from '../desktop/local-voice-config.cjs';

const root = fileURLToPath(new URL('../../local-voice-runtime', import.meta.url));
const withZipVoice = {
  skip: !fs.existsSync(path.join(root, 'sherpa-onnx-zipvoice-distill-int8-zh-en-emilia')) &&
    '未提供外置 ZipVoice 模型',
};
const withNarrators = {
  skip: withZipVoice.skip || (!fs.existsSync(path.join(root, 'narrators')) && '未提供本地旁白参考素材'),
};

const openMoss = 'local:zh-CN-narrator';
const qwen = 'local:zh-CN-qwen';
const huihui = 'sapi:98dfb6a4e11c05dc56c5d39fa0bfcfcf7c7acb2ca31f441d01f5b9e8aec5996f';
const huihuiName = 'Microsoft Huihui Desktop - Chinese (Simplified)';
const localEntries = [openMoss, qwen].map(id => ({ id, locale: 'zh-CN', gender: 'male', available: true }));

localEntries.push({ id: 'local:zh-CN-reference', locale: 'zh-CN', gender: 'female', available: true });

test('only the offline reference and other supported voices remain after narrator retirement', () => {
  const nativeEntries = [
    { voiceURI: huihui, lang: 'zh-CN', name: huihuiName },
    { voiceURI: 'browser-huihui', lang: 'zh-CN', name: huihuiName },
    { voiceURI: 'zh-another', lang: 'zh-CN', name: 'Other Mandarin voice' },
    { voiceURI: 'sapi:zira', lang: 'en-US', name: 'Microsoft Zira Desktop' },
  ];
  const catalogue = voiceCatalogue(nativeEntries, undefined, localVoiceCatalogue(localEntries, true));
  assert.deepEqual(catalogue.filter(voice => voice.lang === 'zh-CN').map(voice => voice.voiceURI), [referenceVoice, 'zh-another']);
  assert.ok(catalogue.some(voice => voice.voiceURI === 'sapi:zira'));
});

test('system voices retain distinct names and IDs from browser prototype getters', () => {
  class BrowserVoice {
    #voice;
    constructor(id, name) { this.#voice = { id, name }; }
    get voiceURI() { return this.#voice.id; }
    get name() { return this.#voice.name; }
    get lang() { return 'zh-CN'; }
  }
  const voices = voiceCatalogue([
    new BrowserVoice('browser-a', 'System voice A'),
    new BrowserVoice('browser-b', 'System voice B'),
    new BrowserVoice('browser-retired', huihuiName),
  ]).filter(voice => voice.engine === 'sapi');
  assert.deepEqual(voices.map(({ voiceURI, name }) => [voiceURI, name]), [
    ['browser-a', 'System voice A'],
    ['browser-b', 'System voice B'],
  ]);
});

test('old narrator settings migrate to the available reference without changing unrelated settings', () => {
  const voices = localVoiceCatalogue(localEntries, true);
  assert.equal(preferredMandarinNarrator(voices), referenceVoice);
  for (const [engine, voice] of [['local', qwen], ['local', qwen.toUpperCase()], ['local', dialectName], ['local', ''], ['local', openMoss], ['sapi', huihui], ['sapi', huihuiName]]) {
    assert.deepEqual(migrateRetiredVoice({ engine, voice, rate: 1.5 }, voices),
      { engine: 'local', voice: referenceVoice, rate: 1.5 });
    assert.deepEqual(migrateRetiredVoice({ engine, voice }, []), { engine: 'sapi', voice: '' });
  }
  const other = { engine: 'sapi', voice: 'sapi:zira' };
  assert.equal(migrateRetiredVoice(other, voices), other);
});

test('desktop input rejects both retired narrators, including mixed segments', () => {
  const request = { requestId: 'voice-test', text: '你好', voice: qwen };
  assert.throws(() => localVoice.normalizeRequest(request), /未找到/);
  request.voice = referenceVoice;
  assert.throws(() => localVoice.normalizeRequest({ ...request, segments: [{ text: request.text, voice: qwen }] }), /分段无效/);
  assert.throws(() => localVoice.normalizeRequest({ ...request, voice: openMoss }), /未找到/);
  assert.throws(() => localVoice.normalizeRequest({ ...request, segments: [{ text: request.text, voice: openMoss }] }), /分段无效/);
});

const referenceVoice = 'local:zh-CN-reference';
const referenceName = '沉浸普通话女声';
const dialectName = '沉浸天津口音男声';

test('narrator level matching leaves the default PCM intact and keeps peak protection', () => {
  const tone = Float64Array.from({length:24000}, (_,i)=> 1800 * Math.sin(i * Math.PI / 80));
  const render = (input, gain) => {
    const pcm = input.slice();
    referenceTone.conditionCloseSamples(pcm, gain);
    return pcm;
  };
  const base = render(tone);
  assert.deepEqual(base, render(tone, 0));
  const gain = voiceConfig.byId.get('local:zh-CN-yuanshan').gainDb;
  const loud = render(tone, gain);
  assert(Math.abs(20 * Math.log10(Math.max(...loud)/Math.max(...base)) - 4.15) < .02);
  const hot = render(tone.map(x=>x*30), gain);
  assert(Math.max(...hot.map(Math.abs)) <= 32767 * 10 ** (-1.35/20) + 1);
  assert.equal(voiceConfig.byId.get(referenceVoice).gainDb, undefined);
});

test('missing individual reference files never fall back to another speaker', withNarrators, async t => {
  const stat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...rest) => {
    if (String(file).endsWith('chenzhou.txt')) throw new Error('missing transcript');
    return stat(file, ...rest);
  });
  const service = localVoice.makeLocalVoice({ root });
  t.after(() => service.close());
  const rows = service.status().voices.filter(v => v.locale === 'zh-CN');
  assert.deepEqual(rows.map(v => v.available), [true, true, false, true]);
  assert.equal(await service.warmup(rows[2].id), false);
  await assert.rejects(service.synthesize({ voice: rows[2].id, requestId: 'missing', text: '好。' }), /未安装/);
  assert.equal(voiceConfig.zipvoiceReference(root, rows[2].id), undefined);
});

test('the Chinese catalogue only shows the installed offline reference and the three requested narrators', withNarrators, t => {
  const service = localVoice.makeLocalVoice({ root });
  t.after(() => service.close());
  const entries = service.status().voices;
  const voices = localVoiceCatalogue(entries, true);
  assert.deepEqual(voices.filter(voice => voice.lang === 'zh-CN').map(({ voiceURI, name, language }) => ({ voiceURI, name, language })), [
    { voiceURI: referenceVoice, name: referenceName, language: '普通话' },
    { voiceURI: 'local:zh-CN-zhixia', name: '知夏', language: '普通话' },
    { voiceURI: 'local:zh-CN-chenzhou', name: '沉舟', language: '普通话' },
    { voiceURI: 'local:zh-CN-yuanshan', name: '远山', language: '普通话' },
  ]);
  const local = entries.filter(v => v.locale === 'zh-CN');
  assert.deepEqual(local.map(v => v.gender), ['female', 'female', 'male', 'male']);
  assert(local.every(v => v.available));
  assert.equal(new Set(local.map(v => voiceConfig.zipvoiceReference(root,v.id).audio)).size, 4);
  assert.deepEqual(localVoiceCatalogue([{...local[2],gender:'female'}],true), []);
  assert.equal(voiceSelectionLabel(referenceVoice, voices), referenceName);
  assert.equal(voiceSelectionLabel(qwen, voices), '');
  assert.equal(entries.some(row => row.id === qwen), false);
  assert.equal(voiceConfig.byId.get(referenceVoice)?.name, referenceName);
  assert.equal(new Map(voiceLanguages).get('zh-CN'), '中文');
  assert.equal(preferredMandarinNarrator(voices), referenceVoice);
  const reference = entries.find(entry => entry.id === referenceVoice);
  assert.equal(localVoiceCatalogue([{ ...reference, available: false }], true)[0]?.available, false);
});

test('the packaged voice service cannot warm up, stream or synthesize the retired voice', async t => {
  const never = () => assert.fail('unexpected native service');
  const service = localVoice.makeLocalVoice({ root, forkQwen: never, forkClone: never, forkPairedQwen: never });
  t.after(() => service.close());
  assert.equal(await service.warmup(qwen), false);
  assert.equal(service.canStreamDylan(), false);
  assert.equal(service.canStreamReference(), false);
  const input = { requestId: 'retired', voice: qwen, text: '朗读。' };
  assert.throws(() => service.cachedReadingWave(input), /未找到/);
  await assert.rejects(service.synthesize(input), /未找到/);
  await assert.rejects(service.streamDylan(input, 1, never), /未找到/);
});

test('existing third-party and other local speakers are preserved', () => {
  const speakers = localVoiceCatalogue(localEntries, true);
  for (const choice of [{ engine:'azure', voice:'en-US-AriaNeural' }, { engine:'local', voice:'local:en-US-male' },
    { engine: 'local', voice: referenceVoice }, { engine: 'sapi', voice: '' }]) {
    assert.equal(migrateRetiredVoice(choice, speakers), choice);
  }
  const absent = speakers.map(item => ({...item, available:false}));
  assert.deepEqual(migrateRetiredVoice({engine:'local', voice:qwen, volume:0.4}, absent),
    {engine:'sapi', voice:'', volume:0.4});
});

test('the local reference voice accepts preview and reading requests', () => {
  const text = '这是一句本地朗读。';
  for (const purpose of ['preview', 'reading']) {
    const result = localVoice.normalizeRequest({ requestId: purpose, text, purpose, voice: referenceVoice });
    assert.deepEqual(result.segments, [{ text, voice: referenceVoice }]);
  }
});

const sampleWave = localWorker.encodeWave([
  { samples: Float32Array.of(0, .15, -.2, .12), sampleRate: 24000 },
]).toString('base64');

function referenceService(t, behavior = () => ({ wave: sampleWave }), cloneInstallation = {}) {
  const calls = [];
  let cloneStarts = 0;
  function worker(backend) {
    const child = new EventEmitter();
    child.send = (request, done) => {
      calls.push({ backend, request });
      done();
      const result = behavior(backend, request);
      if (result) queueMicrotask(() => {
        for (const message of Array.isArray(result) ? result : [result]) {
          child.emit('message', { id: request.requestId, ...message });
        }
      });
    };
    child.cancel = (id, done) => {
      done();
      queueMicrotask(() => child.emit('message', { id, error: true, errorCode: 'cancelled' }));
    };
    child.kill = () => {};
    return child;
  }
  const service = localVoice.makeLocalVoice({ root, qwenInstallation: null, cloneInstallation,
    forkClone: () => { cloneStarts++; return worker('qwen-clone'); },
    forkProcess: () => worker('zipvoice') });
  t.after(() => service.close());
  const synthesize = (requestId, purpose = 'reading') => service.synthesize({
    requestId, purpose, voice: referenceVoice, text: '本地朗读参考声线。', generationRate: 2,
  });
  return { service, calls, synthesize, starts: () => cloneStarts };
}

test('the packaged Electron executable can run local speech without a separate Node binary', withZipVoice, async t => {
  const electron = Object.getOwnPropertyDescriptor(process.versions, 'electron');
  Object.defineProperty(process.versions, 'electron', { configurable: true, value: '45.3.4' });
  t.after(() => {
    if (electron) Object.defineProperty(process.versions, 'electron', electron);
    else delete process.versions.electron;
  });
  const lstat = fs.lstatSync;
  const bundled = path.join(root, 'bin', 'node.exe');
  t.mock.method(fs, 'lstatSync', (file, ...args) => file === bundled ? undefined : lstat(file, ...args));
  let launch;
  const service = localVoice.makeLocalVoice({ root, qwenInstallation: null, cloneInstallation: null,
    forkProcess(file, args, options) {
      launch = { file, args, options };
      const worker = new EventEmitter();
      worker.send = (request, done) => {
        done();
        const payload = request.warmup ? { warmed: true } : { wave: Buffer.from(sampleWave, 'base64') };
        queueMicrotask(() => worker.emit('message', { id: request.requestId, ...payload }));
      };
      worker.kill = () => {};
      return worker;
    },
  });
  t.after(() => service.close());
  assert.equal(await service.warmup(referenceVoice), true);
  assert.equal(path.basename(launch.file), 'local-voice-worker.cjs');
  assert.deepEqual(launch.args, [root, '--binary-wave']);
  assert.equal(launch.options.serialization, 'advanced');
  assert.equal(launch.options.execPath, process.execPath);
  assert.equal(launch.options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(launch.options.windowsHide, true);
  const result = await service.synthesize({ requestId: 'voice-sample', voice: referenceVoice, text: '你好。' });
  assert.deepEqual(result.audio, Uint8Array.from(Buffer.from(sampleWave, 'base64')));
});

function pairedService(t, response = () => ({ wave: sampleWave })) {
  const launches = [];
  const stopped = [];
  const requestLog = [];
  const installation = { root, executable: 'bundled-qwen.exe' };
  function launch(kind, options) {
    launches.push({ kind, options });
    const child = new EventEmitter();
    const exit = Promise.withResolvers();
    child.stopped = exit.promise;
    child.kill = () => { stopped.push(kind); exit.resolve(); };
    child.send = (input, done) => {
      requestLog.push({ kind, voice: input.segments?.[0].voice, purpose: input.purpose, warmup: input.warmup });
      done();
      queueMicrotask(() => {
        for (const item of [response(kind, input)].flat()) {
          child.emit('message', { id: input.requestId, ...item });
        }
      });
    };
    return child;
  }
  const service = localVoice.makeLocalVoice({
    root, qwenInstallation: installation, cloneInstallation: { ...installation, reference: {} },
    forkQwen: (_, options) => launch('qwen', options),
    forkClone: (_, options) => launch('qwen-clone', options),
    forkPairedQwen: (_, options) => launch('paired', options),
  });
  t.after(() => service.close());
  const request = (requestId, voice, purpose = 'reading') => ({ requestId, voice, purpose, text: requestId + ' 测试。' });
  return { service, launches, stopped, requestLog, request };
}

test('shared startup timeout rejects a pending sentence with the connection reason and avoids a retry loop', async t => {
  const { service, launches, request } = pairedService(t, () => ({
    error: true, connectionTimedOut: true, errorCode: 'qwen-pair-unavailable',
  }));
  const warmup = service.warmup(qwen);
  const sentence = service.synthesize(request('active-on-timeout', qwen));
  await assert.rejects(sentence, /连接本机千问语音服务超时/u);
  assert.equal(await warmup, false);
  await assert.rejects(service.synthesize(request('same-sentence-retry', qwen)), /连接本机千问语音服务超时/u);
  assert.equal(service.canStreamReference(), false);
  assert.equal(launches.length, 1);
});

test('paired startup failure during warmup retries the active sentence exactly once', async t => {
  const { service, launches, request, requestLog } = pairedService(t, kind =>
    kind === 'paired' ? { error: true, errorCode: 'qwen-pair-unavailable' } : { wave: sampleWave });
  const warmup = service.warmup(qwen);
  const clip = await service.synthesize(request('during-warmup', qwen));
  assert.equal(await warmup, false);
  assert.equal(clip.timing.backend, 'qwen');
  assert.deepEqual(launches.map(entry => entry.kind), ['paired', 'qwen']);
  assert.equal(requestLog.filter(item => item.voice === qwen).length, 2);
});

test('a supported Qwen pair switches reading and preview without dropping the idle CUDA worker', async t => {
  const { service, launches, stopped, requestLog, request } = pairedService(t);
  const first = await service.synthesize(request('dylan-first', qwen));
  const alternate = await service.synthesize(request('yan-preview', referenceVoice, 'preview'));
  const repeat = await service.synthesize(request('dylan-next', qwen));
  assert.deepEqual(launches.map(item => item.kind), ['paired']);
  assert.ok(launches[0].options.companion.reference);
  assert.deepEqual(stopped, []);
  assert.deepEqual(requestLog.map(({ voice, purpose }) => [voice, purpose]),
    [[qwen, 'reading'], [referenceVoice, 'preview'], [qwen, 'reading']]);
  assert.deepEqual([first, alternate, repeat].map(item => item.timing.backend), ['qwen', 'qwen-clone', 'qwen']);
  assert.deepEqual(first.audio, alternate.audio);
});

test('a paired native startup failure falls back to the original requested voice once', async t => {
  const { service, launches, stopped, request } = pairedService(t, kind => kind === 'paired'
    ? { error: true, errorCode: 'qwen-pair-unavailable' } : { wave: sampleWave });
  const result = await service.streamReference(request('yan-fallback', referenceVoice), 4, () => {});
  assert.equal(result.timing.backend, 'qwen-clone');
  assert.equal(service.status().referenceStreaming, true);
  assert.deepEqual(launches.map(item => item.kind), ['paired', 'qwen-clone']);
  assert.deepEqual(stopped, ['paired']);
  assert.ok(launches[1].options.beforeStart instanceof Promise);
});

test('a paired failure never restarts text that already emitted audio', async t => {
  const { service, launches, request } = pairedService(t, kind => kind === 'paired'
    ? [{ pcm: Buffer.from([1, 2, 3, 4]) }, { error: true, errorCode: 'qwen-pair-unavailable' }]
    : { wave: sampleWave });
  const chunks = [];
  await assert.rejects(service.streamDylan(request('dylan-interrupted', qwen), 4, frame => chunks.push(frame.pcm)));
  assert.deepEqual(chunks, [Uint8Array.of(1, 2, 3, 4)]);
  assert.deepEqual(launches.map(item => item.kind), ['paired']);
});

test('the reference voice uses one GPU worker for preview and subsequent reading', async t => {
  const { service, calls, synthesize, starts } = referenceService(t);
  assert.equal(service.status().voices.filter(row => row.id === referenceVoice && row.available).length, 1);
  assert.equal(service.status().referenceStreaming, true);
  const preview = await synthesize('preview', 'preview');
  const reading = await synthesize('reading');
  assert.equal(starts(), 1);
  assert.equal(preview.timing.backend, 'qwen-clone');
  assert.equal(reading.timing.backend, 'qwen-clone');
  assert.equal(reading.generationRate, 1);
  assert.deepEqual(calls.map(({ request }) => request.purpose), ['preview', 'reading']);
});

test('successful Qwen reference requests skip the CPU voice inventory', async t => {
  const { synthesize } = referenceService(t);
  const readFile = fs.readFileSync;
  const sherpaManifest = path.join(root, 'node_modules', 'sherpa-onnx-node', 'package.json');
  let manifestReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === sherpaManifest) manifestReads++;
    return readFile(file, ...args);
  });

  assert.equal((await synthesize('preview-a', 'preview')).timing.backend, 'qwen-clone');
  assert.equal((await synthesize('reading-a')).timing.backend, 'qwen-clone');
  assert.equal(manifestReads, 0);
});

test('an active read rejects a second GPU request without disabling the voice', async t => {
  let first = true;
  const { service, synthesize, starts } = referenceService(t, () => {
    if (!first) return { wave: sampleWave };
    first = false;
    return undefined;
  });
  const pending = synthesize('reading');
  const cancelled = assert.rejects(pending, /已取消/);
  await assert.rejects(synthesize('reading'), /编号重复/);
  await assert.rejects(synthesize('preview', 'preview'), /正在合成/);
  assert.equal(await service.cancel('reading'), true);
  await cancelled;
  const next = await synthesize('next');
  assert.equal(next.timing.backend, 'qwen-clone');
  assert.equal(starts(), 2);
});

test('a failed CUDA startup falls back once and routes subsequent requests to CPU', async t => {
  const { calls, synthesize, starts } = referenceService(t, backend =>
    backend === 'qwen-clone' ? { error: true, errorCode: 'qwen-clone-unavailable' } : { wave: sampleWave });
  const fallbackOnly = localVoice.makeLocalVoice({ root, qwenInstallation: null, cloneInstallation: null });
  assert.equal(fallbackOnly.status().referenceStreaming, false);
  const installed = fallbackOnly.status().voices.some(row => row.id === referenceVoice && row.available);
  fallbackOnly.close();
  if (!installed) { t.skip('ZipVoice runtime and reference assets are optional'); return; }
  assert.equal((await synthesize('first')).timing.backend, 'zipvoice');
  assert.equal((await synthesize('second')).timing.backend, 'zipvoice');
  assert.deepEqual(calls.map(call => call.backend), ['qwen-clone', 'zipvoice', 'zipvoice']);
  assert.equal(starts(), 1);
});

test('offline narration selects its complete close reference and falls back to matching pairs', t => {
  const preferredClone = path.join(root, '..', 'qwen-narrator', 'local-reference-near.wav');
  if (!fs.existsSync(preferredClone)) {
    t.skip('The optional near-reference model assets are not bundled');
    return;
  }
  const clone = qwenWorker.qwenCloneInstallation(root);
  const zip = voiceConfig.zipvoiceReference(root);
  assert.equal(path.basename(clone.reference.audio), 'local-reference-near.wav');
  assert.equal(path.basename(zip.audio), 'local-reference-close.wav');
  assert.equal(path.basename(zip.text), 'local-reference-close.txt');
  assert.equal(zip.speed, .969);
  const recording = fs.readFileSync(path.resolve(root, zip.audio));
  assert.ok(referenceTone.playableWave(recording));
  assert.equal(createHash('sha256').update(recording).digest('hex'),
    '2f676d86a1cd723d7dbcda3544218ee6f40f1f6fdb53e8b03dd7b60f02a0a220');
  // Keep the recorded clicks after the last syllable out of the synthesis prompt.
  assert(recording.subarray(-2400 * 2).every(byte => byte === 0));
  assert.equal(fs.readFileSync(path.join(root, zip.text), 'utf8').trim(), clone.reference.text);

  const lstat = fs.lstatSync;
  const missing = new Set(['local-reference-close.txt']);
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (missing.has(path.basename(String(file)))) {
      throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
    }
    return lstat(file, ...args);
  });
  assert.equal(path.resolve(root, voiceConfig.zipvoiceReference(root).audio), clone.reference.audio);
  missing.clear();
  missing.add('local-reference-close.wav');
  assert.equal(path.resolve(root, voiceConfig.zipvoiceReference(root).audio), clone.reference.audio);
  missing.add('local-reference-near.txt');
  missing.add('reference-near.txt');
  const legacyClone = qwenWorker.qwenCloneInstallation(root);
  const legacyZip = voiceConfig.zipvoiceReference(root);
  assert.equal(legacyZip.speed, undefined);
  assert.equal(path.basename(legacyClone.reference.audio), 'local-reference.wav');
  assert.equal(path.resolve(root, legacyZip.audio), legacyClone.reference.audio);
  assert.equal(path.resolve(root, legacyZip.text), legacyClone.reference.audio.replace(/\.wav$/u, '.txt'));
  assert.notEqual(legacyClone.reference.text, clone.reference.text);
});

test('the indexed reference still validates its pinned native specification after narrator removal', t => {
  const installation = qwenWorker.qwenCloneInstallation(root);
  if (!installation?.specification) { t.skip('Indexed Qwen is optional'); return; }
  assert.equal(path.basename(installation.model), 'reference');
  assert.equal(qwenWorker.qwenInstallation(root), null);
  assert.equal(path.dirname(installation.specification), installation.model);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const bytes = read(file, ...args);
    if (file === installation.specification) bytes[0] ^= 1;
    return bytes;
  });
  assert.equal(qwenWorker.qwenCloneInstallation(root)?.specification, undefined);
});

test('the reference Qwen installation checks the shared metadata it loads', t => {
  const installation = qwenWorker.qwenCloneInstallation(root);
  if (!installation?.specification) { t.skip('Indexed Qwen is optional'); return; }
  const canonical = path.join(path.dirname(installation.model), 'customvoice', 'generation_config.json');
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (filename, ...args) => {
    const bytes = read(filename, ...args);
    if (filename === canonical) bytes[0] ^= 1;
    return bytes;
  });
  assert.equal(qwenWorker.qwenCloneInstallation(root), null);
});

function makeSignal(get, options) {
  const samples = Float32Array.from({ length: 24000 }, (_, frame) => get(frame));
  return localWorker.encodeWave([{ samples, sampleRate: 24000 }], options);
}

function powerDb(wave, start, end) {
  let power = 0;
  for (let i = start; i < end; i++) power += wave.readInt16LE(44 + i * 2) ** 2;
  return 10 * Math.log10(power / (end - start));
}

function peak(wave) {
  let value = 0;
  for (let i = 44; i < wave.length; i += 2) value = Math.max(value, Math.abs(wave.readInt16LE(i)));
  return value;
}

const sine = (frequency, gain = .2) => frame => gain * Math.sin(2 * Math.PI * frequency * frame / 24000);

test('the reference tone suppresses rumble and treble while keeping presence and headroom', () => {
  function bandGain(frequency) {
    const input = makeSignal(sine(frequency));
    const output = qwenWorker.conditionCloneWave(input);
    return powerDb(output, 4000, 23000) - powerDb(input, 4000, 23000);
  }
  assert(bandGain(35) < -10);
  assert(bandGain(450) < -.4);
  assert(bandGain(2100) > 1.7);
  assert(bandGain(9000) < -2.6);
  const input = makeSignal(sine(2100, .98));
  const conditioned = qwenWorker.conditionCloneWave(input);
  assert.equal(conditioned.length, input.length);
  assert(conditioned.subarray(0, 44).equals(input.subarray(0, 44)));
  assert(peak(conditioned) <= 29203 && peak(conditioned) >= 29200);
});

test('sustained floor is reduced without muting an isolated weak syllable', () => {
  const input = makeSignal(frame => .00018 * Math.sin(.4 * frame) +
    (frame >= 10560 && frame < 13440 ? .0017 * Math.sin(.7 * frame) : 0));
  const output = qwenWorker.conditionCloneWave(input);
  const relativeGain = (start, end) => powerDb(output, start, end) - powerDb(input, start, end);
  const weakGain = relativeGain(10800, 13200);
  assert(weakGain > -.9 && weakGain < 2.3);
  assert(relativeGain(3500, 7200) - relativeGain(500, 900) < -6.7);
});

test('ZipVoice conditions before quantization and contains short peaks without reducing the whole clip', () => {
  const source = sine(2100, 1.1);
  const wave = makeSignal(source, { referenceTone: true });
  assert(peak(wave) <= 28051 && peak(wave) >= 28048);
  const quiet = sine(230, .22);
  const normal = makeSignal(quiet, { referenceTone: true });
  const transient = makeSignal(i => i === 12002 ? 2.3 : quiet(i), { referenceTone: true });
  assert(peak(transient) <= 28051);
  assert(Math.abs(powerDb(normal, 18000, 22500) - powerDb(transient, 18000, 22500)) < .1);
  assert.equal(normal.length, wave.length);
  assert.deepEqual(makeSignal(quiet, { referenceTone: true }), normal);
});

test('close speech keeps body and articulation while taming high-band sibilants', () => {
  const gain = hz => {
    const signal = sine(hz);
    return powerDb(makeSignal(signal, { referenceTone: true }), 4000, 23000) -
      powerDb(makeSignal(signal), 4000, 23000);
  };
  assert(gain(35) < -12);
  assert(gain(240) > gain(670) + 1);
  assert(gain(2390) > gain(670) + 2.5);
  assert(gain(7800) < gain(2390) - 6);
});

test('close speech reduces the room floor and keeps weak endings intelligible', () => {
  const signal = i => (i < 7800 ? .34 : i < 16000 ? .09 : .0018) * Math.sin(2 * Math.PI * i * 265 / 24000);
  const original = makeSignal(signal);
  const processed = makeSignal(signal, { referenceTone: true });
  const gain = (start, end) => powerDb(processed, start, end) - powerDb(original, start, end);
  assert(gain(10500, 14600) > gain(2100, 6600) + 2);
  assert(gain(18500, 23000) < gain(2100, 6600) - 6);
});

test('ZipVoice handles partial 5 ms blocks, silence, and an impulse at either boundary', () => {
  assert.equal(referenceTone.conditionCloseSamples(new Float64Array()), 0);
  for (const n of [1, 119, 120, 121, 1403, 14807]) {
    for (const k of [0, Math.floor(n / 2), n - 1]) {
      const buffer = new Float64Array(n);
      buffer[k] = 1e5;
      const top = referenceTone.conditionCloseSamples(buffer);
      assert(buffer.every(v => Number.isFinite(v) && Math.abs(v) <= 28051));
      assert(top > 100 && top <= 28051);
    }
  }
  assert.throws(() => makeSignal(() => 0, { referenceTone: true }), /静音/u);
});

test('streamed reference reading delivers ordered PCM before the validated clip and reuses that clip', async t => {
  const pcm = Buffer.from(sampleWave, 'base64').subarray(44);
  const { service, calls, synthesize } = referenceService(t, (backend, request) => {
    assert.equal(backend, 'qwen-clone');
    if (request.stream) {
      return [
        { pcm: pcm.subarray(0, 4) },
        { pcm: pcm.subarray(4).toString('base64') },
        { wave: Buffer.from(sampleWave, 'base64'), timing: { streamed: true, firstPcmMs: 81, synthesisMs: 700 } },
      ];
    }
    return { wave: sampleWave };
  });
  const request = { requestId: 'stream', purpose: 'reading', voice: referenceVoice, text: '本地朗读参考声线。' };
  const chunks = [];
  const result = await service.streamReference(request, 'first', chunk => chunks.push(chunk));
  assert.equal(result.timing.backend, 'qwen-clone');
  assert.equal(result.timing.streamed, true);
  assert.equal(result.timing.firstPcmMs, 81);
  assert.deepEqual(chunks.map(({ requestId, sampleRate }) => [requestId, sampleRate]),
    [['stream', 24000], ['stream', 24000]]);
  assert.deepEqual(Buffer.concat(chunks.map(({ pcm: bytes }) => Buffer.from(bytes))), pcm);
  assert.deepEqual(Buffer.from(result.audio), Buffer.from(sampleWave, 'base64'));
  const cached = await service.streamReference({ ...request, requestId: 'stream-repeat' }, 'second',
    () => assert.fail('Cached WAV resolves without a live PCM stream'));
  assert.equal(cached.timing.cacheHit, true);
  assert.equal(cached.timing.streamed, false);
  await synthesize('first-wav');
  assert.equal((await synthesize('repeat')).timing.cacheHit, true);
  await synthesize('preview', 'preview');
  assert.equal(calls.length, 3);
});

test('a reference stream accepts only the installed clone and does not replay after emitting PCM', async t => {
  const { service, calls } = referenceService(t, () => [
    { pcm: Buffer.from([0, 0, 1, 0]).toString('base64') },
    { error: true, errorCode: 'qwen-clone-unavailable' },
  ]);
  const input = { requestId: 'stream', text: '本地朗读参考声线。', voice: referenceVoice };
  await assert.rejects(service.streamReference({ ...input, purpose: 'preview' }, 'owner', () => {}),
    /朗读/);
  let chunks = 0;
  await assert.rejects(service.streamReference(input, 'owner', () => { chunks++; }), /未生成有效音频/);
  assert.equal(chunks, 1);
  assert.deepEqual(calls.map(call => call.backend), ['qwen-clone']);
});

function testQwenWorker(t, speak, { beforeReady, manual = false, companion, getDedicatedMemory } = {}) {
  const installation = qwenWorker.qwenCloneInstallation(root);
  if (!installation) {
    t.skip('The optional Qwen reference runtime is not bundled');
    return;
  }
  const calls = [];
  const sessionPrefix = path.join(installation.root, 'astra-qwen-');
  const createDirectory = fs.mkdtempSync;
  let configPath;
  let config;
  let model;
  t.mock.method(fs, 'mkdtempSync', prefix => {
    assert.equal(prefix, sessionPrefix);
    // Use a real, unique directory so the worker can verify its identity on cleanup.
    const directory = createDirectory(prefix);
    configPath = path.join(directory, 'server.json');
    return directory;
  });
  t.mock.method(fs, 'writeFileSync', (file, content, options) => {
    assert.equal(file, configPath);
    assert.equal(options.flag, 'wx');
    config = JSON.parse(content);
  });
  const worker = qwenWorker.startQwenWorker(installation, {
    companion, getDedicatedMemory,
    spawnProcess(_executable, args) {
      assert.equal(args[1], configPath);
      model = config.models[0];
      assert.equal(model.mode, 'streaming');
      assert.equal(model.path, installation.model.replaceAll('\\', '/'));
      assert.equal(model.model_spec_override, installation.specification?.replaceAll('\\', '/'));
      const child = new EventEmitter();
      child.kill = () => queueMicrotask(() => child.emit('close', 0));
      return child;
    },
    async request(url, options) {
      assert.equal(new URL(url).hostname, '127.0.0.1');
      if (url.endsWith('/v1/models')) {
        await beforeReady?.();
        const data = config.models.map(entry => ({ id: entry.id, loaded: !entry.lazy, configured: true, family: entry.family }));
        return { ok: true, body: [Buffer.from(JSON.stringify({ data }))] };
      }
      const body = JSON.parse(options.body);
      if (body.voice_ref) {
        assert.equal(body.model, model.id);
        assert.equal(body.voice_ref, installation.reference.audio.split(path.sep).join('/'));
        assert.equal(body.reference_text, installation.reference.text);
      } else {
        assert.ok(companion);
        assert.equal(body.model, config.models[1].id);
        assert.equal(body.voice, 'Dylan');
      }
      calls.push(body.response_format);
      return await speak(body, options.signal);
    },
  });
  t.after(async () => { worker.kill(); await worker.stopped; });
  const chunks = [];
  const reply = new Promise(resolve => worker.on('message', message => {
    if (message.pcm) chunks.push(message.pcm);
    else resolve(message);
  }));
  if (!manual) worker.send({ requestId: 'stream-probe', purpose: 'reading', stream: true,
    segments: [{ voice: referenceVoice, text: '测试朗读。' }] });
  return { reply, calls, chunks, worker, config: () => config };
}

test('the native clone retries as WAV with the same model and reference before publishing any PCM', async t => {
  const result = testQwenWorker(t, ({ response_format }) => response_format === 'pcm'
    ? { ok: false, status: 400, body: [Buffer.from('unsupported')] }
    : { ok: true, body: [makeSignal(sine(450))] });
  if (!result) return;
  const reply = await result.reply;
  assert.ok(Buffer.isBuffer(reply.wave));
  assert.deepEqual(result.calls, ['pcm', 'wav']);
  assert.deepEqual(result.chunks, []);
});

test('low or uncertain VRAM keeps one resident model and does not report a lazy voice as loaded', async t => {
  // This test uses a stub process and inspects only its lazy-load configuration.
  const companion = { model: path.join(root, 'fixture-secondary-model') };
  const probe = testQwenWorker(t, () => ({ ok: true, body: [makeSignal(sine(450))] }), {
    manual: true, companion, getDedicatedMemory: async () => '8192, 5120',
  });
  if (!probe) return;
  probe.worker.send({ requestId: 'lazy-dylan', warmup: 'qwen' });
  assert.deepEqual(await probe.reply, { id: 'lazy-dylan', warmed: false });
  const config = probe.config();
  assert.equal(config.max_loaded_models, 1);
  assert.deepEqual(config.models.map(entry => entry.lazy), [false, true]);
  assert.equal(config.min_free_memory_mb, undefined);
  const next = new Promise(resolve => probe.worker.on('message', message => {
    if (message.id === 'actual-dylan' && !message.pcm) resolve(message);
  }));
  probe.worker.send({ requestId: 'actual-dylan', purpose: 'reading',
    segments: [{ voice: qwen, text: '这句交给真正选择的声线。' }] });
  assert.ok(Buffer.isBuffer((await next).wave));
  assert.deepEqual(probe.calls, ['wav']);
});

test('seeking before the native Qwen model is ready keeps its startup and never submits obsolete text', { timeout: 10000 }, async t => {
  const polled = Promise.withResolvers();
  const ready = Promise.withResolvers();
  t.after(() => ready.resolve());
  const inputs = [];
  const probe = testQwenWorker(t, body => {
    inputs.push(body.input);
    return { ok: true, body: [makeSignal(sine(450))] };
  }, { manual: true, beforeReady: () => { polled.resolve(); return ready.promise; } });
  if (!probe) return;
  const { worker, reply } = probe;
  const run = (requestId, text) => worker.send({ requestId, purpose: 'reading',
    segments: [{ voice: referenceVoice, text }] });
  run('obsolete', '这一句已经取消。');
  await polled.promise;
  worker.cancel('obsolete');
  const stopped = await reply;
  assert.equal(stopped.id, 'obsolete');
  assert.equal(stopped.reusable, true);
  const latest = new Promise(resolve => worker.on('message', message => {
    if (message.id === 'latest' && !message.pcm) resolve(message);
  }));
  run('latest', '这一句才是最新正文。');
  ready.resolve();
  assert.ok(Buffer.isBuffer((await latest).wave));
  assert.deepEqual(inputs, ['这一句才是最新正文。']);
});

test('cancelling an active native PCM request closes its HTTP response and never sends stale audio', { timeout: 10000 }, async t => {
  const rest = Promise.withResolvers();
  t.after(() => rest.resolve());
  const source = makeSignal(sine(450)).subarray(44);
  let nativeSignal;
  const probe = testQwenWorker(t, (body, signal) => ({
    ok: true, headers: new Headers({ 'Content-Type': 'application/octet-stream' }),
    body: body.input === '测试朗读。' ? (async function* () {
      nativeSignal = signal;
      yield source.subarray(0, 9600);
      await rest.promise;
      yield source.subarray(9600);
    })() : [source],
  }));
  if (!probe) return;
  const { worker, reply, chunks } = probe;
  const first = new Promise(resolve => worker.on('message', message => { if (message.pcm) resolve(); }));
  await first;
  assert.equal(chunks.length, 1);
  worker.cancel('stream-probe');
  assert.equal(nativeSignal.aborted, true);
  rest.resolve();
  const cancelled = await reply;
  assert.equal(cancelled.id, 'stream-probe');
  assert.equal(cancelled.reusable, true);
  assert.equal(cancelled.modelReady, true);
  assert.equal(chunks.length, 1);
});

test('a native clone transport failure after PCM does not retry from the beginning', async t => {
  const result = testQwenWorker(t, ({ response_format }) => {
    assert.equal(response_format, 'pcm');
    return { ok: true, headers: new Headers({ 'Content-Type': 'application/octet-stream' }),
      body: (async function* () {
        yield makeSignal(sine(450)).subarray(44, 44 + 9600);
        throw new Error('Interrupted synthesis');
      })() };
  });
  if (!result) return;
  assert.equal((await result.reply).error, true);
  assert.deepEqual(result.calls, ['pcm']);
  assert.ok(result.chunks.length);
  assert.ok(result.chunks.every(Buffer.isBuffer));
});

test('streamed Dylan conditioning matches each WAV tail and retains quiet speech and internal pauses', () => {
  const wave = Buffer.alloc(44 + 52_319 * 2);
  for (let frame = 1_700; frame < 4_511; frame++) {
    wave.writeInt16LE(frame % 2 ? 20 : -20, 44 + frame * 2);
  }
  for (let frame = 27_373; frame < 29_472; frame++) {
    wave.writeInt16LE(frame % 2 ? 60 : -60, 44 + frame * 2);
  }
  wave.writeInt16LE(64, 44 + 29_675 * 2);
  for (const phase of [0, 1, 37, 189, 239]) {
    const input = wave.subarray(0, wave.length - phase * 2);
    const pcm = input.subarray(44);
    for (const tail of ['clause', 'sentence', 'narration']) {
      const stream = readingPauses.createReadingPcmStream({ tail });
      const parts = [];
      const sizes = [1, 479, 389, 2, 2_461, 872];
      for (let offset = 0, index = 0; offset < pcm.length; index++) {
        const size = sizes[index % sizes.length];
        parts.push(stream.push(pcm.subarray(offset, offset + size)));
        offset += size;
      }
      assert.ok(parts.some(part => part.length > 0), 'speech must arrive before the stream ends');
      assert.ok(parts.every(part => part.length % 2 === 0));
      parts.push(stream.finish());
      const expected = readingPauses.conditionReadingWave(input, { tail, trimInternal: false }).subarray(44);
      assert.ok(expected.length > 2 * 28_000, 'the long internal pause is retained');
      assert.deepEqual(Buffer.concat(parts), expected);
    }
  }
});

test('streamed Dylan keeps the WAV backward silence alignment when weak speech crosses a block', () => {
  const wave = Buffer.alloc(44 + 12_150 * 2);
  wave.writeInt16LE(64, 44 + 120 * 2);
  for (let frame = 4_870; frame < 5_030; frame++) wave.writeInt16LE(20, 44 + frame * 2);

  for (const [inputFrames, outputFrames] of [[12_000, 9_360], [12_150, 4_470]]) {
    const input = wave.subarray(0, 44 + inputFrames * 2);
    const stream = readingPauses.createReadingPcmStream();
    const parts = [];
    for (let offset = 44; offset < input.length; offset += 479) {
      parts.push(stream.push(input.subarray(offset, offset + 479)));
    }
    parts.push(stream.finish());
    const output = Buffer.concat(parts);
    assert.equal(output.length, outputFrames * 2);
    assert.deepEqual(output, readingPauses.conditionReadingWave(input, { trimInternal: false }).subarray(44));
  }
});

test('streamed Dylan conditioning handles quiet, short, and truncated input', () => {
  for (const frames of [0, 1, 57, 100, 239, 240, 17_703]) {
    for (const level of [15, 63, 64]) {
      const wave = Buffer.alloc(44 + frames * 2);
      for (let frame = 0; frame < frames; frame++) {
        wave.writeInt16LE(frame % 2 ? level : -level, 44 + frame * 2);
      }
      const stream = readingPauses.createReadingPcmStream();
      const parts = [];
      for (let offset = 44; offset < wave.length; offset += 245) {
        parts.push(stream.push(wave.subarray(offset, offset + 245)));
      }
      if (level === 15) assert.ok(parts.every(part => !part.length));
      parts.push(stream.finish());
      assert.deepEqual(Buffer.concat(parts), readingPauses.conditionReadingWave(wave, { trimInternal: false }).subarray(44));
    }
  }

  const truncated = readingPauses.createReadingPcmStream();
  const first = truncated.push(Buffer.alloc(961, 34));
  assert.ok(first.length > 0 && first.length % 2 === 0);
  assert.throws(() => truncated.finish(), /不完整的 PCM/);
});

test('streamed near-talk conditioning preserves the tuned EQ across arbitrary network boundaries', () => {
  const tones = [35, 450, 2100, 9000];
  for (const frequency of tones) {
    const wave = makeSignal(sine(frequency));
    const tuned = qwenWorker.conditionCloneWave(wave);
    const stream = referenceTone.createReferencePcmStream();
    const pcm = wave.subarray(44);
    const chunks = [];
    for (let at = 0; at < pcm.length; at += 701) chunks.push(stream.push(pcm.subarray(at, at + 701)));
    chunks.push(stream.finish());
    assert.deepEqual(Buffer.concat(chunks).subarray(3000, -3000), tuned.subarray(3044, -3000));
  }
});

test('streamed near-talk preserves weak syllables between quiet spans and avoids clipping', () => {
  const wave = makeSignal(frame => frame < 4000 || frame >= 19500 ? 0
    : (frame < 8000 ? .98 * Math.sin(.55 * frame)
      : (frame < 11040 || frame >= 13200 ? .00018 : .0017) * Math.sin(.7 * frame)
        + (frame < 17000 ? 0 : .35 * Math.sin(.35 * frame))));
  const pcm = wave.subarray(44);
  const stream = referenceTone.createReferencePcmStream({ tail: 'clause' });
  const parts = [];
  for (let at = 0; at < pcm.length; at += 1920) parts.push(stream.push(pcm.subarray(at, at + 1920)));
  parts.push(stream.finish());
  const result = Buffer.concat(parts);
  assert.ok(result.length < pcm.length);
  assert.ok(result.length > 24000);
  assert.equal(result.readInt16LE(0), 0);
  assert.equal(result.readInt16LE(result.length - 2), 0);
  let peakSample = 0;
  for (let offset = 0; offset < result.length; offset += 2) peakSample = Math.max(peakSample, Math.abs(result.readInt16LE(offset)));
  assert.ok(peakSample >= 29200 && peakSample <= 29203);
});

test('reference WAV and split PCM framing preserve their exact conditioned audio without callback-based sample decoding', t => {
  const samples = new Float32Array(24_000);
  for (let frame = 1440; frame < 22_800; frame++) samples[frame] = ((frame % 41) - 20) / 128;
  const wave = localWorker.encodeWave([{ samples, sampleRate: 24_000 }]);
  const from = Float64Array.from;
  let callbackDecodes = 0;
  t.mock.method(Float64Array, 'from', function (source, mapper, ...args) {
    if (typeof mapper === 'function' && !ArrayBuffer.isView(source)) callbackDecodes++;
    return from.call(this, source, mapper, ...args);
  });
  const bytes = referenceTone.conditionReferenceWave(wave);
  const stream = referenceTone.createReferencePcmStream({ tail: 'clause' });
  const chunks = [];
  for (let offset = 44; offset < wave.length; offset += 701) chunks.push(stream.push(wave.subarray(offset, offset + 701)));
  chunks.push(stream.finish());
  const sha256 = data => createHash('sha256').update(data).digest('hex');
  assert.equal(sha256(bytes), '62cf1327064bec7d6c00fac41b45630b65201e9515fe091c364dabaf8b0b128d');
  const expectedPcm = Buffer.concat(chunks);
  assert.equal(sha256(expectedPcm), '5170c8f5cfc51d6f2a659101be72e172f83e508425ffba2da815091776bfb52a');

  for (const sizes of [[960], [1, 959, 2, 1919, 321], [wave.length]]) {
    const segmented = referenceTone.createReferencePcmStream({ tail: 'clause' });
    const parts = [];
    for (let offset = 44, index = 0; offset < wave.length; index++) {
      const size = sizes[index % sizes.length];
      parts.push(segmented.push(wave.subarray(offset, offset + size)));
      offset += size;
    }
    parts.push(segmented.finish());
    assert.deepEqual(Buffer.concat(parts), expectedPcm);
  }
  assert.equal(callbackDecodes, 0);
});

test('Sherpa encodes native-rate samples directly and still interpolates other sample rates', t => {
  const writeSample = Buffer.prototype.writeInt16LE;
  let bufferSampleWrites = 0;
  t.mock.method(Buffer.prototype, 'writeInt16LE', function (...args) {
    bufferSampleWrites++;
    return writeSample.apply(this, args);
  });
  const floor = Math.floor;
  let interpolations = 0;
  t.mock.method(Math, 'floor', value => {
    interpolations++;
    return floor(value);
  });
  const pcm = wave => Array.from({ length: (wave.length - 44) / 2 }, (_, frame) => wave.readInt16LE(44 + frame * 2));
  const direct = localWorker.encodeWave([{ samples: Float32Array.of(.25, -.5, 1, -1, -0, .5), sampleRate: 24_000 }]);
  assert.deepEqual(pcm(direct), [8192, -16383, 32767, -32767, 0, 16384]);
  assert.equal(interpolations, 0);
  const resampled = localWorker.encodeWave([{ samples: Float32Array.of(-.25, .5), sampleRate: 12_000 }]);
  assert.deepEqual(pcm(resampled), [-8192, 4096, 16384, 16384]);
  assert.equal(interpolations, 4);
  assert.equal(bufferSampleWrites, endianness() === 'LE' ? 0 : 10);
  assert.throws(() => localWorker.encodeWave([{ samples: Float32Array.of(.25, NaN), sampleRate: 24_000 }]), /无效数值/u);
});

test('immediate Qwen clip lookup returns the exact streamed reading wave for its own voice', async t => {
  const { service, requestLog, request } = pairedService(t);
  const reading = { ...request('stream-old', qwen), text: '这条读过的句子只复用自己的原音频。' };
  await service.synthesize(reading);
  assert.equal(service.cachedReadingWave({ ...reading, requestId: 'lookup' }), undefined);

  const streamed = await service.streamDylan(reading, 1, () => {});
  const lookup = { ...reading, requestId: 'lookup' };
  const hit = service.cachedReadingWave(lookup);
  assert.deepEqual(hit.audio, streamed.audio);
  assert.equal(hit.timing.cacheHit, true);
  assert.notEqual(hit.audio, streamed.audio);
  assert.equal(service.cachedReadingWave({ ...lookup, voice: referenceVoice }), undefined);
  assert.equal(service.cachedReadingWave({ ...lookup, purpose: 'preview' }), undefined);
  assert.equal(service.cachedReadingWave({ ...lookup, text: reading.text + '新内容。' }), undefined);
  assert.equal(requestLog.length, 2);
});

test('reading fills only the missing pause after a weak ending and updates the WAV sizes', () => {
  const wave = makeSignal(i => i < 20400 ? .2 : i < 22560 ? .001 : 0);
  const original = readingPauses.conditionReadingWave(wave, { trimInternal: false });
  const output = readingPauses.conditionReadingWave(wave, { minTailSeconds: .205, trimInternal: false });
  assert.equal(output.length, 44 + (22560 + 4920) * 2); // 60 ms already present
  assert.equal(output.readUInt32LE(4), output.length - 8);
  assert.equal(output.readUInt32LE(40), output.length - 44);
  assert.deepEqual(output.subarray(44, original.length), original.subarray(44));
  assert(output.subarray(original.length).every(value => value === 0));
});

test('reading keeps an adequate pause and scales just the requested tail with the synthesis rate', () => {
  const wave = makeSignal(i => i < 21360 ? .25 : 0); // 110 ms, within the clause limit
  assert.deepEqual(readingPauses.conditionReadingWave(wave, { tail: 'clause', minTailSeconds: .1 }),
    readingPauses.conditionReadingWave(wave, { tail: 'clause' }));
  const abrupt = makeSignal(i => i < 3600 || i >= 20400 ? .25 : 0);
  const opts = { tail: 'clause', generationRate: 2 };
  const original = readingPauses.conditionReadingWave(abrupt, opts);
  const padded = readingPauses.conditionReadingWave(abrupt, { ...opts, minTailSeconds: .1 });
  assert.equal(padded.length, original.length + 1200 * 2);
  assert.deepEqual(padded.subarray(44, original.length), original.subarray(44));
  assert.equal(padded.readInt16LE(original.length - 2), 0);
  assert(padded.subarray(original.length).every(value => value === 0));
});

test('reading handles tiny clips, silence and invalid pause requests without excessive padding', () => {
  const tiny = localWorker.encodeWave([{ samples: Float32Array.of(.3, -.2, .1), sampleRate: 24000 }]);
  const original = readingPauses.conditionReadingWave(tiny);
  const padded = readingPauses.conditionReadingWave(tiny, { minTailSeconds: .205 });
  assert.deepEqual(padded.subarray(44, tiny.length), original.subarray(44));
  assert.equal(padded.length, tiny.length + 4920 * 2);
  const silence = Buffer.from(tiny);
  silence.fill(0, 44);
  assert.deepEqual(readingPauses.conditionReadingWave(silence, { minTailSeconds: .205 }), silence);
  for (const minTailSeconds of [NaN, Infinity, -1, 1e12, '1']) {
    assert.deepEqual(readingPauses.conditionReadingWave(tiny, { minTailSeconds }), original);
  }
});

test('quiet narration gives punctuation time to settle and never pauses at an arbitrary split', () => {
  const samples = Float32Array.from({ length: 7200 }, (_, i) => .2 * Math.sin(2 * Math.PI * 250 * i / 24000));
  const clip = text => ({ text, samples, sampleRate: 24000 });
  const render = (...texts) => localWorker.encodeReferenceSpeech(texts.map(clip), { reading: true });
  const bare = render('留在这里');
  const clause = render('留在这里，');
  const full = render('“留在这里。”');
  assert.equal(bare.length, 44 + samples.length * 2);
  assert.equal(clause.length, bare.length + 2400 * 2);
  assert.equal(full.length, bare.length + 4920 * 2);
  assert(full.subarray(bare.length).every(v => v === 0));
  assert.deepEqual(full.subarray(44, bare.length), bare.subarray(44));
  const paragraph = render('“留在这里。”', '等我，', '好吗？');
  assert(referenceTone.playableWave(paragraph));
  assert.deepEqual(paragraph.subarray(44), Buffer.concat([full, clause, full].map(w => w.subarray(44))));
  const audition = localWorker.encodeReferenceSpeech([clip('试音。')], { reading: false });
  assert.equal(audition.length, bare.length);
  assert.deepEqual(audition, localWorker.encodeWave([clip('试音。')], { referenceTone: true }));
});

test('quiet narration eases the beginning of a phrase, without pumping between syllables', () => {
  const tone = sine(250, .25);
  const rendered = gap => makeSignal(i => i < 8400 || i >= 8400 + gap ? tone(i) : 0, { referenceTone: true });
  const wide = rendered(4800);
  const narrow = rendered(720);
  const settled = powerDb(wide, 20300, 22300);
  const entry = powerDb(wide, 480, 1440);
  assert(entry < settled - 1.1 && entry > settled - 4);
  assert(powerDb(wide, 13680, 14640) < settled - 1);
  assert(Math.abs(powerDb(narrow, 9870, 10830) - settled) < .55);
  assert(powerDb(wide, 10200, 11400) < -50);
});


test('quiet narration softens an isolated click before silence but protects a soft final vowel', () => {
  const voice = sine(250, .32);
  const click = sine(2400, .15);
  const render = (gap, duration, signal, continued = false) => makeSignal(i => {
    if (i < 9600 || (continued && i >= 9600 + gap + duration)) return voice(i);
    return i >= 9600 + gap && i < 9600 + gap + duration ? signal(i) : 0;
  }, { referenceTone: true });
  const isolated = render(1200, 480, click);
  const inSpeech = render(1200, 480, click, true);
  assert(powerDb(isolated, 10860, 11220) < powerDb(inSpeech, 10860, 11220) - 15);
  assert.deepEqual(isolated.subarray(44, 16000), inSpeech.subarray(44, 16000));
  const vowel = render(1200, 2400, sine(250, .05));
  assert(powerDb(vowel, 12300, 13000) > powerDb(vowel, 3000, 6000) - 18);
  const connected = render(0, 480, click);
  assert(powerDb(connected, 9660, 9970) > powerDb(connected, 3000, 6000) - 11);
});


test('默认离线女声回听复用独立副本，分段与试听隔离，关闭后不命中', withZipVoice, async t => {
  const { service, calls, synthesize } = referenceService(t, undefined, null);
  const first = await synthesize('first-zip');
  const bytes = first.audio.slice();
  first.audio.fill(0);
  const again = await synthesize('again-zip');
  assert.equal(again.timing.cacheHit, true);
  assert.equal(again.timing.backend, 'zipvoice');
  assert.deepEqual(again.audio, bytes);
  again.audio.fill(0);
  assert.deepEqual((await synthesize('third-zip')).audio, bytes);
  assert.equal(calls.length, 1);
  await synthesize('audition-zip','preview');
  await service.synthesize({requestId:'split-zip',voice:referenceVoice,text:'本地朗读参考声线。',
    segments:['本地朗读','参考声线。'].map(text=>({voice:referenceVoice,text}))});
  assert.equal(calls.length,3);
  service.close();
  await assert.rejects(synthesize('after-close'));
});