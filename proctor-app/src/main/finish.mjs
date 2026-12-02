// The end of a sitting: wait until everything is sent, then close the app (which removes it, self-remove.mjs).
// The server has already confirmed that the test is over when this starts. The last page may still be uploading the end of
// the recording, and the engine may still have events to send.
export const MIN_MS = 30 * 1000; // the page gets this long to start its last uploads
export const QUIET_MS = 20 * 1000; // no upload for this long (longer than the pause between upload retries) = done
export const MAX_MS = 15 * 60 * 1000; // never waits longer than this
const POLL_MS = 1000;
/** Follows the test page's uploads (the browser sends the recording). A page that has closed cannot upload any more. */
export function createUploadWatch({ connected, now = Date.now }) {
  let running = false;
  let last = -Infinity;
  return {
    note({ uploads }) {
      if (uploads > 0 || running) last = now();
      running = uploads > 0;
    },
    quietFor: () => (running && connected() ? 0 : now() - last),
  };
}

/**
 * start() waits, then calls onDone once. A new lockdown meanwhile (the next test) cancels it and calls onCancel: that
 * test's own end starts it again.
 */
export function createFinisher({ quietFor, hasPending, isLocked, onDone, onCancel, now = Date.now, minMs = MIN_MS, quietMs = QUIET_MS, maxMs = MAX_MS, pollMs = POLL_MS }) {
  let timer = null;
  let startedAt = 0;
  const stop = () => {
    clearInterval(timer);
    timer = null;
  };
  function check() {
    if (isLocked()) {
      stop();
      return onCancel();
    }
    const waited = now() - startedAt;
    if (waited < maxMs && (waited < minMs || quietFor() < quietMs || hasPending())) return undefined;
    stop();
    return onDone({ timedOut: waited >= maxMs });
  }
  return {
    check,
    start() {
      if (timer) return;
      startedAt = now();
      timer = setInterval(check, pollMs);
    },
    get active() {
      return timer !== null;
    },
  };
}
