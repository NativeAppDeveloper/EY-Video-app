import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import jwt from 'jsonwebtoken';
import pino from 'pino';
import { expect } from 'vitest';
import { loadConfig } from '../src/config/config.js';
import type { Db } from '../src/db/db.js';
import { SessionRepo, type Session } from '../src/db/repo.js';
import { buildServices } from '../src/container.js';
import { Metrics, type Alerter, type Deps, type EgressInfoLite, type JobName, type LiveKitPort, type LkEvent, type Scheduler, type StoragePort } from '../src/ports/ports.js';
import { JOB_MAX_ATTEMPTS } from '../src/workers/jobs.js';
import type { JobRunner } from '../src/workers/jobs.js';

// ---------------------------------------------------------------- DB: real Postgres engine + the real migrations
class PgliteDb implements Db {
  constructor(private p: any) {}
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> { return (await this.p.query(sql, params)).rows as T[]; }
  async tx<R>(fn: (db: Db) => Promise<R>): Promise<R> {
    if (typeof this.p.transaction !== 'function') return fn(this); // already inside a tx
    return this.p.transaction(async (t: any) => fn(new PgliteDb(t)));
  }
}

// ---------------------------------------------------------------- fake clock
export class FakeClock { constructor(public t = Date.UTC(2026, 0, 1, 12, 0, 0)) {} now() { return new Date(this.t); } }

// ---------------------------------------------------------------- fake storage
export class FakeStorage implements StoragePort {
  files = new Map<string, number>();
  deleted: string[] = [];
  async head(key: string) { const s = this.files.get(key); return s === undefined ? null : { size: s }; }
  async signedGetUrl(key: string, ttl: number) { return `https://signed.example/${key}?ttl=${ttl}`; }
  async delete(key: string) { this.files.delete(key); this.deleted.push(key); }
  async download() {} async upload(_p: string, key: string) { this.files.set(key, 5000); } async ping() {}
}

// ---------------------------------------------------------------- fake LiveKit
interface FakeEgress extends EgressInfoLite { identity?: string; key: string }
export class FakeLiveKit implements LiveKitPort {
  rooms = new Map<string, { createdAtMs: number; numParticipants: number }>();
  egresses = new Map<string, FakeEgress>();
  dataSent: Array<{ room: string; payload: any }> = [];
  failEgressStarts = 0;
  failCreateRoom = 0;
  private n = 0;
  constructor(private clock: FakeClock, private storage: FakeStorage) {}

  async createRoom(name: string) {
    if (this.failCreateRoom > 0) { this.failCreateRoom--; throw new Error('livekit down'); }
    if (!this.rooms.has(name)) this.rooms.set(name, { createdAtMs: this.clock.t, numParticipants: 0 });
  }
  async deleteRoom(name: string) { this.rooms.delete(name); }
  async listRooms() { return [...this.rooms].map(([name, r]) => ({ name, ...r })); }
  async removeParticipant() {}
  async sendData(room: string, payload: unknown) { this.dataSent.push({ room, payload }); }
  private start(room: string, key: string, identity?: string) {
    if (this.failEgressStarts > 0) { this.failEgressStarts--; throw new Error('egress unavailable'); }
    const id = `EG_${++this.n}`;
    this.egresses.set(id, { egressId: id, roomName: room, status: 'ACTIVE', startedAtMs: this.clock.t, identity, key });
    return { egressId: id };
  }
  async startParticipantEgress(room: string, identity: string, key: string) { return this.start(room, key, identity); }
  async startCompositeEgress(room: string, key: string) { return this.start(room, key); }
  async stopEgress(id: string) {
    const e = this.egresses.get(id);
    if (!e || e.status === 'COMPLETE') return;
    e.status = 'COMPLETE';
    e.file = { filename: e.key, size: 123_456, durationMs: Math.max(1000, this.clock.t - (e.startedAtMs ?? this.clock.t)) };
    if (!(this as any).dropFiles) this.storage.files.set(e.key, 123_456); // simulate the upload landing
  }
  async getEgress(id: string) { return this.egresses.get(id) ?? null; }
  async listActiveEgress() { return [...this.egresses.values()].filter((e) => e.status === 'ACTIVE' || e.status === 'STARTING'); }
  async createToken(a: { identity: string; room: string }) { return `tok:${a.identity}:${a.room}`; }
  async parseWebhook(raw: string, auth?: string): Promise<LkEvent> {
    if (auth !== 'valid-signature') throw new Error('invalid signature');
    return JSON.parse(raw) as LkEvent;
  }
  async ping() {}
  activeEgress() { return [...this.egresses.values()].filter((e) => e.status === 'ACTIVE' || e.status === 'STARTING'); }
}

