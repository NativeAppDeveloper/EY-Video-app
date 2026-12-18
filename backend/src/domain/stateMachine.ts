import type { EndReason, SessionPatch, SessionRow, SessionStatus } from './types.js';

/**
 * Allowed transitions. Anything not listed is illegal.
 *
 *   CREATED -> WAITING -> ACTIVE -> ENDING -> ENDED
 *      |          |          |         |
 *      +----------+----------+---------+--> FAILED
 *      +--> NO_SHOW (CREATED/WAITING only)   +--> CANCELLED (CREATED/WAITING only)
 *
 * ENDED, NO_SHOW, FAILED, CANCELLED are terminal (no outgoing edges).
 * ACTIVE has no direct edge to ENDED: it must pass through ENDING so egress is always
 * stopped explicitly before the room is deleted.
 */
export const TRANSITIONS: Readonly<Record<SessionStatus, readonly SessionStatus[]>> = {
  CREATED: ['WAITING', 'NO_SHOW', 'CANCELLED', 'FAILED'],
  WAITING: ['ACTIVE', 'NO_SHOW', 'CANCELLED', 'FAILED'],
  ACTIVE: ['ENDING', 'FAILED'],
  ENDING: ['ENDED', 'FAILED'],
  ENDED: [],
  NO_SHOW: [],
  FAILED: [],
  CANCELLED: [],
};

export const TERMINAL: ReadonlySet<SessionStatus> = new Set(['ENDED', 'NO_SHOW', 'FAILED', 'CANCELLED']);

/** end_reason values that make sense for the transition's target state. */
const REASONS_FOR_TARGET: Readonly<Partial<Record<SessionStatus, readonly EndReason[]>>> = {
  ENDING: ['COMPLETED', 'USER_LEFT', 'DISCONNECT_TIMEOUT', 'RECORDING_FAILED', 'SERVER_ERROR', 'ADMIN'],
  NO_SHOW: ['NO_SHOW'],
  FAILED: ['SERVER_ERROR', 'RECORDING_FAILED', 'ADMIN'],
  CANCELLED: ['ADMIN', 'USER_LEFT', 'RECORDING_FAILED'],
};

export class InvalidTransitionError extends Error {
  constructor(public readonly from: SessionStatus, public readonly to: SessionStatus, detail?: string) {
    super(`Invalid session transition ${from} -> ${to}${detail ? `: ${detail}` : ''}`);
    this.name = 'InvalidTransitionError';
  }
}

/** Thrown when the row changed under us (someone else won the race). Callers treat it as "already handled". */
export class StaleStateError extends Error {
  constructor(public readonly sessionId: string, public readonly expected: SessionStatus) {
    super(`Session ${sessionId} is no longer in status ${expected}`);
    this.name = 'StaleStateError';
  }
}

export const isTerminal = (s: SessionStatus): boolean => TERMINAL.has(s);
export const canTransition = (from: SessionStatus, to: SessionStatus): boolean => TRANSITIONS[from].includes(to);

/** Pure validation, no I/O. Throws InvalidTransitionError. */
export function assertTransition(from: SessionStatus, to: SessionStatus, patch: SessionPatch = {}): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);

  const allowed = REASONS_FOR_TARGET[to];
  if (allowed) {
    if (!patch.endReason) throw new InvalidTransitionError(from, to, `endReason required when moving to ${to}`);
    if (!allowed.includes(patch.endReason)) {
      throw new InvalidTransitionError(from, to, `endReason ${patch.endReason} not valid for ${to}`);
    }
  } else if (patch.endReason) {
    throw new InvalidTransitionError(from, to, `endReason must not be set when moving to ${to}`);
  }

  if (to === 'ACTIVE' && (!patch.startedAt || !patch.endsAt || !patch.bothConnectedAt)) {
    throw new InvalidTransitionError(from, to, 'ACTIVE requires bothConnectedAt, startedAt and endsAt');
  }
  if (to === 'ENDED' && !patch.endedAt) {
    throw new InvalidTransitionError(from, to, 'ENDED requires endedAt');
  }
}

/**
 * Persistence port. The production implementation (Phase 2, Prisma) is a single statement:
 *
 *   UPDATE sessions SET status=$to, version=version+1, ...patch
 *   WHERE id=$id AND status=$from  RETURNING *
 *
 * and returns null when 0 rows matched. That makes every transition atomic and race-safe
 * without explicit locks.
 */
export interface SessionStore<T extends SessionRow = SessionRow> {
  compareAndSetStatus(
    id: string,
    from: SessionStatus,
    to: SessionStatus,
    patch: SessionPatch,
  ): Promise<T | null>;
  get(id: string): Promise<T | null>;
}

export type TransitionResult<T extends SessionRow = SessionRow> =
  | { applied: true; session: T }
  | { applied: false; session: T | null; reason: 'STALE' | 'NOT_FOUND' };

/**
 * Validate + apply one transition atomically.
 * Handlers must treat `applied:false` as "someone else already did it" and carry on (idempotent).
 */
export async function transition<T extends SessionRow>(
  store: SessionStore<T>,
  id: string,
  from: SessionStatus,
  to: SessionStatus,
  patch: SessionPatch = {},
): Promise<TransitionResult<T>> {
  assertTransition(from, to, patch);
  const updated = await store.compareAndSetStatus(id, from, to, patch);
  if (updated) return { applied: true, session: updated };
  const current = await store.get(id);
  return { applied: false, session: current, reason: current ? 'STALE' : 'NOT_FOUND' };
}

/**
 * "Move to `to` from whichever of `froms` the session is currently in." Used where several source
 * states are legal (e.g. NO_SHOW from CREATED or WAITING). Re-reads and retries once on a lost race.
 */
export async function transitionFromAny<T extends SessionRow>(
  store: SessionStore<T>,
  id: string,
  froms: readonly SessionStatus[],
  to: SessionStatus,
  patch: SessionPatch = {},
): Promise<TransitionResult<T>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await store.get(id);
    if (!cur) return { applied: false, session: null, reason: 'NOT_FOUND' };
    if (!froms.includes(cur.status)) return { applied: false, session: cur, reason: 'STALE' };
    const r = await transition(store, id, cur.status, to, patch);
    if (r.applied || r.reason === 'NOT_FOUND') return r;
  }
  return { applied: false, session: await store.get(id), reason: 'STALE' };
}
