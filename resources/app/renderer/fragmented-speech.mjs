export const fragmentedSpeechType = 'audio/mp4; codecs="flac"';

export function supportsFragmentedSpeech(browser) {
  return typeof browser.MediaSource?.isTypeSupported === 'function' &&
    browser.MediaSource.isTypeSupported(fragmentedSpeechType);
}

function onReady(target, event, signal, perform = () => {}) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const listeners = new AbortController();
    function finish(error) {
      listeners.abort();
      if (error) reject(error);
      else resolve();
    }
    const once = { once: true, signal: listeners.signal };
    target.addEventListener(event, () => finish(), once);
    target.addEventListener('error', () => finish(new Error('无法解码本地无损语音。')), once);
    target.addEventListener('abort', () => finish(new Error('本地音频缓冲已中断。')), once);
    signal.addEventListener('abort', () => finish(signal.reason), once);
    try { perform(); } catch (error) { finish(error); }
  });
}

export function openFragmentedSpeech(browser, read) {
  const source = new browser.MediaSource();
  const objectUrl = URL.createObjectURL(source);
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const fault = Promise.withResolvers();
  let buffer;
  let audio;
  function stop() {
    if (signal.aborted) return;
    lifetime.abort();
    if (source.readyState === 'open' && buffer?.updating) {
      try { buffer.abort(); } catch { /* A disposed media element may already have removed the buffer. */ }
    }
  }

  try {
    const opened = onReady(source, 'sourceopen', signal);
    void opened.catch(() => {});
    audio = new (browser.Audio || globalThis.Audio)(objectUrl);
    audio.preload = 'auto';
    source.addEventListener('sourceclose', stop, { once: true, signal });
    void opened.then(async () => {
      buffer = source.addSourceBuffer(fragmentedSpeechType);
      while (!signal.aborted) {
        const bytes = await read();
        signal.throwIfAborted();
        if (bytes === null) {
          source.endOfStream();
          return;
        }
        if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error('本地语音分片无效。');
        await onReady(buffer, 'updateend', signal, () => buffer.appendBuffer(bytes));
      }
    }).catch(error => {
      if (signal.aborted) return;
      fault.reject(error);
      audio.dispatchEvent(new Event('error'));
    });
    void fault.promise.catch(() => {});
    return { audio, objectUrl, stop, fault: fault.promise };
  } catch (error) {
    stop();
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}