// ---------------------------------------------------------------- in-memory scheduler with the same semantics as BullMQ
interface Job { name: JobName; jobId: string; at: number; data: any; attempts: number }
export class MemoryScheduler implements Scheduler {
  jobs: Job[] = [];
  failed: Array<{ name: JobName; data: any; err: unknown }> = [];
  runner!: JobRunner;
  constructor(private clock: FakeClock) {}
  async schedule(name: JobName, jobId: string, at: Date, data: Record<string, unknown>) {
    if (this.jobs.some((j) => j.jobId === jobId)) return; // same id = no-op, like BullMQ
    this.jobs.push({ name, jobId, at: at.getTime(), data, attempts: 0 });
  }
  async enqueue(name: JobName, jobId: string, data: Record<string, unknown>) { return this.schedule(name, jobId, this.clock.now(), data); }
  async cancel(jobId: string) { this.jobs = this.jobs.filter((j) => j.jobId !== jobId); }
  wipe() { this.jobs = []; } // simulates losing the queue (crash between DB commit and scheduling)
  pending(name?: JobName) { return this.jobs.filter((j) => !name || j.name === name); }

  /** Run every job due at the current fake time (jobs enqueued by jobs included). */
  async drain(): Promise<void> {
    for (let guard = 0; guard < 500; guard++) {
      const job = this.jobs.filter((j) => j.at <= this.clock.t).sort((a, b) => a.at - b.at)[0];
      if (!job) return;
      this.jobs = this.jobs.filter((j) => j !== job);
      try { await this.runner.run(job.name, job.data); }
      catch (err) {
        job.attempts++;
        if (job.attempts >= JOB_MAX_ATTEMPTS) { this.failed.push({ name: job.name, data: job.data, err }); await this.runner.onFinalFailure(job.name, job.data, err); }
        else { job.at = this.clock.t + 1000 * 2 ** (job.attempts - 1); this.jobs.push(job); } // backoff
      }
    }
    throw new Error('scheduler drain did not converge');
  }
  /** Move time forward, firing jobs at their own due times in order. */
  async advance(ms: number): Promise<void> {
    const target = this.clock.t + ms;
    for (;;) {
      await this.drain();
      const next = this.jobs.map((j) => j.at).filter((t) => t <= target).sort((a, b) => a - b)[0];
      if (next === undefined) break;
      this.clock.t = Math.max(this.clock.t, next);
    }
    this.clock.t = target;
    await this.drain();
  }
}

export class RecordingAlerter implements Alerter {
  alerts: Array<{ level: string; message: string; ctx?: unknown }> = [];
  async alert(level: 'info' | 'warn' | 'error', message: string, ctx?: Record<string, unknown>) { this.alerts.push({ level, message, ctx }); }
  has(sub: string) { return this.alerts.some((a) => a.message.includes(sub)); }
}

// ---------------------------------------------------------------- harness
const BASE_ENV = {
  JWT_SECRET: 'x'.repeat(32), DATABASE_URL: 'unused', LIVEKIT_URL: 'wss://lk.test', LIVEKIT_API_URL: 'https://lk.test',
  LIVEKIT_API_KEY: 'key', LIVEKIT_API_SECRET: 'secret', S3_BUCKET: 'bucket', CORS_ORIGINS: 'https://app.test',
};

