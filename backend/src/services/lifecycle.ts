import { computeSessionTimes, bothReadyAt, jobIds } from '../domain/timer.js';
import { transition, transitionFromAny } from '../domain/stateMachine.js';
import type { EndReason } from '../domain/types.js';
import { isPresent, type Participant, type Session } from '../db/repo.js';
import type { Deps } from '../ports/ports.js';
import { errMsg, withRetry } from '../util.js';

/**
 * Session lifecycle. Every handler here is IDEMPOTENT and tolerant of being called late, twice, or concurrently:
 * state changes go through compare-and-set (`transition`), side effects (stop egress, delete room) are idempotent
 * at the LiveKit layer, and "someone else already did it" (applied:false) is treated as success.
 */
export class Lifecycle {
  constructor(private readonly d: Deps) {}

  private log(s: { id: string; roomName: string }, extra: Record<string, unknown> = {}) {
    return this.d.log.child({ sessionId: s.id, roomName: s.roomName, ...extra });
  }

  // ---------------------------------------------------------------- participant signals (from webhooks)

  async onParticipantJoined(s: Session, identity: string, at: Date): Promise<void> {
    if (!this.isMember(s, identity)) return this.log(s).warn({ identity }, 'join from non-member identity ignored');
    await this.markJoined(s, identity, at);
    await this.afterPresenceChange(s.id);
  }

  /**
   * Record a join, and ONLY if the participant is really present afterwards (a delayed, older join must not
   * cancel a legitimate disconnect-grace timer) clear the disconnect marker and cancel the grace job.
   */
  private async markJoined(s: Session, identity: string, at: Date): Promise<void> {
    await this.d.repo.recordJoin(s.id, identity, at);
    const p = await this.d.repo.participant(s.id, identity);
    if (p && isPresent(p)) {
      await this.d.repo.clearDisconnected(s.id, identity);
      await this.d.sched.cancel(jobIds.disconnectGrace(s.id, identity)).catch(() => undefined);
    }
  }

  async onTrackPublished(s: Session, identity: string, source: 'CAMERA' | 'MICROPHONE' | 'OTHER', at: Date): Promise<void> {
    if (!this.isMember(s, identity)) return;
    // Out-of-order safe: a publish implies the participant joined.
    await this.markJoined(s, identity, at);
    const counts = this.d.cfg.session.allowAudioOnly ? source !== 'OTHER' : source === 'CAMERA';
    if (counts) await this.d.repo.recordPublishing(s.id, identity, at);
    await this.afterPresenceChange(s.id);
  }

  async onParticipantLeft(s: Session, identity: string, at: Date, reason?: string): Promise<void> {
    if (!this.isMember(s, identity)) return;
    // Same identity connected from a second device (KICK_OLD): LiveKit evicts the OLD connection and emits a leave
    // for it. The user is still present on the new one, so this is not a disconnect.
    if (reason === 'DUPLICATE_IDENTITY') { this.d.metrics.inc('duplicate_identity_kicks_total'); return; }
    await this.d.repo.recordLeft(s.id, identity, at);
    const fresh = await this.d.repo.get(s.id);
    if (!fresh || fresh.status !== 'ACTIVE') return; // before ACTIVE the no-show timer rules; after, finalize rules.
    const p = await this.d.repo.participant(s.id, identity);
    if (p && isPresent(p)) return; // a newer join already superseded this leave (reordered events)

    if (reason === 'CLIENT_INITIATED') {
      // Explicit leave / closed tab: no point waiting for a grace period.
      await this.beginEnding(s.id, 'USER_LEFT');
      return;
    }
    // Network drop: grace period. Timer KEEPS RUNNING (documented decision).
    await this.d.repo.setDisconnected(s.id, identity, at);
    const graceAt = new Date(this.d.clock.now().getTime() + this.d.cfg.session.reconnectGraceSec * 1000);
    await this.d.sched.schedule('grace', jobIds.disconnectGrace(s.id, identity), graceAt, { sessionId: s.id, userId: identity });
  }

  async onRoomFinished(s: Session): Promise<void> {
    await this.d.repo.markRoomDeleted(s.id);
    const fresh = await this.d.repo.get(s.id);
    // Room vanished under an ACTIVE call (everyone left / emptyTimeout): finish it.
    if (fresh?.status === 'ACTIVE') await this.beginEnding(s.id, 'DISCONNECT_TIMEOUT');
  }

  /** Disconnect-grace job. Ends the call only if the user is STILL absent. */
  async graceExpired(sessionId: string, userId: string): Promise<void> {
    const s = await this.d.repo.get(sessionId);
    if (!s || s.status !== 'ACTIVE') return;
    const p = await this.d.repo.participant(sessionId, userId);
    if (p && isPresent(p)) return; // came back in time
    await this.beginEnding(sessionId, 'DISCONNECT_TIMEOUT');
  }

