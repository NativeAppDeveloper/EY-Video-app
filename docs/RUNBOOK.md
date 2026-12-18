# RecorderApp Runbook

## 1. Deploy

**Needs:** Node 20+, PostgreSQL 14+, Redis 6+ (persistence ON: `appendonly yes`, `maxmemory-policy noeviction`),
a LiveKit project (Cloud or self-hosted, with Egress enabled), a PRIVATE S3/R2 bucket.

```bash
cd backend && npm ci
cp ../.env.example .env            # fill in secrets (use a secret manager in prod)
npx prisma migrate deploy          # applies prisma/migrations/*
npm run build && npm start         # or: docker compose up (see docker-compose.yml)
```

1. **LiveKit webhook:** in the LiveKit dashboard add `https://<your-api>/livekit/webhook` (the API key/secret in your
   env sign it; the endpoint rejects anything else with 401). Enable at least: `room_finished`, `participant_joined`,
   `participant_left`, `track_published`, `egress_started`, `egress_updated`, `egress_ended`.
2. **S3 lifecycle rule** (defence in depth for retention; keep days = `RECORDING_RETENTION_DAYS`):
   ```json
   {"Rules":[{"ID":"expire-recordings","Status":"Enabled","Filter":{"Prefix":"sessions/"},"Expiration":{"Days":30},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":2}}]}
   ```
   Bucket must block public access. Recordings are only ever served through `GET /sessions/:id/recording` (signed URL, 120 s).
3. **Scale-out:** run N identical instances behind a load balancer. All timers live in Redis (BullMQ), the reaper runs on
   one instance at a time (Redis lock), so no leader election is needed.
4. **Rolling deploy:** SIGTERM -> server stops accepting, worker finishes in-flight jobs, exits. Pending timers stay in Redis
   and are picked up by the surviving/new instances. Overdue timers fire immediately.

## 2. What to monitor

`GET /metrics` (Prometheus text, header `x-metrics-token` if `METRICS_TOKEN` set). `GET /readyz` checks DB, Redis, LiveKit API, S3.

| Metric | Healthy | Alert when |
|---|---|---|
| `avg_participant_minutes_per_session` | about 0.9 (2 users x ~26 s) | > 1.5x `EXPECTED_PARTICIPANT_MIN_PER_SESSION` (auto-alerts) |
| `avg_egress_minutes_per_session` | about 0.9 (TRACK) / 0.45 (COMPOSITE) | rising trend |
| `orphan_rooms_found_total`, `orphan_egress_found_total` | flat at 0 | any increase = a bug upstream; the reaper already cleaned it |
| `reaper_sessions_fixed_total` | flat | increase = timers/webhooks being lost |
| `jobs_failed_permanently_total` | 0 | any |
| `egress_start_failed_total`, `egress_failed_total`, `recordings_failed_total` | 0 | any |
| `reaper_last_run_epoch_ms` | < 2x `REAPER_INTERVAL_SEC` old | stale = reaper dead |
| `webhooks_duplicate_total` | small | huge = LiveKit retrying because we answer slowly |

Alerts go to `ALERT_WEBHOOK_URL` (Slack/Discord) and the logs (`alert:true`). A daily usage report is sent just after 00:05 UTC
and stored in `daily_usage`. Fill `COST_PER_*` from your LiveKit plan to get the dollar estimate.

All log lines carry `sessionId`, `roomName`, `userId` where known. Search by `sessionId`.

## 3. Debug a stuck session

```sql
-- 1) What state, and since when?
SELECT id, status, end_reason, created_at, started_at, ends_at, ended_at, room_deleted_at, egress_stopped_at
FROM sessions WHERE id = '<id>';
-- 2) Full audit trail (every transition and notable event)
SELECT at, type, from_status, to_status, data FROM session_events WHERE session_id='<id>' ORDER BY id;
-- 3) Participants and recordings
SELECT user_id, consent_at, joined_at, publishing_at, left_at, disconnected_at, token_issued_count FROM session_participants WHERE session_id='<id>';
SELECT id, kind, status, egress_id, storage_key, size_bytes, error, start_attempts FROM recordings WHERE session_id='<id>';
-- 4) All sessions that look stuck right now
SELECT id, status, created_at FROM sessions WHERE status IN ('CREATED','WAITING','ACTIVE','ENDING') AND created_at < now() - interval '2 minutes';
```

| Symptom | Likely cause | Fix |
|---|---|---|
| `CREATED`/`WAITING` after `no_show_deadline_at` | no-show job lost | Reaper fixes within one interval. Manually: run reaper (restart any instance) |
| `ACTIVE` after `ends_at + 4 s` | end job lost | Reaper -> `COMPLETED`. Hard max (45 s) is the final stop |
| `ENDING` for > 1 min | LiveKit API down, finalize retries exhausted | Check LiveKit status; reaper re-runs `finalize` every cycle. Permanent failure -> `FAILED` + alert |
| Room still exists after `ENDED` | `deleteRoom` failed | Reaper deletes it (rooms with no live session, older than 30 s) |
| Recording `STARTING` forever | egress webhook lost | Reaper polls LiveKit after 120 s |
| Recording `UPLOADING` forever | file not in bucket | verify retries ~1 min then `FAILED` + alert. Check egress S3 credentials/bucket policy |
| Recording `FAILED`, error `upload denied` | S3 creds/permissions in LiveKit egress | Fix bucket policy; the 25 s call cannot be re-recorded |
| Lots of `NO_SHOW` | clients slow to reach the call screen | Raise `NO_SHOW_TIMEOUT_SEC` (it counts from session creation) |

Force-end a session manually (idempotent; only valid transitions are accepted):
```sql
-- last resort, then let the reaper clean the room/egress:
UPDATE sessions SET status='FAILED', end_reason='ADMIN', ended_at=now() WHERE id='<id>' AND status IN ('CREATED','WAITING','ACTIVE','ENDING');
```
The reaper then deletes its room and stops its egress (terminal session with `room_deleted_at IS NULL`).

Emergency cost stop: on the LiveKit side delete rooms from the dashboard, then on our side the sessions become
`ENDED/FAILED` through `room_finished` + the reaper. Nothing needs to be restarted.

## 4. Privacy

- Consent is stored per user per session (`consent_at`, `consent_text_version`); tokens are refused without it.
- Retention: `recordings.delete_after` (default 30 days). The reaper deletes expired files and marks rows `DELETED`;
  set the S3 lifecycle rule as a backstop.
- Delete on request: `DELETE /sessions/:id/recording` (participants only, finished sessions only).
- Tell users in the consent text: what is recorded, who can access it, retention period, how to request deletion.
