import { describe, expect, it } from 'vitest';
import { makeHarness } from './harness.js';
import { AppError, RetryableError } from '../src/util.js';

const rejectsWith = async (p: Promise<unknown>, code: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(AppError);
  expect((e as AppError).code).toBe(code);
};

describe('happy path (25 s session, recorded)', () => {
  it('creates room with limits, activates when both publish, ends after 25s+1s buffer, recordings READY, zero leaks', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    expect(h.lk.rooms.has(s.roomName)).toBe(true);
    expect(s.roomName).toMatch(/^[0-9a-f-]{36}$/); // uuid, no user ids
    expect(s.roomName).not.toContain('alice');
    await h.consentAndToken(s);

    await h.join(s, 'alice');
    expect((await h.session(s.id)).status).toBe('WAITING');
    expect(h.sched.pending('end-session')).toHaveLength(0); // clock must NOT start with one user

    const t0 = h.clock.t;
    await h.join(s, 'bob');
    await h.drain();
    const active = await h.session(s.id);
    expect(active.status).toBe('ACTIVE');
    expect(active.startedAt!.getTime()).toBe(t0);
    expect(active.endsAt!.getTime()).toBe(t0 + 25_000);
    expect(h.sched.pending('no-show')).toHaveLength(0);          // no-show timer cancelled
    expect(h.sched.pending('end-session')[0]!.at).toBe(t0 + 26_000); // +1 s buffer so recording covers all 25 s
    expect(h.sched.pending('hard-max')[0]!.at).toBe(t0 + 45_000);
    expect(h.lk.activeEgress()).toHaveLength(2);                 // one participant egress per user (TRACK mode)

    await h.advance(25_500);
    expect((await h.session(s.id)).status).toBe('ACTIVE');       // server end event not yet fired
    await h.advance(600);
    const done = await h.session(s.id);
    expect(done.status).toBe('ENDED');
    expect(done.endReason).toBe('COMPLETED');
    expect(done.endedAt).not.toBeNull();
    expect(h.lk.activeEgress()).toHaveLength(0);                  // egress stopped explicitly
    expect(h.lk.rooms.size).toBe(0);                              // then room deleted

    await h.egressEnded(s.id);
    const recs = await h.d.repo.recordings(s.id);
    expect(recs).toHaveLength(2);
    expect(recs.every((r) => r.status === 'READY' && (r.sizeBytes ?? 0) > 0 && r.deleteAfter)).toBe(true);

    const urls = await h.svc.sessions.recordingUrls(s.id, 'alice');
    expect(urls).toHaveLength(2);
    expect(urls[0]!.url).toContain('ttl=120');
    await rejectsWith(h.svc.sessions.recordingUrls(s.id, 'mallory'), 'FORBIDDEN');
    h.expectClean();
  });

  it('records consent timestamp per user', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.svc.sessions.consent(s.id, 'alice');
    expect((await h.d.repo.participant(s.id, 'alice'))!.consentAt).not.toBeNull();
    expect((await h.d.repo.participant(s.id, 'bob'))!.consentAt).toBeNull();
  });

  it('COMPOSITE mode records one file', async () => {
    const h = await makeHarness({ RECORDING_MODE: 'COMPOSITE' });
    const s = await h.startActive();
    expect(h.lk.activeEgress()).toHaveLength(1);
    await h.advance(27_000);
    await h.egressEnded(s.id);
    expect((await h.d.repo.recordings(s.id)).map((r) => r.kind)).toEqual(['COMPOSITE']);
    h.expectClean();
  });
});

describe('no-show', () => {
  it('second user never joins -> NO_SHOW, room deleted, joined user notified', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.consentAndToken(s);
    await h.join(s, 'alice');
    await h.advance(29_000);
    expect((await h.session(s.id)).status).toBe('WAITING');
    await h.advance(2_000);
    const r = await h.session(s.id);
    expect(r.status).toBe('NO_SHOW');
    expect(r.endReason).toBe('NO_SHOW');
    expect(h.lk.dataSent.some((m) => m.payload.status === 'NO_SHOW')).toBe(true);
    h.expectClean();
  });

  it('nobody joins at all -> NO_SHOW too (from CREATED)', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.advance(31_000);
    expect((await h.session(s.id)).status).toBe('NO_SHOW');
    h.expectClean();
  });

  it('user leaves before partner arrives -> CANCELLED', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.consentAndToken(s);
    await h.join(s, 'alice');
    await h.svc.sessions.leave(s.id, 'alice');
    expect((await h.session(s.id)).status).toBe('CANCELLED');
    h.expectClean();
  });
});

