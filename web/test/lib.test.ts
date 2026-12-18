import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapDisconnectReason } from '../src/adapters/livekitRoom';
import { BrowserTabGuard } from '../src/adapters/tabGuard';
import { ApiClient, ApiError } from '../src/lib/api';
import { withBackoff } from '../src/lib/backoff';
import { readBootstrap, safeReturnUrl } from '../src/lib/bootstrap';
import { checkEnvironment, type EnvInput } from '../src/lib/env';
import { classifyMediaError } from '../src/lib/mediaErrors';
import { outcomeFromView } from '../src/lib/outcome';
import { ServerClock } from '../src/lib/serverClock';

describe('ServerClock', () => {
  it('maps the monotonic clock onto server time, assuming a symmetric path', () => {
    let perf = 1000;
    const c = new ServerClock(() => perf);
    // request sent at perf 1000, response at 1100 (rtt 100); server stamped 50_000 => server time at receipt ~ 50_050
    c.sample(50_000, 1000, 1100);
    perf = 1100; expect(c.now()).toBe(50_050);
    perf = 3100; expect(c.now()).toBe(52_050); // keeps counting on the monotonic clock, no Date.now() involved
  });

  it('prefers the lowest-RTT sample (smallest possible error) and can be reset', () => {
    let perf = 0;
    const c = new ServerClock(() => perf);
    c.sample(10_000, 0, 400);   // rtt 400: base = 10_000 + 200 - 400 = 9_800
    c.sample(10_500, 500, 520); // rtt 20:  base = 10_500 + 10 - 520 = 9_990
    perf = 520; expect(c.now()).toBe(10_510);
    expect(c.bestRtt).toBe(20);
    c.reset(); expect(c.ready).toBe(false);
  });

  it('is immune to the device wall clock changing', () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    let perf = 0; const c = new ServerClock(() => perf);
    c.sample(1_000_000, 0, 0);
    vi.setSystemTime(9_999_999_999); // user changes the clock
    perf = 500; expect(c.now()).toBe(1_000_500);
    vi.useRealTimers();
  });
});

