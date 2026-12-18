import type { ApiClient } from './api';
import { ApiError } from './api';
import { isAbort, sleep, withBackoff } from './backoff';
import { readEnvironment, type EnvCheck } from './env';
import { classifyMediaError, isPermissionProblem } from './mediaErrors';
import { outcomeFromView } from './outcome';
import type { Analytics, LocalTrackHandle, MediaPort, RemoteView, RoomEvt, RoomPort, TabGuardPort } from './ports';
import type { ServerClock } from './serverClock';
import {
  isTerminal, type DeviceInfo, type ErrorCode, type MediaIssue, type MediaKind, type Outcome, type PermissionState,
  type Quality, type SessionView, type TokenResponse, type UiError,
} from './types';

export type Phase = 'boot' | 'unsupported' | 'lobby' | 'connecting' | 'waiting' | 'active' | 'ending' | 'ended' | 'error';
export type ConnectStep = 'tab' | 'consent' | 'devices' | 'token' | 'connect';

export interface CallState {
  phase: Phase;
  env: EnvCheck | null;
  session: SessionView | null;
  step: ConnectStep | null;
  // --- lobby
  consent: boolean;
  devices: DeviceInfo[];
  selected: { audioId?: string; videoId?: string };
  permissions: { camera: PermissionState; microphone: PermissionState };
  audio: LocalTrackHandle | null;
  video: LocalTrackHandle | null;
  issues: MediaIssue[];
  mediaBusy: boolean;
  lobbyError: UiError | null;
  /** The session is already running and I had agreed before (e.g. after a refresh): button says "Rejoin". */
  isRejoin: boolean;
  // --- call
  micMuted: boolean;
  camMuted: boolean;
  /** Joined without a camera (kept after the local tracks are released). */
  audioOnly: boolean;
  connection: 'connected' | 'reconnecting';
  rejoining: boolean;
  quality: { local: Quality; remote: Quality };
  remote: RemoteView | null;
  partnerPresent: boolean;
  audioBlocked: boolean;
  /** Several session polls in a row failed: the countdown still runs (clock offset) but the end is unconfirmed. */
  serverUnreachable: boolean;
  /** Local safety stop fired (session over locally, waiting for the server to confirm). */
  closing: boolean;
  // --- result
  outcome: Outcome | null;
  error: UiError | null;
}

export interface CallConfig {
  allowAudioOnly: boolean;
  pollMs: { lobby: number; waiting: number; active: number; ending: number };
  tickMs: number;
  /** After endsAt: if the server has not ended the session yet, disconnect locally. Server end job fires at endsAt+1 s. */
  fallbackDisconnectMs: number;
  /** After the local safety stop: give up waiting for server confirmation. */
  unconfirmedAfterMs: number;
  connectTimeoutMs: number;
  tokenAttempts: number;
  connectAttempts: number;
  rejoinAttempts: number;
  /** consecutive failed polls before `serverUnreachable` */
  pollFailLimit: number;
}

export const DEFAULT_CALL_CONFIG: CallConfig = {
  allowAudioOnly: true,
  pollMs: { lobby: 3000, waiting: 2000, active: 1500, ending: 700 },
  tickMs: 250,
  fallbackDisconnectMs: 3000,
  unconfirmedAfterMs: 8000,
  connectTimeoutMs: 15000,
  tokenAttempts: 3,
  connectAttempts: 2,
  rejoinAttempts: 2,
  pollFailLimit: 3,
};

export type ApiPort = Pick<ApiClient, 'getSession' | 'consent' | 'token' | 'leave' | 'beaconLeave'>;

export interface CallDeps {
  sessionId: string;
  api: ApiPort;
  media: MediaPort;
  createRoom: () => RoomPort;
  tabGuard: TabGuardPort;
  analytics: Analytics;
  clock: ServerClock;
  cfg?: Partial<CallConfig>;
  /** injected for tests */
  readEnv?: () => EnvCheck;
  win?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  doc?: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
}

const initialState = (): CallState => ({
  phase: 'boot', env: null, session: null, step: null,
  consent: false, devices: [], selected: {}, permissions: { camera: 'unknown', microphone: 'unknown' },
  audio: null, video: null, issues: [], mediaBusy: false, lobbyError: null, isRejoin: false,
  micMuted: false, camMuted: false, audioOnly: false, connection: 'connected', rejoining: false,
  quality: { local: 'unknown', remote: 'unknown' }, remote: null, partnerPresent: false, audioBlocked: false,
  serverUnreachable: false, closing: false, outcome: null, error: null,
});

