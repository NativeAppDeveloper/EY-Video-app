import { describe, expect, it } from 'vitest';
import { SESSION_STATUSES, type SessionStatus } from './types.js';
import {
  InvalidTransitionError, TRANSITIONS, assertTransition, canTransition, isTerminal, transition, transitionFromAny,
} from './stateMachine.js';
import { MemorySessionStore } from './memoryStore.js';
import { bothReadyAt, computeSessionTimes, delayUntil, jobIds } from './timer.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const activePatch = { bothConnectedAt: T0, startedAt: T0, endsAt: new Date(T0.getTime() + 25_000) };

describe('transition table', () => {
  it('terminal states have no outgoing edges', () => {
    for (const s of SESSION_STATUSES.filter(isTerminal)) expect(TRANSITIONS[s]).toEqual([]);
  });

  it('allows the happy path only in order', () => {
    expect(canTransition('CREATED', 'WAITING')).toBe(true);
    expect(canTransition('WAITING', 'ACTIVE')).toBe(true);
    expect(canTransition('ACTIVE', 'ENDING')).toBe(true);
    expect(canTransition('ENDING', 'ENDED')).toBe(true);
  });

  it('forbids skipping ENDING and going backwards', () => {
    expect(canTransition('ACTIVE', 'ENDED')).toBe(false);
    expect(canTransition('CREATED', 'ACTIVE')).toBe(false);
    expect(canTransition('ENDING', 'ACTIVE')).toBe(false);
    expect(canTransition('ENDED', 'FAILED')).toBe(false);
  });

  it('NO_SHOW / CANCELLED only before the call starts', () => {
    for (const s of ['ACTIVE', 'ENDING'] as SessionStatus[]) {
      expect(canTransition(s, 'NO_SHOW')).toBe(false);
      expect(canTransition(s, 'CANCELLED')).toBe(false);
    }
  });

  it('every non-terminal state can reach FAILED', () => {
    for (const s of SESSION_STATUSES.filter((x) => !isTerminal(x))) expect(canTransition(s, 'FAILED')).toBe(true);
  });
});

describe('assertTransition payload rules', () => {
  it('ACTIVE needs the three timestamps', () => {
    expect(() => assertTransition('WAITING', 'ACTIVE', {})).toThrow(InvalidTransitionError);
    expect(() => assertTransition('WAITING', 'ACTIVE', activePatch)).not.toThrow();
  });
  it('ENDING needs a valid end reason', () => {
    expect(() => assertTransition('ACTIVE', 'ENDING', {})).toThrow(/endReason required/);
    expect(() => assertTransition('ACTIVE', 'ENDING', { endReason: 'NO_SHOW' })).toThrow(/not valid/);
    expect(() => assertTransition('ACTIVE', 'ENDING', { endReason: 'COMPLETED' })).not.toThrow();
  });
  it('NO_SHOW state only accepts NO_SHOW reason', () => {
    expect(() => assertTransition('WAITING', 'NO_SHOW', { endReason: 'COMPLETED' })).toThrow();
    expect(() => assertTransition('WAITING', 'NO_SHOW', { endReason: 'NO_SHOW' })).not.toThrow();
  });
  it('WAITING must not carry an endReason; ENDED needs endedAt', () => {
    expect(() => assertTransition('CREATED', 'WAITING', { endReason: 'ADMIN' })).toThrow();
    expect(() => assertTransition('ENDING', 'ENDED', {})).toThrow(/endedAt/);
    expect(() => assertTransition('ENDING', 'ENDED', { endedAt: T0 })).not.toThrow();
  });
});

