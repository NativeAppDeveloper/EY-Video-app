import { computeSessionTimes } from '../domain/timer.js';
import { isTerminal } from '../domain/stateMachine.js';
import type { Deps } from '../ports/ports.js';
import { UUID_RE, errMsg } from '../util.js';
import type { Lifecycle } from '../services/lifecycle.js';
import type { RecordingService } from '../services/recording.js';

export interface ReapReport {
  fixedSessions: number; orphanRooms: number; orphanEgress: number; sweptRecordings: number; expiredRecordings: number;
}

/**
 * Cost-leak guard. Runs every REAPER_INTERVAL_SEC (one instance at a time, via a Redis lock in index.ts).
 * It reconciles THREE sources of truth - DB, LiveKit rooms, LiveKit egresses - and repairs any drift.
 * Every action is idempotent, so running it twice (or concurrently with normal handlers) is safe.
 */
export class Reaper {
  private orphanRoomsSinceReport = 0;
  constructor(private readonly d: Deps, private readonly lifecycle: Lifecycle, private readonly recording: RecordingService) {}

  async runOnce(): Promise<ReapReport> {
    const now = this.d.clock.now();
    const rep: ReapReport = { fixedSessions: 0, orphanRooms: 0, orphanEgress: 0, sweptRecordings: 0, expiredRecordings: 0 };
    const step = async (name: string, fn: () => Promise<void>) => {
      try { await fn(); } catch (e) { this.d.log.error({ step: name, err: errMsg(e) }, 'reaper step failed'); } // one failing step must not block the rest
    };

    await step('sessions', async () => { rep.fixedSessions += await this.fixSessions(now); });
    await step('rooms', async () => { rep.orphanRooms = await this.reapRooms(now); });
    await step('egress', async () => { rep.orphanEgress = await this.reapEgress(now); });
    await step('recordings', async () => { rep.sweptRecordings = await this.sweepRecordings(now); });
    await step('retention', async () => { rep.expiredRecordings = await this.expireRecordings(now); });
    await step('metrics', async () => { await this.updateMetrics(now); });

    this.d.metrics.set('reaper_last_run_epoch_ms', now.getTime());
    if (rep.orphanRooms || rep.orphanEgress || rep.fixedSessions) this.d.log.warn(rep, 'reaper repaired drift');
    return rep;
  }

  /** DB-side: sessions that should be over (or whose timers vanished) get driven forward. */
  private async fixSessions(now: Date): Promise<number> {
    let fixed = 0;
    const minAgeMs = this.d.cfg.reaper.minAgeSec * 1000;
    for (const s of await this.d.repo.liveSessions()) {
      if (now.getTime() - s.createdAt.getTime() < minAgeMs) continue;
      if (s.status === 'CREATED' || s.status === 'WAITING') {
        if (now >= s.noShowDeadlineAt) { await this.lifecycle.onNoShow(s.id); fixed++; }
      } else if (s.status === 'ACTIVE' && s.startedAt) {
        const t = computeSessionTimes(s.startedAt, { sessionLengthSec: s.sessionLengthSec, endBufferMs: this.d.cfg.session.endBufferMs, hardMaxSec: this.d.cfg.session.hardMaxSec });
        if (now >= t.hardDeadlineAt) { await this.lifecycle.onHardMax(s.id); fixed++; }
        else if (now.getTime() >= t.egressStopAt.getTime() + 3000) { await this.lifecycle.beginEnding(s.id, 'COMPLETED'); fixed++; } // end timer lost
        else await this.lifecycle.scheduleActiveJobs(s); // re-arm timers (idempotent job ids)
      } else if (s.status === 'ENDING') {
        await this.lifecycle.finalize(s.id); fixed++; // stuck mid-cleanup: resume (each step idempotent)
      }
    }
    for (const s of await this.d.repo.terminalWithOpenRoom(new Date(now.getTime() - 10_000))) {
      await this.lifecycle.cleanupRoomAndEgress(s); fixed++;
    }
    if (fixed) this.d.metrics.inc('reaper_sessions_fixed_total', fixed);
    return fixed;
  }

  /** LiveKit-side: rooms that no live session owns are deleted (they bill per participant-minute). */
  private async reapRooms(now: Date): Promise<number> {
    let n = 0;
    for (const room of await this.d.lk.listRooms()) {
      if (!UUID_RE.test(room.name)) continue; // not ours (shared LiveKit project)
      if (now.getTime() - room.createdAtMs < 30_000) continue; // give create->DB visibility a moment
      const s = await this.d.repo.getByRoom(room.name);
      const orphan = !s || (isTerminal(s.status) && (!s.endedAt || now.getTime() - s.endedAt.getTime() > 10_000));
      if (!orphan) continue;
      await this.d.lk.deleteRoom(room.name);
      if (s) await this.d.repo.markRoomDeleted(s.id);
      n++;
      this.d.log.warn({ roomName: room.name, sessionId: s?.id, participants: room.numParticipants }, 'orphan room deleted');
    }
    if (n) {
      this.d.metrics.inc('orphan_rooms_found_total', n);
      this.orphanRoomsSinceReport += n;
      await this.d.alerts.alert('warn', `reaper deleted ${n} orphan room(s)`, { n });
    }
    return n;
  }

