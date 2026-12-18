import { createHash } from 'node:crypto';

export class AppError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'AppError';
  }
}

/** Thrown by job handlers when "not yet, try again" (e.g. webhook beat the DB write). Queue retries with backoff. */
export class RetryableError extends Error {
  constructor(message: string) { super(message); this.name = 'RetryableError'; }
}

export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); });
  try { return await Promise.race([p, timeout]); } finally { if (t) clearTimeout(t); }
}

export interface RetryOpts {
  label: string;
  attempts?: number;
  baseMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Return false to stop retrying immediately (e.g. 4xx style errors). */
  retryable?: (e: unknown) => boolean;
}

/** Retries with exponential backoff + timeout on every attempt. Used for every external call. */
export async function withRetry<T>(fn: () => Promise<T>, o: RetryOpts): Promise<T> {
  const attempts = o.attempts ?? 3;
  const base = o.baseMs ?? 200;
  const doSleep = o.sleep ?? sleep;
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await withTimeout(fn(), o.timeoutMs ?? 10_000, o.label);
    } catch (e) {
      last = e;
      if (o.retryable && !o.retryable(e)) throw e;
      if (i < attempts) await doSleep(base * 2 ** (i - 1));
    }
  }
  throw last;
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
