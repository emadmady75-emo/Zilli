import { useEffect } from 'react';

/** Screen Wake Lock is best effort, and the browser may release it when hidden. */
export function keepCallScreenAwake(
  page: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  wakeLock: WakeLock,
) {
  let stopped = false;
  let pending: symbol | undefined;
  let current: WakeLockSentinel | undefined;
  const release = (lock?: WakeLockSentinel) => {
    if (lock && !lock.released) void lock.release().catch(() => {});
  };
  const detach = () => {
    pending = undefined;
    const previous = current;
    current = undefined;
    release(previous);
  };
  const sync = () => {
    if (stopped) return;
    if (page.visibilityState !== 'visible') { detach(); return; }
    if (pending || (current && !current.released)) return;
    const request = pending = Symbol();
    void (async () => {
      try {
        const lock = await wakeLock.request('screen');
        if (pending !== request || stopped || page.visibilityState !== 'visible') { release(lock); return; }
        current = lock;
        // A delayed release event must never clear a newer sentinel.
        lock.addEventListener('release', () => { if (current === lock) current = undefined; }, { once: true });
      } catch { /* Unsupported policy, low battery, or browser refusal; do not block a call. */ }
      finally { if (pending === request) pending = undefined; }
    })();
  };
  page.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    stopped = true;
    page.removeEventListener('visibilitychange', sync);
    detach();
  };
}

export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (active && typeof navigator.wakeLock?.request === 'function') return keepCallScreenAwake(document, navigator.wakeLock);
  }, [active]);
}