  /** LiveKit-side: running egresses that nothing should be running. */
  private async reapEgress(now: Date): Promise<number> {
    let n = 0;
    const cap = this.d.cfg.recording.egressMaxDurationSec * 1000;
    for (const e of await this.d.lk.listActiveEgress()) {
      if (e.status !== 'ACTIVE' && e.status !== 'STARTING') continue;
      const s = await this.d.repo.getByRoom(e.roomName);
      const tooLong = e.startedAtMs !== undefined && now.getTime() - e.startedAtMs > cap;
      const sessionOver = !s || isTerminal(s.status) || s.status === 'ENDING';
      // For ENDING the normal path is already stopping it; only intervene if clearly stuck.
      const stuckEnding = s?.status === 'ENDING' && (e.startedAtMs === undefined || now.getTime() - e.startedAtMs > 30_000);
      if (tooLong || !s || isTerminal(s.status) || stuckEnding) {
        await this.d.lk.stopEgress(e.egressId);
        n++;
        this.d.log.warn({ egressId: e.egressId, room: e.roomName, sessionId: s?.id, tooLong, sessionOver }, 'orphan egress stopped');
      }
    }
    if (n) { this.d.metrics.inc('orphan_egress_found_total', n); await this.d.alerts.alert('warn', `reaper stopped ${n} orphan egress(es)`, { n }); }
    return n;
  }

  /** Webhook lost? Ask LiveKit directly for recordings that have been in-flight too long. */
  private async sweepRecordings(now: Date): Promise<number> {
    let n = 0;
    for (const r of await this.d.repo.staleRecordings(new Date(now.getTime() - 120_000))) {
      const info = await this.d.lk.getEgress(r.egressId!);
      if (info) await this.recording.applyEgress(info, 120_000);
      else await this.recording.verifyGaveUp(r.id);
      n++;
    }
    return n;
  }

  private async expireRecordings(now: Date): Promise<number> {
    let n = 0;
    for (const r of await this.d.repo.expiredRecordings(now)) {
      if (r.storageKey) await this.d.storage.delete(r.storageKey);
      await this.d.repo.updateRecording(r.id, { status: 'DELETED', deletedAt: now });
      n++;
    }
    return n;
  }

  /** Average minutes per session over the last hour vs. expectation. */
  private async updateMetrics(now: Date): Promise<void> {
    const u = await this.d.repo.usage(new Date(now.getTime() - 3_600_000), now);
    if (u.sessions === 0) return;
    const avgP = u.participantMinutes / u.sessions;
    const avgE = u.egressMinutes / u.sessions;
    this.d.metrics.set('avg_participant_minutes_per_session', avgP);
    this.d.metrics.set('avg_egress_minutes_per_session', avgE);
    const limit = this.d.cfg.reaper.expectedParticipantMinPerSession * this.d.cfg.reaper.alertMultiplier;
    if (u.sessions >= 5 && avgP > limit) {
      await this.d.alerts.alert('error', 'average participant minutes per session above threshold', { avgP, limit, sessions: u.sessions });
    }
  }

  /** Previous-UTC-day rollup; also sent to the alert channel as the daily report. */
  async dailyReport(dayStart: Date): Promise<{ sessions: number; participantMinutes: number; egressMinutes: number; costUsd: number }> {
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const u = await this.d.repo.usage(dayStart, dayEnd);
    const costUsd = u.participantMinutes * this.d.cfg.reaper.costPerParticipantMinUsd + u.egressMinutes * this.d.cfg.reaper.costPerEgressMinUsd;
    await this.d.repo.saveDailyUsage(dayStart, { ...u, orphans: this.orphanRoomsSinceReport, costUsd });
    await this.d.alerts.alert('info', 'daily usage report', {
      day: dayStart.toISOString().slice(0, 10), sessions: u.sessions, participantMinutes: +u.participantMinutes.toFixed(1),
      egressMinutes: +u.egressMinutes.toFixed(1), orphanRooms: this.orphanRoomsSinceReport, estimatedCostUsd: +costUsd.toFixed(2),
    });
    this.orphanRoomsSinceReport = 0;
    return { ...u, costUsd };
  }
}
