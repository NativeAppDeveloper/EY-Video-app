import { describe, expect, it } from 'vitest';
import { makeHarness } from './harness.js';
import { buildFfmpegArgs } from '../src/services/merge.js';
import { buildServices } from '../src/container.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('reaper (cost-leak protection)', () => {
  it('deletes orphan rooms and stops orphan egress, leaves live sessions and foreign rooms alone', async () => {
    const h = await makeHarness();
    const live = await h.startActive();
    h.lk.rooms.set(uuid(1), { createdAtMs: h.clock.t - 120_000, numParticipants: 2 }); // ours, no DB row
    h.lk.rooms.set('someone-elses-room', { createdAtMs: h.clock.t - 120_000, numParticipants: 1 }); // not a uuid => not ours
    h.lk.rooms.set(uuid(2), { createdAtMs: h.clock.t - 5_000, numParticipants: 0 }); // too young to judge
    h.lk.egresses.set('EG_ORPHAN', { egressId: 'EG_ORPHAN', roomName: uuid(1), status: 'ACTIVE', startedAtMs: h.clock.t - 90_000, key: 'k' });

    const rep = await h.svc.reaper.runOnce();
    expect(rep.orphanRooms).toBe(1);
    expect(rep.orphanEgress).toBe(1);
    expect(h.lk.rooms.has(uuid(1))).toBe(false);
    expect(h.lk.rooms.has('someone-elses-room')).toBe(true);
    expect(h.lk.rooms.has(uuid(2))).toBe(true);
    expect(h.lk.rooms.has(live.roomName)).toBe(true);
    expect(h.lk.egresses.get('EG_ORPHAN')!.status).toBe('COMPLETE');
    expect(h.lk.activeEgress()).toHaveLength(2); // the live session's own egresses untouched
    expect(h.d.metrics.get('orphan_rooms_found_total')).toBe(1);
    expect(h.alerts.has('orphan room')).toBe(true);
  });

  it('room that outlived its ENDED session is deleted', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(27_000);
    h.lk.rooms.set(s.roomName, { createdAtMs: h.clock.t - 60_000, numParticipants: 0 }); // deleteRoom "failed silently"
    await h.advance(20_000);
    const rep = await h.svc.reaper.runOnce();
    expect(rep.orphanRooms + rep.fixedSessions).toBeGreaterThan(0);
    h.expectClean();
  });

  it('timers lost (queue wiped) -> reaper still ends the ACTIVE session and re-arms', async () => {
    const h = await makeHarness({ REAPER_MIN_AGE_SEC: '20' });
    const s = await h.startActive();
    h.sched.wipe(); // crash between DB commit and scheduling / Redis flushed
    h.clock.t += 31_000; // endsAt+buffer+3s slack has passed
    const rep = await h.svc.reaper.runOnce();
    await h.drain();
    expect(rep.fixedSessions).toBeGreaterThan(0);
    const r = await h.session(s.id);
    expect(r.status).toBe('ENDED');
    expect(r.endReason).toBe('COMPLETED');
    h.expectClean();
  });

  it('ACTIVE session with lost timers still within window gets its timers re-armed (idempotent ids)', async () => {
    const h = await makeHarness({ REAPER_MIN_AGE_SEC: '5' });
    const s = await h.startActive();
    await h.advance(10_000);
    h.sched.wipe();
    await h.svc.reaper.runOnce();
    await h.svc.reaper.runOnce(); // twice: no duplicates
    expect(h.sched.pending('end-session')).toHaveLength(1);
    expect(h.sched.pending('hard-max')).toHaveLength(1);
    await h.advance(20_000);
    expect((await h.session(s.id)).status).toBe('ENDED');
    h.expectClean();
  });

  it('restart simulation: a brand-new service graph on the same DB/queue still ends the session on time', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    const fresh = buildServices(h.d); // "process restarted": all in-memory state gone, durable state (DB + queue) kept
    h.sched.runner = fresh.runner;
    await h.advance(27_000);
    expect((await h.session(s.id)).status).toBe('ENDED');
    h.expectClean();
  });

  it('NO_SHOW overdue and never processed -> reaper fixes it', async () => {
    const h = await makeHarness({ REAPER_MIN_AGE_SEC: '10' });
    const s = await h.newSession();
    h.sched.wipe();
    h.clock.t += 40_000;
    await h.svc.reaper.runOnce();
    expect((await h.session(s.id)).status).toBe('NO_SHOW');
    h.expectClean();
  });

  it('stuck ENDING session is resumed', async () => {
    const h = await makeHarness({ REAPER_MIN_AGE_SEC: '5' });
    const s = await h.startActive();
    await h.svc.lifecycle.beginEnding(s.id, 'COMPLETED');
    h.sched.wipe();
    h.clock.t += 10_000;
    await h.svc.reaper.runOnce();
    expect((await h.session(s.id)).status).toBe('ENDED');
    h.expectClean();
  });

  it('lost egress_ended webhook: reaper polls LiveKit and the recording still becomes READY', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(27_000); // egresses stopped, but we never deliver egress_ended
    await h.advance(130_000);
    await h.svc.reaper.runOnce();
    await h.drain();
    expect((await h.d.repo.recordings(s.id)).every((r) => r.status === 'READY')).toBe(true);
  });

  it('retention: expired recordings are deleted from storage', async () => {
    const h = await makeHarness({ RECORDING_RETENTION_DAYS: '1' });
    const s = await h.startActive();
    await h.advance(27_000);
    await h.egressEnded(s.id);
    expect(h.storage.files.size).toBe(2);
    await h.advance(2 * 86_400_000);
    const rep = await h.svc.reaper.runOnce();
    expect(rep.expiredRecordings).toBe(2);
    expect(h.storage.files.size).toBe(0);
  });

  it('alerts when average participant minutes per session exceeds 1.5x expected', async () => {
    const h = await makeHarness({ EXPECTED_PARTICIPANT_MIN_PER_SESSION: '0.5' });
    const now = h.clock.t;
    for (let i = 0; i < 6; i++) {
      const a = `a${i}`; const b = `b${i}`;
      const { session } = await h.svc.sessions.create({ requesterId: a, isService: false, userAId: a, userBId: b });
      // 2 participants x 60 s in the room = 2 participant-min per session (4x the 0.5 expectation)
      await h.db.query(`UPDATE sessions SET status='ENDED', end_reason='COMPLETED', started_at=$2, ends_at=$2, ended_at=$3 WHERE id=$1`, [session.id, new Date(now - 90_000), new Date(now - 30_000)]);
      await h.db.query(`UPDATE session_participants SET joined_at=$2 WHERE session_id=$1`, [session.id, new Date(now - 90_000)]);
    }
    await h.svc.reaper.runOnce();
    expect(h.d.metrics.get('avg_participant_minutes_per_session')).toBeCloseTo(2, 1);
    expect(h.alerts.has('average participant minutes')).toBe(true);
  });

  it('daily report stores totals and cost', async () => {
    const h = await makeHarness({ COST_PER_PARTICIPANT_MIN_USD: '0.01', COST_PER_EGRESS_MIN_USD: '0.02' });
    const s = await h.startActive();
    await h.advance(27_000);
    await h.egressEnded(s.id);
    await h.db.query('UPDATE recordings SET duration_ms = 30000');
    const day = new Date(Date.UTC(2026, 0, 1));
    const rep = await h.svc.reaper.dailyReport(day);
    expect(rep.sessions).toBe(1);
    expect(rep.egressMinutes).toBeCloseTo(1, 2); // 2 x 30 s
    expect(rep.costUsd).toBeGreaterThan(0);
    const rows = await h.db.query('SELECT * FROM daily_usage');
    expect(rows).toHaveLength(1);
    expect(h.alerts.has('daily usage report')).toBe(true);
  });
});

