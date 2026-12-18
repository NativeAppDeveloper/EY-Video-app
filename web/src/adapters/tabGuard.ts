import type { TabGuardPort } from '../lib/ports';

/**
 * "Session open in another tab" detection.
 * Preferred: Web Locks API — the browser frees the lock automatically when the tab closes or crashes, so there are no stale locks.
 * Fallback (older Safari): a localStorage lease with a heartbeat; a lease older than LEASE_MS counts as abandoned.
 * (Another DEVICE is handled by the server: same identity -> LiveKit DUPLICATE_IDENTITY.)
 */
const LEASE_MS = 6000;

export class BrowserTabGuard implements TabGuardPort {
  private releaseLock: (() => void) | null = null;
  private hb: ReturnType<typeof setInterval> | null = null;
  private key: string | null = null;
  private readonly tabId = Math.random().toString(36).slice(2);

  async acquire(sessionId: string): Promise<boolean> {
    this.release();
    const name = `recorder:session:${sessionId}`;
    if (typeof navigator !== 'undefined' && navigator.locks) {
      return new Promise<boolean>((resolve) => {
        void navigator.locks.request(name, { ifAvailable: true }, (lock) => {
          if (!lock) { resolve(false); return undefined; }
          resolve(true);
          return new Promise<void>((done) => { this.releaseLock = done; }); // hold until release()
        });
      });
    }
    try {
      const raw = localStorage.getItem(name);
      if (raw) {
        const l = JSON.parse(raw) as { tab: string; ts: number };
        if (l.tab !== this.tabId && Date.now() - l.ts < LEASE_MS) return false;
      }
      const beat = (): void => localStorage.setItem(name, JSON.stringify({ tab: this.tabId, ts: Date.now() }));
      beat();
      this.key = name;
      this.hb = setInterval(beat, LEASE_MS / 3);
      return true;
    } catch { return true; } // storage blocked: cannot tell, do not block the user
  }

  release(): void {
    this.releaseLock?.(); this.releaseLock = null;
    if (this.hb) clearInterval(this.hb);
    this.hb = null;
    if (this.key) { try { localStorage.removeItem(this.key); } catch { /* ignore */ } this.key = null; }
  }
}