describe('transition() atomicity / idempotency', () => {
  it('applies once; replay reports STALE instead of throwing', async () => {
    const store = new MemorySessionStore();
    store.seed({ id: 's1', status: 'WAITING' });
    const first = await transition(store, 's1', 'WAITING', 'ACTIVE', activePatch);
    const second = await transition(store, 's1', 'WAITING', 'ACTIVE', activePatch);
    expect(first.applied).toBe(true);
    expect(second).toMatchObject({ applied: false, reason: 'STALE' });
    expect((await store.get('s1'))?.version).toBe(1);
  });

  it('race: only one of two concurrent ACTIVE transitions wins', async () => {
    const store = new MemorySessionStore();
    store.seed({ id: 's1', status: 'WAITING' });
    const results = await Promise.all([
      transition(store, 's1', 'WAITING', 'ACTIVE', activePatch),
      transition(store, 's1', 'WAITING', 'ACTIVE', activePatch),
    ]);
    expect(results.filter((r) => r.applied)).toHaveLength(1);
  });

  it('race: timer-expiry vs user-leave -> exactly one ENDING, first writer keeps its reason', async () => {
    const store = new MemorySessionStore();
    store.seed({ id: 's1', status: 'ACTIVE', ...activePatch });
    const [a, b] = await Promise.all([
      transition(store, 's1', 'ACTIVE', 'ENDING', { endReason: 'COMPLETED' }),
      transition(store, 's1', 'ACTIVE', 'ENDING', { endReason: 'USER_LEFT' }),
    ]);
    expect([a.applied, b.applied].filter(Boolean)).toHaveLength(1);
    expect((await store.get('s1'))?.endReason).toBe('COMPLETED');
  });

  it('unknown session -> NOT_FOUND, never throws', async () => {
    const r = await transition(new MemorySessionStore(), 'nope', 'CREATED', 'WAITING');
    expect(r).toMatchObject({ applied: false, reason: 'NOT_FOUND' });
  });

  it('invalid transition throws before touching the store', async () => {
    const store = new MemorySessionStore();
    store.seed({ id: 's1', status: 'ACTIVE' });
    await expect(transition(store, 's1', 'ACTIVE', 'ENDED', { endedAt: T0 })).rejects.toThrow(InvalidTransitionError);
    expect((await store.get('s1'))?.status).toBe('ACTIVE');
  });

  it('transitionFromAny picks the current source state (no-show from CREATED or WAITING)', async () => {
    for (const status of ['CREATED', 'WAITING'] as const) {
      const store = new MemorySessionStore();
      store.seed({ id: 's', status });
      const r = await transitionFromAny(store, 's', ['CREATED', 'WAITING'], 'NO_SHOW', { endReason: 'NO_SHOW' });
      expect(r.applied).toBe(true);
    }
    const store = new MemorySessionStore();
    store.seed({ id: 's', status: 'ACTIVE' });
    const r = await transitionFromAny(store, 's', ['CREATED', 'WAITING'], 'NO_SHOW', { endReason: 'NO_SHOW' });
    expect(r).toMatchObject({ applied: false, reason: 'STALE' });
  });
});

describe('timer math', () => {
  const cfg = { sessionLengthSec: 25, endBufferMs: 1000, hardMaxSec: 45 };
  it('computes endsAt, egress stop (+buffer) and hard deadline', () => {
    const t = computeSessionTimes(T0, cfg);
    expect(t.endsAt.getTime() - T0.getTime()).toBe(25_000);
    expect(t.egressStopAt.getTime() - T0.getTime()).toBe(26_000);
    expect(t.hardDeadlineAt.getTime() - T0.getTime()).toBe(45_000);
  });
  it('rejects bad config', () => {
    expect(() => computeSessionTimes(T0, { ...cfg, sessionLengthSec: 0 })).toThrow(RangeError);
    expect(() => computeSessionTimes(T0, { ...cfg, hardMaxSec: 20 })).toThrow(RangeError);
  });
  it('delayUntil never negative (restart with overdue timer fires immediately)', () => {
    expect(delayUntil(new Date(T0.getTime() - 5000), T0)).toBe(0);
    expect(delayUntil(new Date(T0.getTime() + 5000), T0)).toBe(5000);
  });
  it('job ids are deterministic (idempotent scheduling)', () => {
    expect(jobIds.endSession('a')).toBe(jobIds.endSession('a'));
    expect(jobIds.disconnectGrace('a', 'u1')).not.toBe(jobIds.disconnectGrace('a', 'u2'));
  });
});

describe('bothReadyAt', () => {
  const p = (j: number | null, pub: number | null, left: number | null = null) => ({
    joinedAt: j === null ? null : new Date(j), publishingAt: pub === null ? null : new Date(pub), leftAt: left === null ? null : new Date(left),
  });
  it('null until both joined AND publishing', () => {
    expect(bothReadyAt([p(1, 2)])).toBeNull();
    expect(bothReadyAt([p(1, 2), p(3, null)])).toBeNull();
    expect(bothReadyAt([p(1, 2), p(null, null)])).toBeNull();
  });
  it('returns the latest of all join/publish times regardless of event order', () => {
    expect(bothReadyAt([p(1, 9), p(3, 4)])).toEqual(new Date(9));
    expect(bothReadyAt([p(3, 4), p(1, 9)])).toEqual(new Date(9));
  });
  it('not ready if someone already left', () => {
    expect(bothReadyAt([p(1, 2), p(3, 4, 5)])).toBeNull();
  });
});