describe('browser / environment detection', () => {
  const base: EnvInput = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', isSecureContext: true, hasGetUserMedia: true, hasRTCPeerConnection: true };
  it('accepts a normal browser', () => expect(checkEnvironment(base)).toMatchObject({ ok: true, browser: 'chrome' }));

  it.each([
    ['Instagram', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0'],
    ['Facebook', 'Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A; wv) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/450.0]'],
    ['WeChat', 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/100 Mobile MicroMessenger/8.0'],
  ])('flags the %s in-app browser', (app, userAgent) => {
    expect(checkEnvironment({ ...base, userAgent })).toMatchObject({ ok: false, reason: 'in_app_browser', app });
  });

  it('flags a generic Android WebView and an iOS WebView (no "Safari/" token)', () => {
    expect(checkEnvironment({ ...base, userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-S918B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120 Mobile Safari/537.36' }).reason).toBe('in_app_browser');
    expect(checkEnvironment({ ...base, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148' }).reason).toBe('in_app_browser');
  });

  it('real iOS Safari and iOS Chrome are fine', () => {
    expect(checkEnvironment({ ...base, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' })).toMatchObject({ ok: true, browser: 'safari' });
    expect(checkEnvironment({ ...base, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0 Mobile/15E148 Safari/604.1' }).ok).toBe(true);
  });

  it('insecure context (http) and missing WebRTC are separate reasons; old Safari is rejected', () => {
    expect(checkEnvironment({ ...base, isSecureContext: false, hasGetUserMedia: false }).reason).toBe('insecure_context');
    expect(checkEnvironment({ ...base, hasRTCPeerConnection: false }).reason).toBe('no_webrtc');
    expect(checkEnvironment({ ...base, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.2 Safari/605.1.15' }).reason).toBe('old_browser');
  });
});

describe('classifyMediaError', () => {
  const e = (name: string, message = '') => Object.assign(new Error(message), { name });
  it.each([
    [e('NotAllowedError', 'Permission denied'), 'prompt', 'denied'],
    [e('NotAllowedError', 'Permission denied'), 'denied', 'blocked'],
    [e('NotAllowedError', 'Permission dismissed'), 'prompt', 'dismissed'],
    [e('NotFoundError'), 'unknown', 'not_found'],
    [e('OverconstrainedError'), 'unknown', 'not_found'],
    [e('NotReadableError'), 'unknown', 'in_use'],
    [e('SomethingElse'), 'unknown', 'unknown'],
  ] as const)('%s with permission=%s -> %s', (err, perm, want) => expect(classifyMediaError(err, perm)).toBe(want));
});

describe('outcomeFromView', () => {
  const f = (iLeft = false, iLostConnection = false) => ({ iLeft, iLostConnection });
  it('maps status + reason + what this client knows', () => {
    expect(outcomeFromView({ status: 'ENDED', endReason: 'COMPLETED' }, f())).toBe('completed');
    expect(outcomeFromView({ status: 'NO_SHOW', endReason: 'NO_SHOW' }, f())).toBe('no_show');
    expect(outcomeFromView({ status: 'ENDED', endReason: 'USER_LEFT' }, f(true))).toBe('left_by_me');
    expect(outcomeFromView({ status: 'ENDED', endReason: 'USER_LEFT' }, f())).toBe('partner_left');
    expect(outcomeFromView({ status: 'ENDED', endReason: 'DISCONNECT_TIMEOUT' }, f(false, true))).toBe('connection_lost');
    expect(outcomeFromView({ status: 'ENDED', endReason: 'DISCONNECT_TIMEOUT' }, f())).toBe('partner_connection_lost');
    expect(outcomeFromView({ status: 'ENDED', endReason: 'RECORDING_FAILED' }, f())).toBe('recording_failed');
    expect(outcomeFromView({ status: 'CANCELLED', endReason: 'USER_LEFT' }, f())).toBe('partner_left');
    expect(outcomeFromView({ status: 'CANCELLED', endReason: null }, f())).toBe('cancelled');
    expect(outcomeFromView({ status: 'FAILED', endReason: 'SERVER_ERROR' }, f())).toBe('failed');
  });
});

describe('withBackoff', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  it('retries with growing delays then gives the last error; respects shouldRetry', async () => {
    const fn = vi.fn().mockRejectedValue(new Error('x'));
    const p = withBackoff(fn, { attempts: 3, baseMs: 100, random: () => 1 });
    const assertion = expect(p).rejects.toThrow('x');
    await vi.advanceTimersByTimeAsync(100); expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(199); expect(fn).toHaveBeenCalledTimes(2); // 2nd delay is 200
    await vi.advanceTimersByTimeAsync(1); expect(fn).toHaveBeenCalledTimes(3);
    await assertion;
    const g = vi.fn().mockRejectedValue(new Error('fatal'));
    await expect(withBackoff(g, { attempts: 5, baseMs: 1, shouldRetry: () => false })).rejects.toThrow('fatal');
    expect(g).toHaveBeenCalledTimes(1);
  });
});

describe('ApiClient', () => {
  const mk = (responses: Array<Response | Error>, auth: { getToken: (f?: boolean) => Promise<string | null> } = { getToken: async () => 'jwt-1' }) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const r = responses.shift();
      if (r instanceof Error) throw r;
      return r ?? new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    let t = 0;
    return { api: new ApiClient({ baseUrl: 'https://api.test', auth, fetchImpl, perf: () => (t += 50), timeoutMs: 1000 }), calls, auth };
  };
  const json = (b: unknown, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: h });

  it('sends the bearer token and returns the server time with the measured round-trip stamps', async () => {
    const { api, calls } = mk([json({ id: 's', serverTime: 123 })]);
    const r = await api.getSession('s');
    expect(calls[0]!.init.headers).toMatchObject({ authorization: 'Bearer jwt-1' });
    expect(calls[0]!.init.credentials).toBe('omit');
    expect(r.view.serverTime).toBe(123);
    expect(r.receivedAt - r.sentAt).toBe(50);
  });

  it('maps backend errors; 5xx/429/network are transient, 4xx are definite', async () => {
    const a = mk([json({ error: { code: 'CONSENT_REQUIRED', message: 'm' } }, 403)]);
    await expect(a.api.token('s')).rejects.toMatchObject({ status: 403, code: 'CONSENT_REQUIRED', transient: false });
    const b = mk([json({}, 503)]);
    await expect(b.api.token('s')).rejects.toMatchObject({ transient: true });
    const c = mk([json({ error: { code: 'RATE_LIMITED' } }, 429, { 'retry-after': '2' })]);
    await expect(c.api.token('s')).rejects.toMatchObject({ transient: true, retryAfterMs: 2000 });
    const d = mk([new TypeError('Failed to fetch')]);
    await expect(d.api.token('s')).rejects.toMatchObject({ status: 0, code: 'NETWORK', transient: true });
    const e = mk([new Response('<html>bad gateway</html>', { status: 502 })]);
    await expect(e.api.token('s')).rejects.toMatchObject({ status: 502, transient: true });
  });

  it('401: asks the host for a fresh JWT once and replays; no token at all -> AUTH_MISSING without a request', async () => {
    const auth = { getToken: vi.fn(async (force?: boolean) => (force ? 'jwt-2' : 'jwt-1')) };
    const { api, calls } = mk([json({ error: { code: 'UNAUTHENTICATED' } }, 401), json({ ok: true })], auth);
    await api.consent('s');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.init.headers).toMatchObject({ authorization: 'Bearer jwt-2' });
    const none = mk([], { getToken: vi.fn(async () => null) });
    await expect(none.api.getSession('s')).rejects.toMatchObject({ code: 'AUTH_MISSING' });
    expect(none.calls).toHaveLength(0);
  });

  it('a hung request is cut off by the timeout', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))); })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: 'x', auth: { getToken: async () => 't' }, fetchImpl, timeoutMs: 1000 });
    const p = api.getSession('s'); const check = expect(p).rejects.toMatchObject({ code: 'TIMEOUT', transient: true });
    await vi.advanceTimersByTimeAsync(1001); await check;
    vi.useRealTimers();
  });

  it('caller abort propagates as AbortError (not a network error)', async () => {
    const ctl = new AbortController();
    const fetchImpl = vi.fn((_u: unknown, init?: RequestInit) => new Promise<Response>((_r, rej) => { init?.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))); })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: 'x', auth: { getToken: async () => 't' }, fetchImpl });
    const p = api.getSession('s', ctl.signal); ctl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('beaconLeave posts the leave token as text/plain (no CORS preflight) and survives sendBeacon being unavailable', async () => {
    const sent: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: (url: string, blob: Blob) => { sent.push({ url, blob }); return true; } });
    const { api } = mk([]);
    expect(api.beaconLeave('abc', 'tok')).toBe(true);
    expect(sent[0]!.url).toBe('https://api.test/sessions/abc/leave');
    expect(sent[0]!.blob.type).toBe('text/plain');
    expect(await sent[0]!.blob.text()).toBe('{"leaveToken":"tok"}');
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: undefined });
    expect(api.beaconLeave('abc', 'tok')).toBe(false);
  });

  it('ApiError.transient', () => {
    expect(new ApiError(0, 'NETWORK').transient).toBe(true);
    expect(new ApiError(409, 'SESSION_NOT_JOINABLE').transient).toBe(false);
  });
});

