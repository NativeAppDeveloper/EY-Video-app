import {
  ConnectionQuality, createLocalTracks, LocalAudioTrack, LocalVideoTrack, Room, RoomEvent, Track, TrackEvent, VideoPresets,
  type LocalTrack, type RemoteParticipant, type RemoteTrackPublication,
} from 'livekit-client';
import type { AcquireRequest, DisconnectWhy, LocalTrackHandle, MediaPort, RemoteView, RoomEvt, RoomPort } from '../lib/ports';
import type { DeviceInfo, MediaKind, PermissionState, Quality } from '../lib/types';

/**
 * LiveKit DisconnectReason numbers (@livekit/protocol). Mirrored here because livekit-client does not re-export the enum.
 * 1 CLIENT_INITIATED, 2 DUPLICATE_IDENTITY, 3 SERVER_SHUTDOWN, 4 PARTICIPANT_REMOVED, 5 ROOM_DELETED, 6 STATE_MISMATCH,
 * 7 JOIN_FAILURE, 8 MIGRATION, 9 SIGNAL_CLOSE, 10 ROOM_CLOSED.
 */
export function mapDisconnectReason(r: number | undefined): DisconnectWhy {
  switch (r) {
    case 1: return 'client';
    case 2: return 'duplicate_identity';
    case 3: return 'server_shutdown';
    case 4: return 'removed';
    case 5: case 10: return 'room_deleted';
    case 6: case 7: case 9: return 'network';
    default: return 'unknown';
  }
}

const q = (c: ConnectionQuality): Quality => (c === ConnectionQuality.Excellent ? 'excellent' : c === ConnectionQuality.Good ? 'good' : c === ConnectionQuality.Poor ? 'poor' : c === ConnectionQuality.Lost ? 'lost' : 'unknown');

class LiveKitTrackHandle implements LocalTrackHandle {
  constructor(readonly lk: LocalTrack) {}
  get kind(): 'audio' | 'video' { return this.lk.kind === Track.Kind.Audio ? 'audio' : 'video'; }
  get mediaStreamTrack(): MediaStreamTrack { return this.lk.mediaStreamTrack; }
  get deviceId(): string | undefined { return this.lk.mediaStreamTrack.getSettings().deviceId; }
  get muted(): boolean { return this.lk.isMuted; }
  async setMuted(m: boolean): Promise<void> { if (m) await this.lk.mute(); else await this.lk.unmute(); }
  async setDevice(deviceId: string): Promise<void> {
    // restartTrack (not setDeviceId) so it also revives a track that already ENDED because its device was unplugged.
    if (this.lk instanceof LocalAudioTrack) await this.lk.restartTrack({ deviceId });
    else if (this.lk instanceof LocalVideoTrack) await this.lk.restartTrack({ deviceId });
  }
  stop(): void { this.lk.stop(); }
  onEnded(cb: () => void): () => void { this.lk.on(TrackEvent.Ended, cb); return () => { this.lk.off(TrackEvent.Ended, cb); }; }
}

export class BrowserMedia implements MediaPort {
  async queryPermission(kind: MediaKind): Promise<PermissionState> {
    try {
      const r = await navigator.permissions.query({ name: (kind === 'camera' ? 'camera' : 'microphone') as PermissionName });
      return r.state === 'granted' ? 'granted' : r.state === 'denied' ? 'denied' : 'prompt';
    } catch { return 'unknown'; } // Safari / older Firefox do not support querying camera & microphone
  }
  async listDevices(): Promise<DeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.deviceId !== '').map((d) => ({ deviceId: d.deviceId, label: d.label, kind: d.kind }));
  }
  onDevicesChanged(cb: () => void): () => void {
    navigator.mediaDevices.addEventListener('devicechange', cb);
    return () => navigator.mediaDevices.removeEventListener('devicechange', cb);
  }
  async acquire(req: AcquireRequest): Promise<LocalTrackHandle[]> {
    const tracks = await createLocalTracks({
      audio: req.audio ? { deviceId: req.audioDeviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false,
      // 720p (1280x720) @ ~30 fps as required by the recording spec. "ideal" semantics: weak cameras fall back instead of failing.
      video: req.video ? { deviceId: req.videoDeviceId, resolution: VideoPresets.h720.resolution, facingMode: 'user' } : false,
    });
    return tracks.map((t) => new LiveKitTrackHandle(t));
  }
}

