/** Backoff has no work left on the event loop after cancellation. */
export function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const cancel = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

// Bound a stage even when a platform callback arrives after cancellation.
export function untilAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  reason: () => unknown = () => new Error('Device operation cancelled or timed out'),
): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(reason())
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    promise.then(value => { signal.removeEventListener('abort', cancel); resolve(value) },
      error => { signal.removeEventListener('abort', cancel); reject(error) })
  })
}
