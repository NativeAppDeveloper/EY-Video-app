import type { Db } from './db.js';
import type { SessionPatch, SessionRow, SessionStatus } from '../domain/types.js';
import type { SessionStore } from '../domain/stateMachine.js';
import { systemClock, type Clock } from '../util.js';

export interface Session extends SessionRow {
  roomName: string;
  userAId: string;
  userBId: string;
  sessionLengthSec: number;
  recordingMode: 'TRACK' | 'COMPOSITE';
  noShowDeadlineAt: Date;
  roomDeletedAt: Date | null;
  egressStoppedAt: Date | null;
}

export interface Participant {
  sessionId: string;
  userId: string;
  consentAt: Date | null;
  tokenIssuedCount: number;
  joinedAt: Date | null;
  publishingAt: Date | null;
  leftAt: Date | null;
  disconnectedAt: Date | null;
}

export type RecordingStatus = 'PENDING' | 'STARTING' | 'RECORDING' | 'UPLOADING' | 'READY' | 'FAILED' | 'DELETED';
export type RecordingKind = 'PARTICIPANT' | 'COMPOSITE' | 'MERGED';

export interface Recording {
  id: string;
  sessionId: string;
  kind: RecordingKind;
  userId: string | null;
  status: RecordingStatus;
  egressId: string | null;
  startAttempts: number;
  storageKey: string | null;
  sizeBytes: number | null;
  durationMs: number | null;
  error: string | null;
  verifiedAt: Date | null;
  deleteAfter: Date | null;
  deletedAt: Date | null;
}

/** Presence rule: joined and not (left at/after join). Uses event timestamps, so out-of-order webhooks cannot flip it. */
export const isPresent = (p: Pick<Participant, 'joinedAt' | 'leftAt'>): boolean =>
  !!p.joinedAt && (!p.leftAt || p.joinedAt.getTime() >= p.leftAt.getTime());

const SESSION_PATCH_COLS: Record<keyof SessionPatch, string> = {
  endReason: 'end_reason', bothConnectedAt: 'both_connected_at', startedAt: 'started_at', endsAt: 'ends_at', endedAt: 'ended_at',
};

const mapSession = (r: any): Session => ({
  id: r.id, status: r.status, endReason: r.end_reason, version: r.version, createdAt: r.created_at,
  bothConnectedAt: r.both_connected_at, startedAt: r.started_at, endsAt: r.ends_at, endedAt: r.ended_at,
  roomName: r.room_name, userAId: r.user_a_id, userBId: r.user_b_id, sessionLengthSec: r.session_length_sec,
  recordingMode: r.recording_mode, noShowDeadlineAt: r.no_show_deadline_at, roomDeletedAt: r.room_deleted_at,
  egressStoppedAt: r.egress_stopped_at,
});
const mapParticipant = (r: any): Participant => ({
  sessionId: r.session_id, userId: r.user_id, consentAt: r.consent_at, tokenIssuedCount: r.token_issued_count,
  joinedAt: r.joined_at, publishingAt: r.publishing_at, leftAt: r.left_at, disconnectedAt: r.disconnected_at,
});
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const mapRecording = (r: any): Recording => ({
  id: r.id, sessionId: r.session_id, kind: r.kind, userId: r.user_id, status: r.status, egressId: r.egress_id,
  startAttempts: r.start_attempts, storageKey: r.storage_key, sizeBytes: num(r.size_bytes), durationMs: num(r.duration_ms),
  error: r.error, verifiedAt: r.verified_at, deleteAfter: r.delete_after, deletedAt: r.deleted_at,
});

export class UniqueViolation extends Error {}
const isUnique = (e: any): boolean => e?.code === '23505' || /duplicate key|unique constraint/i.test(String(e?.message));

export class SessionRepo implements SessionStore<Session> {
  /** All timestamps come from the injected clock (not the DB's now()) so app time is the single source of truth. */
  constructor(private readonly db: Db, private readonly clock: Clock = systemClock) {}

  // ----- sessions -----
  async get(id: string): Promise<Session | null> {
    const rows = await this.db.query('SELECT * FROM sessions WHERE id = $1', [id]);
    return rows[0] ? mapSession(rows[0]) : null;
  }
  async getByRoom(roomName: string): Promise<Session | null> {
    const rows = await this.db.query('SELECT * FROM sessions WHERE room_name = $1', [roomName]);
    return rows[0] ? mapSession(rows[0]) : null;
  }

