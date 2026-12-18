# RecorderApp - Phase 1 Plan

## 1. Folder structure

```
RecorderApp/
├─ .env.example                  every variable explained
├─ docs/PLAN.md                  this file (runbook is added in Phase 2)
├─ backend/                      Node + TypeScript
│  ├─ prisma/
│  │  ├─ schema.prisma
│  │  └─ migrations/0001_init/migration.sql   (+ hand-written constraints)
│  └─ src/
│     ├─ domain/                 PURE logic, no I/O   <- Phase 1 (done, tested)
│     │  ├─ types.ts  stateMachine.ts  timer.ts  memoryStore.ts
│     ├─ config/                 env parsing with zod              (Phase 2)
│     ├─ api/                    REST routes, auth, rate limit     (Phase 2)
│     ├─ livekit/                RoomService, Egress, token, webhook verify (Phase 2)
│     ├─ queue/                  BullMQ: end-session, hard-max, no-show, grace (Phase 2)
│     ├─ workers/                webhook processor, egress verify, ffmpeg merge (Phase 2)
│     ├─ reaper/                 cron: orphan rooms/egress, cost metrics, daily report (Phase 2)
│     └─ storage/                S3/R2 signed URLs + HEAD verification (Phase 2)
├─ web/                          React + livekit-client            (Phase 3)
└─ mobile/                       React Native dev build            (Phase 4)
```

## 2. Architecture

```mermaid
flowchart LR
  subgraph Clients
    W[Web React]
    M[Mobile RN]
  end
  subgraph Backend
    API[REST API]
    WH[Webhook endpoint]
    Q[(Redis / BullMQ)]
    WK[Workers]
    RP[Reaper cron]
  end
  DB[(PostgreSQL)]
  LK[LiveKit Cloud]
  S3[(S3 / R2 private bucket)]

  W & M -- "POST /sessions/:id/token" --> API
  API --> DB
  API -- "create room, mint token" --> LK
  W & M <== "WebRTC media" ==> LK
  LK -- "signed webhooks" --> WH
  WH -- "dedupe, enqueue, 200 fast" --> Q
  Q --> WK
  WK -- "compare-and-set transitions" --> DB
  WK -- "start/stop egress, deleteRoom" --> LK
  LK -- "egress files" --> S3
  WK -- "HEAD object, mark READY" --> S3
  RP -- "list rooms/egress vs DB" --> LK
  RP --> DB
  W & M -- "GET /sessions/:id/recording (signed URL)" --> API
```

### Session lifecycle

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> WAITING: first user connects
  WAITING --> ACTIVE: both joined AND publishing
  ACTIVE --> ENDING: timer / user left / grace expired / hard max
  ENDING --> ENDED: egress stopped, room deleted
  CREATED --> NO_SHOW
  WAITING --> NO_SHOW: partner absent > NO_SHOW_TIMEOUT
  CREATED --> CANCELLED
  WAITING --> CANCELLED
  CREATED --> FAILED
  WAITING --> FAILED
  ACTIVE --> FAILED
  ENDING --> FAILED
