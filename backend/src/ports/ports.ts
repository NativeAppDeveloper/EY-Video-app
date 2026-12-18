import type { Logger } from 'pino';
import type { Config } from '../config/config.js';
import type { Clock } from '../util.js';
import type { Db } from '../db/db.js';
import type { SessionRepo } from '../db/repo.js';

// ---------- LiveKit ----------
export type EgressStatusName = 'STARTING' | 'ACTIVE' | 'ENDING' | 'COMPLETE' | 'FAILED' | 'ABORTED' | 'LIMIT_REACHED';

export interface EgressInfoLite {
  egressId: string;
  roomName: string;
  status: EgressStatusName;
  startedAtMs?: number;
  error?: string;
  file?: { filename: string; size: number; durationMs: number };
}

/** Webhook normalised away from SDK/protobuf types. */
export interface LkEvent {
  id: string;
  event: string;
  createdAtMs: number;
  roomName?: string;
  identity?: string;
  trackSource?: 'CAMERA' | 'MICROPHONE' | 'OTHER';
  disconnectReason?: string;
  egress?: EgressInfoLite;
}

export interface LiveKitPort {
  /** Idempotent: returns normally if the room already exists. */
  createRoom(name: string): Promise<void>;
  /** Idempotent: not-found is swallowed. */
  deleteRoom(name: string): Promise<void>;
  listRooms(): Promise<Array<{ name: string; createdAtMs: number; numParticipants: number }>>;
  removeParticipant(room: string, identity: string): Promise<void>;
  sendData(room: string, payload: unknown): Promise<void>;
  startParticipantEgress(room: string, identity: string, filepath: string): Promise<{ egressId: string }>;
  startCompositeEgress(room: string, filepath: string): Promise<{ egressId: string }>;
  /** Idempotent: already-ended / not-found is swallowed. */
  stopEgress(egressId: string): Promise<void>;
  getEgress(egressId: string): Promise<EgressInfoLite | null>;
  listActiveEgress(): Promise<EgressInfoLite[]>;
  createToken(args: { identity: string; room: string; ttlSec: number }): Promise<string>;
  /** Verifies signature; throws if invalid. */
  parseWebhook(rawBody: string, authHeader: string | undefined): Promise<LkEvent>;
  ping(): Promise<void>;
}

// ---------- Storage ----------
export interface StoragePort {
  head(key: string): Promise<{ size: number } | null>;
  signedGetUrl(key: string, ttlSec: number): Promise<string>;
  delete(key: string): Promise<void>;
  download(key: string, destPath: string): Promise<void>;
  upload(srcPath: string, key: string, contentType: string): Promise<void>;
  ping(): Promise<void>;
}

// ---------- Scheduler / queue ----------
export type JobName =
  | 'process-webhook' | 'start-egress' | 'end-session' | 'hard-max' | 'no-show'
  | 'grace' | 'finalize' | 'verify-recording' | 'merge-tracks';

export interface Scheduler {
  /** Durable delayed job. Same jobId twice = no-op (idempotent). */
  schedule(name: JobName, jobId: string, at: Date, data: Record<string, unknown>): Promise<void>;
  /** Run ASAP (still durable + retried). */
  enqueue(name: JobName, jobId: string, data: Record<string, unknown>): Promise<void>;
  cancel(jobId: string): Promise<void>;
}

// ---------- Alerts / metrics ----------
export interface Alerter { alert(level: 'info' | 'warn' | 'error', message: string, ctx?: Record<string, unknown>): Promise<void> }

export class Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();
  inc(name: string, by = 1): void { this.counters.set(name, (this.counters.get(name) ?? 0) + by); }
  set(name: string, v: number): void { this.gauges.set(name, v); }
  get(name: string): number { return this.counters.get(name) ?? this.gauges.get(name) ?? 0; }
  render(): string {
    const lines: string[] = [];
    for (const [k, v] of this.counters) lines.push(`# TYPE ${k} counter`, `${k} ${v}`);
    for (const [k, v] of this.gauges) lines.push(`# TYPE ${k} gauge`, `${k} ${v}`);
    return lines.join('\n') + '\n';
  }
}

// ---------- Dependency bundle ----------
export interface Deps {
  cfg: Config;
  db: Db;
  repo: SessionRepo;
  lk: LiveKitPort;
  storage: StoragePort;
  sched: Scheduler;
  alerts: Alerter;
  metrics: Metrics;
  clock: Clock;
  log: Logger;
  sleep: (ms: number) => Promise<void>;
}
