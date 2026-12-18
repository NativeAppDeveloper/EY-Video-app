-- TRACK mode now uses participant egress (one MP4 per participant, camera+mic together),
-- so the per-track kinds are unused. They stay in the enum (Postgres cannot drop enum values cheaply).
ALTER TYPE "RecordingKind" ADD VALUE IF NOT EXISTS 'PARTICIPANT';

-- DB-side defaults so raw-SQL writers (the backend uses `pg`, Prisma is used for migrations) need not supply them.
ALTER TABLE "sessions"             ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "session_participants" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "recordings"           ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "sessions"             ALTER COLUMN "updated_at" SET DEFAULT now();
ALTER TABLE "recordings"           ALTER COLUMN "updated_at" SET DEFAULT now();