```

Why `ACTIVE -> ENDING -> ENDED` and never `ACTIVE -> ENDED`: egress must be stopped explicitly
before the room is deleted. `ENDING` is the durable marker for "cleanup in progress"; if the worker
crashes there, the reaper finds it and resumes the (idempotent) steps.

## 3. Key decisions and assumptions

| Topic | Decision |
|-------|----------|
| Atomic transitions | One `UPDATE ... WHERE id=? AND status=?` per transition (`SessionStore.compareAndSetStatus`). 0 rows = someone else already did it -> handler treats as success. No explicit locks needed. |
| Timer start | When both users are `joined` AND `publishing` (webhooks, evaluated after every participant event by `bothReadyAt`). First CAS `WAITING->ACTIVE` wins; it writes `startedAt/endsAt`. |
| Timer durability | BullMQ delayed jobs with deterministic ids (`end:<id>`, `hardmax:<id>`) -> re-adding is a no-op; restart loses nothing; overdue jobs fire immediately (`delayUntil` >= 0). |
| Reconnect (mid-call drop) | Grace `RECONNECT_GRACE_SEC` (6 s). **Timer keeps running** (server-authoritative, same countdown for both, no billing stretch). Grace expiry -> `ENDING` with `DISCONNECT_TIMEOUT`. |
| Same user, two devices | **KICK_OLD** (default; `REJECT_NEW` available). Identity = user id, so LiveKit itself replaces the old connection. |
| Token reissue | Allowed only while session is `CREATED`/`WAITING` (token expired before join). After ACTIVE, reconnect uses the SDK's own resume, plus one re-issue within the grace window. |
| Egress | TRACK default (one file per participant), COMPOSITE via env. Stop is always explicit at `endsAt + buffer`; `EGRESS_MAX_DURATION_SEC` is the safety cap. |
| Recording failure | `CONTINUE_ON_RECORDING_FAILURE=false` -> if egress cannot start in 3 attempts the ACTIVE session is ended via `ENDING` with reason `RECORDING_FAILED` (ACTIVE cannot jump to CANCELLED). `true` -> call continues unrecorded. |
| TRACK mode | Implemented as **participant egress**: one 720p/30 MP4 per user (camera+mic together) = 2 egress-minutes per session. COMPOSITE = 1 egress. |
| DB access | Runtime uses plain SQL via `pg` behind a tiny `Db` port; Prisma is used for schema + migrations. Tests run the real migrations on an in-process Postgres (PGlite). |
| No-show clock | `NO_SHOW_TIMEOUT_SEC` counts from session creation (when the pair is matched), not from first join. |
| Users | Live in your existing system; we store opaque string ids. Auth = your JWT (Phase 2 middleware). |
| Consent | Stored per user per session (`consent_at`, text version). Token endpoint refuses if missing. |
| One live session per user | Partial unique indexes on `user_a_id` and `user_b_id`. Limit: they do not catch user X as A in one session and as B in another; the create endpoint also checks this inside its transaction (Phase 2). |
| DB as second defence | CHECK constraints (ACTIVE must have times, terminal must have `ended_at`, ENDING/ENDED/NO_SHOW must have reason). Verified against a real Postgres engine (PGlite). |

## 4. What Phase 1 verified

- `npm test`: 22 tests pass. Covers every legal and illegal transition, payload rules, replay idempotency,
  concurrent ACTIVE race, timer-expiry vs user-leave race, no-show from CREATED/WAITING, timer math,
  overdue-timer-after-restart, `bothReadyAt` under any event order.
- `npm run typecheck` clean; `prisma validate` OK.
- Migration SQL executed on Postgres (PGlite): 7 tables created, and the live-session uniqueness and CHECK
  constraints reject bad rows while allowing valid ones.

## 5. Phase 2 (backend) - done

See [API.md](API.md) and [RUNBOOK.md](RUNBOOK.md). Choices taken: Express + zod, JWT HS256 with `sub` = user id
(`role=service` may create sessions for any pair), matched pair supplied by caller.

```
backend/src/
  config/config.ts      zod env parsing
  db/{db,repo}.ts       Db port (pg), SQL repository = SessionStore (atomic compare-and-set)
  ports/ports.ts        LiveKit / Storage / Scheduler / Alerter interfaces + Deps
  livekit/client.ts     the only file that talks to LiveKit (rooms, egress, tokens, webhook verify)
  storage/s3.ts         HEAD / signed URL / delete (S3 or R2)
  queue/bullmq.ts       durable delayed jobs, deterministic job ids, retries with backoff
  services/             lifecycle, recording, sessionService, webhooks, merge(ffmpeg)
  reaper/reaper.ts      DB <-> LiveKit rooms <-> egress reconciliation, cost metrics, daily report
  workers/jobs.ts       job dispatcher + dead-letter handling
  api/app.ts            routes, auth, rate limits, CORS, validation
  index.ts              wiring, reaper loop (Redis lock), graceful shutdown
```

### Verified in Phase 2 (`npm test`, 85 tests, real Postgres engine + fakes for LiveKit/S3/queue)
Happy path with recording READY; no-show (from CREATED and WAITING); reconnect within/after grace; client-initiated leave;
duplicate device; duplicate / reordered / early webhooks; egress start failure (both config modes); egress error;
file missing or zero bytes; timer-vs-leave and simultaneous-join races; hard max; lost timers + restart simulation;
orphan rooms/egress; lost egress webhook; retention; cost alert; idempotent create; auth/consent/token rules;
HTTP layer (401/403/400, CORS, rate limit, sendBeacon leave, webhook signature); **100 concurrent sessions leave 0 rooms, 0 egresses, 0 dangling timers**.

## 6. Not covered / not verified yet

- **Never run against real infrastructure** (no Redis/Postgres/Docker/LiveKit/S3 on the authoring machine): the BullMQ adapter,
  the `pg` pool adapter, `LiveKitClient`, `S3Storage`, the Dockerfile and compose file compile / are reviewed but untested.
  First thing to do with real keys: manual checklist items 1, 5, 7 in the runbook.
- Recording can miss the first ~1-2 s: egress starts after both users are publishing, and the clock starts at the same moment.
  (Fix options if it matters: start egress when both have *joined*, or delay `startedAt` until `egress_started`.)
- ffmpeg merge is implemented and unit-tested only up to the command line; needs both users to have video.
- Auth is a shared-secret HS256 check (no issuer/audience/JWKS). Rate-limit store is per-instance memory.
- Web app: done in Phase 3 (see [WEB.md](WEB.md), incl. its own not-covered list). Mobile app (Phase 4) and the mobile manual test cases are still to do.
- Web recording note: on a refresh during the call the page sends `leave` (beacon), which ends the session; refresh while waiting does not.
- LiveKit cost rates (`COST_PER_*`) are 0 until you fill them in.
