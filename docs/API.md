# API (Phase 2)

All endpoints except `/livekit/webhook`, `/healthz`, `/readyz`, `/metrics` require `Authorization: Bearer <JWT>` (HS256, `sub` = user id).

| Endpoint | Notes |
|---|---|
| `POST /sessions` `{userAId,userBId}` | `Idempotency-Key` header (8-128 chars). 201 new, 200 replay, 409 `USER_BUSY`, 422 key reused with different pair. Caller must be one of the two users, or have claim `role=service`. |
| `POST /sessions/:id/consent` | Stores consent time. Required before token. |
| `POST /sessions/:id/token` | 403 not a member / `CONSENT_REQUIRED`; 409 `SESSION_NOT_JOINABLE` / `ALREADY_CONNECTED` (REJECT_NEW); 429 `TOKEN_LIMIT`. Returns `{token,url,expiresAt,leaveToken,session}`. |
| `GET /sessions/:id` | `{status,endReason,serverTime,startsAt,endsAt,noShowDeadlineAt,me,partner}` (epoch ms). Clients compute `offset = serverTime - (clientNow at response)` and count down to `endsAt`. |
| `POST /sessions/:id/leave` | Bearer header, or (sendBeacon) `text/plain` body `{"leaveToken":"..."}`. Idempotent. |
| `GET /sessions/:id/recording` | 404 `RECORDING_NOT_READY`; else signed URLs (120 s). |
| `DELETE /sessions/:id/recording` | Delete on request (finished sessions). |
| `POST /livekit/webhook` | Signature verified, enqueued, 200. |

Error shape: `{ "error": { "code": "...", "message": "..." } }`.
