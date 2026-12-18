import type { Deps, LkEvent } from '../ports/ports.js';
import type { Lifecycle } from './lifecycle.js';
import type { RecordingService } from './recording.js';

/**
 * Applies one (already signature-verified) LiveKit event. The HTTP endpoint only verifies + enqueues (fast 200);
 * this runs in the worker. Safe for duplicates and reordering:
 *  - dedupe by event id (claimWebhook),
 *  - handlers are idempotent and use event timestamps / forward-only updates,
 *  - unknown rooms are logged and ignored.
 */
export class WebhookProcessor {
  constructor(private readonly d: Deps, private readonly lifecycle: Lifecycle, private readonly recording: RecordingService) {}

  async process(ev: LkEvent): Promise<void> {
    const alreadyDone = await this.d.repo.claimWebhook(ev.id, ev.event, ev.roomName);
    if (alreadyDone) { this.d.metrics.inc('webhooks_duplicate_total'); return; }

    const at = new Date(ev.createdAtMs);
    if (ev.event.startsWith('egress_')) {
      if (ev.egress) await this.recording.applyEgress(ev.egress, this.d.clock.now().getTime() - ev.createdAtMs);
    } else if (ev.roomName) {
      const s = await this.d.repo.getByRoom(ev.roomName);
      if (!s) {
        this.d.log.warn({ roomName: ev.roomName, event: ev.event }, 'webhook for unknown room ignored');
      } else {
        const id = ev.identity ?? '';
        switch (ev.event) {
          case 'participant_joined': await this.lifecycle.onParticipantJoined(s, id, at); break;
          case 'track_published': await this.lifecycle.onTrackPublished(s, id, ev.trackSource ?? 'OTHER', at); break;
          case 'participant_left': await this.lifecycle.onParticipantLeft(s, id, at, ev.disconnectReason); break;
          case 'room_finished': await this.lifecycle.onRoomFinished(s); break;
          default: break; // room_started, track_unpublished, ...: nothing to do
        }
      }
    }
    await this.d.repo.markWebhookProcessed(ev.id);
    this.d.metrics.inc('webhooks_processed_total');
  }
}
