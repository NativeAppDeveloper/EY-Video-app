import { isAbort } from './backoff';
import type { RecordingLink, SessionView, TokenResponse } from './types';

/** Error from the backend ({error:{code,message}}) or from the network (status 0). */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string, readonly retryAfterMs?: number) {
    super(message ?? code);
    this.name = 'ApiError';
  }
  /** Worth retrying automatically: network failure, timeouts, 5xx and 429. Everything else is a definite answer. */
  get transient(): boolean { return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500; }
}

export interface AuthProvider {
  /** `forceRefresh` is set after a 401 so the host app can mint a new JWT. */
  getToken(forceRefresh?: boolean): Promise<string | null>;
}

export interface TimedSession { view: SessionView; sentAt: number; receivedAt: number }

export interface ApiOpts {
  baseUrl: string;
  auth: AuthProvider;
  fetchImpl?: typeof fetch;
  /** monotonic clock, used for the clock-offset measurement */
  perf?: () => number;
  timeoutMs?: number;
}

export class ApiClient {
  private readonly f: typeof fetch;
  private readonly perf: () => number;
  constructor(private readonly o: ApiOpts) {
    this.f = o.fetchImpl ?? ((...a) => fetch(...a));
    this.perf = o.perf ?? (() => performance.now());
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, retryAuth = true, jwtOverride?: string): Promise<{ data: T; sentAt: number; receivedAt: number }> {
    const jwt = jwtOverride ?? (await this.o.auth.getToken(false));
    if (!jwt) throw new ApiError(401, 'AUTH_MISSING', 'no auth token');
    // The caller may have given up while we were waiting for the token: addEventListener('abort') would never fire then.
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const ctl = new AbortController();
    const onAbort = (): void => ctl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(new DOMException('timeout', 'TimeoutError')), this.o.timeoutMs ?? 8000);
    const sentAt = this.perf();
    try {
      const res = await this.f(`${this.o.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${jwt}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
        cache: 'no-store',
        credentials: 'omit',
      });
      const receivedAt = this.perf();
      const text = await res.text();
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error page from a proxy */ }
      if (!res.ok) {
        if (res.status === 401 && retryAuth) {
          // JWT expired: ask the host for a fresh one ONCE, then replay.
          const fresh = await this.o.auth.getToken(true);
          if (fresh && fresh !== jwt) return this.request<T>(method, path, body, signal, false, fresh);
        }
        const e = (json as { error?: { code?: string; message?: string } } | null)?.error;
        const ra = Number(res.headers.get('retry-after'));
        throw new ApiError(res.status, e?.code ?? `HTTP_${res.status}`, e?.message, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
      }
      return { data: json as T, sentAt, receivedAt };
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      if (isAbort(e) || (e as { name?: string }).name === 'TimeoutError') throw new ApiError(0, 'TIMEOUT', 'request timed out');
      throw new ApiError(0, 'NETWORK', e instanceof Error ? e.message : 'network error');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async getSession(id: string, signal?: AbortSignal): Promise<TimedSession> {
    const r = await this.request<SessionView>('GET', `/sessions/${id}`, undefined, signal);
    return { view: r.data, sentAt: r.sentAt, receivedAt: r.receivedAt };
  }
  async consent(id: string, signal?: AbortSignal): Promise<void> { await this.request('POST', `/sessions/${id}/consent`, {}, signal); }
  async token(id: string, signal?: AbortSignal): Promise<TimedSession & { token: TokenResponse }> {
    const r = await this.request<TokenResponse>('POST', `/sessions/${id}/token`, {}, signal);
    return { view: r.data.session, sentAt: r.sentAt, receivedAt: r.receivedAt, token: r.data };
  }
  async leave(id: string, signal?: AbortSignal): Promise<SessionView> { return (await this.request<SessionView>('POST', `/sessions/${id}/leave`, {}, signal)).data; }
  async recordings(id: string, signal?: AbortSignal): Promise<RecordingLink[]> {
    return (await this.request<{ recordings: RecordingLink[] }>('GET', `/sessions/${id}/recording`, undefined, signal)).data.recordings;
  }
  async deleteRecordings(id: string): Promise<number> { return (await this.request<{ deleted: number }>('DELETE', `/sessions/${id}/recording`)).data.deleted; }

  /**
   * Tab is closing: fetch() would be cancelled, sendBeacon survives. text/plain keeps it a CORS "simple request" (no preflight,
   * which a dying page cannot complete); the backend accepts {"leaveToken"} in that body. Returns false if the browser refused.
   */
  beaconLeave(id: string, leaveToken: string): boolean {
    try {
      if (typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
      return navigator.sendBeacon(`${this.o.baseUrl}/sessions/${id}/leave`, new Blob([JSON.stringify({ leaveToken })], { type: 'text/plain' }));
    } catch { return false; }
  }
}