describe('bootstrap', () => {
  const SID = '7b0f5a0e-4c52-4d0d-9f55-1a2b3c4d5e6f';
  it('moves the token out of the URL into sessionStorage, keeps session id, validates it', async () => {
    const loc = { hash: `#session=${SID}&token=secret.jwt&return=%2Fapp`, search: '', pathname: '/call', origin: 'https://x.test' } as unknown as Location;
    const replace = vi.fn(); const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
    const b = readBootstrap(loc, { replaceState: replace } as unknown as History, storage);
    expect(b.sessionId).toBe(SID);
    expect(replace).toHaveBeenCalledWith(null, '', `/call?session=${SID}&return=%2Fapp`);
    expect(replace.mock.calls[0]![2]).not.toContain('secret');
    expect(await b.auth.getToken()).toBe('secret.jwt');
    expect(await b.auth.getToken(true)).toBeNull(); // cannot mint a new one itself
    // after a refresh the hash is gone but the token survives in the tab's sessionStorage
    const b2 = readBootstrap({ ...loc, hash: '', search: `?session=${SID}` } as Location, { replaceState: replace } as unknown as History, storage);
    expect(b2.sessionId).toBe(SID);
    expect(await b2.auth.getToken()).toBe('secret.jwt');
    expect(readBootstrap({ hash: '#session=not-a-uuid', search: '', pathname: '/', origin: 'o' } as Location, { replaceState: replace } as unknown as History, storage).sessionId).toBeNull();
  });

  it('return URL: relative, same-origin or allow-listed only (open-redirect guard)', () => {
    const o = 'https://app.test';
    expect(safeReturnUrl('/matching', o, [])).toBe('https://app.test/matching');
    expect(safeReturnUrl('https://app.test/x', o, [])).toBe('https://app.test/x');
    expect(safeReturnUrl('https://evil.test/x', o, [])).toBeNull();
    expect(safeReturnUrl('https://partner.test/x', o, ['https://partner.test'])).toBe('https://partner.test/x');
    expect(safeReturnUrl('javascript:alert(1)', o, [])).toBeNull();
    expect(safeReturnUrl('//evil.test', o, [])).toBeNull();
    expect(safeReturnUrl(null, o, [])).toBeNull();
  });
});

describe('BrowserTabGuard (Web Locks)', () => {
  it('second acquire of the same session fails while the first is held; release frees it; other sessions are independent', async () => {
    const held = new Set<string>();
    const resolvers = new Map<string, () => void>();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: {
      request: (name: string, _o: unknown, cb: (l: unknown) => unknown) => {
        if (held.has(name)) return Promise.resolve(cb(null));
        held.add(name);
        const p = Promise.resolve(cb({ name })) as Promise<void>;
        void p.finally(() => held.delete(name));
        return p;
      },
    } });
    const a = new BrowserTabGuard(); const b = new BrowserTabGuard();
    expect(await a.acquire('s1')).toBe(true);
    expect(await b.acquire('s1')).toBe(false);
    expect(await b.acquire('s2')).toBe(true);
    a.release(); await Promise.resolve(); await Promise.resolve();
    expect(await b.acquire('s1')).toBe(true);
    void resolvers;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  });
});

describe('LiveKit disconnect reasons', () => {
  it('maps the protocol numbers', () => {
    expect(mapDisconnectReason(1)).toBe('client');
    expect(mapDisconnectReason(2)).toBe('duplicate_identity');
    expect(mapDisconnectReason(4)).toBe('removed');
    expect(mapDisconnectReason(5)).toBe('room_deleted');
    expect(mapDisconnectReason(10)).toBe('room_deleted');
    expect(mapDisconnectReason(3)).toBe('server_shutdown');
    expect(mapDisconnectReason(9)).toBe('network');
    expect(mapDisconnectReason(undefined)).toBe('unknown');
  });
});
