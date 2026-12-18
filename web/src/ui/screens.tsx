import { useEffect, useState } from 'react';
import type { CallController, CallState } from '../lib/callController';
import { ERROR_COPY, fmtClock, mediaIssueCopy, OUTCOME_COPY, CONSENT_TEXT, STEP_COPY, unsupportedCode } from '../lib/messages';
import type { RecordingLink, UiError } from '../lib/types';
import { useTicker } from './hooks';
import { Banner, DevicePicker, LocalVideo, QualityBadge, RemoteAudio, RemoteVideo, Spinner } from './parts';

// ------------------------------------------------------------------ unsupported / error
export function UnsupportedScreen({ s }: { s: CallState }) {
  const copy = ERROR_COPY[unsupportedCode(s.env?.reason)];
  const [copied, setCopied] = useState(false);
  const inApp = s.env?.reason === 'in_app_browser';
  return (
    <main className="card center" aria-labelledby="t">
      <h1 id="t">{copy.title}</h1>
      <p>{copy.body}</p>
      {s.env?.app && <p className="muted">You are inside the {s.env.app} app.</p>}
      {inApp && (
        <button className="btn primary" onClick={() => { void navigator.clipboard?.writeText(location.href).then(() => setCopied(true)).catch(() => undefined); }}>
          {copied ? 'Link copied. Paste it in Chrome or Safari' : 'Copy link'}
        </button>
      )}
    </main>
  );
}

export function ErrorScreen({ error, onRetry }: { error: UiError; onRetry: () => void }) {
  const copy = ERROR_COPY[error.code];
  return (
    <main className="card center" aria-labelledby="t" role="alert">
      <h1 id="t">{copy.title}</h1>
      <p>{copy.body}</p>
      {error.retryable && <button className="btn primary" onClick={onRetry} autoFocus>Try again</button>}
      <p className="muted small">Error code: {error.code}</p>
    </main>
  );
}

// ------------------------------------------------------------------ lobby: consent + device check
export function LobbyScreen({ c, s, allowAudioOnly }: { c: CallController; s: CallState; allowAudioOnly: boolean }) {
  useTicker(500);
  const browser = s.env?.browser ?? 'other';
  const alreadyConsented = !!s.session?.me.consented;
  const camIssue = s.issues.find((i) => i.kind === 'camera');
  const micIssue = s.issues.find((i) => i.kind === 'microphone');
  const hasPreview = !!s.audio;
  const audioOnly = hasPreview && !s.video && !!camIssue && allowAudioOnly;
  const consentOk = s.consent || alreadyConsented;
  const canJoin = consentOk && !s.mediaBusy && !micIssue && (hasPreview || s.issues.length === 0) && (s.video !== null || !camIssue || allowAudioOnly);
  const left = c.remainingMs();
  const noShow = c.noShowRemainingMs();
  const joinLabel = s.isRejoin ? 'Rejoin call' : audioOnly ? 'Join with audio only' : 'Join call';

  return (
    <main className="card lobby" aria-labelledby="t">
      <h1 id="t">{s.isRejoin ? 'Your call is still running' : 'Ready to join?'}</h1>
      {s.isRejoin && left != null && <p>Time left: <strong>{fmtClock(left)}</strong></p>}
      {!s.isRejoin && s.session?.partner.connected && <p className="ok">Your partner is already here.</p>}
      {!s.isRejoin && !s.session?.partner.connected && noShow != null && <p className="muted">Your partner has {fmtClock(noShow)} left to join.</p>}

      <section aria-label="Camera and microphone check" className="check">
        <div className="preview">
          {s.video ? <LocalVideo track={s.video} /> : <div className="placeholder">{s.audio ? 'No camera' : 'Camera preview'}</div>}
          {s.camMuted && s.video && <div className="placeholder over">Camera off</div>}
        </div>
        <div className="stack">
          {!hasPreview && (
            <button className="btn" onClick={() => { void c.startPreview(); }} disabled={s.mediaBusy}>
              {s.mediaBusy ? 'Waiting for your browser…' : s.issues.length ? 'Check again' : 'Allow camera and microphone'}
            </button>
          )}
          {hasPreview && s.issues.length > 0 && <button className="btn" onClick={() => { void c.startPreview(); }}>Check again</button>}
          {hasPreview && !camIssue && <p className="ok" role="status">Camera and microphone are working.</p>}
          {s.devices.length > 0 && <DevicePicker devices={s.devices} selected={s.selected} onSelect={(k, id) => { void c.selectDevice(k, id); }} />}
        </div>
      </section>

      {s.issues.map((i) => {
        const m = mediaIssueCopy(i, browser);
        return <Banner key={i.kind} tone="bad"><strong>{m.title}</strong>{m.fix && <> {m.fix}</>}</Banner>;
      })}
      {camIssue && !micIssue && hasPreview && allowAudioOnly && <Banner tone="info">You can still join with audio only; your partner will not see your video.</Banner>}
      {camIssue && !allowAudioOnly && <Banner tone="bad">A working camera is required to join.</Banner>}

      {!alreadyConsented && (
        <label className="consent">
          <input type="checkbox" checked={s.consent} onChange={(e) => c.setConsent(e.target.checked)} aria-describedby="consent-text" />
          <span id="consent-text">{CONSENT_TEXT}</span>
        </label>
      )}
      {alreadyConsented && <p className="muted small">You already agreed to the recording for this session.</p>}

      {s.lobbyError && (
        <Banner tone="bad" action={s.lobbyError.retryable ? <button className="btn small" onClick={() => { void c.join(); }}>Try again</button> : undefined}>
          <strong>{ERROR_COPY[s.lobbyError.code].title}.</strong> {ERROR_COPY[s.lobbyError.code].body}
        </Banner>
      )}

      <button className="btn primary big" onClick={() => { void c.join(); }} disabled={!canJoin} aria-disabled={!canJoin}>{joinLabel}</button>
      {!consentOk && <p className="muted small">Tick the box above to continue.</p>}
    </main>
  );
}

