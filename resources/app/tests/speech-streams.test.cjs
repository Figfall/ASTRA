const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { makeSpeechStreams } = require('../desktop/speech-streams.cjs');

const payload = () => ({ requestId: randomUUID(), voice: 'local:zh-CN-reference', text: '朗读测试', purpose: 'reading' });
const request = url => new Request(url);

test('本机 PCM 到达后可读取，合成结束后才释放完成信号', async t => {
  const ready = Promise.withResolvers();
  const last = Promise.withResolvers();
  const streams = makeSpeechStreams({
    canStreamReference: () => true, cancel: () => true,
    async streamReference(input, owner, emit) {
      assert.equal(owner, 4);
      emit({ requestId: input.requestId, pcm: Uint8Array.of(1, 2, 3, 4), sampleRate: 24000 });
      ready.resolve();
      await last.promise;
      return { timing: { streamed: true }, generationRate: 1 };
    },
  });
  t.after(() => { last.resolve(); streams.close(); });
  const input = payload();
  const { url } = streams.open(4, input);
  const result = streams.wait(4, input.requestId);
  await ready.promise;
  assert.throws(() => streams.wait(5, input.requestId));
  const response = streams.serve(request(url));
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  const reader = response.body.getReader();
  const header = Buffer.from((await reader.read()).value);
  assert.equal(header.toString('ascii',0,4), 'RIFF');
  assert.equal(header.readUInt32LE(24), 24000);
  assert.deepEqual((await reader.read()).value, Uint8Array.of(1, 2, 3, 4));
  assert.equal(streams.serve(request(url)).status, 404);
  last.resolve();
  assert.deepEqual(await result, { timing: { streamed: true }, generationRate: 1 });
  assert.equal((await reader.read()).done, true);
});

test('未送出分块的完整 WAV 可供缓存命中播放，未知请求不可访问', async t => {
  const clip = Uint8Array.of(82, 73, 70, 70, 1, 2, 3, 4);
  const streams = makeSpeechStreams({ canStreamReference: () => true, cancel: () => true,
    streamReference: async () => ({ audio: clip, timing: { cacheHit: true } }) });
  t.after(() => streams.close());
  const input = payload();
  const { url } = streams.open(4, input);
  assert.equal(streams.serve(request('astra-audio://reader/' + randomUUID())).status, 404);
  assert.deepEqual((await streams.wait(4, input.requestId)).timing, { cacheHit: true });
  assert.deepEqual(new Uint8Array(await streams.serve(request(url)).arrayBuffer()), clip);
});

test('参考声线预热完成可取完整音频，没打开的临时流也能立即释放', async t => {
  const clip = Uint8Array.of(82, 73, 70, 70, 4, 3, 2, 1);
  const streams = makeSpeechStreams({
    canStreamReference: () => true,
    streamReference: async () => ({ audio: clip }),
    cancel: () => assert.fail('A settled stream should not cancel a native request'),
  });
  t.after(() => streams.close());
  for (let index = 0; index < 8; index++) {
    const input = { ...payload(), prepareStream: true };
    const { url } = streams.open(4, input);
    const result = await streams.wait(4, input.requestId);
    assert.deepEqual(result.audio, clip);
    assert.equal(result.mimeType, 'audio/wav');
    assert.equal(streams.cancel(4, input.requestId), true);
    assert.equal(streams.serve(request(url)).status, 404);
  }
});

test('无损分片在合成完成前交付，读取权限和结束信号与源请求绑定', async t => {
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const first = new Uint8Array(1920).fill(18);
  const last = Uint8Array.of(11, 0);
  const streams = makeSpeechStreams({
    canStreamReference: () => true,
    async streamReference(input, owner, emit) {
      const send = pcm => emit({ requestId: input.requestId, sampleRate: 24000, pcm });
      send(first);
      ready.resolve();
      await finish.promise;
      send(last);
      return { timing: { streamed: true }, generationRate: 1 };
    },
    cancel: () => true,
  });
  t.after(() => { finish.resolve(); streams.close(); });
  const input = { ...payload(), fragments: true };
  const { url, fragments } = streams.open(4, input);
  assert.equal(fragments, true);
  const completion = streams.wait(4, input.requestId);
  await ready.promise;
  assert.equal(streams.serve(request(url)).status, 404);
  await assert.rejects(streams.read(5, input.requestId));
  const initial = Buffer.from(await streams.read(4, input.requestId));
  assert.equal(initial.toString('ascii', 4, 8), 'ftyp');
  assert.ok(initial.includes(Buffer.from('moof')));
  const runtime = streams.read(4, input.requestId);
  await assert.rejects(streams.read(4, input.requestId));
  finish.resolve();
  await completion;
  const ending = Buffer.from(await runtime);
  assert.equal(ending.toString('ascii', 4, 8), 'moof');
  assert.equal(await streams.read(4, input.requestId), null);
  await assert.rejects(streams.read(4, input.requestId));
});


