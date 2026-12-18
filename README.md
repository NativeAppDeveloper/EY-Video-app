# RecorderApp

1-to-1 video session (25 s of talk time, recorded) on LiveKit. Replaces Agora.

| Phase | Scope | Status |
|-------|-------|--------|
| 1 | Plan, DB schema + migration, state machine, timer math, tests | **done** |
| 2 | Backend: REST API, webhooks, BullMQ timers, reaper, egress, signed URLs | **done** (85 tests) |
| 3 | Web app (React + livekit-client), see [docs/WEB.md](docs/WEB.md) | **done** (97 tests, not yet run in a real browser / on real LiveKit) |
| 4 | React Native app | next |

Read [docs/PLAN.md](docs/PLAN.md) first, then [docs/API.md](docs/API.md) and [docs/RUNBOOK.md](docs/RUNBOOK.md).

```bash
cd backend
npm install
npm test          # 85 tests: state machine, timer, lifecycle, webhooks, reaper, API, 100-session load
npm run typecheck
```

Run locally: `docker compose up -d`, copy `.env.example` to `backend/.env`, `npx prisma migrate deploy`, `npm run dev`.

Web: `cd web && npm install && npm run dev` (needs the backend running; see [docs/WEB.md](docs/WEB.md) for the launch link and manual checklist).

# EY-Video-app
