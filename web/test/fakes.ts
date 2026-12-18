import { vi } from 'vitest';
import { ApiError, type TimedSession } from '../src/lib/api';
import { CallController, type ApiPort, type CallConfig } from '../src/lib/callController';
import type { EnvCheck } from '../src/lib/env';
import type { AcquireRequest, Analytics, AnalyticsEvent, LocalTrackHandle, MediaPort, RemoteView, RoomEvt, RoomPort, TabGuardPort } from '../src/lib/ports';
import { ServerClock } from '../src/lib/serverClock';
import type { DeviceInfo, EndReason, MediaKind, PermissionState, RecordingLink, SessionStatus, SessionView } from '../src/lib/types';

/** The "backend": one session, mutable by the test. Times are on the SERVER clock = Date.now() + skewMs. */
export class FakeServer {
  status: SessionStatus = 'CREATED';
  endReason: EndReason | null = null;
  startsAt: number | null = null;
  endsAt: number | null = null;
  skewMs = 0;
  me = { connected: false, consented: false };
  partner = { connected: false };
  noShowDeadlineAt: number;
  lengthSec = 25;
  calls = { getSession: 0, consent: 0, token: 0, leave: 0, beacons: [] as string[] };
  /** Errors to throw on the next calls of a method, consumed in order. `null` = succeed. */
  failures: Record<'getSession' | 'consent' | 'token' | 'leave', Array<ApiError | null>> = { getSession: [], consent: [], token: [], leave: [] };
  recordings: RecordingLink[] | null = null;
  constructor() { this.noShowDeadlineAt = this.now() + 60_000; }
  now(): number { return Date.now() + this.skewMs; }
  view(): SessionView {
    return { id: 'sess-1', status: this.status, endReason: this.endReason, serverTime: this.now(), startsAt: this.startsAt, endsAt: this.endsAt, sessionLengthSec: this.lengthSec, noShowDeadlineAt: this.noShowDeadlineAt, me: { ...this.me }, partner: { ...this.partner } };
  }
  startNow(): void { this.status = 'ACTIVE'; this.startsAt = this.now(); this.endsAt = this.startsAt + this.lengthSec * 1000; this.me.connected = true; this.partner.connected = true; }
  end(reason: EndReason, status: SessionStatus = 'ENDED'): void { this.status = status; this.endReason = reason; }
}

export class FakeApi implements ApiPort {
  constructor(readonly srv: FakeServer) {}
  private next(m: 'getSession' | 'consent' | 'token' | 'leave'): void {
    this.srv.calls[m]++;
    const f = this.srv.failures[m].shift();
    if (f) throw f;
  }
  private timed(view: SessionView): TimedSession { const t = Date.now(); return { view, sentAt: t, receivedAt: t }; }
  async getSession(_id: string, signal?: AbortSignal): Promise<TimedSession> {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    this.next('getSession');
    return this.timed(this.srv.view());
  }
  async consent(): Promise<void> { this.next('consent'); this.srv.me.consented = true; }
  async token(): Promise<TimedSession & { token: { token: string; url: string; expiresAt: number; leaveToken: string; session: SessionView } }> {
    this.next('token');
    const v = this.srv.view();
    const n = this.srv.calls.token;
    return { ...this.timed(v), token: { token: `lk-${n}`, url: 'wss://lk.test', expiresAt: Date.now() + 90_000, leaveToken: `leave-${n}`, session: v } };
  }
  async leave(): Promise<SessionView> {
    this.next('leave');
    if (this.srv.status === 'ACTIVE') this.srv.end('USER_LEFT', 'ENDING');
    else if (this.srv.status === 'CREATED' || this.srv.status === 'WAITING') this.srv.end('USER_LEFT', 'CANCELLED');
    return this.srv.view();
  }
  beaconLeave(_id: string, token: string): boolean { this.srv.calls.beacons.push(token); return true; }
}

export class FakeTrack implements LocalTrackHandle {
  muted = false;
  stopped = false;
  setDeviceCalls: string[] = [];
  setDeviceError: Error | null = null;
  readonly mediaStreamTrack = { readyState: 'live' } as unknown as MediaStreamTrack;
  private ended = new Set<() => void>();
  deviceId: string | undefined = 'default';
  setMutedError: Error | null = null;
  constructor(readonly kind: 'audio' | 'video') {}
  async setMuted(m: boolean): Promise<void> { if (this.setMutedError) throw this.setMutedError; this.muted = m; }
  async setDevice(id: string): Promise<void> {
    this.setDeviceCalls.push(id);
    if (this.setDeviceError) throw this.setDeviceError;
    (this.mediaStreamTrack as { readyState: string }).readyState = 'live';
    this.deviceId = id;
  }
  stop(): void { this.stopped = true; (this.mediaStreamTrack as { readyState: string }).readyState = 'ended'; }
  onEnded(cb: () => void): () => void { this.ended.add(cb); return () => { this.ended.delete(cb); }; }
  /** simulate: device unplugged */
  unplug(): void { (this.mediaStreamTrack as { readyState: string }).readyState = 'ended'; for (const c of [...this.ended]) c(); }
}

const domErr = (name: string, message = ''): Error => Object.assign(new Error(message), { name });

