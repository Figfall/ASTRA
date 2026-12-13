export const ocrPriority = Object.freeze({ playing: 0, current: 1, ahead: 2, scan: 3, index: 4 });

const rapidEngine = /^rapid(?:-primary|-legacy)?$/u;

export function createOcrDispatcher(recognize, { deferGpuScan = () => false } = {}) {
  const pending = [];
  const active = new Map();
  const rank = job => typeof job.priority === 'function' ? job.priority() : job.priority;

  function canStart(job) {
    const running = active.get(job.lane) || 0;
    const limit = job.lane === 'rapid' ? (rank(job) < ocrPriority.scan ? 3 : 2) : 1;
    return running < limit && !(job.acceleratedScan && deferGpuScan());
  }

  function wake() {
    for (;;) {
      let preferred = -1;
      for (const [index, job] of pending.entries()) {
        if (canStart(job) && (preferred < 0 || rank(job) < rank(pending[preferred]))) preferred = index;
      }
      if (preferred < 0) return;
      const [job] = pending.splice(preferred, 1);
      job.signal?.removeEventListener('abort', job.cancel);
      active.set(job.lane, (active.get(job.lane) || 0) + 1);
      void Promise.resolve().then(() => {
        job.signal?.throwIfAborted();
        return recognize(job.input);
      }).then(job.resolve, job.reject).finally(() => {
        active.set(job.lane, active.get(job.lane) - 1);
        wake();
      });
    }
  }

  return {
    submit(input, { signal, priority = ocrPriority.current } = {}) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      const engine = input?.engine || 'windows';
      const lane = rapidEngine.test(engine) ? 'rapid' : engine;
      const acceleratedScan = input?.forTranslation === true && (engine === 'rapid' || engine === 'rapid-primary');
      return new Promise((resolve, reject) => {
        const job = { input, lane, signal, priority, acceleratedScan, resolve, reject, cancel() {
          const index = pending.indexOf(job);
          if (index !== -1) pending.splice(index, 1);
          reject(signal.reason);
          wake();
        } };
        pending.push(job);
        signal?.addEventListener('abort', job.cancel, { once: true });
        wake();
      });
    },
    wake,
  };
}