  private isMember(s: Session, userId: string): boolean { return userId === s.userAId || userId === s.userBId; }

  private async afterPresenceChange(sessionId: string): Promise<void> {
    const s = await this.d.repo.get(sessionId);
    if (!s) return;
    if (s.status === 'CREATED') {
      await transition(this.d.repo, s.id, 'CREATED', 'WAITING'); // first user connected; stale => fine
    }
    await this.tryActivate(sessionId);
  }

  // ---------------------------------------------------------------- activation (the 25 s clock starts here)

  async tryActivate(sessionId: string): Promise<void> {
    const s = await this.d.repo.get(sessionId);
    if (!s || s.status !== 'WAITING') return;
    const ps = await this.d.repo.participants(sessionId);
    const ready = bothReadyAt(ps.map((p) => ({ joinedAt: p.joinedAt, publishingAt: p.publishingAt, leftAt: isPresent(p) ? null : p.leftAt })));
    if (!ready) return;

    const now = this.d.clock.now();
    const t = computeSessionTimes(now, {
      sessionLengthSec: s.sessionLengthSec, endBufferMs: this.d.cfg.session.endBufferMs, hardMaxSec: this.d.cfg.session.hardMaxSec,
    });
    // Both webhooks (joined/published) race here; compare-and-set picks exactly one winner.
    const r = await transition(this.d.repo, s.id, 'WAITING', 'ACTIVE', { bothConnectedAt: ready, startedAt: t.startedAt, endsAt: t.endsAt });
    if (!r.applied) return;
    this.d.metrics.inc('sessions_activated_total');
    this.log(s).info({ startedAt: t.startedAt, endsAt: t.endsAt }, 'session ACTIVE');
    await this.d.sched.cancel(jobIds.noShow(s.id)).catch(() => undefined);
    await this.scheduleActiveJobs(r.session);
    await this.d.sched.enqueue('start-egress', jobIds.startEgress(s.id), { sessionId: s.id });
  }

  /**
   * Durable timers for an ACTIVE session. Deterministic job ids => calling this again (e.g. from the reaper
   * after a crash between the DB commit and scheduling) is a harmless no-op.
   */
  async scheduleActiveJobs(s: Session): Promise<void> {
    if (!s.startedAt) return;
    const t = computeSessionTimes(s.startedAt, {
      sessionLengthSec: s.sessionLengthSec, endBufferMs: this.d.cfg.session.endBufferMs, hardMaxSec: this.d.cfg.session.hardMaxSec,
    });
    // End job fires at endsAt + buffer so the recording covers the full 25 s; clients count down to endsAt.
    await this.d.sched.schedule('end-session', jobIds.endSession(s.id), t.egressStopAt, { sessionId: s.id });
    await this.d.sched.schedule('hard-max', jobIds.hardMax(s.id), t.hardDeadlineAt, { sessionId: s.id });
  }

  // ---------------------------------------------------------------- ending

  /** ACTIVE -> ENDING (only one caller wins), then hand the heavy cleanup to the queue. */
  async beginEnding(sessionId: string, reason: EndReason): Promise<void> {
    const r = await transitionFromAny(this.d.repo, sessionId, ['ACTIVE'], 'ENDING', { endReason: reason });
    const s = r.session;
    if (!s) return;
    if (r.applied) this.log(s).info({ reason }, 'session ENDING');
    // Enqueue whether or not we won: if the winner crashed before enqueueing, this still drives it to the end.
    if (s.status === 'ENDING') await this.d.sched.enqueue('finalize', jobIds.finalize(s.id), { sessionId: s.id });
  }

  /** Timer job at endsAt+buffer. */
  async onEndTimer(sessionId: string): Promise<void> {
    await this.beginEnding(sessionId, 'COMPLETED');
  }

  /** Absolute safety cap. Reaching it while still ACTIVE means something upstream failed: alert. */
  async onHardMax(sessionId: string): Promise<void> {
    const s = await this.d.repo.get(sessionId);
    if (!s) return;
    if (s.status === 'ACTIVE') {
      await this.d.alerts.alert('error', 'hard max duration reached while ACTIVE', { sessionId });
      await this.beginEnding(sessionId, 'SERVER_ERROR');
    } else if (s.status === 'ENDING') {
      await this.d.sched.enqueue('finalize', jobIds.finalize(sessionId), { sessionId });
    }
  }