describe('disconnect mid-call', () => {
  it('returns within grace -> call continues, timer kept running, ends COMPLETED', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(5_000);
    await h.deliver(h.ev('participant_left', { roomName: s.roomName, identity: 'bob', disconnectReason: 'CONNECTION_TIMEOUT' }));
    expect(h.sched.pending('grace')).toHaveLength(1);
    await h.advance(3_000);
    await h.deliver(h.ev('participant_joined', { roomName: s.roomName, identity: 'bob' }));
    expect(h.sched.pending('grace')).toHaveLength(0);
    await h.advance(30_000);
    const r = await h.session(s.id);
    expect(r.status).toBe('ENDED');
    expect(r.endReason).toBe('COMPLETED'); // clock did not pause
    h.expectClean();
  });

  it('does not return -> DISCONNECT_TIMEOUT after grace', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(5_000);
    await h.deliver(h.ev('participant_left', { roomName: s.roomName, identity: 'bob', disconnectReason: 'CONNECTION_TIMEOUT' }));
    await h.advance(5_000);
    expect((await h.session(s.id)).status).toBe('ACTIVE');
    await h.advance(1_500);
    const r = await h.session(s.id);
    expect(r.status).toBe('ENDED');
    expect(r.endReason).toBe('DISCONNECT_TIMEOUT');
    h.expectClean();
  });

  it('explicit client-initiated leave ends immediately with USER_LEFT (app killed / tab closed)', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(1_000);
    await h.deliver(h.ev('participant_left', { roomName: s.roomName, identity: 'alice', disconnectReason: 'CLIENT_INITIATED' }));
    await h.drain();
    const r = await h.session(s.id);
    expect(r.status).toBe('ENDED');
    expect(r.endReason).toBe('USER_LEFT');
    h.expectClean();
  });

  it('leave endpoint on ACTIVE ends with USER_LEFT, and is idempotent', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.svc.sessions.leave(s.id, 'alice');
    await h.svc.sessions.leave(s.id, 'alice');
    await h.svc.sessions.leave(s.id, 'bob');
    await h.drain();
    expect((await h.session(s.id)).endReason).toBe('USER_LEFT');
    h.expectClean();
  });

  it('room_finished while ACTIVE (everyone gone) ends the session', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.deliver(h.ev('room_finished', { roomName: s.roomName }));
    await h.drain();
    expect((await h.session(s.id)).status).toBe('ENDED');
    h.expectClean();
  });
});

describe('webhooks: duplicates, ordering, unknown rooms', () => {
  it('same event id delivered twice is processed once', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    const e = h.ev('participant_joined', { roomName: s.roomName, identity: 'alice' });
    await h.deliver(e);
    await h.deliver(e);
    expect(h.d.metrics.get('webhooks_duplicate_total')).toBe(1);
    const transitions = (await h.d.repo.events(s.id)).filter((x) => x.type === 'TRANSITION');
    expect(transitions).toHaveLength(1);
  });

  it('track_published arriving BEFORE participant_joined still activates exactly once', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.consentAndToken(s);
    for (const u of ['alice', 'bob']) {
      await h.deliver(h.ev('track_published', { roomName: s.roomName, identity: u, trackSource: 'CAMERA' }));
      await h.deliver(h.ev('participant_joined', { roomName: s.roomName, identity: u }));
    }
    await h.drain();
    expect((await h.session(s.id)).status).toBe('ACTIVE');
    expect(h.lk.activeEgress()).toHaveLength(2);
    await h.advance(30_000);
    h.expectClean();
  });

  it('a stale join that is older than the leave does not resurrect the participant', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    const t = h.clock.t;
    await h.deliver(h.ev('participant_left', { roomName: s.roomName, identity: 'bob', at: t + 100, disconnectReason: 'CONNECTION_TIMEOUT' }));
    await h.deliver(h.ev('participant_joined', { roomName: s.roomName, identity: 'bob', at: t - 500 })); // late delivery of an OLD join
    const p = await h.d.repo.participant(s.id, 'bob');
    const { isPresent } = await import('../src/db/repo.js');
    expect(isPresent(p!)).toBe(false);
    await h.advance(7_000);
    expect((await h.session(s.id)).endReason).toBe('DISCONNECT_TIMEOUT');
  });

  it('events for unknown rooms / non-members are ignored, never crash', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.deliver(h.ev('participant_joined', { roomName: 'no-such-room', identity: 'x' }));
    await h.deliver(h.ev('participant_joined', { roomName: s.roomName, identity: 'mallory' }));
    expect((await h.d.repo.participants(s.id)).every((p) => p.joinedAt === null)).toBe(true);
  });

  it('room_finished before egress_ended does not corrupt state; recordings still become READY', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(27_000);
    await h.deliver(h.ev('room_finished', { roomName: s.roomName }));
    await h.egressEnded(s.id);
    expect((await h.session(s.id)).status).toBe('ENDED');
    expect((await h.d.repo.recordings(s.id)).every((r) => r.status === 'READY')).toBe(true);
  });

  it('egress_ended arriving before the egress id is saved -> RetryableError, then succeeds on replay (not lost)', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(27_000);
    const recs = await h.d.repo.recordings(s.id);
    const first = recs[0]!;
    const egress = h.lk.egresses.get(first.egressId!)!;
    await h.db.query('UPDATE recordings SET egress_id = NULL WHERE id=$1', [first.id]); // DB write "not committed yet"
    const ev = h.ev('egress_ended', { roomName: s.roomName, egress: { ...egress } });
    await expect(h.deliver(ev)).rejects.toBeInstanceOf(RetryableError);
    await h.db.query('UPDATE recordings SET egress_id = $2 WHERE id=$1', [first.id, egress.egressId]);
    await h.deliver(ev); // queue retry
    await h.drain();
    expect((await h.d.repo.recording(first.id))!.status).toBe('READY');
  });

  it('a processing crash leaves the event re-processable (claim is not "done" until finished)', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    const e = h.ev('participant_joined', { roomName: s.roomName, identity: 'alice' });
    await h.d.repo.claimWebhook(e.id, e.event, e.roomName); // claimed but never marked processed (crash)
    await h.deliver(e);
    expect((await h.d.repo.participant(s.id, 'alice'))!.joinedAt).not.toBeNull();
  });
});

