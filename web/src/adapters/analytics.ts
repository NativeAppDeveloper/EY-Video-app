import type { Analytics, AnalyticsEvent } from '../lib/ports';

/**
 * Sends `{event, props, sessionId, ts}` to VITE_ANALYTICS_URL (fire-and-forget, sendBeacon so it survives page close) and logs to
 * the console in dev. Never include tokens, emails or device labels in props.
 */
export function createAnalytics(opts: { url?: string; sessionId: string }): Analytics {
  return {
    track(event: AnalyticsEvent, props: Record<string, unknown> = {}): void {
      const body = JSON.stringify({ event, props, sessionId: opts.sessionId, ts: Date.now() });
      if (import.meta.env.DEV) console.debug('[analytics]', event, props);
      if (!opts.url) return;
      try {
        if (!navigator.sendBeacon?.(opts.url, new Blob([body], { type: 'text/plain' }))) void fetch(opts.url, { method: 'POST', body, keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(() => undefined);
      } catch { /* analytics must never break the call */ }
    },
  };
}