describe('merge job', () => {
  it('builds side-by-side ffmpeg args', () => {
    const a = buildFfmpegArgs('a.mp4', 'b.mp4', 'out.mp4');
    expect(a.join(' ')).toContain('hstack=inputs=2');
    expect(a.at(-1)).toBe('out.mp4');
  });

  it('merges once both participant files are READY and stores a MERGED recording', async () => {
    const calls: string[][] = [];
    const h = await makeHarness({ MERGE_TRACKS_WITH_FFMPEG: 'true' });
    (h.svc.merge as any).run = async (args: string[]) => { calls.push(args); };
    const s = await h.startActive();
    await h.advance(27_000);
    await h.egressEnded(s.id);
    await h.advance(20_000); // merge job is scheduled 15 s after ENDED
    expect(calls).toHaveLength(1);
    const kinds = (await h.d.repo.recordings(s.id)).map((r) => `${r.kind}:${r.status}`).sort();
    expect(kinds).toEqual(['MERGED:READY', 'PARTICIPANT:READY', 'PARTICIPANT:READY']);
  });
});

describe('load: 100 concurrent sessions leave nothing behind', () => {
  it('100 sessions, mixed outcomes, zero rooms and zero egresses afterwards', async () => {
    const h = await makeHarness({ RATE_LIMIT_CREATE_PER_MIN: '1000' });
    const N = 100;
    const sessions = await Promise.all(Array.from({ length: N }, (_, i) => h.newSession(`u${i}a`, `u${i}b`)));
    await Promise.all(sessions.map((s) => h.consentAndToken(s)));
    // 80 complete normally, 10 no-show (one user), 10 never show at all
    await Promise.all(sessions.slice(0, 90).map((s, i) => (i < 80 ? Promise.all([h.join(s, s.userAId), h.join(s, s.userBId)]) : h.join(s, s.userAId))));
    await h.drain();
    expect(h.lk.activeEgress()).toHaveLength(160);
    await h.advance(60_000);
    const statuses: Record<string, number> = {};
    for (const s of sessions) { const st = (await h.session(s.id)).status; statuses[st] = (statuses[st] ?? 0) + 1; }
    expect(statuses).toEqual({ ENDED: 80, NO_SHOW: 20 });
    h.expectClean();
    expect(h.sched.pending().filter((j) => j.name !== 'verify-recording')).toEqual([]); // no dangling timers
  }, 120_000);
});
