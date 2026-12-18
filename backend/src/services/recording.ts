import type { Deps, EgressInfoLite } from '../ports/ports.js';
import type { Recording, Session } from '../db/repo.js';
import { jobIds } from '../domain/timer.js';
import { RetryableError, errMsg, withTimeout } from '../util.js';
import type { Lifecycle } from './lifecycle.js';

/** Egress start/stop bookkeeping, egress webhooks, file verification. */
export class RecordingService {
  constructor(private readonly d: Deps, private readonly lifecycle: Lifecycle) {}

  private keyFor(s: Session, rec: Recording): string { return `sessions/${s.id}/${rec.id}.mp4`; }

  /** Job 'start-egress'. Safe to run twice (rows that already have an egress id are skipped). */
  async start(sessionId: string): Promise<void> {
    const s = await this.d.repo.get(sessionId);
    if (!s || s.status !== 'ACTIVE') return;
    const log = this.d.log.child({ sessionId, roomName: s.roomName });

    const rows: Recording[] = [];
    if (s.recordingMode === 'COMPOSITE') rows.push(await this.d.repo.ensureRecording(s.id, 'COMPOSITE', null));
    else for (const u of [s.userAId, s.userBId]) rows.push(await this.d.repo.ensureRecording(s.id, 'PARTICIPANT', u));

    const results = await Promise.all(rows.map((r) => this.startOne(s, r)));
    if (results.every((x) => x !== 'failed')) return;

    // At least one recording could not be started after all retries.
    this.d.metrics.inc('egress_start_failed_total');
    await this.d.alerts.alert('error', 'egress failed to start', { sessionId });
    await this.d.repo.addEvent(s.id, 'RECORDING_START_FAILED', { continue: this.d.cfg.session.continueOnRecordingFailure });
    if (!this.d.cfg.session.continueOnRecordingFailure) {
      // ACTIVE cannot jump to CANCELLED (state machine), so "cancel" = end now with RECORDING_FAILED.
      await this.lifecycle.beginEnding(s.id, 'RECORDING_FAILED');
    }
  }

  private async startOne(s: Session, rec: Recording): Promise<'ok' | 'failed' | 'aborted'> {
    if (rec.egressId) return 'ok';
    const max = this.d.cfg.recording.startMaxAttempts;
    const key = this.keyFor(s, rec);
    for (let attempt = rec.startAttempts + 1; attempt <= max; attempt++) {
      const cur = await this.d.repo.get(s.id);
      if (!cur || cur.status !== 'ACTIVE') return 'aborted'; // session ended while we were retrying
      await this.d.repo.updateRecording(rec.id, { status: 'STARTING', startAttempts: attempt }, ['PENDING', 'STARTING']);
      try {
        const out = await withTimeout(
          rec.kind === 'COMPOSITE' ? this.d.lk.startCompositeEgress(s.roomName, key) : this.d.lk.startParticipantEgress(s.roomName, rec.userId!, key),
          15_000, 'startEgress');
        await this.d.repo.updateRecording(rec.id, { egressId: out.egressId, storageKey: key });
        // Session may have ended while the request was in flight: stop immediately, never leave it running.
        const after = await this.d.repo.get(s.id);
        if (!after || after.status !== 'ACTIVE') await this.d.lk.stopEgress(out.egressId);
        return 'ok';
      } catch (e) {
        this.d.log.warn({ sessionId: s.id, attempt, err: errMsg(e) }, 'egress start failed');
        await this.d.repo.addEvent(s.id, 'EGRESS_START_RETRY', { recordingId: rec.id, attempt, err: errMsg(e) });
        if (attempt < max) await this.d.sleep(500 * 2 ** (attempt - 1));
      }
    }
    await this.d.repo.updateRecording(rec.id, { status: 'FAILED', error: 'egress could not be started' }, ['PENDING', 'STARTING']);
    return 'failed';
  }

  /**
   * Apply an egress webhook (or a polled EgressInfo from the reaper). Status only moves forward.
   * If the egress id is not in the DB yet (webhook beat our write), throw RetryableError so the queue retries.
   */
  async applyEgress(info: EgressInfoLite, eventAgeMs = 0): Promise<void> {
    const rec = await this.d.repo.recordingByEgress(info.egressId);
    if (!rec) {
      if (eventAgeMs < 60_000) throw new RetryableError(`egress ${info.egressId} not recorded yet`);
      this.d.log.warn({ egressId: info.egressId, room: info.roomName }, 'egress event for unknown egress: ignored');
      return;
    }
    const log = this.d.log.child({ sessionId: rec.sessionId, recordingId: rec.id, egressId: info.egressId });
    switch (info.status) {
      case 'STARTING':
      case 'ACTIVE':
        await this.d.repo.updateRecording(rec.id, { status: 'RECORDING' }, ['PENDING', 'STARTING']);
        break;
      case 'ENDING':
        break;
      case 'COMPLETE': {
        const f = info.file;
        const upd = await this.d.repo.updateRecording(rec.id, {
          status: 'UPLOADING', storageKey: f?.filename || rec.storageKey || undefined,
          sizeBytes: f?.size, durationMs: f?.durationMs,
        }, ['PENDING', 'STARTING', 'RECORDING']);
        if (upd || rec.status === 'UPLOADING') {
          await this.d.sched.enqueue('verify-recording', jobIds.verifyRecording(rec.id), { recordingId: rec.id });
        }
        break;
      }
      case 'FAILED':
      case 'ABORTED':
      case 'LIMIT_REACHED': {
        const upd = await this.d.repo.updateRecording(rec.id, { status: 'FAILED', error: info.error || info.status }, ['PENDING', 'STARTING', 'RECORDING', 'UPLOADING']);
        if (upd) {
          log.error({ status: info.status, error: info.error }, 'egress failed');
          this.d.metrics.inc('egress_failed_total');
          await this.d.alerts.alert('error', 'egress ended with error', { sessionId: rec.sessionId, status: info.status, error: info.error });
        }
        break;
      }
    }
  }

  /** Job 'verify-recording': file must exist in storage with size > 0 before READY. Throws => retried with backoff. */
  async verify(recordingId: string): Promise<void> {
    const rec = await this.d.repo.recording(recordingId);
    if (!rec || rec.status === 'READY' || rec.status === 'FAILED' || rec.status === 'DELETED') return;
    if (!rec.storageKey) throw new RetryableError('no storage key yet');
    const head = await this.d.storage.head(rec.storageKey);
    if (!head || head.size <= 0) throw new RetryableError(`object ${rec.storageKey} missing or empty`);
    const now = this.d.clock.now();
    await this.d.repo.updateRecording(rec.id, {
      status: 'READY', sizeBytes: head.size, verifiedAt: now,
      deleteAfter: new Date(now.getTime() + this.d.cfg.recording.retentionDays * 86_400_000),
    }, ['UPLOADING']);
    this.d.metrics.inc('recordings_ready_total');
  }

  /** Called when verify retries are exhausted. */
  async verifyGaveUp(recordingId: string): Promise<void> {
    const upd = await this.d.repo.updateRecording(recordingId, { status: 'FAILED', error: 'file not found in storage' }, ['UPLOADING', 'RECORDING', 'STARTING']);
    if (upd) {
      this.d.metrics.inc('recordings_failed_total');
      await this.d.alerts.alert('error', 'recording file never appeared in storage', { recordingId, sessionId: upd.sessionId });
    }
  }
}