const FATAL: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'UNSUPPORTED_BROWSER', 'IN_APP_BROWSER', 'INSECURE_CONTEXT', 'AUTH_MISSING', 'AUTH_EXPIRED', 'SESSION_FORBIDDEN', 'SESSION_NOT_JOINABLE', 'TOKEN_LIMIT', 'DUPLICATE_DEVICE',
]);

/**
 * The whole call flow, with NO React and NO direct browser/LiveKit access (everything comes in through ports).
 * React just renders `getState()` and calls the methods below. Rules this class enforces:
 *  - Nothing joins until `join()` is called from a click (autoplay policy + StrictMode double-mount safe).
 *  - The server decides when the call starts and ends; the local timer only renders and acts as a safety net.
 *  - After `dispose()` no state is published and no callback does anything (no updates after unmount).
 */
export class CallController {
  private state: CallState = initialState();
  private readonly listeners = new Set<() => void>();
  private readonly cfg: CallConfig;
  private disposed = false;
  private finished = false;
  private joining = false;
  private readonly abort = new AbortController();

  private room: RoomPort | null = null;
  private unsubRoom: (() => void) | null = null;
  private leaveToken: string | null = null;
  private iLeft = false;
  private iLostConnection = false;
  private partnerJoinedTracked = false;
  private suppressLeave = false;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private pollAgain = false;
  private pollFails = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private localStopAt: number | null = null;
  private endingSeenAt: number | null = null;
  private unsubDevices: (() => void) | null = null;
  private readonly trackUnsubs: Array<() => void> = [];
  private listenersBound = false;

  constructor(private readonly d: CallDeps) {
    this.cfg = { ...DEFAULT_CALL_CONFIG, ...d.cfg, pollMs: { ...DEFAULT_CALL_CONFIG.pollMs, ...d.cfg?.pollMs } };
  }

