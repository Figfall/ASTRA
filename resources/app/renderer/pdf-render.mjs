export function createPdfRenderQueue() {
  let tail = Promise.resolve();
  return task => {
    const result = tail.then(task);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

export async function waitForPdfRender(rendering, signal) {
  if (signal?.aborted) {
    rendering.cancel();
    signal.throwIfAborted();
  }
  let rejectAbort;
  const cancellation = signal && new Promise((_, reject) => {
    rejectAbort = () => reject(signal.reason ?? new DOMException('渲染已取消。', 'AbortError'));
  });
  const cancel = () => {
    rendering.cancel();
    rejectAbort?.();
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race(cancellation ? [rendering.promise, cancellation] : [rendering.promise]);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
