export function createLatestTask(work, { delay = 90, schedule = setTimeout, cancel = clearTimeout } = {}) {
  let timer;
  function stop() {
    if (timer === undefined) return;
    cancel(timer);
    timer = undefined;
  }
  return {
    schedule(...args) {
      stop();
      timer = schedule(() => {
        timer = undefined;
        work(...args);
      }, delay);
    },
    cancel: stop,
  };
}