describe('egress failures', () => {
  it('start fails once -> retried and succeeds', async () => {
    const h = await makeHarness();
    h.lk.failEgressStarts = 1;
    const s = await h.startActive();
    expect(h.lk.activeEgress()).toHaveLength(2);
    expect((await h.session(s.id)).status).toBe('ACTIVE');
  });

  it('fails 3x with CONTINUE_ON_RECORDING_FAILURE=false -> RECORDING_FAILED, session ended, alert, no leaks', async () => {
    const h = await makeHarness();
    h.lk.failEgressStarts = 99;
    const s = await h.startActive();
    await h.drain();
    const r = await h.session(s.id);
    expect(r.status).toBe('ENDED');
    expect(r.endReason).toBe('RECORDING_FAILED');
    expect((await h.d.repo.recordings(s.id)).every((x) => x.status === 'FAILED' && x.startAttempts === 3)).toBe(true);
    expect(h.alerts.has('egress failed to start')).toBe(true);
    h.expectClean();
  });

  it('fails 3x with CONTINUE_ON_RECORDING_FAILURE=true -> call goes on, ends COMPLETED', async () => {
    const h = await makeHarness({ CONTINUE_ON_RECORDING_FAILURE: 'true' });
    h.lk.failEgressStarts = 99;
    const s = await h.startActive();
    expect((await h.session(s.id)).status).toBe('ACTIVE');
    await h.advance(27_000);
    expect((await h.session(s.id)).endReason).toBe('COMPLETED');
    h.expectClean();
  });

  it('egress ends with an error -> recording FAILED + alert', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    const rec = (await h.d.repo.recordings(s.id))[0]!;
    h.lk.egresses.get(rec.egressId!)!.status = 'FAILED'; // LiveKit marks it failed (no longer active)
    await h.deliver(h.ev('egress_ended', { roomName: s.roomName, egress: { egressId: rec.egressId!, roomName: s.roomName, status: 'FAILED', error: 'upload denied' } }));
    expect((await h.d.repo.recording(rec.id))!.status).toBe('FAILED');
    expect(h.alerts.has('egress ended with error')).toBe(true);
    await h.advance(30_000);
    h.expectClean();
  });

  it('file never appears in storage -> verify retries then FAILED + alert (never READY)', async () => {
    const h = await makeHarness();
    (h.lk as any).dropFiles = true; // egress "completes" but the file is not in the bucket
    const s = await h.startActive();
    await h.advance(27_000);
    await h.egressEnded(s.id);
    await h.advance(120_000); // let backoff retries exhaust
    const recs = await h.d.repo.recordings(s.id);
    expect(recs.every((r) => r.status === 'FAILED')).toBe(true);
    expect(h.alerts.has('never appeared in storage')).toBe(true);
  });

  it('zero-byte file is not READY', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(27_000);
    for (const r of await h.d.repo.recordings(s.id)) h.storage.files.set(r.storageKey!, 0);
    await h.egressEnded(s.id);
    expect((await h.d.repo.recordings(s.id)).every((r) => r.status === 'UPLOADING')).toBe(true);
  });
});

