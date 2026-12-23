// A loader that many things ask for at once. Pure: no react imports.

export interface Throttled {
  request: () => void;
  stop: () => void;
}

/** Runs `load` at most once per `ms` and never twice at a time. Whatever asks in between gets one
 *  run afterwards, so the last change is never missed. */
export function throttled(load: () => Promise<unknown>, ms = 1500): Throttled {
  let last = -Infinity;
  let running = false;
  let again = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    last = Date.now();
    running = true;
    void load()
      .catch(() => {}) // the loader reports its own failures
      .then(() => {
        running = false;
        if (!again) return;
        again = false;
        request();
      });
  };
  const request = () => {
    if (stopped || timer !== undefined) return;
    if (running) {
      again = true;
      return;
    }
    const wait = last + ms - Date.now();
    if (wait > 0) timer = setTimeout(run, wait);
    else run();
  };
  return {
    request,
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