export class FakeMedia implements MediaPort {
  /** per kind: error to throw when that kind is requested */
  fail: Partial<Record<MediaKind, Error>> = {};
  permission: Record<MediaKind, PermissionState> = { camera: 'prompt', microphone: 'prompt' };
  devices: DeviceInfo[] = [
    { deviceId: 'cam1', label: 'Cam 1', kind: 'videoinput' }, { deviceId: 'mic1', label: 'Mic 1', kind: 'audioinput' },
  ];
  acquired: FakeTrack[] = [];
  acquireCalls: AcquireRequest[] = [];
  private devCbs = new Set<() => void>();
  async queryPermission(k: MediaKind): Promise<PermissionState> { return this.permission[k]; }
  async listDevices(): Promise<DeviceInfo[]> { return this.devices; }
  onDevicesChanged(cb: () => void): () => void { this.devCbs.add(cb); return () => { this.devCbs.delete(cb); }; }
  fireDeviceChange(): void { for (const c of [...this.devCbs]) c(); }
  async acquire(req: AcquireRequest): Promise<LocalTrackHandle[]> {
    this.acquireCalls.push(req);
    if (req.audio && this.fail.microphone) throw this.fail.microphone;
    if (req.video && this.fail.camera) throw this.fail.camera;
    const out: FakeTrack[] = [];
    if (req.audio) out.push(new FakeTrack('audio'));
    if (req.video) out.push(new FakeTrack('video'));
    this.acquired.push(...out);
    return out;
  }
}
export { domErr };

export class FakeRoom implements RoomPort {
  handlers = new Set<(e: RoomEvt) => void>();
  connectCalls: Array<{ url: string; token: string }> = [];
  connectError: Error | null = null;
  connectDelayMs = 0;
  published: LocalTrackHandle[] = [];
  disconnected = 0;
  startAudioError: Error | null = null;
  subscribe(h: (e: RoomEvt) => void): () => void { this.handlers.add(h); return () => { this.handlers.delete(h); }; }
  async connect(url: string, token: string, signal?: AbortSignal): Promise<void> {
    this.connectCalls.push({ url, token });
    if (this.connectDelayMs) await new Promise<void>((r, j) => { const t = setTimeout(r, this.connectDelayMs); signal?.addEventListener('abort', () => { clearTimeout(t); j(new DOMException('aborted', 'AbortError')); }); });
    if (this.connectError) throw this.connectError;
  }
  async publish(t: LocalTrackHandle[]): Promise<void> { this.published.push(...t); }
  async startAudio(): Promise<void> { if (this.startAudioError) throw this.startAudioError; }
  async disconnect(): Promise<void> { this.disconnected++; }
  emit(e: RoomEvt): void { for (const h of [...this.handlers]) h(e); }
}

export const fakeRemote = (over: Partial<RemoteView> = {}): RemoteView => ({
  hasVideo: true, hasAudio: true, micMuted: false, camMuted: false, videoKey: 'v1', audioKey: 'a1',
  attachVideo: () => () => undefined, attachAudio: () => () => undefined, ...over,
});

export class FakeTab implements TabGuardPort {
  free = true;
  held = false;
  acquires = 0;
  releases = 0;
  async acquire(): Promise<boolean> { this.acquires++; if (!this.free) return false; this.held = true; return true; }
  release(): void { if (this.held) this.releases++; this.held = false; }
}

export class RecAnalytics implements Analytics {
  events: Array<{ event: AnalyticsEvent; props?: Record<string, unknown> }> = [];
  track(event: AnalyticsEvent, props?: Record<string, unknown>): void { this.events.push({ event, props }); }
  names(): AnalyticsEvent[] { return this.events.map((e) => e.event); }
  count(e: AnalyticsEvent): number { return this.names().filter((n) => n === e).length; }
}

export interface Rig {
  ctl: CallController; srv: FakeServer; api: FakeApi; media: FakeMedia; tab: FakeTab; an: RecAnalytics; clock: ServerClock;
  rooms: FakeRoom[]; room: () => FakeRoom; doc: FakeDoc; win: FakeWin; onRoom: (f: (r: FakeRoom) => void) => void;
}

export class FakeWin {
  l = new Map<string, Set<() => void>>();
  addEventListener(t: string, f: () => void): void { (this.l.get(t) ?? this.l.set(t, new Set()).get(t)!).add(f); }
  removeEventListener(t: string, f: () => void): void { this.l.get(t)?.delete(f); }
  fire(t: string): void { for (const f of [...(this.l.get(t) ?? [])]) f(); }
  count(t: string): number { return this.l.get(t)?.size ?? 0; }
}
export class FakeDoc extends FakeWin { visibilityState: 'visible' | 'hidden' = 'visible'; }

const OK_ENV: EnvCheck = { ok: true, browser: 'chrome' };

export function makeRig(o: { cfg?: Partial<CallConfig>; env?: EnvCheck; srv?: FakeServer; configure?: (r: { srv: FakeServer; media: FakeMedia; room: FakeRoom }) => void } = {}): Rig {
  const srv = o.srv ?? new FakeServer();
  const api = new FakeApi(srv);
  const media = new FakeMedia();
  const tab = new FakeTab();
  const an = new RecAnalytics();
  const clock = new ServerClock(() => Date.now());
  const rooms: FakeRoom[] = [];
  const win = new FakeWin();
  const doc = new FakeDoc();
  let onRoom: (r: FakeRoom) => void = () => undefined;
  const ctl = new CallController({
    sessionId: 'sess-1', api, media, tabGuard: tab, analytics: an, clock, cfg: o.cfg,
    readEnv: () => o.env ?? OK_ENV,
    win: win as unknown as Window, doc: doc as unknown as Document,
    createRoom: () => { const r = new FakeRoom(); onRoom(r); rooms.push(r); return r; },
  });
  return { ctl, srv, api, media, tab, an, clock, rooms, room: () => rooms[rooms.length - 1]!, doc, win, onRoom: (f) => { onRoom = f; } };
}

/** Let promises and zero-delay timers settle. */
export const settle = async (ms = 0): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