describe('races', () => {
  it('timer expiry and user leave at the same time -> exactly one ENDING transition', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await Promise.all([h.svc.lifecycle.onEndTimer(s.id), h.svc.sessions.leave(s.id, 'alice'), h.svc.lifecycle.beginEnding(s.id, 'DISCONNECT_TIMEOUT')]);
    await h.drain();
    const t = (await h.d.repo.events(s.id)).filter((e) => e.toStatus === 'ENDING');
    expect(t).toHaveLength(1);
    expect((await h.session(s.id)).status).toBe('ENDED');
    h.expectClean();
  });

  it('both users become ready at the same instant -> single ACTIVE, single set of egresses', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await h.consentAndToken(s);
    await Promise.all([h.join(s, 'alice'), h.join(s, 'bob')]);
    await h.drain();
    expect((await h.d.repo.events(s.id)).filter((e) => e.toStatus === 'ACTIVE')).toHaveLength(1);
    expect(h.lk.activeEgress()).toHaveLength(2);
    await h.advance(30_000);
    h.expectClean();
  });

  it('finalize twice concurrently is harmless', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.svc.lifecycle.beginEnding(s.id, 'COMPLETED');
    await Promise.all([h.svc.lifecycle.finalize(s.id), h.svc.lifecycle.finalize(s.id)]);
    expect((await h.session(s.id)).status).toBe('ENDED');
    h.expectClean();
  });
});

describe('hard max', () => {
  it('if the normal end job never runs, the hard cap ends the session', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.sched.cancel(`end-${s.id}`); // simulate a lost end timer
    await h.advance(44_000);
    expect((await h.session(s.id)).status).toBe('ACTIVE');
    await h.advance(2_000);
    expect((await h.session(s.id)).status).toBe('ENDED');
    expect(h.alerts.has('hard max')).toBe(true);
    h.expectClean();
  });
});

