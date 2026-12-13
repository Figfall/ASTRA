import { createLatestTask } from './latest-task.mjs';

export function createSettingsWriter(save, { delay = 120, onError = () => {} } = {}) {
  let pending = Promise.resolve();
  function run() {
    const write = pending.then(save, save);
    pending = write.catch(onError);
    return write;
  }
  const task = createLatestTask(run, { delay });
  function flush() {
    // A backup must observe any failed write. Keep the queue usable for retries.
    task.cancel();
    return run();
  }
  return { schedule: task.schedule, flush, pending: () => pending };
}
