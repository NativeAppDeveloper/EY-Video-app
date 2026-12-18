import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/lib/api';
import { domErr, FakeServer, fakeRemote, makeRig, settle, type Rig } from './fakes';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

const toLobby = async (r: Rig) => { await r.ctl.init(); await settle(); };
const join = async (r: Rig) => { r.ctl.setConsent(true); await r.ctl.join(); await settle(); };
/** Both users are in and the server started the 25 s clock; the client learns it through the poll. */
const goActive = async (r: Rig) => { r.srv.startNow(); await settle(2100); };
const state = (r: Rig) => r.ctl.getState();

describe('boot', () => {
  it('unsupported browser: shows the reason and never calls the API', async () => {
    const r = makeRig({ env: { ok: false, reason: 'in_app_browser', app: 'Instagram', browser: 'other' } });
    await toLobby(r);
    expect(state(r).phase).toBe('unsupported');
    expect(r.srv.calls.getSession).toBe(0);
    expect(r.an.events[0]).toMatchObject({ event: 'error', props: { code: 'IN_APP_BROWSER' } });
  });

  it('finished session at load time goes straight to the result, with no timers left behind', async () => {
    const srv = new FakeServer(); srv.end('NO_SHOW', 'NO_SHOW');
    const r = makeRig({ srv });
    await toLobby(r);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'no_show' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('403 is a definite answer (not retried); transient failures are retried then offered a retry button', async () => {
    const a = makeRig(); a.srv.failures.getSession = [new ApiError(403, 'FORBIDDEN')];
    await toLobby(a);
    expect(a.srv.calls.getSession).toBe(1);
    expect(state(a)).toMatchObject({ phase: 'error', error: { code: 'SESSION_FORBIDDEN', retryable: false } });

    const b = makeRig(); b.srv.failures.getSession = [0, 1, 2, 3].map(() => new ApiError(0, 'NETWORK'));
    const p = b.ctl.init(); await settle(10_000); await p;
    expect(state(b)).toMatchObject({ phase: 'error', error: { code: 'NETWORK', retryable: true } });
    await b.ctl.retry(); await settle();
    expect(state(b).phase).toBe('lobby');
  });

  it('refresh mid-call: an ACTIVE session I already consented to is offered as "rejoin" (no second consent)', async () => {
    const srv = new FakeServer(); srv.startNow(); srv.me.consented = true;
    const r = makeRig({ srv });
    await toLobby(r);
    expect(state(r)).toMatchObject({ phase: 'lobby', isRejoin: true });
    await r.ctl.join(); await settle();
    expect(srv.calls.consent).toBe(0);
    expect(r.an.names()).toContain('rejoin_clicked');
    expect(state(r).phase).toBe('active');
  });
});

describe('join flow', () => {
  it('does nothing without consent; with consent: consent -> media -> token -> connect -> publish, waiting for the partner', async () => {
    const r = makeRig(); await toLobby(r);
    await r.ctl.join(); await settle();
    expect(state(r).phase).toBe('lobby');
    expect(r.srv.calls.token).toBe(0);

    await join(r);
    expect(r.srv.calls).toMatchObject({ consent: 1, token: 1 });
    expect(r.room().connectCalls).toEqual([{ url: 'wss://lk.test', token: 'lk-1' }]);
    expect(r.room().published.map((t) => t.kind).sort()).toEqual(['audio', 'video']);
    expect(state(r).phase).toBe('waiting');
    expect(r.an.names()).toEqual(expect.arrayContaining(['join_clicked', 'connected']));
    expect(r.tab.held).toBe(true);
  });

  it('double click / replay joins exactly once', async () => {
    const r = makeRig(); await toLobby(r);
    r.ctl.setConsent(true);
    await Promise.all([r.ctl.join(), r.ctl.join(), r.ctl.join()]); await settle();
    expect(r.rooms).toHaveLength(1);
    expect(r.srv.calls.token).toBe(1);
    expect(r.an.count('join_clicked')).toBe(1);
  });

  it('StrictMode-style mount/unmount/mount: the discarded controller joins nothing and leaves nothing behind', async () => {
    const srv = new FakeServer();
    const a = makeRig({ srv }); void a.ctl.init(); a.ctl.dispose();
    const b = makeRig({ srv }); await toLobby(b); await join(b);
    expect(srv.calls.token).toBe(1);
    expect(a.rooms).toHaveLength(0);
    expect(srv.calls.leave).toBe(0);
  });

  it('duplicate tab: blocked before any consent/token call; works once the other tab is closed', async () => {
    const r = makeRig(); r.tab.free = false; await toLobby(r);
    await join(r);
    expect(state(r)).toMatchObject({ phase: 'lobby', lobbyError: { code: 'DUPLICATE_TAB' } });
    expect(r.srv.calls.consent + r.srv.calls.token).toBe(0);
    r.tab.free = true;
    await r.ctl.join(); await settle();
    expect(state(r).phase).toBe('waiting');
    expect(state(r).lobbyError).toBeNull();
  });

  it('autoplay: startAudio is attempted inside the join click; if the browser still blocks, a button state is exposed', async () => {
    const r = makeRig(); r.onRoom((room) => { room.startAudioError = new Error('NotAllowed'); });
    await toLobby(r); await join(r);
    expect(state(r).audioBlocked).toBe(true);
    r.room().startAudioError = null;
    await r.ctl.enableAudio();
    expect(state(r).audioBlocked).toBe(false);
  });
});

describe('permissions and devices', () => {
  it('both denied/blocked: stays in the lobby with per-device issues, tells analytics, joins nothing', async () => {
    const r = makeRig(); r.media.fail = { microphone: domErr('NotAllowedError'), camera: domErr('NotAllowedError') };
    r.media.permission = { camera: 'denied', microphone: 'denied' };
    await toLobby(r); await join(r);
    expect(state(r).phase).toBe('lobby');
    expect(state(r).issues).toEqual(expect.arrayContaining([{ kind: 'microphone', problem: 'blocked' }, { kind: 'camera', problem: 'blocked' }]));
    expect(r.an.count('permission_denied')).toBe(2);
    expect(r.srv.calls.token).toBe(0);
    expect(r.tab.held).toBe(false);
  });

  it('dismissed prompt can be asked again and then succeeds', async () => {
    const r = makeRig(); r.media.fail = { microphone: domErr('NotAllowedError', 'Permission dismissed'), camera: domErr('NotAllowedError', 'Permission dismissed') };
    await toLobby(r); await join(r);
    expect(state(r).issues[0]?.problem).toBe('dismissed');
    r.media.fail = {};
    await r.ctl.join(); await settle();
    expect(state(r).phase).toBe('waiting');
  });

  it('camera busy/missing: joins audio-only when allowed (and tells the user), refuses when audio-only is disabled', async () => {
    const a = makeRig(); a.media.fail = { camera: domErr('NotReadableError') };
    await toLobby(a); await join(a);
    expect(state(a)).toMatchObject({ phase: 'waiting', audioOnly: true, video: null });
    expect(state(a).issues).toEqual([{ kind: 'camera', problem: 'in_use' }]);
    expect(a.room().published.map((t) => t.kind)).toEqual(['audio']);

    const b = makeRig({ cfg: { allowAudioOnly: false } }); b.media.fail = { camera: domErr('NotFoundError') };
    await toLobby(b); await join(b);
    expect(state(b).phase).toBe('lobby');
    expect(state(b).issues).toEqual([{ kind: 'camera', problem: 'not_found' }]);
    expect(b.srv.calls.token).toBe(0);
  });

  it('no microphone: cannot join even if the camera works', async () => {
    const r = makeRig(); r.media.fail = { microphone: domErr('NotFoundError') };
    await toLobby(r); await join(r);
    expect(state(r).phase).toBe('lobby');
    expect(state(r).issues).toEqual([{ kind: 'microphone', problem: 'not_found' }]);
  });

  it('permissions already granted: the preview starts by itself without a click', async () => {
    const r = makeRig(); r.media.permission = { camera: 'granted', microphone: 'granted' };
    await toLobby(r);
    expect(state(r).audio).not.toBeNull();
    expect(r.media.acquireCalls).toHaveLength(1);
  });

  it('device unplugged mid-call: shown to the user; on devicechange it is recovered once, and a failing recovery does not loop', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    const cam = state(r).video as unknown as import('./fakes').FakeTrack;
    cam.unplug(); await settle();
    expect(state(r).issues).toEqual([{ kind: 'camera', problem: 'unplugged' }]);
    r.media.devices = [...r.media.devices, { deviceId: 'cam2', label: 'Cam 2', kind: 'videoinput' }];
    r.media.fireDeviceChange(); await settle();
    expect(cam.setDeviceCalls).toEqual(['default']);
    expect(state(r).issues).toEqual([]);

    cam.unplug(); cam.setDeviceError = new Error('nope'); await settle();
    r.media.fireDeviceChange(); await settle(5000);
    expect(cam.setDeviceCalls).toHaveLength(2); // exactly one more attempt, no retry storm
    expect(state(r).issues.some((i) => i.kind === 'camera')).toBe(true);
  });

  it('mute / camera toggles go through the track (so the partner is told) and roll back on failure', async () => {
    const r = makeRig(); await toLobby(r); await join(r);
    const mic = state(r).audio as unknown as import('./fakes').FakeTrack;
    await r.ctl.toggleMic();
    expect(mic.muted).toBe(true); expect(state(r).micMuted).toBe(true);
    mic.setMutedError = new Error('x');
    await r.ctl.toggleMic();
    expect(state(r).micMuted).toBe(true); // rolled back to the real state
  });
});

describe('token + connect failures', () => {
  it('transient token errors are retried with backoff', async () => {
    const r = makeRig(); await toLobby(r);
    r.srv.failures.token = [new ApiError(0, 'NETWORK'), new ApiError(503, 'BAD_GATEWAY'), null];
    r.ctl.setConsent(true); const p = r.ctl.join(); await settle(5000); await p;
    expect(r.srv.calls.token).toBe(3);
    expect(state(r).phase).toBe('waiting');
  });

  it('persistent token failure: error screen with retry, camera released, tab lock released; retry then works', async () => {
    const r = makeRig(); await toLobby(r);
    r.srv.failures.token = [0, 1, 2].map(() => new ApiError(0, 'NETWORK'));
    r.ctl.setConsent(true); const p = r.ctl.join(); await settle(5000); await p;
    expect(state(r)).toMatchObject({ phase: 'error', error: { code: 'TOKEN_FAILED', retryable: true } });
    expect(r.media.acquired.every((t) => t.stopped)).toBe(true);
    expect(r.tab.held).toBe(false);
    expect(r.an.events.some((e) => e.event === 'error' && e.props?.code === 'TOKEN_FAILED')).toBe(true);
    await r.ctl.retry(); await settle();
    expect(state(r).phase).toBe('waiting');
  });

  it('token limit is final and is not retried', async () => {
    const r = makeRig(); await toLobby(r);
    r.srv.failures.token = [new ApiError(429, 'TOKEN_LIMIT')];
    await join(r);
    expect(r.srv.calls.token).toBe(1);
    expect(state(r).error).toMatchObject({ code: 'TOKEN_LIMIT', retryable: false });
  });

  it('LiveKit rejects the connection (e.g. expired token): a FRESH token is fetched for the second attempt', async () => {
    const r = makeRig(); await toLobby(r);
    r.onRoom((room) => { if (r.rooms.length === 0) room.connectError = new Error('token expired'); });
    r.ctl.setConsent(true); const p = r.ctl.join(); await settle(3000); await p;
    expect(r.srv.calls.token).toBe(2);
    expect(r.rooms).toHaveLength(2);
    expect(r.rooms[0]!.disconnected).toBeGreaterThan(0);
    expect(r.rooms[1]!.connectCalls[0]?.token).toBe('lk-2');
    expect(state(r).phase).toBe('waiting');
  });

  it('connect keeps failing: CONNECT_FAILED with retry, nothing left open', async () => {
    const r = makeRig(); await toLobby(r);
    r.onRoom((room) => { room.connectError = new Error('ice failed'); });
    r.ctl.setConsent(true); const p = r.ctl.join(); await settle(5000); await p;
    expect(state(r)).toMatchObject({ phase: 'error', error: { code: 'CONNECT_FAILED', retryable: true } });
    expect(r.rooms.every((x) => x.disconnected > 0)).toBe(true);
    expect(r.tab.held).toBe(false);
  });

  it('a connect that hangs is cut off by the timeout', async () => {
    const r = makeRig({ cfg: { connectAttempts: 1, connectTimeoutMs: 5000 } }); await toLobby(r);
    r.onRoom((room) => { room.connectDelayMs = 60_000; });
    r.ctl.setConsent(true); const p = r.ctl.join(); await settle(6000); await p;
    expect(state(r).error?.code).toBe('CONNECT_FAILED');
  });
});

describe('countdown: the server decides', () => {
  it('uses the SERVER clock even when the device clock is a minute off', async () => {
    const srv = new FakeServer(); srv.skewMs = -60_000; // device clock is 60 s behind the server
    const r = makeRig({ srv }); await toLobby(r); await join(r);
    expect(r.ctl.remainingMs()).toBeNull(); // not started: server has not said so
    await goActive(r); // the client learns at the next poll, ~2 s later
    expect(state(r).phase).toBe('active');
    expect(Math.abs((r.ctl.remainingMs() ?? 0) - 22_900)).toBeLessThan(400); // 25 s - 2.1 s elapsed, despite the 60 s device skew
  });

  it('at 0 the UI waits for the server (still connected, no local disconnect); the server end finishes the session', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    await settle(24_000);
    expect(state(r).phase).toBe('ending');
    expect(r.ctl.remainingMs()).toBe(0);
    expect(r.room().disconnected).toBe(0);
    expect((state(r).video as unknown as { stopped: boolean }).stopped).toBe(false);

    r.srv.end('COMPLETED'); await settle(1500);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'completed' });
    expect(r.an.count('session_completed')).toBe(1);
    expect(r.room().disconnected).toBeGreaterThan(0);
    expect(r.media.acquired.every((t) => t.stopped)).toBe(true);
    expect(r.tab.held).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('server end event via the room being deleted ends the call', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.srv.end('COMPLETED'); r.room().emit({ type: 'disconnected', why: 'room_deleted' }); await settle(100);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'completed' });
  });

  it('room deleted but the server does not say "over" yet: shows wrapping up, then follows the server', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.room().emit({ type: 'disconnected', why: 'room_deleted' }); await settle(100);
    expect(state(r)).toMatchObject({ phase: 'active', closing: true });
    r.srv.end('COMPLETED'); await settle(1000);
    expect(state(r).outcome).toBe('completed');
  });

  it('safety net: if the server never ends it, we disconnect locally shortly after the end, then give up waiting', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    await settle(24_000 + 3_000 + 500);
    expect(state(r).closing).toBe(true);
    expect(r.room().disconnected).toBeGreaterThan(0);
    expect(state(r).phase).toBe('ending');
    await settle(9_000);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'unconfirmed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('server says ENDING (e.g. partner left early) but never finishes: same safety net', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.srv.end('USER_LEFT', 'ENDING'); await settle(1600);
    expect(state(r).phase).toBe('ending');
    await settle(3_500);
    expect(state(r).closing).toBe(true);
    await settle(9_000);
    expect(state(r).outcome).toBe('unconfirmed');
  });

  it('waiting -> active when the room event arrives (poll is triggered immediately, not on the next 2 s tick)', async () => {
    const r = makeRig(); await toLobby(r); await join(r);
    r.srv.startNow();
    r.room().emit({ type: 'partner_joined' }); await settle(10);
    expect(state(r).phase).toBe('active');
    r.room().emit({ type: 'partner_joined' });
    expect(r.an.count('partner_joined')).toBe(1);
  });

  it('background tab: coming back to the foreground re-polls immediately and re-measures the clock', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    const before = r.srv.calls.getSession;
    r.doc.visibilityState = 'visible'; r.doc.fire('visibilitychange'); await settle(10);
    expect(r.srv.calls.getSession).toBeGreaterThan(before);
    expect(r.clock.ready).toBe(true);
  });
});