export function ConnectingScreen({ s }: { s: CallState }) {
  return <main className="card center"><Spinner label={s.step ? STEP_COPY[s.step] : 'Connecting…'} /></main>;
}

// ------------------------------------------------------------------ call
export function CallScreen({ c, s }: { c: CallController; s: CallState }) {
  useTicker(200);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  useEffect(() => { if (!confirmLeave) return; const t = setTimeout(() => setConfirmLeave(false), 4000); return () => clearTimeout(t); }, [confirmLeave]);

  const remaining = c.remainingMs();
  const waiting = s.phase === 'waiting';
  const noShow = c.noShowRemainingMs();
  const secs = remaining == null ? null : Math.ceil(remaining / 1000);
  const urgent = secs != null && secs <= 5 && s.phase === 'active';
  const remote = s.remote;
  const partnerLabel = s.partnerPresent ? (remote?.camMuted ? 'Partner camera is off' : '') : 'Partner disconnected';
  const mediaIssues = s.issues.filter((i) => i.problem === 'unplugged');

  return (
    <main className={`call ${s.phase}`} aria-label="Video call">
      <RemoteAudio remote={remote} />
      <div className="remote">
        {remote?.hasVideo && !remote.camMuted && s.partnerPresent ? <RemoteVideo remote={remote} /> : (
          <div className="placeholder big" role="status">
            {waiting ? 'Waiting for your partner…' : (partnerLabel || 'Partner video not available')}
          </div>
        )}
        {/* Partner's mute state, as reported by LiveKit track-muted events */}
        {s.partnerPresent && remote && <div className="partner-flags" aria-live="polite">{remote.micMuted && <span>Partner muted</span>}{remote.camMuted && <span>Camera off</span>}</div>}
      </div>

      <div className="local" aria-label="Your video">
        {s.video && !s.camMuted ? <LocalVideo track={s.video} /> : <div className="placeholder small">{s.audioOnly ? 'Audio only' : 'Camera off'}</div>}
      </div>

      <header className="topbar">
        <div className={`timer ${urgent ? 'urgent' : ''}`} role="timer" aria-label="Time left in this session">
          {waiting ? <><span className="label">Waiting for partner</span>{noShow != null && <span className="sub">{fmtClock(noShow)} left to join</span>}</>
            : <><span className="digits">{secs == null ? '–' : secs}</span><span className="label">{s.phase === 'ending' || s.closing ? 'Wrapping up…' : 'seconds left'}</span></>}
        </div>
        <div className="qualities"><QualityBadge who="Your" quality={s.quality.local} /><QualityBadge who="Partner" quality={s.quality.remote} /></div>
      </header>
      {/* Spoken countdown, sparse on purpose: a ticking live region every second would be unusable */}
      <p className="sr-only" aria-live="polite">{secs != null && s.phase === 'active' && [10, 5].includes(secs) ? `${secs} seconds left` : ''}</p>

      <div className="banners">
        {s.connection === 'reconnecting' && <Banner tone="warn">{s.rejoining ? 'Reconnecting to the call…' : 'Your connection is unstable. Reconnecting…'} The timer keeps running.</Banner>}
        {s.serverUnreachable && <Banner tone="warn">Cannot reach the server. The call continues, the end will be confirmed when you are back online.</Banner>}
        {s.audioBlocked && <Banner tone="warn" action={<button className="btn small" onClick={() => { void c.enableAudio(); }}>Tap to enable sound</button>}>Your browser is blocking audio.</Banner>}
        {!waiting && !s.partnerPresent && s.phase === 'active' && <Banner tone="warn">Your partner lost their connection. Waiting a few seconds for them to come back…</Banner>}
        {s.closing && <Banner tone="info">The session time is over. Finishing up…</Banner>}
        {mediaIssues.map((i) => {
          const m = mediaIssueCopy(i, s.env?.browser ?? 'other');
          return <Banner key={i.kind} tone="bad" action={<button className="btn small" onClick={() => { void c.recoverDevice(i.kind); }}>Use default {i.kind}</button>}>{m.title} {m.fix}</Banner>;
        })}
        {s.audioOnly && <Banner tone="info">You joined with audio only.</Banner>}
      </div>

      <footer className="controls">
        <button className={`ctl ${s.micMuted ? 'off' : ''}`} aria-pressed={s.micMuted} aria-label={s.micMuted ? 'Unmute microphone' : 'Mute microphone'} onClick={() => { void c.toggleMic(); }}>
          {s.micMuted ? 'Mic off' : 'Mic on'}
        </button>
        <button className={`ctl ${s.camMuted || !s.video ? 'off' : ''}`} aria-pressed={s.camMuted || !s.video} aria-label={s.camMuted || !s.video ? 'Turn camera on' : 'Turn camera off'} onClick={() => { void c.toggleCam(); }} disabled={!s.video}>
          {s.camMuted || !s.video ? 'Camera off' : 'Camera on'}
        </button>
        <button className="ctl" aria-expanded={showDevices} aria-controls="devices" onClick={() => setShowDevices((v) => !v)}>Devices</button>
        <button className="ctl leave" onClick={() => { if (confirmLeave) void c.leave(); else setConfirmLeave(true); }} aria-label={confirmLeave ? 'Confirm: leave the call' : 'Leave the call'}>
          {confirmLeave ? 'Tap again to leave' : 'Leave'}
        </button>
      </footer>
      {showDevices && <div id="devices" className="devices-panel"><DevicePicker devices={s.devices} selected={s.selected} onSelect={(k, id) => { void c.selectDevice(k, id); }} /></div>}
    </main>
  );
}

