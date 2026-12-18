/**
 * Pure timer math. The durable scheduling (BullMQ delayed jobs) is Phase 2; the numbers it uses live here
 * so they are unit-tested without Redis.
 *
 * Decision (documented as required): the 25 s clock KEEPS RUNNING while one user is reconnecting.
 * Rationale: server-authoritative and simple; both clients show the same countdown; a flaky user
 * cannot stretch billed minutes. Recording of the gap is simply missing for that user.
 */
export interface TimerConfig {
  sessionLengthSec: number;
  endBufferMs: number;
  hardMaxSec: number;
}

export interface SessionTimes {
  startedAt: Date;
  /** Sent to clients: when the 25 s talk time ends. */
  endsAt: Date;
  /** When the worker stops egress (endsAt + buffer) so the file covers the full 25 s. */
  egressStopAt: Date;
  /** Absolute server-side cap; a second job force-ends the session at this instant. */
  hardDeadlineAt: Date;
}

export function computeSessionTimes(startedAt: Date, cfg: TimerConfig): SessionTimes {
  if (cfg.sessionLengthSec <= 0) throw new RangeError('sessionLengthSec must be > 0');
  if (cfg.hardMaxSec < cfg.sessionLengthSec + cfg.endBufferMs / 1000) {
    throw new RangeError('hardMaxSec must be >= sessionLengthSec + buffer');
  }
  const t = startedAt.getTime();
  return {
    startedAt,
    endsAt: new Date(t + cfg.sessionLengthSec * 1000),
    egressStopAt: new Date(t + cfg.sessionLengthSec * 1000 + cfg.endBufferMs),
    hardDeadlineAt: new Date(t + cfg.hardMaxSec * 1000),
  };
}

/** BullMQ delay for a job that must fire at `at`; never negative (overdue jobs fire immediately). */
export const delayUntil = (at: Date, now: Date): number => Math.max(0, at.getTime() - now.getTime());

/** Deterministic job ids make scheduling idempotent: re-adding the same id is a no-op in BullMQ. (BullMQ forbids ':' in ids.) */
export const jobIds = {
  endSession: (sessionId: string) => `end-${sessionId}`,
  hardMax: (sessionId: string) => `hardmax-${sessionId}`,
  noShow: (sessionId: string) => `noshow-${sessionId}`,
  finalize: (sessionId: string) => `finalize-${sessionId}`,
  startEgress: (sessionId: string) => `egress-${sessionId}`,
  verifyRecording: (recordingId: string) => `verify-${recordingId}`,
  merge: (sessionId: string) => `merge-${sessionId}`,
  disconnectGrace: (sessionId: string, userId: string) => `grace-${sessionId}-${userId}`,
} as const;

/**
 * Both users are "ready" only when BOTH have joined AND are publishing. Returns the moment the
 * clock may start, or null if not ready yet. Webhooks can arrive in any order, so this is evaluated
 * after every participant event and the ACTIVE transition's compare-and-set picks a single winner.
 */
export function bothReadyAt(
  participants: ReadonlyArray<{ joinedAt: Date | null; publishingAt: Date | null; leftAt: Date | null }>,
  expectedCount = 2,
): Date | null {
  if (participants.length !== expectedCount) return null;
  let latest = 0;
  for (const p of participants) {
    if (!p.joinedAt || !p.publishingAt || p.leftAt) return null;
    latest = Math.max(latest, p.joinedAt.getTime(), p.publishingAt.getTime());
  }
  return new Date(latest);
}
