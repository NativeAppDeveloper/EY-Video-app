import { z } from 'zod';

const bool = (def: boolean) =>
  z.enum(['true', 'false']).default(def ? 'true' : 'false').transform((v) => v === 'true');
const int = (def: number) => z.coerce.number().int().nonnegative().default(def);
const num = (def: number) => z.coerce.number().nonnegative().default(def);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(3000),
  CORS_ORIGINS: z.string().default('').transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean)),
  TRUST_PROXY_HOPS: int(0),
  JWT_SECRET: z.string().min(16),
  METRICS_TOKEN: z.string().optional(),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),

  LIVEKIT_URL: z.string().min(1),
  LIVEKIT_API_URL: z.string().min(1),
  LIVEKIT_API_KEY: z.string().min(1),
  LIVEKIT_API_SECRET: z.string().min(1),

  SESSION_LENGTH_SEC: int(25),
  SESSION_END_BUFFER_MS: int(1000),
  SESSION_HARD_MAX_SEC: int(45),
  NO_SHOW_TIMEOUT_SEC: int(30),
  RECONNECT_GRACE_SEC: int(6),
  TOKEN_TTL_SEC: int(90),
  TOKEN_MAX_ISSUES: int(6),
  ROOM_EMPTY_TIMEOUT_SEC: int(15),
  ROOM_DEPARTURE_TIMEOUT_SEC: int(10),
  DUPLICATE_DEVICE_POLICY: z.enum(['KICK_OLD', 'REJECT_NEW']).default('KICK_OLD'),
  CONTINUE_ON_RECORDING_FAILURE: bool(false),
  ALLOW_AUDIO_ONLY: bool(true),
  CONSENT_TEXT_VERSION: z.string().default('v1'),

  RECORDING_MODE: z.enum(['TRACK', 'COMPOSITE']).default('TRACK'),
  EGRESS_MAX_DURATION_SEC: int(75),
  EGRESS_START_MAX_ATTEMPTS: int(3),
  RECORDING_RETENTION_DAYS: int(30),
  MERGE_TRACKS_WITH_FFMPEG: bool(false),

  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('ap-south-1'),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().default(''),
  S3_SECRET_KEY: z.string().default(''),
  SIGNED_URL_TTL_SEC: int(120),

  RATE_LIMIT_TOKEN_PER_MIN: int(10),
  RATE_LIMIT_CREATE_PER_MIN: int(20),

  REAPER_INTERVAL_SEC: int(45),
  REAPER_MIN_AGE_SEC: int(60),
  EXPECTED_PARTICIPANT_MIN_PER_SESSION: num(1.0),
  COST_ALERT_MULTIPLIER: num(1.5),
  COST_PER_PARTICIPANT_MIN_USD: num(0),
  COST_PER_EGRESS_MIN_USD: num(0),
  ALERT_WEBHOOK_URL: z.string().optional(),
});

export type RawEnv = Record<string, string | undefined>;

export function loadConfig(env: RawEnv = process.env) {
  const e = schema.parse(env);
  return {
    env: e.NODE_ENV,
    port: e.PORT,
    corsOrigins: e.CORS_ORIGINS,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    jwtSecret: e.JWT_SECRET,
    metricsToken: e.METRICS_TOKEN,
    databaseUrl: e.DATABASE_URL,
    redisUrl: e.REDIS_URL,
    livekit: { url: e.LIVEKIT_URL, apiUrl: e.LIVEKIT_API_URL, apiKey: e.LIVEKIT_API_KEY, apiSecret: e.LIVEKIT_API_SECRET },
    session: {
      lengthSec: e.SESSION_LENGTH_SEC, endBufferMs: e.SESSION_END_BUFFER_MS, hardMaxSec: e.SESSION_HARD_MAX_SEC,
      noShowTimeoutSec: e.NO_SHOW_TIMEOUT_SEC, reconnectGraceSec: e.RECONNECT_GRACE_SEC,
      tokenTtlSec: e.TOKEN_TTL_SEC, tokenMaxIssues: e.TOKEN_MAX_ISSUES,
      roomEmptyTimeoutSec: e.ROOM_EMPTY_TIMEOUT_SEC, roomDepartureTimeoutSec: e.ROOM_DEPARTURE_TIMEOUT_SEC,
      duplicatePolicy: e.DUPLICATE_DEVICE_POLICY, continueOnRecordingFailure: e.CONTINUE_ON_RECORDING_FAILURE,
      allowAudioOnly: e.ALLOW_AUDIO_ONLY, consentTextVersion: e.CONSENT_TEXT_VERSION,
    },
    recording: {
      mode: e.RECORDING_MODE, egressMaxDurationSec: e.EGRESS_MAX_DURATION_SEC, startMaxAttempts: e.EGRESS_START_MAX_ATTEMPTS,
      retentionDays: e.RECORDING_RETENTION_DAYS, mergeTracks: e.MERGE_TRACKS_WITH_FFMPEG,
    },
    s3: {
      endpoint: e.S3_ENDPOINT || undefined, region: e.S3_REGION, bucket: e.S3_BUCKET,
      accessKey: e.S3_ACCESS_KEY, secretKey: e.S3_SECRET_KEY, signedUrlTtlSec: e.SIGNED_URL_TTL_SEC,
    },
    rateLimit: { tokenPerMin: e.RATE_LIMIT_TOKEN_PER_MIN, createPerMin: e.RATE_LIMIT_CREATE_PER_MIN },
    reaper: {
      intervalSec: e.REAPER_INTERVAL_SEC, minAgeSec: e.REAPER_MIN_AGE_SEC,
      expectedParticipantMinPerSession: e.EXPECTED_PARTICIPANT_MIN_PER_SESSION, alertMultiplier: e.COST_ALERT_MULTIPLIER,
      costPerParticipantMinUsd: e.COST_PER_PARTICIPANT_MIN_USD, costPerEgressMinUsd: e.COST_PER_EGRESS_MIN_USD,
    },
    alertWebhookUrl: e.ALERT_WEBHOOK_URL || undefined,
  };
}
export type Config = ReturnType<typeof loadConfig>;