export async function makeHarness(env: Record<string, string> = {}) {
  const pg = new PGlite();
  const migDir = join(process.cwd(), 'prisma/migrations');
  // Only real migration folders (0001_init, ...): macOS Finder drops .DS_Store files in here, and migration_lock.toml lives here too.
  for (const dir of readdirSync(migDir).filter((n) => /^\d{4}_/.test(n)).sort()) {
    await pg.exec(readFileSync(join(migDir, dir, 'migration.sql'), 'utf8'));
  }
  const db = new PgliteDb(pg);
  const clock = new FakeClock();
  const storage = new FakeStorage();
  const lk = new FakeLiveKit(clock, storage);
  const sched = new MemoryScheduler(clock);
  const alerts = new RecordingAlerter();
  const cfg = loadConfig({ ...BASE_ENV, ...env });
  const d: Deps = {
    cfg, db, repo: new SessionRepo(db, clock), lk, storage, sched, alerts, metrics: new Metrics(), clock,
    log: pino({ level: 'silent' }), sleep: async () => undefined,
  };
  const svc = buildServices(d);
  sched.runner = svc.runner;

  let evN = 0;
  const h = {
    d, svc, lk, storage, sched, alerts, clock, db, cfg,
    drain: () => sched.drain(),
    advance: (ms: number) => sched.advance(ms),
    userJwt: (uid: string, role?: string) => jwt.sign({ sub: uid, ...(role ? { role } : {}) }, cfg.jwtSecret, { algorithm: 'HS256', expiresIn: 600 }),

    ev(event: string, p: Partial<LkEvent> & { at?: number } = {}): LkEvent {
      return { id: `EV_${++evN}`, event, createdAtMs: p.at ?? clock.t, ...p };
    },
    /** Deliver through the real processor (what the queue worker runs). */
    deliver: (e: LkEvent) => svc.webhooks.process(e),

    async newSession(a = 'alice', b = 'bob', key?: string): Promise<Session> {
      const { session } = await svc.sessions.create({ requesterId: a, isService: false, userAId: a, userBId: b, idempotencyKey: key });
      return session;
    },
    async consentAndToken(s: Session, users = [s.userAId, s.userBId]) {
      for (const u of users) { await svc.sessions.consent(s.id, u); await svc.sessions.issueToken(s.id, u); }
    },
    /** participant_joined + camera + mic published, as LiveKit would emit. */
    async join(s: Session, who: string, at?: number) {
      await h.deliver(h.ev('participant_joined', { roomName: s.roomName, identity: who, at }));
      await h.deliver(h.ev('track_published', { roomName: s.roomName, identity: who, trackSource: 'CAMERA', at }));
      await h.deliver(h.ev('track_published', { roomName: s.roomName, identity: who, trackSource: 'MICROPHONE', at }));
    },
    async startActive(a = 'alice', b = 'bob'): Promise<Session> {
      const s = await h.newSession(a, b);
      await h.consentAndToken(s);
      await h.join(s, a); await h.join(s, b);
      await h.drain();
      return (await h.d.repo.get(s.id))!;
    },
    session: async (id: string) => (await h.d.repo.get(id))!,
    /** Simulate LiveKit's egress_ended webhook for every egress of the session. */
    async egressEnded(sessionId: string) {
      for (const r of await h.d.repo.recordings(sessionId)) {
        if (!r.egressId) continue;
        const e = lk.egresses.get(r.egressId)!;
        await h.deliver(h.ev('egress_ended', { roomName: e.roomName, egress: { ...e } }));
      }
      await h.drain();
    },
    /** The rule from the spec: after every test there are zero open rooms and zero running egresses. */
    expectClean() {
      expect([...lk.rooms.keys()]).toEqual([]);
      expect(lk.activeEgress()).toEqual([]);
    },
  };
  return h;
}
export type Harness = Awaited<ReturnType<typeof makeHarness>>;
