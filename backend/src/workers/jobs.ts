import type { JobName, Deps, LkEvent } from '../ports/ports.js';
import type { Lifecycle } from '../services/lifecycle.js';
import type { RecordingService } from '../services/recording.js';
import type { WebhookProcessor } from '../services/webhooks.js';
import type { MergeService } from '../services/merge.js';
import { errMsg } from '../util.js';

export const JOB_MAX_ATTEMPTS = 6; // with exponential backoff 1s,2s,4s,8s,16s

export interface JobServices {
  lifecycle: Lifecycle; recording: RecordingService; webhooks: WebhookProcessor; merge: MergeService;
}

/** One dispatcher shared by the BullMQ worker and the in-memory test scheduler => tests exercise the real routing. */
export class JobRunner {
  constructor(private readonly d: Deps, private readonly s: JobServices) {}

  async run(name: JobName, data: Record<string, any>): Promise<void> {
    switch (name) {
      case 'process-webhook': return this.s.webhooks.process(data.event as LkEvent);
      case 'start-egress': return this.s.recording.start(data.sessionId);
      case 'end-session': return this.s.lifecycle.onEndTimer(data.sessionId);
      case 'hard-max': return this.s.lifecycle.onHardMax(data.sessionId);
      case 'no-show': return this.s.lifecycle.onNoShow(data.sessionId);
      case 'grace': return this.s.lifecycle.graceExpired(data.sessionId, data.userId);
      case 'finalize': return this.s.lifecycle.finalize(data.sessionId);
      case 'verify-recording': return this.s.recording.verify(data.recordingId);
      case 'merge-tracks': return this.s.merge.merge(data.sessionId);
    }
  }

  /** All retries exhausted: leave the system in a safe, alerted state instead of silently dropping. */
  async onFinalFailure(name: JobName, data: Record<string, any>, err: unknown): Promise<void> {
    this.d.log.error({ job: name, data: name === 'process-webhook' ? { id: data.event?.id } : data, err: errMsg(err) }, 'job failed permanently');
    this.d.metrics.inc('jobs_failed_permanently_total');
    try {
      if (name === 'finalize') await this.s.lifecycle.fail(data.sessionId, 'SERVER_ERROR');
      else if (name === 'verify-recording') await this.s.recording.verifyGaveUp(data.recordingId);
      await this.d.alerts.alert('error', `job ${name} failed permanently`, { name, err: errMsg(err) });
    } catch (e) {
      this.d.log.error({ job: name, err: errMsg(e) }, 'dead-letter handler failed');
    }
  }
}