// ------------------------------------------------------------------ end
export interface RecordingApi { list(signal?: AbortSignal): Promise<RecordingLink[]>; remove(): Promise<number> }

export function EndScreen({ s, onExit, recordings }: { s: CallState; onExit: () => void; recordings: RecordingApi }) {
  const outcome = s.outcome ?? 'failed';
  const copy = OUTCOME_COPY[outcome];
  return (
    <main className={`card center tone-${copy.tone}`} aria-labelledby="t">
      <h1 id="t" tabIndex={-1} ref={(el) => el?.focus()}>{copy.title}</h1>
      <p>{copy.body}</p>
      {outcome === 'completed' && <RecordingBox api={recordings} />}
      <button className="btn primary big" onClick={onExit}>{copy.action}</button>
    </main>
  );
}

/** After a completed session the recording is processed server-side; poll for it (signed URLs) and allow deletion. */
function RecordingBox({ api }: { api: RecordingApi }) {
  const [state, setState] = useState<{ kind: 'waiting' } | { kind: 'ready'; links: RecordingLink[] } | { kind: 'gone' } | { kind: 'gave_up' }>({ kind: 'waiting' });
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const run = async (): Promise<void> => {
      try { const links = await api.list(ctl.signal); setState({ kind: 'ready', links }); return; } catch { /* 404 RECORDING_NOT_READY or network: try again */ }
      if (ctl.signal.aborted) return;
      if (++tries >= 20) { setState({ kind: 'gave_up' }); return; }
      timer = setTimeout(() => { void run(); }, 3000);
    };
    void run();
    return () => { ctl.abort(); clearTimeout(timer); };
  }, [api]);

  if (state.kind === 'gone') return <p className="muted" role="status">Your recording was deleted.</p>;
  if (state.kind === 'gave_up') return <p className="muted">Your recording is still being processed. It will be available from the app shortly.</p>;
  if (state.kind === 'waiting') return <p className="muted" role="status">Processing your recording…</p>;
  return (
    <div className="stack" role="status">
      <p className="ok">Your recording is ready.</p>
      {state.links.map((l, i) => <a key={l.id} className="btn" href={l.url} target="_blank" rel="noreferrer noopener">Open recording {state.links.length > 1 ? i + 1 : ''}</a>)}
      <button className="btn small" onClick={() => { if (!confirm) { setConfirm(true); return; } void api.remove().then(() => setState({ kind: 'gone' })).catch(() => setConfirm(false)); }}>
        {confirm ? 'Tap again to delete permanently' : 'Delete my recording'}
      </button>
    </div>
  );
}
