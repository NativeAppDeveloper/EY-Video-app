import { createServer } from 'node:http';
import { Redis } from 'ioredis';
import pino from 'pino';
import { loadConfig } from './config/config.js';
import { PgDb } from './db/db.js';
import { SessionRepo } from './db/repo.js';
import { LiveKitClient } from './livekit/client.js';
import { S3Storage } from './storage/s3.js';
import { BullScheduler, startWorker } from './queue/bullmq.js';
import { Metrics, type Deps } from './ports/ports.js';
import { WebhookAlerter } from './alerts.js';
import { buildServices } from './container.js';
import { createApp } from './api/app.js';
import { errMsg, sleep, systemClock } from './util.js';

async function main() {
  const cfg = loadConfig();
  const log = pino({ level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization'] });
  const db = PgDb.fromUrl(cfg.databaseUrl);
  const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const sched = new BullScheduler(redis);
  const d: Deps = {
    cfg, db, repo: new SessionRepo(db, systemClock), lk: new LiveKitClient(cfg), storage: new S3Storage(cfg), sched,
    alerts: new WebhookAlerter(cfg.alertWebhookUrl, log), metrics: new Metrics(), clock: systemClock, log, sleep,
  };
  const svc = buildServices(d);
  const worker = startWorker(redis, svc.runner, log);
  const app = createApp(d, svc, { readiness: { redis: async () => { await redis.ping(); } } });
  const server = createServer(app);
  server.listen(cfg.port, () => log.info({ port: cfg.port }, 'RecorderApp backend listening'));

  // ---- reaper: every REAPER_INTERVAL_SEC, one instance at a time (Redis lock) ----
  const reapTimer = setInterval(async () => {
    try {
      const got = await redis.set('lock:reaper', String(process.pid), 'EX', Math.max(10, cfg.reaper.intervalSec - 5), 'NX');
      if (got !== 'OK') return;
      await svc.reaper.runOnce();
      // Daily report for the previous UTC day, once, shortly after midnight UTC.
      const now = new Date();
      if (now.getUTCHours() === 0 && now.getUTCMinutes() >= 5) {
        const y = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
        const first = await redis.set(`lock:daily:${y.toISOString().slice(0, 10)}`, '1', 'EX', 86_400 * 2, 'NX');
        if (first === 'OK') await svc.reaper.dailyReport(y);
      }
    } catch (e) { log.error({ err: errMsg(e) }, 'reaper tick failed'); }
  }, cfg.reaper.intervalSec * 1000);

  // ---- graceful shutdown: timers are durable in Redis, so we just stop taking work and let another instance continue ----
  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    log.info({ sig }, 'shutting down');
    clearInterval(reapTimer);
    server.close();
    await worker.close(); // waits for in-flight jobs (they are idempotent anyway)
    await sched.close();
    await db.end();
    redis.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => { console.error(e); process.exit(1); });
