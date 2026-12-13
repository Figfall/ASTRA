const { randomUUID } = require('node:crypto');
const { normalizeRequest } = require('./local-voice.cjs');
const { qwenCloneVoiceId } = require('./local-voice-qwen.cjs');
const { playableWave } = require('./reference-voice-tone.cjs');
const { createFlacMp4Muxer } = require('./flac-mp4.cjs');

const speechScheme = 'astra-audio';
const requestIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const sampleRate = 24000;
const maximumBytes = 180 * sampleRate * 2 + 44;
const leaseMs = 180000;

function streamingWaveHeader() {
  const buffer = Buffer.alloc(44);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(0xffffffff, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(0xffffffff, 40);
  return new Uint8Array(buffer);
}

function makeSpeechStreams(voice) {
  const byToken = new Map();
  const byRequest = new Map();
  let closed = false;

  function release(job) {
    clearTimeout(job.timer);
    byToken.delete(job.token);
    if (byRequest.get(job.key) === job) byRequest.delete(job.key);
    job.chunks.length = 0;
  }

  function releaseWhenFinished(job) {
    if (job.waited && job.attached && job.settled && (!job.fragments || job.readEnded)) release(job);
  }

  function push(job, bytes) {
    if (job.cancelled) return;
    job.byteLength += bytes.byteLength;
    const limit = maximumBytes + (job.fragments ? 1024 * 1024 : 0);
    if (job.byteLength > limit) throw new Error('流式语音超过本地音频缓冲限制。');
    if (job.controller) job.controller.enqueue(bytes);
    else job.chunks.push(bytes);
  }

  function finish(job, error) {
    job.error = error;
    job.settled = true;
    const controller = job.controller;
    job.controller = undefined;
    if (controller) {
      if (error) controller.error(error);
      else controller.close();
    }
    releaseWhenFinished(job);
  }

  function stop(job) {
    job.cancelled = true;
    const running = !job.settled;
    finish(job, new Error('流式语音请求已取消。'));
    release(job);
    return running ? voice.cancel(job.requestId) : true;
  }

  function attach(job) {
    job.attached = true;
    return new ReadableStream({
      start(controller) {
        if (job.error) { controller.error(job.error); return; }
        for (const chunk of job.chunks) controller.enqueue(chunk);
        job.chunks.length = 0;
        if (job.settled) controller.close();
        else job.controller = controller;
      },
      cancel() { if (!job.settled) return stop(job); },
    });
  }

  return {
    open(owner, input) {
      if (closed) return null;
      const request = normalizeRequest(input);
      if (!requestIdPattern.test(request.requestId) || request.purpose !== 'reading') return null;
      const narrator = request.segments[0].voice;
      if (request.segments.some(segment => segment.voice !== narrator)) return null;
      const stream = narrator === qwenCloneVoiceId && voice.canStreamReference?.() ? voice.streamReference : undefined;
      if (!stream) return null;
      const key = owner + '/' + request.requestId;
      if (byRequest.has(key) || byRequest.size >= 6) throw new Error('本地流式语音任务较多。');
      const fragments = input.fragments === true;
      const job = { key, token: randomUUID(), requestId: request.requestId, chunks: [], byteLength: 0, fragments };
      byToken.set(job.token, job);
      byRequest.set(key, job);
      job.timer = setTimeout(() => stop(job), leaseMs);
      job.timer.unref();
      job.completion = Promise.resolve().then(async () => {
        if (job.cancelled) throw job.error;
        const muxer = fragments ? createFlacMp4Muxer() : undefined;
        let pcmBytes = 0;
        function writeFragments(parts) {
          if (!parts.length) return;
          if (!job.byteLength) parts.unshift(muxer.init);
          push(job, Buffer.concat(parts));
        }
        function writePcm(pcm) {
          pcmBytes += pcm.byteLength;
          if (pcmBytes + 44 > maximumBytes) throw new Error('流式语音超过本地音频缓冲限制。');
          if (muxer) writeFragments(muxer.push(pcm));
          else {
            if (!job.byteLength) push(job, streamingWaveHeader());
            push(job, pcm);
          }
        }
        const result = await stream(input, owner, frame => {
          if (job.cancelled) return;
          if (frame.requestId !== job.requestId || frame.sampleRate !== sampleRate || !(frame.pcm instanceof Uint8Array) ||
              !frame.pcm.byteLength || frame.pcm.byteLength % 2 !== 0) throw new Error('本机语音返回了无效的 PCM 数据。');
          writePcm(frame.pcm);
        });
        if (job.cancelled) throw job.error;
        if (!pcmBytes) {
          if (!(result.audio instanceof Uint8Array) || !result.audio.byteLength) throw new Error('本机语音没有返回音频。');
          if (fragments) {
            const wave = Buffer.from(result.audio.buffer, result.audio.byteOffset, result.audio.byteLength);
            if (!playableWave(wave)) throw new Error('本机语音返回了无效的 PCM 数据。');
            writePcm(result.audio.subarray(44));
          } else push(job, result.audio);
        }
        if (muxer) writeFragments(muxer.finish());
        return { timing: result.timing, generationRate: result.generationRate,
          ...(input.prepareStream === true && result.audio instanceof Uint8Array
            ? { audio: result.audio, mimeType: 'audio/wav' } : {}) };
      }).then(result => {
        finish(job);
        return result;
      }, error => {
        if (!job.cancelled) finish(job, error);
        throw error;
      });
      void job.completion.catch(() => {});
      return { url: speechScheme + '://reader/' + job.token, ...(fragments ? { fragments: true } : {}) };
    },
    wait(owner, requestId) {
      const job = byRequest.get(owner + '/' + requestId);
      if (!job) throw new Error('未找到本地语音请求。');
      return job.completion.finally(() => {
        job.waited = true;
        releaseWhenFinished(job);
      });
    },
    async read(owner, requestId) {
      const job = byRequest.get(owner + '/' + requestId);
      if (!job?.fragments || job.cancelled || job.reading || job.readEnded) throw new Error('未找到可继续读取的本地语音。');
      if (!job.reader) job.reader = attach(job).getReader();
      job.reading = true;
      try {
        const { done, value } = await job.reader.read();
        if (!done) return value;
        job.readEnded = true;
        releaseWhenFinished(job);
        return null;
      } finally { job.reading = false; }
    },
    serve(request) {
      const url = new URL(request.url);
      const token = url.pathname.slice(1);
      const job = url.hostname === 'reader' && !url.search && requestIdPattern.test(token) ? byToken.get(token) : undefined;
      if (!job || job.fragments || job.attached || request.method !== 'GET') return new Response(null, { status: 404 });
      const range = request.headers.get('range');
      if (range && range !== 'bytes=0-') return new Response(null, { status: 416 });
      const stream = attach(job);
      releaseWhenFinished(job);
      return new Response(stream, { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store', 'accept-ranges': 'none' } });
    },
    cancel(owner, requestId) {
      const job = byRequest.get(owner + '/' + requestId);
      return job ? stop(job) : false;
    },
    close() {
      closed = true;
      for (const job of byRequest.values()) stop(job);
    },
  };
}

module.exports = { makeSpeechStreams, speechScheme };
