import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Deps } from '../ports/ports.js';
import { IdempotencyMismatch, isPresent, UniqueViolation, type Session } from '../db/repo.js';
import { jobIds } from '../domain/timer.js';
import { AppError, sha256, withRetry } from '../util.js';
import type { Lifecycle } from './lifecycle.js';

export interface SessionView {
  id: string; status: string; endReason: string | null;
  serverTime: number; startsAt: number | null; endsAt: number | null;
  sessionLengthSec: number; noShowDeadlineAt: number;
  me: { connected: boolean; consented: boolean };
  partner: { connected: boolean };
}

export class SessionService {
  constructor(private readonly d: Deps, private readonly lifecycle: Lifecycle) {}

  private isMember(s: Session, u: string): boolean { return u === s.userAId || u === s.userBId; }

  private async mustLoadMember(sessionId: string, userId: string): Promise<Session> {
    const s = await this.d.repo.get(sessionId);
    // Same 403 for "does not exist" and "not yours": do not leak which session ids exist.
    if (!s || !this.isMember(s, userId)) throw new AppError(403, 'FORBIDDEN', 'not a participant of this session');
    return s;
  }

  // ------------------------------------------------------------------ create
  async create(args: { requesterId: string; isService: boolean; userAId: string; userBId: string; idempotencyKey?: string }): Promise<{ session: Session; created: boolean }> {
    const { userAId, userBId } = args;
    if (userAId === userBId) throw new AppError(400, 'INVALID_PAIR', 'users must differ');
    if (!args.isService && args.requesterId !== userAId && args.requesterId !== userBId) {
      throw new AppError(403, 'FORBIDDEN', 'cannot create a session for other users');
    }
    const now = this.d.clock.now();
    let out;
    try {
      out = await this.d.repo.createSession({
        roomName: randomUUID(), userAId, userBId, lengthSec: this.d.cfg.session.lengthSec, mode: this.d.cfg.recording.mode,
        noShowDeadlineAt: new Date(now.getTime() + this.d.cfg.session.noShowTimeoutSec * 1000),
        idempotency: args.idempotencyKey
          // Hash on the unordered pair so (A,B) and (B,A) replays match.
          ? { userId: args.requesterId, key: args.idempotencyKey, requestHash: sha256([userAId, userBId].sort().join('|')) }
          : undefined,
      });
    } catch (e) {
      if (e instanceof UniqueViolation) throw new AppError(409, 'USER_BUSY', 'a user already has a live session');
      if (e instanceof IdempotencyMismatch) throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used with a different request');
      throw e;
    }
    if (out.created) {
      // Room is created with safety limits BEFORE anyone can join (LiveKit would otherwise auto-create an unlimited room).
      // Failure here is tolerated: issueToken re-ensures the room, and the reaper cleans up.
      await this.ensureRoom(out.session).catch((e) => this.d.log.warn({ sessionId: out.session.id, err: String(e) }, 'createRoom failed (will retry on token)'));
      await this.d.sched.schedule('no-show', jobIds.noShow(out.session.id), out.session.noShowDeadlineAt, { sessionId: out.session.id });
      this.d.metrics.inc('sessions_created_total');
    }
    return out;
  }

  private ensureRoom(s: Session): Promise<void> {
    return withRetry(() => this.d.lk.createRoom(s.roomName), { label: 'createRoom', sleep: this.d.sleep });
  }

  // ------------------------------------------------------------------ consent
  async consent(sessionId: string, userId: string): Promise<void> {
    const s = await this.mustLoadMember(sessionId, userId);
    if (['ENDED', 'NO_SHOW', 'FAILED', 'CANCELLED'].includes(s.status)) throw new AppError(409, 'SESSION_CLOSED');
    await this.d.repo.recordConsent(sessionId, userId, this.d.cfg.session.consentTextVersion, this.d.clock.now());
  }

