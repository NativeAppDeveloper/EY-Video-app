import type { DeviceInfo, MediaKind, PermissionState, Quality } from './types';

/**
 * Ports = the only things the call logic needs from the browser / LiveKit.
 * Real implementations live in src/adapters; tests use fakes (test/fakes.ts).
 */

export interface LocalTrackHandle {
  readonly kind: 'audio' | 'video';
  readonly mediaStreamTrack: MediaStreamTrack;
  readonly deviceId: string | undefined;
  readonly muted: boolean;
  /** Mute/unmute so that the PARTNER is told too (LiveKit track muted event). */
  setMuted(muted: boolean): Promise<void>;
  setDevice(deviceId: string): Promise<void>;
  stop(): void;
  /** Fires when the OS/browser ended the track (device unplugged, permission revoked). */
  onEnded(cb: () => void): () => void;
}

export interface AcquireRequest { audio: boolean; video: boolean; audioDeviceId?: string; videoDeviceId?: string }

export interface MediaPort {
  queryPermission(kind: MediaKind): Promise<PermissionState>;
  listDevices(): Promise<DeviceInfo[]>;
  onDevicesChanged(cb: () => void): () => void;
  /** Rejects with a DOMException-like object ({name, message}). */
  acquire(req: AcquireRequest): Promise<LocalTrackHandle[]>;
}

export type DisconnectWhy = 'client' | 'duplicate_identity' | 'room_deleted' | 'removed' | 'server_shutdown' | 'network' | 'unknown';

export interface RemoteView {
  hasVideo: boolean;
  hasAudio: boolean;
  /** Partner toggled their mic / camera (shown to the user). */
  micMuted: boolean;
  camMuted: boolean;
  /** Changes whenever the underlying track changes, so React can re-attach. */
  videoKey: string;
  audioKey: string;
  /** Attach via the SDK (NOT srcObject) so adaptiveStream knows the element size. Returns a detach fn. */
  attachVideo(el: HTMLVideoElement): () => void;
  attachAudio(el: HTMLAudioElement): () => void;
}

export type RoomEvt =
  | { type: 'reconnecting' }
  | { type: 'reconnected' }
  | { type: 'disconnected'; why: DisconnectWhy }
  | { type: 'partner_joined' }
  | { type: 'partner_left' }
  | { type: 'remote'; remote: RemoteView }
  | { type: 'quality'; who: 'local' | 'remote'; quality: Quality }
  | { type: 'audio_blocked'; blocked: boolean };

export interface RoomPort {
  subscribe(h: (e: RoomEvt) => void): () => void;
  /** Rejects on failure; `signal` aborts a connect in progress (unmount / leave while connecting). */
  connect(url: string, token: string, signal?: AbortSignal): Promise<void>;
  publish(tracks: LocalTrackHandle[]): Promise<void>;
  /** Must be called from a user gesture (Join click) to satisfy autoplay policy. */
  startAudio(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface TabGuardPort {
  /** true = we now own this session in this browser; false = another tab owns it. */
  acquire(sessionId: string): Promise<boolean>;
  release(): void;
}

export interface Analytics { track(event: AnalyticsEvent, props?: Record<string, unknown>): void }
export type AnalyticsEvent =
  | 'join_clicked' | 'permission_denied' | 'connected' | 'partner_joined'
  | 'session_completed' | 'disconnected' | 'error'
  // extras (useful for funnels; not required by the spec)
  | 'session_ended' | 'rejoin_clicked' | 'reconnecting' | 'reconnected';
