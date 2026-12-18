import { useEffect, useRef, type ReactNode } from 'react';
import type { LocalTrackHandle, RemoteView } from '../lib/ports';
import type { DeviceInfo, Quality } from '../lib/types';

export function LocalVideo({ track, className }: { track: LocalTrackHandle | null; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const mst = track?.mediaStreamTrack;
  useEffect(() => {
    const el = ref.current;
    if (!el || !mst) return;
    el.srcObject = new MediaStream([mst]);
    void el.play().catch(() => undefined);
    return () => { el.srcObject = null; }; // release the element's hold on the track
  }, [mst]);
  // muted: never play my own microphone back (echo). Mirrored by CSS (.mirror) so it behaves like a mirror.
  return <video ref={ref} className={`mirror ${className ?? ''}`} muted playsInline autoPlay aria-hidden="true" />;
}

export function RemoteVideo({ remote, className }: { remote: RemoteView | null; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const key = remote?.hasVideo ? remote.videoKey : '';
  useEffect(() => {
    const el = ref.current;
    if (!el || !remote?.hasVideo) return;
    return remote.attachVideo(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-attach only when the underlying track changes
  }, [key]);
  return <video ref={ref} className={className} playsInline autoPlay aria-label="Your partner's video" />;
}

export function RemoteAudio({ remote }: { remote: RemoteView | null }) {
  const ref = useRef<HTMLAudioElement>(null);
  const key = remote?.hasAudio ? remote.audioKey : '';
  useEffect(() => {
    const el = ref.current;
    if (!el || !remote?.hasAudio) return;
    return remote.attachAudio(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return <audio ref={ref} autoPlay />;
}

const QUALITY_LABEL: Record<Quality, string> = { excellent: 'Excellent', good: 'Good', poor: 'Poor', lost: 'Lost', unknown: 'Checking' };
const BARS: Record<Quality, number> = { excellent: 3, good: 2, poor: 1, lost: 0, unknown: 0 };

export function QualityBadge({ who, quality }: { who: string; quality: Quality }) {
  return (
    <span className={`quality q-${quality}`} role="img" aria-label={`${who} connection: ${QUALITY_LABEL[quality]}`} title={`${who}: ${QUALITY_LABEL[quality]}`}>
      {[1, 2, 3].map((n) => <i key={n} className={n <= BARS[quality] ? 'on' : ''} />)}
    </span>
  );
}

export function Banner({ tone = 'warn', children, action }: { tone?: 'warn' | 'bad' | 'info'; children: ReactNode; action?: ReactNode }) {
  // role=status (polite) for info/warn, alert for bad: screen readers announce changes without the user hunting for them.
  return <div className={`banner ${tone}`} role={tone === 'bad' ? 'alert' : 'status'}><span>{children}</span>{action}</div>;
}

export function DevicePicker({ devices, selected, onSelect }: {
  devices: DeviceInfo[]; selected: { audioId?: string; videoId?: string }; onSelect: (kind: 'audio' | 'video', id: string) => void;
}) {
  const cams = devices.filter((d) => d.kind === 'videoinput');
  const mics = devices.filter((d) => d.kind === 'audioinput');
  return (
    <div className="pickers">
      <label>Camera
        <select value={selected.videoId ?? ''} onChange={(e) => onSelect('video', e.target.value)} disabled={cams.length === 0}>
          {cams.length === 0 && <option value="">No camera found</option>}
          {selected.videoId === undefined && cams.length > 0 && <option value="">Default</option>}
          {cams.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Camera ${i + 1}`}</option>)}
        </select>
      </label>
      <label>Microphone
        <select value={selected.audioId ?? ''} onChange={(e) => onSelect('audio', e.target.value)} disabled={mics.length === 0}>
          {mics.length === 0 && <option value="">No microphone found</option>}
          {selected.audioId === undefined && mics.length > 0 && <option value="">Default</option>}
          {mics.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}</option>)}
        </select>
      </label>
    </div>
  );
}

export function Spinner({ label }: { label: string }) {
  return <div className="spinner-wrap" role="status" aria-live="polite"><div className="spinner" aria-hidden="true" /><p>{label}</p></div>;
}