  /** Step 1 stop egress, step 2 delete room, step 3 ENDED. Each idempotent; thrown errors => queue retries with backoff. */
  async finalize(sessionId: string): Promise<void> {
    const s = await this.d.repo.get(sessionId);
    if (!s) return;
    if (s.status !== 'ENDING') {
      if (s.status === 'ENDED' || s.status === 'NO_SHOW' || s.status === 'FAILED' || s.status === 'CANCELLED') await this.cleanupRoomAndEgress(s);
      return;
    }
    await this.notify(s, 'ENDED');
    await this.cleanupRoomAndEgress(s);
    const r = await transitionFromAny(this.d.repo, s.id, ['ENDING'], 'ENDED', { endedAt: this.d.clock.now() });
    if (r.applied) {
      this.d.metrics.inc('sessions_ended_total');
      this.log(s).info({ reason: s.endReason }, 'session ENDED');
      await this.d.sched.cancel(jobIds.hardMax(s.id)).catch(() => undefined);
      await this.d.sched.cancel(jobIds.endSession(s.id)).catch(() => undefined);
      if (this.d.cfg.recording.mergeTracks && this.d.cfg.recording.mode === 'TRACK') {
        await this.d.sched.schedule('merge-tracks', jobIds.merge(s.id), new Date(this.d.clock.now().getTime() + 15_000), { sessionId: s.id });
      }
    }
  }

  /** Never rely on room deletion alone: stop each egress explicitly first. */
  async cleanupRoomAndEgress(s: Session): Promise<void> {
    const log = this.log(s);
    const recs = await this.d.repo.recordings(s.id);
    for (const r of recs) {
      if (r.egressId && (r.status === 'STARTING' || r.status === 'RECORDING' || r.status === 'PENDING' || r.status === 'FAILED')) {
        await withRetry(() => this.d.lk.stopEgress(r.egressId!), { label: 'stopEgress', sleep: this.d.sleep });
      }
    }
    await this.d.repo.markEgressStopped(s.id);
    await withRetry(() => this.d.lk.deleteRoom(s.roomName), { label: 'deleteRoom', sleep: this.d.sleep });
    await this.d.repo.markRoomDeleted(s.id);
    log.debug('room + egress cleaned');
  }

  // ---------------------------------------------------------------- pre-call terminal states

  async onNoShow(sessionId: string): Promise<void> {
    const r = await transitionFromAny(this.d.repo, sessionId, ['CREATED', 'WAITING'], 'NO_SHOW', {
      endReason: 'NO_SHOW', endedAt: this.d.clock.now(),
    });
    const s = r.session;
    if (!s) return;
    if (r.applied) {
      this.d.metrics.inc('sessions_no_show_total');
      this.log(s).info('NO_SHOW');
      await this.notify(s, 'NO_SHOW');
    }
    if (s.status === 'NO_SHOW') await this.cleanupRoomAndEgress(s);
  }

  /** User left before the call started. */
  async cancel(sessionId: string, reason: 'USER_LEFT' | 'ADMIN' | 'RECORDING_FAILED'): Promise<void> {
    const r = await transitionFromAny(this.d.repo, sessionId, ['CREATED', 'WAITING'], 'CANCELLED', { endReason: reason, endedAt: this.d.clock.now() });
    if (r.session && r.applied) await this.notify(r.session, 'CANCELLED');
    if (r.session?.status === 'CANCELLED') await this.cleanupRoomAndEgress(r.session);
  }

  /** Unrecoverable failure from any non-terminal state. */
  async fail(sessionId: string, reason: 'SERVER_ERROR' | 'RECORDING_FAILED' | 'ADMIN'): Promise<void> {
    const r = await transitionFromAny(this.d.repo, sessionId, ['CREATED', 'WAITING', 'ACTIVE', 'ENDING'], 'FAILED', { endReason: reason, endedAt: this.d.clock.now() });
    if (r.session?.status === 'FAILED') {
      if (r.applied) await this.d.alerts.alert('error', 'session FAILED', { sessionId, reason });
      await this.cleanupRoomAndEgress(r.session);
    }
  }

  /** Best-effort push to anyone still in the room; clients also poll/GET the session so a lost message is harmless. */
  private async notify(s: Session, status: string): Promise<void> {
    try { await withRetry(() => this.d.lk.sendData(s.roomName, { type: 'session_ended', status, endReason: s.endReason }), { label: 'sendData', attempts: 1, timeoutMs: 3000 }); }
    catch (e) { this.log(s).debug({ err: errMsg(e) }, 'notify failed (ignored)'); }
  }

  /** Helper for read paths. */
  static participantView(p: Participant) { return { connected: isPresent(p), consented: !!p.consentAt }; }
}
