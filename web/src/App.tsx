import { useCallback, useEffect, useMemo, useState } from 'react';
import { BrowserMedia, LiveKitRoom } from './adapters/livekitRoom';
import { createAnalytics } from './adapters/analytics';
import { BrowserTabGuard } from './adapters/tabGuard';
import { ApiClient } from './lib/api';
import { readBootstrap } from './lib/bootstrap';
import { CallController, DEFAULT_CALL_CONFIG } from './lib/callController';
import { ServerClock } from './lib/serverClock';
import { useCallState } from './ui/hooks';
import { CallScreen, ConnectingScreen, EndScreen, ErrorScreen, LobbyScreen, UnsupportedScreen, type RecordingApi } from './ui/screens';
import { Spinner } from './ui/parts';

const API_URL = (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');
const ALLOW_AUDIO_ONLY = (import.meta.env.VITE_ALLOW_AUDIO_ONLY ?? 'true') !== 'false';
const RETURN_ORIGINS = (import.meta.env.VITE_RETURN_ORIGINS ?? '').split(',').map((x: string) => x.trim()).filter(Boolean);

export function App() {
  const boot = useMemo(() => readBootstrap(location, history, sessionStorage, RETURN_ORIGINS), []);
  if (!boot.sessionId) {
    return <main className="card center"><h1>Session link is missing</h1><p>Open the session from the app again.</p></main>;
  }
  return <Call sessionId={boot.sessionId} boot={boot} />;
}

function Call({ sessionId, boot }: { sessionId: string; boot: ReturnType<typeof readBootstrap> }) {
  const api = useMemo(() => new ApiClient({ baseUrl: API_URL, auth: boot.auth }), [boot.auth]);
  const create = useCallback(() => new CallController({
    sessionId, api, media: new BrowserMedia(), createRoom: () => new LiveKitRoom(), tabGuard: new BrowserTabGuard(),
    analytics: createAnalytics({ url: import.meta.env.VITE_ANALYTICS_URL || undefined, sessionId }),
    clock: new ServerClock(), cfg: { ...DEFAULT_CALL_CONFIG, allowAudioOnly: ALLOW_AUDIO_ONLY },
  }), [api, sessionId]);
  const recordings = useMemo<RecordingApi>(() => ({ list: (signal) => api.recordings(sessionId, signal), remove: () => api.deleteRecordings(sessionId) }), [api, sessionId]);
  return <CallHost sessionId={sessionId} create={create} recordings={recordings} returnUrl={boot.returnUrl} allowAudioOnly={ALLOW_AUDIO_ONLY} />;
}

/** Everything React-side of one call. Dependencies come in through `create`, so tests can run it with fakes. */
export function CallHost({ sessionId, create, recordings, returnUrl, allowAudioOnly }: {
  sessionId: string; create: () => CallController; recordings: RecordingApi; returnUrl: string | null; allowAudioOnly: boolean;
}) {
  const [ctl, setCtl] = useState<CallController | null>(null);
  const [exited, setExited] = useState(false);

  // StrictMode mounts, unmounts and re-mounts every effect in dev. Creating the controller INSIDE the effect makes the first
  // (discarded) one harmless: it never joins anything because joining needs a click, and dispose() cancels its requests.
  useEffect(() => {
    const c = create();
    setCtl(c);
    void c.init();
    return () => { c.dispose(); setCtl(null); };
  }, [create]);

  if (!ctl) return <main className="card center"><Spinner label="Loading…" /></main>;
  return <Screens ctl={ctl} recordings={recordings} sessionId={sessionId} returnUrl={returnUrl} allowAudioOnly={allowAudioOnly} exited={exited} onExited={() => setExited(true)} />;
}

function Screens({ ctl, recordings, sessionId, returnUrl, allowAudioOnly, exited, onExited }: {
  ctl: CallController; recordings: RecordingApi; sessionId: string; returnUrl: string | null; allowAudioOnly: boolean; exited: boolean; onExited: () => void;
}) {
  const s = useCallState(ctl);

  const exit = (): void => {
    // Tell an embedding app (parent frame / opener) and/or navigate back. targetOrigin is explicit, never '*'.
    const target = returnUrl ? new URL(returnUrl).origin : location.origin;
    const msg = { type: 'recorderapp:finished', sessionId, outcome: s.outcome };
    try { window.parent !== window && window.parent.postMessage(msg, target); window.opener?.postMessage(msg, target); } catch { /* cross-origin opener gone */ }
    if (returnUrl) location.assign(returnUrl); else onExited();
  };

  switch (s.phase) {
    case 'boot': return <main className="card center"><Spinner label="Loading your session…" /></main>;
    case 'unsupported': return <UnsupportedScreen s={s} />;
    case 'lobby': return <LobbyScreen c={ctl} s={s} allowAudioOnly={allowAudioOnly} />;
    case 'connecting': return <ConnectingScreen s={s} />;
    case 'waiting': case 'active': case 'ending': return <CallScreen c={ctl} s={s} />;
    case 'ended':
      return exited ? <main className="card center"><h1>You can close this tab</h1></main> : <EndScreen s={s} onExit={exit} recordings={recordings} />;
    case 'error': return s.error ? <ErrorScreen error={s.error} onRetry={() => { void ctl.retry(); }} /> : null;
  }
}
