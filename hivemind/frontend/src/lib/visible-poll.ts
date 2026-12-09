type Visibility = Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;

// Return true from receive to end polling. The returned cleanup is idempotent.
export function pollWhileVisible<T>(
  read: (signal: AbortSignal) => Promise<T>,
  receive: (value: T) => boolean,
  intervalMs: number,
  visibility: Visibility = document,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  function stop() {
    stopped = true;
    clearTimer();
    visibility.removeEventListener('visibilitychange', onVisibilityChange);
    pending?.abort();
  }

  async function check() {
    timer = undefined;
    if (stopped || visibility.hidden || pending) return;
    const controller = new AbortController();
    pending = controller;
    try {
      const result = await read(controller.signal);
      if (!stopped && !visibility.hidden && receive(result)) stop();
    } catch {
      // A transient poll failure is retried in the next visible interval.
    } finally {
      pending = undefined;
      schedule();
    }
  }

  function schedule() {
    if (!stopped && !visibility.hidden && !pending && timer === undefined) {
      timer = setTimeout(() => { void check(); }, intervalMs);
    }
  }

  function onVisibilityChange() {
    if (visibility.hidden) clearTimer();
    else schedule();
  }

  visibility.addEventListener('visibilitychange', onVisibilityChange);
  schedule();
  return stop;
}
