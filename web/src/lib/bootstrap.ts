import type { AuthProvider } from './api';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const JWT_KEY = 'recorder.jwt';

export interface Bootstrap { sessionId: string | null; returnUrl: string | null; auth: AuthProvider }

declare global {
  interface Window {
    /** Host app hook: lets an embedding app supply (and refresh) the user's JWT. */
    __RECORDER_AUTH__?: { getToken(forceRefresh?: boolean): Promise<string | null> | string | null };
  }
}

/**
 * Launch parameters: `#session=<uuid>&token=<jwt>&return=<url>` (the hash never reaches servers or logs).
 * The token is moved into sessionStorage (so a refresh keeps working) and removed from the address bar immediately.
 */
export function readBootstrap(loc: Location = location, hist: History = history, store: Storage = sessionStorage, allowedOrigins: string[] = []): Bootstrap {
  const hash = new URLSearchParams(loc.hash.replace(/^#/, ''));
  const search = new URLSearchParams(loc.search);
  const sid = hash.get('session') ?? search.get('session');
  const token = hash.get('token');
  const ret = hash.get('return') ?? search.get('return');
  if (token) { try { store.setItem(JWT_KEY, token); } catch { /* private mode: token lives only in this load */ } }
  if (hash.size > 0) {
    const next = new URLSearchParams();
    if (sid) next.set('session', sid);
    if (ret) next.set('return', ret);
    hist.replaceState(null, '', `${loc.pathname}${next.size ? `?${next}` : ''}`);
  }
  const memory = token;
  return {
    sessionId: sid && UUID.test(sid) ? sid : null,
    returnUrl: safeReturnUrl(ret, loc.origin, allowedOrigins),
    auth: {
      async getToken(forceRefresh = false) {
        const host = window.__RECORDER_AUTH__;
        if (host) return (await host.getToken(forceRefresh)) ?? null;
        if (forceRefresh) return null; // no way to mint a new one ourselves
        try { return store.getItem(JWT_KEY) ?? memory; } catch { return memory; }
      },
    },
  };
}

/** Open-redirect guard: relative paths, same origin, or an explicitly allowed origin only. */
export function safeReturnUrl(raw: string | null, origin: string, allowed: string[]): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw, origin);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.origin === origin || allowed.includes(u.origin)) return u.toString();
  } catch { /* malformed */ }
  return null;
}