describe('network trouble', () => {
  it('reconnecting -> banner state; reconnected -> cleared and the server is asked right away', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.room().emit({ type: 'reconnecting' });
    expect(state(r).connection).toBe('reconnecting');
    const before = r.srv.calls.getSession;
    r.room().emit({ type: 'reconnected' }); await settle(10);
    expect(state(r).connection).toBe('connected');
    expect(r.srv.calls.getSession).toBeGreaterThan(before);
    expect(r.an.names()).toEqual(expect.arrayContaining(['reconnecting', 'reconnected']));
  });

  it('SDK gave up but the session is still live: new token, new room, SAME local tracks, still ACTIVE', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    const tracks = [state(r).audio, state(r).video];
    r.room().emit({ type: 'disconnected', why: 'network' }); await settle(100);
    expect(r.rooms).toHaveLength(2);
    expect(r.srv.calls.token).toBe(2);
    expect(r.rooms[1]!.published).toEqual(tracks);
    expect(state(r)).toMatchObject({ phase: 'active', connection: 'connected', rejoining: false });
    expect(r.an.count('disconnected')).toBe(1);
  });

  it('rejoin fails: error with retry (and the session outcome is still taken from the server)', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.onRoom((room) => { room.connectError = new Error('down'); });
    r.room().emit({ type: 'disconnected', why: 'network' }); await settle(5000);
    expect(state(r)).toMatchObject({ phase: 'error', error: { code: 'CONNECTION_LOST', retryable: true } });
    r.srv.end('DISCONNECT_TIMEOUT'); await settle(5000);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'connection_lost' });
  });

  it('session already over when the connection drops: no pointless rejoin, shows the result', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.srv.end('COMPLETED');
    r.room().emit({ type: 'disconnected', why: 'network' }); await settle(100);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'completed' });
    expect(r.rooms).toHaveLength(1);
    expect(r.srv.calls.token).toBe(1);
  });

  it('server unreachable for a few polls: flagged, call keeps going; a 401 mid-call does NOT kill it; clears on recovery', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.srv.failures.getSession = [new ApiError(401, 'UNAUTHENTICATED'), new ApiError(0, 'NETWORK'), new ApiError(0, 'NETWORK'), new ApiError(0, 'NETWORK')];
    await settle(40_000);
    expect(state(r).phase).not.toBe('error');
    expect(state(r).serverUnreachable).toBe(false); // recovered after the scripted failures ran out
  });

  it('partner drops: flagged; server then ends with DISCONNECT_TIMEOUT -> "partner lost their connection" (not mine)', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.room().emit({ type: 'partner_left' }); await settle(10);
    expect(state(r).partnerPresent).toBe(false);
    r.srv.end('DISCONNECT_TIMEOUT'); await settle(1600);
    expect(state(r).outcome).toBe('partner_connection_lost');
  });

  it('my own connection dropped earlier and the session ended by DISCONNECT_TIMEOUT -> "you lost your connection"', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.room().emit({ type: 'reconnecting' });
    r.srv.end('DISCONNECT_TIMEOUT'); await settle(1600);
    expect(state(r).outcome).toBe('connection_lost');
  });

  it('remote video / quality / mute events are published to the UI state', async () => {
    const r = makeRig(); await toLobby(r); await join(r);
    r.room().emit({ type: 'remote', remote: fakeRemote({ micMuted: true }) });
    r.room().emit({ type: 'quality', who: 'remote', quality: 'poor' });
    expect(state(r).remote?.micMuted).toBe(true);
    expect(state(r).quality.remote).toBe('poor');
  });
});

