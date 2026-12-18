# Web app (Phase 3)

React 19 + TypeScript + `livekit-client` (Vite). Folder: `web/`.

## Run

```bash
cd web && npm install
cp .env.example .env            # VITE_API_URL=http://localhost:3000
npm run dev                     # http://localhost:5173  (camera/mic work on localhost; anything else needs https)
npm test                        # 97 tests
npm run build
# launch link for manual testing (same JWT_SECRET as the backend; sub = user id):
JWT_SECRET=... node scripts/dev-link.mjs <userId> <sessionId>
```
The backend must list the web origin in `CORS_ORIGINS`. Launch parameters live in the URL **hash** (`#session=<uuid>&token=<jwt>&return=<url>`);
the token is moved into `sessionStorage` and removed from the address bar immediately. An embedding app can instead provide
`window.__RECORDER_AUTH__ = { getToken(forceRefresh) }` (also used to refresh on a 401). `return` is only followed for
same-origin URLs or origins in `VITE_RETURN_ORIGINS`; on exit the page also `postMessage`s `{type:'recorderapp:finished', sessionId, outcome}`
to the parent/opener (explicit target origin, never `*`).

## How it is built

```
src/lib/callController.ts   ALL call logic, no React, no browser globals (everything via ports) -> unit-tested with fakes
src/lib/ports.ts            MediaPort / RoomPort / TabGuardPort / Analytics interfaces
src/adapters/               the only code touching livekit-client, getUserMedia, Web Locks, sendBeacon
src/lib/{api,serverClock,env,mediaErrors,outcome,backoff,bootstrap,messages}.ts
src/ui/                     screens + small components; App.tsx = CallHost (StrictMode-safe)
```
Flow: `boot -> lobby (consent + device check) -> connecting -> waiting -> active -> ending -> ended`, plus `unsupported` and `error` (with Try again).

### Decisions worth knowing
| Topic | Decision |
|---|---|
| Who ends the call | **The server.** The client only renders the countdown (`endsAt - serverNow`). At 0 it shows "wrapping up" and stays connected. The real end arrives via the session poll (700 ms-3 s) or LiveKit `ROOM_DELETED`. Safety net: `endsAt + 3 s` -> local disconnect; 8 s later without server confirmation -> result "unconfirmed". |
| Clock | `ServerClock`: NTP-style offset from every poll (lowest-RTT sample wins), applied to the monotonic `performance.now()`. Immune to a wrong or changed device clock; re-measured when the tab becomes visible. |
| Background tab | Rendering uses derived values only, so throttled timers just delay repainting. Visibility change forces an immediate poll. |
| Join | Only from a click (autoplay policy; also makes StrictMode double-mount harmless). Controller is created inside the effect and `dispose()`d on cleanup; after dispose no state is published. |
| Refresh mid-call | Lobby shows "Your call is still running - Rejoin" (needs one click for audio). Consent is not asked twice. |
| Tab close | `pagehide` -> `sendBeacon(/leave)` **only while ACTIVE/ENDING**. Not while waiting/connecting: a refresh in the waiting room would otherwise cancel the session, and the server detects the disconnect anyway. Trade-off: a refresh during the 25 s call ends it (the beacon says "leave"). |
| Duplicate tab | Web Locks (`recorder:session:<id>`; localStorage lease fallback). Other *device*: server kicks the old one (`DUPLICATE_IDENTITY`); we show a final error and do **not** rejoin (no ping-pong) and do not send leave. |
| Reconnect | SDK reconnect first (banner "Reconnecting... the timer keeps running"). If the SDK gives up and the session is live: fresh token, new room, same local tracks. |
| Audio-only | `VITE_ALLOW_AUDIO_ONLY` (default true): camera missing/blocked/in use -> join with mic only, with a notice. No mic -> cannot join. |
| Media | 720p (1280x720@30 ideal), simulcast 720/360/180, adaptiveStream, dynacast, `maintain-framerate`, audio DTX+RED. |
| 401 mid-call | Does not kill the call (media flows, server owns the session); only the lobby reacts. |
| Retries | Token: 3 tries with jittered backoff (not for `TOKEN_LIMIT`), Connect: 2 tries with a **fresh token each**, Rejoin: 2 tries. Server allows 6 tokens per user per session (`TOKEN_MAX_ISSUES`). |

## Edge-case coverage (spec -> where)