  // ------------------------------------------------------------------ store (useSyncExternalStore)
  getState = (): CallState => this.state;
  subscribe = (l: () => void): (() => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  private set(patch: Partial<CallState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l();
  }
  private alive(): boolean { return !this.disposed && !this.finished; }

  /** Server "now" for rendering. */
  serverNow(): number { return this.d.clock.now(); }
  /** ms until the call ends, or null if it has not started (server decides). */
  remainingMs(): number | null {
    const e = this.state.session?.endsAt;
    if (this.state.session?.status !== 'ACTIVE' && this.state.session?.status !== 'ENDING') return null;
    return e == null ? null : Math.max(0, e - this.serverNow());
  }
  /** ms until the no-show deadline (waiting screen). */
  noShowRemainingMs(): number | null {
    const s = this.state.session;
    return s ? Math.max(0, s.noShowDeadlineAt - this.serverNow()) : null;
  }

  // ------------------------------------------------------------------ boot
  async init(): Promise<void> {
    if (this.disposed) return;
    const env = (this.d.readEnv ?? readEnvironment)();
    if (!env.ok) {
      const code: ErrorCode = env.reason === 'insecure_context' ? 'INSECURE_CONTEXT' : env.reason === 'in_app_browser' ? 'IN_APP_BROWSER' : 'UNSUPPORTED_BROWSER';
      this.set({ phase: 'unsupported', env });
      this.d.analytics.track('error', { code, reason: env.reason, app: env.app });
      return;
    }
    this.set({ env, phase: 'boot', error: null });
    this.bindGlobalListeners();
    try {
      const s = await withBackoff((n) => this.fetchSession(n), { attempts: 4, baseMs: 400, signal: this.abort.signal, shouldRetry: (e) => e instanceof ApiError && e.transient });
      if (!this.alive()) return;
      this.applyServerSession(s, true);
    } catch (e) {
      if (isAbort(e) || !this.alive()) return;
      this.fail(this.mapApiError(e, 'NETWORK'));
      return;
    }
    if (!this.alive() || this.state.phase === 'ended') return;
    void this.refreshDevices();
    this.startPolling();
  }

  private async fetchSession(_attempt = 1): Promise<SessionView> {
    const r = await this.d.api.getSession(this.d.sessionId, this.abort.signal);
    this.d.clock.sample(r.view.serverTime, r.sentAt, r.receivedAt);
    return r.view;
  }

  // ------------------------------------------------------------------ lobby actions
  setConsent(v: boolean): void { this.set({ consent: v }); }

  /** "Check camera & microphone". Also runs automatically when permissions were already granted (no prompt then). */
  async startPreview(): Promise<void> {
    if (!this.alive() || this.state.mediaBusy) return;
    this.set({ mediaBusy: true });
    try { await this.ensureMedia(); } finally { this.set({ mediaBusy: false }); }
    await this.refreshDevices();
  }

  async selectDevice(kind: 'audio' | 'video', deviceId: string): Promise<void> {
    const selected = { ...this.state.selected, ...(kind === 'audio' ? { audioId: deviceId } : { videoId: deviceId }) };
    this.set({ selected });
    const h = kind === 'audio' ? this.state.audio : this.state.video;
    if (!h) return;
    try { await h.setDevice(deviceId); this.clearIssue(kind === 'audio' ? 'microphone' : 'camera'); } catch (e) {
      this.addIssue({ kind: kind === 'audio' ? 'microphone' : 'camera', problem: classifyMediaError(e, 'unknown') });
    }
    await this.refreshDevices();
  }

  /** Try to bring a lost / unplugged / newly-allowed device back (button + automatic on `devicechange`). */
  async recoverDevice(kind: MediaKind): Promise<void> {
    if (!this.alive()) return;
    const key = kind === 'microphone' ? 'audio' : 'video';
    const existing = this.state[key];
    try {
      if (existing && existing.mediaStreamTrack.readyState !== 'live') {
        await existing.setDevice(this.state.selected[kind === 'microphone' ? 'audioId' : 'videoId'] ?? 'default');
      } else if (!existing) {
        const tracks = await this.d.media.acquire({ audio: kind === 'microphone', video: kind === 'camera', audioDeviceId: this.state.selected.audioId, videoDeviceId: this.state.selected.videoId });
        this.adoptTracks(tracks);
        if (this.room && this.state.phase !== 'lobby') await this.room.publish(tracks); // joined audio-only earlier: add the camera now
      }
      this.clearIssue(kind);
    } catch (e) {
      this.addIssue({ kind, problem: classifyMediaError(e, await this.d.media.queryPermission(kind)) });
    }
    await this.refreshDevices();
  }

  private async refreshDevices(autoRecover = false): Promise<void> {
    if (this.disposed) return;
    try {
      const [devices, camera, microphone] = await Promise.all([this.d.media.listDevices(), this.d.media.queryPermission('camera'), this.d.media.queryPermission('microphone')]);
      if (this.disposed) return;
      this.set({ devices, permissions: { camera, microphone } });
      // Permission already granted earlier -> start the preview without asking anything.
      if (this.state.phase === 'lobby' && !this.state.audio && !this.state.mediaBusy && camera === 'granted' && microphone === 'granted' && this.state.issues.length === 0) void this.startPreview();
      // `devicechange` fired and a track had ended (unplugged): a replacement may exist now. Only on the event itself, never on
      // our own refreshes, otherwise a failing recover would loop.
      if (autoRecover) for (const k of ['microphone', 'camera'] as const) {
        const h = this.state[k === 'microphone' ? 'audio' : 'video'];
        if (h && h.mediaStreamTrack.readyState === 'ended' && devices.some((x) => x.kind === (k === 'microphone' ? 'audioinput' : 'videoinput'))) void this.recoverDevice(k);
      }
    } catch { /* enumerateDevices can fail transiently; the list simply stays as it was */ }
  }

  private bindDeviceListener(): void {
    this.unsubDevices ??= this.d.media.onDevicesChanged(() => { void this.refreshDevices(true); });
  }

  /**
   * Make sure we hold live tracks. Returns false (and fills `issues`) if the call cannot go ahead.
   * getUserMedia reports ONE error for a combined request, so on failure we probe mic and camera separately to tell the user
   * exactly which one is the problem — and to allow audio-only when the product allows it.
   */
  private async ensureMedia(): Promise<boolean> {
    const live = (h: LocalTrackHandle | null): boolean => !!h && h.mediaStreamTrack.readyState === 'live';
    if (live(this.state.audio) && (live(this.state.video) || this.state.issues.some((i) => i.kind === 'camera'))) return true;
    const sel = this.state.selected;
    const issues: MediaIssue[] = [];
    const wantA = !live(this.state.audio);
    const wantV = !live(this.state.video);
    try {
      this.adoptTracks(await this.d.media.acquire({ audio: wantA, video: wantV, audioDeviceId: sel.audioId, videoDeviceId: sel.videoId }));
    } catch {
      for (const kind of ['microphone', 'camera'] as const) {
        if ((kind === 'microphone' && !wantA) || (kind === 'camera' && !wantV)) continue;
        try {
          this.adoptTracks(await this.d.media.acquire({ audio: kind === 'microphone', video: kind === 'camera', audioDeviceId: sel.audioId, videoDeviceId: sel.videoId }));
        } catch (e) {
          const problem = classifyMediaError(e, await this.d.media.queryPermission(kind));
          issues.push({ kind, problem });
          if (isPermissionProblem(problem)) this.d.analytics.track('permission_denied', { kind, problem });
        }
      }
    }
    if (this.disposed) return false;
    this.set({ issues });
    this.bindDeviceListener();
    const micOk = live(this.state.audio);
    const camOk = live(this.state.video);
    // A call without a microphone is pointless; camera is optional only if the product allows audio-only.
    return micOk && (camOk || this.cfg.allowAudioOnly);
  }

  private adoptTracks(tracks: LocalTrackHandle[]): void {
    for (const t of tracks) {
      const patch: Partial<CallState> = t.kind === 'audio' ? { audio: t, micMuted: t.muted } : { video: t, camMuted: t.muted };
      this.set(patch);
      // Device unplugged / permission revoked mid-call.
      this.trackUnsubs.push(t.onEnded(() => {
        if (this.disposed) return;
        this.addIssue({ kind: t.kind === 'audio' ? 'microphone' : 'camera', problem: 'unplugged' });
        void this.refreshDevices();
      }));
    }
  }
  private addIssue(i: MediaIssue): void { this.set({ issues: [...this.state.issues.filter((x) => x.kind !== i.kind), i] }); }
  private clearIssue(k: MediaKind): void { this.set({ issues: this.state.issues.filter((x) => x.kind !== k) }); }

  // ------------------------------------------------------------------ join
  /** Called from the Join / Rejoin / Try-again click. Idempotent: a double click or a StrictMode replay does nothing. */
  async join(): Promise<void> {
    const s = this.state;
    if (this.joining || !this.alive() || s.phase !== 'lobby' || !s.session) return;
    if (!s.consent && !s.session.me.consented) return; // consent gate (also enforced server-side)
    this.joining = true;
    this.d.analytics.track(s.isRejoin ? 'rejoin_clicked' : 'join_clicked', { audioOnly: !s.video });
    this.set({ phase: 'connecting', step: 'tab', lobbyError: null, error: null });
    try {
      if (!(await this.d.tabGuard.acquire(this.d.sessionId))) {
        this.backToLobby({ code: 'DUPLICATE_TAB', retryable: true });
        return;
      }
      if (!this.state.session?.me.consented) {
        this.set({ step: 'consent' });
        await withBackoff(() => this.d.api.consent(this.d.sessionId, this.abort.signal), { attempts: 3, baseMs: 400, signal: this.abort.signal, shouldRetry: (e) => e instanceof ApiError && e.transient });
      }
      this.set({ step: 'devices' });
      if (!(await this.ensureMedia())) { this.d.tabGuard.release(); this.backToLobby(null); return; }
      await this.connect(this.cfg.connectAttempts);
      if (!this.alive()) return;
      this.d.analytics.track('connected', { audioOnly: !this.state.video });
      const status = this.state.session?.status;
      this.set({ phase: status === 'ACTIVE' ? 'active' : status === 'ENDING' ? 'ending' : 'waiting', step: null, audioOnly: !this.state.video });
      this.startTick();
      void this.pollNow();
      this.repoll();
    } catch (e) {
      if (isAbort(e) || !this.alive()) return;
      await this.teardownRoom();
      this.stopLocalTracks(); // do not leave the camera light on behind an error screen; "Try again" re-acquires
      this.d.tabGuard.release();
      this.fail(this.mapApiError(e, 'CONNECT_FAILED'));
    } finally {
      this.joining = false;
    }
  }

  private backToLobby(lobbyError: UiError | null): void {
    this.set({ phase: 'lobby', step: null, lobbyError });
    if (lobbyError) this.d.analytics.track('error', { code: lobbyError.code });
  }

  /** token -> connect -> publish, with fresh tokens between attempts (a token can expire or be rejected). */
  private async connect(attempts: number): Promise<void> {
    let lastErr: unknown;
    for (let i = 1; i <= attempts; i++) {
      this.set({ step: 'token' });
      let tr: TokenResponse;
      try {
        const r = await withBackoff(() => this.d.api.token(this.d.sessionId, this.abort.signal), {
          attempts: this.cfg.tokenAttempts, baseMs: 500, signal: this.abort.signal,
          shouldRetry: (e) => e instanceof ApiError && e.transient && e.code !== 'TOKEN_LIMIT',
        });
        this.d.clock.sample(r.view.serverTime, r.sentAt, r.receivedAt);
        tr = r.token;
        this.leaveToken = tr.leaveToken;
        this.applyServerSession(tr.session);
      } catch (e) {
        if (isAbort(e) || (e instanceof ApiError && (!e.transient || e.code === 'TOKEN_LIMIT'))) throw e; // abort, or a definite answer (403/409/...): retrying will not help
        throw tokenFailed(e);
      }
      if (!this.alive()) throw new DOMException('aborted', 'AbortError');
      this.set({ step: 'connect' });
      const room = this.d.createRoom();
      this.attachRoom(room);
      try {
        await withTimeout(room.connect(tr.url, tr.token, this.abort.signal), this.cfg.connectTimeoutMs);
        await room.startAudio().catch(() => this.set({ audioBlocked: true })); // we are inside the click's task; if still blocked the UI shows a button
        await room.publish([this.state.audio, this.state.video].filter((t): t is LocalTrackHandle => !!t));
        return;
      } catch (e) {
        lastErr = e;
        await this.teardownRoom();
        if (isAbort(e)) throw e;
        if (i < attempts) await sleep(500 * i, this.abort.signal);
      }
    }
    throw lastErr instanceof Error ? Object.assign(lastErr, { uiCode: 'CONNECT_FAILED' }) : new Error('connect failed');
  }

  private attachRoom(room: RoomPort): void {
    this.unsubRoom?.();
    this.room = room;
    this.unsubRoom = room.subscribe((e) => this.onRoomEvent(room, e));
  }

  private async teardownRoom(): Promise<void> {
    this.unsubRoom?.(); this.unsubRoom = null;
    const r = this.room; this.room = null;
    if (r) await r.disconnect().catch(() => undefined);
  }

  // ------------------------------------------------------------------ room events
  private onRoomEvent(from: RoomPort, e: RoomEvt): void {
    if (this.disposed || from !== this.room) return; // events from a room we already replaced
    switch (e.type) {
      case 'reconnecting':
        this.iLostConnection = true;
        this.set({ connection: 'reconnecting' });
        this.d.analytics.track('reconnecting');
        break;
      case 'reconnected':
        this.set({ connection: 'connected' });
        this.d.analytics.track('reconnected');
        this.pollNow();
        break;
      case 'partner_joined':
        this.set({ partnerPresent: true });
        this.repoll();
        if (!this.partnerJoinedTracked) { this.partnerJoinedTracked = true; this.d.analytics.track('partner_joined'); }
        this.pollNow(); // server may have just started the clock
        break;
      case 'partner_left':
        this.set({ partnerPresent: false });
        this.pollNow();
        break;
      case 'remote': this.set({ remote: e.remote }); break;
      case 'quality': this.set({ quality: { ...this.state.quality, [e.who]: e.quality } }); break;
      case 'audio_blocked': this.set({ audioBlocked: e.blocked }); break;
      case 'disconnected': void this.onDisconnected(e.why); break;
    }
  }

  private async onDisconnected(why: Extract<RoomEvt, { type: 'disconnected' }>['why']): Promise<void> {
    if (!this.alive() || why === 'client') return;
    this.d.analytics.track('disconnected', { why });
    if (why === 'duplicate_identity') {
      // Another tab/device took over this identity. Do NOT rejoin (we would kick them back and ping-pong) and do NOT send leave.
      this.suppressLeave = true;
      await this.teardownRoom();
      this.stopLocalTracks();
      this.d.tabGuard.release();
      this.fail({ code: 'DUPLICATE_DEVICE', retryable: false });
      return;
    }
    this.iLostConnection ||= why !== 'room_deleted' && why !== 'removed';
    // The server usually ends the session right before/after a disconnect: ask it first.
    await this.pollNow();
    if (!this.alive() || this.state.phase === 'ended') return;
    if (why === 'room_deleted' || why === 'removed') {
      // Room is gone but the server does not say "over" yet: poll quickly until it does (bounded by the unconfirmed timer).
      this.set({ closing: true });
      this.localStopAt ??= this.serverNow();
      this.stopLocalTracks();
      this.repoll();
      return;
    }
    await this.rejoin();
  }

  /** The SDK gave up reconnecting but the session is still live on the server: fetch a new token and join again. */
  private async rejoin(): Promise<void> {
    if (!this.alive() || this.state.rejoining) return;
    this.set({ rejoining: true, connection: 'reconnecting' });
    try {
      await this.teardownRoom();
      await this.connect(this.cfg.rejoinAttempts);
      if (!this.alive()) return;
      this.set({ rejoining: false, connection: 'connected' });
      this.pollNow();
    } catch (e) {
      if (isAbort(e) || !this.alive()) return;
      await this.pollNow(); // maybe it ended while we were trying
      if (!this.alive() || this.state.phase === 'ended') return;
      this.set({ rejoining: false });
      this.fail({ code: 'CONNECTION_LOST', retryable: true });
    }
  }

  // ------------------------------------------------------------------ in-call controls
  async toggleMic(): Promise<void> { await this.toggle(this.state.audio, 'micMuted'); }
  async toggleCam(): Promise<void> { await this.toggle(this.state.video, 'camMuted'); }
  private async toggle(h: LocalTrackHandle | null, key: 'micMuted' | 'camMuted'): Promise<void> {
    if (!h || !this.alive()) return;
    const next = !this.state[key];
    this.set({ [key]: next } as Partial<CallState>); // optimistic
    try { await h.setMuted(next); } catch { this.set({ [key]: !next } as Partial<CallState>); }
  }

  /** Browser blocked remote audio (autoplay): called from a click. */
  async enableAudio(): Promise<void> {
    try { await this.room?.startAudio(); this.set({ audioBlocked: false }); } catch { /* still blocked: button stays */ }
  }

  /** The user pressed "Leave". */
  async leave(): Promise<void> {
    if (!this.alive()) return;
    this.iLeft = true;
    let view: SessionView | null = null;
    try {
      view = await withBackoff(() => this.d.api.leave(this.d.sessionId), { attempts: 2, baseMs: 300, shouldRetry: (e) => e instanceof ApiError && e.transient });
    } catch { /* offline: leave locally anyway; the server will notice the disconnect */ }
    if (this.disposed) return;
    this.finish(view && isTerminal(view.status) ? outcomeFromView(view, this.flags()) : 'left_by_me');
  }

  /** "Try again" on the error screen / lobby. */
  async retry(): Promise<void> {
    if (!this.alive()) return;
    const err = this.state.error;
    if (!err?.retryable && this.state.phase === 'error') return;
    if (!this.state.session) { await this.init(); return; }
    if (this.state.phase === 'error') {
      this.set({ error: null, phase: 'lobby', lobbyError: null });
      this.startPolling();
      await this.join();
    }
  }

  // ------------------------------------------------------------------ server polling = the authority
  private startPolling(): void {
    if (this.pollTimer || this.disposed) return;
    this.schedulePoll(this.nextPollMs());
  }
  /** The poll rate depends on the phase: after a phase change, restart the wait with the new rate. */
  private repoll(): void { if (this.alive() && !this.fatalStop()) this.schedulePoll(this.nextPollMs()); }
  private stopPolling(): void { if (this.pollTimer) clearTimeout(this.pollTimer); this.pollTimer = null; }
  private schedulePoll(ms: number): void {
    this.stopPolling();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      // `!this.pollTimer`: someone re-scheduled while this poll was running (phase changed); do not start a second chain.
      void this.pollNow().finally(() => { if (this.alive() && !this.fatalStop() && !this.pollTimer) this.schedulePoll(this.nextPollMs()); });
    }, ms);
  }
  private fatalStop(): boolean { return this.state.phase === 'error' && !!this.state.error && FATAL.has(this.state.error.code); }
  private nextPollMs(): number {
    const p = this.state.phase;
    // Faster while the partner is in the room (the clock is about to start) and around the end.
    const waiting = this.state.partnerPresent ? Math.min(1000, this.cfg.pollMs.waiting) : this.cfg.pollMs.waiting;
    const base = p === 'ending' || this.state.closing ? this.cfg.pollMs.ending : p === 'active' ? this.cfg.pollMs.active : p === 'waiting' || p === 'connecting' ? waiting : this.cfg.pollMs.lobby;
    return this.pollFails > 0 ? Math.min(5000, base * 2 ** Math.min(this.pollFails, 3)) : base;
  }

  private inFlight: Promise<void> | null = null;
  private queued: Promise<void> | null = null;

  /**
   * Fetch the session now (room events and visibility changes call this). One request at a time; any number of callers while
   * one is running share ONE follow-up request, which starts after the running one, so awaiting it always gives data fetched
   * after the call. Never rejects.
   */
  pollNow(): Promise<void> {
    if (!this.alive() || !this.state.session) return Promise.resolve();
    if (!this.inFlight) {
      const p: Promise<void> = this.doPoll().finally(() => { if (this.inFlight === p) this.inFlight = null; });
      this.inFlight = p;
      return p;
    }
    this.queued ??= this.inFlight.then(() => { this.queued = null; return this.pollNow(); });
    return this.queued;
  }

  private async doPoll(): Promise<void> {
    try {
      const v = await this.fetchSession();
      this.pollFails = 0;
      if (this.state.serverUnreachable) this.set({ serverUnreachable: false });
      if (this.alive()) this.applyServerSession(v);
    } catch (e) {
      if (isAbort(e) || !this.alive()) return;
      // A 401 in the middle of a call must not kill it (media is flowing; the server owns the session): only the lobby reacts.
      if (e instanceof ApiError && (e.status === 401 || e.status === 403) && this.state.phase === 'lobby') { this.fail(this.mapApiError(e, 'NETWORK')); return; }
      this.pollFails++;
      if (this.pollFails >= this.cfg.pollFailLimit) this.set({ serverUnreachable: true });
    }
  }

  private applyServerSession(v: SessionView, boot = false): void {
    if (this.disposed || this.finished) return;
    this.set({ session: v });
    if (isTerminal(v.status)) { this.finish(outcomeFromView(v, this.flags())); return; }
    const p = this.state.phase;
    if (boot) {
      this.set({ phase: 'lobby', isRejoin: v.me.consented && (v.status === 'ACTIVE' || v.me.connected) });
      return;
    }
    if (p === 'waiting' && v.status === 'ACTIVE') { this.set({ phase: 'active' }); this.repoll(); }
    else if ((p === 'waiting' || p === 'active') && v.status === 'ENDING') { this.set({ phase: 'ending' }); this.repoll(); }
    if (v.status === 'ENDING') this.endingSeenAt ??= this.serverNow();
  }

  private flags() { return { iLeft: this.iLeft, iLostConnection: this.iLostConnection }; }

  // ------------------------------------------------------------------ local safety net (render + fallback only)
  private stopTick(): void { if (this.tickTimer) clearInterval(this.tickTimer); this.tickTimer = null; }
  private startTick(): void {
    if (this.tickTimer || this.disposed) return;
    this.tickTimer = setInterval(() => this.tick(), this.cfg.tickMs);
  }

  /**
   * Runs often but is only a SAFETY NET: when the countdown hits 0 we show "wrapping up" and wait for the server's end.
   * Browsers throttle timers in background tabs, so correctness never depends on this firing on time — it only reads the
   * server-offset clock, and the poll / WebSocket events (not throttled the same way) drive the real transition.
   */
  private tick(): void {
    if (!this.alive()) return;
    const s = this.state.session;
    const now = this.serverNow();
    // How long past the planned end (or past the server announcing ENDING, e.g. partner left early) are we?
    let over = s?.endsAt != null ? now - s.endsAt : Number.NEGATIVE_INFINITY;
    if (this.endingSeenAt != null) over = Math.max(over, now - this.endingSeenAt);
    const live = this.state.phase === 'active' || this.state.phase === 'ending';
    if (this.state.phase === 'active' && over >= 0) this.set({ phase: 'ending' });
    if (live && !this.state.closing && over >= this.cfg.fallbackDisconnectMs) {
      // Server has not ended it (its end job fires at endsAt+1 s): stop locally so the user is never stuck on a frozen call.
      this.localStopAt = now;
      this.set({ closing: true });
      this.stopLocalTracks();
      void this.teardownRoom();
      void this.pollNow();
      this.repoll();
    }
    if (this.state.closing && this.localStopAt != null && now - this.localStopAt >= this.cfg.unconfirmedAfterMs) this.finish('unconfirmed');
  }

  // ------------------------------------------------------------------ end states
  private finish(outcome: Outcome): void {
    if (this.disposed || this.finished) return;
    this.finished = true;
    this.abort.abort();
    this.cleanup();
    this.set({ phase: 'ended', outcome, step: null, closing: false, rejoining: false, error: null, lobbyError: null });
    this.d.analytics.track('session_ended', { outcome });
    if (outcome === 'completed') this.d.analytics.track('session_completed');
  }

  private fail(error: UiError): void {
    if (this.disposed || this.finished) return;
    this.stopTick(); // nothing to count down on an error screen; join() restarts it
    this.set({ phase: 'error', error, step: null, rejoining: false });
    this.d.analytics.track('error', { code: error.code, detail: error.detail });
    if (!error.retryable) { this.stopPolling(); }
  }

  private mapApiError(e: unknown, fallback: ErrorCode): UiError {
    if (e instanceof ApiError) {
      if (e.status === 401) return { code: e.code === 'AUTH_MISSING' ? 'AUTH_MISSING' : 'AUTH_EXPIRED', retryable: false };
      if (e.code === 'SESSION_NOT_JOINABLE') { void this.pollNow(); return { code: 'SESSION_NOT_JOINABLE', retryable: false }; }
      if (e.code === 'ALREADY_CONNECTED') return { code: 'DUPLICATE_DEVICE', retryable: false };
      if (e.code === 'TOKEN_LIMIT') return { code: 'TOKEN_LIMIT', retryable: false };
      if (e.status === 403) return { code: 'SESSION_FORBIDDEN', retryable: false };
      if (e.status === 0) return { code: 'NETWORK', retryable: true, detail: e.code };
      return { code: 'SERVER', retryable: true, detail: e.code };
    }
    const code = (e as { uiCode?: ErrorCode } | null)?.uiCode;
    return { code: code ?? fallback, retryable: true, detail: e instanceof Error ? e.message : undefined };
  }

  private stopLocalTracks(): void {
    for (const u of this.trackUnsubs.splice(0)) u();
    this.state.audio?.stop();
    this.state.video?.stop();
    this.set({ audio: null, video: null });
  }

  private cleanup(): void {
    this.stopPolling();
    this.stopTick();
    this.unsubDevices?.(); this.unsubDevices = null;
    this.stopLocalTracks();
    void this.teardownRoom();
    this.d.tabGuard.release();
    this.unbindGlobalListeners();
  }

  // ------------------------------------------------------------------ page lifecycle
  private readonly onPageHide = (): void => {
    // Best-effort: the tab is closing/navigating. Only while a call is really in progress (see docs/WEB.md for why not earlier).
    const p = this.state.phase;
    if (this.suppressLeave || !this.leaveToken || (p !== 'active' && p !== 'ending')) return;
    this.d.api.beaconLeave(this.d.sessionId, this.leaveToken);
  };

  private readonly onVisibility = (): void => {
    if (this.d.doc?.visibilityState === 'visible' || (!this.d.doc && document.visibilityState === 'visible')) {
      // Timers were throttled while hidden and perf.now() may have paused during sleep: re-measure the clock, re-evaluate now.
      this.d.clock.reset();
      this.pollNow();
      this.tick();
    }
  };

  private bindGlobalListeners(): void {
    if (this.listenersBound) return;
    this.listenersBound = true;
    const w = this.d.win ?? window;
    const doc = this.d.doc ?? document;
    w.addEventListener('pagehide', this.onPageHide);
    doc.addEventListener('visibilitychange', this.onVisibility);
  }
  private unbindGlobalListeners(): void {
    if (!this.listenersBound) return;
    this.listenersBound = false;
    (this.d.win ?? window).removeEventListener('pagehide', this.onPageHide);
    (this.d.doc ?? document).removeEventListener('visibilitychange', this.onVisibility);
  }

  /** React unmount / host navigation. Terminal: nothing is published afterwards. */
  dispose(): void {
    if (this.disposed) return;
    const inCall = !this.finished && (this.state.phase === 'waiting' || this.state.phase === 'active') && !this.suppressLeave;
    if (inCall) void this.d.api.leave(this.d.sessionId).catch(() => undefined); // unmounted mid-call: do not leave the partner hanging
    this.finished = true;
    this.abort.abort();
    this.cleanup();
    this.disposed = true;
    this.listeners.clear();
  }
}

class TokenFailed extends Error { uiCode = 'TOKEN_FAILED' as const; }
function tokenFailed(e: unknown): Error { const t = new TokenFailed(e instanceof Error ? e.message : 'token request failed'); return t; }

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('connect timeout')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