  // ------------------------------------------------------------------ token
  async issueToken(sessionId: string, userId: string): Promise<{ token: string; url: string; expiresAt: number; leaveToken: string; session: SessionView }> {
    const s = await this.mustLoadMember(sessionId, userId);
    const p = await this.d.repo.participant(sessionId, userId);
    if (!p) throw new AppError(403, 'FORBIDDEN');
    if (s.status !== 'CREATED' && s.status !== 'WAITING' && s.status !== 'ACTIVE') throw new AppError(409, 'SESSION_NOT_JOINABLE', `session is ${s.status}`);
    if (!p.consentAt) throw new AppError(403, 'CONSENT_REQUIRED', 'recording consent is required before joining');

    const policy = this.d.cfg.session.duplicatePolicy;
    const connected = isPresent(p);
    if (s.status === 'CREATED' || s.status === 'WAITING') {
      // Token expired before join => reissue allowed here. Duplicate device handling:
      if (connected && policy === 'REJECT_NEW') throw new AppError(409, 'ALREADY_CONNECTED', 'session is open on another device');
      // KICK_OLD: nothing to do; LiveKit replaces the old connection when the same identity joins again.
    } else if (s.status === 'ACTIVE') {
      // Reconnect path: only if this user actually dropped (or policy lets the newest device take over).
      const dropped = !!p.disconnectedAt || !connected;
      if (!dropped && policy === 'REJECT_NEW') throw new AppError(409, 'ALREADY_CONNECTED', 'session is open on another device');
    } else {
      throw new AppError(409, 'SESSION_NOT_JOINABLE', `session is ${s.status}`);
    }

    const now = this.d.clock.now();
    const ok = await this.d.repo.incrementTokenIssued(sessionId, userId, this.d.cfg.session.tokenMaxIssues, now);
    if (!ok) throw new AppError(429, 'TOKEN_LIMIT', 'too many tokens issued for this session');

    await this.ensureRoom(s); // strict here: never hand out a token for a room without limits
    const ttl = this.d.cfg.session.tokenTtlSec;
    const token = await this.d.lk.createToken({ identity: userId, room: s.roomName, ttlSec: ttl });
    const leaveToken = jwt.sign({ sid: sessionId, uid: userId, scope: 'leave' }, this.d.cfg.jwtSecret, { expiresIn: 300 });
    this.d.log.info({ sessionId, roomName: s.roomName, userId }, 'token issued');
    return { token, url: this.d.cfg.livekit.url, expiresAt: now.getTime() + ttl * 1000, leaveToken, session: await this.view(s, userId) };
  }

  // ------------------------------------------------------------------ read
  async get(sessionId: string, userId: string): Promise<SessionView> {
    return this.view(await this.mustLoadMember(sessionId, userId), userId);
  }

  private async view(s: Session, userId: string): Promise<SessionView> {
    const fresh = (await this.d.repo.get(s.id)) ?? s;
    const ps = await this.d.repo.participants(s.id);
    const me = ps.find((p) => p.userId === userId);
    const other = ps.find((p) => p.userId !== userId);
    return {
      id: fresh.id, status: fresh.status, endReason: fresh.endReason,
      serverTime: this.d.clock.now().getTime(),
      startsAt: fresh.startedAt?.getTime() ?? null, endsAt: fresh.endsAt?.getTime() ?? null,
      sessionLengthSec: fresh.sessionLengthSec, noShowDeadlineAt: fresh.noShowDeadlineAt.getTime(),
      me: { connected: me ? isPresent(me) : false, consented: !!me?.consentAt },
      partner: { connected: other ? isPresent(other) : false },
    };
  }

  // ------------------------------------------------------------------ leave
  async leave(sessionId: string, userId: string): Promise<SessionView> {
    const s = await this.mustLoadMember(sessionId, userId);
    if (s.status === 'CREATED' || s.status === 'WAITING') await this.lifecycle.cancel(sessionId, 'USER_LEFT');
    else if (s.status === 'ACTIVE') await this.lifecycle.beginEnding(sessionId, 'USER_LEFT');
    // ENDING / terminal: idempotent no-op.
    return this.view(s, userId);
  }

  // ------------------------------------------------------------------ recordings
  async recordingUrls(sessionId: string, userId: string): Promise<Array<{ id: string; kind: string; url: string; expiresInSec: number; durationMs: number | null; sizeBytes: number | null }>> {
    await this.mustLoadMember(sessionId, userId);
    const recs = (await this.d.repo.recordings(sessionId)).filter((r) => r.status === 'READY' && r.storageKey);
    if (recs.length === 0) throw new AppError(404, 'RECORDING_NOT_READY');
    const ttl = this.d.cfg.s3.signedUrlTtlSec;
    return Promise.all(recs.map(async (r) => ({
      id: r.id, kind: r.kind, url: await this.d.storage.signedGetUrl(r.storageKey!, ttl), expiresInSec: ttl, durationMs: r.durationMs, sizeBytes: r.sizeBytes,
    })));
  }

  /** Delete-on-request (privacy). Removes files from storage then marks rows DELETED. */
  async deleteRecordings(sessionId: string, userId: string): Promise<number> {
    await this.mustLoadMember(sessionId, userId);
    const s = await this.d.repo.get(sessionId);
    if (s && !['ENDED', 'NO_SHOW', 'FAILED', 'CANCELLED'].includes(s.status)) throw new AppError(409, 'SESSION_NOT_FINISHED');
    let n = 0;
    for (const r of await this.d.repo.recordings(sessionId)) {
      if (r.status === 'DELETED') continue;
      if (r.storageKey) await withRetry(() => this.d.storage.delete(r.storageKey!), { label: 'storage.delete', sleep: this.d.sleep });
      await this.d.repo.updateRecording(r.id, { status: 'DELETED', deletedAt: this.d.clock.now() });
      n++;
    }
    return n;
  }
}