| Requirement | Handled by | Test |
|---|---|---|
| Camera/mic denied, blocked, dismissed; fix instructions per browser | `classifyMediaError`, `mediaIssueCopy` | lib + controller + ui |
| Audio-only when camera fails (configurable) | `ensureMedia` | controller + ui |
| No device / in use / unplugged mid-call / `devicechange` | track `ended`, `refreshDevices(true)`, `recoverDevice` (no retry loop) | controller |
| Device selection before joining | `DevicePicker` (lobby + in call) | ui |
| Autoplay | `startAudio()` in the click; "Tap to enable sound" fallback | controller + ui |
| HTTPS / unsupported / in-app browsers / old Safari | `checkEnvironment` | lib + ui |
| Countdown from server `startsAt/endsAt` with offset, waits for server end, local fallback | `ServerClock`, `tick()` | lib + controller |
| Reconnecting/Reconnected/Disconnected + banner, quality badges | room events, `QualityBadge`, `Banner` | controller + ui |
| Close/refresh: beacon leave, rejoin | `onPageHide`, `isRejoin` | controller + ui |
| Background tab | server-derived values, visibility re-poll | controller |
| Duplicate tab / device | `BrowserTabGuard`, `duplicate_identity` | lib + controller + ui |
| StrictMode, cleanup, no state after unmount, no leaks | `CallHost`, `dispose()`, `vi.getTimerCount()===0` assertions | controller + ui |
| Token failure / expiry: backoff, retry button | `connect()` | controller |
| Partner left / never came | outcomes `partner_left`, `partner_connection_lost`, `no_show` | controller + ui |
| Responsive, portrait/landscape, small screens | `styles.css` (dvh-free fixed layout, safe-area insets, `max-height:480px` rules) | **manual** |
| Accessibility | labelled buttons with `aria-pressed`, `role=timer`, live regions (sparse countdown announcements), focus ring | ui (labels) |
| Partner mute/camera state | LiveKit track muted events -> "Partner muted / Camera off" | ui |
| Analytics `join_clicked, permission_denied, connected, partner_joined, session_completed, disconnected, error{code}` | `Analytics` port; sent to `VITE_ANALYTICS_URL` | controller |

## Manual checklist (web) - run on real infra

1. Two browsers (Chrome + Safari), normal session: both see/hear each other, countdown identical (+/-1 s) on both, call ends at ~25 s, recording plays (`docs/RUNBOOK.md` item 1).
2. Only one user opens the link: waiting screen counts down the no-show time, then "partner did not join".
3. Close one tab mid-call: other side sees "partner lost connection", session ends within ~6 s with the right message.
4. Wi-Fi off 3 s (banner, recovers, call continues) and 15 s (ends, "you lost your connection" on the dropped side).
5. Refresh mid-call: lobby offers "Rejoin" (if the beacon did not end it); refresh in the waiting room keeps the session.
6. Same session in a second tab: "open in another tab". On a second device: first device shows "opened on another device".
7. Permissions: block camera/mic in site settings -> instructions shown; block only camera -> audio-only join; unplug camera mid-call -> banner, replug -> recovers.
8. Open the link inside Instagram/WhatsApp -> "open in Chrome/Safari". Open over plain http (not localhost) -> HTTPS message.
9. Throttle network (DevTools "Slow 3G"): quality badge drops, video degrades, audio stays.
10. Put the tab in the background for the whole call, come back: countdown is correct immediately.
11. Phone, portrait and landscape; a 320 px wide viewport; keyboard-only run through lobby -> call -> leave.

## Not covered / known limits

- **Not run against real LiveKit or a real browser in this environment.** `LiveKitRoom`, `BrowserMedia`, `BrowserTabGuard` and the CSS are type-checked and built but have no automated test; everything else runs against fakes (97 tests). Expect small fixes on first contact (e.g. LiveKit option names between SDK versions).
- No microphone level meter in the device check; no speaker (output device) selection.
- Safari/iOS quirks (audio session, autoplay of the remote `<audio>`) are only handled via `startAudio()` + the "enable sound" button.
- Who-caused-it for `USER_LEFT` / `DISCONNECT_TIMEOUT` is inferred on the client (the backend stores one reason); in the rare case both happen the wording may be wrong.
- The bundle is ~830 kB (livekit-client); not code-split.
- The "partner disconnected" banner appears as soon as LiveKit reports them gone; the server still waits its 6 s grace before ending.
- JWT refresh needs the host app (`window.__RECORDER_AUTH__`); standalone, an expired token just shows "sign in again".