  /**
   * THE atomic transition: UPDATE ... WHERE id AND status=from. 0 rows => someone else won => null.
   * The audit event is written in the same transaction.
   */
  async compareAndSetStatus(id: string, from: SessionStatus, to: SessionStatus, patch: SessionPatch): Promise<Session | null> {
    return this.db.tx(async (tx) => {
      const params: unknown[] = [to, this.clock.now()];
      const sets = ['status = $1', 'version = version + 1', 'updated_at = $2'];
      for (const [k, col] of Object.entries(SESSION_PATCH_COLS)) {
        const v = (patch as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
      }
      params.push(id, from);
      const rows = await tx.query(
        `UPDATE sessions SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND status = $${params.length} RETURNING *`,
        params,
      );
      if (!rows[0]) return null;
      await tx.query(
        `INSERT INTO session_events (session_id, type, from_status, to_status, data) VALUES ($1,'TRANSITION',$2,$3,$4::jsonb)`,
        [id, from, to, JSON.stringify({ endReason: patch.endReason ?? null })],
      );
      return mapSession(rows[0]);
    });
  }

  async addEvent(sessionId: string, type: string, data: unknown = {}): Promise<void> {
    await this.db.query(`INSERT INTO session_events (session_id, type, data) VALUES ($1,$2,$3::jsonb)`, [sessionId, type, JSON.stringify(data)]);
  }
  async events(sessionId: string): Promise<Array<{ type: string; fromStatus: string | null; toStatus: string | null; data: any }>> {
    const rows = await this.db.query('SELECT * FROM session_events WHERE session_id=$1 ORDER BY id', [sessionId]);
    return rows.map((r: any) => ({ type: r.type, fromStatus: r.from_status, toStatus: r.to_status, data: r.data }));
  }

  async markRoomDeleted(id: string): Promise<void> {
    await this.db.query('UPDATE sessions SET room_deleted_at = COALESCE(room_deleted_at, $2), updated_at = $2 WHERE id=$1', [id, this.clock.now()]);
  }
  async markEgressStopped(id: string): Promise<void> {
    await this.db.query('UPDATE sessions SET egress_stopped_at = COALESCE(egress_stopped_at, $2), updated_at = $2 WHERE id=$1', [id, this.clock.now()]);
  }

  /** Create session + both participants (+ idempotency record) in ONE transaction. */
  async createSession(args: {
    roomName: string; userAId: string; userBId: string; lengthSec: number; mode: 'TRACK' | 'COMPOSITE'; noShowDeadlineAt: Date;
    idempotency?: { userId: string; key: string; requestHash: string };
  }): Promise<{ session: Session; created: boolean }> {
    try {
      return await this.db.tx(async (tx) => {
        if (args.idempotency) {
          const { userId, key, requestHash } = args.idempotency;
          const ins = await tx.query(
            `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`,
            [userId, key, requestHash],
          );
          if (!ins[0]) {
            const ex = await tx.query('SELECT request_hash, session_id FROM idempotency_keys WHERE user_id=$1 AND key=$2', [userId, key]);
            const row = ex[0];
            if (!row) throw new IdempotencyMismatch();
            if (row.request_hash !== requestHash) throw new IdempotencyMismatch();
            const s = row.session_id ? await new SessionRepo(tx, this.clock).get(row.session_id) : null;
            if (!s) throw new IdempotencyMismatch(); // key reserved but no session: treat as conflict, caller retries with new key
            return { session: s, created: false };
          }
        }
        const rows = await tx.query(
          `INSERT INTO sessions (room_name, user_a_id, user_b_id, session_length_sec, recording_mode, no_show_deadline_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`,
          [args.roomName, args.userAId, args.userBId, args.lengthSec, args.mode, args.noShowDeadlineAt, this.clock.now()],
        );
        const session = mapSession(rows[0]);
        for (const u of [args.userAId, args.userBId]) {
          await tx.query('INSERT INTO session_participants (session_id, user_id) VALUES ($1,$2)', [session.id, u]);
        }
        if (args.idempotency) {
          await tx.query('UPDATE idempotency_keys SET session_id=$3 WHERE user_id=$1 AND key=$2', [args.idempotency.userId, args.idempotency.key, session.id]);
        }
        await tx.query(`INSERT INTO session_events (session_id, type) VALUES ($1,'CREATED')`, [session.id]);
        return { session, created: true };
      });
    } catch (e) {
      if (isUnique(e)) throw new UniqueViolation('user already has a live session');
      throw e;
    }
  }

  // ----- participants -----
  async participants(sessionId: string): Promise<Participant[]> {
    return (await this.db.query('SELECT * FROM session_participants WHERE session_id=$1 ORDER BY user_id', [sessionId])).map(mapParticipant);
  }
  async participant(sessionId: string, userId: string): Promise<Participant | null> {
    const r = await this.db.query('SELECT * FROM session_participants WHERE session_id=$1 AND user_id=$2', [sessionId, userId]);
    return r[0] ? mapParticipant(r[0]) : null;
  }
  async recordConsent(sessionId: string, userId: string, textVersion: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE session_participants SET consent_at = COALESCE(consent_at, $3), consent_text_version = COALESCE(consent_text_version, $4)
       WHERE session_id=$1 AND user_id=$2`, [sessionId, userId, at, textVersion]);
  }
  /** Increments atomically only while under the cap => the cap cannot be raced past. */
  async incrementTokenIssued(sessionId: string, userId: string, cap: number, at: Date): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE session_participants SET token_issued_count = token_issued_count + 1, last_token_at = $4
       WHERE session_id=$1 AND user_id=$2 AND token_issued_count < $3 RETURNING 1`, [sessionId, userId, cap, at]);
    return r.length > 0;
  }
  // Timestamps only ever move forward (GREATEST) so duplicate / reordered events are harmless.
  async recordJoin(sessionId: string, userId: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE session_participants SET joined_at = GREATEST(COALESCE(joined_at,$3),$3)
       WHERE session_id=$1 AND user_id=$2`, [sessionId, userId, at]);
  }
  async recordPublishing(sessionId: string, userId: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE session_participants SET publishing_at = GREATEST(COALESCE(publishing_at,$3),$3) WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId, at]);
  }
  async recordLeft(sessionId: string, userId: string, at: Date): Promise<void> {
    await this.db.query(
      `UPDATE session_participants SET left_at = GREATEST(COALESCE(left_at,$3),$3) WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId, at]);
  }
  async clearDisconnected(sessionId: string, userId: string): Promise<void> {
    await this.db.query('UPDATE session_participants SET disconnected_at = NULL WHERE session_id=$1 AND user_id=$2', [sessionId, userId]);
  }
  async setDisconnected(sessionId: string, userId: string, at: Date): Promise<void> {
    await this.db.query('UPDATE session_participants SET disconnected_at = $3 WHERE session_id=$1 AND user_id=$2', [sessionId, userId, at]);
  }

  // ----- recordings -----
  async ensureRecording(sessionId: string, kind: RecordingKind, userId: string | null): Promise<Recording> {
    await this.db.query(
      `INSERT INTO recordings (session_id, kind, user_id) VALUES ($1,$2,$3)
       ON CONFLICT ("session_id","kind",(COALESCE("user_id",''))) DO NOTHING`, [sessionId, kind, userId]);
    const r = await this.db.query(
      `SELECT * FROM recordings WHERE session_id=$1 AND kind=$2 AND COALESCE(user_id,'')=COALESCE($3,'')`, [sessionId, kind, userId]);
    return mapRecording(r[0]);
  }
  async recordings(sessionId: string): Promise<Recording[]> {
    return (await this.db.query('SELECT * FROM recordings WHERE session_id=$1 ORDER BY created_at, id', [sessionId])).map(mapRecording);
  }
  async recording(id: string): Promise<Recording | null> {
    const r = await this.db.query('SELECT * FROM recordings WHERE id=$1', [id]);
    return r[0] ? mapRecording(r[0]) : null;
  }
  async recordingByEgress(egressId: string): Promise<Recording | null> {
    const r = await this.db.query('SELECT * FROM recordings WHERE egress_id=$1', [egressId]);
    return r[0] ? mapRecording(r[0]) : null;
  }
  /** Conditional update: only applies if current status is in `fromStatuses` (status never regresses). */
  async updateRecording(
    id: string,
    patch: Partial<{ status: RecordingStatus; egressId: string; startAttempts: number; storageKey: string; sizeBytes: number;
      durationMs: number; error: string | null; verifiedAt: Date; deleteAfter: Date; deletedAt: Date }>,
    fromStatuses?: RecordingStatus[],
  ): Promise<Recording | null> {
    const cols: Record<string, string> = {
      status: 'status', egressId: 'egress_id', startAttempts: 'start_attempts', storageKey: 'storage_key', sizeBytes: 'size_bytes',
      durationMs: 'duration_ms', error: 'error', verifiedAt: 'verified_at', deleteAfter: 'delete_after', deletedAt: 'deleted_at',
    };
    const params: unknown[] = [this.clock.now()];
    const sets = ['updated_at = $1'];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      params.push(v);
      sets.push(`${cols[k]} = $${params.length}`);
    }
    params.push(id);
    let where = `id = $${params.length}`;
    if (fromStatuses) { params.push(fromStatuses); where += ` AND status::text = ANY($${params.length}::text[])`; }
    const r = await this.db.query(`UPDATE recordings SET ${sets.join(', ')} WHERE ${where} RETURNING *`, params);
    return r[0] ? mapRecording(r[0]) : null;
  }

  // ----- webhooks -----
  /** Returns true if this event was already fully processed. Otherwise registers/keeps the row so it can be (re)processed. */
  async claimWebhook(id: string, event: string, roomName: string | undefined): Promise<boolean> {
    const r = await this.db.query(
      `INSERT INTO webhook_events (id, event, room_name) VALUES ($1,$2,$3)
       ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id RETURNING processed_at`, [id, event, roomName ?? null]);
    return r[0]?.processed_at != null;
  }
  async markWebhookProcessed(id: string): Promise<void> {
    await this.db.query('UPDATE webhook_events SET processed_at = $2 WHERE id=$1', [id, this.clock.now()]);
  }

  // ----- reaper / reporting queries -----
  async liveSessions(): Promise<Session[]> {
    return (await this.db.query(`SELECT * FROM sessions WHERE status IN ('CREATED','WAITING','ACTIVE','ENDING')`)).map(mapSession);
  }
  async terminalWithOpenRoom(olderThan: Date): Promise<Session[]> {
    return (await this.db.query(
      `SELECT * FROM sessions WHERE status IN ('ENDED','NO_SHOW','FAILED','CANCELLED') AND room_deleted_at IS NULL AND ended_at < $1`, [olderThan],
    )).map(mapSession);
  }
  async staleRecordings(olderThan: Date): Promise<Recording[]> {
    return (await this.db.query(
      `SELECT * FROM recordings WHERE status IN ('STARTING','RECORDING','UPLOADING') AND egress_id IS NOT NULL AND updated_at < $1`, [olderThan],
    )).map(mapRecording);
  }
  async expiredRecordings(now: Date): Promise<Recording[]> {
    return (await this.db.query(
      `SELECT * FROM recordings WHERE delete_after < $1 AND deleted_at IS NULL AND status IN ('READY','FAILED')`, [now])).map(mapRecording);
  }

  /** Usage between [from, to): sessions that ended in the window. Participant minutes are capped at ended_at. */
  async usage(from: Date, to: Date): Promise<{ sessions: number; participantMinutes: number; egressMinutes: number }> {
    const s = await this.db.query(
      `SELECT count(*)::int AS n FROM sessions WHERE ended_at >= $1 AND ended_at < $2 AND started_at IS NOT NULL`, [from, to]);
    const p = await this.db.query(
      `SELECT COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (LEAST(COALESCE(sp.left_at, s.ended_at), s.ended_at) - sp.joined_at)))),0)/60.0 AS m
       FROM session_participants sp JOIN sessions s ON s.id = sp.session_id
       WHERE s.ended_at >= $1 AND s.ended_at < $2 AND sp.joined_at IS NOT NULL`, [from, to]);
    const e = await this.db.query(
      `SELECT COALESCE(SUM(r.duration_ms),0)/60000.0 AS m FROM recordings r JOIN sessions s ON s.id=r.session_id
       WHERE s.ended_at >= $1 AND s.ended_at < $2`, [from, to]);
    return { sessions: Number(s[0]?.n ?? 0), participantMinutes: Number(p[0]?.m ?? 0), egressMinutes: Number(e[0]?.m ?? 0) };
  }
  async saveDailyUsage(day: Date, u: { sessions: number; participantMinutes: number; egressMinutes: number; orphans: number; costUsd: number }): Promise<void> {
    await this.db.query(
      `INSERT INTO daily_usage (day, sessions, participant_minutes, egress_minutes, orphan_rooms_found, estimated_cost_usd)
       VALUES ($1::date,$2,$3,$4,$5,$6)
       ON CONFLICT (day) DO UPDATE SET sessions=EXCLUDED.sessions, participant_minutes=EXCLUDED.participant_minutes,
         egress_minutes=EXCLUDED.egress_minutes, orphan_rooms_found=EXCLUDED.orphan_rooms_found, estimated_cost_usd=EXCLUDED.estimated_cost_usd`,
      [day, u.sessions, u.participantMinutes, u.egressMinutes, u.orphans, u.costUsd]);
  }
}

export class IdempotencyMismatch extends Error {}