describe('duplicate device', () => {
  it('kicked by another device: final error, no rejoin ping-pong, no leave beacon, resources released', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.room().emit({ type: 'disconnected', why: 'duplicate_identity' }); await settle(100);
    expect(state(r)).toMatchObject({ phase: 'error', error: { code: 'DUPLICATE_DEVICE', retryable: false } });
    expect(r.rooms).toHaveLength(1);
    expect(r.srv.calls.token).toBe(1);
    r.win.fire('pagehide');
    expect(r.srv.calls.beacons).toHaveLength(0);
    expect(r.tab.held).toBe(false);
    await settle(10_000);
    expect(vi.getTimerCount()).toBe(0); // polling stopped
  });
});

describe('leaving', () => {
  it('Leave button: server told, result = left by me, everything released', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    await r.ctl.leave(); await settle();
    expect(r.srv.calls.leave).toBe(1);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'left_by_me' });
    expect(r.media.acquired.every((t) => t.stopped)).toBe(true);
  });

  it('Leave while offline still leaves locally', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.srv.failures.leave = [new ApiError(0, 'NETWORK'), new ApiError(0, 'NETWORK')];
    const p = r.ctl.leave(); await settle(2000); await p;
    expect(state(r).outcome).toBe('left_by_me');
  });

  it('partner left first: USER_LEFT is shown as "partner left", not "you left"', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    r.srv.end('USER_LEFT'); await settle(1600);
    expect(state(r).outcome).toBe('partner_left');
  });

  it('nobody came: NO_SHOW result while waiting', async () => {
    const r = makeRig(); await toLobby(r); await join(r);
    r.srv.end('NO_SHOW', 'NO_SHOW'); await settle(2100);
    expect(state(r)).toMatchObject({ phase: 'ended', outcome: 'no_show' });
    expect(r.room().disconnected).toBeGreaterThan(0);
  });
});

