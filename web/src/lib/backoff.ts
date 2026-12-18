export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export const isAbort = (e: unknown): boolean => (e as { name?: string } | null)?.name === 'AbortError';

export interface BackoffOpts {
  /** total attempts including the first one */
  attempts: number;
  baseMs: number;
  maxMs?: number;
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  signal?: AbortSignal;
  /** injected for tests */
  random?: () => number;
}

/** Exponential backoff with full jitter on the upper half: delay = min(max, base*2^n) * (0.5..1). */
export async function withBackoff<T>(fn: (attempt: number) => Promise<T>, o: BackoffOpts): Promise<T> {
  const rnd = o.random ?? Math.random;
  let last: unknown;
  for (let attempt = 1; attempt <= o.attempts; attempt++) {
    try { return await fn(attempt); } catch (e) {
      last = e;
      if (isAbort(e) || attempt === o.attempts || (o.shouldRetry && !o.shouldRetry(e, attempt))) throw e;
      const d = Math.min(o.maxMs ?? 8000, o.baseMs * 2 ** (attempt - 1)) * (0.5 + rnd() / 2);
      await sleep(d, o.signal);
    }
  }
  throw last;
}
