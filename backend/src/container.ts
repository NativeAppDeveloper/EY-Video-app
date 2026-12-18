import type { Deps } from './ports/ports.js';
import { Lifecycle } from './services/lifecycle.js';
import { RecordingService } from './services/recording.js';
import { SessionService } from './services/sessionService.js';
import { WebhookProcessor } from './services/webhooks.js';
import { MergeService, type RunFfmpeg } from './services/merge.js';
import { Reaper } from './reaper/reaper.js';
import { JobRunner } from './workers/jobs.js';

/** Wires services from ports. The same wiring is used in production (index.ts) and in tests. */
export function buildServices(d: Deps, ffmpeg?: RunFfmpeg) {
  const lifecycle = new Lifecycle(d);
  const recording = new RecordingService(d, lifecycle);
  const sessions = new SessionService(d, lifecycle);
  const webhooks = new WebhookProcessor(d, lifecycle, recording);
  const merge = new MergeService(d, ffmpeg);
  const reaper = new Reaper(d, lifecycle, recording);
  const runner = new JobRunner(d, { lifecycle, recording, webhooks, merge });
  return { lifecycle, recording, sessions, webhooks, merge, reaper, runner };
}
export type Services = ReturnType<typeof buildServices>;