export class LiveKitRoom implements RoomPort {
  private readonly room: Room;
  private readonly handlers = new Set<(e: RoomEvt) => void>();

  constructor() {
    this.room = new Room({
      adaptiveStream: true,   // receive only the resolution the <video> element actually shows
      dynacast: true,         // stop sending layers nobody subscribes to
      publishDefaults: {
        simulcast: true,      // 720p + lower layers; recording (egress) takes the best layer, the partner adapts to the network
        videoEncoding: VideoPresets.h720.encoding,
        videoSimulcastLayers: [VideoPresets.h360, VideoPresets.h180],
        // Bad network: shed resolution first, keep the frame rate and (always) audio. Audio is low-bitrate with DTX/RED for loss.
        degradationPreference: 'maintain-framerate',
        dtx: true,
        red: true,
      },
    });
    const r = this.room;
    r.on(RoomEvent.Reconnecting, () => this.emit({ type: 'reconnecting' }));
    r.on(RoomEvent.Reconnected, () => this.emit({ type: 'reconnected' }));
    r.on(RoomEvent.Disconnected, (reason) => this.emit({ type: 'disconnected', why: mapDisconnectReason(reason as number | undefined) }));
    r.on(RoomEvent.ParticipantConnected, () => { this.emit({ type: 'partner_joined' }); this.emitRemote(); });
    r.on(RoomEvent.ParticipantDisconnected, () => { this.emit({ type: 'partner_left' }); this.emitRemote(); });
    for (const ev of [RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.TrackPublished, RoomEvent.TrackUnpublished]) {
      r.on(ev as RoomEvent.TrackMuted, () => this.emitRemote());
    }
    r.on(RoomEvent.ConnectionQualityChanged, (quality, p) => this.emit({ type: 'quality', who: p.isLocal ? 'local' : 'remote', quality: q(quality) }));
    r.on(RoomEvent.AudioPlaybackStatusChanged, (playing) => this.emit({ type: 'audio_blocked', blocked: !playing }));
  }

  subscribe(h: (e: RoomEvt) => void): () => void { this.handlers.add(h); return () => { this.handlers.delete(h); }; }
  private emit(e: RoomEvt): void { for (const h of [...this.handlers]) h(e); }

  async connect(url: string, token: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const onAbort = (): void => { void this.room.disconnect(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try { await this.room.connect(url, token, { autoSubscribe: true }); } finally { signal?.removeEventListener('abort', onAbort); }
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    // Partner may already be inside: ParticipantConnected fires only for later joiners.
    if (this.room.remoteParticipants.size > 0) this.emit({ type: 'partner_joined' });
    this.emitRemote();
  }

  async publish(tracks: LocalTrackHandle[]): Promise<void> {
    for (const t of tracks) {
      const lk = (t as LiveKitTrackHandle).lk;
      await this.room.localParticipant.publishTrack(lk, t.kind === 'video' ? { simulcast: true } : { dtx: true, red: true });
    }
  }

  async startAudio(): Promise<void> { await this.room.startAudio(); }
  async disconnect(): Promise<void> { await this.room.disconnect(); }

  /** 1:1 call: "the partner" is the first (only) remote participant. */
  private emitRemote(): void {
    const p: RemoteParticipant | undefined = this.room.remoteParticipants.values().next().value;
    const cam: RemoteTrackPublication | undefined = p?.getTrackPublication(Track.Source.Camera);
    const mic: RemoteTrackPublication | undefined = p?.getTrackPublication(Track.Source.Microphone);
    const view: RemoteView = {
      hasVideo: !!cam?.videoTrack, hasAudio: !!mic?.audioTrack,
      camMuted: cam ? cam.isMuted : true, micMuted: mic ? mic.isMuted : true,
      videoKey: cam?.trackSid ?? '', audioKey: mic?.trackSid ?? '',
      attachVideo: (el) => { const t = cam?.videoTrack; t?.attach(el); return () => { t?.detach(el); }; },
      attachAudio: (el) => { const t = mic?.audioTrack; t?.attach(el); return () => { t?.detach(el); }; },
    };
    this.emit({ type: 'remote', remote: view });
  }
}