describe('tokens, authz, idempotency', () => {
  it('non-member and unknown session both get 403', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await rejectsWith(h.svc.sessions.issueToken(s.id, 'mallory'), 'FORBIDDEN');
    await rejectsWith(h.svc.sessions.issueToken('00000000-0000-4000-8000-000000000000', 'alice'), 'FORBIDDEN');
    await rejectsWith(h.svc.sessions.get(s.id, 'mallory'), 'FORBIDDEN');
  });

  it('consent is required before a token', async () => {
    const h = await makeHarness();
    const s = await h.newSession();
    await rejectsWith(h.svc.sessions.issueToken(s.id, 'alice'), 'CONSENT_REQUIRED');
  });

  it('token: identity = user, short ttl, re-issue allowed while CREATED/WAITING, capped, refused after end', async () => {
    const h = await makeHarness({ TOKEN_MAX_ISSUES: '3' });
    const s = await h.newSession();
    await h.svc.sessions.consent(s.id, 'alice');
    const t1 = await h.svc.sessions.issueToken(s.id, 'alice');
    expect(t1.token).toBe(`tok:alice:${s.roomName}`);
    expect(t1.expiresAt - h.clock.t).toBe(90_000);
    await h.svc.sessions.issueToken(s.id, 'alice'); // "token expired before join" -> retry
    await h.svc.sessions.issueToken(s.id, 'alice');
    await rejectsWith(h.svc.sessions.issueToken(s.id, 'alice'), 'TOKEN_LIMIT');
    await h.advance(31_000);
    await rejectsWith(h.svc.sessions.issueToken(s.id, 'bob'), 'SESSION_NOT_JOINABLE');
  });

  it('token endpoint recreates the room if creation failed earlier (never an unlimited auto-created room)', async () => {
    const h = await makeHarness();
    h.lk.failCreateRoom = 3;
    const s = await h.newSession();
    expect(h.lk.rooms.size).toBe(0);
    await h.svc.sessions.consent(s.id, 'alice');
    await h.svc.sessions.issueToken(s.id, 'alice');
    expect(h.lk.rooms.has(s.roomName)).toBe(true);
  });

  it('duplicate device: KICK_OLD allows the new connection; REJECT_NEW refuses while connected', async () => {
    const kick = await makeHarness();
    const s1 = await kick.newSession();
    await kick.consentAndToken(s1);
    await kick.join(s1, 'alice');
    await expect(kick.svc.sessions.issueToken(s1.id, 'alice')).resolves.toBeTruthy();

    const rej = await makeHarness({ DUPLICATE_DEVICE_POLICY: 'REJECT_NEW' });
    const s2 = await rej.newSession();
    await rej.consentAndToken(s2);
    await rej.join(s2, 'alice');
    await rejectsWith(rej.svc.sessions.issueToken(s2.id, 'alice'), 'ALREADY_CONNECTED');
  });

  it('reconnect token during ACTIVE only after a drop', async () => {
    const h = await makeHarness({ DUPLICATE_DEVICE_POLICY: 'REJECT_NEW' });
    const s = await h.startActive();
    await rejectsWith(h.svc.sessions.issueToken(s.id, 'bob'), 'ALREADY_CONNECTED');
    await h.advance(1_000);
    await h.deliver(h.ev('participant_left', { roomName: s.roomName, identity: 'bob', disconnectReason: 'CONNECTION_TIMEOUT' }));
    await expect(h.svc.sessions.issueToken(s.id, 'bob')).resolves.toBeTruthy();
  });

  it('create is idempotent per Idempotency-Key: same key -> same session, one room', async () => {
    const h = await makeHarness();
    const a = await h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'alice', userBId: 'bob', idempotencyKey: 'key-0000001' });
    const b = await h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'alice', userBId: 'bob', idempotencyKey: 'key-0000001' });
    const c = await h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'bob', userBId: 'alice', idempotencyKey: 'key-0000001' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.session.id).toBe(a.session.id);
    expect(c.session.id).toBe(a.session.id);
    expect(h.lk.rooms.size).toBe(1);
    expect(h.sched.pending('no-show')).toHaveLength(1);
  });

  it('same key with a different pair -> 422; double-tap without key -> 409 (user already busy)', async () => {
    const h = await makeHarness();
    await h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'alice', userBId: 'bob', idempotencyKey: 'key-0000001' });
    await rejectsWith(h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'alice', userBId: 'carol', idempotencyKey: 'key-0000001' }), 'IDEMPOTENCY_KEY_REUSED');
    await rejectsWith(h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'alice', userBId: 'carol' }), 'USER_BUSY');
  });

  it('concurrent creates with the same key produce one session', async () => {
    const h = await makeHarness();
    const rs = await Promise.allSettled([1, 2, 3].map(() => h.svc.sessions.create({ requesterId: 'alice', isService: false, userAId: 'alice', userBId: 'bob', idempotencyKey: 'key-0000009' })));
    const ids = new Set(rs.filter((r) => r.status === 'fulfilled').map((r) => (r as any).value.session.id));
    expect(ids.size).toBe(1);
    expect(h.lk.rooms.size).toBe(1);
  });

  it('a user can only create sessions they are part of (services may create any pair)', async () => {
    const h = await makeHarness();
    await rejectsWith(h.svc.sessions.create({ requesterId: 'mallory', isService: false, userAId: 'alice', userBId: 'bob' }), 'FORBIDDEN');
    await expect(h.svc.sessions.create({ requesterId: 'matcher', isService: true, userAId: 'alice', userBId: 'bob' })).resolves.toBeTruthy();
  });

  it('GET session returns server time + startsAt/endsAt for the countdown', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    const v = await h.svc.sessions.get(s.id, 'alice');
    expect(v.serverTime).toBe(h.clock.t);
    expect(v.endsAt! - v.startsAt!).toBe(25_000);
    expect(v.partner.connected).toBe(true);
  });

  it('delete-on-request removes files and marks DELETED (only after the session finished)', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await rejectsWith(h.svc.sessions.deleteRecordings(s.id, 'alice'), 'SESSION_NOT_FINISHED');
    await h.advance(27_000);
    await h.egressEnded(s.id);
    expect(await h.svc.sessions.deleteRecordings(s.id, 'alice')).toBe(2);
    expect(h.storage.files.size).toBe(0);
    await rejectsWith(h.svc.sessions.recordingUrls(s.id, 'alice'), 'RECORDING_NOT_READY');
  });
});

describe('same user on two devices (KICK_OLD)', () => {
  it('the kicked old connection\'s leave event does not end the session', async () => {
    const h = await makeHarness();
    const s = await h.startActive();
    await h.advance(2_000);
    await h.deliver(h.ev('participant_joined', { roomName: s.roomName, identity: 'bob' })); // new device
    await h.advance(100);
    await h.deliver(h.ev('participant_left', { roomName: s.roomName, identity: 'bob', disconnectReason: 'DUPLICATE_IDENTITY' })); // old one evicted
    expect(h.sched.pending('grace')).toHaveLength(0);
    await h.advance(30_000);
    expect((await h.session(s.id)).endReason).toBe('COMPLETED');
    h.expectClean();
  });
});