describe('tab close / unmount', () => {
  it('pagehide sends the beacon only while a call is running (waiting = no, so a refresh in the waiting room is not a cancel)', async () => {
    const r = makeRig(); await toLobby(r); await join(r);
    r.win.fire('pagehide');
    expect(r.srv.calls.beacons).toEqual([]);
    await goActive(r);
    r.win.fire('pagehide');
    expect(r.srv.calls.beacons).toEqual(['leave-1']);
  });

  it('dispose: no more state updates, listeners removed, media + room + lock released; leaves a running call', async () => {
    const r = makeRig(); await toLobby(r); await join(r); await goActive(r);
    const seen = vi.fn(); r.ctl.subscribe(seen);
    r.ctl.dispose();
    const calls = seen.mock.calls.length;
    r.room().emit({ type: 'partner_left' });
    r.srv.end('COMPLETED'); await settle(10_000);
    expect(seen.mock.calls.length).toBe(calls);
    expect(r.srv.calls.leave).toBe(1);
    expect(r.room().disconnected).toBeGreaterThan(0);
    expect(r.media.acquired.every((t) => t.stopped)).toBe(true);
    expect(r.tab.held).toBe(false);
    expect(r.win.count('pagehide')).toBe(0);
    expect(r.doc.count('visibilitychange')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose in the lobby sends no leave (that would cancel the partner\'s session for nothing)', async () => {
    const r = makeRig(); await toLobby(r);
    r.ctl.dispose(); await settle(5000);
    expect(r.srv.calls.leave).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose while connecting aborts the connect and cleans up', async () => {
    const r = makeRig(); r.onRoom((room) => { room.connectDelayMs = 30_000; });
    await toLobby(r); r.ctl.setConsent(true);
    const p = r.ctl.join(); await settle(100);
    r.ctl.dispose(); await settle(100); await p;
    expect(r.tab.held).toBe(false);
    expect(r.media.acquired.every((t) => t.stopped)).toBe(true);
  });
});
