import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from 'pino';
import type { JobName, Scheduler } from '../ports/ports.js';
import { JOB_MAX_ATTEMPTS, type JobRunner } from '../workers/jobs.js';
import { RetryableError, errMsg, systemClock, type Clock } from '../util.js';
import { delayUntil } from '../domain/timer.js';

const QUEUE = 'recorder';

/**
 * Durable scheduler on Redis. Delayed jobs survive process restarts (that is the whole point: the 25 s timer
 * must still fire after a deploy). Deterministic jobIds make scheduling idempotent.
 * NOTE: Redis should have persistence on (AOF) and maxmemory-policy=noeviction.
 */
export class BullScheduler implements Scheduler {
  readonly queue: Queue;
  constructor(connection: ConnectionOptions, private readonly clock: Clock = systemClock) {
    this.queue = new Queue(QUEUE, { connection });
  }
  private opts(jobId: string, delay: number) {
    return {
      jobId, delay, attempts: JOB_MAX_ATTEMPTS, backoff: { type: 'exponential' as const, delay: 1000 },
      removeOnComplete: true, removeOnFail: true, // failed jobs are handled by the dead-letter hook; keeping them would block re-adding the same id
    };
  }
  async schedule(name: JobName, jobId: string, at: Date, data: Record<string, unknown>) {
    await this.queue.add(name, data, this.opts(jobId, delayUntil(at, this.clock.now())));
  }
  async enqueue(name: JobName, jobId: string, data: Record<string, unknown>) {
    await this.queue.add(name, data, this.opts(jobId, 0));
  }
  async cancel(jobId: string) {
    const job = await this.queue.getJob(jobId);
    if (job) await job.remove().catch(() => undefined); // already active/finished: handlers are idempotent anyway
  }
  async close() { await this.queue.close(); }
}

export function startWorker(connection: ConnectionOptions, runner: JobRunner, log: Logger, concurrency = 20): Worker {
  const w = new Worker(QUEUE, async (job) => runner.run(job.name as JobName, job.data), { connection, concurrency });
  w.on('failed', (job, err) => {
    if (!job) return;
    const exhausted = job.attemptsMade >= (job.opts.attempts ?? 1);
    if (err instanceof RetryableError && !exhausted) log.debug({ job: job.name, err: errMsg(err) }, 'job will retry');
    else if (!exhausted) log.warn({ job: job.name, attempt: job.attemptsMade, err: errMsg(err) }, 'job failed, retrying');
    if (exhausted) void runner.onFinalFailure(job.name as JobName, job.data, err);
  });
  w.on('error', (err) => log.error({ err: errMsg(err) }, 'worker error'));
  return w;
}
