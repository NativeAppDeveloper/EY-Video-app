-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "SessionStatus" AS ENUM ('CREATED', 'WAITING', 'ACTIVE', 'ENDING', 'ENDED', 'NO_SHOW', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "EndReason" AS ENUM ('COMPLETED', 'NO_SHOW', 'USER_LEFT', 'DISCONNECT_TIMEOUT', 'RECORDING_FAILED', 'SERVER_ERROR', 'ADMIN');

-- CreateEnum
CREATE TYPE "RecordingMode" AS ENUM ('TRACK', 'COMPOSITE');

-- CreateEnum
CREATE TYPE "RecordingStatus" AS ENUM ('PENDING', 'STARTING', 'RECORDING', 'UPLOADING', 'READY', 'FAILED', 'DELETED');

-- CreateEnum
CREATE TYPE "RecordingKind" AS ENUM ('COMPOSITE', 'TRACK_VIDEO', 'TRACK_AUDIO', 'MERGED');

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "room_name" TEXT NOT NULL,
    "user_a_id" TEXT NOT NULL,
    "user_b_id" TEXT NOT NULL,
    "status" "SessionStatus" NOT NULL DEFAULT 'CREATED',
    "end_reason" "EndReason",
    "session_length_sec" INTEGER NOT NULL DEFAULT 25,
    "recording_mode" "RecordingMode" NOT NULL DEFAULT 'TRACK',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "both_connected_at" TIMESTAMPTZ(3),
    "started_at" TIMESTAMPTZ(3),
    "ends_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),
    "no_show_deadline_at" TIMESTAMPTZ(3) NOT NULL,
    "room_deleted_at" TIMESTAMPTZ(3),
    "egress_stopped_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_participants" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "consent_at" TIMESTAMPTZ(3),
    "consent_text_version" TEXT,
    "token_issued_count" INTEGER NOT NULL DEFAULT 0,
    "last_token_at" TIMESTAMPTZ(3),
    "joined_at" TIMESTAMPTZ(3),
    "publishing_at" TIMESTAMPTZ(3),
    "left_at" TIMESTAMPTZ(3),
    "disconnected_at" TIMESTAMPTZ(3),

    CONSTRAINT "session_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recordings" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "kind" "RecordingKind" NOT NULL,
    "user_id" TEXT,
    "status" "RecordingStatus" NOT NULL DEFAULT 'PENDING',
    "egress_id" TEXT,
    "start_attempts" INTEGER NOT NULL DEFAULT 0,
    "storage_key" TEXT,
    "size_bytes" BIGINT,
    "duration_ms" BIGINT,
    "error" TEXT,
    "verified_at" TIMESTAMPTZ(3),
    "delete_after" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "recordings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "room_name" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "key" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "session_id" UUID,
    "response_json" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("user_id","key")
);

-- CreateTable
CREATE TABLE "session_events" (
    "id" BIGSERIAL NOT NULL,
    "session_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "from_status" "SessionStatus",
    "to_status" "SessionStatus",
    "data" JSONB,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_usage" (
    "day" DATE NOT NULL,
    "sessions" INTEGER NOT NULL,
    "participant_minutes" DECIMAL(12,2) NOT NULL,
    "egress_minutes" DECIMAL(12,2) NOT NULL,
    "orphan_rooms_found" INTEGER NOT NULL,
    "estimated_cost_usd" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "daily_usage_pkey" PRIMARY KEY ("day")
);

-- CreateIndex
CREATE UNIQUE INDEX "sessions_room_name_key" ON "sessions"("room_name");

-- CreateIndex
CREATE INDEX "sessions_status_created_at_idx" ON "sessions"("status", "created_at");

-- CreateIndex
CREATE INDEX "sessions_user_a_id_idx" ON "sessions"("user_a_id");

-- CreateIndex
CREATE INDEX "sessions_user_b_id_idx" ON "sessions"("user_b_id");

-- CreateIndex
CREATE UNIQUE INDEX "session_participants_session_id_user_id_key" ON "session_participants"("session_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "recordings_egress_id_key" ON "recordings"("egress_id");

-- CreateIndex
CREATE INDEX "recordings_session_id_idx" ON "recordings"("session_id");

-- CreateIndex
CREATE INDEX "recordings_status_idx" ON "recordings"("status");

-- CreateIndex
CREATE INDEX "recordings_delete_after_idx" ON "recordings"("delete_after");

-- CreateIndex
CREATE INDEX "webhook_events_received_at_idx" ON "webhook_events"("received_at");

-- CreateIndex
CREATE INDEX "idempotency_keys_created_at_idx" ON "idempotency_keys"("created_at");

-- CreateIndex
CREATE INDEX "session_events_session_id_at_idx" ON "session_events"("session_id", "at");

-- AddForeignKey
ALTER TABLE "session_participants" ADD CONSTRAINT "session_participants_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_events" ADD CONSTRAINT "session_events_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ===== Hand-written constraints Prisma cannot express =====

-- A 1-to-1 session needs two different users.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_distinct_users" CHECK ("user_a_id" <> "user_b_id");
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_length_positive" CHECK ("session_length_sec" > 0);

-- State/field consistency: enforced in the DB as a second line of defence behind the state machine.
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_has_times"
  CHECK ("status" NOT IN ('ACTIVE','ENDING','ENDED') OR ("started_at" IS NOT NULL AND "ends_at" IS NOT NULL));
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_terminal_has_ended_at"
  CHECK ("status" NOT IN ('ENDED','NO_SHOW','FAILED','CANCELLED') OR "ended_at" IS NOT NULL);
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_reason_when_ending"
  CHECK ("status" NOT IN ('ENDING','ENDED','NO_SHOW') OR "end_reason" IS NOT NULL);

-- One user can be in at most ONE live session at a time (guards double-tap / duplicate matches).
CREATE UNIQUE INDEX "sessions_one_live_per_user_a" ON "sessions" ("user_a_id") WHERE "status" IN ('CREATED','WAITING','ACTIVE','ENDING');
CREATE UNIQUE INDEX "sessions_one_live_per_user_b" ON "sessions" ("user_b_id") WHERE "status" IN ('CREATED','WAITING','ACTIVE','ENDING');

-- Reaper query: "not terminal and old".
CREATE INDEX "sessions_reaper_idx" ON "sessions" ("created_at") WHERE "status" IN ('CREATED','WAITING','ACTIVE','ENDING');

-- At most one recording row per (session, kind, user): makes retry of "create recording rows" idempotent.
CREATE UNIQUE INDEX "recordings_session_kind_user_uq" ON "recordings" ("session_id", "kind", COALESCE("user_id", ''));
