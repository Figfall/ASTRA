import { ocrReadingText } from './ocr-review.mjs';

const nativeRequests = new WeakMap();

function trackRequest(running, result) {
  const finished = Promise.resolve(result).then(() => {}, () => {}).finally(() => running.delete(finished));
  running.add(finished);
  return result;
}

async function waitForReading(result, signal) {
  if (!result?.then) return result;
  let cancel;
  try {
    return await Promise.race([result, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
    })]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createWholeTranslationReader(doc, { orientation, omitFurniture, detector, scanLayout,
  sourceCache, recognize, readStatus, waitForForeground, liveNative, liveOcr } = {}) {
  const reading = new Set();
  const canRecognize = typeof doc.recognize === 'function' && typeof recognize === 'function';
  if (canRecognize && !nativeRequests.has(recognize)) nativeRequests.set(recognize, new Set());
  const requests = canRecognize ? nativeRequests.get(recognize) : undefined;
  let capabilities;
  const localStatus = () => capabilities ??= Promise.resolve().then(() => readStatus?.()).catch(() => null);

  async function recognizePage(page, base, signal) {
    const status = await waitForReading(localStatus(), signal);
    const rapid = ['rapid', 'rapid-primary', 'rapid-legacy'].includes(detector);
    const rapidParallel = detector === 'rapid-legacy' ? status?.rapidOcr?.parallelJobs :
      status?.rapidOcr?.scanParallelJobs ?? status?.rapidOcr?.parallelJobs;
    const capacity = (rapid && rapidParallel === 2 || detector === 'windows' && status?.windowsOcr?.available) ? 2 : 1;
    for (;;) {
      await waitForForeground?.(signal);
      signal.throwIfAborted();
      if (reading.size < capacity) break;
      await waitForReading(Promise.race(reading), signal);
    }
    const result = doc.recognize(page, {
      async recognize(request, options) {
        const requestSignal = options?.signal ?? signal;
        // Renderer cancellation can settle before the IPC request has returned.
        // Count native requests across reader lifetimes until their real completion.
        while (requests.size >= 2) await waitForReading(Promise.race(requests), requestSignal);
        requestSignal.throwIfAborted();
        return trackRequest(requests, recognize({ ...request, forTranslation: true }, options));
      },
      localStatus, layout: scanLayout, reading: true, forTranslation: true, signal,
      supplementalImageOcr: Boolean(base.text.trim() && base.needsImageOcr),
      fallbackEngine: detector === 'windows' ? undefined : 'windows',
    }, detector, 'auto');
    return trackRequest(reading, result);
  }

  return {
    async read(page, signal) {
      signal.throwIfAborted();
      const saved = sourceCache?.get(page);
      if (saved !== undefined) return saved;
      const image = await doc.imagePageKind?.(page, { signal });
      signal.throwIfAborted();
      if (image) {
        sourceCache?.remember(page, '', { verifiedBlank: true });
        return '';
      }
      const legacy = sourceCache?.getLegacy?.(page);
      if (legacy !== undefined) {
        sourceCache?.remember(page, legacy, { verifiedBlank: legacy === '' });
        return legacy;
      }
      const base = liveNative?.(page) ?? sourceCache?.getNative(page) ??
        await waitForReading((doc.translationLayout ?? doc.layout).call(doc, page, { orientation, omitFurniture }), signal);
      signal.throwIfAborted();
      const needsOcr = Boolean(doc.recognize && (!base.text.trim() || base.needsImageOcr));
      if (!needsOcr) {
        sourceCache?.remember(page, base.text, { verifiedBlank: !base.text.trim() });
        return base.text;
      }
      if (canRecognize) {
        const supplemental = Boolean(base.text.trim() && base.needsImageOcr);
        const indexed = sourceCache?.getOcr(page, supplemental) ??
          await waitForReading(liveOcr?.(page, supplemental), signal);
        signal.throwIfAborted();
        if (indexed !== undefined) {
          sourceCache?.remember(page, indexed, { needsOcr: true, usedEngine: detector });
          return indexed;
        }
        const result = await recognizePage(page, base, signal);
        signal.throwIfAborted();
        const text = ocrReadingText(result.review);
        if (result.usedEngine === detector) {
          const blank = !base.text.trim() && !text.trim() &&
            result.response?.text === '' && Array.isArray(result.response.lines) && result.response.lines.length === 0;
          if (text.trim() || blank) sourceCache?.remember(page, text, {
            needsOcr: true, usedEngine: result.usedEngine, verifiedBlank: blank,
          });
        }
        if (text.trim()) return text;
      }
      return base.text;
    },
    flush() { return sourceCache?.flush(); },
  };
}
