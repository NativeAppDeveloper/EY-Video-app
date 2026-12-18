/**
 * Maps the browser's monotonic clock to the server's clock.
 *
 * Why: the 25 s countdown must be the same for both users and must not depend on the device clock (which can be wrong,
 * changed by the user, or jump on NTP sync). The server sends `serverTime` with every session read.
 *
 * Math (NTP-style): we send at perf time t0, receive at t1. The server stamped `serverTime` somewhere in between; assuming a
 * symmetric path, that was at t0 + rtt/2, so   serverNow(t) = serverTime + rtt/2 + (t - t1)   ... expressed as a fixed `base`:
 *     base = serverTime + rtt/2 - t1            serverNow() = base + perf.now()
 * Error is bounded by rtt/2, so among recent samples we keep the one with the SMALLEST rtt.
 *
 * performance.now() is monotonic (unaffected by wall-clock changes) but may pause while a laptop sleeps, so `reset()` is
 * called when the tab becomes visible again and the next poll re-measures.
 */
export class ServerClock {
  private samples: Array<{ base: number; rtt: number }> = [];
  constructor(private readonly perf: () => number = () => performance.now(), private readonly keep = 8) {}

  /** `sentAt`/`receivedAt` are perf.now() values around the HTTP request. */
  sample(serverTime: number, sentAt: number, receivedAt: number): void {
    const rtt = Math.max(0, receivedAt - sentAt);
    this.samples.push({ base: serverTime + rtt / 2 - receivedAt, rtt });
    if (this.samples.length > this.keep) this.samples.shift();
  }

  get ready(): boolean { return this.samples.length > 0; }
  get bestRtt(): number | null { return this.best()?.rtt ?? null; }

  /** Current server time (epoch ms). Before any sample this falls back to the device clock. */
  now(): number {
    const b = this.best();
    return b ? b.base + this.perf() : Date.now();
  }

  reset(): void { this.samples = []; }

  private best(): { base: number; rtt: number } | undefined {
    let best: { base: number; rtt: number } | undefined;
    for (const s of this.samples) if (!best || s.rtt < best.rtt) best = s;
    return best;
  }
}
